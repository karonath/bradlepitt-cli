import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJsonSync } from './atomic-fs.js';
import { FeatureFlags } from './types.js';

export const DEFAULT_FEATURE_FLAGS: FeatureFlags = {
  meetingMode: true,
  terminalAccess: true,
  webSearch: true,
  fileEditing: true,
  mcpConnectors: true,
  hybridMemory: true,
  teamAgents: true,
  dlpShield: true,
  knowledgeHub: true,
};

export class FeatureFlagsStore {
  private readonly filePath?: string;
  private flags: FeatureFlags = { ...DEFAULT_FEATURE_FLAGS };

  constructor(stateDir?: string) {
    if (stateDir) {
      this.filePath = path.join(path.resolve(stateDir), 'features.json');
      this.load();
    }
  }

  getAll(): FeatureFlags {
    return { ...this.flags };
  }

  isEnabled(key: keyof FeatureFlags): boolean {
    return Boolean(this.flags[key]);
  }

  update(patch: Partial<FeatureFlags>): FeatureFlags {
    const keys = Object.keys(DEFAULT_FEATURE_FLAGS) as Array<keyof FeatureFlags>;
    for (const k of keys) {
      if (typeof patch[k] === 'boolean') {
        this.flags[k] = patch[k]!;
      }
    }
    this.persist();
    return this.getAll();
  }

  reload(): void {
    this.flags = { ...DEFAULT_FEATURE_FLAGS };
    this.load();
  }

  private load(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<FeatureFlags>;
      this.flags = {
        ...DEFAULT_FEATURE_FLAGS,
        ...(typeof raw.meetingMode === 'boolean' ? { meetingMode: raw.meetingMode } : {}),
        ...(typeof raw.terminalAccess === 'boolean' ? { terminalAccess: raw.terminalAccess } : {}),
        ...(typeof raw.webSearch === 'boolean' ? { webSearch: raw.webSearch } : {}),
        ...(typeof raw.fileEditing === 'boolean' ? { fileEditing: raw.fileEditing } : {}),
        ...(typeof raw.mcpConnectors === 'boolean' ? { mcpConnectors: raw.mcpConnectors } : {}),
        ...(typeof raw.hybridMemory === 'boolean' ? { hybridMemory: raw.hybridMemory } : {}),
        ...(typeof raw.teamAgents === 'boolean' ? { teamAgents: raw.teamAgents } : {}),
        ...(typeof raw.dlpShield === 'boolean' ? { dlpShield: raw.dlpShield } : {}),
        ...(typeof raw.knowledgeHub === 'boolean' ? { knowledgeHub: raw.knowledgeHub } : {}),
      };
    } catch {
      this.flags = { ...DEFAULT_FEATURE_FLAGS };
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    atomicWriteJsonSync(this.filePath, this.flags);
  }
}
