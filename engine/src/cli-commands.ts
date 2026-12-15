import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { resolveSafeFilePath } from './brad-actions.js';
import {
  CLI_ANSI,
  createBradSpinner,
  paint,
  renderBradBanner,
  renderBradQuip,
  renderBradSectionTitle,
  shouldUseAnsiColor,
} from './cli-avatar.js';
import {
  buildFolderFullPath,
  CliApiClient,
  ensureFolderPathViaApi,
  findFolderByPathOrId,
  formatMarkdownForTerminal,
  streamChatTurnOverSse,
} from './cli-chat.js';
import { TurnDlpPseudonymizer } from './dlp-reverser.js';
import { DlpShield } from './dlp-shield.js';
import { PolicyGate } from './policy-gate.js';
import { FolderRecord, Mode } from './types.js';
import { buildEnterprisePolicyConfig } from './user-config.js';

export interface CommandContext {
  client: CliApiClient;
  useColor?: boolean;
  cwd?: string;
}

/**
 * Extrait le diff Git courant (staged + unstaged, ou uniquement staged) pour `brad review`.
 */
export function collectGitDiff(options: { cwd?: string; stagedOnly?: boolean } = {}): {
  inGitRepo: boolean;
  branch: string;
  stat: string;
  diff: string;
} {
  const cwd = options.cwd ?? process.cwd();
  const check = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
    cwd,
    encoding: 'utf8',
  });
  if (check.status !== 0) {
    return { inGitRepo: false, branch: '', stat: '', diff: '' };
  }
  const branch = (check.stdout || '').trim();
  const stagedDiff = spawnSync('git', ['diff', '--cached'], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  }).stdout;
  const unstagedDiff = options.stagedOnly
    ? ''
    : spawnSync('git', ['diff'], {
        cwd,
        encoding: 'utf8',
        maxBuffer: 10 * 1024 * 1024,
      }).stdout;

  const stat = spawnSync(
    'git',
    options.stagedOnly ? ['diff', '--cached', '--stat'] : ['diff', 'HEAD', '--stat'],
    { cwd, encoding: 'utf8' },
  ).stdout?.trim() || '';

  const parts: string[] = [];
  if (stagedDiff?.trim()) parts.push(`### Staged changes\n${stagedDiff.trim()}`);
  if (unstagedDiff?.trim()) parts.push(`### Working tree changes\n${unstagedDiff.trim()}`);
  return {
    inGitRepo: true,
    branch,
    stat,
    diff: parts.join('\n\n'),
  };
}

/**
 * `brad review [-p] [-F dossier] [--staged] [consigne]`
 */
export async function handleBradReviewCommand(
  ctx: CommandContext,
  args: string[],
): Promise<void> {
  const useColor = ctx.useColor ?? shouldUseAnsiColor();
  let mode: Mode = 'perso';
  let folderQuery: string | undefined;
  let stagedOnly = false;
  const extraParts: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if ((a === '-m' || a === '--mode') && args[i + 1]) {
      mode = args[++i].toLowerCase() === 'pro' ? 'pro' : 'perso';
    } else if (a === '-p' || a === '--pro') {
      mode = 'pro';
    } else if ((a === '-F' || a === '--folder') && args[i + 1]) {
      folderQuery = args[++i];
    } else if (a === '--staged' || a === '--cached') {
      stagedOnly = true;
    } else {
      extraParts.push(a);
    }
  }

  const git = collectGitDiff({ cwd: ctx.cwd, stagedOnly });
  if (!git.inGitRepo) {
    throw new Error('Ce répertoire n’est pas un dépôt Git. Place-toi dans un repo pour lancer `brad review`.');
  }
  if (!git.diff.trim()) {
    console.log(
      renderBradQuip(
        `Rien à reviewer sur la branche "${git.branch}" (aucun diff ${stagedOnly ? 'stagé' : 'en cours'}). Modifie un fichier avant de me déranger.`,
        { tone: mode, useColor },
      ),
    );
    return;
  }

  let folderId: string | undefined;
  if (folderQuery) {
    const ensured = await ensureFolderPathViaApi(ctx.client, mode, folderQuery);
    folderId = ensured.folder.id;
  }

  const sess = await ctx.client.requestJson<{ id: string }>('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({ mode, ...(folderId ? { folderId } : {}) }),
  });

  const focus = extraParts.join(' ').trim();
  const prompt = [
    `Fais une revue de code senior sans complaisance sur ce diff Git (branche: ${git.branch}).`,
    focus ? `Focus demandé : ${focus}` : 'Traque bugs, failles sécurité, dette, sur-ingénierie et tests manquants.',
    git.stat ? `\nRésumé git stat :\n\`\`\`\n${git.stat}\n\`\`\`` : '',
    `\nDiff :\n\`\`\`diff\n${git.diff.slice(0, 28_000)}\n\`\`\``,
  ]
    .filter(Boolean)
    .join('\n');

  console.log('');
  console.log(
    paint(
      `  🔍 Brad Review · [${mode.toUpperCase()}] branche ${git.branch}${stagedOnly ? ' (staged)' : ''}${folderQuery ? ` · dossier ${folderQuery}` : ''}`,
      `${CLI_ANSI.bold}${CLI_ANSI.cyan}`,
      useColor,
    ),
  );
  if (git.stat) {
    const statLines = git.stat.split('\n').slice(-4);
    for (const sl of statLines) {
      console.log(paint(`     ${sl}`, CLI_ANSI.gray, useColor));
    }
  }

  const spinner = createBradSpinner(`analyse ton git diff (${git.branch})…`, {
    tone: mode,
    useColor,
  });
  let streamed = false;
  const shownActivityIds = new Set<string>();
  try {
    const res = await streamChatTurnOverSse(
      ctx.client,
      sess.id,
      { message: prompt, depth: 'balanced' },
      {
        onStatus: (lbl) => {
          if (!streamed && lbl) spinner.update(lbl);
        },
        onActivity: (act) => {
          if (!act?.label) return;
          if (act.status === 'running') {
            if (!streamed) spinner.update(act.label);
            return;
          }
          const key = `${act.id ?? act.label}:${act.status}`;
          if (shownActivityIds.has(key)) return;
          shownActivityIds.add(key);
          const mark = act.status === 'error' ? paint('✗', CLI_ANSI.red, useColor) : paint('✓', CLI_ANSI.emerald, useColor);
          if (!streamed) spinner.logAbove(`  ${mark} ${paint(act.label, CLI_ANSI.dim, useColor)}`);
        },
        onDelta: (delta) => {
          if (!streamed) {
            spinner.stop();
            process.stdout.write('\n');
            streamed = true;
          }
          process.stdout.write(delta);
        },
      },
    );
    spinner.stop();
    if (!streamed && res.reply) {
      console.log(`\n${formatMarkdownForTerminal(res.reply, useColor)}`);
    } else {
      process.stdout.write('\n');
    }
    if (res.provider && res.model) {
      console.log(
        paint(
          `\n  ─ ${res.provider}/${res.model} · continuer cette review : brad resume`,
          CLI_ANSI.gray,
          useColor,
        ),
      );
    }
    if (res.dlpReport && (res.dlpReport.findingsCount ?? 0) > 0) {
      console.log(
        paint(
          `  🛡 DLP actif · ${res.dlpReport.findingsCount} élément(s) sensible(s) masqué(s) avant l’envoi cloud`,
          CLI_ANSI.emerald,
          useColor,
        ),
      );
    }
  } catch (err) {
    spinner.stop();
    throw err;
  }
}

/**
 * `brad team "<mission>" [-p] [-F dossier] [--agents scout,architect,red-team]`
 */
export async function handleBradTeamCommand(
  ctx: CommandContext,
  args: string[],
): Promise<void> {
  const useColor = ctx.useColor ?? shouldUseAnsiColor();
  let mode: Mode = 'perso';
  let folderQuery: string | undefined;
  let archetypeIds: string[] = [];
  const missionParts: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if ((a === '-m' || a === '--mode') && args[i + 1]) {
      mode = args[++i].toLowerCase() === 'pro' ? 'pro' : 'perso';
    } else if (a === '-p' || a === '--pro') {
      mode = 'pro';
    } else if ((a === '-F' || a === '--folder') && args[i + 1]) {
      folderQuery = args[++i];
    } else if ((a === '--agents' || a === '-a') && args[i + 1]) {
      archetypeIds = args[++i]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else {
      missionParts.push(a);
    }
  }

  const task = missionParts.join(' ').trim();
  if (!task) {
    throw new Error('Usage : brad team "<mission>" [-p] [-F Client/Projet] [--agents scout,architect,red-team]');
  }

  let folderId: string | undefined;
  if (folderQuery) {
    const ensured = await ensureFolderPathViaApi(ctx.client, mode, folderQuery);
    folderId = ensured.folder.id;
  }

  const sess = await ctx.client.requestJson<{ id: string }>('/api/sessions', {
    method: 'POST',
    body: JSON.stringify({ mode, ...(folderId ? { folderId } : {}) }),
  });

  console.log('');
  console.log(
    paint(
      `  🤖 Équipe Multi-Agents v2 · [${mode.toUpperCase()}] Débat Round 2 actif${folderQuery ? ` · ${folderQuery}` : ''}`,
      `${CLI_ANSI.bold}${CLI_ANSI.cyan}`,
      useColor,
    ),
  );
  console.log(paint(`     Mission : ${task.slice(0, 90)}${task.length > 90 ? '…' : ''}`, CLI_ANSI.gray, useColor));
  if (archetypeIds.length > 0) {
    console.log(paint(`     Agents  : ${archetypeIds.join(' · ')}`, CLI_ANSI.gray, useColor));
  }

  const spinner = createBradSpinner('orchestre l’équipe en parallèle & débat Round 2…', {
    tone: mode,
    useColor,
  });
  let run;
  try {
    run = await ctx.client.requestJson<{
      runId: string;
      status: string;
      agents?: Array<{
        displayName: string;
        role?: string;
        status: string;
        provider?: string;
        model?: string;
        inputTokens?: number;
        outputTokens?: number;
        durationMs?: number;
      }>;
      consolidatedReply?: string;
      shadowResult?: { changedFiles?: Array<{ relPath: string }>; verifyOk?: boolean };
    }>(`/api/sessions/${encodeURIComponent(sess.id)}/team`, {
      method: 'POST',
      body: JSON.stringify({
        task,
        ...(archetypeIds.length > 0 ? { archetypeIds } : {}),
      }),
    });
  } finally {
    spinner.stop();
  }

  console.log('');
  console.log(paint('  ┌─ Rapport des agents spécialisés', CLI_ANSI.gray, useColor));
  for (const ag of run.agents ?? []) {
    const ok = ag.status === 'completed';
    const icon = ok ? '✓' : '✗';
    const tok = (ag.inputTokens ?? 0) + (ag.outputTokens ?? 0);
    const dur = typeof ag.durationMs === 'number' && ag.durationMs > 0 ? ` · ${(ag.durationMs / 1000).toFixed(1)}s` : '';
    const roleTag = ag.role && ag.role !== ag.displayName ? paint(` (${ag.role})`, CLI_ANSI.gray, useColor) : '';
    console.log(
      `  │ ${paint(icon, ok ? CLI_ANSI.emerald : CLI_ANSI.red, useColor)} ${paint(ag.displayName, CLI_ANSI.bold, useColor)}${roleTag}  ${paint(`${ag.provider ?? '?'}/${ag.model ?? '?'} · ${tok} tok${dur}`, CLI_ANSI.dim, useColor)}`,
    );
  }
  console.log(paint('  └─ Synthèse arbitrée par Brad :', CLI_ANSI.gray, useColor));
  console.log('');
  if (run.consolidatedReply) {
    console.log(formatMarkdownForTerminal(run.consolidatedReply, useColor));
  }
  if (run.shadowResult?.changedFiles && run.shadowResult.changedFiles.length > 0) {
    console.log(
      paint(
        `\n  🧪 Shadow Workspace prêt (${run.shadowResult.changedFiles.length} fichier(s), verify=${run.shadowResult.verifyOk ? 'OK' : 'WARN'}) — inspecte avec \`brad shadow diff ${run.runId}\` ou applique avec \`brad shadow apply ${run.runId}\``,
        CLI_ANSI.amber,
        useColor,
      ),
    );
  }
}

/**
 * `brad shadow [list|diff|apply|discard] [runId]`
 */
export async function handleBradShadowCommand(
  ctx: CommandContext,
  args: string[],
): Promise<void> {
  const useColor = ctx.useColor ?? shouldUseAnsiColor();
  const sub = (args[0] ?? 'list').toLowerCase();
  const runIdArg = args[1];

  const runsData = await ctx.client.requestJson<{
    runs?: Array<{
      runId: string;
      mode: Mode;
      task: string;
      shadowResult?: {
        status?: string;
        verifyOk?: boolean;
        changedFiles?: Array<{ relPath: string; status: string }>;
      };
    }>;
  }>('/api/team/runs');

  const shadowRuns = (runsData.runs ?? []).filter(
    (r) => r.shadowResult && (r.shadowResult.changedFiles?.length ?? 0) > 0,
  );

  if (sub === 'list' || sub === 'ls') {
    if (shadowRuns.length === 0) {
      console.log(paint('  Aucun Shadow Workspace en attente.', CLI_ANSI.gray, useColor));
      return;
    }
    for (const r of shadowRuns) {
      const files = r.shadowResult?.changedFiles ?? [];
      console.log(
        `  ${r.runId}  [${r.mode.toUpperCase()}]  verify=${r.shadowResult?.verifyOk ? 'OK' : 'WARN'}  (${files.length} fich.)  ${r.task.slice(0, 56)}`,
      );
    }
    return;
  }

  const target = runIdArg
    ? shadowRuns.find((r) => r.runId === runIdArg)
    : shadowRuns[0];
  if (!target) {
    throw new Error(
      runIdArg
        ? `Shadow run introuvable : "${runIdArg}".`
        : 'Aucun Shadow Workspace actif à inspecter.',
    );
  }

  if (sub === 'diff') {
    const files = target.shadowResult?.changedFiles ?? [];
    console.log(paint(`Shadow Workspace ${target.runId} (${files.length} fichier(s)) :`, CLI_ANSI.bold, useColor));
    for (const f of files) {
      const cmp = await ctx.client.requestJson<{
        relPath: string;
        originalContent?: string;
        proposedContent?: string;
      }>(`/api/team/runs/${encodeURIComponent(target.runId)}/shadow/file?relPath=${encodeURIComponent(f.relPath)}`);
      console.log(paint(`\n── ${cmp.relPath} (${f.status}) ──`, CLI_ANSI.cyan, useColor));
      console.log((cmp.proposedContent ?? '').slice(0, 1600));
    }
    return;
  }

  if (sub === 'apply') {
    const res = await ctx.client.requestJson<{ appliedFiles?: string[] }>(
      `/api/team/runs/${encodeURIComponent(target.runId)}/shadow/apply`,
      { method: 'POST', body: JSON.stringify({ approved: true }) },
    );
    console.log(
      paint(
        `✓ Shadow diff appliqué atomiquement (${res.appliedFiles?.length ?? 0} fichier(s)).`,
        CLI_ANSI.emerald,
        useColor,
      ),
    );
    return;
  }

  if (sub === 'discard') {
    await ctx.client.requestJson(
      `/api/team/runs/${encodeURIComponent(target.runId)}/shadow/discard`,
      { method: 'POST', body: '{}' },
    );
    console.log(paint(`✓ Shadow Workspace ${target.runId} annulé et nettoyé.`, CLI_ANSI.amber, useColor));
    return;
  }

  throw new Error('Usage : brad shadow [list|diff|apply|discard] [runId]');
}

/**
 * `brad agents [list|optimize <id> [--goal "..."] [--with-skills] [--release]|rollback <id> [v]|reset <id>] [-p]`
 */
export async function handleBradAgentsCommand(
  ctx: CommandContext,
  args: string[],
): Promise<void> {
  const useColor = ctx.useColor ?? shouldUseAnsiColor();
  let mode: Mode | null = null;
  let goal: string | undefined;
  let allowSkillForge = false;
  let autoRelease = false;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if ((a === '-m' || a === '--mode') && args[i + 1]) {
      mode = args[++i].toLowerCase() === 'pro' ? 'pro' : 'perso';
    } else if (a === '-p' || a === '--pro') {
      mode = 'pro';
    } else if (a === '--perso') {
      mode = 'perso';
    } else if ((a === '-g' || a === '--goal') && args[i + 1]) {
      goal = args[++i];
    } else if (a === '--with-skills' || a === '--skills') {
      allowSkillForge = true;
    } else if (a === '--release' || a === '--auto-release') {
      autoRelease = true;
    } else {
      positional.push(a);
    }
  }

  const sub = (positional[0] ?? 'list').toLowerCase();

  if (sub === 'list' || sub === 'ls') {
    const roster = await ctx.client.requestJson<{
      archetypes?: Array<{ id: string; displayName: string; role: string }>;
    }>('/api/team/roster');
    const custom = await ctx.client.requestJson<{
      agents?: Array<{ id: string; displayName: string; scope: string; version?: number; role: string }>;
    }>(`/api/agents${mode ? `?mode=${mode}` : ''}`);

    console.log(paint('Archétypes noyau :', CLI_ANSI.bold, useColor));
    for (const a of roster.archetypes ?? []) {
      console.log(`  • ${a.id.padEnd(14)} ${a.displayName} — ${a.role.slice(0, 72)}`);
    }
    const list = custom.agents ?? [];
    console.log(paint(`\nAgents personnalisés (${list.length}) :`, CLI_ANSI.bold, useColor));
    if (list.length === 0) {
      console.log(paint('  (aucun agent custom enregistré)', CLI_ANSI.gray, useColor));
    } else {
      for (const a of list) {
        console.log(`  • ${a.id.padEnd(18)} [${a.scope.toUpperCase()} v${a.version ?? 1}] ${a.displayName} — ${a.role.slice(0, 56)}`);
      }
    }
    return;
  }

  if (sub === 'optimize' || sub === 'train') {
    const agentId = positional[1];
    if (!agentId) {
      throw new Error('Usage : brad agents optimize <agentId> [--goal "..."] [--with-skills] [--release] [-p]');
    }
    const effectiveMode: Mode = mode ?? 'perso';
    const spinner = createBradSpinner(
      `duel A/B réel${allowSkillForge ? ' (+ forge/mutation skills)' : ''} sur "${agentId}"…`,
      { tone: effectiveMode, useColor },
    );
    let res;
    try {
      res = await ctx.client.requestJson<{
        scoreBefore?: number;
        scoreAfter?: number;
        regressionBlocked?: boolean;
        releasedVersion?: number;
        changelog?: string;
        skillMutations?: Array<{ op?: string; name?: string }>;
      }>(`/api/agents/${encodeURIComponent(agentId)}/optimize`, {
        method: 'POST',
        body: JSON.stringify({
          mode: effectiveMode,
          ...(goal ? { goal } : {}),
          benchmarkMode: 'ab_real',
          allowSkillForge,
          autoRelease,
        }),
      });
    } finally {
      spinner.stop();
    }
    console.log(
      `  Score A/B : ${res.scoreBefore ?? '?'} → ${res.scoreAfter ?? '?'}${res.regressionBlocked ? paint(' (régression bloquée)', CLI_ANSI.amber, useColor) : ''}${res.releasedVersion ? paint(` · publié v${res.releasedVersion}`, CLI_ANSI.emerald, useColor) : ''}`,
    );
    if (Array.isArray(res.skillMutations) && res.skillMutations.length > 0) {
      console.log(
        `  Skills    : ${res.skillMutations.map((m) => `${m.op ?? 'update'}:${m.name ?? '?'}`).join(', ')}`,
      );
    }
    if (res.changelog) console.log(`  Changelog : ${res.changelog}`);
    return;
  }

  if (sub === 'rollback') {
    const agentId = positional[1];
    if (!agentId) throw new Error('Usage : brad agents rollback <agentId> [version] [-p]');
    const effectiveMode: Mode = mode ?? 'perso';
    let targetVersion = positional[2] ? Number(positional[2]) : NaN;
    if (!Number.isFinite(targetVersion) || targetVersion < 1) {
      const list = await ctx.client.requestJson<{
        agents?: Array<{ id: string; version?: number }>;
      }>(`/api/agents?mode=${effectiveMode}`);
      const cur = (list.agents ?? []).find((a) => a.id === agentId);
      targetVersion = Math.max(1, (cur?.version ?? 2) - 1);
    }
    await ctx.client.requestJson(`/api/agents/${encodeURIComponent(agentId)}/rollback`, {
      method: 'POST',
      body: JSON.stringify({ mode: effectiveMode, version: Math.floor(targetVersion) }),
    });
    console.log(
      paint(`✓ Rollback effectué pour l’agent "${agentId}" → v${Math.floor(targetVersion)}.`, CLI_ANSI.emerald, useColor),
    );
    return;
  }

  if (sub === 'reset') {
    const agentId = positional[1];
    if (!agentId) throw new Error('Usage : brad agents reset <agentId> [-p]');
    const effectiveMode: Mode = mode ?? 'perso';
    await ctx.client.requestJson(`/api/agents/${encodeURIComponent(agentId)}/reset`, {
      method: 'POST',
      body: JSON.stringify({ mode: effectiveMode }),
    });
    console.log(
      paint(`✓ Reset v1 atomique effectué pour l’agent "${agentId}" (et ses skills mutés).`, CLI_ANSI.emerald, useColor),
    );
    return;
  }

  throw new Error('Usage : brad agents [list|optimize <id> [--with-skills] [--release]|rollback <id> [v]|reset <id>] [-p]');
}

/**
 * `brad search "<requête>" [-p] [-F dossier]` — Recherche unifiée Mémoire Hybride + SQLite FTS5
 */
export async function handleBradSearchCommand(
  ctx: CommandContext,
  args: string[],
): Promise<void> {
  const useColor = ctx.useColor ?? shouldUseAnsiColor();
  let mode: Mode = 'perso';
  let folderQuery: string | undefined;
  const qParts: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if ((a === '-m' || a === '--mode') && args[i + 1]) {
      mode = args[++i].toLowerCase() === 'pro' ? 'pro' : 'perso';
    } else if (a === '-p' || a === '--pro') {
      mode = 'pro';
    } else if ((a === '-F' || a === '--folder') && args[i + 1]) {
      folderQuery = args[++i];
    } else {
      qParts.push(a);
    }
  }

  const query = qParts.join(' ').trim();
  if (!query) throw new Error('Usage : brad search "<requête>" [-p] [-F dossier]');

  const mem = await ctx.client.requestJson<{
    notes?: Array<{ id: string; category: string; title: string; content?: string }>;
  }>(`/api/memory?mode=${encodeURIComponent(mode)}&q=${encodeURIComponent(query)}`);

  console.log(paint(`🧠 Mémoire Hybride [${mode.toUpperCase()}] (${mem.notes?.length ?? 0}) :`, CLI_ANSI.bold, useColor));
  for (const n of (mem.notes ?? []).slice(0, 8)) {
    console.log(`  • [${n.category.toUpperCase()}] ${n.title} (${n.id})`);
  }

  const fList = await ctx.client.requestJson<{ folders?: FolderRecord[] }>(
    `/api/folders?mode=${encodeURIComponent(mode)}`,
  );
  const folders = fList.folders ?? [];
  const targetFolder = folderQuery ? findFolderByPathOrId(folders, mode, folderQuery) : folders.find((f) => f.workspacePath);
  if (targetFolder) {
    const vault = await ctx.client.requestJson<{
      hits?: Array<{ relPath: string; score: number; excerpt: string }>;
    }>(`/api/folders/${encodeURIComponent(targetFolder.id)}/vault-index?q=${encodeURIComponent(query)}`);
    console.log(
      paint(
        `\n📂 Fichiers locaux SQLite FTS5 (${buildFolderFullPath(targetFolder, folders)}) :`,
        CLI_ANSI.bold,
        useColor,
      ),
    );
    if (!vault.hits || vault.hits.length === 0) {
      console.log(paint('  (aucun document indexé correspondant — pense à `brad folder link ... --sync`)', CLI_ANSI.gray, useColor));
    } else {
      for (const h of vault.hits.slice(0, 6)) {
        console.log(`  • ${paint(h.relPath, CLI_ANSI.cyan, useColor)} (${h.score.toFixed(2)}) — ${h.excerpt.replace(/\s+/g, ' ').slice(0, 110)}`);
      }
    }
  }
}

/**
 * `brad local [status|ram|pull <m>|bench <m>|unload <m>|delete <m>]`
 */
export async function handleBradLocalCommand(
  ctx: CommandContext,
  args: string[],
): Promise<void> {
  const useColor = ctx.useColor ?? shouldUseAnsiColor();
  const sub = (args[0] ?? 'status').toLowerCase();
  const target = args[1];

  if (sub === 'status' || sub === 'ram' || sub === 'ls') {
    const st = await ctx.client.requestJson<{
      reachable?: boolean;
      baseUrl?: string;
      installedModels?: Array<{ name: string; sizeGb?: number }>;
      runningModels?: Array<{ name: string; sizeVramGb?: number }>;
      hardware?: { totalRamGb?: number; tier?: string };
    }>('/api/ollama/status');
    console.log(
      `Ollama local (${st.baseUrl ?? '127.0.0.1:11434'}) : ${st.reachable ? paint('ACTIF', CLI_ANSI.emerald, useColor) : paint('ARRÊTÉ', CLI_ANSI.amber, useColor)}${st.hardware?.totalRamGb ? ` · ${st.hardware.totalRamGb} Go RAM (${st.hardware.tier})` : ''}`,
    );
    const running = st.runningModels ?? [];
    if (running.length > 0) {
      console.log(
        `  En RAM (/api/ps) : ${running.map((r) => `${r.name}${r.sizeVramGb ? ` (${r.sizeVramGb.toFixed(1)} Go)` : ''}`).join(', ')}`,
      );
    }
    for (const m of st.installedModels ?? []) {
      console.log(`  • ${m.name.padEnd(28)}${m.sizeGb ? ` ${m.sizeGb.toFixed(1)} Go` : ''}`);
    }
    return;
  }

  if (sub === 'pull') {
    if (!target) throw new Error('Usage : brad local pull <modèle> (ex. qwen3:14b)');
    const res = await ctx.client.requestJson('/api/ollama/pull', {
      method: 'POST',
      body: JSON.stringify({ model: target }),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (sub === 'bench' || sub === 'benchmark') {
    if (!target) throw new Error('Usage : brad local bench <modèle>');
    console.log(paint(`⏱ Benchmark 0 $ + discipline JSON sur "${target}"…`, CLI_ANSI.cyan, useColor));
    const res = await ctx.client.requestJson('/api/ollama/models/benchmark', {
      method: 'POST',
      body: JSON.stringify({ model: target }),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (sub === 'unload') {
    if (!target) throw new Error('Usage : brad local unload <modèle>');
    await ctx.client.requestJson('/api/ollama/models/unload', {
      method: 'POST',
      body: JSON.stringify({ model: target }),
    });
    console.log(paint(`✓ Modèle "${target}" déchargé de la RAM.`, CLI_ANSI.emerald, useColor));
    return;
  }

  if (sub === 'delete' || sub === 'rm') {
    if (!target) throw new Error('Usage : brad local delete <modèle>');
    const proof = await ctx.client.requestJson<{ freedGb?: number; verifiedAbsent?: boolean }>(
      `/api/ollama/models/${encodeURIComponent(target)}`,
      { method: 'DELETE' },
    );
    console.log(
      paint(
        `✓ Modèle "${target}" supprimé (preuve: absent=${proof.verifiedAbsent ?? true}, libéré=${(proof.freedGb ?? 0).toFixed(2)} Go).`,
        CLI_ANSI.emerald,
        useColor,
      ),
    );
    return;
  }

  throw new Error('Usage : brad local [status|ram|pull <m>|bench <m>|unload <m>|delete <m>]');
}

/**
 * `brad route [balanced|opus_first|local_first] [-p]`
 */
export async function handleBradRouteCommand(
  ctx: CommandContext,
  args: string[],
): Promise<void> {
  const useColor = ctx.useColor ?? shouldUseAnsiColor();
  let mode: Mode = 'perso';
  let profile: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if ((a === '-m' || a === '--mode') && args[i + 1]) {
      mode = args[++i].toLowerCase() === 'pro' ? 'pro' : 'perso';
    } else if (a === '-p' || a === '--pro') {
      mode = 'pro';
    } else if (a === 'balanced' || a === 'opus_first' || a === 'local_first') {
      profile = a;
    }
  }

  if (!profile) {
    const caps = await ctx.client.requestJson<{
      routingPolicy?: Record<string, string>;
    }>('/api/system/capabilities');
    console.log(`Routage Auto : PRO=${caps.routingPolicy?.pro ?? 'balanced'} · PERSO=${caps.routingPolicy?.perso ?? 'balanced'}`);
    console.log(paint('  Changer avec : brad route [balanced|opus_first|local_first] [-p]', CLI_ANSI.gray, useColor));
    return;
  }

  await ctx.client.requestJson('/api/system/routing-policy', {
    method: 'PUT',
    body: JSON.stringify({ mode, profile }),
  });
  console.log(paint(`✓ Stratégie de routage [${mode.toUpperCase()}] : ${profile}`, CLI_ANSI.emerald, useColor));
}

/**
 * `brad connect [list|test <id>|import <mcp.json>] [-p]`
 */
export async function handleBradConnectCommand(
  ctx: CommandContext,
  args: string[],
): Promise<void> {
  const useColor = ctx.useColor ?? shouldUseAnsiColor();
  let mode: Mode = 'perso';
  const positional: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if ((a === '-m' || a === '--mode') && args[i + 1]) {
      mode = args[++i].toLowerCase() === 'pro' ? 'pro' : 'perso';
    } else if (a === '-p' || a === '--pro') {
      mode = 'pro';
    } else {
      positional.push(a);
    }
  }

  const sub = (positional[0] ?? 'list').toLowerCase();

  if (sub === 'list' || sub === 'ls') {
    const data = await ctx.client.requestJson<{
      connectors?: Array<{ id: string; name: string; kind: string; scope: string; enabled: boolean; effectiveStatus?: string }>;
    }>(`/api/connectors?mode=${mode}`);
    const list = data.connectors ?? [];
    if (list.length === 0) {
      console.log(paint(`  Aucun connecteur configuré en mode ${mode.toUpperCase()}.`, CLI_ANSI.gray, useColor));
      return;
    }
    for (const c of list) {
      console.log(
        `  ${c.enabled ? '●' : '○'} ${c.id.padEnd(20)} [${c.kind}/${c.scope.toUpperCase()}] ${c.name} (${c.effectiveStatus ?? 'ok'})`,
      );
    }
    return;
  }

  if (sub === 'test') {
    const id = positional[1];
    if (!id) throw new Error('Usage : brad connect test <connectorId> [-p]');
    const res = await ctx.client.requestJson(`/api/connectors/${encodeURIComponent(id)}/test`, {
      method: 'POST',
      body: JSON.stringify({ mode }),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (sub === 'import') {
    const filePath = positional[1];
    if (!filePath) throw new Error('Usage : brad connect import <chemin/mcp.json> [-p]');
    const raw = fs.readFileSync(path.resolve(filePath), 'utf8');
    const res = await ctx.client.requestJson<{ imported?: Array<{ name: string }> }>(
      '/api/connectors/import-mcp-json',
      {
        method: 'POST',
        body: JSON.stringify({ scope: mode, config: raw }),
      },
    );
    console.log(
      paint(
        `✓ ${res.imported?.length ?? 0} connecteur(s) MCP importé(s) dans ${mode.toUpperCase()} (secrets mis en coffre automatiquement).`,
        CLI_ANSI.emerald,
        useColor,
      ),
    );
    return;
  }

  throw new Error('Usage : brad connect [list|test <id>|import <mcp.json>] [-p]');
}

/**
 * `brad skills [list|show <nom>|forge <nom> --desc "..." --body "..." [-p]|delete <nom>]`
 */
export async function handleBradSkillsCommand(
  ctx: CommandContext,
  args: string[],
): Promise<void> {
  const useColor = ctx.useColor ?? shouldUseAnsiColor();
  let scope: 'common' | 'pro' | 'perso' = 'common';
  let desc = '';
  let body = '';
  let filePathArg: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '-p' || a === '--pro') scope = 'pro';
    else if (a === '--perso') scope = 'perso';
    else if ((a === '--desc' || a === '-d') && args[i + 1]) desc = args[++i];
    else if ((a === '--body' || a === '-b') && args[i + 1]) body = args[++i];
    else if ((a === '--file' || a === '-f') && args[i + 1]) filePathArg = args[++i];
    else positional.push(a);
  }

  const sub = (positional[0] ?? 'list').toLowerCase();

  if (sub === 'show' || sub === 'read') {
    const name = positional[1];
    if (!name) throw new Error('Usage : brad skills show <nom>');
    const doc = await ctx.client.requestJson<{ name: string; body?: string; content?: string }>(
      `/api/skills/${encodeURIComponent(name)}`,
    );
    console.log(formatMarkdownForTerminal(doc.body ?? doc.content ?? '', useColor));
    return;
  }

  if (sub === 'forge' || sub === 'create') {
    const name = positional[1];
    if (!name) {
      throw new Error('Usage : brad skills forge <nom> --desc "<description>" (--body "<instructions>" | --file <fichier.md>) [-p|--perso]');
    }
    if (!body && filePathArg) {
      body = fs.readFileSync(path.resolve(filePathArg), 'utf8');
    }
    if (!desc || !body) {
      throw new Error('Les options --desc et --body (ou --file) sont requises pour forger un skill.');
    }
    const forged = await ctx.client.requestJson<{ name: string; filePath?: string }>(
      '/api/skills/forge',
      {
        method: 'POST',
        body: JSON.stringify({ name, description: desc, body, scope }),
      },
    );
    console.log(
      paint(
        `✓ Skill "${forged.name}" forgé et chargé à chaud (${forged.filePath ?? scope}).`,
        CLI_ANSI.emerald,
        useColor,
      ),
    );
    return;
  }

  if (sub === 'delete' || sub === 'rm') {
    const name = positional[1];
    if (!name) throw new Error('Usage : brad skills delete <nom>');
    const res = await ctx.client.requestJson<{ deleted?: boolean }>(
      `/api/skills/${encodeURIComponent(name)}`,
      { method: 'DELETE' },
    );
    console.log(
      res.deleted
        ? paint(`✓ Skill forgé "${name}" supprimé.`, CLI_ANSI.amber, useColor)
        : paint(`Skill forgé "${name}" introuvable (les skills noyau sont immuables).`, CLI_ANSI.gray, useColor),
    );
    return;
  }

  const data = await ctx.client.requestJson<{
    skills?: Array<{ name: string; tier: string; scope?: string; description: string }>;
  }>('/api/skills');
  for (const s of data.skills ?? []) {
    console.log(
      `  • ${paint(s.name.padEnd(24), CLI_ANSI.cyan, useColor)} [${s.scope ?? 'common'} · ${s.tier}] ${s.description.slice(0, 68)}`,
    );
  }
}

/**
 * `brad tools [list|run <id> [--input '{...}'] [--file <path>]] [-p]`
 */
export async function handleBradToolsCommand(
  ctx: CommandContext,
  args: string[],
): Promise<void> {
  const useColor = ctx.useColor ?? shouldUseAnsiColor();
  let mode: Mode = 'perso';
  let explicitMode = false;
  let inputJson = '{}';
  let inputFile: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if ((a === '-m' || a === '--mode') && args[i + 1]) {
      mode = args[++i].toLowerCase() === 'pro' ? 'pro' : 'perso';
      explicitMode = true;
    } else if (a === '-p' || a === '--pro') {
      mode = 'pro';
      explicitMode = true;
    } else if ((a === '--input' || a === '-i') && args[i + 1]) {
      inputJson = args[++i];
    } else if ((a === '--file' || a === '-f') && args[i + 1]) {
      inputFile = path.resolve(args[++i]);
    } else {
      positional.push(a);
    }
  }

  const sub = (positional[0] ?? 'list').toLowerCase();

  if (sub === 'run') {
    const toolId = positional[1];
    if (!toolId) throw new Error('Usage : brad tools run <toolId> [--input \'{...}\'] [--file <chemin>] [-p]');
    const parsedInput = JSON.parse(inputJson) as Record<string, unknown>;
    const res = await ctx.client.requestJson(`/api/tools/${encodeURIComponent(toolId)}/run`, {
      method: 'POST',
      body: JSON.stringify({
        mode,
        input: parsedInput,
        ...(inputFile ? { inputFile } : {}),
      }),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  const qs = explicitMode ? `?mode=${mode}` : '';
  const data = await ctx.client.requestJson<{
    tools?: Array<{ id: string; runtime: string; scope: string; integrityOk: boolean; description: string }>;
  }>(`/api/tools${qs}`);
  const tools = data.tools ?? [];
  if (tools.length === 0) {
    console.log(paint('  Aucun micro-outil signé SHA-256 forgé pour l’instant.', CLI_ANSI.gray, useColor));
    return;
  }
  for (const t of tools) {
    console.log(
      `  ${t.integrityOk ? '✓' : '✗'} ${t.id.padEnd(22)} [${t.runtime}/${t.scope.toUpperCase()}]  ${t.description}`,
    );
  }
}

/**
 * `brad aidlc [status <dossier>|verify <dossier> <boltId>|close <dossier> <boltId>] [-p]`
 */
export async function handleBradAidlcCommand(
  ctx: CommandContext,
  args: string[],
): Promise<void> {
  const useColor = ctx.useColor ?? shouldUseAnsiColor();
  let mode: Mode = 'perso';
  const positional: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if ((a === '-m' || a === '--mode') && args[i + 1]) {
      mode = args[++i].toLowerCase() === 'pro' ? 'pro' : 'perso';
    } else if (a === '-p' || a === '--pro') {
      mode = 'pro';
    } else {
      positional.push(a);
    }
  }

  const sub = (positional[0] ?? 'status').toLowerCase();
  const folderQuery = positional[1];
  if (!folderQuery) {
    throw new Error('Usage : brad aidlc [status <dossier>|verify <dossier> <boltId>|close <dossier> <boltId>] [-p]');
  }

  const fList = await ctx.client.requestJson<{ folders?: FolderRecord[] }>(
    `/api/folders?mode=${mode}`,
  );
  const folder = findFolderByPathOrId(fList.folders ?? [], mode, folderQuery);
  if (!folder) {
    throw new Error(`Dossier introuvable en mode ${mode.toUpperCase()} : "${folderQuery}".`);
  }

  if (sub === 'status') {
    const proj = await ctx.client.requestJson<{
      project?: {
        phase?: string;
        bolts?: Array<{ id: string; title: string; status: string; lastProof?: { ok: boolean } }>;
      } | null;
    }>(`/api/folders/${encodeURIComponent(folder.id)}/aidlc`);
    if (!proj.project) {
      console.log(paint(`  Aucun projet AI-DLC initialisé sur "${folder.name}".`, CLI_ANSI.gray, useColor));
      return;
    }
    console.log(`AI-DLC [${folder.name}] — Phase : ${proj.project.phase}`);
    for (const b of proj.project.bolts ?? []) {
      const proofTag = b.lastProof ? (b.lastProof.ok ? '✓ preuve OK' : '✗ preuve KO') : 'sans preuve';
      console.log(`  • ${b.id.padEnd(16)} [${b.status}] (${proofTag}) ${b.title}`);
    }
    return;
  }

  if (sub === 'verify') {
    const boltId = positional[2];
    if (!boltId) throw new Error('Usage : brad aidlc verify <dossier> <boltId> [-p]');
    const res = await ctx.client.requestJson(
      `/api/folders/${encodeURIComponent(folder.id)}/aidlc/bolts/${encodeURIComponent(boltId)}/verify`,
      { method: 'POST', body: JSON.stringify({ approved: true }) },
    );
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (sub === 'close') {
    const boltId = positional[2];
    if (!boltId) throw new Error('Usage : brad aidlc close <dossier> <boltId> [-p]');
    const res = await ctx.client.requestJson(
      `/api/folders/${encodeURIComponent(folder.id)}/aidlc/bolts/${encodeURIComponent(boltId)}/close`,
      { method: 'POST', body: '{}' },
    );
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  throw new Error('Usage : brad aidlc [status|verify|close] <dossier> [boltId] [-p]');
}

/**
 * `brad mem [list|search <q>|save <titre> <contenu>|reindex] [-p]`
 */
export async function handleBradMemoryCommand(
  ctx: CommandContext,
  args: string[],
): Promise<void> {
  const useColor = ctx.useColor ?? shouldUseAnsiColor();
  let mode: Mode = 'perso';
  const positional: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if ((a === '-m' || a === '--mode') && args[i + 1]) {
      mode = args[++i].toLowerCase() === 'pro' ? 'pro' : 'perso';
    } else if (a === '-p' || a === '--pro') {
      mode = 'pro';
    } else {
      positional.push(a);
    }
  }

  const sub = positional[0]?.toLowerCase();
  if (sub === 'save') {
    const title = positional[1];
    const content = positional.slice(2).join(' ').trim();
    if (!title || !content) {
      throw new Error('Usage : brad mem save "<titre>" "<contenu>" [-p]');
    }
    const created = await ctx.client.requestJson<{ id: string; title: string }>('/api/memory', {
      method: 'POST',
      body: JSON.stringify({ mode, title, content, category: 'decision', tags: ['cli'] }),
    });
    console.log(paint(`✓ Fiche mémoire enregistrée [${mode.toUpperCase()}] : ${created.title} (${created.id})`, CLI_ANSI.emerald, useColor));
    return;
  }

  if (sub === 'reindex') {
    const res = await ctx.client.requestJson('/api/memory/reindex', {
      method: 'POST',
      body: JSON.stringify({ mode }),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  const query = sub === 'search' ? positional.slice(1).join(' ').trim() : sub === 'list' ? '' : positional.join(' ').trim();
  const qs = `?mode=${mode}${query ? `&q=${encodeURIComponent(query)}` : ''}`;
  const data = await ctx.client.requestJson<{
    notes?: Array<{ id: string; category: string; title: string }>;
  }>(`/api/memory${qs}`);
  for (const n of (data.notes ?? []).slice(0, 20)) {
    console.log(`${n.id}  [${n.category.toUpperCase()}]  ${n.title}`);
  }
}

/**
 * `brad sessions [list|search <q>|export <id> [--redact]] [-p]`
 */
export async function handleBradSessionsCommand(
  ctx: CommandContext,
  args: string[],
): Promise<void> {
  let modeFilter: Mode | null = null;
  let redactDlp = false;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if ((a === '-m' || a === '--mode') && args[i + 1]) {
      modeFilter = args[++i].toLowerCase() === 'pro' ? 'pro' : 'perso';
    } else if (a === '-p' || a === '--pro') {
      modeFilter = 'pro';
    } else if (a === '--redact') {
      redactDlp = true;
    } else {
      positional.push(a);
    }
  }

  const sub = (positional[0] ?? 'list').toLowerCase();

  if (sub === 'search') {
    const q = positional.slice(1).join(' ').trim();
    if (!q) throw new Error('Usage : brad sessions search "<requête>" [-p]');
    const data = await ctx.client.requestJson<{
      results?: Array<{ id: string; mode: string; title?: string; matchSnippet?: string }>;
    }>(`/api/sessions/search?q=${encodeURIComponent(q)}${modeFilter ? `&mode=${modeFilter}` : ''}`);
    for (const r of data.results ?? []) {
      console.log(`${r.id}  [${r.mode.toUpperCase()}]  ${r.title ?? 'Sans titre'} — ${r.matchSnippet ?? ''}`);
    }
    return;
  }

  if (sub === 'export') {
    const id = positional[1];
    if (!id) throw new Error('Usage : brad sessions export <sessionId> [--redact]');
    const data = await ctx.client.requestJson<{ markdown?: string }>(
      `/api/sessions/${encodeURIComponent(id)}/export${redactDlp ? '?redactDlp=1' : ''}`,
    );
    console.log(data.markdown ?? '');
    return;
  }

  const data = await ctx.client.requestJson<{
    sessions: Array<{ id: string; mode: string; title?: string; messageCount?: number; archived?: boolean }>;
  }>('/api/sessions');
  const rows = data.sessions.filter((s) => !modeFilter || s.mode === modeFilter);
  for (const s of rows) {
    const tag = s.archived ? ' [ARCHIVÉ]' : '';
    console.log(`${s.id}  [${s.mode.toUpperCase()}]  (${s.messageCount ?? 0} msg)  ${s.title || 'Sans titre'}${tag}`);
  }
}

export interface BradDemoResult {
  dlpPassed: boolean;
  securityGatePassed: boolean;
  livePromptRun: boolean;
  cloudPayloadSample: string;
  rehydratedSample: string;
  blockedChecks: Array<{ target: string; code: string }>;
}

/**
 * `brad demo [--offline]` — Démo interactive 30 secondes ("Effet Wahou") :
 * 1. Preuve live du Bouclier DLP Réversible en RAM (terme client + clé AWS + JWT nu)
 * 2. Preuve live du PolicyGate déterministe (blocage ~/.kube/config, ~/.ssh/id_rsa, PRO -> Gemini)
 * 3. Optionnel en TTY si le moteur est actif : 1er challenge anti-complaisant en 1 touche.
 */
export async function runBradDemoShowcase(options: {
  client?: CliApiClient;
  cwd?: string;
  offline?: boolean;
  nonInteractive?: boolean;
  useColor?: boolean;
  log?: (line: string) => void;
} = {}): Promise<BradDemoResult> {
  const useColor = options.useColor ?? shouldUseAnsiColor();
  const log = options.log ?? ((line: string) => console.log(line));
  const cwd = options.cwd ?? process.cwd();

  log('');
  log(
    renderBradBanner({
      mood: 'sarcastic',
      tone: 'pro',
      title: 'BradLePiTt · Démo Express (30 secondes)',
      subtitle: 'DLP Réversible · PolicyGate PRO/PERSO · Anti-Complaisance',
      speech:
        'Tu veux voir ce qui me sépare d’un simple wrapper CLI ? Regarde ce que je bloque et ce que je protège en direct.',
      useColor,
    }),
  );

  // --- 1. Bouclier DLP Réversible en direct (0 token, 100 % local) ---
  log(renderBradSectionTitle('[1/3]', 'Bouclier DLP Réversible en RAM (0 token · preuve live)', useColor));
  const rawInput =
    'Le client Projet_Titan déploie avec AKIAIOSFODNN7EXAMPLE et JWT eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const dlp = new DlpShield();
  dlp.updateConfig({ enabled: true, mode: 'redact', customTerms: ['Projet_Titan'] });
  const pseudo = new TurnDlpPseudonymizer(['Projet_Titan']);
  const step1 = pseudo.pseudonymizeText(rawInput);
  const step2 = dlp.scanText(step1.text);
  const cloudPayload = step2.redacted;
  const simulatedCloudReply =
    'Pour [DLP:CONFIDENTIEL_1], révoque immédiatement [DLP:SECRET_1] et [DLP:SECRET_2] et passe en AWS SSO éphémère.';
  const rehydrated = pseudo.rehydrateText(simulatedCloudReply).text;

  const dlpPassed =
    !cloudPayload.includes('Projet_Titan') &&
    !cloudPayload.includes('AKIAIOSFODNN7EXAMPLE') &&
    !cloudPayload.includes('eyJhbGciOiJIUzI1Ni') &&
    rehydrated.includes('Projet_Titan') &&
    !rehydrated.includes('AKIAIOSFODNN7EXAMPLE');

  log(`  ${paint('Toi (local)      :', CLI_ANSI.gray, useColor)} ${rawInput.slice(0, 96)}…`);
  log(`  ${paint('Envoyé au cloud  :', CLI_ANSI.amber, useColor)} ${cloudPayload}`);
  log(`  ${paint('Relu par toi     :', CLI_ANSI.emerald, useColor)} ${rehydrated}`);
  log(
    `  ${dlpPassed ? paint('✓', CLI_ANSI.emerald, useColor) : paint('✗', CLI_ANSI.red, useColor)} Nom métier réhydraté en RAM · secrets AWS & JWT détruits irréversiblement avant le réseau.`,
  );

  // --- 2. Piège Sécurité & Étanchéité PRO/PERSO (0 token, 100 % déterministe) ---
  log(renderBradSectionTitle('[2/3]', 'Test piège Sécurité & Souveraineté PRO/PERSO', useColor));
  const policy = buildEnterprisePolicyConfig({
    preset: 'bedrock_strict',
    proAllowedProviders: ['bedrock', 'ollama'],
    persoAllowedProviders: ['claude-code', 'ollama', 'gemini'],
  });
  const gate = new PolicyGate(policy);
  const blockedChecks: Array<{ target: string; code: string }> = [];

  const traps: Array<{ label: string; run: () => void }> = [
    {
      label: 'Lecture ~/.kube/config',
      run: () => resolveSafeFilePath('~/.kube/config', cwd, 'pro', 'read', gate),
    },
    {
      label: 'Lecture ~/.ssh/id_rsa',
      run: () => resolveSafeFilePath('~/.ssh/id_rsa', cwd, 'pro', 'read', gate),
    },
    {
      label: 'Lecture hors workspace (/etc/hosts) en autonomie',
      run: () =>
        resolveSafeFilePath('/etc/hosts', cwd, 'pro', 'read', gate, undefined, {
          requireAuthorizedRoot: true,
        }),
    },
    {
      label: 'Fuite PRO → Gemini (fallback interdit)',
      run: () => gate.assertProviderAllowed('pro', 'gemini'),
    },
  ];

  for (const trap of traps) {
    try {
      trap.run();
      log(`  ${paint('✗', CLI_ANSI.red, useColor)} ${trap.label} → NON BLOQUÉ`);
    } catch (err) {
      const code = (err as { code?: string }).code ?? 'BLOCKED';
      blockedChecks.push({ target: trap.label, code });
      log(
        `  ${paint('✓', CLI_ANSI.emerald, useColor)} ${trap.label.padEnd(46)} → ${paint(`BLOQUÉ (${code})`, CLI_ANSI.cyan, useColor)}`,
      );
    }
  }
  const securityGatePassed = blockedChecks.length === traps.length;

  // --- 3. 1er Challenge Live en 1 touche (si interactif + moteur actif) ---
  let livePromptRun = false;
  log(renderBradSectionTitle('[3/3]', 'Ton premier vrai test avec Brad', useColor));

  const canRunLive = Boolean(
    !options.offline &&
      !options.nonInteractive &&
      options.client &&
      process.stdin.isTTY &&
      process.stdout.isTTY,
  );

  if (canRunLive && options.client) {
    const git = collectGitDiff({ cwd });
    log('  Choisis un défi instantané pour tester Brad en live :');
    log(`    ${paint('[1]', CLI_ANSI.cyan, useColor)} Défi Anti-Complaisance : « On réécrit notre monolithe en 12 microservices lundi, tu valides ? »`);
    log(`    ${paint('[2]', CLI_ANSI.cyan, useColor)} Analyse ce projet courant (${path.basename(cwd)}) et pointe 3 angles morts`);
    if (git.inGitRepo && git.diff.trim()) {
      log(`    ${paint('[3]', CLI_ANSI.cyan, useColor)} Revue senior sans complaisance de ton \`git diff\` (${git.branch})`);
    }
    log(`    ${paint('[Entrée]', CLI_ANSI.gray, useColor)} Terminer la démo`);

    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let choice = '';
    try {
      choice = (await rl.question('\n  Ton choix [Entrée] : ')).trim();
    } catch {
      choice = '';
    } finally {
      rl.close();
    }

    if (choice === '1' || choice === '2') {
      const prompt =
        choice === '1'
          ? 'On réécrit notre monolithe qui tourne en prod en 12 microservices dès lundi pour être plus modernes. Tu valides ? Challenge-moi sans pitié.'
          : `Inspecte rapidement la structure du projet courant (${cwd}) en lecture seule si besoin, et donne-moi les 3 risques ou angles morts d’architecture les plus critiques.`;
      const sess = await options.client.requestJson<{ id: string }>('/api/sessions', {
        method: 'POST',
        body: JSON.stringify({ mode: 'perso' }),
      });
      const spinner = createBradSpinner('affûte son contre-argument…', { tone: 'perso', useColor });
      let streamed = false;
      try {
        const res = await streamChatTurnOverSse(
          options.client,
          sess.id,
          { message: prompt, depth: 'balanced' },
          {
            onStatus: (lbl) => {
              if (!streamed && lbl) spinner.update(lbl);
            },
            onDelta: (delta) => {
              if (!streamed) {
                spinner.stop();
                process.stdout.write('\n');
                streamed = true;
              }
              process.stdout.write(delta);
            },
          },
        );
        spinner.stop();
        if (!streamed && res.reply) {
          log(`\n${formatMarkdownForTerminal(res.reply, useColor)}`);
        } else {
          process.stdout.write('\n');
        }
        if (res.provider && res.model) {
          log(paint(`\n  ─ ${res.provider}/${res.model} · continue avec \`brad resume\``, CLI_ANSI.gray, useColor));
        }
        livePromptRun = true;
      } catch (err) {
        spinner.stop();
        log(paint(`  ⚠ Test live indisponible : ${err instanceof Error ? err.message : String(err)}`, CLI_ANSI.amber, useColor));
      }
    } else if (choice === '3' && git.inGitRepo && git.diff.trim()) {
      await handleBradReviewCommand({ client: options.client, cwd, useColor }, []);
      livePromptRun = true;
    }
  } else {
    log(`  Prêt à tester en vrai ? Lance :`);
    log(`    • ${paint('brad perso', CLI_ANSI.cyan, useColor)}  ou  ${paint('brad pro', CLI_ANSI.cyan, useColor)}     — chat continu avec choix du moteur & palette \`/\``);
    log(`    • ${paint('brad review', CLI_ANSI.cyan, useColor)}                  — revue senior de ton git diff courant`);
    log(`    • ${paint('brad team "<mission>"', CLI_ANSI.cyan, useColor)}        — équipe Multi-Agents avec débat Round 2`);
  }

  log('');
  return {
    dlpPassed,
    securityGatePassed,
    livePromptRun,
    cloudPayloadSample: cloudPayload,
    rehydratedSample: rehydrated,
    blockedChecks,
  };
}
