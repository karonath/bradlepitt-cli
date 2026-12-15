import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteFileSync } from './atomic-fs.js';
import { SystemCheckpointStore } from './checkpoint-store.js';
import { assertPathNotSensitive } from './input-resolver.js';
import { PolicyGate } from './policy-gate.js';
import { isSensitiveFilePath, isShadowForbiddenWritePath } from './security-patterns.js';
import { FilesystemZones, Mode, PolicyError } from './types.js';

export interface ShadowChangedFile {
  relPath: string;
  kind: 'added' | 'modified';
  addedLines: number;
  removedLines: number;
  unifiedDiff: string;
}

export interface ShadowVerificationEntry {
  command: string;
  exitCode: number;
  ok: boolean;
  durationMs: number;
  outputPreview: string;
}

export interface ShadowDiffReport {
  runId: string;
  sourceWorkspace: string;
  status: 'ready' | 'applied' | 'discarded' | 'empty';
  changedFiles: ShadowChangedFile[];
  verifications: ShadowVerificationEntry[];
  allVerificationsPassed: boolean;
  createdAt: string;
  appliedAt?: string;
}

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'state',
  '.next',
  'build',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
]);

const ALLOWED_VERIFY_COMMANDS: RegExp[] = [
  /^node\s+--(?:test|check)\s+[^;&|`$<>]+$/,
  /^npm\s+(?:test|run\s+(?:build|test|lint|typecheck|check))(?:\s+--\s+[^;&|`$<>]+)?$/,
  /^npx\s+tsc\s+--noEmit(?:\s+[^;&|`$<>]+)?$/,
  /^python3\s+-m\s+(?:unittest|pytest|py_compile)(?:\s+[^;&|`$<>]+)?$/,
  /^pytest(?:\s+[^;&|`$<>]+)?$/,
  /^(?:go\s+test|cargo\s+(?:test|check))(?:\s+[^;&|`$<>]+)?$/,
];

const SANDBOX_EXEC_BIN = '/usr/bin/sandbox-exec';

function escapeSeatbeltString(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function resolveHomeToolchainRoot(binPath: string, realHome: string): string | null {
  const realBin = resolveRealSafe(binPath);
  if (!realBin.startsWith(realHome + path.sep)) return null;
  const binDir = path.dirname(realBin);
  const parent = path.dirname(binDir);
  if (parent !== realHome && parent.startsWith(realHome + path.sep)) {
    return parent;
  }
  return binDir;
}

function buildMacSeatbeltProfile(
  shadowDir: string,
  stateRootDir: string,
  sourceWorkspace: string,
  execBin: string,
): string {
  const realShadow = resolveRealSafe(shadowDir);
  const realState = resolveRealSafe(stateRootDir);
  const realHome = resolveRealSafe(os.homedir());
  const deniedReadSubpaths = [
    path.join(realHome, '.ssh'),
    path.join(realHome, '.aws'),
    path.join(realHome, '.gnupg'),
    path.join(realHome, '.kube'),
    path.join(realHome, '.config', 'gh'),
    path.join(realHome, '.netrc'),
    path.join(realHome, '.docker'),
    path.join(realHome, '.git-credentials'),
    path.join(realHome, 'Library', 'Keychains'),
  ];
  const denyReads = deniedReadSubpaths
    .map((p) => `  (subpath "${escapeSeatbeltString(p)}")`)
    .join('\n');

  const allowedReadRoots = new Set<string>([realShadow]);
  const nodeRoot = resolveHomeToolchainRoot(process.execPath, realHome);
  if (nodeRoot) allowedReadRoots.add(nodeRoot);
  const binRoot = resolveHomeToolchainRoot(execBin, realHome);
  if (binRoot) allowedReadRoots.add(binRoot);
  const sourceNodeModules = path.join(resolveRealSafe(sourceWorkspace), 'node_modules');
  if (fs.existsSync(sourceNodeModules)) {
    allowedReadRoots.add(resolveRealSafe(sourceNodeModules));
  }
  const allowReads = [...allowedReadRoots]
    .map((p) => `(allow file-read-data (subpath "${escapeSeatbeltString(p)}"))`)
    .join('\n');

  // Seatbelt SBPL :
  // - Bloque totalement réseau + lecture/metadata sur dotfiles sensibles & Keychains
  // - Bloque file-read-data sur tout $HOME et stateRootDir (coffres PRO/PERSO, Documents, secrets.json)
  //   tout en autorisant lstat/realpath sur les dossiers parents, puis ré-autorise uniquement la sandbox + toolchain.
  return [
    '(version 1)',
    '(allow default)',
    '(deny network*)',
    '(deny file-write* (subpath "/"))',
    '(allow file-write*',
    `  (subpath "${escapeSeatbeltString(realShadow)}")`,
    '  (subpath "/tmp")',
    '  (subpath "/private/tmp")',
    '  (subpath "/private/var/folders")',
    '  (literal "/dev/null")',
    '  (literal "/dev/tty")',
    '  (literal "/dev/stdout")',
    '  (literal "/dev/stderr"))',
    '(deny file-read*',
    denyReads + ')',
    `(deny file-read-data (subpath "${escapeSeatbeltString(realHome)}"))`,
    `(deny file-read-data (subpath "${escapeSeatbeltString(realState)}"))`,
    allowReads,
  ].join('\n');
}

const MAX_COPY_FILES = 2_000;
const MAX_COPY_FILE_BYTES = 2 * 1024 * 1024;
const MAX_DIFF_PREVIEW_LINES = 80;

function resolveRealSafe(absPath: string): string {
  try {
    if (fs.existsSync(absPath)) return fs.realpathSync(absPath);
    const parent = path.dirname(absPath);
    if (fs.existsSync(parent)) return path.join(fs.realpathSync(parent), path.basename(absPath));
  } catch {
    // Fallback lexical
  }
  return path.resolve(absPath);
}

function assertInsideRoot(rootDir: string, candidatePath: string, forWrite = false): string {
  const realRoot = resolveRealSafe(rootDir);
  const abs = path.resolve(realRoot, candidatePath);
  const realTarget = resolveRealSafe(abs);
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
    throw new PolicyError(
      'POLICY_DENIED_PATH',
      `Évasion hors Shadow Workspace bloquée : "${candidatePath}".`,
      { candidatePath },
    );
  }
  const relPosix = path.relative(realRoot, realTarget).replace(/\\/g, '/');
  if (isSensitiveFilePath(relPosix) || relPosix.startsWith('node_modules/')) {
    throw new PolicyError(
      'POLICY_DENIED_PATH',
      `Chemin protégé interdit dans le Shadow Workspace : "${relPosix}".`,
      { relPosix },
    );
  }
  if (forWrite && isShadowForbiddenWritePath(relPosix)) {
    throw new PolicyError(
      'POLICY_DENIED_PATH',
      `Modification de fichier de build/hooks interdite en Shadow Workspace : "${relPosix}".`,
      { relPosix },
    );
  }
  return realTarget;
}

function buildCompactDiff(
  relPath: string,
  oldText: string | null,
  newText: string,
): { unifiedDiff: string; addedLines: number; removedLines: number } {
  const oldLines = oldText === null ? [] : oldText.split('\n');
  const newLines = newText.split('\n');

  if (oldText === null) {
    const preview = newLines
      .slice(0, MAX_DIFF_PREVIEW_LINES)
      .map((l) => `+ ${l}`);
    if (newLines.length > MAX_DIFF_PREVIEW_LINES) {
      preview.push(`… (+${newLines.length - MAX_DIFF_PREVIEW_LINES} lignes)`);
    }
    return {
      unifiedDiff: `--- /dev/null\n+++ b/${relPath}\n${preview.join('\n')}`,
      addedLines: newLines.length,
      removedLines: 0,
    };
  }

  // Diff ligne par ligne compact autour des zones modifiées
  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const removed = oldLines.slice(prefix, oldLines.length - suffix);
  const added = newLines.slice(prefix, newLines.length - suffix);
  const ctxBefore = oldLines.slice(Math.max(0, prefix - 2), prefix).map((l) => `  ${l}`);
  const ctxAfter = oldLines
    .slice(oldLines.length - suffix, Math.min(oldLines.length, oldLines.length - suffix + 2))
    .map((l) => `  ${l}`);
  const body = [
    ...ctxBefore,
    ...removed.map((l) => `- ${l}`),
    ...added.map((l) => `+ ${l}`),
    ...ctxAfter,
  ].slice(0, MAX_DIFF_PREVIEW_LINES);

  return {
    unifiedDiff: `--- a/${relPath}\n+++ b/${relPath}\n@@ -${prefix + 1},${removed.length} +${prefix + 1},${added.length} @@\n${body.join('\n')}`,
    addedLines: added.length,
    removedLines: removed.length,
  };
}

const FORBIDDEN_VERIFY_FLAGS_RE =
  /(?:^|\s)(?:--import|--require|-r|--loader|--experimental-loader|-e|--eval|-p|--print|-c|-exec|--config|--inspect(?:-brk)?)(?:\s|=|$)/i;

export function isAllowedShadowVerifyCommand(rawCmd: string): boolean {
  const cmd = rawCmd.trim();
  if (!cmd || cmd.length > 300) return false;
  if (/[;&|`$<>]|\n/.test(cmd)) return false;
  if (FORBIDDEN_VERIFY_FLAGS_RE.test(cmd)) return false;
  return ALLOWED_VERIFY_COMMANDS.some((re) => re.test(cmd));
}

function splitArgsSimple(cmd: string): { bin: string; args: string[] } {
  const tokens: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cmd.trim())) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3] ?? '');
  }
  const [bin = '', ...args] = tokens;
  return { bin, args };
}

function resolveBinWithNodeDir(bin: string): string {
  if (!bin || bin.includes('/') || bin.includes('\\')) return bin;
  const nodeBinDir = path.dirname(process.execPath);
  const cand = path.join(nodeBinDir, bin);
  try {
    if (fs.existsSync(cand)) {
      fs.accessSync(cand, fs.constants.X_OK);
      return cand;
    }
  } catch {
    // Fallback
  }
  return bin;
}

/**
 * Instance isolée d'un Shadow Workspace pour un run d'équipe :
 * - Copie légère du workspace source sans aucun secret (.env, secrets.json, clés SSH)
 * - Toutes les écritures/éditions et tests s'exécutent dans la sandbox (réseau coupé par proxy blackhole)
 * - Produit un diff vérifié prêt pour validation humaine 1-clic avant toute écriture réelle.
 */
export class ShadowWorkspaceSession {
  readonly runId: string;
  readonly sourceWorkspace: string;
  readonly shadowDir: string;
  readonly stateRootDir: string;
  readonly createdAt: string;
  private readonly touchedRelPaths = new Set<string>();
  private readonly verifications: ShadowVerificationEntry[] = [];
  private status: ShadowDiffReport['status'] = 'ready';
  private appliedAt?: string;

  constructor(runId: string, sourceWorkspace: string, shadowRootDir: string) {
    this.runId = runId;
    this.sourceWorkspace = resolveRealSafe(sourceWorkspace);
    this.shadowDir = path.join(path.resolve(shadowRootDir), runId);
    this.stateRootDir = path.dirname(path.resolve(shadowRootDir));
    this.createdAt = new Date().toISOString();
    this.materializeCopy();
  }

  private materializeCopy(): void {
    fs.mkdirSync(this.shadowDir, { recursive: true, mode: 0o700 });
    let copied = 0;
    const walk = (srcDir: string, dstDir: string) => {
      if (copied >= MAX_COPY_FILES) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(srcDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (copied >= MAX_COPY_FILES) break;
        if (entry.name === '.DS_Store') continue;
        const srcAbs = path.join(srcDir, entry.name);
        const dstAbs = path.join(dstDir, entry.name);
        const relPosix = path.relative(this.sourceWorkspace, srcAbs).replace(/\\/g, '/');
        if (isSensitiveFilePath(relPosix)) continue;

        if (entry.isDirectory()) {
          if (entry.name === 'node_modules') {
            // Symlink read-only vers node_modules pour que npm test / tsc tournent sans dupliquer 300 Mo
            try {
              if (!fs.existsSync(dstAbs)) {
                fs.symlinkSync(srcAbs, dstAbs, 'dir');
              }
            } catch {
              // Ignore si symlink impossible
            }
            continue;
          }
          if (SKIP_DIRS.has(entry.name)) continue;
          fs.mkdirSync(dstAbs, { recursive: true, mode: 0o700 });
          walk(srcAbs, dstAbs);
        } else if (entry.isFile()) {
          try {
            const st = fs.statSync(srcAbs);
            if (st.size > MAX_COPY_FILE_BYTES) continue;
            fs.copyFileSync(srcAbs, dstAbs);
            copied += 1;
          } catch {
            // Ignore fichier illisible
          }
        }
      }
    };
    if (fs.existsSync(this.sourceWorkspace)) {
      walk(this.sourceWorkspace, this.shadowDir);
    }
  }

  readFile(relPath: string): string {
    const abs = assertInsideRoot(this.shadowDir, relPath);
    if (!fs.existsSync(abs)) {
      throw new Error(`Fichier introuvable dans la sandbox : "${relPath}".`);
    }
    return fs.readFileSync(abs, 'utf8');
  }

  writeFile(relPath: string, content: string): { relPath: string; bytes: number } {
    const abs = assertInsideRoot(this.shadowDir, relPath, true);
    const normRel = path.relative(resolveRealSafe(this.shadowDir), abs).replace(/\\/g, '/');
    atomicWriteFileSync(abs, content);
    this.touchedRelPaths.add(normRel);
    return { relPath: normRel, bytes: Buffer.byteLength(content, 'utf8') };
  }

  editFile(
    relPath: string,
    target: string,
    replacement: string,
  ): { relPath: string; occurrences: number } {
    const abs = assertInsideRoot(this.shadowDir, relPath, true);
    if (!fs.existsSync(abs)) {
      throw new Error(`Fichier introuvable dans la sandbox : "${relPath}".`);
    }
    const before = fs.readFileSync(abs, 'utf8');
    if (!target || !before.includes(target)) {
      throw new Error(`Bloc cible introuvable dans "${relPath}" (sandbox).`);
    }
    const occurrences = before.split(target).length - 1;
    const after = before.replace(target, replacement);
    atomicWriteFileSync(abs, after);
    const normRel = path.relative(resolveRealSafe(this.shadowDir), abs).replace(/\\/g, '/');
    this.touchedRelPaths.add(normRel);
    return { relPath: normRel, occurrences };
  }

  async runVerification(
    command: string,
    timeoutMs = 20_000,
    signal?: AbortSignal,
  ): Promise<ShadowVerificationEntry> {
    const trimmed = command.trim();
    if (!isAllowedShadowVerifyCommand(trimmed)) {
      throw new PolicyError(
        'POLICY_DENIED_PATH',
        `Commande refusée dans la sandbox Shadow Workspace (autorisé : node --test/--check, npm test/run build/lint, npx tsc --noEmit, pytest/unittest, go/cargo test) : "${trimmed}".`,
        { command: trimmed },
      );
    }
    const { bin: rawBin, args } = splitArgsSimple(trimmed);
    const bin = resolveBinWithNodeDir(rawBin);
    const nodeBinDir = path.dirname(process.execPath);

    // Environnement en LISTE BLANCHE stricte + HOME/TMP isolés dans la sandbox (zéro SSH_AUTH_SOCK, AWS_*, GH_*, DATABASE_URL)
    const shadowHome = path.join(this.shadowDir, '.home');
    const shadowTmp = path.join(this.shadowDir, '.tmp');
    fs.mkdirSync(shadowHome, { recursive: true, mode: 0o700 });
    fs.mkdirSync(shadowTmp, { recursive: true, mode: 0o700 });

    const basePath = process.env.PATH ?? '/usr/bin:/bin:/usr/local/bin';
    const cleanPath = basePath.split(path.delimiter).includes(nodeBinDir)
      ? basePath
      : `${nodeBinDir}${path.delimiter}${basePath}`;

    const sandboxEnv: NodeJS.ProcessEnv = {
      PATH: cleanPath,
      LANG: process.env.LANG || 'en_US.UTF-8',
      LC_ALL: process.env.LC_ALL || 'en_US.UTF-8',
      TERM: 'dumb',
      TZ: process.env.TZ || 'UTC',
      HOME: shadowHome,
      TMPDIR: shadowTmp,
      XDG_CONFIG_HOME: shadowHome,
      XDG_CACHE_HOME: shadowTmp,
      NPM_CONFIG_CACHE: shadowTmp,
      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      ALL_PROXY: 'http://127.0.0.1:9',
      NO_PROXY: '',
      NO_COLOR: '1',
      BRAD_SANDBOX: '1',
    };

    // Isolation noyau macOS (Seatbelt sandbox-exec) : réseau coupé + écritures confinées + lecture secrets bloquée
    const useMacSandbox =
      process.platform === 'darwin' && fs.existsSync(SANDBOX_EXEC_BIN);
    const spawnBin = useMacSandbox ? SANDBOX_EXEC_BIN : bin;
    const spawnArgs = useMacSandbox
      ? [
          '-p',
          buildMacSeatbeltProfile(this.shadowDir, this.stateRootDir, this.sourceWorkspace, bin),
          bin,
          ...args,
        ]
      : args;

    const t0 = Date.now();
    const res = await new Promise<{ exitCode: number; out: string }>((resolve) => {
      const child = spawn(spawnBin, spawnArgs, {
        cwd: this.shadowDir,
        shell: false,
        detached: true,
        env: sandboxEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let settled = false;
      const killTree = (sig: NodeJS.Signals) => {
        try {
          if (child.pid) process.kill(-child.pid, sig);
          else child.kill(sig);
        } catch {
          try {
            child.kill(sig);
          } catch {
            // Ignore
          }
        }
      };
      const done = (exitCode: number) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve({ exitCode, out });
      };
      const onAbort = () => {
        killTree('SIGTERM');
        setTimeout(() => killTree('SIGKILL'), 300).unref();
        done(-1);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => {
        killTree('SIGTERM');
        setTimeout(() => killTree('SIGKILL'), 300).unref();
        out += '\n[TIMEOUT sandbox atteint]';
        done(124);
      }, timeoutMs);

      const append = (chunk: Buffer) => {
        if (out.length < 10_000) out += chunk.toString('utf8');
      };
      child.stdout.on('data', append);
      child.stderr.on('data', append);
      child.on('error', (err) => {
        out += `\n${err.message}`;
        done(1);
      });
      child.on('close', (code) => done(code ?? 1));
    });

    const entry: ShadowVerificationEntry = {
      command: trimmed,
      exitCode: res.exitCode,
      ok: res.exitCode === 0,
      durationMs: Date.now() - t0,
      outputPreview: res.out.trim().slice(0, 1800) || '(sortie vide)',
    };
    this.verifications.push(entry);
    return entry;
  }

  buildDiffReport(): ShadowDiffReport {
    const changedFiles: ShadowChangedFile[] = [];
    for (const relPath of Array.from(this.touchedRelPaths).sort()) {
      const shadowAbs = path.join(this.shadowDir, relPath);
      if (!fs.existsSync(shadowAbs)) continue;
      const newText = fs.readFileSync(shadowAbs, 'utf8');
      const srcAbs = path.join(this.sourceWorkspace, relPath);
      const existed = fs.existsSync(srcAbs);
      const oldText = existed ? fs.readFileSync(srcAbs, 'utf8') : null;
      if (oldText === newText) continue;
      const diff = buildCompactDiff(relPath, oldText, newText);
      changedFiles.push({
        relPath,
        kind: existed ? 'modified' : 'added',
        addedLines: diff.addedLines,
        removedLines: diff.removedLines,
        unifiedDiff: diff.unifiedDiff,
      });
    }

    const effectiveStatus: ShadowDiffReport['status'] =
      this.status === 'applied' || this.status === 'discarded'
        ? this.status
        : changedFiles.length === 0
          ? 'empty'
          : 'ready';

    return {
      runId: this.runId,
      sourceWorkspace: this.sourceWorkspace,
      status: effectiveStatus,
      changedFiles,
      verifications: this.verifications.slice(),
      allVerificationsPassed:
        this.verifications.length > 0 && this.verifications.every((v) => v.ok),
      createdAt: this.createdAt,
      ...(this.appliedAt ? { appliedAt: this.appliedAt } : {}),
    };
  }

  applyToSource(options: {
    mode: Mode;
    policyGate: PolicyGate;
    filesystemZones?: FilesystemZones;
    checkpointStore?: SystemCheckpointStore;
    bradWorkspaceRoot?: string;
  }): { appliedFiles: string[]; checkpointId?: string } {
    if (this.status === 'discarded') {
      throw new Error('Cette sandbox a déjà été purgée.');
    }
    const report = this.buildDiffReport();
    if (report.changedFiles.length === 0) {
      throw new Error('Aucune modification à appliquer depuis la sandbox.');
    }

    // 1. Validation PolicyGate & anti-sensible sur TOUS les fichiers avant toute écriture
    const planned: Array<{ relPath: string; targetAbs: string; content: string }> = [];
    for (const cf of report.changedFiles) {
      const targetAbs = assertInsideRoot(this.sourceWorkspace, cf.relPath);
      assertPathNotSensitive(targetAbs);
      if (options.filesystemZones) {
        options.policyGate.assertFileAccessAllowed(
          options.mode,
          'write',
          targetAbs,
          options.filesystemZones,
        );
      }
      const content = fs.readFileSync(path.join(this.shadowDir, cf.relPath), 'utf8');
      planned.push({ relPath: cf.relPath, targetAbs, content });
    }

    // 2. Checkpoint pré-vol automatique si au moins un fichier touche le workspace Brad
    let checkpointId: string | undefined;
    if (options.checkpointStore && options.bradWorkspaceRoot) {
      const bradRoot = resolveRealSafe(options.bradWorkspaceRoot);
      const bradTargets = planned
        .map((p) => p.targetAbs)
        .filter((abs) => abs === bradRoot || abs.startsWith(bradRoot + path.sep));
      if (bradTargets.length > 0) {
        const cp = options.checkpointStore.createFilesCheckpoint({
          absPaths: bradTargets,
          label: `Pre-shadow-apply (${this.runId})`,
          trigger: 'shadow_workspace_apply',
          kind: 'auto_preflight',
        });
        checkpointId = cp.id;
      }
    }

    // 3. Application atomique vers le vrai workspace
    for (const p of planned) {
      atomicWriteFileSync(p.targetAbs, p.content);
    }

    this.status = 'applied';
    this.appliedAt = new Date().toISOString();
    this.cleanupDir();
    return { appliedFiles: planned.map((p) => p.relPath), checkpointId };
  }

  readFileComparison(relPath: string): {
    relPath: string;
    sourceAbsPath: string;
    originalContent: string;
    proposedContent: string;
    kind: 'added' | 'modified';
  } {
    const cleanRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const shadowAbs = assertInsideRoot(this.shadowDir, cleanRel);
    const sourceAbs = assertInsideRoot(this.sourceWorkspace, cleanRel);
    assertPathNotSensitive(sourceAbs);
    if (!fs.existsSync(shadowAbs)) {
      throw new Error(`Fichier introuvable dans le Shadow Workspace : "${cleanRel}".`);
    }
    const proposedContent = fs.readFileSync(shadowAbs, 'utf8');
    const existed = fs.existsSync(sourceAbs);
    const originalContent = existed ? fs.readFileSync(sourceAbs, 'utf8') : '';
    return {
      relPath: cleanRel,
      sourceAbsPath: sourceAbs,
      originalContent,
      proposedContent,
      kind: existed ? 'modified' : 'added',
    };
  }

  discard(): void {
    this.status = 'discarded';
    this.cleanupDir();
  }

  cleanupDir(): void {
    try {
      if (fs.existsSync(this.shadowDir)) {
        fs.rmSync(this.shadowDir, { recursive: true, force: true });
      }
    } catch {
      // Non bloquant
    }
  }
}

export class ShadowWorkspaceStore {
  private readonly rootDir: string;
  private readonly sessions = new Map<string, ShadowWorkspaceSession>();

  constructor(stateDir: string) {
    this.rootDir = path.join(path.resolve(stateDir), 'shadow-workspaces');
    fs.mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
    this.cleanupOrphans();
  }

  /** Purge au démarrage les anciens répertoires shadow laissés par un arrêt brutal. */
  cleanupOrphans(): number {
    let removed = 0;
    try {
      for (const entry of fs.readdirSync(this.rootDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (this.sessions.has(entry.name)) continue;
        fs.rmSync(path.join(this.rootDir, entry.name), { recursive: true, force: true });
        removed += 1;
      }
    } catch {
      // Non bloquant
    }
    return removed;
  }

  create(runId: string, sourceWorkspace: string): ShadowWorkspaceSession {
    const existing = this.sessions.get(runId);
    if (existing) existing.cleanupDir();
    const sess = new ShadowWorkspaceSession(runId, sourceWorkspace, this.rootDir);
    this.sessions.set(runId, sess);
    // Garde au maximum 8 sandboxes en mémoire/disque pour éviter toute dérive
    if (this.sessions.size > 8) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey && oldestKey !== runId) {
        this.sessions.get(oldestKey)?.discard();
        this.sessions.delete(oldestKey);
      }
    }
    return sess;
  }

  get(runId: string): ShadowWorkspaceSession | undefined {
    return this.sessions.get(runId);
  }

  discard(runId: string): boolean {
    const sess = this.sessions.get(runId);
    if (!sess) return false;
    sess.discard();
    this.sessions.delete(runId);
    return true;
  }
}
