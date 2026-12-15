import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteFileSync, atomicWriteJsonSync } from './atomic-fs.js';
import { assertPathNotSensitive, expandUserPath } from './input-resolver.js';
import { PolicyGate } from './policy-gate.js';
import { ConnectorScope, FilesystemZones, Mode, PolicyError } from './types.js';

export type ForgedToolRuntime = 'node' | 'python3';

export interface ForgedToolSpec {
  id: string;
  name: string;
  description: string;
  runtime: ForgedToolRuntime;
  scope: ConnectorScope;
  fileName: string;
  sha256: string;
  testInputJson: string;
  timeoutMs: number;
  verifiedAt: string;
  lastTestPreview?: string;
  runCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ForgedToolView extends ForgedToolSpec {
  integrityOk: boolean;
  codePreview: string;
  code?: string;
}

export interface ToolExecutionResult {
  ok: boolean;
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  sandboxed: boolean;
  parsedJson?: unknown;
}

interface ForgedToolsManifest {
  version: 1;
  tools: ForgedToolSpec[];
}

const SANDBOX_EXEC_BIN = '/usr/bin/sandbox-exec';
const MAX_CODE_BYTES = 64 * 1024;
const MAX_INPUT_BYTES = 256 * 1024;
const MAX_OUTPUT_CHARS = 32_000;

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

function escapeSeatbelt(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function computeToolSha256(runtime: ForgedToolRuntime, code: string): string {
  return crypto
    .createHash('sha256')
    .update(`${runtime}\n${code}`, 'utf8')
    .digest('hex');
}

function slugifyToolId(raw: string): string {
  return (
    raw
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 44) || `tool-${Date.now().toString(36)}`
  );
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

function buildToolSeatbeltProfile(
  runDir: string,
  stateRootDir: string,
  execBin: string,
  readOnlyInputFile?: string,
): string {
  const realRun = resolveRealSafe(runDir);
  const realState = resolveRealSafe(stateRootDir);
  const realHome = resolveRealSafe(os.homedir());
  const deniedReads = [
    path.join(realHome, '.ssh'),
    path.join(realHome, '.aws'),
    path.join(realHome, '.gnupg'),
    path.join(realHome, '.kube'),
    path.join(realHome, '.config', 'gh'),
    path.join(realHome, '.netrc'),
    path.join(realHome, '.docker'),
    path.join(realHome, '.git-credentials'),
    path.join(realHome, 'Library', 'Keychains'),
  ]
    .map((p) => `  (subpath "${escapeSeatbelt(p)}")`)
    .join('\n');

  const allowedReadRoots = new Set<string>([realRun]);
  const nodeRoot = resolveHomeToolchainRoot(process.execPath, realHome);
  if (nodeRoot) allowedReadRoots.add(nodeRoot);
  const binRoot = resolveHomeToolchainRoot(execBin, realHome);
  if (binRoot) allowedReadRoots.add(binRoot);
  const allowReads = [...allowedReadRoots]
    .map((p) => `(allow file-read-data (subpath "${escapeSeatbelt(p)}"))`)
    .join('\n');
  const allowSingleFile = readOnlyInputFile
    ? `(allow file-read-data (literal "${escapeSeatbelt(resolveRealSafe(readOnlyInputFile))}"))`
    : '';

  return [
    '(version 1)',
    '(allow default)',
    '(deny network*)',
    '(deny file-write* (subpath "/"))',
    '(allow file-write*',
    `  (subpath "${escapeSeatbelt(realRun)}")`,
    '  (subpath "/tmp")',
    '  (subpath "/private/tmp")',
    '  (subpath "/private/var/folders")',
    '  (literal "/dev/null")',
    '  (literal "/dev/tty")',
    '  (literal "/dev/stdout")',
    '  (literal "/dev/stderr"))',
    '(deny file-read*',
    deniedReads + ')',
    `(deny file-read-data (subpath "${escapeSeatbelt(realHome)}"))`,
    `(deny file-read-data (subpath "${escapeSeatbelt(realState)}"))`,
    allowReads,
    ...(allowSingleFile ? [allowSingleFile] : []),
  ].join('\n');
}

function isScopeAllowedForMode(scope: ConnectorScope, mode: Mode): boolean {
  if (scope === 'common') return true;
  return scope === mode;
}

export class ToolForgeStore {
  private readonly stateRootDir: string;
  private readonly toolsDir: string;
  private readonly runsRootDir: string;
  private readonly manifestPath: string;
  private manifest: ForgedToolsManifest = { version: 1, tools: [] };

  constructor(stateDir: string) {
    this.stateRootDir = path.resolve(stateDir);
    this.toolsDir = path.join(this.stateRootDir, 'forged-tools');
    this.runsRootDir = path.join(this.toolsDir, '.runs');
    this.manifestPath = path.join(this.toolsDir, 'manifest.json');
    fs.mkdirSync(this.toolsDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.runsRootDir, { recursive: true, mode: 0o700 });
    this.reload();
  }

  reload(): void {
    if (!fs.existsSync(this.manifestPath)) {
      this.manifest = { version: 1, tools: [] };
      return;
    }
    try {
      const parsed = JSON.parse(
        fs.readFileSync(this.manifestPath, 'utf8'),
      ) as Partial<ForgedToolsManifest>;
      this.manifest = {
        version: 1,
        tools: Array.isArray(parsed.tools) ? parsed.tools : [],
      };
    } catch {
      this.manifest = { version: 1, tools: [] };
    }
  }

  private persist(): void {
    atomicWriteJsonSync(this.manifestPath, this.manifest);
  }

  private getToolCodePath(spec: ForgedToolSpec): string {
    return path.join(this.toolsDir, spec.fileName);
  }

  verifyIntegrity(spec: ForgedToolSpec): { ok: boolean; code?: string; actualSha256?: string } {
    const filePath = this.getToolCodePath(spec);
    if (!fs.existsSync(filePath)) return { ok: false };
    const code = fs.readFileSync(filePath, 'utf8');
    const actualSha256 = computeToolSha256(spec.runtime, code);
    return { ok: actualSha256 === spec.sha256, code, actualSha256 };
  }

  list(mode?: Mode): ForgedToolView[] {
    return this.manifest.tools
      .filter((t) => !mode || isScopeAllowedForMode(t.scope, mode))
      .map((t) => {
        const check = this.verifyIntegrity(t);
        return {
          ...t,
          integrityOk: check.ok,
          codePreview: (check.code ?? '').slice(0, 600),
          code: check.code ?? '',
        };
      });
  }

  get(id: string, mode?: Mode): ForgedToolView | undefined {
    return this.list(mode).find((t) => t.id === id);
  }

  /**
   * Exécute un code JS/Python dans une sandbox jetable (env liste blanche + macOS sandbox-exec
   * avec réseau coupé et lecture state/secrets bloquée).
   */
  async executeCodeInSandbox(options: {
    runtime: ForgedToolRuntime;
    code: string;
    inputJson: string;
    timeoutMs?: number;
    readOnlyInputFile?: string;
  }): Promise<ToolExecutionResult> {
    if (options.runtime !== 'node' && options.runtime !== 'python3') {
      throw new Error(`Runtime non supporté : "${String(options.runtime)}". Utilise "node" ou "python3".`);
    }
    if (!options.code || !options.code.trim()) {
      throw new Error('Le code source du micro-outil est vide.');
    }
    if (Buffer.byteLength(options.code, 'utf8') > MAX_CODE_BYTES) {
      throw new Error(`Code outil trop volumineux (> ${MAX_CODE_BYTES / 1024} Ko max).`);
    }
    const stdinPayload = options.inputJson ?? '{}';
    if (Buffer.byteLength(stdinPayload, 'utf8') > MAX_INPUT_BYTES) {
      throw new Error(`Entrée JSON trop volumineuse (> ${MAX_INPUT_BYTES / 1024} Ko max).`);
    }

    const timeoutMs = Math.max(1000, Math.min(20_000, Math.floor(options.timeoutMs ?? 10_000)));
    const runId = `run_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const runDir = path.join(this.runsRootDir, runId);
    const runHome = path.join(runDir, '.home');
    const runTmp = path.join(runDir, '.tmp');
    fs.mkdirSync(runHome, { recursive: true, mode: 0o700 });
    fs.mkdirSync(runTmp, { recursive: true, mode: 0o700 });

    const ext = options.runtime === 'node' ? '.mjs' : '.py';
    const scriptPath = path.join(runDir, `tool${ext}`);
    fs.writeFileSync(scriptPath, options.code, { encoding: 'utf8', mode: 0o600 });

    const nodeBinDir = path.dirname(process.execPath);
    const basePath = process.env.PATH ?? '/usr/bin:/bin:/usr/local/bin';
    const cleanPath = basePath.split(path.delimiter).includes(nodeBinDir)
      ? basePath
      : `${nodeBinDir}${path.delimiter}${basePath}`;

    // Environnement en LISTE BLANCHE stricte (zéro secret, zéro SSH_AUTH_SOCK, zéro AWS_*, zéro HOME hôte)
    const sandboxEnv: NodeJS.ProcessEnv = {
      PATH: cleanPath,
      LANG: process.env.LANG || 'en_US.UTF-8',
      LC_ALL: process.env.LC_ALL || 'en_US.UTF-8',
      TERM: 'dumb',
      TZ: process.env.TZ || 'UTC',
      HOME: runHome,
      TMPDIR: runTmp,
      XDG_CONFIG_HOME: runHome,
      XDG_CACHE_HOME: runTmp,
      HTTP_PROXY: 'http://127.0.0.1:9',
      HTTPS_PROXY: 'http://127.0.0.1:9',
      ALL_PROXY: 'http://127.0.0.1:9',
      NO_PROXY: '',
      NO_COLOR: '1',
      BRAD_TOOL_SANDBOX: '1',
      ...(options.readOnlyInputFile
        ? { BRAD_INPUT_FILE: resolveRealSafe(options.readOnlyInputFile) }
        : {}),
    };

    const bin = options.runtime === 'node' ? process.execPath : 'python3';
    const args = [scriptPath];
    const useMacSandbox =
      process.platform === 'darwin' && fs.existsSync(SANDBOX_EXEC_BIN);
    const spawnBin = useMacSandbox ? SANDBOX_EXEC_BIN : bin;
    const spawnArgs = useMacSandbox
      ? [
          '-p',
          buildToolSeatbeltProfile(
            runDir,
            this.stateRootDir,
            bin,
            options.readOnlyInputFile,
          ),
          bin,
          ...args,
        ]
      : args;

    const t0 = Date.now();
    try {
      const res = await new Promise<{ exitCode: number; stdout: string; stderr: string }>(
        (resolve) => {
          const child = spawn(spawnBin, spawnArgs, {
            cwd: runDir,
            shell: false,
            detached: true,
            env: sandboxEnv,
            stdio: ['pipe', 'pipe', 'pipe'],
          });
          let stdout = '';
          let stderr = '';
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
          const finish = (exitCode: number) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ exitCode, stdout, stderr });
          };
          const timer = setTimeout(() => {
            killTree('SIGTERM');
            setTimeout(() => killTree('SIGKILL'), 300).unref();
            stderr += '\n[TIMEOUT sandbox Tool-Forge atteint]';
            finish(124);
          }, timeoutMs);

          child.stdin.on('error', () => {
            // Évite tout crash serveur EPIPE si le micro-outil quitte avant lecture stdin
          });
          child.stdout.on('data', (chunk: Buffer) => {
            if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk.toString('utf8');
          });
          child.stderr.on('data', (chunk: Buffer) => {
            if (stderr.length < MAX_OUTPUT_CHARS) stderr += chunk.toString('utf8');
          });
          child.on('error', (err) => {
            stderr += `\n${err.message}`;
            finish(1);
          });
          child.on('close', (code) => finish(code ?? 1));

          try {
            child.stdin.write(stdinPayload);
            child.stdin.end();
          } catch {
            // Ignore EPIPE if process exits early
          }
        },
      );

      const trimmedOut = res.stdout.trim();
      let parsedJson: unknown;
      if (trimmedOut && (trimmedOut.startsWith('{') || trimmedOut.startsWith('['))) {
        try {
          parsedJson = JSON.parse(trimmedOut);
        } catch {
          // Sortie texte brute
        }
      }

      return {
        ok: res.exitCode === 0,
        exitCode: res.exitCode,
        durationMs: Date.now() - t0,
        stdout: trimmedOut.slice(0, MAX_OUTPUT_CHARS),
        stderr: res.stderr.trim().slice(0, 8_000),
        sandboxed: useMacSandbox,
        ...(parsedJson !== undefined ? { parsedJson } : {}),
      };
    } finally {
      try {
        fs.rmSync(runDir, { recursive: true, force: true });
      } catch {
        // Nettoyage best-effort
      }
    }
  }

  /**
   * Teste un micro-outil en sandbox puis, uniquement si le test passe (exit 0),
   * le signe en SHA-256 et l'enregistre de façon atomique (`chmod 0600`).
   */
  async forgeAndSign(input: {
    id?: string;
    name: string;
    description: string;
    runtime: ForgedToolRuntime;
    scope: ConnectorScope;
    callerMode?: Mode;
    code: string;
    testInputJson?: string;
    timeoutMs?: number;
  }): Promise<{ tool: ForgedToolView; testResult: ToolExecutionResult }> {
    const name = (input.name ?? '').trim().slice(0, 80);
    const description = (input.description ?? '').trim().slice(0, 260);
    const code = (input.code ?? '').trim();
    if (!name || !description || !code) {
      throw new Error('Nom, description et code source sont requis pour forger un outil.');
    }
    if (
      (input.callerMode === 'perso' && input.scope === 'pro') ||
      (input.callerMode === 'pro' && input.scope === 'perso')
    ) {
      throw new PolicyError(
        'POLICY_DENIED_SCOPE',
        `Étanchéité PRO/PERSO : impossible de forger un outil "${input.scope.toUpperCase()}" depuis le mode ${input.callerMode.toUpperCase()}.`,
        { scope: input.scope, callerMode: input.callerMode },
      );
    }
    const id = slugifyToolId(input.id || name);
    const existingPre = this.manifest.tools.find((t) => t.id === id);
    if (existingPre && existingPre.scope !== input.scope) {
      throw new PolicyError(
        'POLICY_DENIED_SCOPE',
        `Impossible d’écraser l’outil "${id}" (scope ${existingPre.scope.toUpperCase()}) avec le scope ${input.scope.toUpperCase()}.`,
        { id, existingScope: existingPre.scope, scope: input.scope },
      );
    }
    const testInputJson = (input.testInputJson ?? '{}').trim() || '{}';
    // Valide que testInputJson est bien du JSON
    try {
      JSON.parse(testInputJson);
    } catch {
      throw new Error('Le champ testInputJson doit être un JSON valide.');
    }

    // Étape 1 : test obligatoire dans la sandbox durcie avant toute signature
    const testResult = await this.executeCodeInSandbox({
      runtime: input.runtime,
      code,
      inputJson: testInputJson,
      timeoutMs: input.timeoutMs,
    });
    if (!testResult.ok) {
      throw new Error(
        `Échec du test sandbox avant signature (exit ${testResult.exitCode}) : ${(testResult.stderr || testResult.stdout || 'erreur inconnue').slice(0, 400)}`,
      );
    }

    // Étape 2 : signature SHA-256 + écriture atomique chmod 0600
    const ext = input.runtime === 'node' ? '.mjs' : '.py';
    const fileName = `${id}${ext}`;
    const filePath = path.join(this.toolsDir, fileName);
    atomicWriteFileSync(filePath, code, { fileMode: 0o600 });

    const sha256 = computeToolSha256(input.runtime, code);
    const nowIso = new Date().toISOString();
    const existingIdx = this.manifest.tools.findIndex((t) => t.id === id);

    // Si on remplace un outil qui avait un autre runtime/extension, nettoie l'ancien fichier
    if (existingIdx >= 0 && this.manifest.tools[existingIdx].fileName !== fileName) {
      const oldPath = path.join(this.toolsDir, this.manifest.tools[existingIdx].fileName);
      try {
        if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
      } catch {
        // Ignore
      }
    }

    const spec: ForgedToolSpec = {
      id,
      name,
      description,
      runtime: input.runtime,
      scope: input.scope,
      fileName,
      sha256,
      testInputJson,
      timeoutMs: Math.max(1000, Math.min(20_000, Math.floor(input.timeoutMs ?? 10_000))),
      verifiedAt: nowIso,
      lastTestPreview: (testResult.stdout || '(sortie vide)').slice(0, 300),
      runCount: existingIdx >= 0 ? this.manifest.tools[existingIdx].runCount : 0,
      createdAt: existingIdx >= 0 ? this.manifest.tools[existingIdx].createdAt : nowIso,
      updatedAt: nowIso,
    };

    if (existingIdx >= 0) this.manifest.tools[existingIdx] = spec;
    else this.manifest.tools.push(spec);
    this.persist();

    return {
      tool: { ...spec, integrityOk: true, codePreview: code.slice(0, 600) },
      testResult,
    };
  }

  /**
   * Exécute un outil déjà forgé après contrôle strict :
   * 1) PolicyGate scope PRO/PERSO
   * 2) Vérification cryptographique SHA-256 du fichier sur disque
   * 3) Exécution dans sandbox-exec macOS + env liste blanche
   */
  async runSignedTool(
    id: string,
    mode: Mode,
    inputData: unknown = {},
    options?: {
      inputFile?: string;
      policyGate?: PolicyGate;
      zones?: FilesystemZones;
      baseDir?: string;
    },
  ): Promise<{ tool: ForgedToolSpec; result: ToolExecutionResult }> {
    const spec = this.manifest.tools.find((t) => t.id === id);
    if (!spec) {
      throw new Error(`Outil forgé introuvable : "${id}".`);
    }
    if (!isScopeAllowedForMode(spec.scope, mode)) {
      throw new PolicyError(
        'POLICY_DENIED_SCOPE',
        `Étanchéité PRO/PERSO : outil "${spec.id}" (${spec.scope.toUpperCase()}) interdit en mode ${mode.toUpperCase()}.`,
        { toolId: spec.id, scope: spec.scope, mode },
      );
    }

    const integrity = this.verifyIntegrity(spec);
    if (!integrity.ok || typeof integrity.code !== 'string') {
      throw new PolicyError(
        'POLICY_DENIED_PATH',
        `Intégrité SHA-256 rompue pour l’outil "${spec.id}" : le fichier a été modifié hors Brad. Exécution bloquée par sécurité.`,
        { toolId: spec.id, expectedSha256: spec.sha256, actualSha256: integrity.actualSha256 },
      );
    }

    // Montage lecture seule sécurisé d'un fichier unique (CSV/XLSX/logs) dans la sandbox via BRAD_INPUT_FILE
    let validatedInputFile: string | undefined;
    if (options?.inputFile && options.inputFile.trim()) {
      const rawRef = options.inputFile.trim();
      const expanded = rawRef.startsWith('~/') || rawRef.startsWith('file://')
        ? expandUserPath(rawRef)
        : path.isAbsolute(rawRef)
          ? path.resolve(rawRef)
          : path.resolve(options.baseDir || process.cwd(), rawRef);
      assertPathNotSensitive(expanded);
      if (!fs.existsSync(expanded)) {
        throw new Error(`Fichier d’entrée introuvable : "${rawRef}".`);
      }
      const realFile = fs.realpathSync(expanded);
      assertPathNotSensitive(realFile);
      const st = fs.statSync(realFile);
      if (!st.isFile()) {
        throw new Error(`BRAD_INPUT_FILE doit pointer vers un fichier (pas un dossier) : "${rawRef}".`);
      }
      if (st.size > 50 * 1024 * 1024) {
        throw new Error(`Fichier d’entrée trop volumineux (> 50 Mo max) : "${path.basename(realFile)}".`);
      }
      if (options.policyGate && options.zones) {
        options.policyGate.assertFileAccessAllowed(mode, 'read', realFile, options.zones);
      }
      validatedInputFile = realFile;
    }

    const inputJson =
      typeof inputData === 'string' ? inputData : JSON.stringify(inputData ?? {});
    const result = await this.executeCodeInSandbox({
      runtime: spec.runtime,
      code: integrity.code,
      inputJson,
      timeoutMs: spec.timeoutMs,
      readOnlyInputFile: validatedInputFile,
    });

    spec.runCount += 1;
    spec.updatedAt = new Date().toISOString();
    this.persist();

    return { tool: spec, result };
  }

  delete(id: string, mode: Mode): { deleted: boolean } {
    const idx = this.manifest.tools.findIndex((t) => t.id === id);
    if (idx < 0) return { deleted: false };
    const spec = this.manifest.tools[idx];
    if (!isScopeAllowedForMode(spec.scope, mode)) {
      throw new PolicyError(
        'POLICY_DENIED_SCOPE',
        `Étanchéité PRO/PERSO : suppression refusée pour l’outil ${spec.scope.toUpperCase()} depuis ${mode.toUpperCase()}.`,
        { toolId: id },
      );
    }
    const fp = this.getToolCodePath(spec);
    try {
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    } catch {
      // Ignore
    }
    this.manifest.tools.splice(idx, 1);
    this.persist();
    return { deleted: true };
  }
}
