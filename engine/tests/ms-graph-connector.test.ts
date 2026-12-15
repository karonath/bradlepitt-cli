import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BrainLoader } from '../src/brain-loader.js';
import {
  classifyMcpToolTier,
  ConnectorManager,
  expandBrowserProfilePlaceholders,
} from '../src/connector-manager.js';
import {
  getValidMsGraphAccessToken,
  msGraphSecretKeyForConnector,
} from '../src/ms-graph-auth.js';
import { PolicyGate } from '../src/policy-gate.js';
import { SecretsVault } from '../src/secrets-vault.js';
import { PolicyError } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

describe('Connecteur Microsoft 365 / Graph — OAuth2 Device Code, Refresh Auto & Étanchéité PRO', () => {
  it('exécute le Device Code Flow complet, stocke les tokens en coffre 0600, rafraîchit automatiquement et isole PRO/PERSO', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-msgraph-'));
    try {
      const brain = new BrainLoader(BRAIN_ROOT).loadCore();
      const policyGate = new PolicyGate(brain.policy);
      const secrets = new SecretsVault(tmp);
      const cm = new ConnectorManager(policyGate, secrets, tmp);

      // 1. Crée le connecteur Microsoft 365 en scope PRO uniquement (lecture seule par défaut)
      const created = cm.upsert({
        id: 'ms365-pro',
        name: 'Microsoft 365 / Graph',
        kind: 'rest_api',
        scope: 'pro',
        accessLevel: 'read_only',
        authType: 'oauth2_ms_graph',
        baseUrl: 'https://graph.microsoft.com',
        testPath: '/v1.0/me',
        oauthConfig: {
          tenantId: 'organizations',
          clientId: '11111111-2222-3333-4444-555555555555',
        },
      });
      assert.equal(created.hasSecret, false);
      assert.match(created.secretPreview ?? '', /non connecté/i);

      // 2. Étanchéité PRO : impossible de démarrer OAuth2 MS365 depuis une session PERSO !
      await assert.rejects(
        () => cm.startMsGraphLogin('ms365-pro', 'perso'),
        (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_DENIED_SCOPE',
      );

      // 3. Démarrage Device Code Flow en mode PRO
      let pollAttempts = 0;
      const mockOAuthFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = String(init?.body ?? '');
        if (url.includes('/oauth2/v2.0/devicecode')) {
          assert.match(body, /client_id=11111111-2222-3333-4444-555555555555/);
          assert.match(body, /Mail\.Read/);
          return new Response(
            JSON.stringify({
              device_code: 'dev_code_secret_xyz',
              user_code: 'BRAD-7742',
              verification_uri: 'https://microsoft.com/devicelogin',
              expires_in: 900,
              interval: 5,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/oauth2/v2.0/token') && body.includes('device_code')) {
          pollAttempts += 1;
          if (pollAttempts === 1) {
            return new Response(JSON.stringify({ error: 'authorization_pending' }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(
            JSON.stringify({
              access_token: 'ms_access_token_initial_123',
              refresh_token: 'ms_refresh_token_abc',
              expires_in: 3600,
              scope: 'User.Read Mail.Read Calendars.Read',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/oauth2/v2.0/token') && body.includes('grant_type=refresh_token')) {
          assert.match(body, /refresh_token=ms_refresh_token_abc/);
          return new Response(
            JSON.stringify({
              access_token: 'ms_access_token_refreshed_456',
              refresh_token: 'ms_refresh_token_rotated_def',
              expires_in: 3600,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('not found', { status: 404 });
      }) as unknown as typeof fetch;

      const flow = await cm.startMsGraphLogin('ms365-pro', 'pro', mockOAuthFetch);
      assert.equal(flow.userCode, 'BRAD-7742');
      assert.equal(flow.verificationUri, 'https://microsoft.com/devicelogin');

      // 4. Poll #1 -> authorization_pending ; Poll #2 -> connected
      const p1 = await cm.pollMsGraphLogin('ms365-pro', 'pro', flow.flowId, mockOAuthFetch);
      assert.equal(p1.status, 'pending');
      const p2 = await cm.pollMsGraphLogin('ms365-pro', 'pro', flow.flowId, mockOAuthFetch);
      assert.equal(p2.status, 'connected');

      // 5. Aucun token brut dans connectors.json ni dans la vue UI
      const connectorsDisk = fs.readFileSync(path.join(tmp, 'connectors.json'), 'utf8');
      assert.doesNotMatch(connectorsDisk, /ms_access_token_initial_123/);
      assert.doesNotMatch(connectorsDisk, /ms_refresh_token_abc/);

      const proViews = cm.list('pro');
      const view = proViews.find((v) => v.id === 'ms365-pro');
      assert.equal(view?.hasSecret, true);
      assert.doesNotMatch(view?.secretPreview ?? '', /ms_access_token/);

      // En mode PERSO, le connecteur PRO est physiquement bloqué
      const persoView = cm.list('perso').find((v) => v.id === 'ms365-pro');
      assert.equal(persoView?.effectiveStatus, 'blocked_by_mode');

      // 6. Token proche expiration -> renouvellement automatique transparent via refresh_token
      secrets.set(
        msGraphSecretKeyForConnector('ms365-pro'),
        JSON.stringify({
          accessToken: 'ms_access_token_expired',
          refreshToken: 'ms_refresh_token_abc',
          expiresAt: Date.now() - 10_000,
          updatedAt: new Date().toISOString(),
        }),
      );
      const refreshed = await getValidMsGraphAccessToken({
        connectorId: 'ms365-pro',
        config: {
          tenantId: 'organizations',
          clientId: '11111111-2222-3333-4444-555555555555',
        },
        accessLevel: 'read_only',
        secrets,
        fetchImpl: mockOAuthFetch,
      });
      assert.equal(refreshed, 'ms_access_token_refreshed_456');

      // 7. Garde-fou écriture : POST /v1.0/me/sendMail refusé sur connecteur read_only
      await assert.rejects(
        () =>
          cm.executeRestCall('ms365-pro', 'pro', {
            method: 'POST',
            path: '/v1.0/me/sendMail',
            body: { message: { subject: 'Test' } },
            approved: true,
          }),
        (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_TIER2_APPROVAL_REQUIRED',
      );

      // 8. Déconnexion purge le coffre
      const disc = cm.disconnectMsGraph('ms365-pro', 'pro');
      assert.equal(disc.hasSecret, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('gère les sessions MCP Stdio persistantes (navigateur), les profils PRO isolés et les tiers Playwright', async () => {
    // 1. Classification stricte des outils navigateur (lectures Tier 0 vs clics/saisies Tier 2)
    assert.equal(classifyMcpToolTier('browser_navigate'), 'tier0_readonly');
    assert.equal(
      classifyMcpToolTier('browser_navigate', { destructiveHint: true }),
      'tier0_readonly',
      'browser_navigate doit rester Tier 0 même si @playwright/mcp met destructiveHint=true par défaut',
    );
    assert.equal(classifyMcpToolTier('browser_snapshot'), 'tier0_readonly');
    assert.equal(classifyMcpToolTier('browser_tabs', { destructiveHint: true }), 'tier0_readonly');
    assert.equal(classifyMcpToolTier('browser_click'), 'tier2_sensitive');
    assert.equal(classifyMcpToolTier('browser_type'), 'tier2_sensitive');
    assert.equal(classifyMcpToolTier('browser_fill_form'), 'tier2_sensitive');
    assert.equal(classifyMcpToolTier('browser_evaluate'), 'tier2_sensitive');

    // 2. Placeholder profil navigateur PRO isolé (chmod 0700)
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-browser-mcp-'));
    try {
      const expanded = expandBrowserProfilePlaceholders(
        ['--user-data-dir', '{{BRAD_BROWSER_PROFILE_PRO}}'],
        tmp,
      );
      const expectedDir = path.join(tmp, 'browser-profiles', 'pro');
      assert.equal(expanded[1], expectedDir);
      assert.equal(fs.existsSync(expectedDir), true);

      // 3. Session MCP Stdio persistante : 2 appels successifs conservent le même processus + état en RAM
      const mockScript = path.join(tmp, 'mock-browser-mcp.mjs');
      fs.writeFileSync(
        mockScript,
        `
import readline from 'node:readline';
let count = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26' } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'browser_snapshot', description: 'Lire la page' }, { name: 'browser_click', description: 'Cliquer' }] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    count += 1;
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { callNumber: count, pid: process.pid } }) + '\\n');
  }
});
`,
        'utf8',
      );

      const brain = new BrainLoader(BRAIN_ROOT).loadCore();
      const cm = new ConnectorManager(new PolicyGate(brain.policy), new SecretsVault(tmp), tmp);
      cm.upsert({
        id: 'browser-pro',
        name: 'Navigateur Brad PRO',
        kind: 'mcp_stdio',
        scope: 'pro',
        accessLevel: 'read_write',
        command: process.execPath,
        args: [mockScript],
        persistentSession: true,
      });

      const tested = await cm.testConnector('browser-pro', 'pro');
      assert.equal(tested.effectiveStatus, 'ok');
      assert.equal(tested.cachedTools?.length, 2);

      const call1 = await cm.callMcpTool('browser-pro', 'pro', { toolName: 'browser_snapshot' });
      const call2 = await cm.callMcpTool('browser-pro', 'pro', { toolName: 'browser_snapshot' });
      assert.equal((call1.result as { callNumber: number }).callNumber, 1);
      assert.equal((call2.result as { callNumber: number }).callNumber, 2);
      assert.equal(
        (call1.result as { pid: number }).pid,
        (call2.result as { pid: number }).pid,
        'Les appels successifs doivent réutiliser la même session navigateur persistante',
      );

      // Clic sans validation Tier 2 -> bloqué en dur
      await assert.rejects(
        () => cm.callMcpTool('browser-pro', 'pro', { toolName: 'browser_click', approved: false }),
        (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_TIER2_APPROVAL_REQUIRED',
      );

      cm.remove('browser-pro');
      cm.dispose();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
