import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { buildFolderFullPath, findFolderByPathOrId } from './cli-chat.js';
import { FolderRecord, Mode } from './types.js';

export interface BradMcpServerOptions {
  baseUrl: string;
  mode: Mode;
  authToken?: string;
  brainRoot?: string;
  fetchImpl?: typeof fetch;
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

const MCP_TOOLS = [
  {
    name: 'brad_memory_search',
    description:
      'Recherche sémantique & BM25 dans la Mémoire Hybride locale souveraine de BradLePiTt (strictement verrouillée au mode actif).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Requête de recherche.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'brad_memory_save',
    description:
      'Enregistre une décision, solution vérifiée, architecture ou REX dans la Mémoire Hybride locale de BradLePiTt.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Titre court de la fiche.' },
        content: { type: 'string', description: 'Contenu Markdown structuré.' },
        category: {
          type: 'string',
          enum: ['decision', 'architecture', 'rex', 'process', 'fact', 'solution'],
        },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['title', 'content'],
    },
  },
  {
    name: 'brad_folders_list',
    description:
      'Liste l’arbre des dossiers et sous-dossiers projets hiérarchiques de BradLePiTt (mode verrouillé actif) avec leurs briefs, workspaces liés et épingles.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'brad_tool_run',
    description:
      'Exécute un micro-outil BradLePiTt déjà signé SHA-256 dans la sandbox Seatbelt (zéro réseau, optionnellement avec un fichier lecture seule BRAD_INPUT_FILE).',
    inputSchema: {
      type: 'object',
      properties: {
        toolId: { type: 'string', description: 'ID exact du micro-outil signé.' },
        input: { type: 'object', description: 'Entrée JSON passée sur stdin.' },
        inputFile: {
          type: 'string',
          description: 'Chemin fichier local optionnel monté en lecture seule via BRAD_INPUT_FILE.',
        },
      },
      required: ['toolId'],
    },
  },
  {
    name: 'brad_ask',
    description:
      'Interroge BradLePiTt dans son mode verrouillé (PRO ou PERSO) sous PolicyGate, DLP réversible et contexte hiérarchique de dossier. IMPORTANT : restitue la réponse de BradLePiTt VERBATIM à l’utilisateur sans lisser son sarcasme, son anti-complaisance ni son bloc Faille / Contre-argument.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Question, idée ou diff à faire challenger par Brad.' },
        depth: { type: 'string', enum: ['express', 'balanced', 'deep'] },
        folderPath: {
          type: 'string',
          description: 'Chemin de dossier hiérarchique optionnel (ex. "Acme / Cloud / API") pour hériter briefs, pins et sessions sœurs.',
        },
        folderId: {
          type: 'string',
          description: 'ID exact de dossier optionnel (alternatif à folderPath).',
        },
        sessionId: {
          type: 'string',
          description: 'ID de session existante à poursuivre (évite de créer une session neuve à chaque appel).',
        },
        verbatim: {
          type: 'boolean',
          description: 'Demande à l’agent hôte d’afficher la réponse verbatim (défaut: true).',
        },
      },
      required: ['prompt'],
    },
  },
];

const MCP_PROMPTS = [
  {
    name: 'brad-challenge',
    description:
      'Active la posture BradLePiTt (sarcasme d’ouverture calibré, anti-complaisance radicale, auto-challenge) pour démonter une idée, un plan ou une architecture.',
    arguments: [
      {
        name: 'subject',
        description: 'Idée, design ou décision à challenger.',
        required: true,
      },
    ],
  },
  {
    name: 'brad-review',
    description:
      'Active la posture BradLePiTt pour une revue de code / architecture senior sans complaisance avec preuve et bloc Faille / Contre-argument.',
    arguments: [
      {
        name: 'focus',
        description: 'Périmètre ou risque principal à auditer (optionnel).',
        required: false,
      },
    ],
  },
];

function loadBradIdentityDna(brainRoot?: string): string {
  if (brainRoot) {
    const idPath = path.join(path.resolve(brainRoot), 'core', 'identity.md');
    if (fs.existsSync(idPath)) {
      try {
        return fs.readFileSync(idPath, 'utf8').trim();
      } catch {
        // Fallback compact ci-dessous
      }
    }
  }
  return [
    'Tu adoptes la posture BradLePiTt :',
    '- Ouvre par 1 pique sarcastique courte, sèche et intelligente (coupée si crise ou livrable externe).',
    '- Anti-complaisance radicale : ne valide jamais une idée fragile par réflexe ; démonte les failles concrètes et propose plus solide.',
    '- Ajoute un bloc court « Faille / Contre-argument » qui challenge ta propre recommandation sur toute décision structurante.',
    '- Épistémologie stricte : distingue faits vérifiés, hypothèses et inconnues.',
  ].join('\n');
}

async function callBradApi(
  baseUrl: string,
  route: string,
  init: RequestInit = {},
  authToken?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<Record<string, unknown>> {
  const res = await fetchImpl(`${baseUrl}${route}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(authToken ? { authorization: `Bearer ${authToken}` } : {}),
      ...(init.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(String(data.error || `HTTP ${res.status} sur ${route}`));
  }
  return data;
}

/**
 * Gestionnaire JSON-RPC 2.0 MCP pur (exporté pour les tests unitaires et utilisé par Stdio).
 */
export function createBradMcpRequestHandler(options: BradMcpServerOptions) {
  const baseUrl = options.baseUrl.replace(/\/$/, '');
  const mode = options.mode;
  const authToken = options.authToken?.trim() || undefined;
  const fetchImpl = options.fetchImpl ?? fetch;

  return async (req: JsonRpcRequest): Promise<Record<string, unknown> | null> => {
    const id = req.id;
    const method = req.method ?? '';

    // Notifications JSON-RPC (sans id)
    if (id === undefined) {
      return null;
    }

    try {
      if (method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {}, prompts: {} },
            serverInfo: {
              name: `bradlepitt-mcp-${mode}`,
              version: '0.3.0',
            },
          },
        };
      }

      if (method === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: { tools: MCP_TOOLS },
        };
      }

      if (method === 'prompts/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: { prompts: MCP_PROMPTS },
        };
      }

      if (method === 'prompts/get') {
        const params = req.params ?? {};
        const name = String(params.name ?? '').trim();
        const args =
          params.arguments && typeof params.arguments === 'object'
            ? (params.arguments as Record<string, unknown>)
            : {};
        const dna = loadBradIdentityDna(options.brainRoot);

        if (name === 'brad-challenge') {
          const subject = String(args.subject ?? 'le sujet proposé').trim();
          return {
            jsonrpc: '2.0',
            id,
            result: {
              description: 'Challenge anti-complaisant BradLePiTt',
              messages: [
                {
                  role: 'user',
                  content: {
                    type: 'text',
                    text: `${dna}\n\n---\nChallenge sans pitié ce sujet, expose les angles morts, propose une alternative plus solide et termine par un bloc « Faille / Contre-argument » :\n\n${subject}`,
                  },
                },
              ],
            },
          };
        }

        if (name === 'brad-review') {
          const focus = String(args.focus ?? 'architecture, sécurité, simplicité et maintenabilité').trim();
          return {
            jsonrpc: '2.0',
            id,
            result: {
              description: 'Revue senior anti-complaisante BradLePiTt',
              messages: [
                {
                  role: 'user',
                  content: {
                    type: 'text',
                    text: `${dna}\n\n---\nFais une revue senior directe (zéro blabla, faits vérifiés d'abord) centrée sur : ${focus}.`,
                  },
                },
              ],
            },
          };
        }

        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: `Prompt MCP inconnu : "${name}"` },
        };
      }

      if (method === 'tools/call') {
        const params = req.params ?? {};
        const name = String(params.name ?? '').trim();
        const args =
          params.arguments && typeof params.arguments === 'object'
            ? (params.arguments as Record<string, unknown>)
            : {};

        let textOut = '';
        if (name === 'brad_memory_search') {
          const q = String(args.query ?? '').trim();
          const data = await callBradApi(
            baseUrl,
            `/api/memory?mode=${encodeURIComponent(mode)}&q=${encodeURIComponent(q)}`,
            {},
            authToken,
            fetchImpl,
          );
          const notes = Array.isArray(data.notes) ? data.notes : [];
          textOut = JSON.stringify({ mode, count: notes.length, notes: notes.slice(0, 10) }, null, 2);
        } else if (name === 'brad_memory_save') {
          const data = await callBradApi(
            baseUrl,
            '/api/memory',
            {
              method: 'POST',
              body: JSON.stringify({
                mode,
                title: String(args.title ?? ''),
                content: String(args.content ?? ''),
                category: typeof args.category === 'string' ? args.category : 'decision',
                tags: Array.isArray(args.tags) ? args.tags : ['mcp'],
              }),
            },
            authToken,
            fetchImpl,
          );
          textOut = JSON.stringify(data, null, 2);
        } else if (name === 'brad_folders_list') {
          const data = await callBradApi(
            baseUrl,
            `/api/folders?mode=${encodeURIComponent(mode)}`,
            {},
            authToken,
            fetchImpl,
          );
          const folders = Array.isArray(data.folders) ? (data.folders as FolderRecord[]) : [];
          const active = folders.filter((f) => !f.archived);
          const summary = active.map((f) => ({
            id: f.id,
            path: buildFolderFullPath(f, active),
            mode: f.mode,
            brief: f.brief || '',
            workspacePath: f.workspacePath || null,
            pinsCount: f.pins?.length ?? 0,
          }));
          textOut = JSON.stringify({ mode, count: summary.length, folders: summary }, null, 2);
        } else if (name === 'brad_tool_run') {
          const toolId = String(args.toolId ?? '').trim();
          if (!toolId) throw new Error('toolId requis.');
          const data = await callBradApi(
            baseUrl,
            `/api/tools/${encodeURIComponent(toolId)}/run`,
            {
              method: 'POST',
              body: JSON.stringify({
                mode,
                input: args.input ?? {},
                ...(typeof args.inputFile === 'string' && args.inputFile.trim()
                  ? { inputFile: args.inputFile.trim() }
                  : {}),
              }),
            },
            authToken,
            fetchImpl,
          );
          textOut = JSON.stringify(data, null, 2);
        } else if (name === 'brad_ask') {
          const prompt = String(args.prompt ?? '').trim();
          if (!prompt) throw new Error('prompt requis.');
          const depth =
            args.depth === 'express' || args.depth === 'deep' ? args.depth : 'balanced';
          const verbatim = args.verbatim !== false;

          let folderId = typeof args.folderId === 'string' ? args.folderId.trim() : '';
          let folderLabel = '';
          if (!folderId && typeof args.folderPath === 'string' && args.folderPath.trim()) {
            const fData = await callBradApi(
              baseUrl,
              `/api/folders?mode=${encodeURIComponent(mode)}`,
              {},
              authToken,
              fetchImpl,
            );
            const folders = Array.isArray(fData.folders) ? (fData.folders as FolderRecord[]) : [];
            const match = findFolderByPathOrId(folders, mode, args.folderPath);
            if (!match) {
              throw new Error(
                `Dossier introuvable en mode ${mode.toUpperCase()} : "${args.folderPath}". Utilise brad_folders_list pour voir l'arbre existant.`,
              );
            }
            folderId = match.id;
            folderLabel = buildFolderFullPath(match, folders);
          }

          let sessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
          if (!sessionId) {
            const sess = await callBradApi(
              baseUrl,
              '/api/sessions',
              {
                method: 'POST',
                body: JSON.stringify({
                  mode,
                  ...(folderId ? { folderId } : {}),
                }),
              },
              authToken,
              fetchImpl,
            );
            sessionId = String(sess.id ?? '');
          }

          const res = await callBradApi(
            baseUrl,
            `/api/sessions/${encodeURIComponent(sessionId)}/chat`,
            {
              method: 'POST',
              body: JSON.stringify({ message: prompt, depth }),
            },
            authToken,
            fetchImpl,
          );
          const reply = String(res.reply ?? '');
          const headerTag = `[BradLePiTt · ${mode.toUpperCase()}${folderLabel ? ` · ${folderLabel}` : ''}${verbatim ? ' · RESTITUER VERBATIM SANS ÉDULCORER LE TON' : ''}]`;
          textOut = `${headerTag}\n\n${reply}\n\n_(sessionId: ${sessionId})_`;
        } else {
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Outil MCP inconnu : "${name}"` },
          };
        }

        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: textOut }],
          },
        };
      }

      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Méthode MCP non supportée : "${method}"` },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [
            {
              type: 'text',
              text: err instanceof Error ? err.message : String(err),
            },
          ],
        },
      };
    }
  };
}

/**
 * Serveur MCP Stdio JSON-RPC 2.0 exposant les capacités souveraines de BradLePiTt
 * (Mémoire Hybride, Dossiers hiérarchiques, Tool-Forge signé SHA-256, Orchestrateur + Prompts Brad)
 * à Claude Code, Cursor ou tout client MCP compatible.
 */
export function startBradMcpStdioServer(options: BradMcpServerOptions): void {
  const handleRequest = createBradMcpRequestHandler(options);

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed) as JsonRpcRequest;
      void handleRequest(parsed).then((resp) => {
        if (resp) {
          process.stdout.write(`${JSON.stringify(resp)}\n`);
        }
      });
    } catch {
      // Ignore ligne non-JSON
    }
  });
}
