import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { discoverAwsProfiles } from '../src/auto-discovery.js';
import {
  BRAD_BRAILLE_AVATARS,
  BradTerminalMood,
  renderBradBanner,
  renderBradQuip,
} from '../src/cli-avatar.js';
import { runBradDoctor, runBradInit } from '../src/cli-init.js';
import { DlpShield } from '../src/dlp-shield.js';
import { BradOrchestrator } from '../src/orchestrator.js';
import { formatBedrockError } from '../src/providers/bedrock.js';
import { SecretsVault } from '../src/secrets-vault.js';
import { createEngineServer } from '../src/server.js';
import {
  buildEnterprisePolicyConfig,
  ensureLocalAuthToken,
  loadCalibrationConfig,
  readLocalAuthToken,
  resolveBedrockRegionalModelId,
  resolveBradPaths,
  saveCalibrationConfig,
  saveEnterprisePolicyConfig,
  validatePolicyInvariants,
} from '../src/user-config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../..');
const BRAIN_ROOT = path.join(REPO_ROOT, 'brain');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Bolt 1 — BRAD_HOME, Calibration, Dynamic Policies & Bedrock Hardening', () => {
  it('resolveBradPaths bascule automatiquement sur ~/.bradlepitt dès qu’une config utilisateur existe', () => {
    const tmpHome = makeTempDir('brad-home-test-');
    try {
      const fakeRepo = path.join(tmpHome, 'repo');
      fs.mkdirSync(fakeRepo, { recursive: true });

      // Sans config utilisateur -> mode repo local (0 régression)
      const devPaths = resolveBradPaths({ repoRoot: fakeRepo, homeDir: tmpHome, env: {} });
      assert.equal(devPaths.isUserHomeMode, false);
      assert.equal(devPaths.stateDir, path.join(fakeRepo, 'state'));

      // Dès qu'une calibration existe dans ~/.bradlepitt -> mode user home
      const userHome = path.join(tmpHome, '.bradlepitt');
      fs.mkdirSync(userHome, { recursive: true });
      fs.writeFileSync(path.join(userHome, 'calibration.yaml'), 'version: 1\nlanguage: fr\nsarcasmLevel: brad\n');

      const userPaths = resolveBradPaths({ repoRoot: fakeRepo, homeDir: tmpHome, env: {} });
      assert.equal(userPaths.isUserHomeMode, true);
      assert.equal(userPaths.stateDir, path.join(userHome, 'state'));
      assert.equal(userPaths.vaultProDir, path.join(userHome, 'vault-pro'));
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('calibration.yaml préserve les invariants ADN même avec sarcasme=none et injecte le bloc dans le prompt système', () => {
    const tmp = makeTempDir('brad-calib-test-');
    try {
      const calibPath = path.join(tmp, 'calibration.yaml');
      saveCalibrationConfig(calibPath, {
        version: 1,
        userName: 'Alice',
        role: 'Staff Cloud Architect',
        stack: ['AWS', 'TypeScript', 'Terraform'],
        language: 'fr',
        sarcasmLevel: 'none',
        zones: {
          proRoots: [path.join(tmp, 'work')],
          persoRoots: [path.join(tmp, 'perso')],
        },
      });

      const loaded = loadCalibrationConfig(calibPath);
      assert.ok(loaded);
      assert.equal(loaded.sarcasmLevel, 'none');
      assert.equal(loaded.userName, 'Alice');

      const orch = new BradOrchestrator({
        brainRoot: BRAIN_ROOT,
        stateDir: path.join(tmp, 'state'),
        calibrationPath: calibPath,
      });
      const prompt = orch.buildSystemPrompt('pro', false);
      assert.match(prompt.staticSystemPrompt, /Staff Cloud Architect/);
      assert.match(prompt.staticSystemPrompt, /INVARIANTS ADN VERROUILLÉS/);
      assert.match(prompt.staticSystemPrompt, /anti-complaisance radicale/i);
      orch.getVaultWatcher().dispose();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('buildEnterprisePolicyConfig & validatePolicyInvariants gèrent les presets entreprise (Bedrock strict, Local only, Custom GCP)', () => {
    const tmp = makeTempDir('brad-policy-test-');
    try {
      // Preset Bedrock strict en région eu-west-3 -> inference profile eu.*
      const bedrockStrict = buildEnterprisePolicyConfig({
        preset: 'bedrock_strict',
        awsRegion: 'eu-west-3',
      });
      assert.deepEqual(bedrockStrict.modes.pro.llm.allowedProviders, ['bedrock', 'ollama']);
      assert.ok(bedrockStrict.modes.pro.llm.deniedProviders.includes('gemini'));
      assert.ok(bedrockStrict.modes.pro.llm.deniedProviders.includes('claude-code'));
      assert.match(bedrockStrict.modes.pro.llm.defaultChain[0].model, /^eu\.anthropic\.claude-/);
      assert.deepEqual(validatePolicyInvariants(bedrockStrict), []);

      // Preset custom entreprise GCP (Gemini autorisé en PRO, Claude interdit) -> valide en policies utilisateur !
      const gcpEnterprise = buildEnterprisePolicyConfig({
        preset: 'custom',
        proAllowedProviders: ['gemini', 'ollama'],
        persoAllowedProviders: ['ollama'],
      });
      assert.deepEqual(validatePolicyInvariants(gcpEnterprise), []);
      const customPolicyPath = path.join(tmp, 'policies.yaml');
      saveEnterprisePolicyConfig(customPolicyPath, gcpEnterprise);

      const orch = new BradOrchestrator({
        brainRoot: BRAIN_ROOT,
        stateDir: path.join(tmp, 'state'),
        policiesOverridePath: customPolicyPath,
      });
      assert.equal(orch.getPolicyGate().isProviderAllowed('pro', 'gemini'), true);
      assert.equal(orch.getPolicyGate().isProviderAllowed('pro', 'bedrock'), false);
      orch.getVaultWatcher().dispose();

      // Invariant violé : lockModeOnStart = false -> refusé
      const broken = YAML.parse(YAML.stringify(bedrockStrict)) as Record<string, unknown>;
      (broken.session as { lockModeOnStart: boolean }).lockModeOnStart = false;
      const errs = validatePolicyInvariants(broken);
      assert.ok(errs.some((e) => e.includes('lockModeOnStart')));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('resolveBedrockRegionalModelId, formatBedrockError et discoverAwsProfiles gèrent régions EU/US/AP et profils SSO', () => {
    assert.equal(
      resolveBedrockRegionalModelId('anthropic.claude-sonnet-4-5-20250929-v1:0', 'eu-west-3'),
      'eu.anthropic.claude-sonnet-4-5-20250929-v1:0',
    );
    assert.equal(
      resolveBedrockRegionalModelId('anthropic.claude-haiku-4-5-20251001-v1:0', 'us-east-1'),
      'us.anthropic.claude-haiku-4-5-20251001-v1:0',
    );
    assert.equal(
      resolveBedrockRegionalModelId('eu.anthropic.claude-sonnet-4-5-20250929-v1:0', 'us-east-1'),
      'eu.anthropic.claude-sonnet-4-5-20250929-v1:0',
    );

    const ssoMsg = formatBedrockError(
      new Error('ExpiredTokenException: The security token included in the request is expired'),
      'corp-sso',
      'eu-west-3',
    );
    assert.match(ssoMsg, /aws sso login --profile corp-sso/);

    const tmpAws = makeTempDir('brad-aws-sso-');
    try {
      fs.writeFileSync(
        path.join(tmpAws, 'config'),
        '[profile corp-sso]\nregion = eu-west-1\nsso_start_url = https://corp.awsapps.com/start\n',
        'utf8',
      );
      const disc = discoverAwsProfiles(tmpAws);
      assert.equal(disc.detected, true);
      assert.equal(disc.profiles[0].name, 'corp-sso');
      assert.equal(disc.profiles[0].region, 'eu-west-1');
      assert.equal(disc.profiles[0].isSso, true);
    } finally {
      fs.rmSync(tmpAws, { recursive: true, force: true });
    }
  });

  it('le jeton API local protège /api/* (401 sans jeton, 200 avec Bearer/X-Brad-Token/SSE) et s’injecte dans index.html', async () => {
    const tmp = makeTempDir('brad-auth-test-');
    const orch = new BradOrchestrator({
      brainRoot: BRAIN_ROOT,
      stateDir: path.join(tmp, 'state'),
    });
    const token = ensureLocalAuthToken(path.join(tmp, 'state'), {});
    assert.equal(token.length, 64);
    assert.equal(readLocalAuthToken(path.join(tmp, 'state'), {}), token);

    const fixtureUi = path.join(tmp, 'ui-fixture');
    fs.mkdirSync(fixtureUi, { recursive: true });
    fs.writeFileSync(
      path.join(fixtureUi, 'index.html'),
      '<!doctype html><html><head><title>BradLePiTt</title></head><body></body></html>',
    );
    const server = createEngineServer(orch, { authToken: token, uiRoot: fixtureUi });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      // /health reste accessible sans jeton
      const health = await fetch(`${base}/health`);
      assert.equal(health.status, 200);

      // /api/sessions sans jeton -> 401
      const unauth = await fetch(`${base}/api/sessions`);
      assert.equal(unauth.status, 401);
      const unauthBody = (await unauth.json()) as { code?: string };
      assert.equal(unauthBody.code, 'AUTH_TOKEN_REQUIRED');

      // Mauvais jeton -> 401
      const wrong = await fetch(`${base}/api/sessions`, {
        headers: { authorization: 'Bearer invalid-token-1234' },
      });
      assert.equal(wrong.status, 401);

      // Bearer valide -> 200
      const bearerOk = await fetch(`${base}/api/sessions`, {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(bearerOk.status, 200);

      // X-Brad-Token valide -> 200
      const headerOk = await fetch(`${base}/api/sessions`, {
        headers: { 'x-brad-token': token },
      });
      assert.equal(headerOk.status, 200);

      // GET / injecte <meta name="brad-token" ...> dans index.html
      const htmlRes = await fetch(`${base}/`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.ok(html.includes(`<meta name="brad-token" content="${token}" />`));

      // SSE /api/events sans token -> 401 ; avec ?token= -> 200 text/event-stream
      const sseNoAuth = await fetch(`${base}/api/events`);
      assert.equal(sseNoAuth.status, 401);

      const sseCtrl = new AbortController();
      const sseOk = await fetch(`${base}/api/events?token=${encodeURIComponent(token)}`, {
        signal: sseCtrl.signal,
      });
      assert.equal(sseOk.status, 200);
      assert.match(sseOk.headers.get('content-type') ?? '', /text\/event-stream/);
      sseCtrl.abort();
    } finally {
      server.close();
      orch.getVaultWatcher().dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Bolt 2 — Avatar Braille HD (Option A), brad init & brad doctor', () => {
  it('tous les moods Braille HD (Option A) respectent la grille exacte 7 lignes × 14 colonnes', () => {
    const moods: BradTerminalMood[] = [
      'idle',
      'sarcastic',
      'wink',
      'celebrate',
      'error',
      'thinking',
      'blink',
    ];
    for (const m of moods) {
      const lines = BRAD_BRAILLE_AVATARS[m];
      assert.equal(lines.length, 7, `Mood ${m} doit avoir 7 lignes`);
      for (const line of lines) {
        assert.equal(line.length, 14, `Mood ${m} doit avoir exactement 14 caractères par ligne`);
      }
    }

    const banner = renderBradBanner({
      mood: 'sarcastic',
      title: 'BradLePiTt',
      speech: 'On configure ça en 90 secondes.',
      useColor: false,
    });
    assert.ok(banner.includes('BradLePiTt'));
    assert.ok(banner.includes('⢸⣿⣷⠀⠀⣾⣿⡇'));

    const quip = renderBradQuip('Test réplique.', { useColor: false });
    assert.ok(quip.includes('◉ Brad'));
    assert.ok(quip.includes('Test réplique.'));
  });

  it('runBradInit (--non-interactive) initialise ~/.bradlepitt complet + runBradDoctor valide tout', async () => {
    const tmp = makeTempDir('brad-init-e2e-');
    const bradHome = path.join(tmp, '.bradlepitt');
    const logs: string[] = [];

    try {
      const res = await runBradInit({
        repoRoot: REPO_ROOT,
        bradHome,
        nonInteractive: true,
        preset: 'claude_bedrock_local',
        awsProfile: 'corp-sso',
        awsRegion: 'eu-west-3',
        proRoot: path.join(tmp, 'work'),
        persoRoot: path.join(tmp, 'perso'),
        dlpTerms: ['AcmeCorp', 'ProjetPhoenix'],
        userName: 'Alex',
        role: 'Staff Cloud Architect',
        stack: ['AWS', 'TypeScript'],
        language: 'fr',
        sarcasmLevel: 'brad',
        skipStart: true,
        skipLivePing: true,
        out: (l) => logs.push(l),
      });

      assert.equal(res.ok, true);
      assert.equal(res.dlpTermsCount, 2);
      assert.ok(fs.existsSync(res.policiesPath));
      assert.ok(fs.existsSync(res.calibrationPath));
      assert.ok(fs.existsSync(res.localAuthTokenPath));
      assert.ok(fs.existsSync(path.join(res.vaultProDir, 'profile.md')));
      assert.ok(fs.existsSync(path.join(res.vaultPersoDir, 'profile.md')));

      // Vérifie que DLP & SecretsVault sont correctement peuplés
      const dlp = new DlpShield(res.stateDir).getConfig();
      assert.ok(dlp.customTerms.includes('AcmeCorp'));
      assert.ok(dlp.customTerms.includes('ProjetPhoenix'));

      const secrets = new SecretsVault(res.stateDir);
      assert.equal(secrets.getRaw('llm:bedrock_profile'), 'corp-sso');
      assert.equal(secrets.getRaw('llm:bedrock_region'), 'eu-west-3');

      // Vérifie que l'avatar Braille HD est bien rendu dans les logs
      const fullLog = logs.join('\n');
      assert.ok(fullLog.includes('⢸⣿⣷⠀⠀⣾⣿⡇'), 'Avatar sarcastic Braille HD attendu à l’ouverture');
      assert.ok(fullLog.includes('⢠⠞⢦⠀⠀⡴⠳⡄'), 'Avatar celebrate Braille HD attendu en clôture');

      // Vérifie brad doctor sur ce coffre
      const docLogs: string[] = [];
      const doc = await runBradDoctor({
        repoRoot: REPO_ROOT,
        bradHome,
        baseUrl: 'http://127.0.0.1:1', // port fermé -> warn, pas fail
        out: (l) => docLogs.push(l),
      });
      assert.equal(doc.ok, true, `Doctor ne doit avoir aucun échec critique : ${JSON.stringify(doc.checks)}`);
      const polCheck = doc.checks.find((c) => c.id === 'policies');
      const calibCheck = doc.checks.find((c) => c.id === 'calibration');
      const authCheck = doc.checks.find((c) => c.id === 'local_auth');
      assert.equal(polCheck?.status, 'ok');
      assert.equal(calibCheck?.status, 'ok');
      assert.equal(authCheck?.status, 'ok');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
