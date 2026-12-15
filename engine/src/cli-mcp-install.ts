import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteJsonSync } from './atomic-fs.js';
import { Mode } from './types.js';
import { ResolvedBradPaths } from './user-config.js';

export type McpInstallTarget = 'claude-code' | 'cursor' | 'print';

export interface BradMcpClientEntry {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface InstallBradMcpOptions {
  target: McpInstallTarget;
  mode: Mode;
  paths: ResolvedBradPaths;
  baseUrl?: string;
  serverName?: string;
  /** Surcharge de chemin fichier de config (utile pour les tests) */
  configPathOverride?: string;
  /** Chemin binaire `node` ou `brad` (défaut: process.execPath + dist/src/cli.js) */
  nodeBin?: string;
}

export interface InstallBradMcpResult {
  target: McpInstallTarget;
  serverName: string;
  configPath: string | null;
  written: boolean;
  entry: BradMcpClientEntry;
  snippetJson: string;
}

export function buildBradMcpClientEntry(options: {
  mode: Mode;
  paths: ResolvedBradPaths;
  baseUrl?: string;
  nodeBin?: string;
}): BradMcpClientEntry {
  const cliJs = path.join(options.paths.repoRoot, 'engine', 'dist', 'src', 'cli.js');
  const nodeBin = options.nodeBin ?? process.execPath;
  const env: Record<string, string> = {};
  if (options.paths.isUserHomeMode) {
    env.BRAD_HOME = options.paths.bradHome;
  }
  if (options.baseUrl && options.baseUrl !== 'http://127.0.0.1:4317') {
    env.BRAD_URL = options.baseUrl;
  }
  return {
    command: nodeBin,
    args: [cliJs, 'mcp-serve', '-m', options.mode],
    ...(Object.keys(env).length > 0 ? { env } : {}),
  };
}

export function resolveMcpTargetConfigPath(
  target: Exclude<McpInstallTarget, 'print'>,
  homeDir: string = os.homedir(),
): string {
  if (target === 'cursor') {
    return path.join(homeDir, '.cursor', 'mcp.json');
  }
  return path.join(homeDir, '.claude.json');
}

/**
 * Inscrit proprement BradLePiTt comme serveur MCP Stdio dans Claude Code (~/.claude.json)
 * ou Cursor (~/.cursor/mcp.json), sans jamais écraser les autres serveurs MCP ni les autres clés.
 */
export function installBradMcpClient(options: InstallBradMcpOptions): InstallBradMcpResult {
  const serverName = options.serverName?.trim() || `bradlepitt-${options.mode}`;
  const entry = buildBradMcpClientEntry({
    mode: options.mode,
    paths: options.paths,
    baseUrl: options.baseUrl,
    nodeBin: options.nodeBin,
  });

  const snippetJson = JSON.stringify(
    {
      mcpServers: {
        [serverName]: entry,
      },
    },
    null,
    2,
  );

  if (options.target === 'print') {
    return {
      target: 'print',
      serverName,
      configPath: null,
      written: false,
      entry,
      snippetJson,
    };
  }

  const configPath =
    options.configPathOverride ?? resolveMcpTargetConfigPath(options.target);

  let existing: Record<string, unknown> = {};
  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, 'utf8').trim();
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Le fichier ${configPath} ne contient pas un objet JSON valide.`);
      }
      existing = parsed as Record<string, unknown>;
    }
  }

  const prevServers =
    existing.mcpServers &&
    typeof existing.mcpServers === 'object' &&
    !Array.isArray(existing.mcpServers)
      ? (existing.mcpServers as Record<string, unknown>)
      : {};

  const updated = {
    ...existing,
    mcpServers: {
      ...prevServers,
      [serverName]: entry,
    },
  };

  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  atomicWriteJsonSync(configPath, updated, { fileMode: 0o600 });

  return {
    target: options.target,
    serverName,
    configPath,
    written: true,
    entry,
    snippetJson,
  };
}
