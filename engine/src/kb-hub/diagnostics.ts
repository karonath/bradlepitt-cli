import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { KbSecurityGuard } from './security-guard.js';
import { FsGitKbStorageAdapter } from './storage-fs-git.js';
import { isLoopbackHost } from './standalone.js';

export type DiagnosticSeverity = 'ok' | 'warn' | 'fail' | 'fixed';

export interface KbDiagnosticCheck {
  id: string;
  label: string;
  status: DiagnosticSeverity;
  detail: string;
  remediation?: string;
  workaround?: string;
}

export interface KbProactiveInitiative {
  id: string;
  priority: 'high' | 'medium' | 'low';
  title: string;
  reason: string;
  suggestedCommand: string;
  workaroundIfBlocked?: string;
}

export interface KbDiagnosticsReport {
  checkedAt: string;
  rootDir: string;
  target: 'local' | 'ha';
  overallStatus: 'ok' | 'warn' | 'fail';
  checks: KbDiagnosticCheck[];
  initiatives: KbProactiveInitiative[];
  stats: {
    tenantsCount: number;
    verifiedDocs: number;
    pendingInbox: number;
    archivedTenants: number;
    auditAnomalies: number;
    auditDlpBlocks: number;
  };
}

export interface RunKbDiagnosticsOptions {
  rootDir: string;
  target?: 'local' | 'ha';
  host?: string;
  authMode?: 'local' | 'oidc' | 'hybrid';
  autoFix?: boolean;
  /** URL HTTP optionnelle du serveur MCP pour tester /health en direct */
  serverUrl?: string;
}

function checkFilePerm0600(filePath: string): boolean | null {
  if (!fs.existsSync(filePath)) return null;
  if (process.platform === 'win32') return true;
  const mode = fs.statSync(filePath).mode & 0o777;
  return (mode & 0o077) === 0;
}

/**
 * Moteur d'auto-diagnostic, d'auto-réparation et d'initiatives proactives (0 token)
 * pour le Knowledge Hub — couvre aussi bien le mode local/mono-nœud que le pré-vol
 * Multi-Nœuds HA / Multi-Lambda (`target: 'ha'`).
 */
export async function runKbHubDiagnostics(
  options: RunKbDiagnosticsOptions,
): Promise<KbDiagnosticsReport> {
  const rootDir = path.resolve(options.rootDir);
  const target = options.target ?? 'local';
  const host = options.host ?? '127.0.0.1';
  const authMode = options.authMode ?? 'local';
  const autoFix = Boolean(options.autoFix);

  const checks: KbDiagnosticCheck[] = [];
  const initiatives: KbProactiveInitiative[] = [];

  // 1. Prérequis runtime : Node >= 22 + Git
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  checks.push({
    id: 'runtime_node',
    label: 'Runtime Node.js >= 22 (SQLite FTS5 natif)',
    status: nodeMajor >= 22 ? 'ok' : 'fail',
    detail: `Node.js v${process.versions.node}`,
    ...(nodeMajor < 22 ? { remediation: 'Installer Node.js >= 22 (ex. brew install node@22).' } : {}),
  });

  const gitCheck = spawnSync('git', ['--version'], { encoding: 'utf8' });
  const gitOk = gitCheck.status === 0;
  checks.push({
    id: 'runtime_git',
    label: 'Git CLI disponible (versioning headless)',
    status: gitOk ? 'ok' : 'fail',
    detail: gitOk ? (gitCheck.stdout || '').trim() : 'git introuvable dans PATH',
    ...(!gitOk
      ? {
          remediation: 'Installer Git (xcode-select --install sur macOS, apt install git sur Linux).',
          workaround:
            'En cible HA Multi-Lambda, utiliser `brad kb blueprint ha-aws` (S3 Versioning + DynamoDB, zéro dépendance Git).',
        }
      : {}),
  });

  // 1b. Sonde live HTTP /health si une URL serveur est fournie
  if (options.serverUrl) {
    const cleanUrl = options.serverUrl.replace(/\/$/, '');
    let liveOk = false;
    let liveDetail = `Serveur non joignable sur ${cleanUrl}`;
    try {
      const res = await fetch(`${cleanUrl}/health`, { signal: AbortSignal.timeout(1200) });
      if (res.ok) {
        const data = (await res.json().catch(() => ({}))) as {
          service?: string;
          tenantsCount?: number;
          dlpMode?: string;
        };
        if (data?.service === 'brad-kb-hub') {
          liveOk = true;
          liveDetail = `En ligne sur ${cleanUrl} (${data.tenantsCount ?? '?'} tenant(s) · DLP ${data.dlpMode ?? '?'})`;
        }
      }
    } catch {
      // Hors ligne
    }
    checks.push({
      id: 'server_live',
      label: 'Serveur MCP HTTP joignable (/health)',
      status: liveOk ? 'ok' : 'warn',
      detail: liveDetail,
      ...(!liveOk
        ? {
            remediation: `Démarrer en arrière-plan : \`brad kb start "${rootDir}" --tenants client-a\`.`,
          }
        : {}),
    });
  }

  const hubExists = fs.existsSync(path.join(rootDir, 'kb-hub.manifest.json'));
  if (!hubExists) {
    checks.push({
      id: 'hub_initialized',
      label: 'Répertoire Knowledge Hub initialisé',
      status: 'warn',
      detail: `Aucun manifeste trouvé dans ${rootDir}`,
      remediation: `Lancer \`brad kb start "${rootDir}" --tenants client-a\`.`,
    });
    initiatives.push({
      id: 'init_first_hub',
      priority: 'high',
      title: 'Laisser Brad démarrer et cadrer ton premier hub étape par étape',
      reason: 'Aucun Knowledge Hub n’est encore initialisé dans ce répertoire.',
      suggestedCommand: `brad kb guide -p`,
      workaroundIfBlocked: 'Ou démarrer directement en 1 commande : `brad kb start --tenants client-a` · Démo sans disque : `brad kb demo`.',
    });
    return {
      checkedAt: new Date().toISOString(),
      rootDir,
      target,
      overallStatus: checks.some((c) => c.status === 'fail') ? 'fail' : 'warn',
      checks,
      initiatives,
      stats: {
        tenantsCount: 0,
        verifiedDocs: 0,
        pendingInbox: 0,
        archivedTenants: 0,
        auditAnomalies: 0,
        auditDlpBlocks: 0,
      },
    };
  }

  const storage = new FsGitKbStorageAdapter(rootDir);
  try {
    const manifest = storage.getManifest();
    const security = new KbSecurityGuard({
      auditLogPath: path.join(rootDir, 'audit.ndjson'),
      dlpMode: manifest.dlpMode,
      customDlpTerms: manifest.customDlpTerms,
      antiExfiltration: manifest.antiExfiltration,
    });

    // 2. Politique DLP serveur
    const dlpStatus: DiagnosticSeverity =
      manifest.dlpMode === 'block' ? 'ok' : manifest.dlpMode === 'redact' ? 'warn' : 'fail';
    checks.push({
      id: 'dlp_policy',
      label: 'Bouclier DLP côté serveur',
      status: dlpStatus,
      detail: `mode=${manifest.dlpMode}`,
      ...(dlpStatus !== 'ok'
        ? {
            remediation: 'Passer en `--dlp block` pour bloquer tout secret ou PII avant écriture.',
          }
        : {}),
    });

    // 3. Permissions fichiers sensibles (chmod 0600)
    const sensitiveFiles = [
      path.join(rootDir, 'kb-hub.manifest.json'),
      path.join(rootDir, 'kb-tokens.json'),
      path.join(rootDir, 'audit.ndjson'),
    ];
    const looseFiles: string[] = [];
    for (const f of sensitiveFiles) {
      const okPerm = checkFilePerm0600(f);
      if (okPerm === false) {
        if (autoFix) {
          try {
            fs.chmodSync(f, 0o600);
          } catch {
            looseFiles.push(path.basename(f));
          }
        } else {
          looseFiles.push(path.basename(f));
        }
      }
    }
    checks.push({
      id: 'file_permissions',
      label: 'Permissions strictes 0600 sur jetons, manifeste et audit',
      status: looseFiles.length === 0 ? (autoFix ? 'ok' : 'ok') : 'warn',
      detail:
        looseFiles.length === 0
          ? 'Tous les fichiers sensibles sont restreints au propriétaire (0600).'
          : `Permissions trop larges sur : ${looseFiles.join(', ')}`,
      ...(looseFiles.length > 0
        ? { remediation: `Relancer \`brad kb doctor "${rootDir}" --fix\` pour durcir en 0600.` }
        : {}),
    });

    // 4. Sécurité d'exposition réseau
    const unsafeNetwork = !isLoopbackHost(host) && authMode === 'local';
    checks.push({
      id: 'network_auth_guard',
      label: 'Sécurité exposition réseau & authentification',
      status: unsafeNetwork ? 'fail' : 'ok',
      detail: `host=${host} · auth=${authMode}`,
      ...(unsafeNetwork
        ? {
            remediation: 'Activer `--auth oidc --issuer <url>` avant toute exposition hors 127.0.0.1.',
            workaround:
              'Si l’admin IAM n’a pas encore créé l’App Registration : générer la fiche `brad kb blueprint oidc` et placer le hub derrière un reverse-proxy TLS/OAuth2.',
          }
        : {}),
    });

    // 5. Intégrité index SQLite FTS5 + auto-réparation
    const indexPath = path.join(rootDir, '.kb-index.db');
    let indexOk = fs.existsSync(indexPath);
    if (indexOk) {
      try {
        await storage.search('global', 'knowledge');
      } catch {
        indexOk = false;
      }
    }
    if (!indexOk && autoFix) {
      const rep = await storage.reindexAll();
      checks.push({
        id: 'fts5_index',
        label: 'Index SQLite FTS5',
        status: 'fixed',
        detail: `Index reconstruit automatiquement (${rep.docsIndexed} doc(s) en ${rep.durationMs} ms).`,
      });
    } else {
      checks.push({
        id: 'fts5_index',
        label: 'Index SQLite FTS5',
        status: indexOk ? 'ok' : 'warn',
        detail: indexOk ? 'Index FTS5 sain et interrogeable.' : 'Index FTS5 absent ou à reconstruire.',
        ...(!indexOk
          ? { remediation: `Lancer \`brad kb reindex "${rootDir}"\` ou \`brad kb doctor "${rootDir}" --fix\`.` }
          : {}),
      });
    }

    // 6. Inspection hygiène des tenants & initiatives proactives
    const tenants = await storage.listTenants();
    let verifiedDocs = 0;
    let pendingInbox = 0;
    let archivedTenants = 0;
    const tenantsWithInbox: Array<{ slug: string; count: number }> = [];
    const tenantsWithEmptyOverview: string[] = [];

    for (const t of tenants) {
      verifiedDocs += t.docCount;
      pendingInbox += t.inboxCount;
      if (t.archived) archivedTenants += 1;
      if (t.inboxCount > 0) tenantsWithInbox.push({ slug: t.slug, count: t.inboxCount });

      try {
        const ov = await storage.readDocument(t.slug, 'verified/context/overview.md');
        if (ov.content.includes('_À compléter')) {
          tenantsWithEmptyOverview.push(t.slug);
        }
      } catch {
        // Overview absent ou renommé
      }
    }

    if (tenantsWithInbox.length > 0) {
      const top = tenantsWithInbox.sort((a, b) => b.count - a.count)[0];
      initiatives.push({
        id: 'review_inbox',
        priority: top.count >= 3 ? 'high' : 'medium',
        title: `Passer en revue ${pendingInbox} brouillon(s) en attente dans inbox/`,
        reason: `Le tenant "${top.slug}" a ${top.count} document(s) en quarantaine prêts à être validés en verified/.`,
        suggestedCommand: `brad kb review -t ${top.slug}`,
      });
    }

    if (tenantsWithEmptyOverview.length > 0) {
      const sample = tenantsWithEmptyOverview.slice(0, 3).join(', ');
      initiatives.push({
        id: 'fill_overviews',
        priority: 'medium',
        title: `Compléter le contexte de base (${sample})`,
        reason: 'Les fiches verified/context/overview.md contiennent encore le texte modèle vide.',
        suggestedCommand: `brad kb read verified/context/overview.md -t ${tenantsWithEmptyOverview[0]}`,
      });
    }

    if (archivedTenants > 0) {
      initiatives.push({
        id: 'rgpd_archived_check',
        priority: 'low',
        title: `Vérifier la rétention RGPD de ${archivedTenants} tenant(s) archivé(s)`,
        reason: 'Un tenant archivé reste stocké en lecture seule tant qu’il n’est pas purgé.',
        suggestedCommand: 'brad kb list',
      });
    }

    // 7. Analyse des événements d'audit (DLP + anomalies)
    const auditEntries = security.listAudit({ limit: 200 });
    const auditAnomalies = auditEntries.filter((e) => e.status === 'anomaly').length;
    const auditDlpBlocks = auditEntries.filter((e) => e.status === 'blocked_dlp').length;
    const auditDenied = auditEntries.filter((e) => e.status === 'denied').length;

    checks.push({
      id: 'audit_health',
      label: 'Journal d’audit & anti-exfiltration',
      status: auditAnomalies > 0 ? 'warn' : 'ok',
      detail: `${auditEntries.length} événement(s) récent(s) · DLP bloqués=${auditDlpBlocks} · refus=${auditDenied} · anomalies=${auditAnomalies}`,
      ...(auditAnomalies > 0
        ? { remediation: 'Inspecter immédiatement via `brad kb audit --status anomaly`.' }
        : {}),
    });

    if (auditAnomalies > 0) {
      initiatives.push({
        id: 'investigate_anomalies',
        priority: 'high',
        title: `Analyser ${auditAnomalies} alerte(s) anti-exfiltration`,
        reason: 'Des rafales de lectures ou téléchargements anormaux ont été bloquées.',
        suggestedCommand: 'brad kb audit --status anomaly',
      });
    }

    // 8. Contrôles pré-vol spécifiques Multi-Nœuds HA / Multi-Lambda (`target === 'ha'`)
    if (target === 'ha') {
      checks.push({
        id: 'ha_storage_adapter',
        label: '[HA Multi-Lambda] Adaptateur de stockage distribué requis',
        status: 'warn',
        detail:
          'Backend actuel = fs-git + SQLite FTS5 (mono-nœud). INTERDIT de partager SQLite WAL ou `.git` sur EFS/NFS entre plusieurs Lambdas/réplicas.',
        remediation:
          'Générer et déployer l’adaptateur distribué (S3 Versioning KMS + DynamoDB Conditional Lock + SQS FIFO par tenant + OpenSearch/Postgres).',
        workaround:
          'Générer le kit complet prêt à déployer : `brad kb blueprint ha-aws --out ./kb-ha-kit` (ou démarrer en 1 conteneur mono-nœud avec `brad kb blueprint docker` en attendant la validation infra).',
      });

      checks.push({
        id: 'ha_oidc_required',
        label: '[HA Multi-Lambda] Authentification OIDC obligatoire',
        status: authMode === 'local' ? 'fail' : 'ok',
        detail:
          authMode === 'local'
            ? 'Mode auth=local insuffisant pour une cible HA multi-utilisateurs.'
            : `Auth compatible HA (${authMode}).`,
        ...(authMode === 'local'
          ? {
              remediation: 'Configurer API Gateway JWT Authorizer ou `--auth oidc --issuer <url>`.',
              workaround: 'Générer la demande admin IAM/OIDC prête à envoyer : `brad kb blueprint oidc --out ./kb-oidc`.',
            }
          : {}),
      });

      checks.push({
        id: 'ha_dlp_strict',
        label: '[HA Multi-Lambda] DLP bloquant + sas inbox agents + endpoints profilés',
        status: manifest.dlpMode === 'block' ? 'ok' : 'fail',
        detail: `DLP=${manifest.dlpMode} · Anti-exfiltration=${manifest.antiExfiltration.maxReadsPerWindow} reads/${Math.round(manifest.antiExfiltration.windowMs / 1000)}s`,
        ...(manifest.dlpMode !== 'block'
          ? { remediation: 'Passer `dlpMode` à `block` impérativement avant déploiement HA.' }
          : {}),
      });

      initiatives.push({
        id: 'generate_ha_kit',
        priority: 'high',
        title: 'Piloter la bascule Multi-Nœuds HA / Multi-Lambda directement dans Brad (sans sortir)',
        reason:
          'Brad sonde tes outils (aws/terraform/docker), génère le kit HA sécurisé, vérifie les 8 contrôles et exécute plan/apply étape par étape avec ton [O/n].',
        suggestedCommand: 'brad kb guide ha -p',
        workaroundIfBlocked:
          'Si tu n’as pas encore les droits AWS/OIDC, Brad bascule automatiquement sur le Plan B (conteneur mono-nœud Docker + ticket admin OIDC) dans la même session.',
      });
    } else if (verifiedDocs >= 50 || tenants.length >= 5) {
      initiatives.push({
        id: 'anticipate_ha_scale',
        priority: 'medium',
        title: 'Anticiper la trajectoire Multi-Nœuds HA / Multi-Lambda',
        reason: `Le hub grandit (${tenants.length} tenants, ${verifiedDocs} fiches validées) : il est temps de préparer la cible distribuée.`,
        suggestedCommand: 'brad kb doctor --target ha',
      });
    }

    if (initiatives.length === 0) {
      initiatives.push({
        id: 'export_backup_test',
        priority: 'low',
        title: 'Vérifier la portabilité en testant un export tenant',
        reason: 'Confirme la réversibilité complète avant de charger un gros corpus.',
        suggestedCommand: `brad kb export -t ${tenants[0]?.slug ?? 'global'} -o ./kb-export.json`,
      });
    }

    const overallStatus = checks.some((c) => c.status === 'fail')
      ? 'fail'
      : checks.some((c) => c.status === 'warn')
        ? 'warn'
        : 'ok';

    return {
      checkedAt: new Date().toISOString(),
      rootDir,
      target,
      overallStatus,
      checks,
      initiatives,
      stats: {
        tenantsCount: tenants.length,
        verifiedDocs,
        pendingInbox,
        archivedTenants,
        auditAnomalies,
        auditDlpBlocks,
      },
    };
  } finally {
    storage.close();
  }
}
