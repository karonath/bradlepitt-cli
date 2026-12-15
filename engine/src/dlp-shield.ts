import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJsonSync } from './atomic-fs.js';
import { DlpCategory, DlpConfig, DlpFinding, DlpMode, DlpScanReport, LlmMessage } from './types.js';

export class DlpBlockedError extends Error {
  readonly code = 'DLP_BLOCKED' as const;
  readonly details: {
    findingsCount: number;
    findings: DlpFinding[];
    ollamaAvailable?: boolean;
  };

  constructor(
    message: string,
    details: { findingsCount: number; findings: DlpFinding[]; ollamaAvailable?: boolean },
  ) {
    super(message);
    this.name = 'DlpBlockedError';
    this.details = details;
  }
}

const DEFAULT_DLP_CONFIG: DlpConfig = {
  enabled: true,
  mode: 'redact',
  detectSecrets: true,
  detectIban: true,
  detectCards: true,
  detectNir: true,
  customTerms: [],
};

const SECRET_REGEXES: Array<{ label: string; regex: RegExp }> = [
  {
    label: 'Clé privée PEM',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  { label: 'Clé Anthropic', regex: /\bsk-ant-[a-zA-Z0-9_-]{16,}\b/g },
  { label: 'Clé API (sk-...)', regex: /\bsk-(?:proj-|live-|test-)?[a-zA-Z0-9_-]{20,}\b/g },
  { label: 'Clé AWS (AKIA)', regex: /\bAKIA[0-9A-Z]{16}\b/g },
  { label: 'Token GitHub', regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { label: 'Token GitHub PAT', regex: /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g },
  { label: 'Clé Google/Gemini', regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { label: 'Token Slack', regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g },
  { label: 'Token GitLab', regex: /\bglpat-[0-9A-Za-z_-]{16,}\b/g },
  { label: 'Token Bearer', regex: /\bBearer\s+[A-Za-z0-9._~+/-]{24,}=*\b/g },
  {
    label: 'Jeton JWT',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
  {
    label: 'Clé secrète AWS',
    regex: /\b(?:aws_secret_access_key|AWS_SECRET_ACCESS_KEY)\s*[:=]\s*['"]?[A-Za-z0-9/+=]{32,}['"]?/g,
  },
  {
    label: 'Clé Service Account GCP',
    regex: /"private_key_id"\s*:\s*"[a-f0-9]{20,}"/gi,
  },
  {
    label: 'Clé SaaS (Stripe/SendGrid/Supabase)',
    regex: /\b(?:whsec_|SG\.|sq0csp-|sbp_)[A-Za-z0-9._-]{16,}\b/g,
  },
];

const IBAN_CANDIDATE_REGEX =
  /\b(?:FR|DE|BE|ES|IT|NL|CH|LU|GB|PT|IE|AT)\d{2}(?:[\s-]?[A-Z0-9]{4}){3,7}(?:[\s-]?[A-Z0-9]{1,4})?\b/g;

const CARD_CANDIDATE_REGEX = /\b(?:\d[\s-]?){13,19}\b/g;

const NIR_CANDIDATE_REGEX =
  /\b[12]\s?\d{2}\s?(?:0[1-9]|1[0-2]|20)\s?(?:\d{2}|2[AB])\s?\d{3}\s?\d{3}(?:\s?\d{2})?\b/g;

function isValidIban(raw: string): boolean {
  const clean = raw.replace(/[\s-]/g, '').toUpperCase();
  if (clean.length < 15 || clean.length > 34) return false;
  const rearranged = clean.slice(4) + clean.slice(0, 4);
  let remainder = 0;
  for (const ch of rearranged) {
    const code = ch.charCodeAt(0);
    const digits =
      code >= 65 && code <= 90 ? String(code - 55) : ch;
    for (const d of digits) {
      remainder = (remainder * 10 + Number(d)) % 97;
    }
  }
  return remainder === 1;
}

function isValidLuhn(raw: string): boolean {
  const digits = raw.replace(/[\s-]/g, '');
  if (digits.length < 13 || digits.length > 19) return false;
  // Rejette les suites uniformes (ex. 0000000000000000)
  if (/^(\d)\1+$/.test(digits)) return false;
  // Limite aux préfixes connus (Visa 4, Mastercard 5/2, Amex 34/37, Discover 6)
  if (!/^(?:4|5[1-5]|2[2-7]|3[47]|6011|65)/.test(digits)) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = Number(digits[i]);
    if (shouldDouble) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function isValidFrenchNir(raw: string): boolean {
  const clean = raw.replace(/\s+/g, '').toUpperCase();
  if (clean.length !== 13 && clean.length !== 15) return false;
  if (clean.length === 15) {
    const body = clean.slice(0, 13).replace('2A', '19').replace('2B', '18');
    const key = Number(clean.slice(13));
    if (!/^\d{13}$/.test(body) || Number.isNaN(key)) return false;
    const expected = 97 - Number(BigInt(body) % 97n);
    return key === expected;
  }
  // Pour 13 chiffres sans clé, exige des espaces structurés ou un préfixe plausible pour éviter les faux positifs timestamps
  return /\s/.test(raw);
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface DlpSanitizeResult {
  systemPrompt: string;
  messages: LlmMessage[];
  report: DlpScanReport;
}

/**
 * Bouclier Anti-Fuite (DLP) 100 % local :
 * - S'exécute juste avant tout appel vers un LLM Cloud (Claude Code, Anthropic, Bedrock, Gemini).
 * - Laisse passer intact tout appel 100 % local (Ollama) puisque rien ne quitte 127.0.0.1.
 * - Masque automatiquement (mode "redact") ou bloque (mode "block") secrets, IBAN, CB, NIR et termes confidentiels configurés.
 */
export class DlpShield {
  private readonly filePath?: string;
  private config: DlpConfig;

  constructor(stateDir?: string) {
    this.config = { ...DEFAULT_DLP_CONFIG, customTerms: [] };
    if (stateDir) {
      this.filePath = path.join(path.resolve(stateDir), 'dlp-config.json');
      this.load();
    }
  }

  getConfig(): DlpConfig {
    return {
      ...this.config,
      customTerms: [...this.config.customTerms],
    };
  }

  updateConfig(patch: Partial<DlpConfig>): DlpConfig {
    if (typeof patch.enabled === 'boolean') this.config.enabled = patch.enabled;
    if (patch.mode === 'redact' || patch.mode === 'block' || patch.mode === 'off') {
      this.config.mode = patch.mode;
    }
    if (typeof patch.detectSecrets === 'boolean') {
      this.config.detectSecrets = patch.detectSecrets;
    }
    if (typeof patch.detectIban === 'boolean') {
      this.config.detectIban = patch.detectIban;
    }
    if (typeof patch.detectCards === 'boolean') {
      this.config.detectCards = patch.detectCards;
    }
    if (typeof patch.detectNir === 'boolean') {
      this.config.detectNir = patch.detectNir;
    }
    if (Array.isArray(patch.customTerms)) {
      const unique = new Set<string>();
      for (const raw of patch.customTerms) {
        if (typeof raw !== 'string') continue;
        const clean = raw.trim().slice(0, 80);
        if (clean.length >= 3) unique.add(clean);
        if (unique.size >= 100) break;
      }
      this.config.customTerms = Array.from(unique);
    }
    this.persist();
    return this.getConfig();
  }

  scanText(
    text: string,
    counters?: Record<string, number>,
  ): { redacted: string; findings: Map<string, DlpFinding> } {
    const findings = new Map<string, DlpFinding>();
    const seq = counters ?? {};
    let out = text;

    const record = (category: DlpCategory, label: string, prefix: string): string => {
      const k = `${category}:${label}`;
      const existing = findings.get(k);
      if (existing) existing.count += 1;
      else findings.set(k, { category, label, count: 1 });
      seq[prefix] = (seq[prefix] ?? 0) + 1;
      return `[DLP:${prefix}_${seq[prefix]}]`;
    };

    if (this.config.detectSecrets) {
      for (const item of SECRET_REGEXES) {
        out = out.replace(item.regex, () => record('secret', item.label, 'SECRET'));
      }
    }

    if (this.config.detectIban) {
      out = out.replace(IBAN_CANDIDATE_REGEX, (match) =>
        isValidIban(match) ? record('iban', 'IBAN', 'IBAN') : match,
      );
    }

    if (this.config.detectCards) {
      out = out.replace(CARD_CANDIDATE_REGEX, (match) =>
        isValidLuhn(match) ? record('card', 'Carte bancaire', 'CB') : match,
      );
    }

    if (this.config.detectNir) {
      out = out.replace(NIR_CANDIDATE_REGEX, (match) =>
        isValidFrenchNir(match) ? record('nir', 'NIR / Sécurité sociale', 'NIR') : match,
      );
    }

    if (this.config.customTerms.length > 0) {
      // Trie du plus long au plus court pour éviter les collisions de sous-chaînes
      const sortedTerms = [...this.config.customTerms].sort((a, b) => b.length - a.length);
      for (const term of sortedTerms) {
        const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(term)}(?![\\p{L}\\p{N}_])`, 'giu');
        out = out.replace(re, () => record('custom_term', 'Terme confidentiel', 'CONFIDENTIEL'));
      }
    }

    return { redacted: out, findings };
  }

  sanitizeForProvider(input: {
    systemPrompt: string;
    messages: LlmMessage[];
    isLocalProvider: boolean;
    modeOverride?: DlpMode;
    ollamaAvailable?: boolean;
  }): DlpSanitizeResult {
    const effectiveMode: DlpMode =
      input.modeOverride ?? (this.config.enabled ? this.config.mode : 'off');

    if (input.isLocalProvider || effectiveMode === 'off') {
      return {
        systemPrompt: input.systemPrompt,
        messages: input.messages,
        report: {
          applied: false,
          mode: effectiveMode,
          providerIsLocal: input.isLocalProvider,
          findingsCount: 0,
          findings: [],
          blocked: false,
          summary: null,
        },
      };
    }

    const counters: Record<string, number> = {};
    const mergedFindings = new Map<string, DlpFinding>();
    const mergeMap = (m: Map<string, DlpFinding>) => {
      for (const [k, f] of m.entries()) {
        const prev = mergedFindings.get(k);
        if (prev) prev.count += f.count;
        else mergedFindings.set(k, { ...f });
      }
    };

    const sysScan = this.scanText(input.systemPrompt, counters);
    mergeMap(sysScan.findings);

    const sanitizedMessages: LlmMessage[] = input.messages.map((msg) => {
      const scan = this.scanText(msg.content, counters);
      mergeMap(scan.findings);
      return {
        ...msg,
        content: scan.redacted,
      };
    });

    const findingsList = Array.from(mergedFindings.values());
    const findingsCount = findingsList.reduce((acc, f) => acc + f.count, 0);

    if (findingsCount === 0) {
      return {
        systemPrompt: input.systemPrompt,
        messages: input.messages,
        report: {
          applied: true,
          mode: effectiveMode,
          providerIsLocal: false,
          findingsCount: 0,
          findings: [],
          blocked: false,
          summary: null,
        },
      };
    }

    const labels = findingsList.map((f) => `${f.count}× ${f.label}`).join(', ');

    if (effectiveMode === 'block') {
      throw new DlpBlockedError(
        `🛡️ Bouclier DLP : envoi cloud bloqué (${findingsCount} élément(s) sensible(s) détecté(s) : ${labels}). Masque-les ou bascule sur Ollama local.`,
        {
          findingsCount,
          findings: findingsList,
          ollamaAvailable: input.ollamaAvailable,
        },
      );
    }

    return {
      systemPrompt: sysScan.redacted,
      messages: sanitizedMessages,
      report: {
        applied: true,
        mode: effectiveMode,
        providerIsLocal: false,
        findingsCount,
        findings: findingsList,
        blocked: false,
        summary: `🛡️ DLP : ${findingsCount} élément(s) masqué(s) avant envoi cloud (${labels})`,
      },
    };
  }

  reload(): void {
    this.config = { ...DEFAULT_DLP_CONFIG, customTerms: [] };
    this.load();
  }

  private load(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<DlpConfig>;
      this.config = {
        enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
        mode: raw.mode === 'block' || raw.mode === 'off' ? raw.mode : 'redact',
        detectSecrets: typeof raw.detectSecrets === 'boolean' ? raw.detectSecrets : true,
        detectIban: typeof raw.detectIban === 'boolean' ? raw.detectIban : true,
        detectCards: typeof raw.detectCards === 'boolean' ? raw.detectCards : true,
        detectNir: typeof raw.detectNir === 'boolean' ? raw.detectNir : true,
        customTerms: Array.isArray(raw.customTerms)
          ? raw.customTerms.filter((t): t is string => typeof t === 'string' && t.trim().length >= 3)
          : [],
      };
    } catch {
      this.config = { ...DEFAULT_DLP_CONFIG, customTerms: [] };
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    atomicWriteJsonSync(this.filePath, this.config);
  }
}
