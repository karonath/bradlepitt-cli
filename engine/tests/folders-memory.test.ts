import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BradOrchestrator } from '../src/orchestrator.js';
import {
  LlmGenerateRequest,
  LlmGenerateResponse,
  LlmProviderAdapter,
  PolicyError,
  ProviderId,
} from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

function makeMockProviders(captured: LlmGenerateRequest[]): Record<ProviderId, LlmProviderAdapter> {
  const claude: LlmProviderAdapter = {
    id: 'claude-code',
    isLocal: false,
    isConfigured: () => true,
    async generate(req: LlmGenerateRequest): Promise<LlmGenerateResponse> {
      captured.push(req);
      if (req.systemPrompt.includes('capitalises une session')) {
        return {
          text: '- Décision : déploiement eu-central-1 validé\n- Contrainte : marge cible 34 %',
          model: req.model,
          provider: 'claude-code',
          usage: { inputTokens: 200, outputTokens: 60 },
        };
      }
      return {
        text: 'Réponse alignée avec le contexte projet et la mémoire.',
        model: req.model,
        provider: 'claude-code',
        usage: { inputTokens: 350, outputTokens: 70 },
      };
    },
  };
  return {
    'claude-code': claude,
    anthropic: { ...claude, id: 'anthropic', isConfigured: () => false },
    bedrock: { ...claude, id: 'bedrock', isConfigured: () => false },
    gemini: { ...claude, id: 'gemini', isConfigured: () => false },
    ollama: { ...claude, id: 'ollama', isLocal: true, isConfigured: () => false },
  };
}

describe('Étape 3 — Dossiers hiérarchiques, Mémoire Hybride Vectorielle, Suppression en Cascade & Skill Forge', () => {
  it('applique l’étanchéité PRO/PERSO sur les dossiers, propage le contexte en cascade et rappelle les fiches vectorielles', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-folders-mem-'));
    const captured: LlmGenerateRequest[] = [];
    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: tmp,
      providers: makeMockProviders(captured),
    });

    // 1. Dossier PRO + Sous-dossier PRO
    const rootPro = orch.getFolderStore().create({
      name: 'Offre Alpha',
      mode: 'pro',
      brief: 'Projet transformation cloud budget 120k€.',
    });
    orch.getFolderStore().addPin(rootPro.id, 'Hébergement strict en UE', 'constraint');

    const subPro = orch.getFolderStore().create({
      name: '01 - Analyse CCTP',
      mode: 'pro',
      parentId: rootPro.id,
      brief: 'Extraction des exigences et risques.',
    });

    // Impossible de créer un sous-dossier PERSO dans un dossier PRO !
    assert.throws(
      () =>
        orch.getFolderStore().create({
          name: 'Fuite',
          mode: 'perso',
          parentId: rootPro.id,
        }),
      (err: unknown) => err instanceof PolicyError && err.code === 'POLICY_SESSION_MODE_LOCKED',
    );

    // 2. Session 1 dans 01 - Analyse -> capitalisée + promue au dossier
    const s1 = orch.createSession('pro', undefined, subPro.id);
    await orch.chat({ sessionId: s1.id, message: 'Analyse les exigences de souveraineté' });
    const cap = await orch.capitalizeSession(s1.id, {
      title: 'Exigences souveraineté Alpha',
      category: 'decision',
      tags: ['souverainete', 'eu-central-1'],
      promoteToFolder: true,
    });
    assert.equal(cap.promotedPin, true);
    assert.equal(orch.getMemoryStore().getStats('pro').indexedVectors, 1);
    assert.equal(orch.getMemoryStore().getStats('perso').notesCount, 0);

    // 3. Sous-dossier frère 02 - Architecture -> session 2 hérite du parent + voit s1 + rappelle la fiche vectorielle (même avec variante morphologique "facturation/souverain")
    const sub2 = orch.getFolderStore().create({
      name: '02 - Architecture',
      mode: 'pro',
      parentId: rootPro.id,
    });
    const s2 = orch.createSession('pro', undefined, sub2.id);
    captured.length = 0;

    const turn2 = await orch.chat({
      sessionId: s2.id,
      message: 'Propose une architecture souveraine compatible avec nos exigences',
    });

    assert.ok(turn2.recalledMemories.length >= 1, 'Doit rappeler la fiche PRO via l’index hybride BM25/Vecteurs');
    const sysPrompt = captured[0].systemPrompt;
    assert.match(sysPrompt, /Projet hiérarchique actif \(📁 Offre Alpha \/ 02 - Architecture\)/);
    assert.match(sysPrompt, /Hébergement strict en UE/);
    assert.match(sysPrompt, /Sessions présentes \/ liées dans cet espace/);
    assert.match(sysPrompt, /Mémoire interne rappelée/);

    // 4. En session PERSO : ZERO fuite de la mémoire PRO !
    const persoSess = orch.createSession('perso');
    const persoTurn = await orch.chat({
      sessionId: persoSess.id,
      message: 'Parle moi des exigences de souveraineté eu-central-1',
    });
    assert.equal(persoTurn.recalledMemories.length, 0, 'Une session PERSO ne doit JAMAIS rappeler une fiche PRO');
  });

  it('supprime en cascade la knowledge & les vecteurs lorsqu’une session ou un dossier est supprimé (zéro résidu)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-cascade-del-'));
    const captured: LlmGenerateRequest[] = [];
    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: tmp,
      providers: makeMockProviders(captured),
    });

    // Cas A : suppression d'une session -> sa fiche + son vecteur disparaissent
    const soloSess = orch.createSession('pro');
    await orch.chat({ sessionId: soloSess.id, message: 'Point confidentiel A' });
    await orch.capitalizeSession(soloSess.id, { title: 'Note éphémère session' });
    assert.equal(orch.getMemoryStore().list('pro').length, 1);
    assert.equal(orch.getMemoryStore().getStats('pro').indexedVectors, 1);

    const delSess = orch.deleteSession(soloSess.id);
    assert.equal(delSess.deleted, true);
    assert.equal(delSess.removedMemories, 1);
    assert.equal(orch.getMemoryStore().list('pro').length, 0);
    assert.equal(orch.getMemoryStore().getStats('pro').indexedVectors, 0);

    // Cas B : suppression d'un dossier parent -> purge sous-dossiers + sessions + fiches + vecteurs
    const parent = orch.getFolderStore().create({ name: 'Client Temporaire', mode: 'pro' });
    const child = orch.getFolderStore().create({
      name: 'Sous-étape',
      mode: 'pro',
      parentId: parent.id,
    });
    const childSess = orch.createSession('pro', undefined, child.id);
    await orch.chat({ sessionId: childSess.id, message: 'Détail confidentiel B' });
    await orch.capitalizeSession(childSess.id, { title: 'Note dans sous-dossier' });
    orch.getMemoryStore().create({
      mode: 'pro',
      title: 'Note manuelle rattachée au dossier parent',
      category: 'fact',
      content: 'Donnée à oublier quand le dossier est supprimé.',
      folderId: parent.id,
    });
    assert.equal(orch.getMemoryStore().list('pro').length, 2);

    const cascadeRes = orch.deleteFolderCascade(parent.id);
    assert.equal(cascadeRes.deleted, true);
    assert.equal(cascadeRes.removedFolderIds.length, 2);
    assert.equal(cascadeRes.removedSessionIds.length, 1);
    assert.equal(cascadeRes.removedMemories, 2);
    assert.equal(orch.getFolderStore().list('pro').length, 0);
    assert.equal(orch.getSession(childSess.id), undefined);
    assert.equal(orch.getMemoryStore().list('pro').length, 0);
    assert.equal(orch.getMemoryStore().getStats('pro').indexedVectors, 0);
  });

  it('forge un vrai SKILL.md à chaud via skill-forge et le recharge immédiatement dans le catalogue', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-skill-forge-'));
    const orch = new BradOrchestrator({ brainRoot: BRAIN_ROOT, stateDir: tmp });

    const forged = orch.forgeSkill({
      name: 'Audit Offre Express',
      description: 'Grille de relecture rapide d’une proposition commerciale.',
      scope: 'pro',
      tier: 'tier0_autonomous',
      body: '# Grille\n1. Vérifier conformité.\n2. Challenger le prix.',
    });

    assert.equal(forged.name, 'audit-offre-express');
    assert.ok(fs.existsSync(forged.filePath));
    assert.ok(forged.skills.some((s) => s.name === 'audit-offre-express'));

    // Vérifie que buildSystemPrompt sait charger le corps complet du Skill forgé !
    const built = orch.buildSystemPrompt('pro', false, ['audit-offre-express']);
    assert.ok(built.loadedSkills.includes('audit-offre-express'));
    assert.match(built.systemPrompt, /Challenger le prix/);
  });
});
