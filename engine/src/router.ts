import { TurnDlpPseudonymizer } from './dlp-reverser.js';
import { DlpBlockedError, DlpShield } from './dlp-shield.js';
import { ModelHealthRegistry } from './model-health.js';
import { PolicyGate } from './policy-gate.js';
import {
  DlpMode,
  DlpScanReport,
  FallbackNotice,
  LlmGenerateRequest,
  LlmMessage,
  LlmProviderAdapter,
  LlmToolDefinition,
  Mode,
  ModelTarget,
  PolicyError,
  ProviderId,
  RouterResult,
  RoutingAttempt,
} from './types.js';

export interface RouteOptions {
  mode: Mode;
  systemPrompt: string;
  staticSystemPrompt?: string;
  dynamicSystemPrompt?: string;
  messages: LlmMessage[];
  /** Outils natifs structurés (Anthropic / Bedrock / Ollama), ignorés proprement si non supportés. */
  tools?: LlmToolDefinition[];
  /** Optionnel : forcer un modèle précis (sera tout de même validé en dur par PolicyGate). */
  preferredTarget?: ModelTarget;
  /** Optionnel : surcharger la chaîne de fallback (filtrée en dur par PolicyGate). */
  customChain?: ModelTarget[];
  /** Utiliser la chaîne optimisée sous-agents (plus rapide / local). */
  forSubagent?: boolean;
  maxTokens?: number;
  temperature?: number;
  effort?: 'low' | 'medium' | 'high';
  maxBudgetUsd?: number;
  dlpModeOverride?: DlpMode;
  onToken?: (delta: string) => void;
  signal?: AbortSignal;
}

/**
 * MultiLlmRouter exécute la chaîne de modèles autorisée pour un mode donné :
 * - Vérifie PolicyGate AVANT chaque tentative (impossible de passer par Gemini en mode PRO).
 * - Passe le Bouclier Anti-Fuite (DLP) avant chaque appel Cloud (laisse Ollama local intact).
 * - Bascule automatiquement vers le provider autorisé suivant (ex. Claude -> Ollama Qwen/Gemma).
 * - Ne fait JAMAIS de fallback silencieux : produit un FallbackNotice explicite pour l'UI.
 */
export class MultiLlmRouter {
  private readonly policyGate: PolicyGate;
  private readonly providers: Record<ProviderId, LlmProviderAdapter>;
  private readonly dlpShield?: DlpShield;
  private readonly modelHealth?: ModelHealthRegistry;

  constructor(
    policyGate: PolicyGate,
    providers: Record<ProviderId, LlmProviderAdapter>,
    dlpShield?: DlpShield,
    modelHealth?: ModelHealthRegistry,
  ) {
    this.policyGate = policyGate;
    this.providers = providers;
    this.dlpShield = dlpShield;
    this.modelHealth = modelHealth;
  }

  async route(options: RouteOptions): Promise<RouterResult> {
    const modePolicy = this.policyGate.getPolicy().modes[options.mode];

    // 1. Si un modèle précis est explicitement demandé, on valide EN DUR immédiatement.
    if (options.preferredTarget) {
      this.policyGate.assertProviderAllowed(
        options.mode,
        options.preferredTarget.provider,
      );
    }

    // 2. Construit la chaîne candidate puis filtre en dur tout provider interdit par le mode.
    const baseChain =
      options.customChain ??
      (options.forSubagent
        ? modePolicy.llm.subagentPreferredChain
        : modePolicy.llm.defaultChain);

    const rawChain = options.preferredTarget
      ? [
        options.preferredTarget,
        ...baseChain.filter(
          (t) =>
            !(
              t.provider === options.preferredTarget!.provider &&
              t.model === options.preferredTarget!.model
            ),
        ),
      ]
      : baseChain;

    const { allowed: rawAllowed } = this.policyGate.filterChainForMode(
      options.mode,
      rawChain,
    );

    // Circuit-breaker multi-modèles : relègue en fin de chaîne tout provider récemment en panne/cooldown
    // (sauf si explicitement forcé via preferredTarget en index 0) afin d'éviter toute latence morte.
    const chain = this.modelHealth
      ? (() => {
        const healthy: ModelTarget[] = [];
        const cooled: ModelTarget[] = [];
        for (let idx = 0; idx < rawAllowed.length; idx += 1) {
          const cand = rawAllowed[idx];
          const isExplicitFirst = idx === 0 && Boolean(options.preferredTarget);
          if (!isExplicitFirst && this.modelHealth!.isInCooldown(cand.provider)) {
            cooled.push(cand);
          } else {
            healthy.push(cand);
          }
        }
        return [...healthy, ...cooled];
      })()
      : rawAllowed;

    if (chain.length === 0) {
      throw new PolicyError(
        'POLICY_NO_ALLOWED_PROVIDER',
        `Aucun provider LLM autorisé disponible pour le mode "${options.mode.toUpperCase()}".`,
        { mode: options.mode },
      );
    }

    const attempts: RoutingAttempt[] = [];
    const primaryTarget = chain[0];

    for (let i = 0; i < chain.length; i++) {
      if (options.signal?.aborted) {
        const abortErr = new Error('Génération interrompue par l’utilisateur.');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      const target = chain[i];
      // Double garde-fou défensif avant chaque appel réel
      this.policyGate.assertProviderAllowed(options.mode, target.provider);

      const adapter = this.providers[target.provider];
      const start = Date.now();

      if (!adapter || !adapter.isConfigured()) {
        attempts.push({
          provider: target.provider,
          model: target.model,
          ok: false,
          latencyMs: Date.now() - start,
          error: `Provider "${target.provider}" non configuré.`,
        });
        continue;
      }

      // Bouclier Anti-Fuite (DLP) + Pseudonymisation réversible aller-retour en RAM sur customTerms :
      // s'applique sur tout appel Cloud, JAMAIS sur Ollama 100 % local
      const activeModelTag = `\n\n[Moteur actif pour CE tour : ${target.provider}/${target.model}${adapter.isLocal ? ' (100 % local Ollama, 0 $)' : ' (cloud)'} · mode ${options.mode.toUpperCase()}] Si l’utilisateur demande quel modèle répond actuellement, cite exactement \`${target.provider}/${target.model}\` sans jamais inventer un autre modèle.`;
      let effectiveSystemPrompt = `${options.systemPrompt}${activeModelTag}`;
      let effectiveStaticSys = options.staticSystemPrompt;
      let effectiveDynamicSys = options.dynamicSystemPrompt
        ? `${options.dynamicSystemPrompt}${activeModelTag}`
        : activeModelTag.trim();
      let effectiveMessages = options.messages;
      let dlpReport: DlpScanReport | null = null;
      let pseudonymizer: TurnDlpPseudonymizer | null = null;
      if (this.dlpShield) {
        const dlpCfg = this.dlpShield.getConfig();
        const effectiveDlpMode = options.dlpModeOverride ?? dlpCfg.mode;
        if (
          !adapter.isLocal &&
          dlpCfg.enabled &&
          effectiveDlpMode === 'redact' &&
          dlpCfg.customTerms.length > 0
        ) {
          const cand = new TurnDlpPseudonymizer(dlpCfg.customTerms);
          const sysRes = cand.pseudonymizeText(effectiveSystemPrompt);
          const msgRes = cand.pseudonymizeMessages(effectiveMessages);
          if (cand.getUsedEntityCount() > 0) {
            pseudonymizer = cand;
            effectiveSystemPrompt = sysRes.text;
            effectiveMessages = msgRes.messages;
            if (effectiveStaticSys) {
              effectiveStaticSys = cand.pseudonymizeText(effectiveStaticSys).text;
            }
            if (effectiveDynamicSys) {
              effectiveDynamicSys = cand.pseudonymizeText(effectiveDynamicSys).text;
            }
          }
        }

        const sanitized = this.dlpShield.sanitizeForProvider({
          systemPrompt: effectiveSystemPrompt,
          messages: effectiveMessages,
          isLocalProvider: adapter.isLocal,
          modeOverride: options.dlpModeOverride,
          ollamaAvailable: Boolean(this.providers.ollama?.isConfigured()),
        });
        effectiveSystemPrompt = sanitized.systemPrompt;
        effectiveMessages = sanitized.messages;
        dlpReport = sanitized.report;
        if (!adapter.isLocal && dlpReport && dlpReport.findingsCount > 0) {
          if (effectiveStaticSys) {
            effectiveStaticSys = this.dlpShield.scanText(effectiveStaticSys).redacted;
          }
          if (effectiveDynamicSys) {
            effectiveDynamicSys = this.dlpShield.scanText(effectiveDynamicSys).redacted;
          }
        }
        if (pseudonymizer && pseudonymizer.getUsedEntityCount() > 0 && dlpReport) {
          const pCount = pseudonymizer.getUsedEntityCount();
          const pRepl = pseudonymizer.getPseudonymizedReplacements();
          dlpReport = {
            ...dlpReport,
            applied: true,
            findingsCount: dlpReport.findingsCount + pRepl,
            findings: [
              ...dlpReport.findings,
              {
                category: 'custom_term',
                label: 'Entité confidentielle (pseudonymisée aller-retour)',
                count: pRepl,
              },
            ],
            pseudonymizedCount: pCount,
            summary: dlpReport.summary
              ? `${dlpReport.summary} · ${pCount} entité(s) pseudonymisée(s) aller-retour`
              : `${pCount} entité(s) confidentielle(s) pseudonymisée(s) aller-retour en RAM`,
          };
        }
      }

      const streamRehydrator =
        pseudonymizer && options.onToken
          ? pseudonymizer.createStreamRehydrator(options.onToken)
          : null;

      const req: LlmGenerateRequest = {
        model: target.model,
        systemPrompt: effectiveSystemPrompt,
        staticSystemPrompt: effectiveStaticSys,
        dynamicSystemPrompt: effectiveDynamicSys,
        messages: effectiveMessages,
        tools: options.tools,
        maxTokens: options.maxTokens,
        temperature: options.temperature,
        effort: options.effort,
        maxBudgetUsd: options.maxBudgetUsd,
        onToken: streamRehydrator
          ? (delta) => streamRehydrator.push(delta)
          : options.onToken,
        signal: options.signal,
      };

      try {
        const response = await adapter.generate(req);
        streamRehydrator?.flush();
        if (pseudonymizer && response.text) {
          const reh = pseudonymizer.rehydrateText(response.text);
          if (reh.count > 0) {
            response.text = reh.text;
            if (dlpReport) {
              dlpReport = { ...dlpReport, rehydratedCount: reh.count };
            }
          }
        }
        const latencyMs = Date.now() - start;
        this.modelHealth?.recordCallSuccess(
          target.provider,
          response.model || target.model,
          latencyMs,
        );
        attempts.push({
          provider: target.provider,
          model: target.model,
          ok: true,
          latencyMs,
        });

        let fallbackNotice: FallbackNotice | null = null;
        if (i > 0) {
          const primaryError =
            attempts[0]?.error ?? 'Provider primaire indisponible';
          fallbackNotice = {
            active: true,
            isLocalFallback: adapter.isLocal,
            from: primaryTarget,
            to: target,
            reason: primaryError,
            badge: adapter.isLocal
              ? `⚠️ Fallback local actif : ${target.provider}/${target.model}`
              : `⚠️ Fallback actif : ${target.provider}/${target.model}`,
          };
        }

        return { response, attempts, fallbackNotice, dlpReport };
      } catch (err) {
        if (
          err instanceof DlpBlockedError ||
          options.signal?.aborted ||
          (err instanceof Error && err.name === 'AbortError')
        ) {
          throw err;
        }
        const latencyMs = Date.now() - start;
        const errMsg = err instanceof Error ? err.message : String(err);
        this.modelHealth?.recordCallError(target.provider, target.model, errMsg, latencyMs);
        attempts.push({
          provider: target.provider,
          model: target.model,
          ok: false,
          latencyMs,
          error: errMsg,
        });
      }
    }

    const summary = attempts
      .map((a) => `${a.provider}/${a.model}: ${a.error}`)
      .join(' | ');
    throw new Error(
      `Tous les providers autorisés en mode "${options.mode.toUpperCase()}" ont échoué (${summary}).`,
    );
  }
}
