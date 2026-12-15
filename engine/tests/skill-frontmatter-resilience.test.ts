import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { BrainLoader } from '../src/brain-loader.js';
import { MemoryStore } from '../src/memory-store.js';

describe('Résilience YAML SKILL.md (anti-crash au démarrage)', () => {
  it('quote proprement les descriptions avec « : » dans forgeSkill() et résiste à un SKILL.md legacy non quoté', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-skill-yaml-'));
    try {
      const mem = new MemoryStore({ stateDir: tmp });
      const trickyDesc =
        'Grille d\'évaluation sécurité/conformité PERSO : niveaux "critiques" #1 & preuves Go / No-go.';
      mem.forgeSkill({
        name: 'grille-securite-test',
        description: trickyDesc,
        scope: 'perso',
        tier: 'tier0_autonomous',
        body: '# Grille\nCritères stricts.',
      });

      const loader = new BrainLoader(tmp);
      const forgedDir = mem.getForgedSkillsDir();
      const found = loader.discoverSkills(forgedDir);
      assert.equal(found.length, 1);
      assert.equal(found[0].name, 'grille-securite-test');
      assert.equal(found[0].description, trickyDesc);

      const readBack = mem.readForgedSkill('grille-securite-test');
      assert.ok(readBack);
      assert.equal(readBack.description, trickyDesc);

      // Reproduit exactement un ancien SKILL.md forgé avec un « : » non quoté en YAML
      const legacyDir = path.join(forgedDir, 'legacy-colon-skill');
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.writeFileSync(
        path.join(legacyDir, 'SKILL.md'),
        [
          '---',
          'name: legacy-colon-skill',
          "description: Grille d'évaluation PERSO : niveaux de sensibilité, Go / No-go.",
          'scope: perso',
          'tier: tier0_autonomous',
          '---',
          '',
          '# Legacy Body',
        ].join('\n'),
        'utf8',
      );

      const all = loader.discoverSkills(forgedDir);
      assert.equal(all.length, 2);
      const legacy = all.find((s) => s.name === 'legacy-colon-skill');
      assert.ok(legacy);
      assert.equal(
        legacy.description,
        "Grille d'évaluation PERSO : niveaux de sensibilité, Go / No-go.",
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
