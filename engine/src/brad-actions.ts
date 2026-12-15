import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteFileSync } from './atomic-fs.js';
import {
  extractOfficeDocumentTextAsync,
  extractPdfTextAsync,
  OFFICE_TEXTUTIL_EXTS,
  OFFICE_XML_EXTS,
} from './document-reader.js';
import { PolicyGate } from './policy-gate.js';
import { isSensitiveFilePath } from './security-patterns.js';
import {
  BradActionKind,
  BradActionProposal,
  FilesystemZones,
  Mode,
  PolicyError,
} from './types.js';

function resolveRealPathIfExists(targetPath: string): string {
  try {
    if (fs.existsSync(targetPath)) {
      return fs.realpathSync(targetPath);
    }
    const parent = path.dirname(targetPath);
    if (fs.existsSync(parent)) {
      return path.join(fs.realpathSync(parent), path.basename(targetPath));
    }
  } catch {
    // Fallback lexical si indisponible
  }
  return targetPath;
}

const TIER0_AUTONOMOUS_ACTIONS = new Set<BradActionKind>([
  'memory_save',
  'memory_search',
  'pin_add',
  'pin_remove',
  'folder_create',
  'folder_update',
  'session_move',
  'session_compact',
  'session_capitalize',
  'set_crisis_mode',
  'set_depth',
  'set_routing_policy',
  'dlp_add_term',
  'file_read',
  'meeting_stop',
  'agent_forge',
  'agent_update',
  'team_dispatch',
  'system_inspect',
  'ollama_start',
  'ollama_stop',
  'ollama_catalog',
  'ollama_benchmark',
  'ollama_unload',
  'checkpoint_create',
  'checkpoint_list',
  'tool_run',
  'automation_list',
  'automation_run',
  'aidlc_upsert',
  'aidlc_add_bolt',
  'aidlc_verify_bolt',
  'aidlc_close_bolt',
  'vault_search',
]);

export function classifyBradActionTier(
  kind: BradActionKind,
): 'tier0_autonomous' | 'tier2_approval' {
  return TIER0_AUTONOMOUS_ACTIONS.has(kind) ? 'tier0_autonomous' : 'tier2_approval';
}

export function resolveSafeFilePath(
  rawPath: string,
  workspaceRoot: string,
  mode: Mode,
  operation: 'read' | 'write',
  policyGate: PolicyGate,
  zones?: FilesystemZones,
  options?: { requireAuthorizedRoot?: boolean },
): string {
  const expanded = rawPath.startsWith('~/')
    ? path.join(os.homedir(), rawPath.slice(2))
    : rawPath;
  const resolved = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(workspaceRoot, expanded);
  const realResolved = resolveRealPathIfExists(resolved);

  for (const candidate of [resolved, realResolved]) {
    const normalizedPosix = candidate.replace(/\\/g, '/');
    if (isSensitiveFilePath(normalizedPosix)) {
      throw new PolicyError(
        'POLICY_DENIED_PATH',
        `Accès ${operation === 'write' ? 'en écriture' : 'en lecture'} bloqué sur fichier sensible : ${path.basename(candidate)}`,
        { filePath: candidate },
      );
    }
    if (operation === 'write' && /(^|\/)state\/checkpoints(\/|$)/i.test(normalizedPosix)) {
      throw new PolicyError(
        'POLICY_DENIED_PATH',
        'Écriture directe interdite dans state/checkpoints/ (zone protégée de la baseline immuable et des snapshots).',
        { filePath: candidate },
      );
    }
  }

  if (zones) {
    policyGate.assertFileAccessAllowed(mode, operation, realResolved, zones);
  }

  const allowedRoots = [
    resolveRealPathIfExists(path.resolve(workspaceRoot)),
    ...(zones?.proRoots ?? []).map((p) => resolveRealPathIfExists(path.resolve(p))),
    ...(zones?.persoRoots ?? []).map((p) => resolveRealPathIfExists(path.resolve(p))),
    ...(zones?.genericRepoRoot ? [resolveRealPathIfExists(path.resolve(zones.genericRepoRoot))] : []),
  ];
  const inAllowed = allowedRoots.some(
    (root) => realResolved === root || realResolved.startsWith(root + path.sep),
  );

  // En écriture, confine strictement aux répertoires du workspace ou des coffres autorisés (jamais /etc, /System, etc.)
  if (operation === 'write' && !inAllowed) {
    throw new PolicyError(
      'POLICY_DENIED_PATH',
      `Écriture refusée hors du workspace ou des coffres autorisés : ${realResolved}`,
      { filePath: realResolved },
    );
  }

  // En lecture autonome, confine aux répertoires autorisés (lecture hors workspace = validation HITL explicite)
  if (operation === 'read' && options?.requireAuthorizedRoot && !inAllowed) {
    throw new PolicyError(
      'POLICY_TIER2_APPROVAL_REQUIRED',
      `Lecture autonome refusée hors du workspace ou des coffres autorisés : ${realResolved} (validation explicite requise).`,
      { filePath: realResolved, action: 'file_read' },
    );
  }

  return realResolved;
}

export function readLocalFileSafe(options: {
  filePath: string;
  workspaceRoot: string;
  mode: Mode;
  policyGate: PolicyGate;
  zones?: FilesystemZones;
  maxChars?: number;
}): { resolvedPath: string; content: string; truncated: boolean; totalChars: number } {
  const resolvedPath = resolveSafeFilePath(
    options.filePath,
    options.workspaceRoot,
    options.mode,
    'read',
    options.policyGate,
    options.zones,
  );
  if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
    throw new Error(`Fichier introuvable : ${resolvedPath}`);
  }
  const raw = fs.readFileSync(resolvedPath, 'utf8');
  const max = options.maxChars ?? 16_000;
  const truncated = raw.length > max;
  return {
    resolvedPath,
    content: truncated ? raw.slice(0, max) : raw,
    truncated,
    totalChars: raw.length,
  };
}

/**
 * Lecture intelligente multi-formats (PDF via pdfjs-dist + OCR Vision macOS,
 * DOCX/PPTX/XLSX/RTF/ODT, ou texte/code UTF-8) sous PolicyGate PRO/PERSO.
 * Utilisée par l'outil `brad_file(op: "read")` et les sous-agents `file_read`.
 */
export async function readLocalFileSmartAsync(options: {
  filePath: string;
  workspaceRoot: string;
  mode: Mode;
  policyGate: PolicyGate;
  zones?: FilesystemZones;
  maxChars?: number;
  requireAuthorizedRoot?: boolean;
}): Promise<{ resolvedPath: string; content: string; truncated: boolean; totalChars: number }> {
  const resolvedPath = resolveSafeFilePath(
    options.filePath,
    options.workspaceRoot,
    options.mode,
    'read',
    options.policyGate,
    options.zones,
    { requireAuthorizedRoot: options.requireAuthorizedRoot },
  );
  if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
    throw new Error(`Fichier introuvable : ${resolvedPath}`);
  }
  const ext = path.extname(resolvedPath).toLowerCase();
  let raw: string;
  if (ext === '.pdf') {
    const pdfRes = await extractPdfTextAsync(resolvedPath);
    if (!pdfRes.text) {
      throw new Error(
        `Le PDF "${path.basename(resolvedPath)}" ne contient aucun texte extractible même après OCR local.`,
      );
    }
    const header = `[PDF · ${pdfRes.pageCount || '?'} page(s)${pdfRes.ocrPages > 0 ? ` · OCR Vision ${pdfRes.ocrPages}p` : ''}]\n`;
    raw = `${header}${pdfRes.text}`;
  } else if (OFFICE_TEXTUTIL_EXTS.has(ext) || OFFICE_XML_EXTS.has(ext)) {
    raw = await extractOfficeDocumentTextAsync(resolvedPath);
  } else {
    const st = fs.statSync(resolvedPath);
    if (st.size > 20 * 1024 * 1024) {
      throw new Error(
        `Fichier trop volumineux (${(st.size / (1024 * 1024)).toFixed(1)} Mo > 20 Mo max) : "${path.basename(resolvedPath)}".`,
      );
    }
    raw = await fs.promises.readFile(resolvedPath, 'utf8');
  }
  const max = options.maxChars ?? (ext === '.pdf' ? 36_000 : 16_000);
  const truncated = raw.length > max;
  return {
    resolvedPath,
    content: truncated ? raw.slice(0, max) : raw,
    truncated,
    totalChars: raw.length,
  };
}

export function buildSimpleDiffPreview(
  before: string | null,
  after: string,
  targetSnippet?: string,
  replacementSnippet?: string,
): string {
  if (targetSnippet !== undefined && replacementSnippet !== undefined) {
    const delLines = targetSnippet
      .split('\n')
      .slice(0, 12)
      .map((l) => `- ${l}`);
    const addLines = replacementSnippet
      .split('\n')
      .slice(0, 12)
      .map((l) => `+ ${l}`);
    return [...delLines, ...addLines].join('\n');
  }
  if (before === null) {
    const lines = after.split('\n').slice(0, 18);
    return [
      '(nouveau fichier)',
      ...lines.map((l) => `+ ${l}`),
      ...(after.split('\n').length > 18 ? ['+ …'] : []),
    ].join('\n');
  }
  const beforeLines = before.split('\n');
  const afterLines = after.split('\n');
  const out: string[] = [];
  const maxLen = Math.max(beforeLines.length, afterLines.length);
  for (let i = 0; i < maxLen && out.length < 24; i += 1) {
    if (beforeLines[i] !== afterLines[i]) {
      if (beforeLines[i] !== undefined) out.push(`- ${beforeLines[i]}`);
      if (afterLines[i] !== undefined) out.push(`+ ${afterLines[i]}`);
    }
  }
  return out.length > 0 ? out.join('\n') : '(aucun changement)';
}

export function applyLocalFileEditSafe(options: {
  kind: 'file_edit' | 'file_write';
  filePath: string;
  workspaceRoot: string;
  mode: Mode;
  policyGate: PolicyGate;
  zones?: FilesystemZones;
  target?: string;
  replacement?: string;
  content?: string;
  approved: boolean;
}): { resolvedPath: string; diffPreview: string; bytesWritten: number; created: boolean } {
  if (!options.approved) {
    throw new PolicyError(
      'POLICY_TIER2_APPROVAL_REQUIRED',
      `Validation explicite requise avant de modifier le fichier "${options.filePath}".`,
      { filePath: options.filePath, kind: options.kind },
    );
  }

  const resolvedPath = resolveSafeFilePath(
    options.filePath,
    options.workspaceRoot,
    options.mode,
    'write',
    options.policyGate,
    options.zones,
  );

  const existed = fs.existsSync(resolvedPath);
  const before = existed ? fs.readFileSync(resolvedPath, 'utf8') : null;

  let nextContent: string;
  let diffPreview: string;

  if (options.kind === 'file_edit') {
    if (before === null) {
      throw new Error(`Impossible d'éditer : le fichier "${resolvedPath}" n'existe pas.`);
    }
    const target = options.target ?? '';
    const replacement = options.replacement ?? '';
    if (!target) {
      throw new Error('Le champ "target" est requis pour file_edit.');
    }
    if (!before.includes(target)) {
      throw new Error(
        `Bloc cible introuvable dans ${path.basename(resolvedPath)} — aucune écriture effectuée.`,
      );
    }
    nextContent = before.replace(target, replacement);
    diffPreview = buildSimpleDiffPreview(before, nextContent, target, replacement);
  } else {
    if (typeof options.content !== 'string') {
      throw new Error('Le champ "content" est requis pour file_write.');
    }
    nextContent = options.content;
    diffPreview = buildSimpleDiffPreview(before, nextContent);
  }

  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  atomicWriteFileSync(resolvedPath, nextContent);

  return {
    resolvedPath,
    diffPreview,
    bytesWritten: Buffer.byteLength(nextContent, 'utf8'),
    created: !existed,
  };
}

export function describeActionForUser(proposal: BradActionProposal): {
  title: string;
  preview: string;
} {
  const p = proposal.params;
  switch (proposal.kind) {
    case 'file_edit': {
      const fp = String(p.path ?? '?');
      const diff = buildSimpleDiffPreview(
        null,
        '',
        String(p.target ?? ''),
        String(p.replacement ?? ''),
      );
      return {
        title: `📝 Modifier le fichier « ${path.basename(fp)} » ?`,
        preview: `Fichier : ${fp}\n${diff}`,
      };
    }
    case 'file_write': {
      const fp = String(p.path ?? '?');
      const content = String(p.content ?? '');
      const preview = buildSimpleDiffPreview(null, content);
      return {
        title: `📝 Écrire le fichier « ${path.basename(fp)} » ?`,
        preview: `Fichier : ${fp}\n${preview}`,
      };
    }
    case 'skill_forge': {
      return {
        title: `🛠️ Forger le Skill « ${String(p.name ?? '?')} » ?`,
        preview: `Scope : ${String(p.scope ?? 'common')}\nDescription : ${String(p.description ?? '')}\n\n${String(p.body ?? '').slice(0, 600)}`,
      };
    }
    case 'tool_forge': {
      return {
        title: `⚙️ Tester en sandbox, signer SHA-256 & enregistrer l’outil « ${String(p.name ?? '?')} » ?`,
        preview: `Runtime : ${String(p.runtime ?? 'node')} · Scope : ${String(p.scope ?? 'mode actif')}\nDescription : ${String(p.description ?? '')}\nTest JSON : ${String(p.testInputJson ?? '{}')}\n\n${String(p.code ?? '').slice(0, 900)}`,
      };
    }
    case 'folder_delete':
      return {
        title: `🗑️ Supprimer le dossier en cascade ?`,
        preview: `Dossier ID : ${String(p.folderId ?? p.folderName ?? '?')} (supprime aussi ses sessions et fiches mémoire liées)`,
      };
    case 'memory_delete':
      return {
        title: `🗑️ Supprimer une fiche de la Mémoire ?`,
        preview: `Fiche ID : ${String(p.noteId ?? '?')}`,
      };
    case 'dlp_update':
      return {
        title: `🛡️ Modifier la configuration du Bouclier DLP ?`,
        preview: JSON.stringify(p, null, 2),
      };
    case 'ollama_install':
      return {
        title: `⚡ Installer le moteur local Ollama (headless) sur ce Mac ?`,
        preview: `Téléchargement privé dans state/runtime/ollama/ (zéro app GUI) et démarrage sur 127.0.0.1:11434.`,
      };
    case 'ollama_uninstall':
      return {
        title: `🗑️ Désinstaller le moteur local Ollama (headless) ?`,
        preview: `Arrête le démon et supprime state/runtime/ollama/${p.removeModels ? ' + purge ~/.ollama' : ' (conserve tes modèles ~/.ollama)'}.`,
      };
    case 'ollama_update_runtime':
      return {
        title: `⬆️ Mettre à jour le moteur local Ollama (headless) ?`,
        preview: `Arrête le démon, met à jour state/runtime/ollama/ (zéro app GUI, modèles conservés), puis redémarre.`,
      };
    case 'ollama_update_models':
      return {
        title: `↻ Mettre à jour les modèles locaux Ollama ?`,
        preview: Array.isArray(p.models) && p.models.length > 0
          ? `Mise à jour delta des modèles : ${p.models.join(', ')}`
          : 'Mise à jour delta de tous les modèles Ollama installés.',
      };
    case 'checkpoint_rollback':
      return {
        title: `⟲ Restaurer le checkpoint « ${String(p.checkpointId ?? '?')} » ?`,
        preview: `Restaure atomiquement les fichiers du checkpoint ${String(p.checkpointId ?? '?')} (une sauvegarde pre_rollback est créée avant).`,
      };
    case 'checkpoint_restore_baseline':
      return {
        title: `⟲ Revenir à l’état initial de référence (Baseline v0) ?`,
        preview: `Périmètre : ${String(p.scope ?? 'all')} (brain / ui / engine / config). Tes conversations, mémoires, secrets et modèles Ollama sont 100 % préservés.`,
      };
    case 'ollama_pull':
      return {
        title: `⬇️ Télécharger le modèle local « ${String(p.model ?? '?')} » ?`,
        preview: `Modèle Ollama : ${String(p.model ?? '?')} (exécution 100 % hors-ligne, 0 $).`,
      };
    case 'ollama_delete':
      return {
        title: `🗑️ Supprimer le modèle local « ${String(p.model ?? '?')} » ?`,
        preview: `Libère l’espace disque du modèle ${String(p.model ?? '?')} dans Ollama.`,
      };
    case 'feature_toggle':
      return {
        title: `⚙️ ${p.enabled ? 'Activer' : 'Désactiver'} la fonctionnalité « ${String(p.feature ?? '?')} » ?`,
        preview: JSON.stringify(p, null, 2),
      };
    case 'meeting_start':
      return {
        title: `🎙️ Démarrer l’écoute Réunion dans cette fenêtre ?`,
        preview: `Source : ${String(p.sourceMode ?? 'both')} (Micro présentiel + Audio système Teams/Meet · 100 % local Apple Silicon).\nEn validant, tu confirmes avoir informé les participants (RGPD).`,
      };
    case 'agent_delete':
      return {
        title: `🗑️ Supprimer l’agent dédié « ${String(p.agentId ?? '?')} » ?`,
        preview: `Agent ID : ${String(p.agentId ?? '?')}`,
      };
    default:
      return {
        title: `⚡ Exécuter l’action « ${proposal.kind} » ?`,
        preview: JSON.stringify(p, null, 2),
      };
  }
}
