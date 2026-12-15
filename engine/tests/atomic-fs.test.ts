import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { atomicWriteFileSync, atomicWriteJsonSync } from '../src/atomic-fs.js';

describe('atomic-fs (persistance disque crash-safe)', () => {
  it('écrit un fichier JSON avec chmod 0600, remplace atomiquement et ne laisse aucun .tmp', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-atomic-'));
    try {
      const target = path.join(dir, 'nested', 'state.json');

      atomicWriteJsonSync(target, { version: 1, items: ['a', 'b'] });
      assert.equal(fs.existsSync(target), true);
      assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), {
        version: 1,
        items: ['a', 'b'],
      });

      const stat = fs.statSync(target);
      assert.equal(stat.mode & 0o777, 0o600);

      // Écrasement atomique
      atomicWriteJsonSync(target, { version: 2, items: ['c'] });
      assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')), {
        version: 2,
        items: ['c'],
      });

      // Zéro fichier temporaire résiduel
      const files = fs.readdirSync(path.dirname(target));
      assert.deepEqual(files, ['state.json']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('écrit un fichier texte Markdown de façon atomique', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-atomic-md-'));
    try {
      const target = path.join(dir, 'note.md');
      atomicWriteFileSync(target, '# Test\nContenu sécurisé\n');
      assert.equal(fs.readFileSync(target, 'utf8'), '# Test\nContenu sécurisé\n');
      const files = fs.readdirSync(dir);
      assert.deepEqual(files, ['note.md']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
