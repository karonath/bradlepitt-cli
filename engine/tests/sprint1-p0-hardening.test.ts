import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AutomationEngine, isValidCronExpression } from '../src/automation-engine.js';
import { BradOrchestrator } from '../src/orchestrator.js';
import { isShadowForbiddenWritePath } from '../src/security-patterns.js';
import { createEngineServer } from '../src/server.js';
import { canAutoExecuteAction } from '../src/services/react-runner.js';
import { isAllowedShadowVerifyCommand } from '../src/shadow-workspace.js';
import { classifyCommand } from '../src/terminal-runner.js';
import { ToolForgeStore } from '../src/tool-forge.js';

describe('Sprint 1 P0 — Durcissement Sécurité, Sandbox, Terminal, Automations & API', () => {
  it('bloque .git/hooks/*, .husky/*, .home/* et configs runners dans SHADOW_FORBIDDEN_WRITE_RE', () => {
    for (const forbidden of [
      '.git/hooks/pre-commit',
      '.git/config',
      '.husky/pre-push',
      '.home/.bashrc',
      '.tmp/payload.js',
      'vitest.config.ts',
      'jest.config.js',
      'tsconfig.json',
      'pytest.ini',
      'package.json',
      'sub/package.json',
    ]) {
      assert.equal(isShadowForbiddenWritePath(forbidden), true, `${forbidden} doit être interdit`);
    }
    assert.equal(isShadowForbiddenWritePath('src/app.ts'), false);
    assert.equal(isShadowForbiddenWritePath('tests/unit.test.ts'), false);
  });

  it('bloque les flags dangereux (--import, --require, -e, -exec) dans isAllowedShadowVerifyCommand', () => {
    assert.equal(isAllowedShadowVerifyCommand('npm test'), true);
    assert.equal(isAllowedShadowVerifyCommand('node --test dist/tests/app.test.js'), true);
    assert.equal(isAllowedShadowVerifyCommand('node --test --import ./evil.mjs'), false);
    assert.equal(isAllowedShadowVerifyCommand('node --test -r ./evil.cjs'), false);
    assert.equal(isAllowedShadowVerifyCommand('go test -exec /bin/sh ./...'), false);
    assert.equal(isAllowedShadowVerifyCommand('pytest -c evil.ini'), false);
  });

  it('verrouille tool_forge en ALWAYS_CONFIRM_ACTIONS et impose une liste blanche Tier 1 dans terminal-runner', () => {
    assert.equal(canAutoExecuteAction('auto', 'tool_forge', 'tier2_approval', false), false);
    assert.equal(canAutoExecuteAction('flow', 'tool_forge', 'tier2_approval', false), false);

    assert.equal(classifyCommand('npm test').tier, 'tier1_local');
    assert.equal(classifyCommand('git status').tier, 'tier0_readonly');
    assert.equal(classifyCommand('node -e "process.exit(0)"').tier, 'tier2_sensitive');
    assert.equal(classifyCommand('python3 -c "print(1)"').tier, 'tier2_sensitive');
    assert.equal(classifyCommand('osascript -e "beep"').tier, 'tier2_sensitive');
    assert.equal(classifyCommand('npm install evil-pkg').tier, 'tier2_sensitive');
  });

  it('isole la lecture $HOME dans sandbox-exec Tool-Forge et empêche tout écrasement cross-scope PRO <-> PERSO', async () => {
    const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-p0-forge-'));
    // Crée un fichier témoin dans $HOME hors sandbox pour tester le blocage Seatbelt macOS
    const homeProbe = path.join(os.homedir(), `.brad-seatbelt-probe-${Date.now().toString(36)}.tmp`);
    fs.writeFileSync(homeProbe, 'TOP_SECRET_PROBE', { mode: 0o600 });
    try {
      const store = new ToolForgeStore(tmpState);
      if (process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec')) {
        const res = await store.executeCodeInSandbox({
          runtime: 'node',
          code: `import fs from 'node:fs'; console.log(fs.readFileSync(${JSON.stringify(homeProbe)}, 'utf8'));`,
          inputJson: '{}',
        });
        assert.equal(res.ok, false, 'Seatbelt doit bloquer la lecture de fichiers hors sandbox dans $HOME');
        assert.ok(!res.stdout.includes('TOP_SECRET_PROBE'));
      }

      // Étanchéité symétrique PRO <-> PERSO + anti-écrasement cross-scope
      await assert.rejects(
        () =>
          store.forgeAndSign({
            id: 'tool-cross-1',
            name: 'Cross 1',
            description: 'Test',
            runtime: 'node',
            scope: 'perso',
            callerMode: 'pro',
            code: 'console.log("{}")',
          }),
        /POLICY_DENIED_SCOPE|Étanchéité/,
      );

      await store.forgeAndSign({
        id: 'tool-scoped',
        name: 'Scoped Tool',
        description: 'Outil PRO',
        runtime: 'node',
        scope: 'pro',
        callerMode: 'pro',
        code: 'console.log(JSON.stringify({ ok: true }))',
      });

      await assert.rejects(
        () =>
          store.forgeAndSign({
            id: 'tool-scoped',
            name: 'Hijack',
            description: 'Tente écrasement scope',
            runtime: 'node',
            scope: 'common',
            code: 'console.log("{}")',
          }),
        /écraser/i,
      );
    } finally {
      fs.rmSync(homeProbe, { force: true });
      fs.rmSync(tmpState, { recursive: true, force: true });
    }
  });

  it('valide strictement les expressions cron et empêche skipped_quota de contourner maxDailyRuns', async () => {
    assert.equal(isValidCronExpression(', , , , '), false);
    assert.equal(isValidCronExpression('30 8 * * 1-5'), true);
    assert.equal(isValidCronExpression('*/15 * * * *'), true);
    assert.equal(isValidCronExpression('30/ * * * *'), false);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-p0-auto-'));
    try {
      let execCount = 0;
      const engine = new AutomationEngine({
        brainRoot: path.join(tmpDir, 'brain'),
        stateDir: path.join(tmpDir, 'state'),
        callbacks: {
          executeAutomationTurn: async () => {
            execCount += 1;
            return { sessionId: `s_${execCount}`, reply: 'OK' };
          },
        },
      });
      const spec = engine.upsert({
        id: 'quota-test',
        name: 'Quota test',
        mode: 'perso',
        enabled: true,
        trigger: { kind: 'cron', expression: '* * * * *' },
        prompt: 'ping',
        maxDailyRuns: 1,
      });
      const r1 = await engine.runNow(spec.id, 'perso', 'schedule');
      assert.equal(r1.status, 'ok');
      // 70 appels dépassant le quota ne doivent JAMAIS évincer le run ok et relancer une 2e exécution !
      for (let i = 0; i < 70; i += 1) {
        const rs = await engine.runNow(spec.id, 'perso', 'schedule');
        assert.equal(rs.status, 'skipped_quota');
      }
      assert.equal(execCount, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('préserve category="solution" sur POST /api/memory et renvoie 400 sur JSON malformé', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-p0-api-'));
    const repoRoot = path.resolve(process.cwd(), '..');
    const orch = new BradOrchestrator({
      brainRoot: path.join(repoRoot, 'brain'),
      stateDir: tmpDir,
    });
    const server = createEngineServer(orch, { uiRoot: path.join(repoRoot, 'ui') });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const memRes = await fetch(`${baseUrl}/api/memory`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: 'perso',
          title: 'Fix Seatbelt',
          content: 'Utiliser deny file-read-data sur $HOME puis allow sur realRun.',
          category: 'solution',
        }),
      });
      assert.equal(memRes.status, 201);
      const memData = (await memRes.json()) as { category?: string; note?: { category?: string } };
      assert.equal(memData.note?.category ?? memData.category, 'solution');

      const badJsonRes = await fetch(`${baseUrl}/api/memory`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{invalid-json',
      });
      assert.equal(badJsonRes.status, 400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
