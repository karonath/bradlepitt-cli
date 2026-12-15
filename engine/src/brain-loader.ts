import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';
import {
  AutonomyTier,
  ConnectorScope,
  PolicyConfig,
  SkillDocument,
  SkillSummary,
} from './types.js';
import {
  BradCalibrationConfig,
  loadCalibrationConfig,
  validatePolicyInvariants,
} from './user-config.js';

export interface LoadedBrain {
  identityPrompt: string;
  policy: PolicyConfig;
  policySourcePath?: string;
  calibration?: BradCalibrationConfig | null;
  skills: SkillSummary[];
  teamRosterYaml: string | null;
}

export interface BrainLoaderOptions {
  policiesOverridePath?: string;
  calibrationPath?: string;
  extraSkillsDirs?: string[];
}

interface ParsedFrontmatter {
  meta: Record<string, string>;
  body: string;
}

function unquoteYamlScalar(rawVal: string): string {
  const trimmed = rawVal.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const decoded = JSON.parse(trimmed);
      if (typeof decoded === 'string') return decoded.trim();
    } catch {
      return trimmed.slice(1, -1).trim();
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'").trim();
  }
  return trimmed;
}

function parseFrontmatter(raw: string): ParsedFrontmatter {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) {
    return { meta: {}, body: raw.trim() };
  }
  const meta: Record<string, string> = {};
  try {
    const parsed = YAML.parse(match[1]) as Record<string, unknown> | null;
    if (parsed && typeof parsed === 'object') {
      for (const [k, v] of Object.entries(parsed)) {
        meta[k] = String(v ?? '').trim();
      }
    }
  } catch {
    // Fallback tolérant ligne par ligne (ex. un SKILL.md forgé avec « : » non quoté en français)
    // afin qu'un frontmatter imparfait ne fasse JAMAIS planter le moteur au démarrage.
    for (const line of match[1].split(/\r?\n/)) {
      const idx = line.indexOf(':');
      if (idx > 0) {
        const key = line.slice(0, idx).trim();
        const val = unquoteYamlScalar(line.slice(idx + 1));
        if (key && /^[a-zA-Z0-9_-]+$/.test(key)) {
          meta[key] = val;
        }
      }
    }
  }
  return { meta, body: match[2].trim() };
}

export class BrainLoader {
  private readonly brainRoot: string;
  private readonly policiesOverridePath?: string;
  private readonly calibrationPath?: string;
  private readonly extraSkillsDirs: string[];

  constructor(brainRoot: string, options: BrainLoaderOptions = {}) {
    this.brainRoot = path.resolve(brainRoot);
    this.policiesOverridePath = options.policiesOverridePath
      ? path.resolve(options.policiesOverridePath)
      : undefined;
    this.calibrationPath = options.calibrationPath
      ? path.resolve(options.calibrationPath)
      : undefined;
    this.extraSkillsDirs = (options.extraSkillsDirs ?? []).map((d) => path.resolve(d));
  }

  loadCore(): LoadedBrain {
    const identityPath = path.join(this.brainRoot, 'core', 'identity.md');
    const defaultPoliciesPath = path.join(this.brainRoot, 'core', 'policies.yaml');
    const rosterPath = path.join(this.brainRoot, 'agents', 'team-roster.yaml');

    const identityPrompt = fs.readFileSync(identityPath, 'utf8').trim();
    let policySourcePath = defaultPoliciesPath;
    let policy: PolicyConfig;

    if (this.policiesOverridePath && fs.existsSync(this.policiesOverridePath)) {
      const candidate = YAML.parse(
        fs.readFileSync(this.policiesOverridePath, 'utf8'),
      ) as PolicyConfig;
      const errors = validatePolicyInvariants(candidate, {
        fileLabel: this.policiesOverridePath,
      });
      if (errors.length > 0) {
        throw new Error(
          `Fichier policies.yaml utilisateur invalide (${this.policiesOverridePath}) :\n- ${errors.join('\n- ')}`,
        );
      }
      policy = candidate;
      policySourcePath = this.policiesOverridePath;
    } else {
      policy = YAML.parse(
        fs.readFileSync(defaultPoliciesPath, 'utf8'),
      ) as PolicyConfig;
    }

    const calibration = loadCalibrationConfig(this.calibrationPath);
    const coreSkills = this.discoverSkills(path.join(this.brainRoot, 'skills'));
    const skillByName = new Map<string, SkillSummary>(coreSkills.map((s) => [s.name, s]));
    for (const extraDir of this.extraSkillsDirs) {
      for (const s of this.discoverSkills(extraDir)) {
        if (!skillByName.has(s.name)) skillByName.set(s.name, s);
      }
    }
    const skills = Array.from(skillByName.values()).sort((a, b) => a.name.localeCompare(b.name));
    const teamRosterYaml = fs.existsSync(rosterPath)
      ? fs.readFileSync(rosterPath, 'utf8')
      : null;

    return { identityPrompt, policy, policySourcePath, calibration, skills, teamRosterYaml };
  }

  /**
   * Découvre les Skills en mode Progressive Disclosure :
   * ne garde en mémoire que les métadonnées (nom, description, scope, tier).
   */
  discoverSkills(skillsDir: string): SkillSummary[] {
    if (!fs.existsSync(skillsDir)) {
      return [];
    }

    const entries = fs.readdirSync(skillsDir, { withFileTypes: true });
    const summaries: SkillSummary[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const skillFile = path.join(skillsDir, entry.name, 'SKILL.md');
      if (!fs.existsSync(skillFile)) continue;

      const raw = fs.readFileSync(skillFile, 'utf8');
      const { meta } = parseFrontmatter(raw);

      summaries.push({
        name: meta.name || entry.name,
        description: meta.description || '(sans description)',
        scope: (meta.scope as ConnectorScope) || 'common',
        tier: (meta.tier as AutonomyTier) || 'tier1_batch_approval',
        filePath: skillFile,
      });
    }

    return summaries.sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Charge le contenu complet d'un Skill uniquement à la demande.
   */
  loadSkillContent(
    skillName: string,
    extraSkillsDirs?: string | string[],
  ): SkillDocument | null {
    const dirs = [path.join(this.brainRoot, 'skills')];
    const extras = Array.isArray(extraSkillsDirs)
      ? extraSkillsDirs
      : extraSkillsDirs
        ? [extraSkillsDirs]
        : [];
    for (const ex of extras) {
      if (ex) dirs.unshift(ex);
    }

    for (const dir of dirs) {
      const candidates = this.discoverSkills(dir);
      const found = candidates.find((s) => s.name === skillName);
      if (found) {
        const raw = fs.readFileSync(found.filePath, 'utf8');
        const { body } = parseFrontmatter(raw);
        return { ...found, body };
      }
    }
    return null;
  }

  /**
   * Lit le profil d'un coffre privé (strictement isolé par mode) si configuré.
   */
  loadVaultProfile(vaultRoot?: string): string | null {
    if (!vaultRoot) return null;
    const profilePath = path.join(path.resolve(vaultRoot), 'profile.md');
    if (!fs.existsSync(profilePath)) return null;
    return fs.readFileSync(profilePath, 'utf8').trim();
  }
}
