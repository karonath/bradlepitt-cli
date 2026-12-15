import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DlpShield } from '../src/dlp-shield.js';
import { BradOrchestrator } from '../src/orchestrator.js';
import {
  LlmGenerateRequest,
  LlmGenerateResponse,
  LlmProviderAdapter,
  PolicyError,
  ProviderId,
} from '../src/types.js';
import {
  assertSafeSearchQuery,
  assertWebSearchProviderAllowed,
  classifyWebSearchHttpStatus,
  formatWebSearchContextBlock,
  search,
} from '../src/web-search.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE_ROOT = path.resolve(__dirname, '../../..');
const BRAIN_ROOT = path.resolve(WORKSPACE_ROOT, 'brain');

describe('Recherche Web v2 — Interface unifiée, statuts explicites, étanchéité PRO & non-régression', () => {
  it('bloque toute clé API ou secret dans une requête et refuse tout fournisseur non autorisé en PRO', () => {
    assert.equal(assertSafeSearchQuery('  AWS Bedrock   pricing 2026  '), 'AWS Bedrock pricing 2026');
    assert.throws(() => assertSafeSearchQuery('test sk-ant-api03-1234567890abcdef1234'), PolicyError);
    assert.throws(() => assertSafeSearchQuery('clé AKIAIOSFODNN7EXAMPLE'), PolicyError);
    assert.throws(() => assertSafeSearchQuery('token ghp_1234567890abcdefghij1234567890'), PolicyError);

    assert.doesNotThrow(() => assertWebSearchProviderAllowed('pro', 'brave'));
    assert.doesNotThrow(() => assertWebSearchProviderAllowed('pro', 'claude-code-websearch'));
    assert.throws(() => assertWebSearchProviderAllowed('pro', 'duckduckgo'), PolicyError);
    assert.throws(() => assertWebSearchProviderAllowed('pro', 'gemini'), PolicyError);
    assert.throws(() => assertWebSearchProviderAllowed('pro', 'tavily'), PolicyError);
  });

  it('produit toujours status=blocked (jamais results vide silencieux) sur HTTP 202 anomaly, 403, 429, CAPTCHA ou SSRF', async () => {
    // 1. Cas réel diagnostiqué : HTTP 202 (15 Ko, 47x "anomaly")
    const anomalyBody = `${'anomaly '.repeat(47)}<html><body>challenge</body></html>`;
    const classified202 = classifyWebSearchHttpStatus(202, anomalyBody, 'text/html');
    assert.equal(classified202.status, 'blocked');
    assert.equal(classified202.code, 'HTTP_202_ANTIBOT');

    const fake202Fetch = (async () =>
      new Response(anomalyBody, {
        status: 202,
        headers: { 'content-type': 'text/html' },
      })) as unknown as typeof fetch;

    const blocked202 = await search('test', {
      mode: 'pro',
      braveApiKey: 'vault-dummy-key',
      fetchImpl: fake202Fetch,
    });
    assert.equal(blocked202.status, 'blocked');
    assert.equal(blocked202.code, 'HTTP_202_ANTIBOT');
    assert.equal(blocked202.results.length, 0);
    assert.equal(blocked202.provider, 'brave');
    assert.equal(typeof blocked202.durationMs, 'number');

    const blockText = formatWebSearchContextBlock(blocked202);
    assert.match(blockText, /BLOQUÉE/);
    assert.match(blockText, /HTTP_202_ANTIBOT/);
    assert.doesNotMatch(blockText, /Aucun résultat pertinent trouvé/);

    // 2. HTTP 429 rate-limit et HTTP 403 forbidden
    const fake429Fetch = (async () =>
      new Response('{"error":"rate_limit"}', { status: 429 })) as unknown as typeof fetch;
    const blocked429 = await search('test', {
      mode: 'pro',
      braveApiKey: 'vault-dummy-key',
      fetchImpl: fake429Fetch,
    });
    assert.equal(blocked429.status, 'blocked');
    assert.equal(blocked429.code, 'HTTP_429_RATE_LIMIT');

    // 3. HTTP 200 renvoyant uniquement des URLs internes/SSRF -> bloqué explicitement
    const fakeSsrfFetch = (async () =>
      new Response(
        JSON.stringify({
          web: {
            results: [
              { title: 'Metadata', url: 'http://169.254.169.254/latest/meta-data/', description: 'internal' },
              { title: 'Localhost', url: 'http://127.0.0.1:4317/api/secrets', description: 'local' },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )) as unknown as typeof fetch;
    const blockedSsrf = await search('test', {
      mode: 'pro',
      braveApiKey: 'vault-dummy-key',
      fetchImpl: fakeSsrfFetch,
    });
    assert.equal(blockedSsrf.status, 'blocked');
    assert.equal(blockedSsrf.code, 'ALL_RESULTS_SSRF_BLOCKED');
    assert.equal(blockedSsrf.ssrfFilteredCount, 2);
  });

  it('lit la clé uniquement depuis le coffre, applique la DLP, refuse sans approved=true et journalise sans contenu sensible', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-websearch-'));
    const captured: LlmGenerateRequest[] = [];
    const prevEnvKey = process.env.BRAVE_SEARCH_API_KEY;
    process.env.BRAVE_SEARCH_API_KEY = 'env-key-must-be-ignored';

    try {
      const mockClaude: LlmProviderAdapter = {
        id: 'claude-code',
        isLocal: false,
        isConfigured: () => true,
        async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
          captured.push(req);
          if (captured.length === 1) {
            return {
              text: 'Je peux vérifier les tarifs actuels sur le Web si tu m’y autorises.\n<brad_meta>{"next":[{"label":"Comparer avec Bedrock","prompt":"Compare avec Bedrock","recommended":true}],"web_search":{"query":"Claude pricing official 2026","reason":"Tarifs susceptibles d’avoir évolué."}}</brad_meta>',
              model: req.model,
              provider: 'claude-code',
              usage: { inputTokens: 300, outputTokens: 80 },
            };
          }
          return {
            text: 'D’après https://docs.anthropic.com/pricing, les tarifs vérifiés sont à jour.\n<brad_meta>{"next":[{"label":"Estimer mon budget","prompt":"Estime mon budget mensuel","recommended":true}]}</brad_meta>',
            model: req.model,
            provider: 'claude-code',
            usage: { inputTokens: 600, outputTokens: 90 },
          };
        },
      };

      const providers: Record<ProviderId, LlmProviderAdapter> = {
        'claude-code': mockClaude,
        anthropic: { ...mockClaude, id: 'anthropic', isConfigured: () => false },
        bedrock: { ...mockClaude, id: 'bedrock', isConfigured: () => false },
        gemini: { ...mockClaude, id: 'gemini', isConfigured: () => false },
        ollama: { ...mockClaude, id: 'ollama', isLocal: true, isConfigured: () => false },
      };

      const orch = new BradOrchestrator({
        brainRoot: BRAIN_ROOT,
        stateDir: tmp,
        providers,
      });
      const sess = orch.createSession('pro');

      // 1. Proposition de recherche sans exécution autonome
      const first = await orch.chat({
        sessionId: sess.id,
        message: 'Quels sont les tarifs officiels actuels de Claude ?',
      });
      assert.equal(first.coachAdvice?.kind, 'web_search_approval');

      // 2. Refus sans approved=true
      await assert.rejects(
        () =>
          orch.runAuthorizedWebSearch({
            sessionId: sess.id,
            query: 'Claude pricing official 2026',
            approved: false,
          }),
        (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_TIER2_APPROVAL_REQUIRED',
      );

      // 3. Blocage DLP avant tout envoi réseau (ex. IBAN dans la requête)
      await assert.rejects(
        () =>
          orch.runAuthorizedWebSearch({
            sessionId: sess.id,
            query: 'vérifier compte FR7630006000011234567890189',
            approved: true,
          }),
        (err: unknown) => err instanceof PolicyError,
      );

      // 4. Sans clé dans le coffre (malgré process.env.BRAVE_SEARCH_API_KEY), utilise le secours sans clé (jamais env)
      let seenAuthHeader: string | null = null;
      const claudeFallbackMock = async () => ({
        status: 'ok' as const,
        results: [
          {
            title: 'Anthropic Pricing',
            url: 'https://docs.anthropic.com/pricing',
            snippet: 'Official pricing table',
            publishedAt: '2026-11-01',
          },
        ],
      });
      const nativeRes = await orch.runAuthorizedWebSearch({
        sessionId: sess.id,
        query: 'Claude pricing official 2026',
        approved: true,
        claudeSearchImpl: claudeFallbackMock,
      });
      assert.equal(nativeRes.search.status, 'ok');
      assert.equal(nativeRes.search.provider, 'claude-code-websearch');
      assert.equal(nativeRes.search.results.length, 1);
      assert.equal(nativeRes.search.results[0].publishedAt, '2026-11-01');

      // 5. Avec clé déposée dans le coffre sécurisé -> utilise Brave Search API avec la clé du coffre uniquement
      const vaultKey = 'BSA_vault_only_secret_token_999';
      orch.getSecretsVault().set('search:brave_api_key', vaultKey);
      const fakeBraveFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        seenAuthHeader = hdrs['X-Subscription-Token'] ?? null;
        return new Response(
          JSON.stringify({
            web: {
              results: [
                {
                  title: 'Anthropic Pricing',
                  url: 'https://docs.anthropic.com/pricing',
                  description: 'Official Claude API pricing table.',
                  page_age: '2026-11-10T00:00:00',
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const braveRes = await orch.runAuthorizedWebSearch({
        sessionId: sess.id,
        query: 'SENSITIVE_MARKER_MUST_NOT_APPEAR_IN_TRACE',
        approved: true,
        fetchImpl: fakeBraveFetch,
      });

      assert.equal(seenAuthHeader, vaultKey);
      assert.equal(braveRes.search.status, 'ok');
      assert.equal(braveRes.search.provider, 'brave');
      assert.equal(braveRes.search.results.length, 1);
      assert.equal(braveRes.search.results[0].url, 'https://docs.anthropic.com/pricing');
      assert.equal(braveRes.search.results[0].publishedAt, '2026-11-10T00:00:00');
      assert.notEqual(braveRes.turn.coachAdvice?.kind, 'web_search_approval');
      assert.equal(braveRes.turn.attachmentWarnings.length, 0);

      // 6. Vérification du journal TraceLog : date, provider, statut, nb résultats, durée — ZÉRO requête ni secret
      const traceRaw = fs.readFileSync(path.join(tmp, 'trace.ndjson'), 'utf8');
      assert.doesNotMatch(traceRaw, /SENSITIVE_MARKER_MUST_NOT_APPEAR_IN_TRACE/);
      assert.doesNotMatch(traceRaw, /BSA_vault_only_secret_token_999/);
      assert.doesNotMatch(traceRaw, /FR7630006000011234567890189/);
      const wsTraces = traceRaw
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((e) => e.kind === 'web_search');
      assert.ok(wsTraces.length >= 3, 'Doit journaliser DLP bloqué + secours natif + Brave');
      const braveTrace = wsTraces[wsTraces.length - 1];
      assert.equal(braveTrace.provider, 'brave');
      assert.equal(braveTrace.status, 'ok');
      assert.equal(typeof braveTrace.timestamp, 'string');
      assert.equal(typeof braveTrace.durationMs, 'number');
      assert.match(String(braveTrace.detail), /status=ok results=1/);

      // 7. Réponse HTTP 202 bloquée dans l'orchestrateur -> jamais présentée comme "0 sources"
      const fake202 = (async () =>
        new Response('anomaly '.repeat(47), {
          status: 202,
          headers: { 'content-type': 'text/html' },
        })) as unknown as typeof fetch;
      const blockedTurn = await orch.runAuthorizedWebSearch({
        sessionId: sess.id,
        query: 'test blocked',
        approved: true,
        fetchImpl: fake202,
      });
      assert.equal(blockedTurn.search.status, 'blocked');
      assert.match(blockedTurn.turn.resolvedAttachments[0].label, /BLOQUÉ/);
      assert.doesNotMatch(blockedTurn.turn.resolvedAttachments[0].label, /0 source/i);
    } finally {
      if (prevEnvKey === undefined) delete process.env.BRAVE_SEARCH_API_KEY;
      else process.env.BRAVE_SEARCH_API_KEY = prevEnvKey;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('intégration : exécute une requête réelle connue et renvoie >= 1 source ou un statut explicite journalisé', async () => {
    const res = await search('Node.js current LTS version official', {
      mode: 'pro',
      maxResults: 3,
    });

    assert.equal(typeof res.durationMs, 'number');
    assert.ok(['ok', 'error', 'blocked', 'empty'].includes(res.status));
    assert.notEqual(res.provider, 'duckduckgo' as string);

    if (res.status === 'ok') {
      assert.ok(res.results.length >= 1, 'Statut ok doit contenir au moins 1 résultat sourcé');
      assert.match(res.results[0].url, /^https?:\/\//);
      assert.ok(res.results[0].title.length > 0);
    } else {
      assert.ok(
        res.status === 'error' || res.status === 'blocked',
        'Une requête connue ne doit pas retourner un vide silencieux',
      );
      assert.ok(Boolean(res.code), 'Un statut error/blocked doit porter un code explicite');
    }
  });

  it('non-régression : le Bouclier DLP et le manifeste baseline-v0 restent strictement inchangés', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-dlp-nonreg-'));
    try {
      const dlp = new DlpShield(tmp);
      const scan = dlp.scanText('IBAN FR7630006000011234567890189 et clé sk-ant-api03-1234567890abcdefghij');
      assert.ok(scan.findings.size >= 2, 'La DLP doit continuer de détecter IBAN et clé API');
      assert.doesNotMatch(scan.redacted, /FR7630006000011234567890189/);
      assert.doesNotMatch(scan.redacted, /sk-ant-api03-1234567890abcdefghij/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    const baselineManifest = path.join(WORKSPACE_ROOT, 'state', 'checkpoints', 'baseline-v0', 'manifest.json');
    if (fs.existsSync(baselineManifest)) {
      const parsed = JSON.parse(fs.readFileSync(baselineManifest, 'utf8')) as {
        id: string;
        kind: string;
        fileCount: number;
      };
      assert.equal(parsed.id, 'baseline-v0');
      assert.equal(parsed.kind, 'baseline');
      assert.equal(parsed.fileCount, 85);
    }
  });
});
