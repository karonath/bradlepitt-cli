import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import { atomicWriteFileSync, atomicWriteJsonSync } from './atomic-fs.js';
import { SENSITIVE_FILE_RE } from './security-patterns.js';
import { validatePolicyInvariants } from './user-config.js';

export type CheckpointScope = 'all' | 'config' | 'brain' | 'ui' | 'engine';

export interface CheckpointFileEntry {
  /** Chemin relatif depuis workspaceRoot (ex. "ui/js/studio-models.js" ou "state/features.json") */
  relPath: string;
  /** Zone logique */
  zone: Exclude<CheckpointScope, 'all'> | 'other';
  /** Le fichier existait-il avant la modification ? (false => le rollback supprime le fichier créé) */
  existed: boolean;
  /** Empreinte SHA-256 du contenu capturé */
  sha256: string | null;
  /** Taille en octets */
  bytes: number;
  /** Nom du fichier blob stocké dans le dossier du checkpoint */
  blobName?: string;
}

export interface SystemCheckpointRecord {
  id: string;
  kind: 'baseline' | 'auto_preflight' | 'manual' | 'pre_rollback';
  label: string;
  trigger: string;
  createdAt: string;
  scopes: Array<Exclude<CheckpointScope, 'all'>>;
  fileCount: number;
  files: CheckpointFileEntry[];
}

export interface PreflightValidationResult {
  ok: boolean;
  checked: string[];
  errors: string[];
  warnings: string[];
}

const SENSITIVE_BASENAME_RE = SENSITIVE_FILE_RE;

const CONFIG_STATE_FILES = [
  'features.json',
  'dlp-config.json',
  'usage.json',
  'connectors.json',
  'agents.json',
  'routing-policy.json',
];

const MAX_DELTA_CHECKPOINTS = 40;

function resolveRealSafe(absPath: string): string {
  try {
    if (fs.existsSync(absPath)) return fs.realpathSync(absPath);
    const dir = path.dirname(absPath);
    if (fs.existsSync(dir)) return path.join(fs.realpathSync(dir), path.basename(absPath));
  } catch {
    // Fallback lexical
  }
  return path.resolve(absPath);
}

function sha256Of(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function isSensitivePath(relPosix: string): boolean {
  return SENSITIVE_BASENAME_RE.test(relPosix);
}

function walkFiles(
  rootDir: string,
  baseRel: string,
  filterFn: (relPosix: string) => boolean,
  out: string[] = [],
): string[] {
  if (!fs.existsSync(rootDir)) return out;
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.DS_Store') || entry.name === 'node_modules' || entry.name === 'dist') {
      continue;
    }
    const abs = path.join(rootDir, entry.name);
    const rel = baseRel ? `${baseRel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      walkFiles(abs, rel, filterFn, out);
    } else if (entry.isFile() && !isSensitivePath(rel) && filterFn(rel)) {
      out.push(rel);
    }
  }
  return out;
}

/**
 * Moteur de Snapshots, Baseline immuable & Garde-fou Anti-Casse ("Self-Healing Preflight Gate").
 * Garantit que Brad peut lire, modifier et restaurer toute la solution (brain, ui, engine, config)
 * sans JAMAIS laisser l'infrastructure ou le Cockpit dans un état cassé.
 * Ne touche JAMAIS aux secrets (secrets.json), conversations, mémoires ni poids Ollama.
 */
export class SystemCheckpointStore {
  private readonly workspaceRoot: string;
  private readonly stateDir: string;
  private readonly checkpointsRoot: string;
  private readonly indexPath: string;

  constructor(options: { workspaceRoot: string; stateDir: string }) {
    this.workspaceRoot = path.resolve(options.workspaceRoot);
    this.stateDir = path.resolve(options.stateDir);
    this.checkpointsRoot = path.join(this.stateDir, 'checkpoints');
    this.indexPath = path.join(this.checkpointsRoot, 'index.json');
  }

  private ensureDirs(): void {
    fs.mkdirSync(this.checkpointsRoot, { recursive: true, mode: 0o700 });
  }

  private loadIndex(): SystemCheckpointRecord[] {
    if (!fs.existsSync(this.indexPath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.indexPath, 'utf8')) as {
        checkpoints?: SystemCheckpointRecord[];
      };
      return Array.isArray(parsed.checkpoints) ? parsed.checkpoints : [];
    } catch {
      return [];
    }
  }

  private saveIndex(records: SystemCheckpointRecord[]): void {
    this.ensureDirs();
    atomicWriteJsonSync(this.indexPath, { version: 1, checkpoints: records }, { fileMode: 0o600 });
  }

  private resolveAbsFromRel(relPath: string): string {
    if (relPath.startsWith('@state/')) {
      const target = path.resolve(this.stateDir, relPath.slice('@state/'.length));
      if (target !== this.stateDir && !target.startsWith(this.stateDir + path.sep)) {
        throw new Error(`Chemin checkpoint hors périmètre stateDir refusé : ${relPath}`);
      }
      return target;
    }
    const target = path.resolve(this.workspaceRoot, relPath);
    if (target !== this.workspaceRoot && !target.startsWith(this.workspaceRoot + path.sep)) {
      throw new Error(`Chemin checkpoint hors périmètre workspace refusé : ${relPath}`);
    }
    return target;
  }

  private toCanonicalRel(absPath: string): {
    relPath: string;
    zone: CheckpointFileEntry['zone'];
  } {
    const resolved = path.resolve(absPath);
    if (resolved === this.stateDir || resolved.startsWith(this.stateDir + path.sep)) {
      const sub = path.relative(this.stateDir, resolved).replace(/\\/g, '/');
      return { relPath: `@state/${sub}`, zone: 'config' };
    }
    const rel = path.relative(this.workspaceRoot, resolved).replace(/\\/g, '/');
    if (rel.startsWith('brain/')) return { relPath: rel, zone: 'brain' };
    if (rel.startsWith('ui/')) return { relPath: rel, zone: 'ui' };
    if (rel.startsWith('engine/')) return { relPath: rel, zone: 'engine' };
    return { relPath: rel, zone: 'other' };
  }

  private collectScopeTargets(scopes: Array<Exclude<CheckpointScope, 'all'>>): Array<{
    absPath: string;
    relPath: string;
    zone: Exclude<CheckpointScope, 'all'>;
  }> {
    const targets: Array<{
      absPath: string;
      relPath: string;
      zone: Exclude<CheckpointScope, 'all'>;
    }> = [];

    if (scopes.includes('brain')) {
      const files = walkFiles(
        path.join(this.workspaceRoot, 'brain'),
        'brain',
        (rel) => /\.(md|json|yaml|yml|txt)$/i.test(rel),
      );
      for (const rel of files) {
        targets.push({ absPath: path.join(this.workspaceRoot, rel), relPath: rel, zone: 'brain' });
      }
    }

    if (scopes.includes('ui')) {
      const files = walkFiles(
        path.join(this.workspaceRoot, 'ui'),
        'ui',
        (rel) => /\.(html|css|js|svg|json)$/i.test(rel),
      );
      for (const rel of files) {
        targets.push({ absPath: path.join(this.workspaceRoot, rel), relPath: rel, zone: 'ui' });
      }
    }

    if (scopes.includes('engine')) {
      const files = walkFiles(
        path.join(this.workspaceRoot, 'engine', 'src'),
        'engine/src',
        (rel) => /\.(ts|json)$/i.test(rel),
      );
      for (const rel of files) {
        targets.push({ absPath: path.join(this.workspaceRoot, rel), relPath: rel, zone: 'engine' });
      }
      for (const extra of ['engine/package.json', 'engine/tsconfig.json']) {
        const abs = path.join(this.workspaceRoot, extra);
        if (fs.existsSync(abs)) {
          targets.push({ absPath: abs, relPath: extra, zone: 'engine' });
        }
      }
    }

    if (scopes.includes('config')) {
      for (const f of CONFIG_STATE_FILES) {
        const abs = path.join(this.stateDir, f);
        targets.push({ absPath: abs, relPath: `@state/${f}`, zone: 'config' });
      }
      const forgedDir = path.join(this.stateDir, 'forged-skills');
      const forgedFiles = walkFiles(
        forgedDir,
        'forged-skills',
        (rel) => /\.(md|json)$/i.test(rel),
      );
      for (const rel of forgedFiles) {
        targets.push({
          absPath: path.join(this.stateDir, rel),
          relPath: `@state/${rel}`,
          zone: 'config',
        });
      }
    }

    return targets;
  }

  private captureEntries(
    cpId: string,
    targets: Array<{ absPath: string; relPath: string; zone: CheckpointFileEntry['zone'] }>,
  ): CheckpointFileEntry[] {
    const blobsDir = path.join(this.checkpointsRoot, cpId, 'blobs');
    fs.mkdirSync(blobsDir, { recursive: true, mode: 0o700 });

    const entries: CheckpointFileEntry[] = [];
    for (let i = 0; i < targets.length; i += 1) {
      const t = targets[i];
      if (isSensitivePath(t.relPath)) continue;
      const realAbs = resolveRealSafe(t.absPath);
      if (isSensitivePath(realAbs.replace(/\\/g, '/'))) continue;
      if (fs.existsSync(t.absPath) && fs.statSync(t.absPath).isFile()) {
        const buf = fs.readFileSync(t.absPath);
        const hash = sha256Of(buf);
        const blobName = `${String(i).padStart(4, '0')}_${hash.slice(0, 12)}.blob`;
        fs.writeFileSync(path.join(blobsDir, blobName), buf, { mode: 0o600 });
        entries.push({
          relPath: t.relPath,
          zone: t.zone,
          existed: true,
          sha256: hash,
          bytes: buf.length,
          blobName,
        });
      } else {
        entries.push({
          relPath: t.relPath,
          zone: t.zone,
          existed: false,
          sha256: null,
          bytes: 0,
        });
      }
    }
    return entries;
  }

  private pruneOldDeltas(records: SystemCheckpointRecord[]): SystemCheckpointRecord[] {
    const baselines = records.filter((r) => r.kind === 'baseline');
    const others = records.filter((r) => r.kind !== 'baseline');
    if (others.length <= MAX_DELTA_CHECKPOINTS) return records;
    const toKeep = others.slice(-MAX_DELTA_CHECKPOINTS);
    const toRemove = others.slice(0, others.length - MAX_DELTA_CHECKPOINTS);
    for (const old of toRemove) {
      const dir = path.join(this.checkpointsRoot, old.id);
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
    return [...baselines, ...toKeep];
  }

  /**
   * Crée automatiquement la baseline initiale immuable (`baseline-v0`) si elle n'existe pas encore.
   */
  ensureBaseline(): SystemCheckpointRecord {
    const existing = this.loadIndex().find((c) => c.id === 'baseline-v0');
    if (existing) return existing;

    const scopes: Array<Exclude<CheckpointScope, 'all'>> = ['brain', 'ui', 'engine', 'config'];
    const targets = this.collectScopeTargets(scopes);
    const entries = this.captureEntries('baseline-v0', targets);
    const record: SystemCheckpointRecord = {
      id: 'baseline-v0',
      kind: 'baseline',
      label: 'État initial de référence (Baseline v0)',
      trigger: 'system_boot',
      createdAt: new Date().toISOString(),
      scopes,
      fileCount: entries.length,
      files: entries,
    };
    const next = [record, ...this.loadIndex().filter((c) => c.id !== 'baseline-v0')];
    this.saveIndex(next);
    return record;
  }

  listCheckpoints(): Array<Omit<SystemCheckpointRecord, 'files'> & { sampleFiles: string[] }> {
    const records = this.loadIndex();
    return records
      .slice()
      .reverse()
      .map((r) => ({
        id: r.id,
        kind: r.kind,
        label: r.label,
        trigger: r.trigger,
        createdAt: r.createdAt,
        scopes: r.scopes,
        fileCount: r.fileCount,
        sampleFiles: r.files.slice(0, 6).map((f) => f.relPath),
      }));
  }

  getCheckpoint(id: string): SystemCheckpointRecord | null {
    return this.loadIndex().find((c) => c.id === id) ?? null;
  }

  /**
   * Capture un checkpoint avant modification d'un ou plusieurs fichiers précis.
   */
  createFilesCheckpoint(options: {
    absPaths: string[];
    label: string;
    trigger: string;
    kind?: 'auto_preflight' | 'manual' | 'pre_rollback';
  }): SystemCheckpointRecord {
    this.ensureBaseline();
    const id = `cp_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const targets = options.absPaths
      .filter((p) => !isSensitivePath(p.replace(/\\/g, '/')))
      .map((absPath) => {
        const canon = this.toCanonicalRel(absPath);
        return { absPath: path.resolve(absPath), relPath: canon.relPath, zone: canon.zone };
      });
    const entries = this.captureEntries(id, targets);
    const scopes = Array.from(
      new Set(
        entries
          .map((e) => e.zone)
          .filter((z): z is Exclude<CheckpointScope, 'all'> => z !== 'other'),
      ),
    );
    const record: SystemCheckpointRecord = {
      id,
      kind: options.kind ?? 'auto_preflight',
      label: options.label,
      trigger: options.trigger,
      createdAt: new Date().toISOString(),
      scopes: scopes.length > 0 ? scopes : ['config'],
      fileCount: entries.length,
      files: entries,
    };
    const next = this.pruneOldDeltas([...this.loadIndex(), record]);
    this.saveIndex(next);
    return record;
  }

  /**
   * Capture un checkpoint complet sur 1 ou plusieurs zones (brain, ui, engine, config, all).
   */
  createScopeCheckpoint(options: {
    scope: CheckpointScope;
    label: string;
    trigger: string;
    kind?: 'manual' | 'pre_rollback' | 'auto_preflight';
  }): SystemCheckpointRecord {
    this.ensureBaseline();
    const scopes: Array<Exclude<CheckpointScope, 'all'>> =
      options.scope === 'all' ? ['brain', 'ui', 'engine', 'config'] : [options.scope];
    const id = `cp_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const targets = this.collectScopeTargets(scopes);
    const entries = this.captureEntries(id, targets);
    const record: SystemCheckpointRecord = {
      id,
      kind: options.kind ?? 'manual',
      label: options.label,
      trigger: options.trigger,
      createdAt: new Date().toISOString(),
      scopes,
      fileCount: entries.length,
      files: entries,
    };
    const next = this.pruneOldDeltas([...this.loadIndex(), record]);
    this.saveIndex(next);
    return record;
  }

  /**
   * Restaure atomiquement l'état d'un checkpoint donné (en créant d'abord un checkpoint `pre_rollback`
   * sauf pour un auto-rollback interne immédiat).
   */
  rollback(
    checkpointId: string,
    options: { skipPreRollbackSnapshot?: boolean; scopeFilter?: CheckpointScope } = {},
  ): {
    restoredCheckpointId: string;
    restoredFiles: string[];
    removedFiles: string[];
    preRollbackCheckpointId?: string;
  } {
    const target = this.getCheckpoint(checkpointId);
    if (!target) {
      throw new Error(`Checkpoint introuvable : "${checkpointId}".`);
    }

    const scopedEntries =
      options.scopeFilter && options.scopeFilter !== 'all'
        ? target.files.filter((f) => f.zone === options.scopeFilter)
        : target.files;

    let preRollbackCheckpointId: string | undefined;
    if (!options.skipPreRollbackSnapshot && scopedEntries.length > 0) {
      const pre = this.createFilesCheckpoint({
        absPaths: scopedEntries.map((e) => this.resolveAbsFromRel(e.relPath)),
        label: `Sauvegarde avant retour vers ${target.id}`,
        trigger: `pre_rollback:${target.id}`,
        kind: 'pre_rollback',
      });
      preRollbackCheckpointId = pre.id;
    }

    const blobsDir = path.join(this.checkpointsRoot, target.id, 'blobs');
    const restoredFiles: string[] = [];
    const removedFiles: string[] = [];

    for (const entry of scopedEntries) {
      if (isSensitivePath(entry.relPath)) continue;
      const abs = this.resolveAbsFromRel(entry.relPath);
      if (!entry.existed) {
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          fs.unlinkSync(abs);
          removedFiles.push(entry.relPath);
        }
        continue;
      }
      if (!entry.blobName) continue;
      const blobPath = path.join(blobsDir, entry.blobName);
      if (!fs.existsSync(blobPath)) continue;
      const content = fs.readFileSync(blobPath);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      atomicWriteFileSync(abs, content, {
        fileMode: entry.zone === 'config' ? 0o600 : 0o644,
      });
      restoredFiles.push(entry.relPath);
    }

    return {
      restoredCheckpointId: target.id,
      restoredFiles,
      removedFiles,
      preRollbackCheckpointId,
    };
  }

  /**
   * Revient proprement à l'état initial de référence (`baseline-v0`) pour le périmètre demandé,
   * sans jamais toucher aux secrets, conversations, mémoires ni modèles Ollama.
   */
  restoreBaseline(scope: CheckpointScope = 'all'): {
    restoredCheckpointId: string;
    scope: CheckpointScope;
    restoredFiles: string[];
    removedFiles: string[];
    preRollbackCheckpointId?: string;
  } {
    this.ensureBaseline();
    const res = this.rollback('baseline-v0', { scopeFilter: scope });

    // Supprime les skills forgés ajoutés après baseline-v0 si scope inclut config/all
    if (scope === 'all' || scope === 'config') {
      const baseline = this.getCheckpoint('baseline-v0');
      const baselineSet = new Set((baseline?.files ?? []).map((f) => f.relPath));
      const forgedDir = path.join(this.stateDir, 'forged-skills');
      const currentForged = walkFiles(forgedDir, 'forged-skills', (rel) => /\.(md|json)$/i.test(rel));
      for (const rel of currentForged) {
        const canonical = `@state/${rel}`;
        if (!baselineSet.has(canonical)) {
          const abs = path.join(this.stateDir, rel);
          if (fs.existsSync(abs)) {
            fs.unlinkSync(abs);
            res.removedFiles.push(canonical);
          }
        }
      }
    }

    return { ...res, scope };
  }

  /**
   * Garde-fou Anti-Casse ("Self-Healing Preflight Gate") :
   * Valide syntaxe, invariants de sécurité PRO/PERSO, intégrité UI (IDs uniques + JS syntax + els)
   * et compilation TypeScript après une édition sur un fichier critique de BradLePiTt.
   */
  validateModifiedFile(
    absPath: string,
    options: { skipTypecheck?: boolean } = {},
  ): PreflightValidationResult {
    const resolved = path.resolve(absPath);
    const { relPath } = this.toCanonicalRel(resolved);
    const checked: string[] = [];
    const errors: string[] = [];
    const warnings: string[] = [];

    if (!fs.existsSync(resolved)) {
      return { ok: true, checked: ['existence'], errors: [], warnings: [] };
    }

    // 1. Fichiers JSON + YAML (dont brain/core/policies.yaml : invariants PRO/PERSO en dur)
    if (resolved.endsWith('.json')) {
      checked.push('json_syntax');
      try {
        JSON.parse(fs.readFileSync(resolved, 'utf8'));
      } catch (err) {
        errors.push(`JSON invalide dans ${relPath} : ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (resolved.endsWith('.yaml') || resolved.endsWith('.yml')) {
      checked.push('yaml_syntax');
      try {
        const parsed = YAML.parse(fs.readFileSync(resolved, 'utf8')) as Record<string, unknown> | null;
        if (relPath === 'brain/core/policies.yaml' || path.basename(resolved) === 'policies.yaml') {
          checked.push('policy_pro_isolation_invariants');
          const policyErrors = validatePolicyInvariants(parsed, {
            requireDefaultProGeminiBan: relPath === 'brain/core/policies.yaml',
            fileLabel: relPath,
          });
          errors.push(...policyErrors);
        }
      } catch (err) {
        errors.push(`YAML invalide dans ${relPath} : ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 2. UI HTML : zéro ID dupliqué + aucun els.xxx orphelin
    if (relPath === 'ui/index.html') {
      checked.push('ui_html_unique_ids');
      const html = fs.readFileSync(resolved, 'utf8');
      const seenIds = new Set<string>();
      const dups: string[] = [];
      for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
        const id = m[1];
        if (seenIds.has(id)) dups.push(id);
        else seenIds.add(id);
      }
      if (dups.length > 0) {
        errors.push(`IDs HTML dupliqués dans ui/index.html : ${Array.from(new Set(dups)).join(', ')}`);
      }
      const stateJsPath = path.join(this.workspaceRoot, 'ui', 'js', 'state.js');
      if (fs.existsSync(stateJsPath)) {
        checked.push('ui_state_dom_bindings');
        const stateSrc = fs.readFileSync(stateJsPath, 'utf8');
        const missing: string[] = [];
        for (const m of stateSrc.matchAll(/document\.getElementById\(\s*['"]([^'"]+)['"]\s*\)/g)) {
          if (!seenIds.has(m[1])) missing.push(m[1]);
        }
        if (missing.length > 0) {
          errors.push(`IDs référencés par ui/js/state.js introuvables dans ui/index.html : ${missing.slice(0, 8).join(', ')}`);
        }
      }
    }

    // 3. UI JS : syntaxe ES Module réelle (--input-type=module), imports relatifs existants & anti-cycle DFS
    if (relPath.startsWith('ui/') && resolved.endsWith('.js')) {
      checked.push('ui_esm_syntax');
      const src = fs.readFileSync(resolved, 'utf8');
      const syn = spawnSync(process.execPath, ['--check', '--input-type=module'], {
        input: src,
        encoding: 'utf8',
        timeout: 4000,
      });
      if (syn.status !== 0) {
        errors.push(`Erreur de syntaxe ESM dans ${relPath} : ${(syn.stderr || syn.stdout || '').trim().slice(0, 260)}`);
      }

      // Vérifie que chaque import relatif pointe vers un fichier existant et zéro cycle dans ui/js/
      const uiJsDir = path.join(this.workspaceRoot, 'ui', 'js');
      const importRe = /\bimport\s+(?:[\s\S]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;
      for (const im of src.matchAll(importRe)) {
        const impTarget = path.resolve(path.dirname(resolved), im[1]);
        if (!fs.existsSync(impTarget)) {
          errors.push(`Import relatif introuvable dans ${relPath} : "${im[1]}"`);
        }
      }

      if (fs.existsSync(uiJsDir)) {
        checked.push('ui_esm_acyclic');
        const graph = new Map<string, string[]>();
        for (const f of fs.readdirSync(uiJsDir)) {
          if (!f.endsWith('.js')) continue;
          const full = path.join(uiJsDir, f);
          const content = fs.readFileSync(full, 'utf8');
          const deps: string[] = [];
          for (const im of content.matchAll(importRe)) {
            const target = path.resolve(uiJsDir, im[1]);
            if (target.startsWith(uiJsDir + path.sep)) {
              deps.push(path.basename(target));
            }
          }
          graph.set(f, deps);
        }
        const visiting = new Set<string>();
        const visited = new Set<string>();
        const dfs = (node: string, stack: string[]): void => {
          visiting.add(node);
          for (const dep of graph.get(node) ?? []) {
            if (visiting.has(dep)) {
              errors.push(`Cycle d’imports ES détecté dans ui/js : ${[...stack, dep].join(' -> ')}`);
              return;
            }
            if (!visited.has(dep)) dfs(dep, [...stack, dep]);
          }
          visiting.delete(node);
          visited.add(node);
        };
        for (const node of graph.keys()) {
          if (!visited.has(node)) dfs(node, [node]);
        }
      }

      if (relPath === 'ui/js/state.js') {
        const indexPath = path.join(this.workspaceRoot, 'ui', 'index.html');
        if (fs.existsSync(indexPath)) {
          checked.push('ui_state_dom_bindings');
          const html = fs.readFileSync(indexPath, 'utf8');
          const htmlIds = new Set(Array.from(html.matchAll(/\bid="([^"]+)"/g)).map((m) => m[1]));
          const missing: string[] = [];
          for (const m of src.matchAll(/document\.getElementById\(\s*['"]([^'"]+)['"]\s*\)/g)) {
            if (!htmlIds.has(m[1])) missing.push(m[1]);
          }
          if (missing.length > 0) {
            errors.push(`ui/js/state.js référence des IDs absents de ui/index.html : ${missing.slice(0, 8).join(', ')}`);
          }
        }
      }
    }

    // 4. Engine TS : compilation stricte `tsc --noEmit` pour empêcher de casser le moteur
    if (relPath.startsWith('engine/src/') && resolved.endsWith('.ts') && !options.skipTypecheck) {
      const tscBin = path.join(this.workspaceRoot, 'engine', 'node_modules', '.bin', 'tsc');
      const tsconfigPath = path.join(this.workspaceRoot, 'engine', 'tsconfig.json');
      if (fs.existsSync(tscBin) && fs.existsSync(tsconfigPath)) {
        checked.push('engine_tsc_noemit');
        const tc = spawnSync(tscBin, ['--noEmit', '-p', tsconfigPath], {
          cwd: path.join(this.workspaceRoot, 'engine'),
          encoding: 'utf8',
          timeout: 20_000,
        });
        if (tc.status !== 0) {
          errors.push(
            `Échec compilation TypeScript sur ${relPath} : ${(tc.stdout || tc.stderr || '').trim().slice(0, 380)}`,
          );
        }
      } else {
        warnings.push('tsc indisponible : vérification TypeScript sautée.');
      }
    }

    return { ok: errors.length === 0, checked, errors, warnings };
  }
}
