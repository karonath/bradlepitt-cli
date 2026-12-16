import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CLI_ANSI,
  paint,
  renderBradSectionTitle,
  shouldUseAnsiColor,
} from './cli-avatar.js';

export interface BradUpdateCommitSummary {
  shortHash: string;
  date: string;
  subject: string;
}

export interface BradUpdateResult {
  ok: boolean;
  mode: 'check' | 'apply';
  repoRoot: string;
  branch: string;
  remote: string;
  beforeCommit: string;
  afterCommit: string;
  beforeVersion: string;
  afterVersion: string;
  upToDate: boolean;
  updated: boolean;
  rebuilt: boolean;
  depsReinstalled: boolean;
  wrappersUpdated: string[];
  behindCount: number;
  aheadCount: number;
  dirtyTrackedFiles: string[];
  incomingCommits: BradUpdateCommitSummary[];
  notes: string[];
}

export interface RunBradUpdateOptions {
  repoRoot: string;
  checkOnly?: boolean;
  rebuildIfUpToDate?: boolean;
  skipBuild?: boolean;
  binDir?: string;
  remote?: string;
  nodeBin?: string;
}

function runGit(
  repoRoot: string,
  args: string[],
  timeoutMs = 30_000,
): { ok: boolean; stdout: string; stderr: string; status: number } {
  const proc = spawnSync('git', ['-C', repoRoot, ...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
  });
  return {
    ok: proc.status === 0,
    stdout: (proc.stdout || '').trim(),
    stderr: (proc.stderr || '').trim(),
    status: proc.status ?? 1,
  };
}

function readEngineVersion(repoRoot: string): string {
  try {
    const pkgPath = path.join(repoRoot, 'engine', 'package.json');
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version?: string };
    return typeof parsed.version === 'string' ? parsed.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function readLatestTagOrCommit(repoRoot: string): string {
  const tag = runGit(repoRoot, ['describe', '--tags', '--abbrev=0']);
  if (tag.ok && tag.stdout) return tag.stdout;
  return readEngineVersion(repoRoot);
}

function fileSha256OrNull(filePath: string): string | null {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return null;
  }
}

function detectUpstream(repoRoot: string, preferredRemote?: string): {
  remote: string;
  branch: string;
  upstreamRef: string;
} {
  const branchRes = runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = branchRes.ok && branchRes.stdout && branchRes.stdout !== 'HEAD' ? branchRes.stdout : 'main';

  const upstreamRes = runGit(repoRoot, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  if (!preferredRemote && upstreamRes.ok && upstreamRes.stdout.includes('/')) {
    const slashIdx = upstreamRes.stdout.indexOf('/');
    const remote = upstreamRes.stdout.slice(0, slashIdx);
    const remoteBranch = upstreamRes.stdout.slice(slashIdx + 1);
    return { remote, branch, upstreamRef: `${remote}/${remoteBranch}` };
  }

  const remotesRes = runGit(repoRoot, ['remote']);
  const remotes = remotesRes.ok
    ? remotesRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    : [];
  const remote = preferredRemote || (remotes.includes('origin') ? 'origin' : remotes[0] || '');
  if (!remote) {
    throw new Error(
      `Aucun dépôt distant Git (remote) n'est configuré dans "${repoRoot}".\n` +
        `Ajoute le dépôt officiel puis relance :\n` +
        `  git -C "${repoRoot}" remote add origin https://github.com/karonath/bradlepitt-cli.git`,
    );
  }
  return { remote, branch, upstreamRef: `${remote}/${branch}` };
}

function listDirtyTrackedFiles(repoRoot: string): string[] {
  const res = runGit(repoRoot, ['status', '--porcelain', '--untracked-files=no']);
  if (!res.ok || !res.stdout) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function listIncomingCommits(repoRoot: string, upstreamRef: string): BradUpdateCommitSummary[] {
  const res = runGit(repoRoot, [
    'log',
    `HEAD..${upstreamRef}`,
    '--max-count=15',
    '--pretty=format:%h\t%cs\t%s',
  ]);
  if (!res.ok || !res.stdout) return [];
  return res.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [shortHash = '', date = '', ...rest] = line.split('\t');
      return { shortHash, date, subject: rest.join('\t') };
    });
}

function resolveNpmBinary(nodeBin: string): string {
  const nodeDir = path.dirname(nodeBin);
  const siblingNpm = path.join(nodeDir, process.platform === 'win32' ? 'npm.cmd' : 'npm');
  if (fs.existsSync(siblingNpm)) return siblingNpm;
  return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

function syncWrappersIfApplicable(repoRoot: string, nodeBin: string, binDirOverride?: string): string[] {
  const binDir = binDirOverride || process.env.BRAD_BIN_DIR || path.join(os.homedir(), '.local', 'bin');
  const bradWrapper = path.join(binDir, 'brad');
  const kbWrapper = path.join(binDir, 'brad-kb-hub');

  // Ne crée/met à jour les wrappers que si binDirOverride est explicitement fourni
  // OU si le wrapper `brad` existe déjà et pointe vers ce repoRoot.
  let shouldUpdate = Boolean(binDirOverride);
  if (!shouldUpdate && fs.existsSync(bradWrapper)) {
    try {
      const existing = fs.readFileSync(bradWrapper, 'utf8');
      if (existing.includes(repoRoot)) {
        shouldUpdate = true;
      }
    } catch {
      // Ignore
    }
  }
  if (!shouldUpdate) return [];

  fs.mkdirSync(binDir, { recursive: true });
  const cliJs = path.join(repoRoot, 'engine', 'dist', 'src', 'cli.js');
  const kbJs = path.join(repoRoot, 'engine', 'dist', 'src', 'kb-hub', 'standalone.js');

  const updated: string[] = [];
  if (fs.existsSync(cliJs)) {
    fs.writeFileSync(
      bradWrapper,
      `#!/usr/bin/env bash\nexec "${nodeBin}" "${cliJs}" "$@"\n`,
      { mode: 0o755 },
    );
    fs.chmodSync(bradWrapper, 0o755);
    updated.push(bradWrapper);
  }
  if (fs.existsSync(kbJs)) {
    fs.writeFileSync(
      kbWrapper,
      `#!/usr/bin/env bash\nexec "${nodeBin}" "${kbJs}" "$@"\n`,
      { mode: 0o755 },
    );
    fs.chmodSync(kbWrapper, 0o755);
    updated.push(kbWrapper);
  }
  return updated;
}

export function runBradUpdate(options: RunBradUpdateOptions): BradUpdateResult {
  const repoRoot = path.resolve(options.repoRoot);
  const checkOnly = Boolean(options.checkOnly);
  const rebuildIfUpToDate = Boolean(options.rebuildIfUpToDate);
  const nodeBin = options.nodeBin || process.execPath;
  const notes: string[] = [];

  if (!fs.existsSync(path.join(repoRoot, '.git'))) {
    throw new Error(
      `Installation sans dépôt Git détectée dans "${repoRoot}".\n` +
        `Pour passer sur une installation auto-mettable à jour :\n` +
        `  git clone https://github.com/karonath/bradlepitt-cli.git && cd bradlepitt-cli && ./install.sh --no-init`,
    );
  }

  const { remote, branch, upstreamRef } = detectUpstream(repoRoot, options.remote);
  const beforeCommitRes = runGit(repoRoot, ['rev-parse', '--short', 'HEAD']);
  const beforeCommit = beforeCommitRes.ok ? beforeCommitRes.stdout : 'unknown';
  const beforeVersion = readLatestTagOrCommit(repoRoot);
  const dirtyTrackedFiles = listDirtyTrackedFiles(repoRoot);

  // 1. Fetch distant (lecture seule, aucune modif du working tree)
  const fetchRes = runGit(repoRoot, ['fetch', '--tags', '--prune', remote], 45_000);
  if (!fetchRes.ok) {
    throw new Error(
      `Impossible de contacter le dépôt distant "${remote}" (${fetchRes.stderr || 'erreur réseau/auth Git'}).\n` +
        `Vérifie ta connexion réseau ou tes droits Git, puis relance \`brad update\`.`,
    );
  }

  // Compter l'écart HEAD vs upstream
  let behindCount = 0;
  let aheadCount = 0;
  const revList = runGit(repoRoot, ['rev-list', '--left-right', '--count', `HEAD...${upstreamRef}`]);
  if (revList.ok && revList.stdout) {
    const [aheadStr = '0', behindStr = '0'] = revList.stdout.split(/\s+/);
    aheadCount = Number(aheadStr) || 0;
    behindCount = Number(behindStr) || 0;
  }

  const incomingCommits = behindCount > 0 ? listIncomingCommits(repoRoot, upstreamRef) : [];
  const upToDate = behindCount === 0;

  if (checkOnly) {
    if (dirtyTrackedFiles.length > 0) {
      notes.push(
        `${dirtyTrackedFiles.length} fichier(s) modifié(s) localement dans ${repoRoot} (à committer ou stasher avant \`brad update\`).`,
      );
    }
    if (aheadCount > 0) {
      notes.push(`Ta branche locale "${branch}" a ${aheadCount} commit(s) en avance sur ${upstreamRef}.`);
    }
    return {
      ok: true,
      mode: 'check',
      repoRoot,
      branch,
      remote,
      beforeCommit,
      afterCommit: beforeCommit,
      beforeVersion,
      afterVersion: beforeVersion,
      upToDate,
      updated: false,
      rebuilt: false,
      depsReinstalled: false,
      wrappersUpdated: [],
      behindCount,
      aheadCount,
      dirtyTrackedFiles,
      incomingCommits,
      notes,
    };
  }

  // 2. En mode apply : refuser proprement si fichiers trackés modifiés localement
  if (!upToDate && dirtyTrackedFiles.length > 0) {
    const preview = dirtyTrackedFiles.slice(0, 6).join('\n    ');
    throw new Error(
      `Mise à jour interrompue : ${dirtyTrackedFiles.length} fichier(s) modifié(s) localement dans "${repoRoot}" :\n` +
        `    ${preview}\n\n` +
        `  Solutions proposées par Brad :\n` +
        `    1. Mettre de côté tes modifs puis relancer :\n` +
        `       git -C "${repoRoot}" stash push -m "pre-brad-update" && brad update\n` +
        `    2. Ou committer tes modifications locales puis relancer \`brad update\`.`,
    );
  }

  const engineDir = path.join(repoRoot, 'engine');
  const lockPath = path.join(engineDir, 'package-lock.json');
  const pkgPath = path.join(engineDir, 'package.json');
  const lockHashBefore = fileSha256OrNull(lockPath);
  const pkgHashBefore = fileSha256OrNull(pkgPath);

  let updated = false;
  if (!upToDate) {
    const pullRes = runGit(repoRoot, ['pull', '--ff-only', remote, branch], 45_000);
    if (!pullRes.ok) {
      throw new Error(
        `Impossible de faire un fast-forward depuis ${upstreamRef} (${pullRes.stderr || 'branches divergentes'}).\n` +
          `  Solution : inspecte l'état avec \`git -C "${repoRoot}" status\` puis fusionne/rebase manuellement.`,
      );
    }
    updated = true;
  }

  const afterCommitRes = runGit(repoRoot, ['rev-parse', '--short', 'HEAD']);
  const afterCommit = afterCommitRes.ok ? afterCommitRes.stdout : beforeCommit;
  const afterVersion = readLatestTagOrCommit(repoRoot);

  // 3. Dépendances + build TypeScript si mis à jour, dist manquant, ou --rebuild demandé
  const lockHashAfter = fileSha256OrNull(lockPath);
  const pkgHashAfter = fileSha256OrNull(pkgPath);
  const nodeModulesDir = path.join(engineDir, 'node_modules');
  const distCliPath = path.join(engineDir, 'dist', 'src', 'cli.js');
  const needsDeps =
    !fs.existsSync(nodeModulesDir) ||
    lockHashBefore !== lockHashAfter ||
    pkgHashBefore !== pkgHashAfter;
  const needsBuild = updated || rebuildIfUpToDate || needsDeps || !fs.existsSync(distCliPath);

  let depsReinstalled = false;
  let rebuilt = false;
  const childEnv = {
    ...process.env,
    PATH: `${path.dirname(nodeBin)}${path.delimiter}${process.env.PATH || ''}`,
  };

  if (!options.skipBuild && fs.existsSync(pkgPath)) {
    if (needsDeps) {
      const npmBin = resolveNpmBinary(nodeBin);
      const npmArgs = fs.existsSync(lockPath)
        ? ['ci', '--no-audit', '--no-fund']
        : ['install', '--no-audit', '--no-fund'];
      const depProc = spawnSync(npmBin, npmArgs, {
        cwd: engineDir,
        env: childEnv,
        encoding: 'utf8',
        timeout: 180_000,
      });
      if (depProc.status !== 0) {
        throw new Error(
          `Échec de l'installation des dépendances npm (${npmArgs[0]}) :\n${depProc.stderr || depProc.stdout}`,
        );
      }
      depsReinstalled = true;
    }

    if (needsBuild) {
      const localTsc = path.join(engineDir, 'node_modules', 'typescript', 'bin', 'tsc');
      const buildProc = fs.existsSync(localTsc)
        ? spawnSync(nodeBin, [localTsc, '-p', 'tsconfig.json'], {
            cwd: engineDir,
            env: childEnv,
            encoding: 'utf8',
            timeout: 120_000,
          })
        : spawnSync(resolveNpmBinary(nodeBin), ['run', 'build'], {
            cwd: engineDir,
            env: childEnv,
            encoding: 'utf8',
            timeout: 120_000,
          });
      if (buildProc.status !== 0) {
        throw new Error(
          `Échec de la compilation TypeScript dans "${engineDir}" :\n${buildProc.stderr || buildProc.stdout}`,
        );
      }
      rebuilt = true;
    }
  }

  // 4. Mettre à jour les wrappers `brad` et `brad-kb-hub` s'ils pointent vers ce repo
  const wrappersUpdated = options.skipBuild
    ? []
    : syncWrappersIfApplicable(repoRoot, nodeBin, options.binDir);

  if (updated) {
    notes.push('Tes données privées (~/.bradlepitt, coffre, mémoire, hubs KB) sont restées intactes.');
    notes.push('Si le moteur tourne déjà en arrière-plan, il se rechargera automatiquement au prochain `brad chat`.');
  }

  return {
    ok: true,
    mode: 'apply',
    repoRoot,
    branch,
    remote,
    beforeCommit,
    afterCommit,
    beforeVersion,
    afterVersion,
    upToDate,
    updated,
    rebuilt,
    depsReinstalled,
    wrappersUpdated,
    behindCount,
    aheadCount,
    dirtyTrackedFiles,
    incomingCommits,
    notes,
  };
}

export function handleBradUpdateCommand(
  args: string[],
  options: { repoRoot: string },
): BradUpdateResult {
  const checkOnly = args.includes('--check') || args.includes('-c');
  const rebuildIfUpToDate = args.includes('--rebuild') || args.includes('--force');
  const asJson = args.includes('--json');
  const useColor = shouldUseAnsiColor();

  const res = runBradUpdate({
    repoRoot: options.repoRoot,
    checkOnly,
    rebuildIfUpToDate,
  });

  if (asJson) {
    console.log(JSON.stringify(res, null, 2));
    return res;
  }

  if (res.mode === 'check') {
    const statusLabel = res.upToDate
      ? `À jour (${res.beforeVersion} · ${res.beforeCommit})`
      : `${res.behindCount} mise(s) à jour disponible(s) sur ${res.remote}/${res.branch}`;
    console.log(renderBradSectionTitle('UPDATE', statusLabel, useColor));
    console.log(paint(`  · Dépôt : ${res.repoRoot}`, CLI_ANSI.gray, useColor));
    if (res.upToDate) {
      console.log(
        `  ${paint('✓', CLI_ANSI.emerald, useColor)} BradLePiTt est déjà sur la dernière version.`,
      );
    } else {
      console.log(paint('  Nouveautés disponibles :', CLI_ANSI.cyan, useColor));
      for (const c of res.incomingCommits) {
        console.log(
          `    • ${paint(c.shortHash, CLI_ANSI.amber, useColor)} ${paint(c.date, CLI_ANSI.gray, useColor)} — ${c.subject}`,
        );
      }
      console.log('');
      console.log(`  Lance ${paint('brad update', CLI_ANSI.emerald, useColor)} pour installer et recompiler.`);
    }
    for (const note of res.notes) {
      console.log(paint(`  ⚠ ${note}`, CLI_ANSI.amber, useColor));
    }
    return res;
  }

  if (!res.updated && !res.rebuilt) {
    console.log(
      renderBradSectionTitle('UPDATE', `Déjà à jour (${res.afterVersion} · ${res.afterCommit})`, useColor),
    );
    console.log(
      `  ${paint('✓', CLI_ANSI.emerald, useColor)} Aucune nouvelle version sur ${res.remote}/${res.branch}.`,
    );
    console.log(
      paint('  · Astuce : utilise `brad update --rebuild` pour forcer une recompilation locale.', CLI_ANSI.gray, useColor),
    );
    return res;
  }

  const headline = res.updated
    ? `Mis à jour : ${res.beforeCommit} → ${res.afterCommit} (${res.afterVersion})`
    : `Recompilé (${res.afterVersion} · ${res.afterCommit})`;
  console.log(renderBradSectionTitle('UPDATE', headline, useColor));
  if (res.incomingCommits.length > 0) {
    for (const c of res.incomingCommits) {
      console.log(
        `  • ${paint(c.shortHash, CLI_ANSI.amber, useColor)} ${paint(c.date, CLI_ANSI.gray, useColor)} — ${c.subject}`,
      );
    }
  }
  if (res.depsReinstalled) {
    console.log(`  ${paint('✓', CLI_ANSI.emerald, useColor)} Dépendances npm mises à jour`);
  }
  if (res.rebuilt) {
    console.log(`  ${paint('✓', CLI_ANSI.emerald, useColor)} Moteur TypeScript recompilé`);
  }
  if (res.wrappersUpdated.length > 0) {
    console.log(
      `  ${paint('✓', CLI_ANSI.emerald, useColor)} Binaires synchronisés : ${res.wrappersUpdated.join(', ')}`,
    );
  }
  for (const note of res.notes) {
    console.log(paint(`  · ${note}`, CLI_ANSI.gray, useColor));
  }
  return res;
}
