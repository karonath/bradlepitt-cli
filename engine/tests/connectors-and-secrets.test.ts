import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BradOrchestrator } from '../src/orchestrator.js';
import { createEngineServer } from '../src/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const brainRoot = path.join(repoRoot, 'brain');
const uiRoot = path.join(repoRoot, 'ui');

describe('Bolt 4 — Coffre Secrets hors-LLM, Connecteurs MCP/API & Enforcement Tiers', () => {
  it('stocke les secrets en 0600 sans jamais exposer de valeur brute et active un provider LLM à chaud', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-bolt4-'));
    const orchestrator = new BradOrchestrator({
      brainRoot,
      stateDir: tmpDir,
    });
    const server = createEngineServer(orchestrator, { uiRoot });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. Enregistrer une clé fictive Anthropic dans le coffre via l'API UI
      const secretValue = 'sk-ant-fake-super-secret-987654';
      const putRes = await fetch(`${baseUrl}/api/secrets/llm%3Aanthropic_api_key`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ value: secretValue }),
      });
      assert.equal(putRes.status, 200);
      const putData = (await putRes.json()) as {
        hasSecret: boolean;
        maskedPreview: string;
        value?: string;
      };
      assert.equal(putData.hasSecret, true);
      assert.equal(putData.value, undefined, 'La valeur brute ne doit jamais être retournée');
      assert.doesNotMatch(putData.maskedPreview, /super-secret/);

      // 2. Vérifier permissions POSIX 0600 sur secrets.json
      const secretFile = path.join(tmpDir, 'secrets.json');
      const mode = fs.statSync(secretFile).mode & 0o777;
      assert.equal(mode, 0o600);

      // 3. GET /api/secrets ne fuit aucune valeur brute
      const listRes = await fetch(`${baseUrl}/api/secrets`);
      const listText = await listRes.text();
      assert.equal(listText.includes(secretValue), false);

      // 4. Le provider Anthropic passe immédiatement à configured: true à chaud !
      const cfgRes = await fetch(`${baseUrl}/api/config`);
      const cfg = (await cfgRes.json()) as {
        providers: Array<{ id: string; configured: boolean }>;
      };
      const anthropic = cfg.providers.find((p) => p.id === 'anthropic');
      assert.equal(anthropic?.configured, true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('applique PolicyGate (PRO vs PERSO) et Tier 2 sur un connecteur API REST & MCP HTTP réels', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-conn-'));

    // Petit serveur cible local jouant à la fois une API REST protégée et un endpoint MCP HTTP
    let receivedAuthHeader = '';
    const targetServer = http.createServer(async (req, res) => {
      receivedAuthHeader = String(req.headers.authorization ?? '');
      if (req.url === '/api/health' && req.method === 'GET') {
        if (receivedAuthHeader !== 'Bearer secret-pro-token-42') {
          res.writeHead(401, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: 'unauthorized' }));
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, service: 'mock-pro-api' }));
      }
      if (req.url === '/api/items' && req.method === 'POST') {
        res.writeHead(201, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ created: true }));
      }
      if (req.url === '/mcp' && req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } }));
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
    const targetAddr = targetServer.address();
    assert.ok(targetAddr && typeof targetAddr === 'object');
    const targetBase = `http://127.0.0.1:${targetAddr.port}`;

    const orchestrator = new BradOrchestrator({ brainRoot, stateDir: tmpDir });
    const server = createEngineServer(orchestrator, { uiRoot });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. Créer un connecteur PRO (API REST read_write + Bearer)
      const createRes = await fetch(`${baseUrl}/api/connectors`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Mock Pro API',
          kind: 'rest_api',
          scope: 'pro',
          accessLevel: 'read_write',
          authType: 'bearer',
          baseUrl: targetBase,
          testPath: '/api/health',
        }),
      });
      assert.equal(createRes.status, 201);
      const conn = (await createRes.json()) as { id: string; secretKey: string };

      // 2. Stocker son token hors chat dans SecretsVault
      await fetch(`${baseUrl}/api/secrets/${encodeURIComponent(conn.secretKey)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ value: 'secret-pro-token-42' }),
      });

      // 3. En mode PERSO : le connecteur PRO apparaît "blocked_by_mode" et le test renvoie 403
      const listPersoRes = await fetch(`${baseUrl}/api/connectors?mode=perso`);
      const listPerso = (await listPersoRes.json()) as {
        connectors: Array<{ id: string; effectiveStatus: string }>;
      };
      assert.equal(listPerso.connectors[0].effectiveStatus, 'blocked_by_mode');

      const testPersoRes = await fetch(`${baseUrl}/api/connectors/${conn.id}/test`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'perso' }),
      });
      assert.equal(testPersoRes.status, 403);

      // 4. En mode PRO : le test lecture seule injecte le Bearer secret et passe au vert (ok)
      const testProRes = await fetch(`${baseUrl}/api/connectors/${conn.id}/test`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'pro' }),
      });
      assert.equal(testProRes.status, 200);
      const testedPro = (await testProRes.json()) as { effectiveStatus: string };
      assert.equal(testedPro.effectiveStatus, 'ok');
      assert.equal(receivedAuthHeader, 'Bearer secret-pro-token-42');

      // 5. Tier 2 : un POST sans approved: true est BLOQUÉ en 403
      const unapprovedWrite = await fetch(`${baseUrl}/api/connectors/${conn.id}/execute`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'pro', method: 'POST', path: '/api/items', body: { a: 1 } }),
      });
      assert.equal(unapprovedWrite.status, 403);
      const writeErr = (await unapprovedWrite.json()) as { code: string };
      assert.equal(writeErr.code, 'POLICY_TIER2_APPROVAL_REQUIRED');

      // 6. Avec validation explicite (approved: true), l'écriture passe
      const approvedWrite = await fetch(`${baseUrl}/api/connectors/${conn.id}/execute`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: 'pro',
          method: 'POST',
          path: '/api/items',
          body: { a: 1 },
          approved: true,
        }),
      });
      assert.equal(approvedWrite.status, 200);
      const writeOk = (await approvedWrite.json()) as { status: number; body: { created: boolean } };
      assert.equal(writeOk.status, 201);
      assert.equal(writeOk.body.created, true);

      // 7. Connecteur MCP Streamable HTTP commun : handshake initialize -> ok
      const mcpCreateRes = await fetch(`${baseUrl}/api/connectors`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Mock MCP HTTP',
          kind: 'mcp_http',
          scope: 'common',
          url: `${targetBase}/mcp`,
        }),
      });
      const mcpConn = (await mcpCreateRes.json()) as { id: string };
      const mcpTestRes = await fetch(`${baseUrl}/api/connectors/${mcpConn.id}/test`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'perso' }),
      });
      const mcpTested = (await mcpTestRes.json()) as { effectiveStatus: string };
      assert.equal(mcpTested.effectiveStatus, 'ok');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await new Promise<void>((resolve) => targetServer.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
