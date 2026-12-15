import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertPathNotSensitive } from './input-resolver.js';
import { PolicyGate } from './policy-gate.js';
import { SENSITIVE_ENV_RE } from './security-patterns.js';
import { FilesystemZones, Mode, PolicyError } from './types.js';

export type CommandRiskTier =
  | 'blocked'
  | 'tier0_readonly'
  | 'tier1_local'
  | 'tier2_sensitive';

export interface CommandClassification {
  tier: CommandRiskTier;
  reason: string;
  requiresApproval: boolean;
}

export interface CommandExecutionResult {
  command: string;
  cwd: string;
  tier: CommandRiskTier;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  truncated: boolean;
  redactedSecretsCount: number;
}

const MAX_OUTPUT_CHARS = 14_000;
const DEFAULT_TIMEOUT_MS = 25_000;

/**
 * Commandes destructrices ou d'exfiltration bloquées EN DUR (même avec validation).
 */
const HARD_BLOCKED_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f?\s+(\/|~|\$HOME)(\s|$)/, reason: 'Suppression récursive racine/home bloquée en dur.' },
  { re: /\brm\s+-[a-zA-Z]*f[a-zA-Z]*r\s+(\/|~|\$HOME)(\s|$)/, reason: 'Suppression récursive racine/home bloquée en dur.' },
  { re: /\b(mkfs|fdisk|diskutil\s+erase|shutdown|reboot|halt)\b/, reason: 'Commande système destructrice bloquée en dur.' },
  { re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, reason: 'Fork bomb bloquée en dur.' },
  { re: /\b(curl|wget)\b[^|]*\|\s*(sh|bash|zsh)\b/, reason: 'Exécution directe depuis Internet (pipe vers shell) bloquée en dur.' },
  { re: /(\.ssh\/|state\/secrets\.json|\.aws\/credentials|\.gnupg\/|Keychains\/)/i, reason: 'Accès direct aux fichiers de secrets/clés SSH bloqué en dur.' },
  { re: /(^|[;&|]\s*)(env|printenv)(\s|$)/, reason: 'Dump complet des variables d’environnement bloqué pour éviter toute fuite de clés API.' },
];

/**
 * Commandes strictement lecture seule autorisées en autonomie Tier 0 (aucun opérateur d'écriture/chaînage dangereux).
 */
const TIER0_SAFE_PREFIXES = [
  /^pwd$/,
  /^whoami$/,
  /^date(\s+[^;&|`$<>]+)?$/,
  /^uname(\s+-[a-zA-Z]+)?$/,
  /^sw_vers(\s+-[a-zA-Z]+)?$/,
  /^uptime$/,
  /^vm_stat$/,
  /^lscpu$/,
  /^free(\s+-[a-zA-Z]+)?$/,
  /^diskutil\s+list$/,
  /^sysctl\s+(?:-[a-zA-Z]+\s+)*(?:hw|machdep|kern|vm)\.[a-zA-Z0-9._-]+(?:\s+(?:hw|machdep|kern|vm)\.[a-zA-Z0-9._-]+)*$/,
  /^system_profiler\s+(?:SPHardwareDataType|SPSoftwareDataType|SPMemoryDataType|SPStorageDataType|SPDisplaysDataType)(?:\s+(?:SPHardwareDataType|SPSoftwareDataType|SPMemoryDataType|SPStorageDataType|SPDisplaysDataType))*$/,
  /^df\s+-h(\s+[^;&|`$<>]+)?$/,
  /^du\s+-sh(\s+[^;&|`$<>]+)?$/,
  /^ls(\s+[^;&|`$<>]+)?$/,
  /^which\s+[a-zA-Z0-9._-]+$/,
  /^(node|npm|npx|python3|git|gh|docker|aws|ollama|brew)\s+(--version|-v|-V)$/,
  /^git\s+(status|log|diff|branch|show|rev-parse|remote\s+-v)(\s+[^;&|`$<>]+)?$/,
  /^(cat|head|tail|wc|stat|file)\s+[^;&|`$<>]+$/,
  /^(grep|rg|find)\s+[^;&|`$<>]+$/,
  /^ollama\s+list$/,
];

/**
 * Liste blanche stricte des commandes locales Tier 1 (build, tests, lint, mkdir, git local).
 * Toute commande hors Tier 0 et hors cette liste blanche (ex. `node -e`, `python3 -c`, `osascript`,
 * `sed -i`, `tee`, `nc`, `tar`, `npm install`) est classée Tier 2 (approbation humaine obligatoire).
 */
const TIER1_LOCAL_ALLOWLIST: RegExp[] = [
  /^npm\s+(?:test|run\s+(?:build|test|lint|typecheck|check|format))(?:\s+[^;&|`$<>]+)?$/,
  /^npx\s+(?:tsc|vitest|jest|eslint|prettier)(?:\s+[^;&|`$<>]+)?$/,
  /^tsc(?:\s+[^;&|`$<>]+)?$/,
  /^node\s+--(?:test|check)(?:\s+[^;&|`$<>]+)?$/,
  /^(?:pytest|python3\s+-m\s+(?:pytest|unittest|py_compile))(?:\s+[^;&|`$<>]+)?$/,
  /^(?:go\s+(?:test|build|vet)|cargo\s+(?:test|check|build|clippy))(?:\s+[^;&|`$<>]+)?$/,
  /^git\s+(?:add|commit|switch|checkout\s+-b|branch|stash|fetch|pull)(?:\s+[^;&|`$<>]+)?$/,
  /^mkdir(?:\s+-p)?\s+[^;&|`$<>]+$/,
  /^echo\s+[^;&|`$<>]+$/,
];

const TIER2_SENSITIVE_PATTERNS = [
  /\b(sudo|rm\b|mv\b|chmod\b|chown\b|kill\b|pkill\b|git\s+(push|reset|rebase|clean|checkout\s+--)|npm\s+(publish|install|i\b|uninstall)|docker\s+(rm|rmi|system\s+prune)|curl\b|wget\b|ssh\b|scp\b|rsync\b|nc\b|osascript\b|security\b|tee\b)\b/i,
  /[>]{1,2}\s*\S+/, // redirection fichier
];

const SECRET_REDACT_PATTERNS = [
  /\bsk-[a-zA-Z0-9_-]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bgh[pousr]_[0-9A-Za-z]{20,}\b/g,
  /\bglpat-[0-9A-Za-z_-]{16,}\b/g,
  /-----BEGIN [A-Z ]+ PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+ PRIVATE KEY-----/g,
];

export function redactSecretsInOutput(text: string): { text: string; count: number } {
  let count = 0;
  let out = text;
  for (const re of SECRET_REDACT_PATTERNS) {
    out = out.replace(re, () => {
      count += 1;
      return '[SECRET_MASQUÉ]';
    });
  }
  return { text: out, count };
}

const DANGEROUS_FIND_FLAGS = /\s-(?:delete|exec|execdir|ok|okdir|fls|fprint|fprint0|fprintf)(?:\s|$)/i;

function buildSanitizedChildEnv(mergedPath: string): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SENSITIVE_ENV_RE.test(k)) continue;
    if (k === 'NODE_TEST_CONTEXT') continue;
    clean[k] = v;
  }
  clean.PATH = mergedPath;
  return clean;
}

function extractPathLikeTokens(cmd: string): string[] {
  const tokens = cmd.match(/"[^"]+"|'[^']+'|\S+/g) ?? [];
  return tokens
    .slice(1)
    .map((t) => t.replace(/^["']|["']$/g, ''))
    .filter((t) => t.length > 0 && !t.startsWith('-'));
}

const TIER0_SAFE_PIPE_FILTERS = [
  /^(head|tail|wc|sort|uniq|cut|tr)(\s+[^;&`$<>]+)?$/,
  /^(grep|rg)\s+[^;&`$<>]+$/,
];

/**
 * Découpe sur `|` uniquement EN DEHORS des guillemets simples/doubles,
 * afin que `grep -Ev 'Serial|UUID'` ne soit pas cassé en faux segments de pipe.
 */
function splitUnquotedPipes(cmd: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote && cmd[i - 1] !== '\\') quote = null;
      cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
    } else if (ch === '|') {
      parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts.filter(Boolean);
}

function isSafeTier0ReadOnlyPipe(cmd: string): boolean {
  // Interdit tout autre méta-caractère shell (&, ;, `, $, <, >, \n, ||)
  if (/[;&`$<>]|\n|\|\|/.test(cmd)) return false;
  const parts = splitUnquotedPipes(cmd);
  if (parts.length < 2 || parts.length > 3) return false;
  // Le premier maillon doit être une commande lecture seule Tier 0 valide
  if (!TIER0_SAFE_PREFIXES.some((re) => re.test(parts[0]))) return false;
  // Les maillons suivants doivent être des filtres strictement lecture seule
  for (let i = 1; i < parts.length; i += 1) {
    if (!TIER0_SAFE_PIPE_FILTERS.some((re) => re.test(parts[i]))) {
      return false;
    }
  }
  return true;
}

export function classifyCommand(rawCommand: string): CommandClassification {
  const cmd = rawCommand.trim();
  if (!cmd) {
    return { tier: 'blocked', reason: 'Commande vide.', requiresApproval: true };
  }
  if (cmd.length > 600) {
    return {
      tier: 'blocked',
      reason: 'Commande trop longue (> 600 caractères).',
      requiresApproval: true,
    };
  }

  for (const rule of HARD_BLOCKED_PATTERNS) {
    if (rule.re.test(cmd)) {
      return { tier: 'blocked', reason: rule.reason, requiresApproval: true };
    }
  }

  // Interdit .env dans cat/head/tail/grep en lecture silencieuse
  if (/(^|\s|\/)\.env(\.|\s|$)/i.test(cmd)) {
    return {
      tier: 'blocked',
      reason: 'Lecture directe d’un fichier .env bloquée par sécurité.',
      requiresApproval: true,
    };
  }

  // `find -delete` / `find -exec` ne sont JAMAIS lecture seule Tier 0
  if (/^find\s+/i.test(cmd) && DANGEROUS_FIND_FLAGS.test(cmd)) {
    return {
      tier: 'tier2_sensitive',
      reason: 'Options find destructrices ou d’exécution (-delete / -exec) soumises à validation Tier 2.',
      requiresApproval: true,
    };
  }

  // Empêche toute écriture sysctl (`sysctl -w ...` ou `sysctl key=val`) d'être classée Tier 0
  if (/^sysctl\b/.test(cmd) && (/\s-w\b/.test(cmd) || cmd.includes('='))) {
    return {
      tier: 'tier2_sensitive',
      reason: 'Modification noyau sysctl soumise à validation Tier 2.',
      requiresApproval: true,
    };
  }

  // Commande lecture seule simple ou pipe strictement lecture seule (max 3 maillons, zéro écriture/subshell)
  const hasShellMeta = /[;&|`$<>]|\n/.test(cmd);
  if (
    (!hasShellMeta && TIER0_SAFE_PREFIXES.some((re) => re.test(cmd))) ||
    isSafeTier0ReadOnlyPipe(cmd)
  ) {
    return {
      tier: 'tier0_readonly',
      reason: 'Commande lecture seule sûre (Tier 0 — autonome).',
      requiresApproval: false,
    };
  }

  if (TIER2_SENSITIVE_PATTERNS.some((re) => re.test(cmd))) {
    return {
      tier: 'tier2_sensitive',
      reason: 'Commande modifiante, réseau ou sensible (Tier 2 — validation explicite requise).',
      requiresApproval: true,
    };
  }

  if (!hasShellMeta && TIER1_LOCAL_ALLOWLIST.some((re) => re.test(cmd))) {
    return {
      tier: 'tier1_local',
      reason: 'Commande d’exécution locale (Tier 1 — validation requise avant lancement).',
      requiresApproval: true,
    };
  }

  return {
    tier: 'tier2_sensitive',
    reason: 'Commande hors liste blanche Tier 0/1 (Tier 2 — validation humaine explicite requise).',
    requiresApproval: true,
  };
}

export async function runLocalTerminalCommand(options: {
  command: string;
  cwd?: string;
  approved: boolean;
  timeoutMs?: number;
  mode?: Mode;
  policyGate?: PolicyGate;
  zones?: FilesystemZones;
  signal?: AbortSignal;
}): Promise<CommandExecutionResult> {
  if (options.signal?.aborted) {
    const abortErr = new Error('Commande terminal interrompue par l’utilisateur.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }
  const cmd = options.command.trim();
  const classification = classifyCommand(cmd);

  if (classification.tier === 'blocked') {
    throw new PolicyError(
      'POLICY_DENIED_PATH',
      `Commande bloquée par sécurité : ${classification.reason}`,
      { command: cmd, tier: classification.tier },
    );
  }

  if (classification.requiresApproval && !options.approved) {
    throw new PolicyError(
      'POLICY_TIER2_APPROVAL_REQUIRED',
      `Validation explicite requise avant d’exécuter cette commande (${classification.tier}) : ${cmd}`,
      { command: cmd, tier: classification.tier },
    );
  }

  const resolvedCwd = options.cwd?.trim()
    ? path.resolve(options.cwd.trim().replace(/^~\//, `${os.homedir()}/`))
    : process.cwd();

  if (options.mode && options.policyGate && options.zones) {
    options.policyGate.assertFileAccessAllowed(
      options.mode,
      classification.tier === 'tier0_readonly' ? 'read' : 'write',
      resolvedCwd,
      options.zones,
    );
  }

  // Contrôle les arguments de chemin sur TOUS les maillons (y compris pipes Tier 0 & git diff --no-index)
  const cmdSegments = cmd.split('|').map((s) => s.trim()).filter(Boolean);
  for (const seg of cmdSegments) {
    if (!/^(?:cat|head|tail|wc|stat|file|ls|grep|rg|find|git\s+diff)\s+/i.test(seg)) continue;
    for (const tok of extractPathLikeTokens(seg)) {
      const looksLikePath =
        tok.startsWith('/') ||
        tok.startsWith('~/') ||
        tok.startsWith('./') ||
        tok.startsWith('../') ||
        tok.includes('/') ||
        tok.startsWith('.');
      if (!looksLikePath) continue;
      const candidate = tok.startsWith('~/')
        ? path.join(os.homedir(), tok.slice(2))
        : path.resolve(resolvedCwd, tok);
      assertPathNotSensitive(candidate);
      if (options.mode && options.policyGate && options.zones) {
        options.policyGate.assertFileAccessAllowed(
          options.mode,
          'read',
          candidate,
          options.zones,
        );
      }
    }
  }

  if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
    throw new Error(`Répertoire de travail introuvable : "${resolvedCwd}"`);
  }

  const start = Date.now();
  const timeoutMs = Math.min(60_000, Math.max(1000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS));

  // Ajoute ~/.local/node/bin au PATH si présent pour que node/npm fonctionnent immédiatement
  const localNodeBin = path.join(os.homedir(), '.local', 'node', 'bin');
  const basePath = process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin';
  const mergedPath =
    fs.existsSync(localNodeBin) && !basePath.includes(localNodeBin)
      ? `${localNodeBin}:${basePath}`
      : basePath;

  const { exitCode, rawOut, rawErr } = await new Promise<{
    exitCode: number;
    rawOut: string;
    rawErr: string;
  }>((resolve, reject) => {
    const child = spawn('/bin/zsh', ['-c', cmd], {
      cwd: resolvedCwd,
      detached: true,
      env: buildSanitizedChildEnv(mergedPath),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let totalBytes = 0;
    const maxBytes = MAX_OUTPUT_CHARS * 3;
    let settled = false;
    let killEscalation: ReturnType<typeof setTimeout> | null = null;

    const killGroup = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // Déjà terminé
        }
      }
    };

    const cleanupListeners = () => {
      clearTimeout(timer);
      if (killEscalation) clearTimeout(killEscalation);
      if (options.signal) options.signal.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      killGroup('SIGTERM');
      killEscalation = setTimeout(() => killGroup('SIGKILL'), 450);
      killEscalation.unref();
      const abortErr = new Error('Commande terminal interrompue par l’utilisateur.');
      abortErr.name = 'AbortError';
      reject(abortErr);
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      killGroup('SIGTERM');
      setTimeout(() => killGroup('SIGKILL'), 450).unref();
      reject(new Error(`Timeout terminal (${Math.round(timeoutMs / 1000)}s) sur : ${cmd}`));
    }, timeoutMs);

    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout.on('data', (c: Buffer) => {
      if (totalBytes < maxBytes) {
        outChunks.push(c);
        totalBytes += c.length;
      }
    });
    child.stderr.on('data', (c: Buffer) => {
      if (totalBytes < maxBytes) {
        errChunks.push(c);
        totalBytes += c.length;
      }
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolve({
        exitCode: code ?? 0,
        rawOut: Buffer.concat(outChunks).toString('utf8'),
        rawErr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
  });

  const cleanOut = redactSecretsInOutput(rawOut.trim());
  const cleanErr = redactSecretsInOutput(rawErr.trim());
  const truncated =
    cleanOut.text.length > MAX_OUTPUT_CHARS || cleanErr.text.length > MAX_OUTPUT_CHARS;

  return {
    command: cmd,
    cwd: resolvedCwd,
    tier: classification.tier,
    exitCode,
    stdout: cleanOut.text.slice(0, MAX_OUTPUT_CHARS),
    stderr: cleanErr.text.slice(0, MAX_OUTPUT_CHARS),
    durationMs: Date.now() - start,
    truncated,
    redactedSecretsCount: cleanOut.count + cleanErr.count,
  };
}
