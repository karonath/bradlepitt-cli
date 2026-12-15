import { spawn } from 'node:child_process';
import { discoverClaudeCodeCli } from './auto-discovery.js';
import { assertSafeExternalUrl, fetchUrlAsAttachment } from './input-resolver.js';
import { Mode, PolicyError } from './types.js';

export type WebSearchStatus = 'ok' | 'empty' | 'error' | 'blocked';
export type WebSearchProviderId = 'brave' | 'claude-code-websearch' | 'none';

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
  publishedAt?: string;
}

export interface WebSearchResponse {
  status: WebSearchStatus;
  code?: string;
  message?: string;
  query: string;
  provider: WebSearchProviderId;
  /** Alias de rétrocompatibilité vers provider */
  engine: WebSearchProviderId;
  fetchedAt: string;
  durationMs: number;
  results: WebSearchResultItem[];
  readSources: Array<{ title: string; url: string; excerpt: string }>;
  ssrfFilteredCount?: number;
}

export interface ClaudeWebSearchCallResult {
  status: WebSearchStatus;
  code?: string;
  message?: string;
  results: WebSearchResultItem[];
}

export type ClaudeWebSearchExecutor = (
  query: string,
  maxResults: number,
  binaryPath?: string,
) => Promise<ClaudeWebSearchCallResult>;

export interface WebSearchOptions {
  query: string;
  mode?: Mode;
  maxResults?: number;
  readTopPages?: number;
  /** Clé Brave lue UNIQUEMENT depuis le coffre sécurisé (SecretsVault) */
  braveApiKey?: string;
  /** Chemin binaire Claude Code CLI pour le fournisseur natif sans clé */
  claudeCodeBin?: string;
  /** Active/désactive le fournisseur de secours natif Claude Code WebSearch (défaut: true) */
  allowClaudeNativeFallback?: boolean;
  /** Injection de test pour Brave HTTP */
  fetchImpl?: typeof fetch;
  /** Injection de test pour l'adaptateur natif Claude Code WebSearch */
  claudeSearchImpl?: ClaudeWebSearchExecutor;
  /** Fournisseur explicitement demandé (vérifié contre la politique du mode) */
  requestedProvider?: string;
}

const ALLOWED_SEARCH_PROVIDERS_BY_MODE: Record<Mode, ReadonlySet<WebSearchProviderId>> = {
  pro: new Set<WebSearchProviderId>(['brave', 'claude-code-websearch']),
  perso: new Set<WebSearchProviderId>(['brave', 'claude-code-websearch']),
};

const SECRET_IN_QUERY_PATTERNS = [
  /\bsk-[a-zA-Z0-9_-]{16,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bgh[pousr]_[0-9A-Za-z]{20,}\b/,
  /\bglpat-[0-9A-Za-z_-]{16,}\b/,
  /-----BEGIN [A-Z ]+ PRIVATE KEY-----/,
];

const ANTIBOT_BODY_PATTERNS = [
  /\banomaly\b[\s\S]*\banomaly\b/i,
  /\bverify you are human\b/i,
  /\bcf-challenge\b|\bchallenge-platform\b/i,
  /\bcaptcha\b|\bhcaptcha\b|\brecaptcha\b/i,
  /\bbot detection\b|\bunusual traffic\b/i,
];

/**
 * Valide que le fournisseur de recherche est autorisé dans le mode actif (étanchéité PRO).
 */
export function assertWebSearchProviderAllowed(
  mode: Mode,
  provider: string,
): asserts provider is WebSearchProviderId {
  const allowed = ALLOWED_SEARCH_PROVIDERS_BY_MODE[mode];
  if (!allowed.has(provider as WebSearchProviderId)) {
    throw new PolicyError(
      'POLICY_DENIED_PROVIDER',
      `Fournisseur de recherche Web non autorisé en mode ${mode.toUpperCase()} : "${provider}".`,
      { mode, provider },
    );
  }
}

/**
 * Empêche toute fuite accidentelle de clé API ou secret dans une requête de recherche Web.
 */
export function assertSafeSearchQuery(query: string): string {
  const clean = query.trim().replace(/\s+/g, ' ');
  if (!clean) {
    throw new Error('La requête de recherche Web ne peut pas être vide.');
  }
  if (clean.length > 320) {
    throw new Error('Requête de recherche trop longue (320 caractères maximum).');
  }
  for (const re of SECRET_IN_QUERY_PATTERNS) {
    if (re.test(clean)) {
      throw new PolicyError(
        'POLICY_DENIED_PATH',
        'Recherche Web bloquée par sécurité : un motif de clé API ou secret a été détecté dans la requête.',
        { reason: 'secret_pattern_in_query' },
      );
    }
  }
  return clean;
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Classifie explicitement un statut HTTP et un corps de réponse pour qu'un blocage
 * anti-bot (ex. HTTP 202 anomaly, 403, 429, CAPTCHA) ne soit JAMAIS traité comme
 * un résultat vide silencieux.
 */
export function classifyWebSearchHttpStatus(
  httpStatus: number,
  bodySample = '',
  contentType = '',
): { status: 'ok' | 'blocked' | 'error'; code?: string; message?: string } {
  if (httpStatus === 202) {
    return {
      status: 'blocked',
      code: 'HTTP_202_ANTIBOT',
      message: 'Fournisseur bloqué par un contrôle anti-bot (HTTP 202).',
    };
  }
  if (httpStatus === 401 || httpStatus === 403) {
    return {
      status: 'blocked',
      code: `HTTP_${httpStatus}_FORBIDDEN`,
      message:
        httpStatus === 401
          ? 'Clé API de recherche refusée ou invalide (HTTP 401).'
          : 'Accès refusé ou bloqué par le fournisseur de recherche (HTTP 403).',
    };
  }
  if (httpStatus === 429) {
    return {
      status: 'blocked',
      code: 'HTTP_429_RATE_LIMIT',
      message: 'Quota ou limite de requêtes atteinte (HTTP 429).',
    };
  }
  if (httpStatus < 200 || httpStatus >= 300) {
    return {
      status: 'error',
      code: `HTTP_${httpStatus}`,
      message: `Erreur HTTP ${httpStatus} du fournisseur de recherche.`,
    };
  }

  const trimmed = bodySample.trim();
  for (const re of ANTIBOT_BODY_PATTERNS) {
    if (re.test(trimmed)) {
      return {
        status: 'blocked',
        code: 'ANTIBOT_CHALLENGE',
        message: 'Page de défi anti-bot détectée dans la réponse du fournisseur.',
      };
    }
  }
  if (contentType.toLowerCase().includes('text/html') || /^<!doctype html|^<html/i.test(trimmed)) {
    return {
      status: 'blocked',
      code: 'UNEXPECTED_HTML_RESPONSE',
      message: 'Réponse HTML inattendue au lieu de JSON structuré (possible blocage proxy/anti-bot).',
    };
  }
  return { status: 'ok' };
}

function extractFirstJsonObject(raw: string): string | null {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const start = cleaned.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return cleaned.slice(start, i + 1);
      }
    }
  }
  return null;
}

function normalizeResultItems(
  rawItems: Array<{
    title?: unknown;
    url?: unknown;
    snippet?: unknown;
    description?: unknown;
    publishedAt?: unknown;
    page_age?: unknown;
    age?: unknown;
  }>,
  maxResults: number,
): WebSearchResultItem[] {
  const out: WebSearchResultItem[] = [];
  const seenUrls = new Set<string>();
  for (const r of rawItems) {
    if (out.length >= maxResults) break;
    const url = typeof r.url === 'string' ? r.url.trim() : '';
    if (!url || (!url.startsWith('http://') && !url.startsWith('https://'))) continue;
    if (seenUrls.has(url)) continue;
    seenUrls.add(url);

    const rawTitle = typeof r.title === 'string' ? decodeHtmlEntities(r.title) : '';
    const rawSnippet =
      typeof r.snippet === 'string'
        ? decodeHtmlEntities(r.snippet)
        : typeof r.description === 'string'
          ? decodeHtmlEntities(r.description)
          : '';
    const rawPublished =
      typeof r.publishedAt === 'string' && r.publishedAt.trim()
        ? r.publishedAt.trim()
        : typeof r.page_age === 'string' && r.page_age.trim()
          ? r.page_age.trim()
          : typeof r.age === 'string' && r.age.trim()
            ? r.age.trim()
            : undefined;

    out.push({
      title: rawTitle || url,
      url,
      snippet: rawSnippet,
      ...(rawPublished ? { publishedAt: rawPublished } : {}),
    });
  }
  return out;
}

async function queryBraveSearchApi(
  safeQuery: string,
  maxResults: number,
  apiKey: string,
  doFetch: typeof fetch,
): Promise<ClaudeWebSearchCallResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const res = await doFetch(
      `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(safeQuery)}&count=${maxResults}`,
      {
        headers: {
          Accept: 'application/json',
          'X-Subscription-Token': apiKey.trim(),
        },
        signal: controller.signal,
      },
    );
    const contentType = res.headers?.get?.('content-type') ?? '';
    const rawText = await res.text();
    const classified = classifyWebSearchHttpStatus(res.status, rawText, contentType);
    if (classified.status !== 'ok') {
      return {
        status: classified.status,
        code: classified.code,
        message: classified.message,
        results: [],
      };
    }

    let data: {
      web?: {
        results?: Array<{
          title?: string;
          url?: string;
          description?: string;
          page_age?: string;
          age?: string;
        }>;
      };
    };
    try {
      data = JSON.parse(rawText);
    } catch {
      return {
        status: 'error',
        code: 'INVALID_JSON',
        message: 'Réponse JSON invalide reçue de Brave Search API.',
        results: [],
      };
    }

    if (!data || typeof data !== 'object' || !data.web || !Array.isArray(data.web.results)) {
      return {
        status: 'error',
        code: 'INVALID_SCHEMA',
        message: 'Schéma de réponse Brave Search inattendu (champ web.results absent).',
        results: [],
      };
    }

    const results = normalizeResultItems(data.web.results, maxResults);
    if (results.length === 0) {
      return {
        status: 'empty',
        code: 'NO_RESULTS',
        message: 'Brave Search API a répondu normalement avec 0 résultat.',
        results: [],
      };
    }
    return { status: 'ok', results };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      status: 'error',
      code: isAbort ? 'TIMEOUT' : 'NETWORK_ERROR',
      message: isAbort
        ? 'Délai dépassé (8 s) lors de l’appel Brave Search API.'
        : `Erreur réseau Brave Search API : ${err instanceof Error ? err.message : String(err)}`,
      results: [],
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Adaptateur natif sans clé tierce basé sur l'outil `WebSearch` du CLI officiel Claude Code
 * (strictement confiné : aucun outil fichier/shell/WebFetch/MCP exposé).
 */
export async function queryClaudeCodeNativeWebSearch(
  safeQuery: string,
  maxResults: number,
  explicitBin?: string,
): Promise<ClaudeWebSearchCallResult> {
  const bin = explicitBin?.trim() || discoverClaudeCodeCli().binaryPath;
  if (!bin) {
    return {
      status: 'error',
      code: 'CLAUDE_CLI_NOT_FOUND',
      message: 'CLI Claude Code introuvable pour le secours WebSearch natif.',
      results: [],
    };
  }

  const systemPrompt = [
    'You are a structured web search adapter.',
    `Call WebSearch ONCE for the user query and return up to ${maxResults} authoritative results.`,
    'Respond ONLY with raw valid JSON (no markdown fences, no commentary) matching:',
    '{"status":"ok"|"empty"|"blocked","code":null,"results":[{"title":"...","url":"https://...","snippet":"...","publishedAt":"YYYY-MM-DD or null"}]}',
    'Never fabricate URLs: include ONLY real URLs returned by WebSearch.',
  ].join(' ');

  const args = [
    '-p',
    '--output-format',
    'json',
    '--no-session-persistence',
    '--no-chrome',
    '--tools',
    'WebSearch',
    '--allowedTools',
    'WebSearch',
    '--permission-mode',
    'dontAsk',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--setting-sources',
    '',
    '--model',
    'haiku',
    '--system-prompt',
    systemPrompt,
  ];

  const run = await new Promise<{
    exitCode: number | null;
    timedOut: boolean;
    stdout: string;
    stderr: string;
    spawnError?: string;
  }>((resolve) => {
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore
      }
      resolve({
        exitCode: null,
        timedOut: true,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    }, 25_000);

    child.stdout.on('data', (c: Buffer) => outChunks.push(c));
    child.stderr.on('data', (c: Buffer) => errChunks.push(c));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: -1,
        timedOut: false,
        stdout: '',
        stderr: '',
        spawnError: err.message,
      });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: code,
        timedOut: false,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });

    child.stdin.write(safeQuery);
    child.stdin.end();
  });

  if (run.timedOut) {
    return {
      status: 'error',
      code: 'CLAUDE_SEARCH_TIMEOUT',
      message: 'Délai dépassé (25 s) lors de la recherche WebSearch Claude Code.',
      results: [],
    };
  }
  if (run.spawnError || run.exitCode !== 0) {
    const low = `${run.stderr} ${run.stdout}`.toLowerCase();
    const isAuthOrQuota =
      /401|403|429|rate limit|not logged in|unauthorized|permission/i.test(low);
    return {
      status: isAuthOrQuota ? 'blocked' : 'error',
      code: isAuthOrQuota ? 'CLAUDE_SEARCH_AUTH_OR_QUOTA' : 'CLAUDE_CLI_EXIT_ERROR',
      message: `Échec de l’outil natif Claude Code WebSearch (code ${run.exitCode ?? 'err'}).`,
      results: [],
    };
  }

  let envelope: {
    is_error?: boolean;
    permission_denials?: unknown[];
    result?: string;
    api_error_status?: number | null;
  };
  try {
    envelope = JSON.parse(run.stdout.trim());
  } catch {
    return {
      status: 'error',
      code: 'CLAUDE_ENVELOPE_INVALID_JSON',
      message: 'Sortie JSON illisible depuis Claude Code WebSearch.',
      results: [],
    };
  }

  if (Array.isArray(envelope.permission_denials) && envelope.permission_denials.length > 0) {
    return {
      status: 'blocked',
      code: 'CLAUDE_TOOL_DENIED',
      message: 'Outil WebSearch refusé par les permissions Claude Code.',
      results: [],
    };
  }
  if (envelope.is_error) {
    const isBlocked =
      envelope.api_error_status === 401 ||
      envelope.api_error_status === 403 ||
      envelope.api_error_status === 429;
    return {
      status: isBlocked ? 'blocked' : 'error',
      code: envelope.api_error_status
        ? `CLAUDE_API_HTTP_${envelope.api_error_status}`
        : 'CLAUDE_SEARCH_ERROR',
      message: 'Erreur retournée par le fournisseur Claude Code WebSearch.',
      results: [],
    };
  }

  const rawInner = extractFirstJsonObject(envelope.result ?? '');
  if (!rawInner) {
    return {
      status: 'error',
      code: 'CLAUDE_SEARCH_PARSE_ERROR',
      message: 'Impossible d’extraire un JSON de résultats structuré depuis Claude Code WebSearch.',
      results: [],
    };
  }

  let inner: {
    status?: string;
    code?: string | null;
    results?: Array<{
      title?: unknown;
      url?: unknown;
      snippet?: unknown;
      publishedAt?: unknown;
    }>;
  };
  try {
    inner = JSON.parse(rawInner);
  } catch {
    return {
      status: 'error',
      code: 'CLAUDE_SEARCH_PARSE_ERROR',
      message: 'JSON de résultats WebSearch invalide.',
      results: [],
    };
  }

  if (inner.status === 'blocked') {
    return {
      status: 'blocked',
      code: typeof inner.code === 'string' && inner.code ? inner.code : 'UPSTREAM_BLOCKED',
      message: 'Recherche bloquée côté fournisseur WebSearch.',
      results: [],
    };
  }

  const results = normalizeResultItems(Array.isArray(inner.results) ? inner.results : [], maxResults);
  if (results.length === 0) {
    if (inner.status === 'empty') {
      return {
        status: 'empty',
        code: 'NO_RESULTS',
        message: 'Aucun résultat trouvé par WebSearch.',
        results: [],
      };
    }
    return {
      status: 'error',
      code: 'CLAUDE_SEARCH_EMPTY_UNEXPECTED',
      message: 'Claude Code WebSearch n’a retourné aucune URL exploitable.',
      results: [],
    };
  }

  return { status: 'ok', results };
}

/**
 * Interface de recherche Web unifiée :
 * search(query) -> { status: ok | empty | error | blocked, code?, results, provider, durationMs }
 *
 * - Fournisseur principal : Brave Search API (si clé présente dans le coffre sécurisé).
 * - Fournisseur de secours sans clé requise : outil natif WebSearch via Claude Code CLI (périmètre PRO).
 * - Aucun scraping HTML fragile, aucune erreur silencieuse maquillée en "0 sources".
 */
export async function search(
  query: string,
  options: Omit<WebSearchOptions, 'query'> = {},
): Promise<WebSearchResponse> {
  return executeAuthorizedWebSearch({ ...options, query });
}

export async function executeAuthorizedWebSearch(
  options: WebSearchOptions,
): Promise<WebSearchResponse> {
  const startedAt = Date.now();
  const mode: Mode = options.mode ?? 'pro';
  const safeQuery = assertSafeSearchQuery(options.query);
  const maxResults = Math.min(8, Math.max(1, options.maxResults ?? 5));
  const readTopPages = Math.min(2, Math.max(0, options.readTopPages ?? 0));
  const doFetch = options.fetchImpl ?? fetch;
  const allowClaudeFallback = options.allowClaudeNativeFallback !== false;

  if (options.requestedProvider) {
    assertWebSearchProviderAllowed(mode, options.requestedProvider);
  }

  const hasBraveKey = Boolean(options.braveApiKey && options.braveApiKey.trim().length > 0);
  const canUseClaudeNative =
    allowClaudeFallback &&
    (Boolean(options.claudeSearchImpl) ||
      (!options.fetchImpl &&
        Boolean(options.claudeCodeBin?.trim() || discoverClaudeCodeCli().binaryPath)));

  let provider: WebSearchProviderId = 'none';
  let callResult: ClaudeWebSearchCallResult = {
    status: 'error',
    code: 'NO_PROVIDER',
    message:
      'Aucun fournisseur de recherche configuré (ajoute une clé Brave Search dans le coffre sécurisé ou vérifie Claude Code CLI).',
    results: [],
  };

  if (hasBraveKey && (!options.requestedProvider || options.requestedProvider === 'brave')) {
    assertWebSearchProviderAllowed(mode, 'brave');
    provider = 'brave';
    callResult = await queryBraveSearchApi(safeQuery, maxResults, options.braveApiKey!, doFetch);

    // Secours explicite (non silencieux) vers l'outil natif Claude Code si Brave échoue et qu'on n'est pas en mock HTTP pur
    if (
      (callResult.status === 'error' || callResult.status === 'blocked') &&
      canUseClaudeNative &&
      !options.requestedProvider &&
      (!options.fetchImpl || Boolean(options.claudeSearchImpl))
    ) {
      const braveFailureCode = callResult.code ?? callResult.status.toUpperCase();
      assertWebSearchProviderAllowed(mode, 'claude-code-websearch');
      const claudeExec = options.claudeSearchImpl ?? queryClaudeCodeNativeWebSearch;
      const fallbackRes = await claudeExec(safeQuery, maxResults, options.claudeCodeBin);
      if (fallbackRes.status === 'ok' || fallbackRes.status === 'empty') {
        provider = 'claude-code-websearch';
        callResult = {
          ...fallbackRes,
          message: `Bascule explicite depuis Brave (${braveFailureCode}) vers claude-code-websearch.`,
        };
      }
    }
  } else if (
    canUseClaudeNative &&
    (!options.requestedProvider || options.requestedProvider === 'claude-code-websearch')
  ) {
    assertWebSearchProviderAllowed(mode, 'claude-code-websearch');
    provider = 'claude-code-websearch';
    const claudeExec = options.claudeSearchImpl ?? queryClaudeCodeNativeWebSearch;
    callResult = await claudeExec(safeQuery, maxResults, options.claudeCodeBin);
  }

  // Filtrage anti-SSRF sur les URLs retournées avant exposition ou lecture
  const safeResults: WebSearchResultItem[] = [];
  let ssrfFilteredCount = 0;
  if (callResult.status === 'ok') {
    for (const item of callResult.results) {
      try {
        await assertSafeExternalUrl(item.url);
        safeResults.push(item);
      } catch {
        ssrfFilteredCount += 1;
      }
    }
  }

  let finalStatus: WebSearchStatus = callResult.status;
  let finalCode = callResult.code;
  let finalMessage = callResult.message;

  if (callResult.status === 'ok' && safeResults.length === 0) {
    finalStatus = 'blocked';
    finalCode = 'ALL_RESULTS_SSRF_BLOCKED';
    finalMessage = `Tous les résultats retournés (${ssrfFilteredCount}) ont été rejetés par la protection anti-SSRF.`;
  }

  const readSources: Array<{ title: string; url: string; excerpt: string }> = [];
  if (finalStatus === 'ok' && readTopPages > 0 && !options.fetchImpl) {
    for (const item of safeResults.slice(0, readTopPages)) {
      try {
        const fetched = await fetchUrlAsAttachment(item.url);
        readSources.push({
          title: item.title,
          url: item.url,
          excerpt: fetched.textBlock.slice(0, 4500),
        });
      } catch {
        // Best-effort sur la lecture optionnelle des pages primaires
      }
    }
  }

  return {
    status: finalStatus,
    ...(finalCode ? { code: finalCode } : {}),
    ...(finalMessage ? { message: finalMessage } : {}),
    query: safeQuery,
    provider,
    engine: provider,
    fetchedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    results: safeResults,
    readSources,
    ...(ssrfFilteredCount > 0 ? { ssrfFilteredCount } : {}),
  };
}

export function formatWebSearchContextBlock(res: WebSearchResponse): string {
  const lines: string[] = [
    `### 🌐 Recherche Web autorisée par l’utilisateur`,
    `- Requête : \`${res.query}\``,
    `- Fournisseur : ${res.provider} · Statut : **${res.status}**${res.code ? ` (\`${res.code}\`)` : ''} · Durée : ${res.durationMs} ms · Date : ${res.fetchedAt}`,
    '',
  ];

  if (res.status === 'blocked') {
    lines.push(
      `⚠️ **Recherche Web BLOQUÉE** (${res.code ?? 'BLOCKED'}) : ${res.message ?? 'Accès refusé ou anti-bot détecté.'}`,
      'Consigne stricte : NE présente PAS ce blocage comme « 0 résultat trouvé ». Explique explicitement à l’utilisateur le statut bloqué et le code de diagnostic.',
    );
    return lines.join('\n');
  }

  if (res.status === 'error') {
    lines.push(
      `❌ **Erreur de recherche Web** (${res.code ?? 'ERROR'}) : ${res.message ?? 'Le fournisseur n’a pas pu répondre.'}`,
      'Consigne stricte : NE présente PAS cette erreur comme « 0 résultat trouvé ». Signale l’erreur technique explicitement à l’utilisateur.',
    );
    return lines.join('\n');
  }

  if (res.status === 'empty' || res.results.length === 0) {
    lines.push(
      `Aucun résultat pertinent trouvé sur le Web pour cette requête (statut : empty · fournisseur : ${res.provider}).`,
    );
  } else {
    if (res.message) {
      lines.push(`> Note fournisseur : ${res.message}`, '');
    }
    lines.push('#### Résultats trouvés :');
    res.results.forEach((r, i) => {
      const dateTag = r.publishedAt ? ` _(${r.publishedAt})_` : '';
      lines.push(`${i + 1}. **${r.title}**${dateTag} — ${r.url}`);
      if (r.snippet) lines.push(`   ${r.snippet}`);
    });
  }

  if (res.readSources.length > 0) {
    lines.push('', '#### Extraits des sources primaires consultées :');
    for (const src of res.readSources) {
      lines.push(`---\n${src.excerpt}`);
    }
  }

  return lines.join('\n');
}
