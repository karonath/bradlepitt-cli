import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseImportedTranscript, transcribeLocalWavChunk } from '../src/meeting-copilot.js';
import { BradOrchestrator } from '../src/orchestrator.js';
import { createEngineServer } from '../src/server.js';
import { deduplicateTranscriptText } from '../src/services/meeting-service.js';
import { LlmGenerateRequest, LlmProviderAdapter, ProviderId } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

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
        usage: { inputTokens: 110, outputTokens: 70 },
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

function createMinimalWavBuffer(): Buffer {
  const buf = Buffer.alloc(44 + 320);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + 320, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(320, 40);
  return buf;
}

describe('Bolt 6 — Mode Réunion sans bot 100 % local Apple Silicon (whisper.cpp)', () => {
  it('déduplique proprement les segments partiels/finaux qui se chevauchent en transcription live', () => {
    // 1. Doublon exact (casse + ponctuation)
    assert.equal(
      deduplicateTranscriptText('On valide le budget Q4.', 'on valide le budget q4'),
      null,
    );
    // 2. Extension cumulative SFSpeechRecognizer
    assert.equal(
      deduplicateTranscriptText(
        'On valide le budget Q4',
        'On valide le budget Q4 et on démarre lundi',
      ),
      'et on démarre lundi',
    );
    // 3. Chevauchement de frontière (>= 3 mots)
    assert.equal(
      deduplicateTranscriptText(
        'Le projet démarre lundi matin très tôt',
        'lundi matin très tôt avec toute l’équipe',
      ),
      'avec toute l’équipe',
    );
    // 4. Phrase totalement nouvelle préservée intacte
    assert.equal(
      deduplicateTranscriptText('Bonjour à tous', 'Passons directement aux risques.'),
      'Passons directement aux risques.',
    );
  });

  it('transcrit un chunk WAV 16 kHz local via binaire whisper.cpp et détruit immédiatement le WAV temporaire', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-whisper-mock-'));
    const fakeBin = path.join(tmpDir, 'whisper-cli');
    const fakeModel = path.join(tmpDir, 'ggml-small.bin');
    const seenPathFile = path.join(tmpDir, 'seen-wav.txt');
    fs.writeFileSync(fakeModel, 'MODEL');
    fs.writeFileSync(
      fakeBin,
      `#!/bin/sh\nwhile [ "$#" -gt 0 ]; do\n  if [ "$1" = "-f" ]; then echo "$2" > "${seenPathFile}"; fi\n  shift\ndone\necho "[00:00:00.000 --> 00:00:04.000] On valide l architecture multi region AWS."\n`,
      { mode: 0o755 },
    );

    const res = await transcribeLocalWavChunk({
      wavBuffer: createMinimalWavBuffer(),
      binaryPath: fakeBin,
      modelPath: fakeModel,
      language: 'fr',
    });

    assert.equal(res.text, 'On valide l architecture multi region AWS.');
    const usedWavPath = fs.readFileSync(seenPathFile, 'utf8').trim();
    assert.ok(usedWavPath.endsWith('.wav'));
    // Confidentialité stricte : le WAV temporaire doit avoir été supprimé dans finally
    assert.equal(fs.existsSync(usedWavPath), false);
  });

  it('impose le consentement RGPD, isole PRO <-> PERSO, assiste en direct et capitalise/purge en cascade', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-mtg-'));
    let seenGeminiInPro = false;

    const parsed = parseImportedTranscript(
      'WEBVTT\n\n00:00:01.000 --> 00:00:05.000\nAlice: Le budget max est 45k€.\nBob: Il faut livrer avant fin juin.',
    );
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].speaker, 'Alice');

    const providers = createMockProviders(async (req) => {
      if (req.systemPrompt.includes('PRO') && req.model.includes('gemini')) {
        seenGeminiInPro = true;
      }
      const last = req.messages[req.messages.length - 1]?.content ?? '';
      if (last.includes('Clôture de la réunion')) {
        return '**Synthèse**\nAccord sur budget 45k€ et échéance juin.\n**Décisions actées**\n- Budget plafonné à 45k€.';
      }
      return '1) Confirme le plafond 45k€. 2) Angle mort : prévoir marge de 15 % sur l’intégration. 3) Demande qui signe la recette.';
    });

    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: tmpDir,
      providers,
    });
    const proFolder = orch.getFolderStore().create({
      name: 'Client Beta',
      mode: 'pro',
      brief: 'Migration cloud souveraine',
    });

    const server = createEngineServer(orch);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. Sans consentement RGPD -> HTTP 403 bloqué en dur
      const noConsent = await fetch(`${base}/api/meetings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: 'Comité Budget',
          mode: 'pro',
          folderId: proFolder.id,
          consentConfirmed: false,
        }),
      });
      assert.equal(noConsent.status, 403);

      // 2. Rattachement réunion PERSO à un dossier PRO -> HTTP 403 bloqué en dur
      const crossMode = await fetch(`${base}/api/meetings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: 'Appel perso',
          mode: 'perso',
          folderId: proFolder.id,
          consentConfirmed: true,
        }),
      });
      assert.equal(crossMode.status, 403);

      // 3. Démarrage PRO légitime avec consentement + dossier PRO
      const startRes = await fetch(`${base}/api/meetings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          title: 'Comité Budget',
          mode: 'pro',
          folderId: proFolder.id,
          consentConfirmed: true,
        }),
      });
      assert.equal(startRes.status, 201);
      const mtg = (await startRes.json()) as { id: string; status: string };
      assert.equal(mtg.status, 'active');

      // 4. Import VTT + Copilote live
      const segRes = await fetch(`${base}/api/meetings/${mtg.id}/segment`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text: 'Alice: Le budget max est 45k€.\nBob: Il faut livrer avant fin juin.',
          parseBulk: true,
        }),
      });
      assert.equal(segRes.status, 200);

      const assistRes = await fetch(`${base}/api/meetings/${mtg.id}/assist`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'assist' }),
      });
      assert.equal(assistRes.status, 200);
      const assistJson = (await assistRes.json()) as { reply: string; provider: string };
      assert.ok(assistJson.reply.includes('45k€'));
      assert.notEqual(assistJson.provider, 'gemini');
      assert.equal(seenGeminiInPro, false);

      // 5. Clôture & Capitalisation dans la Mémoire Hybride PRO + Dossier PRO
      const finRes = await fetch(`${base}/api/meetings/${mtg.id}/finish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ capitalizeToMemory: true }),
      });
      assert.equal(finRes.status, 200);
      const finJson = (await finRes.json()) as {
        meeting: { status: string; capitalizedNoteId?: string };
        note?: { id: string; folderId?: string };
      };
      assert.equal(finJson.meeting.status, 'ended');
      assert.ok(finJson.note?.id);
      assert.equal(finJson.note?.folderId, proFolder.id);
      assert.equal(orch.getMemoryStore().list('pro').length, 1);

      // 6. Suppression réunion -> purge en cascade la fiche mémoire capitalisée !
      const delRes = await fetch(`${base}/api/meetings/${mtg.id}`, { method: 'DELETE' });
      assert.equal(delRes.status, 200);
      const delJson = (await delRes.json()) as { deleted: boolean; removedMemories: number };
      assert.equal(delJson.deleted, true);
      assert.equal(delJson.removedMemories, 1);
      assert.equal(orch.getMemoryStore().list('pro').length, 0);
    } finally {
      server.close();
    }
  });
});
