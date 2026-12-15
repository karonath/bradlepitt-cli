import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BradOrchestrator } from '../src/orchestrator.js';
import { createEngineServer } from '../src/server.js';
import { LlmGenerateRequest, LlmProviderAdapter, ProviderId } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

function copyDirRecursive(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirRecursive(srcPath, destPath);
    else fs.copyFileSync(srcPath, destPath);
  }
}

function createMockProviders(
  fn: (req: LlmGenerateRequest) => Promise<string>,
): Record<ProviderId, LlmProviderAdapter> {
  const mk = (id: ProviderId, isLocal: boolean): LlmProviderAdapter => ({
    id,
    isLocal,
    isConfigured: () => id === 'claude-code' || id === 'ollama',
    async generate(req) {
      const text = await fn(req);
      return {
        text,
        provider: id,
        model: req.model,
        usage: { inputTokens: 100, outputTokens: 50 },
      };
    },
  });
  return {
    'claude-code': mk('claude-code', false),
    anthropic: mk('anthropic', false),
    bedrock: mk('bedrock', false),
    gemini: mk('gemini', false),
    ollama: mk('ollama', true),
  };
}

describe('Auto-pilotage complet de Brad & Auto-édition sécurisée (Glass-Box)', () => {
  it('pilote en autonomie Tier 0 : mémoire, épingles, dossier, DLP, mode crise et lecture de fichier', async () => {
    const tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-self-ws-'));
    const brainCopy = path.join(tmpWorkspace, 'brain');
    const stateDir = path.join(tmpWorkspace, 'state');
    copyDirRecursive(SOURCE_BRAIN_ROOT, brainCopy);

    const sampleFile = path.join(tmpWorkspace, 'notes-projet.md');
    fs.writeFileSync(sampleFile, '# Notes\nVersion actuelle : v1.0\n', 'utf8');

    const providers = createMockProviders(async (req) => {
      const last = req.messages[req.messages.length - 1]?.content ?? '';
      if (last.includes('enregistre cette décision en mémoire')) {
        return 'C’est enregistré.<brad_meta>{"action":{"kind":"memory_save","params":{"title":"Choix DB","category":"architecture","content":"PostgreSQL retenu pour la prod","tags":["db","prod"]},"reason":"Sauvegarder décision"}}</brad_meta>';
      }
      if (last.includes('protège le terme ProjetZeta')) {
        return 'Terme ajouté au bouclier DLP.<brad_meta>{"action":{"kind":"dlp_add_term","params":{"term":"ProjetZeta"},"reason":"Protéger nom de code"}}</brad_meta>';
      }
      if (last.includes('lis le fichier notes-projet.md')) {
        return 'Je lis le fichier.<brad_meta>{"action":{"kind":"file_read","params":{"path":"notes-projet.md"},"reason":"Inspecter la version"}}</brad_meta>';
      }
      if (last.includes('Version actuelle : v1.0')) {
        return 'Le fichier indique v1.0 ; je peux passer en v2.0 si tu valides.<brad_meta>{"action":{"kind":"file_edit","params":{"path":"notes-projet.md","target":"Version actuelle : v1.0","replacement":"Version actuelle : v2.0"},"reason":"Mettre à jour la version en v2.0"}}</brad_meta>';
      }
      return 'Modification appliquée proprement.<brad_meta>{"next":[]}</brad_meta>';
    });

    const orch = new BradOrchestrator({
      brainRoot: brainCopy,
      stateDir,
      providers,
    });
    const server = createEngineServer(orch);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const sess = (await (
        await fetch(`${base}/api/sessions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'pro' }),
        })
      ).json()) as { id: string };

      // 1. memory_save autonome Tier 0
      const t1 = (await (
        await fetch(`${base}/api/sessions/${sess.id}/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ message: 'Brad, enregistre cette décision en mémoire' }),
        })
      ).json()) as { executedActions: Array<{ kind: string; ok: boolean }> };
      assert.equal(t1.executedActions.length, 1);
      assert.equal(t1.executedActions[0].kind, 'memory_save');
      assert.equal(t1.executedActions[0].ok, true);
      assert.equal(orch.getMemoryStore().list('pro').length, 1);

      // 2. dlp_add_term autonome Tier 0
      const t2 = (await (
        await fetch(`${base}/api/sessions/${sess.id}/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ message: 'Brad, protège le terme ProjetZeta' }),
        })
      ).json()) as { executedActions: Array<{ kind: string; ok: boolean }> };
      assert.equal(t2.executedActions[0].kind, 'dlp_add_term');
      assert.ok(orch.getDlpShield().getConfig().customTerms.includes('ProjetZeta'));

      // 3. file_read autonome -> puis propose file_edit (Tier 2 validation en mode pas à pas 'ask' avec aperçu diff !)
      orch.setSessionExecutionPolicy(sess.id, 'ask');
      const t3 = (await (
        await fetch(`${base}/api/sessions/${sess.id}/chat`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ message: 'Brad, lis le fichier notes-projet.md et passe-le en v2.0' }),
        })
      ).json()) as {
        reply: string;
        executedActions: Array<{ kind: string }>;
        coachAdvice: { kind: string; payload: { kind: string; preview: string } };
      };
      assert.ok(t3.reply.includes('v1.0'));
      assert.equal(t3.executedActions[0].kind, 'file_read');
      assert.equal(t3.coachAdvice?.kind, 'action_approval');
      assert.equal(t3.coachAdvice?.payload?.kind, 'file_edit');
      assert.ok(t3.coachAdvice.payload.preview.includes('- Version actuelle : v1.0'));
      assert.ok(t3.coachAdvice.payload.preview.includes('+ Version actuelle : v2.0'));

      // 4. file_edit sans approved=true -> 403 POLICY_TIER2_APPROVAL_REQUIRED
      const denied = await fetch(`${base}/api/sessions/${sess.id}/action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'file_edit',
          params: {
            path: 'notes-projet.md',
            target: 'Version actuelle : v1.0',
            replacement: 'Version actuelle : v2.0',
          },
          approved: false,
        }),
      });
      assert.equal(denied.status, 403);
      assert.ok(fs.readFileSync(sampleFile, 'utf8').includes('v1.0'));

      // 5. file_edit avec approved=true -> modifié proprement
      const approved = await fetch(`${base}/api/sessions/${sess.id}/action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'file_edit',
          params: {
            path: 'notes-projet.md',
            target: 'Version actuelle : v1.0',
            replacement: 'Version actuelle : v2.0',
          },
          approved: true,
        }),
      });
      assert.equal(approved.status, 200);
      assert.ok(fs.readFileSync(sampleFile, 'utf8').includes('v2.0'));

      // 6. Auto-modification du propre Cerveau de Brad (brain/core/identity.md) -> rechargement à chaud !
      const idPath = path.join(brainCopy, 'core/identity.md');
      const idBefore = fs.readFileSync(idPath, 'utf8');
      const firstLine = idBefore.split('\n')[0];
      const selfEdit = await fetch(`${base}/api/sessions/${sess.id}/action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'file_edit',
          params: {
            path: 'brain/core/identity.md',
            target: firstLine,
            replacement: `${firstLine}\n<!-- SELF-EDITED-HOT-RELOAD -->`,
          },
          approved: true,
        }),
      });
      assert.equal(selfEdit.status, 200);
      const selfEditJson = (await selfEdit.json()) as { data?: { reloadedBrain?: boolean } };
      assert.equal(selfEditJson.data?.reloadedBrain, true);
      const sysPromptNow = orch.buildSystemPrompt('pro', false).systemPrompt;
      assert.ok(sysPromptNow.includes('SELF-EDITED-HOT-RELOAD'));

      // 7. Blocage dur sur .env / secrets.json même avec approved=true !
      const blockedEnv = await fetch(`${base}/api/sessions/${sess.id}/action`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          kind: 'file_write',
          params: { path: '.env', content: 'HACK=1' },
          approved: true,
        }),
      });
      assert.equal(blockedEnv.status, 403);
    } finally {
      server.close();
    }
  });
});
