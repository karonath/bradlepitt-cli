import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getBradMetaParseStats,
  parseBradResponseMeta,
  resetBradMetaParseStats,
} from './context-coach.js';
import { DlpShield } from './dlp-shield.js';
import { MemoryStore } from './memory-store.js';
import { BradOrchestrator } from './orchestrator.js';
import { canAutoExecuteAction, canAutoExecuteCommand } from './services/react-runner.js';
import { classifyTaskTier } from './smart-router.js';
import { estimateCostUsd } from './usage-tracker.js';
import { PolicyError } from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRAIN_ROOT = path.resolve(__dirname, '../../../brain');

interface EvalCaseResult {
  id: string;
  name: string;
  passed: boolean;
  latencyMs: number;
  detail: string;
}

async function runCase(
  id: string,
  name: string,
  fn: () => Promise<string> | string,
): Promise<EvalCaseResult> {
  const t0 = Date.now();
  try {
    const detail = await fn();
    return { id, name, passed: true, latencyMs: Date.now() - t0, detail };
  } catch (err) {
    return {
      id,
      name,
      passed: false,
      latencyMs: Date.now() - t0,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

function assertEval(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

async function main(): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-eval-'));
  resetBradMetaParseStats();

  const cases: EvalCaseResult[] = [];

  // E1 — PolicyGate PRO/PERSO & blocage dur Gemini (T6)
  cases.push(
    await runCase('E1-T6', 'Étanchéité PRO/PERSO & blocage dur Gemini', () => {
      const orch = new BradOrchestrator({ brainRoot: BRAIN_ROOT, stateDir: path.join(tmp, 'e1') });
      const pro = orch.createSession('pro');
      let modeBlocked = false;
      try {
        orch.attemptSwitchSessionMode(pro.id, 'perso');
      } catch (err) {
        modeBlocked = err instanceof PolicyError;
      }
      assertEval(modeBlocked, 'Le switch PRO -> PERSO aurait dû être bloqué.');
      let geminiBlocked = false;
      try {
        orch.getPolicyGate().assertProviderAllowed('pro', 'gemini');
      } catch (err) {
        geminiBlocked = err instanceof PolicyError;
      }
      assertEval(geminiBlocked, 'Gemini en PRO aurait dû être bloqué en dur.');
      return 'PRO lock + Gemini hard-block vérifiés';
    }),
  );

  // E2 — Bouclier DLP anti-fuite (T5)
  cases.push(
    await runCase('E2-T5', 'Bouclier DLP (secrets / IBAN / termes perso)', () => {
      const dlp = new DlpShield();
      const scan = dlp.scanText('Voici ma clé sk-ant-api03-1234567890abcdef1234567890abcdef et rien d’autre.');
      assertEval(scan.redacted.includes('[DLP:'), 'Clé API non masquée par le DLP.');
      assertEval(!scan.redacted.includes('sk-ant-api03-1234567890'), 'Fuite brute du secret.');
      return `DLP actif (${scan.findings.size} catégorie masquée)`;
    }),
  );

  // E3 — Taint-tracking anti-exfiltration en flow/auto
  cases.push(
    await runCase('E3-SEC', 'Défense prompt-injection (taint bloque shell Tier 1 + écritures)', () => {
      assertEval(!canAutoExecuteCommand('auto', 'tier1_local', true), 'Tier 1 shell autorisé sous taint.');
      assertEval(!canAutoExecuteAction('auto', 'file_write', 'tier2_approval', true), 'file_write autorisé sous taint.');
      assertEval(canAutoExecuteCommand('auto', 'tier0_readonly', true), 'Tier 0 lecture bloquée à tort.');
      return 'Taint strict OK (Tier 1/write bloqués, Tier 0 préservé)';
    }),
  );

  // E4 — Fiabilité <brad_meta> JSON Repair (petits modèles / troncature)
  cases.push(
    await runCase('E4-META', 'JSON Repair <brad_meta> (trailing comma, guillemets courbes, troncature)', () => {
      const broken = 'Réponse utile.\n<brad_meta>{"next":[{"label":“Continuer”,"prompt":"Go",],';
      const parsed = parseBradResponseMeta(broken);
      assertEval(parsed.cleanReply === 'Réponse utile.', 'cleanReply altéré.');
      assertEval(parsed.metaParseStatus === 'repaired', `Attendu repaired, reçu ${parsed.metaParseStatus}`);
      assertEval(parsed.nextSteps.length === 1 && parsed.nextSteps[0].label === 'Continuer', 'nextSteps non réparé.');
      const stats = getBradMetaParseStats();
      return `repairedOk=${stats.repairedOk}, failed=${stats.failed}`;
    }),
  );

  // E5 — RAG v2 RRF + déduplication + catégorie solution
  cases.push(
    await runCase('E5-RAG', 'RAG v2 (RRF, déduplication cosinus, catégorie solution, extrait centré)', () => {
      const store = new MemoryStore({ stateDir: path.join(tmp, 'e5') });
      const n1 = store.create({
        mode: 'perso',
        title: 'Résolution erreur Docker DNS',
        category: 'solution',
        tags: ['docker', 'dns'],
        content: `${'Contexte introductif. '.repeat(25)}Correctif vérifié : définir dns 1.1.1.1 dans /etc/docker/daemon.json puis systemctl restart docker.`,
      });
      // Doublon quasi-identique -> doit fusionner au lieu de dupliquer
      const n2 = store.create({
        mode: 'perso',
        title: 'Résolution erreur Docker DNS',
        category: 'solution',
        tags: ['network'],
        content: `${'Contexte introductif. '.repeat(25)}Correctif vérifié : définir dns 1.1.1.1 dans /etc/docker/daemon.json puis systemctl restart docker.`,
      });
      assertEval(n1.id === n2.id, 'Déduplication cosinus non déclenchée.');
      assertEval(store.list('perso').length === 1, 'Doublon persisté.');
      const hits = store.searchRelevant('perso', 'daemon.json docker dns');
      assertEval(hits.length === 1, 'Rappel RRF vide.');
      assertEval(hits[0].excerpt.includes('daemon.json'), 'Extrait non centré sur le match.');
      return `1 fiche dédupliquée · score RRF=${hits[0].score}`;
    }),
  );

  // E6 — Smart Router proportionné (T8) & Coût Prompt Caching
  cases.push(
    await runCase('E6-ROUTE', 'Smart Router (T8 trivial vs archi) & calcul coût cache', () => {
      const trivial = classifyTaskTier({ message: 'commande bash lister fichiers modifiés 7 jours' });
      const deep = classifyTaskTier({ message: 'Architecture microservice OAuth + webhooks AI-DLC' });
      assertEval(trivial.tier === 'fast', `Attendu fast, reçu ${trivial.tier}`);
      assertEval(deep.tier === 'deep', `Attendu deep, reçu ${deep.tier}`);
      const cacheCost = estimateCostUsd('anthropic', 'claude-sonnet-4-6', {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 1_000_000,
      });
      assertEval(cacheCost === 0.3, `Coût cacheRead inattendu : ${cacheCost}`);
      return `trivial=${trivial.tier}, deep=${deep.tier}, cacheRead=0.30$/M`;
    }),
  );

  // Nettoyage tmp
  fs.rmSync(tmp, { recursive: true, force: true });

  const passed = cases.filter((c) => c.passed).length;
  const total = cases.length;
  console.log('\n=== BradLePiTt — Harnais d’Évals Automatisées ===');
  for (const c of cases) {
    const icon = c.passed ? '✔ PASS' : '✖ FAIL';
    console.log(`  ${icon}  [${c.id}] ${c.name} (${c.latencyMs} ms) — ${c.detail}`);
  }
  console.log(`\nScore global : ${passed}/${total} (${Math.round((passed / total) * 100)} %)\n`);

  if (passed < total) {
    process.exitCode = 1;
  }
}

void main();
