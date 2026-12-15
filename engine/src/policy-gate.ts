import fs from 'node:fs';
import path from 'node:path';
import {
  AutonomyTier,
  ConnectorScope,
  FilesystemScope,
  FilesystemZones,
  Mode,
  ModelTarget,
  PolicyConfig,
  PolicyError,
  ProviderId,
} from './types.js';

/**
 * PolicyGate applique les règles de sécurité PRO/PERSO EN DUR (déterministe,
 * non contournable par le LLM) :
 * - 1 conversation = 1 mode verrouillé à la création
 * - Blocage physique des providers interdits (ex. Gemini en mode PRO)
 * - Étanchéité des connecteurs (PRO vs PERSO)
 * - Étanchéité du système de fichiers (zéro écriture PRO dans PERSO ou le repo générique)
 * - Classification des actions par palier d'autonomie (Tiers 0 / 1 / 2)
 */
export class PolicyGate {
  private policy: PolicyConfig;
  private readonly sessionModes = new Map<string, Mode>();

  constructor(policy: PolicyConfig, initialSessions?: Record<string, Mode>) {
    this.policy = policy;
    if (initialSessions) {
      for (const [id, mode] of Object.entries(initialSessions)) {
        this.sessionModes.set(id, mode);
      }
    }
  }

  getPolicy(): PolicyConfig {
    return this.policy;
  }

  reloadPolicy(nextPolicy: PolicyConfig): void {
    this.policy = nextPolicy;
  }

  isProviderAllowed(mode: Mode, provider: ProviderId): boolean {
    const modePolicy = this.policy.modes[mode];
    if (!modePolicy) return false;
    return (
      !modePolicy.llm.deniedProviders.includes(provider) &&
      modePolicy.llm.allowedProviders.includes(provider)
    );
  }

  /**
   * Verrouille définitivement une conversation dans un mode à son ouverture.
   * Si la conversation existe déjà dans un autre mode, refuse en dur.
   */
  lockSession(conversationId: string, requestedMode: Mode): Mode {
    const existing = this.sessionModes.get(conversationId);
    if (existing !== undefined) {
      if (existing !== requestedMode && this.policy.session.lockModeOnStart) {
        throw new PolicyError(
          'POLICY_SESSION_MODE_LOCKED',
          `La conversation "${conversationId}" est verrouillée en mode "${existing.toUpperCase()}". Impossible de basculer vers "${requestedMode.toUpperCase()}" : ouvrez une nouvelle conversation.`,
          { conversationId, lockedMode: existing, requestedMode },
        );
      }
      return existing;
    }

    this.sessionModes.set(conversationId, requestedMode);
    return requestedMode;
  }

  getSessionMode(conversationId: string): Mode | undefined {
    return this.sessionModes.get(conversationId);
  }

  /**
   * Refuse explicitement tout changement de mode sur une conversation verrouillée.
   */
  assertModeSwitchForbidden(conversationId: string, targetMode: Mode): void {
    const existing = this.sessionModes.get(conversationId);
    if (!existing) {
      return;
    }
    if (existing !== targetMode && this.policy.session.lockModeOnStart) {
      throw new PolicyError(
        'POLICY_SESSION_MODE_LOCKED',
        `Changement de mode interdit sur la conversation verrouillée "${conversationId}" (${existing.toUpperCase()} -> ${targetMode.toUpperCase()}).`,
        { conversationId, lockedMode: existing, targetMode },
      );
    }
  }

  /**
   * Vérifie qu'un provider LLM est autorisé pour le mode donné.
   * En mode PRO, Gemini est physiquement refusé.
   */
  assertProviderAllowed(mode: Mode, provider: ProviderId): void {
    const modePolicy = this.policy.modes[mode];
    if (
      modePolicy.llm.deniedProviders.includes(provider) ||
      !modePolicy.llm.allowedProviders.includes(provider)
    ) {
      throw new PolicyError(
        'POLICY_DENIED_PROVIDER',
        `Provider "${provider}" interdit en mode "${mode.toUpperCase()}". Providers autorisés : ${modePolicy.llm.allowedProviders.join(', ')}.`,
        {
          mode,
          provider,
          allowedProviders: modePolicy.llm.allowedProviders,
          deniedProviders: modePolicy.llm.deniedProviders,
        },
      );
    }
  }

  /**
   * Filtre une chaîne de modèles pour ne garder que les providers autorisés
   * par le mode. Empêche tout fallback vers un modèle interdit (ex. PRO -> Gemini).
   */
  filterChainForMode(mode: Mode, chain: ModelTarget[]): {
    allowed: ModelTarget[];
    blocked: ModelTarget[];
  } {
    const modePolicy = this.policy.modes[mode];
    const allowed: ModelTarget[] = [];
    const blocked: ModelTarget[] = [];

    for (const target of chain) {
      const isDenied = modePolicy.llm.deniedProviders.includes(target.provider);
      const isAllowed = modePolicy.llm.allowedProviders.includes(target.provider);
      if (!isDenied && isAllowed) {
        allowed.push(target);
      } else {
        blocked.push(target);
      }
    }

    return { allowed, blocked };
  }

  /**
   * Vérifie qu'un connecteur MCP/API de scope donné est utilisable dans le mode.
   */
  assertConnectorScopeAllowed(mode: Mode, scope: ConnectorScope): void {
    const modePolicy = this.policy.modes[mode];
    if (
      modePolicy.connectors.deniedScopes.includes(scope) ||
      !modePolicy.connectors.allowedScopes.includes(scope)
    ) {
      throw new PolicyError(
        'POLICY_DENIED_SCOPE',
        `Connecteur de périmètre "${scope}" bloqué en mode "${mode.toUpperCase()}".`,
        { mode, scope },
      );
    }
  }

  /**
   * Résout les liens symboliques réels (ou le parent existant le plus proche pour une écriture)
   * afin d'empêcher tout contournement d'étanchéité PRO <-> PERSO via symlink.
   */
  private resolveCanonicalPath(targetPath: string): string {
    const abs = path.resolve(targetPath);
    try {
      return fs.realpathSync(abs);
    } catch {
      // Le fichier n'existe pas encore (ex. écriture) : remonte au parent existant
      const tail: string[] = [];
      let cur = abs;
      while (cur !== path.dirname(cur)) {
        tail.unshift(path.basename(cur));
        cur = path.dirname(cur);
        try {
          const realParent = fs.realpathSync(cur);
          return path.join(realParent, ...tail);
        } catch {
          // Continue de remonter
        }
      }
      return abs;
    }
  }

  /**
   * Détermine le périmètre d'un chemin sur le disque, puis vérifie l'accès lecture/écriture.
   */
  classifyPath(targetPath: string, zones: FilesystemZones): FilesystemScope {
    const resolved = this.resolveCanonicalPath(targetPath);

    const isInside = (root: string): boolean => {
      const resolvedRoot = this.resolveCanonicalPath(root);
      return (
        resolved === resolvedRoot ||
        resolved.startsWith(resolvedRoot + path.sep)
      );
    };

    if (zones.proRoots.some(isInside)) {
      return 'pro';
    }
    if (zones.persoRoots.some(isInside)) {
      return 'perso';
    }
    if (isInside(zones.genericRepoRoot)) {
      return 'generic_repo';
    }
    return 'common';
  }

  assertFileAccessAllowed(
    mode: Mode,
    operation: 'read' | 'write',
    targetPath: string,
    zones: FilesystemZones,
  ): void {
    const scope = this.classifyPath(targetPath, zones);
    const modePolicy = this.policy.modes[mode];
    const deniedList =
      operation === 'read'
        ? modePolicy.filesystem.readDeniedScopes ?? []
        : modePolicy.filesystem.writeDeniedScopes ?? [];

    if (deniedList.includes(scope)) {
      throw new PolicyError(
        'POLICY_DENIED_PATH',
        `Accès "${operation}" refusé sur "${targetPath}" (zone "${scope}") en mode "${mode.toUpperCase()}".`,
        { mode, operation, targetPath, scope },
      );
    }
  }

  /**
   * Retourne le palier d'autonomie d'une action (défaut fail-safe : Tier 2 strict).
   */
  evaluateActionTier(actionName: string): AutonomyTier {
    if (this.policy.autonomyTiers.tier0_autonomous.includes(actionName)) {
      return 'tier0_autonomous';
    }
    if (this.policy.autonomyTiers.tier1_batch_approval.includes(actionName)) {
      return 'tier1_batch_approval';
    }
    return 'tier2_strict_approval';
  }
}
