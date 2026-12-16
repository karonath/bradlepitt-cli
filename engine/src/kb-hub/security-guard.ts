import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DlpShield } from '../dlp-shield.js';
import {
  KbActor,
  KbAntiExfiltrationPolicy,
  KbAuditEntry,
  KbDlpPolicyMode,
  KbEndpointProfile,
  KbError,
  KbRole,
  KbZone,
} from './types.js';

export const DEFAULT_ANTI_EXFILTRATION: KbAntiExfiltrationPolicy = {
  windowMs: 5 * 60 * 1000, // 5 minutes
  maxReadsPerWindow: 40,
  maxBytesPerWindow: 2 * 1024 * 1024, // 2 Mo / 5 min / acteur / tenant
  maxDownloadUrlsPerWindow: 15,
};

export type KbActionPermission =
  | 'read'
  | 'write_inbox'
  | 'write_verified'
  | 'promote'
  | 'upload_asset'
  | 'download_asset'
  | 'rollback'
  | 'manage_tenant'
  | 'read_audit';

const ROLE_PERMISSIONS: Record<KbRole, Set<KbActionPermission>> = {
  reader: new Set<KbActionPermission>(['read', 'download_asset']),
  agent_ingest: new Set<KbActionPermission>(['read', 'write_inbox', 'upload_asset']),
  contributor: new Set<KbActionPermission>([
    'read',
    'write_inbox',
    'write_verified',
    'promote',
    'upload_asset',
    'download_asset',
    'rollback',
  ]),
  admin: new Set<KbActionPermission>([
    'read',
    'write_inbox',
    'write_verified',
    'promote',
    'upload_asset',
    'download_asset',
    'rollback',
    'manage_tenant',
    'read_audit',
  ]),
};

const PROFILE_ALLOWED_PERMISSIONS: Record<KbEndpointProfile, Set<KbActionPermission>> = {
  dynamic: ROLE_PERMISSIONS.admin,
  readonly: new Set<KbActionPermission>(['read', 'download_asset']),
  agent_ingest: new Set<KbActionPermission>(['read', 'write_inbox', 'upload_asset']),
  contributor: ROLE_PERMISSIONS.contributor,
  admin: ROLE_PERMISSIONS.admin,
};

export interface KbSecurityGuardOptions {
  auditLogPath?: string;
  dlpMode?: KbDlpPolicyMode;
  customDlpTerms?: string[];
  antiExfiltration?: Partial<KbAntiExfiltrationPolicy>;
  /** Horloge injectable pour les tests unitaires */
  nowMs?: () => number;
}

interface ActorWindowState {
  reads: Array<{ ts: number; bytes: number }>;
  downloads: number[];
}

/**
 * Garde-fou de sécurité centralisé du Knowledge Hub (100 % côté serveur) :
 * 1. RBAC strict par rôle, profil d'endpoint MCP, type d'acteur (`human` vs `agent`) et tenant.
 * 2. DLP bloquant ou rédacteur obligatoire avant toute persistance (secrets, IBAN, CB, NIR, termes).
 * 3. Anti-exfiltration actif (quotas de lecture/téléchargement + détection de rafale `anomaly_bulk_read`).
 * 4. Journal d'audit NDJSON append-only (`chmod 0600`).
 */
export class KbSecurityGuard {
  private readonly auditLogPath?: string;
  private readonly dlp: DlpShield;
  private readonly dlpMode: KbDlpPolicyMode;
  private readonly antiExfil: KbAntiExfiltrationPolicy;
  private readonly nowMs: () => number;
  private readonly windows = new Map<string, ActorWindowState>();
  private readonly auditRing: KbAuditEntry[] = [];

  constructor(options: KbSecurityGuardOptions = {}) {
    this.auditLogPath = options.auditLogPath ? path.resolve(options.auditLogPath) : undefined;
    this.dlpMode = options.dlpMode ?? 'block';
    this.dlp = new DlpShield();
    this.dlp.updateConfig({
      enabled: this.dlpMode !== 'off',
      mode: this.dlpMode === 'off' ? 'off' : this.dlpMode,
      detectSecrets: true,
      detectIban: true,
      detectCards: true,
      detectNir: true,
      customTerms: options.customDlpTerms ?? [],
    });
    this.antiExfil = {
      ...DEFAULT_ANTI_EXFILTRATION,
      ...(options.antiExfiltration ?? {}),
    };
    this.nowMs = options.nowMs ?? (() => Date.now());
    if (this.auditLogPath) {
      fs.mkdirSync(path.dirname(this.auditLogPath), { recursive: true, mode: 0o700 });
      this.loadAuditTail();
    }
  }

  private loadAuditTail(): void {
    if (!this.auditLogPath || !fs.existsSync(this.auditLogPath)) return;
    try {
      const lines = fs
        .readFileSync(this.auditLogPath, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(-300);
      for (const line of lines) {
        try {
          const parsed = JSON.parse(line) as KbAuditEntry;
          if (parsed?.eventId && parsed?.action) this.auditRing.push(parsed);
        } catch {
          // Ignore ligne corrompue
        }
      }
    } catch {
      // Non bloquant
    }
  }

  recordAudit(entry: Omit<KbAuditEntry, 'timestamp' | 'eventId'>): KbAuditEntry {
    const full: KbAuditEntry = {
      timestamp: new Date(this.nowMs()).toISOString(),
      eventId: `aud_${crypto.randomBytes(5).toString('hex')}`,
      ...entry,
    };
    this.auditRing.push(full);
    if (this.auditRing.length > 500) {
      this.auditRing.splice(0, this.auditRing.length - 500);
    }
    if (this.auditLogPath) {
      try {
        fs.appendFileSync(this.auditLogPath, `${JSON.stringify(full)}\n`, {
          encoding: 'utf8',
          mode: 0o600,
        });
      } catch {
        // Non bloquant
      }
    }
    return full;
  }

  listAudit(options: { limit?: number; tenant?: string; status?: KbAuditEntry['status'] } = {}): KbAuditEntry[] {
    const limit = Math.max(1, Math.min(200, options.limit ?? 50));
    let items = this.auditRing;
    if (options.tenant) {
      items = items.filter((e) => e.tenant === options.tenant);
    }
    if (options.status) {
      items = items.filter((e) => e.status === options.status);
    }
    return items.slice(-limit);
  }

  canPerform(
    actor: KbActor,
    permission: KbActionPermission,
    profile: KbEndpointProfile = 'dynamic',
    tenant?: string,
  ): boolean {
    if (!ROLE_PERMISSIONS[actor.role]?.has(permission)) return false;
    if (!PROFILE_ALLOWED_PERMISSIONS[profile]?.has(permission)) return false;
    // Règle dure anti-pollution : un agent autonome ne peut JAMAIS écrire directement dans verified/,
    // promouvoir sans humain, faire rollback ou purger un tenant.
    if (
      actor.actorType === 'agent' &&
      (permission === 'write_verified' ||
        permission === 'promote' ||
        permission === 'manage_tenant' ||
        permission === 'rollback')
    ) {
      return false;
    }
    if (tenant) {
      if (!actor.allowedTenants.includes('*') && !actor.allowedTenants.includes(tenant)) {
        return false;
      }
    }
    return true;
  }

  assertAuthorized(
    actor: KbActor,
    permission: KbActionPermission,
    options: { profile?: KbEndpointProfile; tenant?: string; actionLabel: string; path?: string },
  ): void {
    const profile = options.profile ?? 'dynamic';
    if (!this.canPerform(actor, permission, profile, options.tenant)) {
      this.recordAudit({
        actorId: actor.id,
        actorType: actor.actorType,
        role: actor.role,
        action: options.actionLabel,
        tenant: options.tenant,
        path: options.path,
        status: 'denied',
        detail: `Permission "${permission}" refusée (role=${actor.role}, actorType=${actor.actorType}, profile=${profile}${options.tenant ? `, tenant=${options.tenant}` : ''}).`,
      });
      throw new KbError(
        'FORBIDDEN',
        `Accès refusé pour "${options.actionLabel}" (rôle=${actor.role}, type=${actor.actorType}, profil=${profile}).`,
        403,
        { permission, role: actor.role, actorType: actor.actorType, profile, tenant: options.tenant },
      );
    }
  }

  assertCanWriteZone(
    actor: KbActor,
    zone: KbZone,
    options: { profile?: KbEndpointProfile; tenant: string; path: string },
  ): void {
    const perm: KbActionPermission = zone === 'verified' ? 'write_verified' : 'write_inbox';
    this.assertAuthorized(actor, perm, {
      profile: options.profile,
      tenant: options.tenant,
      actionLabel: `write:${zone}`,
      path: options.path,
    });
  }

  /**
   * Filtre DLP obligatoire côté serveur avant toute persistance Markdown ou ingestion binaire.
   */
  inspectAndSanitizeContent(
    text: string,
    context: { actor: KbActor; tenant: string; path: string; action: string },
  ): { content: string; redactedCount: number } {
    if (this.dlpMode === 'off') {
      return { content: text, redactedCount: 0 };
    }
    const { redacted, findings } = this.dlp.scanText(text);
    const findingList = Array.from(findings.values());
    const totalCount = findingList.reduce((sum, f) => sum + f.count, 0);
    if (totalCount === 0) {
      return { content: text, redactedCount: 0 };
    }

    const summary = findingList.map((f) => `${f.label} (x${f.count})`).join(', ');
    if (this.dlpMode === 'block') {
      this.recordAudit({
        actorId: context.actor.id,
        actorType: context.actor.actorType,
        role: context.actor.role,
        action: context.action,
        tenant: context.tenant,
        path: context.path,
        status: 'blocked_dlp',
        detail: `Écriture bloquée par DLP serveur : ${summary}`,
      });
      throw new KbError(
        'DLP_BLOCKED',
        `Contenu refusé par le bouclier DLP serveur (${totalCount} élément(s) sensible(s) : ${summary}). Retire les secrets/PII avant écriture.`,
        422,
        { findingsCount: totalCount, findings: findingList },
      );
    }

    this.recordAudit({
      actorId: context.actor.id,
      actorType: context.actor.actorType,
      role: context.actor.role,
      action: `${context.action}:dlp_redact`,
      tenant: context.tenant,
      path: context.path,
      status: 'ok',
      detail: `DLP serveur a masqué ${totalCount} élément(s) : ${summary}`,
    });
    return { content: redacted, redactedCount: totalCount };
  }

  /**
   * Anti-exfiltration actif sur les lectures & générations d'URLs de téléchargement.
   */
  checkReadQuota(
    actor: KbActor,
    tenant: string,
    bytesRead: number,
    options: { kind: 'read' | 'download_url'; path?: string },
  ): void {
    const now = this.nowMs();
    const cutoff = now - this.antiExfil.windowMs;
    const key = `${actor.id}::${tenant}`;
    let st = this.windows.get(key);
    if (!st) {
      st = { reads: [], downloads: [] };
      this.windows.set(key, st);
    }

    st.reads = st.reads.filter((r) => r.ts >= cutoff);
    st.downloads = st.downloads.filter((ts) => ts >= cutoff);

    if (options.kind === 'download_url') {
      if (st.downloads.length >= this.antiExfil.maxDownloadUrlsPerWindow) {
        this.recordAudit({
          actorId: actor.id,
          actorType: actor.actorType,
          role: actor.role,
          action: 'anomaly_bulk_download',
          tenant,
          path: options.path,
          status: 'anomaly',
          detail: `Quota de téléchargements dépassé (${st.downloads.length}/${this.antiExfil.maxDownloadUrlsPerWindow} sur ${Math.round(this.antiExfil.windowMs / 1000)}s).`,
        });
        throw new KbError(
          'RATE_LIMITED',
          `Anti-exfiltration : trop de liens de téléchargement générés pour le tenant "${tenant}". Réessaie plus tard.`,
          429,
        );
      }
      st.downloads.push(now);
      return;
    }

    const totalBytes = st.reads.reduce((sum, r) => sum + r.bytes, 0) + Math.max(0, bytesRead);
    if (
      st.reads.length >= this.antiExfil.maxReadsPerWindow ||
      totalBytes > this.antiExfil.maxBytesPerWindow
    ) {
      this.recordAudit({
        actorId: actor.id,
        actorType: actor.actorType,
        role: actor.role,
        action: 'anomaly_bulk_read',
        tenant,
        path: options.path,
        status: 'anomaly',
        detail: `Comportement anormal détecté (reads=${st.reads.length}/${this.antiExfil.maxReadsPerWindow}, bytes=${totalBytes}/${this.antiExfil.maxBytesPerWindow}).`,
      });
      throw new KbError(
        'RATE_LIMITED',
        `Anti-exfiltration : rafale de lectures bloquée sur le tenant "${tenant}" (alerte enregistrée dans le journal d’audit).`,
        429,
      );
    }

    st.reads.push({ ts: now, bytes: Math.max(0, bytesRead) });
  }
}
