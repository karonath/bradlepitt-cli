import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BrainLoader } from '../src/brain-loader.js';
import {
  compactActivityLabel,
  createTerminalMarkdownStreamer,
  formatCompactTokenCount,
  isNoisyInternalActivity,
  parseChatSlashCommand,
} from '../src/cli-chat.js';
import { buildKbGuidePrompt, installKbMcpIntoExternalClient, maskKbToken, runBradKbDemo } from '../src/cli-kb.js';
import {
  FsGitKbStorageAdapter,
  generateKbBlueprint,
  KbError,
  KbHubClient,
  KbHubHttpServer,
  KbSecurityGuard,
  LocalTokenKbAuthAdapter,
  OidcJwksKbAuthAdapter,
  runKbHubDiagnostics,
  startKbHubStandalone,
  writeKbBlueprintToDir,
} from '../src/kb-hub/index.js';
import { SessionStore } from '../src/session-store.js';
import { SessionRecord } from '../src/types.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function signRs256Jwt(
  payload: Record<string, unknown>,
  privateKey: crypto.KeyObject,
  kid = 'k1',
): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }), 'utf8').toString(
    'base64url',
  );
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto
    .sign('RSA-SHA256', Buffer.from(`${header}.${body}`, 'utf8'), privateKey)
    .toString('base64url');
  return `${header}.${body}.${sig}`;
}

test('Architecture isolation: engine/src/kb-hub/ only imports Node built-ins, local kb-hub files, and allowlisted pure utils', () => {
  const repoRoot = path.resolve(process.cwd(), '..');
  const kbHubDir = path.join(repoRoot, 'engine', 'src', 'kb-hub');
  assert.ok(fs.existsSync(kbHubDir), 'kb-hub directory must exist');

  const allowedParentImports = new Set([
    '../dlp-shield.js',
    '../document-reader.js',
    '../atomic-fs.js',
  ]);

  const tsFiles = fs.readdirSync(kbHubDir).filter((f) => f.endsWith('.ts'));
  assert.ok(tsFiles.length >= 6, 'Expected isolated kb-hub TypeScript files');

  for (const file of tsFiles) {
    const raw = fs.readFileSync(path.join(kbHubDir, file), 'utf8');
    // Retire les chaînes template multilignes (ex. blueprints générés) tout en gardant tous les vrais imports TS
    const content = raw.replace(/`(?:\\[\s\S]|[^`\\])*`/g, '""');
    const specifierRe = /^\s*(?:import|export)\s+[\s\S]*?from\s+['"]([^'"]+)['"]/gm;
    let match: RegExpExecArray | null;
    while ((match = specifierRe.exec(content)) !== null) {
      const spec = match[1];
      if (spec.startsWith('node:') || spec.startsWith('./')) continue;
      assert.ok(
        allowedParentImports.has(spec),
        `Violation d'isolation dans kb-hub/${file} : import hors liste blanche "${spec}"`,
      );
    }
  }
});

test('Skill knowledge-hub is discovered cleanly by BrainLoader and stays 100% generic', () => {
  const repoRoot = path.resolve(process.cwd(), '..');
  const loader = new BrainLoader(path.join(repoRoot, 'brain'));
  const loaded = loader.loadCore();
  const skill = loaded.skills.find((s) => s.name === 'knowledge-hub');
  assert.ok(skill, 'Skill knowledge-hub must be loaded by BrainLoader');
  assert.equal(skill.scope, 'common');
  assert.equal(skill.tier, 'tier1_batch_approval');

  const filesToCheck = [
    path.join(repoRoot, 'brain', 'skills', 'knowledge-hub', 'SKILL.md'),
    path.join(repoRoot, 'docs', 'inception-knowledge-hub.md'),
    path.join(repoRoot, 'engine', 'src', 'cli-kb.ts'),
  ];
  for (const file of filesToCheck) {
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.length > 200, `Fichier attendu non vide : ${file}`);
    assert.ok(!/AKIA[0-9A-Z]{16}/.test(text) || file.endsWith('cli-kb.ts'), `Aucun secret dur dans ${file}`);
  }
});

test('kb-hub standalone full lifecycle: profiles, DLP block, concurrency, inbox->verified, data plane, anti-exfil, RGPD purge', async () => {
  const tmpDir = makeTempDir('brad-kb-e2e-');
  const bundle = await startKbHubStandalone({
    rootDir: tmpDir,
    host: '127.0.0.1',
    port: 0,
    dlpMode: 'block',
    authMode: 'local',
    initialTenants: ['acme', 'globex'],
  });

  try {
    const tokens = bundle.localTokens!.tokens;
    const adminTok = tokens.find((t) => t.role === 'admin')!.token;
    const contribTok = tokens.find((t) => t.role === 'contributor')!.token;
    const readerTok = tokens.find((t) => t.role === 'reader')!.token;
    const agentTok = tokens.find((t) => t.role === 'agent_ingest')!.token;

    const admin = new KbHubClient({ baseUrl: bundle.server.url, token: adminTok, mcpPath: '/mcp/admin' });
    const contrib = new KbHubClient({
      baseUrl: bundle.server.url,
      token: contribTok,
      mcpPath: '/mcp/contributor',
    });
    const reader = new KbHubClient({
      baseUrl: bundle.server.url,
      token: readerTok,
      mcpPath: '/mcp/readonly',
    });
    const agent = new KbHubClient({
      baseUrl: bundle.server.url,
      token: agentTok,
      mcpPath: '/mcp/agent-ingest',
    });

    // 1. Endpoints MCP profilés filtrent strictement tools/list
    const readonlyTools = (await reader.listTools()).map((t) => t.name);
    assert.ok(readonlyTools.includes('kb_read'));
    assert.ok(readonlyTools.includes('kb_grep'));
    assert.ok(!readonlyTools.includes('kb_write'));
    assert.ok(!readonlyTools.includes('kb_tenant_manage'));

    const agentTools = (await agent.listTools()).map((t) => t.name);
    assert.ok(agentTools.includes('kb_write'));
    assert.ok(!agentTools.includes('kb_promote'));
    assert.ok(!agentTools.includes('kb_tenant_manage'));
    assert.ok(!agentTools.includes('kb_rollback'));

    // 2. DLP bloquant côté serveur : secret rejeté sans écriture disque
    await assert.rejects(
      () =>
        contrib.callTool('kb_write', {
          tenant: 'acme',
          path: 'verified/architecture/leak.md',
          content: 'Secret accidentel : AKIAIOSFODNN7EXAMPLE',
        }),
      (err: unknown) => err instanceof KbError && err.code === 'DLP_BLOCKED',
    );
    assert.ok(
      !fs.existsSync(path.join(tmpDir, 'tenants', 'acme', 'verified', 'architecture', 'leak.md')),
      'Le fichier bloqué par DLP ne doit jamais être écrit sur disque',
    );

    // 3. Optimistic locking (expectedSha) + écriture propre
    const w1 = await contrib.callTool<{ sha256: string; commitHash: string }>('kb_write', {
      tenant: 'acme',
      path: 'verified/architecture/platform.md',
      content: '# Plateforme Acme\nLigne 2: ECS Fargate\nLigne 3: OIDC Entra\n',
      expectedSha: '',
      message: 'Initial platform doc',
    });
    assert.ok(w1.sha256.length === 64);

    await assert.rejects(
      () =>
        contrib.callTool('kb_write', {
          tenant: 'acme',
          path: 'verified/architecture/platform.md',
          content: 'Écrasement aveugle',
          expectedSha: '0000000000000000000000000000000000000000000000000000000000000000',
        }),
      (err: unknown) => err instanceof KbError && err.code === 'CONFLICT',
    );

    const w2 = await contrib.callTool<{ sha256: string; commitHash: string }>('kb_write', {
      tenant: 'acme',
      path: 'verified/architecture/platform.md',
      content: '# Plateforme Acme\nLigne 2: ECS Fargate v2\nLigne 3: OIDC standard\n',
      expectedSha: w1.sha256,
      message: 'Upgrade to v2',
    });
    assert.notEqual(w2.sha256, w1.sha256);

    // 4. Concurrence parallèle sur le même tenant (0 crash .git/index.lock)
    const parallelWrites = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        contrib.callTool<{ commitHash: string }>('kb_write', {
          tenant: 'acme',
          path: `verified/decisions/adr-0${i + 1}.md`,
          content: `# ADR 0${i + 1}\nDécision concurrente #${i + 1} validée.\n`,
        }),
      ),
    );
    assert.equal(parallelWrites.length, 6);

    // 5. Recherche agentique grep + FTS5 + lecture par lignes
    const grepRes = await reader.callTool<{ hits: Array<{ path: string; line: number }> }>('kb_grep', {
      tenant: 'acme',
      pattern: 'Fargate v2',
    });
    assert.equal(grepRes.hits.length, 1);
    assert.equal(grepRes.hits[0].line, 2);

    const searchRes = await reader.callTool<{ hits: Array<{ path: string; excerpt: string }> }>(
      'kb_search',
      {
        tenant: 'acme',
        query: 'plateforme OIDC',
      },
    );
    assert.ok(searchRes.hits.some((h) => h.path === 'verified/architecture/platform.md'));

    const partialRead = await reader.callTool<{ content: string; startLine: number; endLine: number }>(
      'kb_read',
      {
        tenant: 'acme',
        path: 'verified/architecture/platform.md',
        startLine: 2,
        endLine: 2,
      },
    );
    assert.equal(partialRead.content, 'Ligne 2: ECS Fargate v2');

    // 6. Sas inbox/ pour agent autonome + blocage verified/ + promote humain
    await assert.rejects(
      () =>
        agent.callTool('kb_write', {
          tenant: 'acme',
          path: 'verified/decisions/hack.md',
          zone: 'verified',
          content: 'Agent ne doit pas écrire ici',
        }),
      (err: unknown) => err instanceof KbError && err.code === 'FORBIDDEN',
    );

    await agent.callTool('kb_write', {
      tenant: 'acme',
      path: 'inbox/meeting-sync.md',
      zone: 'inbox',
      content: '# Sync hebdo\n- Action : préparer le pilote MCP.\n',
      source: 'transcript',
    });

    const promoted = await contrib.callTool<{ toPath: string }>('kb_promote', {
      tenant: 'acme',
      inboxPath: 'inbox/meeting-sync.md',
      targetVerifiedPath: 'verified/decisions/sync-hebdo.md',
      note: 'Relu et validé',
    });
    assert.equal(promoted.toPath, 'verified/decisions/sync-hebdo.md');

    // 7. History + Rollback
    const hist = await reader.callTool<{ entries: Array<{ commitHash: string; diff?: string }> }>(
      'kb_history',
      {
        tenant: 'acme',
        path: 'verified/architecture/platform.md',
        includeDiff: true,
      },
    );
    assert.ok(hist.entries.length >= 2);
    assert.ok(hist.entries[0].diff && hist.entries[0].diff.includes('Fargate v2'));

    await contrib.callTool('kb_rollback', {
      tenant: 'acme',
      path: 'verified/architecture/platform.md',
      commitHash: w1.commitHash,
    });
    const afterRollback = await reader.callTool<{ content: string }>('kb_read', {
      tenant: 'acme',
      path: 'verified/architecture/platform.md',
    });
    assert.ok(afterRollback.content.includes('ECS Fargate\n'));

    // 8. Data Plane binaire (rejet DLP + upload propre + URL signée HMAC + rejet signature falsifiée)
    const leakAsset = path.join(tmpDir, 'leak.txt');
    fs.writeFileSync(leakAsset, 'Token interdit sk-ant-api03-1234567890abcdef1234567890');
    await assert.rejects(
      () => contrib.uploadAssetFile({ tenant: 'acme', filePath: leakAsset, mimeType: 'text/plain' }),
      (err: unknown) => err instanceof KbError && err.code === 'DLP_BLOCKED',
    );

    const cleanAsset = path.join(tmpDir, 'architecture-notes.txt');
    fs.writeFileSync(cleanAsset, 'Schéma réseau multi-tenant souverain et audit immuable.');
    const uploaded = (await contrib.uploadAssetFile({
      tenant: 'acme',
      filePath: cleanAsset,
      mimeType: 'text/plain',
    })) as { ok: boolean; asset: { assetPath: string; companionNotePath?: string } };
    assert.equal(uploaded.ok, true);
    assert.equal(uploaded.asset.assetPath, 'assets/architecture-notes.txt');
    assert.ok(uploaded.asset.companionNotePath?.startsWith('inbox/'));

    const dl = await reader.callTool<{ downloadUrl: string }>('kb_get_download_url', {
      tenant: 'acme',
      assetPath: 'assets/architecture-notes.txt',
      ttlSec: 60,
    });
    const dlRes = await fetch(dl.downloadUrl);
    assert.equal(dlRes.status, 200);
    assert.equal(await dlRes.text(), 'Schéma réseau multi-tenant souverain et audit immuable.');

    const tamperedRes = await fetch(`${dl.downloadUrl}tampered`);
    assert.equal(tamperedRes.status, 401);

    // 9. Purge RGPD intégrale sur globex
    const purge = await admin.callTool<{ tenant: string; removedFiles: number; removedIndexEntries: number }>(
      'kb_tenant_manage',
      { op: 'purge', tenant: 'globex', confirmPurge: true },
    );
    assert.equal(purge.tenant, 'globex');
    assert.ok(purge.removedFiles >= 1);
    assert.ok(!fs.existsSync(path.join(tmpDir, 'tenants', 'globex')));
    await assert.rejects(
      () => reader.callTool('kb_search', { tenant: 'globex', query: 'overview' }),
      (err: unknown) => err instanceof KbError && err.code === 'NOT_FOUND',
    );

    // 10. Audit log contient bien le blocage DLP et les opérations
    const audit = await admin.callTool<{ entries: Array<{ status: string; action: string }> }>(
      'kb_audit_tail',
      { limit: 50 },
    );
    assert.ok(audit.entries.some((e) => e.status === 'blocked_dlp'));
    assert.ok(audit.entries.some((e) => e.action === 'kb_tenant_purge'));
  } finally {
    await bundle.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Anti-exfiltration guard blocks burst reads and records anomaly_bulk_read in audit log', async () => {
  const tmpDir = makeTempDir('brad-kb-exfil-');
  const storage = new FsGitKbStorageAdapter(tmpDir, { dlpMode: 'block' });
  const security = new KbSecurityGuard({
    auditLogPath: path.join(tmpDir, 'audit.ndjson'),
    dlpMode: 'block',
    antiExfiltration: {
      windowMs: 60_000,
      maxReadsPerWindow: 3,
      maxBytesPerWindow: 1024 * 1024,
      maxDownloadUrlsPerWindow: 2,
    },
  });
  const auth = new LocalTokenKbAuthAdapter([
    {
      token: 'tok-reader',
      id: 'scraper@corp.local',
      displayName: 'Scraper Test',
      actorType: 'human',
      role: 'reader',
      allowedTenants: ['*'],
    },
  ]);
  const server = await new KbHubHttpServer({ storage, security, auth, port: 0 }).start();

  try {
    const client = new KbHubClient({ baseUrl: server.url, token: 'tok-reader', mcpPath: '/mcp/readonly' });
    await client.callTool('kb_read', { tenant: 'global', path: 'INDEX.md' });
    await client.callTool('kb_read', { tenant: 'global', path: 'INDEX.md' });
    await client.callTool('kb_read', { tenant: 'global', path: 'INDEX.md' });

    await assert.rejects(
      () => client.callTool('kb_read', { tenant: 'global', path: 'INDEX.md' }),
      (err: unknown) => err instanceof KbError && err.code === 'RATE_LIMITED',
    );

    const anomalies = security.listAudit({ status: 'anomaly' });
    assert.equal(anomalies.length, 1);
    assert.equal(anomalies[0].action, 'anomaly_bulk_read');
  } finally {
    await server.close();
    storage.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('OIDC JWKS auth adapter validates RS256 JWTs, maps roles/tenants, and serves RFC 9728 metadata', async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>), kid: 'rsa-test-1' };

  const adapter = new OidcJwksKbAuthAdapter({
    issuer: 'https://idp.example.test/v2.0',
    audience: 'api://brad-kb-hub',
    staticJwks: [jwk],
  });

  const now = Math.floor(Date.now() / 1000);
  const validJwt = signRs256Jwt(
    {
      iss: 'https://idp.example.test/v2.0',
      aud: 'api://brad-kb-hub',
      sub: 'user-42',
      upn: 'alice@example.test',
      name: 'Alice Architect',
      roles: ['kb.contributor'],
      kb_tenants: ['global', 'acme'],
      exp: now + 300,
    },
    privateKey,
    'rsa-test-1',
  );

  const actor = await adapter.authenticate(`Bearer ${validJwt}`);
  assert.ok(actor);
  assert.equal(actor.id, 'alice@example.test');
  assert.equal(actor.actorType, 'human');
  assert.equal(actor.role, 'contributor');
  assert.deepEqual(actor.allowedTenants, ['global', 'acme']);

  // Mauvaise audience -> rejeté
  const wrongAudJwt = signRs256Jwt(
    {
      iss: 'https://idp.example.test/v2.0',
      aud: 'api://other-service',
      sub: 'user-42',
      exp: now + 300,
    },
    privateKey,
    'rsa-test-1',
  );
  assert.equal(await adapter.authenticate(`Bearer ${wrongAudJwt}`), null);

  // Signature falsifiée -> rejeté
  assert.equal(await adapter.authenticate(`Bearer ${validJwt}x`), null);

  // Métadonnées OAuth 2.1 MCP RFC 9728
  const meta = adapter.describeProtectedResource('https://kb.example.test');
  assert.deepEqual(meta.authorization_servers, ['https://idp.example.test/v2.0']);
});

test('SessionStore zero-local-copy guard scrubs ephemeralRemote KB outputs before disk write', () => {
  const tmpState = makeTempDir('brad-session-ephemeral-');
  try {
    const store = new SessionStore(tmpState);
    const session: SessionRecord = {
      id: 'sess_ephemeral_kb_1',
      mode: 'pro',
      locked: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      crisisMode: false,
      messages: [
        {
          role: 'assistant',
          content: 'Synthèse prête.',
          timestamp: new Date().toISOString(),
          executedConnectors: [
            {
              connectorId: 'corp-kb',
              connectorName: 'Knowledge Hub',
              action: 'mcp_tool',
              label: 'kb_read',
              ok: true,
              durationMs: 22,
              outputPreview: 'DONNEE_CONFIDENTIELLE_CLIENT_NE_PAS_PERSISTER',
              autonomous: true,
              ephemeralRemote: true,
            },
          ],
        },
      ],
      lastReActCheckpoint: {
        status: 'completed',
        seenToolKeys: ['kb_read'],
        taintedByExternalContent: true,
        agenticTail: [
          {
            role: 'user',
            content: '### [Outil #1 · Knowledge Hub · kb_read]\nDONNEE_CONFIDENTIELLE_CLIENT_NE_PAS_PERSISTER',
          },
        ],
        savedAt: new Date().toISOString(),
      },
    };

    store.saveOne(session, [session]);
    const rawOnDisk = fs.readFileSync(
      path.join(tmpState, 'sessions', 'sess_ephemeral_kb_1.json'),
      'utf8',
    );
    assert.ok(
      !rawOnDisk.includes('DONNEE_CONFIDENTIELLE_CLIENT_NE_PAS_PERSISTER'),
      'Le contenu KB distant éphémère ne doit jamais être persisté en clair dans state/sessions/*.json',
    );
    assert.ok(rawOnDisk.includes('non persisté localement'));
  } finally {
    fs.rmSync(tmpState, { recursive: true, force: true });
  }
});

test('brad kb demo runs cleanly end-to-end with zero leftover artifacts (function + CLI binary)', async () => {
  const result = await runBradKbDemo(false);
  assert.equal(result.ok, true);
  assert.equal(result.dlpBlocked, true);
  assert.equal(result.agentVerifiedBlocked, true);
  assert.ok(result.grepHits >= 1);
  assert.ok(result.searchHits >= 1);
  assert.equal(result.purgedTenant, 'globex');

  const { spawnSync } = await import('node:child_process');
  const cliPath = path.resolve(process.cwd(), 'dist', 'src', 'cli.js');
  const proc = spawnSync(process.execPath, [cliPath, 'kb', 'demo'], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(proc.status, 0, `CLI brad kb demo failed: ${proc.stderr}`);
  assert.match(proc.stdout, /DLP serveur bloquant/);
  assert.match(proc.stdout, /Purge RGPD tenant "globex"/);
});

test('Terminal readability: Markdown streamer formats bold/italic/bullets live, filters noisy activity, and masks KB tokens', () => {
  const chunks: string[] = [];
  const streamer = createTerminalMarkdownStreamer({
    useColor: true,
    indent: '  ',
    maxWidth: 80,
    write: (s) => chunks.push(s),
  });
  streamer.push('## Titre\n- **Point fort** avec `code` et *nuance*\n1. Étape une');
  streamer.flush();
  const out = chunks.join('');
  assert.ok(!out.includes('**Point fort**'), 'Les marqueurs ** bruts doivent être rendus en gras ANSI');
  assert.ok(out.includes('Point fort'));
  assert.ok(out.includes('•'));
  assert.ok(out.includes('▸ Titre'));

  assert.equal(isNoisyInternalActivity('Réponse générée (claude-code/opus)'), true);
  assert.equal(isNoisyInternalActivity('Synthèse parallèle prête'), true);
  assert.equal(isNoisyInternalActivity('Terminal : $ ls -la (exit 0)'), false);
  assert.ok(compactActivityLabel('x'.repeat(120), 40).length <= 40);
  assert.equal(formatCompactTokenCount(12460), '12.5k');
  assert.equal(formatCompactTokenCount(950), '950');
  assert.equal(maskKbToken('kba_490e045dd1ec6adc02077be8916b26749206'), 'kba_490e…9206');
});

test('brad kb start -> status -> list -> stop works in a single terminal without blocking', async () => {
  const { spawnSync } = await import('node:child_process');
  const tmpRoot = makeTempDir('brad-kb-daemon-');
  const stateDir = path.join(tmpRoot, 'state');
  const hubDir = path.join(tmpRoot, 'hub');
  const cliPath = path.resolve(process.cwd(), 'dist', 'src', 'cli.js');
  const port = 43200 + Math.floor(Math.random() * 1000);
  const env = { ...process.env, BRAD_STATE_DIR: stateDir };

  try {
    const startRes = spawnSync(
      process.execPath,
      [cliPath, 'kb', 'start', hubDir, '--tenants', 'client-a', '--port', String(port), '--json'],
      { encoding: 'utf8', env, timeout: 15_000 },
    );
    assert.equal(startRes.status, 0, `brad kb start failed: ${startRes.stderr}`);
    const started = JSON.parse(startRes.stdout) as { ok: boolean; startedNow: boolean; pid: number };
    assert.equal(started.ok, true);
    assert.equal(started.startedNow, true);
    assert.ok(started.pid > 0);

    const statusRes = spawnSync(process.execPath, [cliPath, 'kb', 'status', '--json'], {
      encoding: 'utf8',
      env,
      timeout: 10_000,
    });
    assert.equal(statusRes.status, 0, `brad kb status failed: ${statusRes.stderr}`);
    const status = JSON.parse(statusRes.stdout) as { running: boolean; connected: boolean };
    assert.equal(status.running, true);
    assert.equal(status.connected, true);

    const listRes = spawnSync(process.execPath, [cliPath, 'kb', 'list', '--json'], {
      encoding: 'utf8',
      env,
      timeout: 10_000,
    });
    assert.equal(listRes.status, 0, `brad kb list failed: ${listRes.stderr}`);
    const listed = JSON.parse(listRes.stdout) as { tenants: Array<{ slug: string }> };
    assert.ok(listed.tenants.some((t) => t.slug === 'client-a'));

    const stopRes = spawnSync(process.execPath, [cliPath, 'kb', 'stop', '--json'], {
      encoding: 'utf8',
      env,
      timeout: 10_000,
    });
    assert.equal(stopRes.status, 0, `brad kb stop failed: ${stopRes.stderr}`);
    const stopped = JSON.parse(stopRes.stdout) as { ok: boolean; stopped: boolean };
    assert.equal(stopped.ok, true);
    assert.equal(stopped.stopped, true);
  } finally {
    // Nettoyage sécurité si le test a échoué avant stop
    spawnSync(process.execPath, [cliPath, 'kb', 'stop'], { env, timeout: 5_000 });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Production hardening: kb_delete + rollback, network 0.0.0.0 guard, FTS5 auto-heal reindex, export bundle, HA doctor & blueprints, /kb slash', async () => {
  const tmpDir = makeTempDir('brad-kb-prod-');
  try {
    // 1. Garde-fou réseau : 0.0.0.0 avec --auth local doit être refusé par défaut
    await assert.rejects(
      () =>
        startKbHubStandalone({
          rootDir: tmpDir,
          host: '0.0.0.0',
          port: 0,
          authMode: 'local',
        }),
      /Garde-fou sécurité réseau/,
    );

    // 2. Cycle delete versionné + rollback + export portable
    const bundle = await startKbHubStandalone({
      rootDir: tmpDir,
      host: '127.0.0.1',
      port: 0,
      dlpMode: 'block',
      authMode: 'local',
      initialTenants: ['acme'],
    });
    try {
      const tokens = bundle.localTokens!.tokens;
      const contribTok = tokens.find((t) => t.role === 'contributor')!.token;
      const agentTok = tokens.find((t) => t.role === 'agent_ingest')!.token;
      const contrib = new KbHubClient({ baseUrl: bundle.server.url, token: contribTok, mcpPath: '/mcp/contributor' });
      const agent = new KbHubClient({ baseUrl: bundle.server.url, token: agentTok, mcpPath: '/mcp/agent-ingest' });

      const written = await contrib.callTool<{ commitHash: string }>('kb_write', {
        tenant: 'acme',
        path: 'verified/decisions/adr-delete-test.md',
        content: '# ADR temporaire\nContenu récupérable après suppression.\n',
      });
      await agent.callTool('kb_write', {
        tenant: 'acme',
        path: 'inbox/pending-draft.md',
        zone: 'inbox',
        content: '# Brouillon en attente de revue\n',
      });

      // Agent ne peut pas supprimer dans verified/
      await assert.rejects(
        () =>
          agent.callTool('kb_delete', {
            tenant: 'acme',
            path: 'verified/decisions/adr-delete-test.md',
          }),
        (err: unknown) => err instanceof KbError && err.code === 'FORBIDDEN',
      );

      // Contributeur supprime proprement puis rollback restaure le fichier
      await contrib.callTool('kb_delete', {
        tenant: 'acme',
        path: 'verified/decisions/adr-delete-test.md',
        reason: 'Obsolète',
      });
      await assert.rejects(
        () => contrib.callTool('kb_read', { tenant: 'acme', path: 'verified/decisions/adr-delete-test.md' }),
        (err: unknown) => err instanceof KbError && err.code === 'NOT_FOUND',
      );
      await contrib.callTool('kb_rollback', {
        tenant: 'acme',
        path: 'verified/decisions/adr-delete-test.md',
        commitHash: written.commitHash,
      });
      const restored = await contrib.callTool<{ content: string }>('kb_read', {
        tenant: 'acme',
        path: 'verified/decisions/adr-delete-test.md',
      });
      assert.ok(restored.content.includes('Contenu récupérable'));

      // Export portable SHA-256
      const exported = await bundle.storage.exportTenantBundle('acme');
      assert.equal(exported.format, 'brad-kb-tenant-export');
      assert.ok(exported.documents.some((d) => d.path === 'verified/decisions/adr-delete-test.md'));
    } finally {
      await bundle.stop();
    }

    // 3. Auto-réparation FTS5 : suppression de .kb-index.db -> doctor --fix reconstruit tout
    const idxFile = path.join(tmpDir, '.kb-index.db');
    if (fs.existsSync(idxFile)) fs.unlinkSync(idxFile);
    const localDiag = await runKbHubDiagnostics({ rootDir: tmpDir, target: 'local', autoFix: true });
    assert.equal(localDiag.checks.find((c) => c.id === 'fts5_index')?.status, 'fixed');
    assert.ok(
      localDiag.initiatives.some((i) => i.id === 'review_inbox'),
      'Doctor doit proposer proactivement la revue du brouillon inbox/',
    );

    // 4. Contrôles pré-vol HA Multi-Lambda
    const haDiag = await runKbHubDiagnostics({ rootDir: tmpDir, target: 'ha', authMode: 'local' });
    assert.equal(haDiag.overallStatus, 'fail');
    assert.equal(haDiag.checks.find((c) => c.id === 'ha_oidc_required')?.status, 'fail');
    assert.equal(haDiag.checks.find((c) => c.id === 'ha_storage_adapter')?.status, 'warn');
    assert.ok(haDiag.initiatives.some((i) => i.id === 'generate_ha_kit'));

    // 5. Génération des blueprints (docker, oidc, agent-worker, ha-aws)
    for (const kind of ['docker', 'oidc', 'agent-worker', 'ha-aws'] as const) {
      const bp = generateKbBlueprint(kind);
      assert.ok(bp.files.length >= 1, `Blueprint ${kind} doit générer au moins 1 fichier`);
    }
    const haOut = path.join(tmpDir, 'ha-kit');
    const { writtenFiles } = writeKbBlueprintToDir('ha-aws', haOut);
    assert.ok(writtenFiles.some((f) => f.endsWith('infra-ha-aws.tf')));
    assert.ok(writtenFiles.some((f) => f.endsWith('distributed-storage-adapter.ts')));
    assert.ok(writtenFiles.some((f) => f.endsWith('ha-preflight-checklist.md')));
    const tfText = fs.readFileSync(path.join(haOut, 'infra-ha-aws.tf'), 'utf8');
    assert.ok(tfText.includes('aws_sqs_queue'));
    assert.ok(tfText.includes('aws_apigatewayv2_authorizer'));
    assert.ok(tfText.includes('DenyVerifiedWriteAndDelete'));
    assert.ok(tfText.includes('anomaly_bulk_read'));

    // 6. Slash command /kb dans brad chat + prompts guidés zéro sortie + brad kb claude + sonde /health
    const parsedSlash = parseChatSlashCommand('/kb doctor --target ha');
    assert.deepEqual(parsedSlash, { cmd: 'kb', arg: 'doctor --target ha' });

    assert.match(buildKbGuidePrompt(''), /ZÉRO SORTIE/);
    assert.match(buildKbGuidePrompt('ha'), /Multi-Nœuds HA/);
    assert.match(buildKbGuidePrompt('oidc'), /OIDC/);
    assert.match(buildKbGuidePrompt('ingest'), /inbox/);
    const skillText = fs.readFileSync(
      path.resolve(process.cwd(), '..', 'brain', 'skills', 'knowledge-hub', 'SKILL.md'),
      'utf8',
    );
    assert.match(skillText, /Zéro Sortie/);

    // Auto-installation dans un fichier ~/.claude.json simulé sans écraser les autres clés
    const fakeClaudeJson = path.join(tmpDir, '.claude.json');
    fs.writeFileSync(
      fakeClaudeJson,
      JSON.stringify({ theme: 'dark', mcpServers: { existing: { command: 'node' } } }),
    );
    const wired = installKbMcpIntoExternalClient({
      target: 'claude-code',
      baseUrl: 'http://127.0.0.1:4320',
      token: 'kbc_test_token_1234',
      profile: 'readonly',
      configPathOverride: fakeClaudeJson,
    });
    assert.equal(wired.endpointUrl, 'http://127.0.0.1:4320/mcp/readonly');
    const savedClaude = JSON.parse(fs.readFileSync(fakeClaudeJson, 'utf8')) as {
      theme: string;
      mcpServers: Record<string, { url?: string; headers?: { Authorization?: string } }>;
    };
    assert.equal(savedClaude.theme, 'dark');
    assert.ok(savedClaude.mcpServers.existing);
    assert.equal(savedClaude.mcpServers['knowledge-hub']?.url, 'http://127.0.0.1:4320/mcp/readonly');
    assert.equal(
      savedClaude.mcpServers['knowledge-hub']?.headers?.Authorization,
      'Bearer kbc_test_token_1234',
    );

    // Sonde live /health dans doctor (serveur éteint -> warn)
    const deadDiag = await runKbHubDiagnostics({
      rootDir: tmpDir,
      target: 'local',
      serverUrl: 'http://127.0.0.1:1',
    });
    assert.equal(deadDiag.checks.find((c) => c.id === 'server_live')?.status, 'warn');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Hybrid search (BM25 + trigrams + concepts), ingest DLP advice, and human-readable push/rollback/tenant CLI output', async () => {
  const { spawnSync } = await import('node:child_process');
  const tmpRoot = makeTempDir('brad-kb-polish-');
  const stateDir = path.join(tmpRoot, 'state');
  const hubDir = path.join(tmpRoot, 'hub');
  const cliPath = path.resolve(process.cwd(), 'dist', 'src', 'cli.js');
  const port = 44200 + Math.floor(Math.random() * 1000);
  const env = { ...process.env, BRAD_STATE_DIR: stateDir };

  try {
    // 1. Démarrer un hub local en arrière-plan
    const startRes = spawnSync(
      process.execPath,
      [cliPath, 'kb', 'start', hubDir, '--tenants', 'client-finops', '--port', String(port)],
      { encoding: 'utf8', env, timeout: 15_000 },
    );
    assert.equal(startRes.status, 0, `brad kb start failed: ${startRes.stderr}`);

    // 2. brad kb write --file pour la fiche FinOps + brad kb push pour l'asset (sortie lisible par défaut)
    const finopsFile = path.join(tmpRoot, 'finops-note.md');
    fs.writeFileSync(
      finopsFile,
      [
        '---',
        'title: Dérive FinOps EC2',
        'tags: [finops, aws]',
        '---',
        '# Alerte coût EC2',
        'Dérive budget observée : cost_eur_month = 18400 sur les instances m6i non réservées.',
      ].join('\n'),
      'utf8',
    );
    const writeRes = spawnSync(
      process.execPath,
      [cliPath, 'kb', 'write', 'verified/architecture/finops-note.md', '-t', 'client-finops', '--file', finopsFile],
      { encoding: 'utf8', env, timeout: 10_000 },
    );
    assert.equal(writeRes.status, 0, `brad kb write failed: ${writeRes.stderr}`);
    assert.match(writeRes.stdout, /Créé/);

    const assetFile = path.join(tmpRoot, 'schema.svg');
    fs.writeFileSync(assetFile, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');
    const pushRes = spawnSync(
      process.execPath,
      [cliPath, 'kb', 'push', assetFile, '-t', 'client-finops'],
      { encoding: 'utf8', env, timeout: 10_000 },
    );
    assert.equal(pushRes.status, 0, `brad kb push failed: ${pushRes.stderr}`);
    assert.match(pushRes.stdout, /Asset importé/);
    assert.ok(!pushRes.stdout.trim().startsWith('{'), 'brad kb push ne doit pas afficher de JSON brut par défaut');

    // 3. Recherche hybride : requête synonymique sans recouvrement lexical exact
    const searchRes = spawnSync(
      process.execPath,
      [cliPath, 'kb', 'search', 'facture abonnement mensuel', '-t', 'client-finops', '--json'],
      { encoding: 'utf8', env, timeout: 10_000 },
    );
    assert.equal(searchRes.status, 0, `brad kb search failed: ${searchRes.stderr}`);
    const searchData = JSON.parse(searchRes.stdout) as { hits: Array<{ path: string; score: number }> };
    assert.ok(
      searchData.hits.some((h) => h.path === 'verified/architecture/finops-note.md'),
      `La recherche hybride doit trouver finops-note.md sur "facture abonnement mensuel" (hits=${JSON.stringify(searchData.hits)})`,
    );

    // 4. brad kb ingest sur un fichier contenant un secret -> bloqué + solutions proposées par Brad
    const secretFile = path.join(tmpRoot, 'leak.md');
    fs.writeFileSync(secretFile, 'Note temporaire avec clé AKIAIOSFODNN7EXAMPLE dedans.\n', 'utf8');
    const ingestRes = spawnSync(
      process.execPath,
      [cliPath, 'kb', 'ingest', secretFile, '-t', 'client-finops'],
      { encoding: 'utf8', env, timeout: 10_000 },
    );
    assert.notEqual(ingestRes.status, 0, 'brad kb ingest doit bloquer un fichier contenant une clé AWS');
    assert.match(ingestRes.stderr, /Solutions proposées par Brad/);

    // 5. brad kb rollback : sortie lisible par défaut
    const histRes = spawnSync(
      process.execPath,
      [cliPath, 'kb', 'history', '-t', 'client-finops', '--path', 'verified/architecture/finops-note.md', '--json'],
      { encoding: 'utf8', env, timeout: 10_000 },
    );
    assert.equal(histRes.status, 0, `brad kb history failed: ${histRes.stderr}`);
    const entries = (JSON.parse(histRes.stdout) as { entries: Array<{ shortHash: string }> }).entries;
    assert.ok(entries.length >= 1);
    const rbRes = spawnSync(
      process.execPath,
      [
        cliPath,
        'kb',
        'rollback',
        'verified/architecture/finops-note.md',
        '-t',
        'client-finops',
        '--commit',
        entries[0]!.shortHash,
      ],
      { encoding: 'utf8', env, timeout: 10_000 },
    );
    assert.equal(rbRes.status, 0, `brad kb rollback failed: ${rbRes.stderr}`);
    assert.match(rbRes.stdout, /Restauré/);
    assert.ok(!rbRes.stdout.trim().startsWith('{'), 'brad kb rollback ne doit pas afficher de JSON brut par défaut');

    // 6. brad kb tenant create + purge : sortie lisible par défaut
    const createTenantRes = spawnSync(
      process.execPath,
      [cliPath, 'kb', 'tenant', 'create', 'client-ephemere'],
      { encoding: 'utf8', env, timeout: 10_000 },
    );
    assert.equal(createTenantRes.status, 0, `brad kb tenant create failed: ${createTenantRes.stderr}`);
    assert.match(createTenantRes.stdout, /Tenant "client-ephemere" créé/);
    assert.ok(!createTenantRes.stdout.trim().startsWith('{'));

    const purgeTenantRes = spawnSync(
      process.execPath,
      [cliPath, 'kb', 'tenant', 'purge', 'client-ephemere', '--confirm'],
      { encoding: 'utf8', env, timeout: 10_000 },
    );
    assert.equal(purgeTenantRes.status, 0, `brad kb tenant purge failed: ${purgeTenantRes.stderr}`);
    assert.match(purgeTenantRes.stdout, /Purge RGPD terminée/);
    assert.ok(!purgeTenantRes.stdout.trim().startsWith('{'));
  } finally {
    spawnSync(process.execPath, [cliPath, 'kb', 'stop'], { env, timeout: 5_000 });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
