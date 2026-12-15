import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { resolveSafeFilePath } from '../src/brad-actions.js';
import { runBradDemoShowcase } from '../src/cli-commands.js';
import { parseBradResponseMeta } from '../src/context-coach.js';
import { TurnDlpPseudonymizer } from '../src/dlp-reverser.js';
import { DlpShield } from '../src/dlp-shield.js';
import { BradOrchestrator } from '../src/orchestrator.js';
import { PolicyGate } from '../src/policy-gate.js';
import { prepareClaudeSystemPromptArg } from '../src/providers/claude-code.js';
import { SecretsVault } from '../src/secrets-vault.js';
import { createEngineServer } from '../src/server.js';
import { detectPromisedActionWithoutToolCall } from '../src/services/react-runner.js';
import { buildEnterprisePolicyConfig } from '../src/user-config.js';

describe('Bolt Hardening A & B — Fiabilité ReAct, Sécurité P1 & Démo Effet Wahou', () => {
  it('détecte une promesse d’action sans bloc <brad_meta> sans faux positifs', () => {
    const emptyMeta = parseBradResponseMeta(
      "Oui, je lance l'inventaire en lecture seule, sans numéro de série ni UUID.",
    );
    assert.equal(
      detectPromisedActionWithoutToolCall(emptyMeta.cleanReply, emptyMeta),
      true,
      'Doit détecter la promesse d’action sans outil',
    );

    const withMeta = parseBradResponseMeta(
      'Oui, je lance.\n<brad_meta>{"command":{"cmd":"uname -a","reason":"info"}}</brad_meta>',
    );
    assert.equal(
      detectPromisedActionWithoutToolCall(withMeta.cleanReply, withMeta),
      false,
      'Ne doit pas déclencher si un bloc <brad_meta> est présent',
    );

    const questionOnly = parseBradResponseMeta(
      'Je peux lancer une analyse complète de ton Mac. Veux-tu que je le fasse ?',
    );
    assert.equal(
      detectPromisedActionWithoutToolCall(questionOnly.cleanReply, questionOnly),
      false,
      'Ne doit pas déclencher sur une question posée à l’utilisateur',
    );

    const structuredReply = parseBradResponseMeta(
      'J’analyse les résultats :\n- CPU : Apple M3\n- RAM : 24 Go\n- Disque : 512 Go SSD',
    );
    assert.equal(
      detectPromisedActionWithoutToolCall(structuredReply.cleanReply, structuredReply),
      false,
      'Ne doit pas déclencher quand la réponse contient déjà une liste de résultats',
    );
  });

  it('protège claude-code contre E2BIG via --system-prompt-file + nettoyage garanti et fallback borné', () => {
    const small = prepareClaudeSystemPromptArg({
      systemPrompt: 'court prompt',
      bin: '/usr/bin/true',
      supportsFileFlag: true,
    });
    assert.deepEqual(small.flagArgs, ['--system-prompt', 'court prompt']);
    small.cleanup();

    const bigPrompt = 'A'.repeat(40_000);
    const viaFile = prepareClaudeSystemPromptArg({
      systemPrompt: bigPrompt,
      bin: '/usr/bin/true',
      supportsFileFlag: true,
    });
    assert.equal(viaFile.flagArgs[0], '--system-prompt-file');
    assert.ok(viaFile.tempFilePath && fs.existsSync(viaFile.tempFilePath));
    assert.equal(fs.readFileSync(viaFile.tempFilePath, 'utf8'), bigPrompt);
    viaFile.cleanup();
    assert.equal(fs.existsSync(viaFile.tempFilePath), false, 'Le fichier temp doit être supprimé après cleanup');

    const hugePrompt = 'B'.repeat(110_000);
    const fallback = prepareClaudeSystemPromptArg({
      systemPrompt: hugePrompt,
      bin: '/usr/bin/true',
      supportsFileFlag: false,
    });
    assert.equal(fallback.flagArgs[0], '--system-prompt');
    assert.ok(fallback.flagArgs[1].length <= 96_000, 'Doit rester sous la limite anti-E2BIG');
    assert.ok(fallback.overflowPrefix && fallback.overflowPrefix.includes('Suite du contexte système'));
    fallback.cleanup();
  });

  it('unifie les patterns sensibles (.kube, .docker, .gnupg, .netrc) et confine file_read autonome au workspace', () => {
    const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-hardening-ws-'));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-hardening-out-'));
    try {
      const wsFile = path.join(tmpWs, 'readme.txt');
      const outFile = path.join(outsideDir, 'notes.txt');
      fs.writeFileSync(wsFile, 'ok', 'utf8');
      fs.writeFileSync(outFile, 'outside', 'utf8');

      const policy = buildEnterprisePolicyConfig({
        preset: 'bedrock_strict',
        proAllowedProviders: ['bedrock', 'ollama'],
        persoAllowedProviders: ['claude-code', 'ollama'],
      });
      const gate = new PolicyGate(policy);

      for (const secretPath of [
        '~/.kube/config',
        '~/.docker/config.json',
        '~/.gnupg/secring.gpg',
        '~/.netrc',
        '~/.ssh/id_ed25519',
      ]) {
        assert.throws(
          () => resolveSafeFilePath(secretPath, tmpWs, 'pro', 'read', gate),
          (err: unknown) => (err as { code?: string }).code === 'POLICY_DENIED_PATH',
          `Doit bloquer ${secretPath}`,
        );
      }

      // Dans le workspace : lecture autonome autorisée
      const insideResolved = resolveSafeFilePath('readme.txt', tmpWs, 'pro', 'read', gate, undefined, {
        requireAuthorizedRoot: true,
      });
      assert.equal(insideResolved, fs.realpathSync(wsFile));

      // Hors workspace en mode autonome : escalade HITL explicite requise
      assert.throws(
        () =>
          resolveSafeFilePath(outFile, tmpWs, 'pro', 'read', gate, undefined, {
            requireAuthorizedRoot: true,
          }),
        (err: unknown) => (err as { code?: string }).code === 'POLICY_TIER2_APPROVAL_REQUIRED',
      );

      // Hors workspace avec approbation humaine (requireAuthorizedRoot=false) : autorisé (non sensible)
      const approvedResolved = resolveSafeFilePath(outFile, tmpWs, 'pro', 'read', gate, undefined, {
        requireAuthorizedRoot: false,
      });
      assert.equal(approvedResolved, fs.realpathSync(outFile));
    } finally {
      fs.rmSync(tmpWs, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it('survit à un secrets.json corrompu sans planter le démarrage du moteur', () => {
    const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-corrupt-secrets-'));
    try {
      fs.writeFileSync(path.join(tmpState, 'secrets.json'), '{not valid json!!!', 'utf8');
      const vault = new SecretsVault(tmpState);
      assert.equal(vault.has('any_key'), false);
      vault.set('test_key', 'secret_value_12345');
      assert.equal(vault.getRaw('test_key'), 'secret_value_12345');
    } finally {
      fs.rmSync(tmpState, { recursive: true, force: true });
    }
  });

  it('renforce le DLP (JWT nus, AWS secret, GCP private_key_id, SaaS) et réhydrate insensible à la casse', () => {
    const dlp = new DlpShield();
    const jwt = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const text = [
      `token=${jwt}`,
      'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      '"private_key_id": "a1b2c3d4e5f60718293a4b5c6d7e8f90"',
      'webhook=whsec_1234567890abcdef123456',
    ].join('\n');

    const { redacted, findings } = dlp.scanText(text);
    assert.equal(redacted.includes('eyJhbGciOi'), false);
    assert.equal(redacted.includes('wJalrXUtnFEMI'), false);
    assert.equal(redacted.includes('a1b2c3d4e5f60718293a4b5c6d7e8f90'), false);
    assert.equal(redacted.includes('whsec_1234567890'), false);
    assert.ok(findings.size >= 4, `Doit détecter les 4 catégories de secrets (trouvé ${findings.size})`);

    const pseudo = new TurnDlpPseudonymizer(['Projet_Éclair']);
    const p1 = pseudo.pseudonymizeText('Architecture de Projet_Éclair prête.');
    assert.equal(p1.text, 'Architecture de [DLP:CONFIDENTIEL_1] prête.');
    const r1 = pseudo.rehydrateText('Voici la revue pour [dlp:confidentiel_1].');
    assert.equal(r1.text, 'Voici la revue pour Projet_Éclair.');
  });

  it('expose buildFingerprint sur /health, pose les headers de sécurité HTTP et réussit `brad demo --offline`', async () => {
    const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-health-sec-'));
    const repoRoot = path.resolve(process.cwd(), '..');
    const orch = new BradOrchestrator({
      brainRoot: path.join(repoRoot, 'brain'),
      stateDir: tmpState,
    });
    const fixtureUi = path.join(tmpState, 'ui-fixture');
    fs.mkdirSync(fixtureUi, { recursive: true });
    fs.writeFileSync(
      path.join(fixtureUi, 'index.html'),
      '<!doctype html><html><head></head><body>BradLePiTt</body></html>',
    );
    const server = createEngineServer(orch, {
      uiRoot: fixtureUi,
      authToken: 'test-token-123456',
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      const hRes = await fetch(`http://127.0.0.1:${port}/health`);
      assert.equal(hRes.status, 200);
      const health = (await hRes.json()) as {
        ok: boolean;
        pid?: number;
        startedAt?: string;
        buildFingerprint?: string;
      };
      assert.equal(health.ok, true);
      assert.equal(typeof health.pid, 'number');
      assert.equal(typeof health.startedAt, 'string');
      assert.equal(typeof health.buildFingerprint, 'string');

      const uiRes = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(uiRes.status, 200);
      assert.equal(uiRes.headers.get('x-frame-options'), 'DENY');
      assert.ok(uiRes.headers.get('content-security-policy')?.includes("frame-ancestors 'none'"));

      const logs: string[] = [];
      const demo = await runBradDemoShowcase({
        offline: true,
        nonInteractive: true,
        useColor: false,
        cwd: repoRoot,
        log: (l) => logs.push(l),
      });
      assert.equal(demo.dlpPassed, true);
      assert.equal(demo.securityGatePassed, true);
      assert.equal(demo.blockedChecks.length, 4);
      assert.ok(logs.some((l) => l.includes('[DLP:CONFIDENTIEL_1]')));
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpState, { recursive: true, force: true });
    }
  });
});
