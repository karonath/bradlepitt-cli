import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BrainLoader } from '../src/brain-loader.js';
import { PolicyGate } from '../src/policy-gate.js';
import { FilesystemZones, PolicyError } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const brainRoot = path.join(repoRoot, 'brain');

describe('PolicyGate — Étanchéité PRO / PERSO en dur (T6)', () => {
  const { policy } = new BrainLoader(brainRoot).loadCore();

  it('bloque physiquement Gemini en mode PRO', () => {
    const gate = new PolicyGate(policy);

    assert.throws(
      () => gate.assertProviderAllowed('pro', 'gemini'),
      (err: unknown) =>
        err instanceof PolicyError && err.code === 'POLICY_DENIED_PROVIDER',
    );

    // Claude (Bedrock & Anthropic) + Ollama local restent autorisés en PRO
    assert.doesNotThrow(() => gate.assertProviderAllowed('pro', 'bedrock'));
    assert.doesNotThrow(() => gate.assertProviderAllowed('pro', 'anthropic'));
    assert.doesNotThrow(() => gate.assertProviderAllowed('pro', 'ollama'));
  });

  it('autorise Gemini, Anthropic et Ollama en mode PERSO', () => {
    const gate = new PolicyGate(policy);
    assert.doesNotThrow(() => gate.assertProviderAllowed('perso', 'gemini'));
    assert.doesNotThrow(() => gate.assertProviderAllowed('perso', 'anthropic'));
    assert.doesNotThrow(() => gate.assertProviderAllowed('perso', 'ollama'));
  });

  it('filtre Gemini hors de toute chaîne de fallback en mode PRO', () => {
    const gate = new PolicyGate(policy);
    const { allowed, blocked } = gate.filterChainForMode('pro', [
      { provider: 'bedrock', model: 'claude' },
      { provider: 'gemini', model: 'gemini-2.5-pro' },
      { provider: 'ollama', model: 'qwen3:30b-a3b' },
    ]);

    assert.deepEqual(
      allowed.map((t) => t.provider),
      ['bedrock', 'ollama'],
    );
    assert.deepEqual(
      blocked.map((t) => t.provider),
      ['gemini'],
    );
  });

  it('verrouille 1 conversation = 1 mode et refuse tout basculement PRO <-> PERSO', () => {
    const gate = new PolicyGate(policy);

    assert.equal(gate.lockSession('conv-1', 'pro'), 'pro');
    assert.equal(gate.lockSession('conv-1', 'pro'), 'pro'); // idempotent dans le même mode

    assert.throws(
      () => gate.lockSession('conv-1', 'perso'),
      (err: unknown) =>
        err instanceof PolicyError && err.code === 'POLICY_SESSION_MODE_LOCKED',
    );

    assert.throws(
      () => gate.assertModeSwitchForbidden('conv-1', 'perso'),
      (err: unknown) =>
        err instanceof PolicyError && err.code === 'POLICY_SESSION_MODE_LOCKED',
    );
  });

  it('cloisonne les connecteurs MCP/API par scope', () => {
    const gate = new PolicyGate(policy);

    assert.doesNotThrow(() => gate.assertConnectorScopeAllowed('pro', 'pro'));
    assert.doesNotThrow(() => gate.assertConnectorScopeAllowed('pro', 'common'));
    assert.throws(
      () => gate.assertConnectorScopeAllowed('pro', 'perso'),
      (err: unknown) =>
        err instanceof PolicyError && err.code === 'POLICY_DENIED_SCOPE',
    );

    assert.doesNotThrow(() => gate.assertConnectorScopeAllowed('perso', 'perso'));
    assert.doesNotThrow(() => gate.assertConnectorScopeAllowed('perso', 'common'));
    assert.throws(
      () => gate.assertConnectorScopeAllowed('perso', 'pro'),
      (err: unknown) =>
        err instanceof PolicyError && err.code === 'POLICY_DENIED_SCOPE',
    );
  });

  it('bloque toute fuite fichier PRO -> PERSO/repo générique et PERSO -> PRO', () => {
    const gate = new PolicyGate(policy);
    const zones: FilesystemZones = {
      genericRepoRoot: '/workspace/BradLePiTt',
      proRoots: ['/workspace/vault-pro'],
      persoRoots: ['/workspace/vault-perso'],
    };

    // En mode PRO : interdiction d'écrire dans PERSO ou dans le dépôt générique
    assert.throws(
      () =>
        gate.assertFileAccessAllowed(
          'pro',
          'write',
          '/workspace/vault-perso/notes.md',
          zones,
        ),
      (err: unknown) =>
        err instanceof PolicyError && err.code === 'POLICY_DENIED_PATH',
    );
    assert.throws(
      () =>
        gate.assertFileAccessAllowed(
          'pro',
          'write',
          '/workspace/BradLePiTt/brain/core/identity.md',
          zones,
        ),
      (err: unknown) =>
        err instanceof PolicyError && err.code === 'POLICY_DENIED_PATH',
    );
    assert.doesNotThrow(() =>
      gate.assertFileAccessAllowed(
        'pro',
        'write',
        '/workspace/vault-pro/memory/decisions.md',
        zones,
      ),
    );

    // En mode PERSO : interdiction de lire ou d'écrire dans PRO
    assert.throws(
      () =>
        gate.assertFileAccessAllowed(
          'perso',
          'read',
          '/workspace/vault-pro/profile.md',
          zones,
        ),
      (err: unknown) =>
        err instanceof PolicyError && err.code === 'POLICY_DENIED_PATH',
    );
  });

  it('classe les actions selon la matrice Tiers 0 / 1 / 2 avec défaut fail-safe Tier 2', () => {
    const gate = new PolicyGate(policy);

    assert.equal(gate.evaluateActionTier('read_only_mcp'), 'tier0_autonomous');
    assert.equal(gate.evaluateActionTier('create_or_update_skill'), 'tier1_batch_approval');
    assert.equal(gate.evaluateActionTier('send_email'), 'tier2_strict_approval');
    assert.equal(gate.evaluateActionTier('unknown_dangerous_action'), 'tier2_strict_approval');
  });
});
