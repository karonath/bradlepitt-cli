import crypto from 'node:crypto';
import { buildDeterministicSummary } from '../context-coach.js';
import { FolderStore } from '../folder-store.js';
import { MemoryStore } from '../memory-store.js';
import { AdaptiveCapabilityMatrix } from '../model-health.js';
import { PolicyGate } from '../policy-gate.js';
import { MultiLlmRouter } from '../router.js';
import { AutoRoutingProfile, buildSmartChain } from '../smart-router.js';
import {
  ContextSnapshot,
  FolderRecord,
  LlmMessage,
  LlmProviderAdapter,
  MemoryCategory,
  MemoryNote,
  Mode,
  ProviderId,
  SessionRecord,
} from '../types.js';
import { UsageTracker } from '../usage-tracker.js';

export interface CompactSessionResult {
  sessionId: string;
  beforeTokens: number;
  afterTokens: number;
  savedPct: number;
  compactedMessages: number;
  summary: string;
  context: ContextSnapshot;
}

export interface HandoverResult {
  sourceSessionId: string;
  newSession: {
    id: string;
    mode: Mode;
    locked: true;
    createdAt: string;
    banner: string;
  };
  carriedContext: boolean;
  carriedPinsCount: number;
  handoverBrief: string | null;
  context: ContextSnapshot;
}

export interface SessionLifecycleDeps {
  sessions: Map<string, SessionRecord>;
  policyGate: PolicyGate;
  providers: Record<ProviderId, LlmProviderAdapter>;
  router: MultiLlmRouter;
  usageTracker: UsageTracker;
  memoryStore: MemoryStore;
  folderStore: FolderStore;
  getActiveHistoryMessages: (session: SessionRecord) => LlmMessage[];
  getRoutingPolicy: (mode: Mode) => AutoRoutingProfile;
  getCapabilityMatrix: (mode: Mode) => AdaptiveCapabilityMatrix;
  getContextSnapshot: (sessionId: string) => ContextSnapshot;
  createSession: (mode?: Mode, customId?: string, folderId?: string | null) => SessionRecord;
  persistSession: (session: SessionRecord) => void;
}

export async function capitalizeSessionWithDeps(
  deps: SessionLifecycleDeps,
  sessionId: string,
  options: {
    title?: string;
    category?: MemoryCategory;
    tags?: string[];
    promoteToFolder?: boolean;
    permanent?: boolean;
  } = {},
): Promise<{ note: MemoryNote; promotedPin: boolean; folder?: FolderRecord }> {
  const session = deps.sessions.get(sessionId);
  if (!session) throw new Error(`Conversation inconnue : "${sessionId}".`);

  const activeMsgs = deps.getActiveHistoryMessages(session);
  const firstUser = session.messages.find((m) => m.role === 'user')?.content ?? 'Session';
  const defaultTitle =
    options.title?.trim() ||
    firstUser.replace(/^\[[^\]]+\]\s*/, '').replace(/\s+/g, ' ').trim().slice(0, 64) ||
    `Synthèse ${session.mode.toUpperCase()}`;

  let content: string;
  if (activeMsgs.length > 0) {
    const transcript = activeMsgs
      .slice(-10)
      .map(
        (m) => `${m.role === 'user' ? 'UTILISATEUR' : 'BRAD'}: ${m.content.slice(0, 900)}`,
      )
      .join('\n\n');
    try {
      const fastChain = buildSmartChain(
        session.mode,
        'fast',
        deps.policyGate,
        deps.providers,
        deps.getRoutingPolicy(session.mode),
        deps.getCapabilityMatrix(session.mode),
      );
      const routed = await deps.router.route({
        mode: session.mode,
        systemPrompt:
          'Tu capitalises une session en fiche de connaissance réutilisable en français : 4 à 6 puces denses (Décisions actées, Faits/Chiffres clés, Contraintes, Suite). Zéro intro, zéro blabla.',
        messages: [{ role: 'user', content: transcript }],
        customChain: fastChain,
        maxTokens: 450,
        effort: 'low',
      });
      content = routed.response.text.trim();
      deps.usageTracker.record({
        sessionId: session.id,
        sessionTitle: 'Capitalisation mémoire',
        mode: session.mode,
        provider: routed.response.provider,
        model: routed.response.model,
        usage: routed.response.usage,
        source: 'direct',
        routingTier: 'fast',
      });
    } catch {
      content = buildDeterministicSummary(activeMsgs, 6);
    }
  } else {
    content = session.compactedSummary ?? 'Session sans échange encore enregistré.';
  }

  const note = deps.memoryStore.create({
    mode: session.mode,
    title: defaultTitle,
    category: options.category ?? 'decision',
    tags: options.tags ?? [],
    content,
    sourceSessionId: session.id,
    folderId: session.folderId ?? undefined,
    permanent: options.permanent,
  });

  session.summaryForPeers = content.slice(0, 420);
  session.updatedAt = new Date().toISOString();
  deps.persistSession(session);

  let promotedPin = false;
  let folder: FolderRecord | undefined;
  if (options.promoteToFolder && session.folderId) {
    const firstBullet =
      content
        .split('\n')
        .map((l) => l.replace(/^[-*•]\s*/, '').trim())
        .find(Boolean) ?? defaultTitle;
    folder = deps.folderStore.addPin(
      session.folderId,
      `${defaultTitle} : ${firstBullet}`.slice(0, 190),
      'decision',
    );
    promotedPin = true;
  }

  return { note, promotedPin, folder };
}

export async function compactSessionWithDeps(
  deps: SessionLifecycleDeps,
  sessionId: string,
): Promise<CompactSessionResult> {
  const session = deps.sessions.get(sessionId);
  if (!session) {
    throw new Error(`Conversation inconnue : "${sessionId}".`);
  }

  const beforeSnap = deps.getContextSnapshot(sessionId);
  const keepRecent = 2;
  const startIdx = session.compactedUpToIndex ?? 0;
  const endIdx = Math.max(startIdx, session.messages.length - keepRecent);

  const toCompact = session.messages
    .slice(startIdx, endIdx)
    .filter((m) => !m.excluded);

  if (toCompact.length === 0) {
    return {
      sessionId,
      beforeTokens: beforeSnap.estimatedTokens,
      afterTokens: beforeSnap.estimatedTokens,
      savedPct: 0,
      compactedMessages: 0,
      summary: session.compactedSummary ?? 'Aucun tour ancien à compacter.',
      context: beforeSnap,
    };
  }

  const transcript = toCompact
    .map(
      (m) => `${m.role === 'user' ? 'UTILISATEUR' : 'BRAD'}: ${m.content.slice(0, 1200)}`,
    )
    .join('\n\n');

  const prevSummary = session.compactedSummary
    ? `Résumé précédent à fusionner :\n${session.compactedSummary}\n\n`
    : '';

  let summary: string;
  try {
    const fastChain = buildSmartChain(
      session.mode,
      'fast',
      deps.policyGate,
      deps.providers,
      deps.getRoutingPolicy(session.mode),
      deps.getCapabilityMatrix(session.mode),
    );
    const routed = await deps.router.route({
      mode: session.mode,
      systemPrompt:
        'Tu es un compresseur de contexte technique. Produis un résumé ultra-dense en français de 5 à 7 puces maximum structuré en : Décisions actées, Faits clés, Points ouverts. Zéro blabla, zéro introduction.',
      messages: [
        {
          role: 'user',
          content: `${prevSummary}Échanges à compacter :\n${transcript}`,
        },
      ],
      customChain: fastChain,
      maxTokens: 450,
    });
    summary = routed.response.text.trim();
    deps.usageTracker.record({
      sessionId: session.id,
      sessionTitle: 'Compactage contexte',
      mode: session.mode,
      provider: routed.response.provider,
      model: routed.response.model,
      usage: routed.response.usage,
      source: 'direct',
      routingTier: 'fast',
    });
  } catch {
    summary = buildDeterministicSummary(toCompact, 6);
  }

  session.compactedSummary = summary;
  session.compactedUpToIndex = endIdx;
  session.updatedAt = new Date().toISOString();
  deps.persistSession(session);

  const afterSnap = deps.getContextSnapshot(sessionId);
  const savedPct =
    beforeSnap.estimatedTokens > 0
      ? Math.max(
          0,
          Math.round(
            ((beforeSnap.estimatedTokens - afterSnap.estimatedTokens) /
              beforeSnap.estimatedTokens) *
              100,
          ),
        )
      : 0;

  return {
    sessionId,
    beforeTokens: beforeSnap.estimatedTokens,
    afterTokens: afterSnap.estimatedTokens,
    savedPct,
    compactedMessages: toCompact.length,
    summary,
    context: afterSnap,
  };
}

export async function handoverToNewSessionWithDeps(
  deps: SessionLifecycleDeps,
  sessionId: string,
  options: { targetMode?: Mode; carryContext?: boolean } = {},
): Promise<HandoverResult> {
  const source = deps.sessions.get(sessionId);
  if (!source) {
    throw new Error(`Conversation inconnue : "${sessionId}".`);
  }

  const targetMode: Mode = options.targetMode ?? source.mode;
  const sameMode = targetMode === source.mode;
  const shouldCarry = sameMode && options.carryContext !== false;

  const nextSession = deps.createSession(
    targetMode,
    undefined,
    sameMode ? source.folderId ?? null : null,
  );
  nextSession.defaultDepth = source.defaultDepth ?? 'balanced';

  let handoverBrief: string | null = null;
  let carriedPinsCount = 0;

  if (shouldCarry) {
    const copiedPins = (source.pins ?? []).map((p) => ({
      ...p,
      id: `pin_${crypto.randomBytes(4).toString('hex')}`,
    }));
    nextSession.pins = copiedPins;
    carriedPinsCount = copiedPins.length;

    const activeMsgs = deps.getActiveHistoryMessages(source);
    if (activeMsgs.length > 0 || source.compactedSummary) {
      const transcript = activeMsgs
        .slice(-10)
        .map(
          (m) => `${m.role === 'user' ? 'UTILISATEUR' : 'BRAD'}: ${m.content.slice(0, 1000)}`,
        )
        .join('\n\n');
      const prev = source.compactedSummary
        ? `Résumé existant :\n${source.compactedSummary}\n\n`
        : '';
      try {
        const fastChain = buildSmartChain(
          targetMode,
          'fast',
          deps.policyGate,
          deps.providers,
          deps.getRoutingPolicy(targetMode),
          deps.getCapabilityMatrix(targetMode),
        );
        const routed = await deps.router.route({
          mode: targetMode,
          systemPrompt:
            'Tu rédiges un brief de reprise (Handover) ultra-compact en français : 4 à 6 puces max (Objectif, Décisions actées, Prochaine action). Zéro blabla.',
          messages: [
            {
              role: 'user',
              content: `${prev}Derniers échanges à transmettre à la nouvelle session :\n${transcript}`,
            },
          ],
          customChain: fastChain,
          maxTokens: 350,
        });
        handoverBrief = routed.response.text.trim();
        deps.usageTracker.record({
          sessionId: nextSession.id,
          sessionTitle: 'Handover nouvelle session',
          mode: targetMode,
          provider: routed.response.provider,
          model: routed.response.model,
          usage: routed.response.usage,
          source: 'direct',
          routingTier: 'fast',
        });
      } catch {
        handoverBrief = source.compactedSummary ?? buildDeterministicSummary(activeMsgs, 5);
      }
      nextSession.compactedSummary = handoverBrief;
    }
    deps.persistSession(nextSession);
  }

  const context = deps.getContextSnapshot(nextSession.id);
  return {
    sourceSessionId: source.id,
    newSession: {
      id: nextSession.id,
      mode: nextSession.mode,
      locked: nextSession.locked,
      createdAt: nextSession.createdAt,
      banner: `🔒 Session verrouillée : ${nextSession.mode.toUpperCase()}`,
    },
    carriedContext: shouldCarry,
    carriedPinsCount,
    handoverBrief,
    context,
  };
}
