import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseBradResponseMeta } from '../src/context-coach.js';
import { BradOrchestrator } from '../src/orchestrator.js';
import { classifyTaskTier } from '../src/smart-router.js';
import {
  LlmGenerateRequest,
  LlmGenerateResponse,
  LlmProviderAdapter,
  ProviderId,
} from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

function makeMockProvider(
  id: ProviderId,
  configured: boolean,
  onCall: (req: LlmGenerateRequest) => string,
): LlmProviderAdapter {
  return {
    id,
    isLocal: id === 'ollama',
    isConfigured: () => configured,
    async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
      return {
        text: onCall(req),
        model: req.model,
        provider: id,
        usage: { inputTokens: 400, outputTokens: 120 },
      };
    },
  };
}

describe('Contexte Vivant, Next Steps & Autocritique Modèle', () => {
  it('parse <brad_meta> proprement et ne laisse jamais fuiter de JSON brut', () => {
    const raw = [
      'Voici ma réponse courte et directe.',
      '',
      '<brad_meta>{"next":[{"label":"Chiffrer le ROI","prompt":"Calcule le ROI sur 12 mois","depth":"deep"},{"label":"Rédiger le mail","prompt":"Rédige le mail pro","depth":"express"}],"escalate":"Sujet stratégique dense, Opus serait plus pertinent.","pin":{"text":"Budget plafond validé à 50k€","kind":"constraint"}}</brad_meta>',
    ].join('\n');

    const parsed = parseBradResponseMeta(raw);
    assert.equal(parsed.cleanReply, 'Voici ma réponse courte et directe.');
    assert.ok(!parsed.cleanReply.includes('<brad_meta>'));
    assert.equal(parsed.nextSteps.length, 2);
    assert.equal(parsed.nextSteps[0].label, 'Chiffrer le ROI');
    assert.equal(parsed.nextSteps[0].recommendedDepth, 'deep');
    assert.equal(parsed.modelEscalationReason, 'Sujet stratégique dense, Opus serait plus pertinent.');
    assert.deepEqual(parsed.suggestedPin, {
      text: 'Budget plafond validé à 50k€',
      kind: 'constraint',
    });

    // Cas dégradé : balise non fermée ou JSON cassé -> jamais de fuite dans cleanReply
    const broken = 'Réponse propre.\n<brad_meta>{"next":[{broken';
    const parsedBroken = parseBradResponseMeta(broken);
    assert.equal(parsedBroken.cleanReply, 'Réponse propre.');
    assert.equal(parsedBroken.nextSteps.length, 0);
  });

  it('couple le degré de traitement (Express / Approfondi) au routage Auto', () => {
    assert.equal(
      classifyTaskTier({ message: 'Analyse cette question', depth: 'express' }).tier,
      'fast',
    );
    assert.equal(
      classifyTaskTier({ message: 'Donne moi un avis rapide', depth: 'deep' }).tier,
      'deep',
    );
    assert.equal(
      classifyTaskTier({ message: 'Regarde', depth: 'express', hasImages: true }).tier,
      'vision',
    );
  });

  it('assemble le prompt système dans un ordre cache-friendly (Identité -> Skills -> Pins/Résumé)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-ctx-cache-'));
    const orch = new BradOrchestrator({ brainRoot: BRAIN_ROOT, stateDir: tmp });
    const { systemPrompt } = orch.buildSystemPrompt('pro', false, ['ai-dlc'], {
      depth: 'balanced',
      pins: [
        {
          id: 'pin_1',
          text: 'Architecture 100 % stateless',
          kind: 'constraint',
          createdAt: new Date().toISOString(),
        },
      ],
      compactedSummary: '- Décision : déploiement sur eu-central-1',
    });

    const idxIdentity = systemPrompt.indexOf('BradLePiTt');
    const idxSkill = systemPrompt.indexOf('Compétence activée : ai-dlc');
    const idxPins = systemPrompt.indexOf('Épingles de session');
    const idxCompacted = systemPrompt.indexOf('Mémoire compactée');

    assert.ok(idxIdentity >= 0 && idxSkill > idxIdentity);
    assert.ok(idxPins > idxSkill, 'Les Pins dynamiques doivent venir APRÈS les blocs statiques/skills');
    assert.ok(idxCompacted > idxPins, 'Le résumé compacté doit venir en queue dynamique');
  });

  it('compacte chirurgicalement en gardant les Pins + derniers tours et isole le Handover PRO <-> PERSO', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-ctx-handover-'));
    const calls: LlmGenerateRequest[] = [];
    const mock = makeMockProvider('claude-code', true, (req) => {
      calls.push(req);
      if (req.systemPrompt.includes('compresseur de contexte')) {
        return '- Décision : cible TypeScript\n- Contrainte : zéro donnée sensible';
      }
      if (req.systemPrompt.includes('brief de reprise')) {
        return '- Objectif : finaliser le socle\n- Prochaine action : tests';
      }
      return 'Réponse synthétique. ' + 'détail '.repeat(80);
    });

    const providers: Record<ProviderId, LlmProviderAdapter> = {
      'claude-code': mock,
      anthropic: makeMockProvider('anthropic', false, () => ''),
      bedrock: makeMockProvider('bedrock', false, () => ''),
      gemini: makeMockProvider('gemini', true, () => 'NEVER_IN_PRO'),
      ollama: makeMockProvider('ollama', false, () => ''),
    };

    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: tmp,
      providers,
    });

    const proSess = orch.createSession('pro');
    orch.addPin(proSess.id, 'Client fictif Alpha — contrainte confidentialité stricte', 'constraint');

    await orch.chat({ sessionId: proSess.id, message: 'Premier échange très détaillé '.repeat(25) });
    await orch.chat({ sessionId: proSess.id, message: 'Deuxième échange très détaillé '.repeat(25) });
    await orch.chat({ sessionId: proSess.id, message: 'Troisième échange à garder intact' });

    const compacted = await orch.compactSession(proSess.id);
    assert.ok(compacted.compactedMessages >= 4);
    assert.ok(compacted.afterTokens < compacted.beforeTokens);
    assert.equal(compacted.context.pins.length, 1, 'Les Pins doivent survivre au compactage');

    // Handover dans le MÊME mode (PRO -> PRO) : transfère Pins + brief
    const sameModeHo = await orch.handoverToNewSession(proSess.id, {
      targetMode: 'pro',
      carryContext: true,
    });
    assert.equal(sameModeHo.carriedContext, true);
    assert.equal(sameModeHo.carriedPinsCount, 1);
    assert.ok(sameModeHo.handoverBrief && sameModeHo.handoverBrief.length > 0);
    assert.equal(sameModeHo.newSession.mode, 'pro');

    // RÈGLE DE SÉCURITÉ STRICTE : Handover PRO -> PERSO ne transfère JAMAIS aucun Pin ni brief
    const crossModeHo = await orch.handoverToNewSession(proSess.id, {
      targetMode: 'perso',
      carryContext: true, // même si demandé à true, doit être forcé à false !
    });
    assert.equal(crossModeHo.newSession.mode, 'perso');
    assert.equal(crossModeHo.carriedContext, false);
    assert.equal(crossModeHo.carriedPinsCount, 0);
    assert.equal(crossModeHo.handoverBrief, null);
    assert.equal(crossModeHo.context.pins.length, 0);
  });

  it('autocritique de modèle en PRO propose Opus/Sonnet (JAMAIS Gemini) et supporte retryLastTurn', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-coach-escalate-'));
    const modelsCalled: string[] = [];

    const mockClaude = makeMockProvider('claude-code', true, (req) => {
      modelsCalled.push(`${req.model}`);
      if (req.model === 'haiku') {
        return 'Réponse rapide.\n<brad_meta>{"next":[{"label":"Creuser","prompt":"Creuse"}],"escalate":"Ce sujet mérite Opus pour les arbitrages."}</brad_meta>';
      }
      return 'Analyse poussée en Opus.\n<brad_meta>{"next":[{"label":"Valider le plan","prompt":"Valide"}]}</brad_meta>';
    });

    const providers: Record<ProviderId, LlmProviderAdapter> = {
      'claude-code': mockClaude,
      anthropic: makeMockProvider('anthropic', false, () => ''),
      bedrock: makeMockProvider('bedrock', false, () => ''),
      gemini: makeMockProvider('gemini', true, () => 'FORBIDDEN_GEMINI'),
      ollama: makeMockProvider('ollama', false, () => ''),
    };

    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: tmp,
      providers,
    });

    const sess = orch.createSession('pro');
    const first = await orch.chat({
      sessionId: sess.id,
      message: 'Un avis rapide',
      depth: 'express',
    });

    assert.equal(first.model, 'haiku');
    assert.equal(first.coachAdvice?.kind, 'escalate_model');
    const suggested = first.coachAdvice?.payload?.target as { provider: string; model: string };
    assert.equal(suggested.provider, 'claude-code');
    assert.equal(suggested.model, 'opus');
    assert.notEqual(suggested.provider, 'gemini');

    // Relance du même tour en Opus sans dupliquer le message utilisateur
    const retried = await orch.chat({
      sessionId: sess.id,
      message: '',
      retryLastTurn: true,
      preferredTarget: { provider: 'claude-code', model: 'opus' },
      depth: 'deep',
    });

    assert.equal(retried.model, 'opus');
    assert.equal(retried.reply, 'Analyse poussée en Opus.');
    const stored = orch.getSession(sess.id)!;
    assert.equal(stored.messages.length, 2, 'retryLastTurn ne doit pas dupliquer le tour utilisateur');
  });
});
