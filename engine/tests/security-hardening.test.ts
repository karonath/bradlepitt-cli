import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BrainLoader } from '../src/brain-loader.js';
import { BradOrchestrator } from '../src/orchestrator.js';
import { PolicyGate } from '../src/policy-gate.js';
import { createEngineServer } from '../src/server.js';
import { classifyCommand, runLocalTerminalCommand } from '../src/terminal-runner.js';
import { PolicyError } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

describe('Red-Team Security Hardening — CSRF, DNS Rebinding, Symlinks & Shell Escape', () => {
  it('bloque CSRF Origin externe, Sec-Fetch-Site cross-site, text/plain CSRF et Host spoofing (DNS Rebinding)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-sec-http-'));
    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: path.join(tmp, 'state'),
    });
    const server = createEngineServer(orch);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. CSRF POST depuis origine externe
      const csrfRes = await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'https://evil.example',
        },
        body: JSON.stringify({ mode: 'perso' }),
      });
      assert.equal(csrfRes.status, 403);

      // 2. CSRF text/plain sans preflight
      const plainRes = await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: {
          'content-type': 'text/plain',
          origin: baseUrl,
        },
        body: JSON.stringify({ mode: 'perso' }),
      });
      assert.equal(plainRes.status, 415);

      // 3. Requête cross-site Sec-Fetch-Site bloquée même en GET
      const crossGet = await fetch(`${baseUrl}/api/sessions`, {
        headers: { 'sec-fetch-site': 'cross-site' },
      });
      assert.equal(crossGet.status, 403);

      // 3b. Endpoints presse-papiers locaux protégés contre CSRF / Origin externe / text/plain
      const clipCsrf = await fetch(`${baseUrl}/api/clipboard/read`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
        body: '{}',
      });
      assert.equal(clipCsrf.status, 403);

      const clipPlain = await fetch(`${baseUrl}/api/clipboard/write`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain', origin: baseUrl },
        body: '{"text":"x"}',
      });
      assert.equal(clipPlain.status, 415);

      const clipBadBody = await fetch(`${baseUrl}/api/clipboard/write`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: baseUrl },
        body: '{}',
      });
      assert.equal(clipBadBody.status, 400);

      // 4. DNS Rebinding (en-tête Host usurpé via client http brut)
      const rebindStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port,
            path: '/api/sessions',
            method: 'GET',
            headers: { Host: `attacker.evil:${port}` },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end();
      });
      assert.equal(rebindStatus, 403, 'DNS Rebinding avec Host externe doit être bloqué en 403');

      // 5. Requête légitime locale passe normalement
      const okRes = await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: baseUrl,
        },
        body: JSON.stringify({ mode: 'perso' }),
      });
      assert.equal(okRes.status, 201);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('bloque find -delete/-exec en Tier 0, bloque cat cross-mode PRO depuis PERSO et nettoie les secrets de env', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-sec-term-'));
    const proDir = path.join(tmp, 'pro-zone');
    const persoDir = path.join(tmp, 'perso-zone');
    fs.mkdirSync(proDir, { recursive: true });
    fs.mkdirSync(persoDir, { recursive: true });
    const proSecretFile = path.join(proDir, 'client-secret.txt');
    fs.writeFileSync(proSecretFile, 'TOP_SECRET_PRO', 'utf8');

    const brain = new BrainLoader(BRAIN_ROOT).loadCore();
    const policyGate = new PolicyGate(brain.policy);
    const zones = {
      genericRepoRoot: path.join(tmp, 'generic'),
      proRoots: [proDir],
      persoRoots: [persoDir],
    };

    // 1. find -delete et find -exec rm {} + ne doivent JAMAIS être Tier 0
    assert.equal(classifyCommand('find . -delete').tier, 'tier2_sensitive');
    assert.equal(classifyCommand('find . -name "*.tmp" -exec rm {} +').tier, 'tier2_sensitive');
    await assert.rejects(
      () =>
        runLocalTerminalCommand({
          command: 'find . -delete',
          cwd: persoDir,
          approved: false,
          mode: 'perso',
          policyGate,
          zones,
        }),
      (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_TIER2_APPROVAL_REQUIRED',
    );

    // 2. cat /pro-zone/client-secret.txt depuis cwd PERSO bloqué par PolicyGate
    await assert.rejects(
      () =>
        runLocalTerminalCommand({
          command: `cat ${proSecretFile}`,
          cwd: persoDir,
          approved: false,
          mode: 'perso',
          policyGate,
          zones,
        }),
      (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_DENIED_PATH',
    );

    // 3. Variables secrètes purgées de l'env du sous-processus
    const prevKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test-do-not-leak-999999';
    try {
      const res = await runLocalTerminalCommand({
        command: 'node -e "console.log(process.env.ANTHROPIC_API_KEY || \'CLEAN\')"',
        cwd: persoDir,
        approved: true,
        mode: 'perso',
        policyGate,
        zones,
      });
      assert.equal(res.stdout.trim(), 'CLEAN', 'Les clés API ne doivent jamais fuiter dans env du shell enfant');
    } finally {
      if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevKey;
    }
  });

  it('empêche tout contournement PRO <-> PERSO par lien symbolique dans PolicyGate.classifyPath()', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-sec-symlink-'));
    const proDir = path.join(tmp, 'pro-vault');
    const persoDir = path.join(tmp, 'perso-vault');
    fs.mkdirSync(proDir, { recursive: true });
    fs.mkdirSync(persoDir, { recursive: true });

    const proFile = path.join(proDir, 'contrat.md');
    fs.writeFileSync(proFile, 'CONFIDENTIEL', 'utf8');
    const sneakyLink = path.join(persoDir, 'innocent.md');
    fs.symlinkSync(proFile, sneakyLink);

    const brain = new BrainLoader(BRAIN_ROOT).loadCore();
    const policyGate = new PolicyGate(brain.policy);
    const zones = {
      genericRepoRoot: path.join(tmp, 'generic'),
      proRoots: [proDir],
      persoRoots: [persoDir],
    };

    assert.equal(policyGate.classifyPath(sneakyLink, zones), 'pro', 'Un symlink vers PRO doit être classé PRO');
    assert.throws(
      () => policyGate.assertFileAccessAllowed('perso', 'read', sneakyLink, zones),
      (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_DENIED_PATH',
    );
  });
});
