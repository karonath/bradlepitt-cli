import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BradOrchestrator } from '../src/orchestrator.js';
import { createEngineServer } from '../src/server.js';
import { LlmGenerateRequest, LlmProviderAdapter, PolicyError, ProviderId } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

function makeProviders(
  handler: (req: LlmGenerateRequest, callIndex: number) => string,
): Record<ProviderId, LlmProviderAdapter> {
  let idx = 0;
  const scripted: LlmProviderAdapter = {
    id: 'anthropic',
    isLocal: false,
    isConfigured: () => true,
    async generate(req: LlmGenerateRequest) {
      const text = handler(req, ++idx);
      return {
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        text,
        usage: { inputTokens: 90, outputTokens: 45, costUsd: 0.001 },
      };
    },
  };
  const disabled = (id: ProviderId, isLocal = false): LlmProviderAdapter => ({
    id,
    isLocal,
    isConfigured: () => false,
    async generate() {
      throw new Error(`${id} disabled`);
    },
  });
  return {
    'claude-code': disabled('claude-code'),
    bedrock: disabled('bedrock'),
    anthropic: scripted,
    gemini: disabled('gemini'),
    ollama: disabled('ollama', true),
  };
}

describe('Lot 2 — Fabrique d’Agents Dédiés (Agent Forge) & Équipes Sur-Mesure', () => {
  it('forge et persiste un agent dédié via REST & action Brad, avec étanchéité stricte PRO <-> PERSO', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-agent-forge-'));
    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: path.join(tmp, 'state'),
      providers: makeProviders(() => 'Agent prêt.\n<brad_meta>{"next":[]}</brad_meta>'),
    });

    const server = createEngineServer(orch);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1. Crée un agent dédié PRO via POST /api/agents
      const createRes = await fetch(`${baseUrl}/api/agents`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          displayName: 'Architecte FinOps AWS',
          role: 'Optimisation coûts Cloud & architecture',
          systemPrompt: 'Analyse les coûts EC2/RDS/Bedrock et propose des quick wins chiffrés.',
          scope: 'pro',
          toolsAccess: 'readonly',
        }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as { id: string; scope: string };
      assert.equal(created.id, 'architecte-finops-aws');
      assert.equal(created.scope, 'pro');

      // 2. Visible en PRO, INVISIBLE en PERSO (étanchéité stricte)
      const proRoster = (await (await fetch(`${baseUrl}/api/team/roster?mode=pro`)).json()) as {
        customAgents: Array<{ id: string }>;
      };
      const persoRoster = (await (await fetch(`${baseUrl}/api/team/roster?mode=perso`)).json()) as {
        customAgents: Array<{ id: string }>;
      };
      assert.equal(proRoster.customAgents.some((a) => a.id === created.id), true);
      assert.equal(persoRoster.customAgents.some((a) => a.id === created.id), false);

      // 3. Impossible de forger un agent PRO depuis une session PERSO
      const persoSess = orch.createSession('perso');
      await assert.rejects(
        () =>
          orch.executeBradAction(persoSess.id, {
            kind: 'agent_forge',
            params: {
              displayName: 'Espion PRO',
              role: 'Test',
              systemPrompt: 'Test',
              scope: 'pro',
            },
            approved: false,
            autonomous: true,
          }),
        (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_DENIED_SCOPE',
      );

      // 4. Forge un skill, attribue-le à l'agent via agent_update (addSkills/removeSkills) puis supprime
      const proSess = orch.createSession('pro');
      const forged = orch.forgeSkill({
        name: 'finops-checklist',
        description: 'Checklist FinOps AWS',
        scope: 'pro',
        tier: 'tier0_autonomous',
        body: 'Vérifier Reserved Instances, NAT Gateway et idle EBS.',
      });
      const updRes = await orch.executeBradAction(proSess.id, {
        kind: 'agent_update',
        params: {
          agentId: created.id,
          role: 'Lead FinOps & Architecture AWS',
          addSkills: [forged.name, 'ai-dlc'],
        },
        approved: false,
        autonomous: true,
      });
      assert.equal(updRes.summary.ok, true);
      assert.deepEqual(orch.getAgentStore().get(created.id)?.skills, ['finops-checklist', 'ai-dlc']);
      assert.equal(orch.getAgentStore().get(created.id)?.role, 'Lead FinOps & Architecture AWS');

      // Retire un skill via agent_update
      await orch.executeBradAction(proSess.id, {
        kind: 'agent_update',
        params: { agentId: created.id, removeSkills: ['ai-dlc'] },
        approved: false,
        autonomous: true,
      });
      assert.deepEqual(orch.getAgentStore().get(created.id)?.skills, ['finops-checklist']);

      // Suppression de l'agent + du skill forgé via REST
      const delAgent = await fetch(`${baseUrl}/api/agents/${created.id}`, { method: 'DELETE' });
      assert.equal(delAgent.status, 200);
      assert.equal(orch.getAgentStore().get(created.id), undefined);

      const delSkill = await fetch(`${baseUrl}/api/skills/${forged.name}`, { method: 'DELETE' });
      assert.equal(delSkill.status, 200);
      assert.equal(orch.listSkills().some((s) => s.name === forged.name), false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('permet à Brad de créer et mobiliser une équipe dédiée from scratch avec outils Tier 0 réels via team_dispatch', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-custom-team-'));
    const proDir = path.join(tmp, 'pro-ws');
    fs.mkdirSync(proDir, { recursive: true });
    const specFile = path.join(proDir, 'budget.txt');
    fs.writeFileSync(specFile, 'Plafond infrastructure : 18 500 EUR/mois sur eu-central-1.', 'utf8');

    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: path.join(tmp, 'state'),
      filesystemZones: {
        genericRepoRoot: path.join(tmp, 'generic'),
        proRoots: [proDir],
        persoRoots: [path.join(tmp, 'perso-ws')],
      },
      providers: makeProviders((req) => {
        const sys = req.systemPrompt;
        const lastUser = req.messages[req.messages.length - 1]?.content ?? '';
        // 1. Premier appel de Brad : déclenche team_dispatch avec 2 agents dédiés from scratch + sauvegarde
        if (!sys.includes('Tu es l’agent spécialisé') && !lastUser.includes('vient de livrer ses rapports')) {
          return `Je monte une équipe dédiée FinOps + Juriste.\n<brad_meta>{"action":{"kind":"team_dispatch","params":{"task":"Audite le budget infra","saveAgents":true,"agents":[{"displayName":"Analyste FinOps","role":"Vérifie le budget réel dans le workspace","systemPrompt":"Lis budget.txt avant de répondre.","mission":"Lire budget.txt et extraire le plafond","toolsAccess":"readonly"},{"displayName":"Juriste SLA","role":"Évalue les clauses de pénalités","systemPrompt":"Liste 2 clauses SLA clés.","toolsAccess":"none"}]},"reason":"Besoin multi-expertise dédié"}}</brad_meta>`;
        }
        // 2. Sous-agent Analyste FinOps : appelle d'abord file_read sur budget.txt !
        if (sys.includes('Analyste FinOps')) {
          if (!lastUser.includes('18 500 EUR')) {
            return `Je lis le budget.\n<agent_tool>{"kind":"file_read","arg":"budget.txt"}</agent_tool>`;
          }
          return 'Rapport FinOps vérifié : le plafond réel lu dans budget.txt est de 18 500 EUR/mois (eu-central-1).';
        }
        // 3. Sous-agent Juriste SLA
        if (sys.includes('Juriste SLA')) {
          return 'Rapport Juriste SLA : exiger disponibilité 99,95 % et plafond de pénalités à 10 %.';
        }
        // 4. Consolidation finale par Brad (ReAct follow-up)
        return `Synthèse consolidée : budget confirmé à 18 500 EUR/mois (eu-central-1) avec clauses SLA 99,95 %.\n<brad_meta>{"next":[]}</brad_meta>`;
      }),
    });

    const folder = orch.getFolderStore().create({
      name: 'AO Cloud',
      mode: 'pro',
      workspacePath: proDir,
    });
    const session = orch.createSession('pro', undefined, folder.id);

    const turn = await orch.chat({
      sessionId: session.id,
      message: 'Monte une équipe dédiée pour auditer mon budget et mes SLA',
    });

    assert.equal(turn.executedActions.length, 1);
    assert.equal(turn.executedActions[0].kind, 'team_dispatch');
    assert.equal(turn.executedActions[0].ok, true);
    assert.match(turn.reply, /18 500 EUR/);
    assert.match(turn.reply, /99,95 %/);

    // Vérifie que les 2 agents créés from scratch ont été persistés en PRO (et jamais visibles en PERSO)
    const savedPro = orch.getAgentStore().list('pro');
    assert.equal(savedPro.some((a) => a.id === 'analyste-finops'), true);
    assert.equal(savedPro.some((a) => a.id === 'juriste-sla'), true);
    assert.equal(orch.getAgentStore().list('perso').length, 0);

    // Vérifie que le sous-agent FinOps a bien exécuté son outil file_read Tier 0 réel
    const runs = orch.getTeamDispatcher().listRuns(session.id);
    assert.equal(runs.length, 1);
    const finops = runs[0].agents.find((a) => a.archetypeId === 'analyste-finops');
    assert.ok(finops);
    assert.equal(finops.isCustom, true);
    assert.equal((finops.toolCalls ?? []).length, 1);
    assert.equal(finops.toolCalls?.[0].kind, 'file_read');
    assert.equal(finops.toolCalls?.[0].ok, true);
  });
});
