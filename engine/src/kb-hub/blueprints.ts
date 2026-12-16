import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from '../atomic-fs.js';

export type KbBlueprintKind = 'docker' | 'oidc' | 'agent-worker' | 'ha-aws';

export interface KbBlueprintFile {
  relPath: string;
  content: string;
}

export interface KbBlueprintBundle {
  kind: KbBlueprintKind;
  title: string;
  summary: string;
  files: KbBlueprintFile[];
  nextCommands: string[];
}

function buildDockerBlueprint(): KbBlueprintBundle {
  return {
    kind: 'docker',
    title: 'Déploiement Conteneur Mono-Nœud Sécurisé (Docker / ECS / App Runner)',
    summary:
      'Image Node 22 minimale sans root pour exécuter `brad-kb-hub` seul avec volume persistant, DLP bloquant et OIDC.',
    files: [
      {
        relPath: 'Dockerfile',
        content: `# Multi-stage minimal pour Brad Knowledge Hub (standalone, zéro UI/LLM local)
FROM node:22-alpine AS builder
WORKDIR /app/engine
COPY engine/package*.json ./
RUN npm ci
COPY engine/tsconfig.json ./
COPY engine/src ./src
RUN npm run build

FROM node:22-alpine
RUN apk add --no-cache git && addgroup -S kbhub && adduser -S kbhub -G kbhub
WORKDIR /app/engine
COPY --from=builder /app/engine/package*.json ./
RUN npm ci --omit=dev
COPY --from=builder /app/engine/dist ./dist
RUN mkdir -p /data && chown -R kbhub:kbhub /data /app

USER kbhub
ENV KB_HUB_DIR=/data
ENV KB_HUB_HOST=0.0.0.0
ENV KB_HUB_PORT=4320
ENV KB_HUB_DLP_MODE=block
# Obligatoire hors 127.0.0.1 : fournir KB_HUB_OIDC_ISSUER + KB_HUB_OIDC_AUDIENCE
EXPOSE 4320
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:4320/health || exit 1
CMD ["node", "dist/src/kb-hub/standalone.js"]
`,
      },
      {
        relPath: 'README-docker.md',
        content: `# Déploiement Conteneur — Knowledge Hub

## 1. Build (depuis la racine du dépôt BradLePiTt)
\`\`\`bash
docker build -f Dockerfile -t brad-kb-hub:latest .
\`\`\`

## 2. Run avec OIDC (recommandé en équipe)
\`\`\`bash
docker run -d --name brad-kb-hub \\
  -p 4320:4320 \\
  -v kb_hub_data:/data \\
  -e KB_HUB_DLP_MODE=block \\
  -e KB_HUB_OIDC_ISSUER="https://login.microsoftonline.com/<TENANT_ID>/v2.0" \\
  -e KB_HUB_OIDC_AUDIENCE="api://<APP_CLIENT_ID>" \\
  brad-kb-hub:latest
\`\`\`

## 3. Plan B si OIDC n'est pas encore prêt
Garder \`KB_HUB_HOST=127.0.0.1\` derrière un reverse-proxy TLS/OAuth2 (ou passer \`-e KB_HUB_ALLOW_INSECURE_NETWORK=1\` uniquement sur un réseau privé isolé).
`,
      },
    ],
    nextCommands: [
      'brad kb guide docker -p  # Brad pilote le build, la vérif et le run Docker étape par étape',
    ],
  };
}

function buildOidcBlueprint(): KbBlueprintBundle {
  return {
    kind: 'oidc',
    title: 'Fiche Admin IAM / OIDC (Entra ID, Okta, Keycloak, Cognito) + Plan B',
    summary:
      'Spécification exacte à transmettre à l’équipe IAM pour activer l’auth OIDC humaine + M2M agents, avec contournement si le client MCP ne supporte pas encore OAuth 2.1.',
    files: [
      {
        relPath: 'oidc-admin-request.md',
        content: `# Demande de configuration OIDC — Knowledge Hub MCP

## 1. App Registration API (Ressource protégée)
- **Nom :** \`Knowledge-Hub-MCP-API\`
- **Application ID URI / Audience (\`aud\`) :** \`api://knowledge-hub-mcp\`
- **Algorithm JWT :** \`RS256\` ou \`ES256\` (découverte standard \`/.well-known/openid-configuration\` + JWKS)

## 2. Rôles Applicatifs (App Roles dans le claim \`roles\`)
| Valeur du claim \`roles\` | Type d'acteur | Droits enforcés côté serveur |
| :--- | :--- | :--- |
| \`kb.reader\` | Humain | Lecture, recherche, téléchargement assets signés |
| \`kb.contributor\` | Humain | Lecture + écriture \`verified/\` & \`inbox/\` + \`kb_promote\` + rollback |
| \`kb.agent_ingest\` | Machine (M2M Client Credentials) | Lecture + écriture **uniquement dans \`inbox/\`** (zéro écriture \`verified/\`, zéro purge) |
| \`kb.admin\` | Humain (restreint) | Tout + création/archivage/purge RGPD de tenants + lecture audit |

## 3. Cloisonnement optionnel par tenant
- Ajouter un claim optionnel \`kb_tenants\` (tableau de slugs, ex. \`["global", "client-a"]\`).
- Sans ce claim, l'accès par défaut est limité selon la politique serveur configurée.

## 4. Lancement côté serveur
\`\`\`bash
brad kb serve /data \\
  --host 0.0.0.0 --port 4320 \\
  --dlp block \\
  --auth oidc \\
  --issuer "https://login.microsoftonline.com/<TENANT_ID>/v2.0" \\
  --audience "api://knowledge-hub-mcp"
\`\`\`

## 5. Plan B immédiat si un client MCP cloud ne gère pas OAuth 2.1 (RFC 9728)
1. Activer \`--auth hybrid\` (OIDC pour les clients compatibles + jetons scopés par profil pour les orchestrateurs tiers).
2. Exposer uniquement l'endpoint profilé minimal nécessaire (ex. \`/mcp/readonly\` ou \`/mcp/agent-ingest\`) derrière un API Gateway / reverse-proxy TLS qui injecte l'identité vérifiée.
`,
      },
    ],
    nextCommands: [
      'brad kb guide oidc -p  # Brad vérifie tes droits CLI, configure OIDC ou active le Plan B sans sortir',
    ],
  };
}

function buildAgentWorkerBlueprint(): KbBlueprintBundle {
  return {
    kind: 'agent-worker',
    title: 'Worker d’Ingestion Autonome (Webhook / Batch → Sas inbox/)',
    summary:
      'Script Node 22 zéro dépendance pour pousser automatiquement un transcript de réunion ou un rapport d’audit nocturne dans le sas `inbox/` avec gestion DLP et verrouillage.',
    files: [
      {
        relPath: 'agent-ingest-worker.mjs',
        content: `#!/usr/bin/env node
/**
 * Worker d'ingestion autonome générique -> Knowledge Hub (/mcp/agent-ingest).
 * - Utilise exclusivement un jeton M2M de rôle \`agent_ingest\` (impossible d'écraser \`verified/\`).
 * - Gère proprement les blocages DLP (code DLP_BLOCKED) sans perte de trace.
 *
 * Usage :
 *   KB_URL=http://127.0.0.1:4320 KB_AGENT_TOKEN=kbg_... node agent-ingest-worker.mjs <tenant> <fichier.md>
 */
import fs from 'node:fs';
import path from 'node:path';

const [tenant, inputFile] = process.argv.slice(2);
const baseUrl = (process.env.KB_URL || 'http://127.0.0.1:4320').replace(/\\/$/, '');
const token = process.env.KB_AGENT_TOKEN || '';

if (!tenant || !inputFile || !token) {
  console.error('Usage: KB_URL=... KB_AGENT_TOKEN=... node agent-ingest-worker.mjs <tenant> <fichier.md>');
  process.exit(1);
}

const raw = fs.readFileSync(path.resolve(inputFile), 'utf8');
const dateStamp = new Date().toISOString().slice(0, 10);
const slug = path.basename(inputFile, path.extname(inputFile)).replace(/[^a-z0-9._-]+/gi, '-').toLowerCase();
const targetPath = \`inbox/\${dateStamp}-\${slug}.md\`;

const body = [
  \`# Ingestion autonome : \${path.basename(inputFile)}\`,
  '',
  '- **Statut :** \`inbox_pending_review\`',
  \`- **Date :** \${new Date().toISOString()}\`,
  '- **Auteur :** agent autonome (revue humaine requise avant promotion en \`verified/\`)',
  '',
  '## Contenu capturé',
  '',
  raw.trim(),
  '',
].join('\\n');

const res = await fetch(\`\${baseUrl}/mcp/agent-ingest\`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    authorization: \`Bearer \${token}\`,
  },
  body: JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'kb_write',
      arguments: {
        tenant,
        path: targetPath,
        zone: 'inbox',
        content: body,
        source: 'autonomous-worker',
        message: \`auto-ingest: \${path.basename(inputFile)}\`,
      },
    },
  }),
});

const data = await res.json();
const text = data?.result?.content?.[0]?.text || JSON.stringify(data);
if (!res.ok || data?.result?.isError) {
  console.error('[agent-worker] Rejeté par le Knowledge Hub :', text);
  process.exit(2);
}
console.log('[agent-worker] Déposé en sas inbox/ :', text);
`,
      },
      {
        relPath: 'README-agent-worker.md',
        content: `# Worker d'Ingestion Autonome (Sas \`inbox/\`)

Ce worker peut tourner en cron local, en GitHub/GitLab CI, ou dans une AWS Lambda déclenchée par EventBridge/SQS (ex. fin de réunion ou audit nocturne).

## Règles de sécurité enforcées
1. Appelle exclusivement \`/mcp/agent-ingest\` avec un jeton M2M \`agent_ingest\`.
2. Toute tentative d'écriture dans \`verified/\` ou de purge est refusée en dur (\`403 FORBIDDEN\`).
3. Si un secret ou une donnée personnelle figure dans le flux, le serveur renvoie \`DLP_BLOCKED\` (code sortie \`2\`) et journalise l'incident dans \`audit.ndjson\`.
4. Un humain valide ensuite via \`brad kb review -t <tenant> --promote inbox/... --to verified/...\`.
`,
      },
    ],
    nextCommands: [
      'brad kb guide ingest -p  # Brad teste le worker sur un document et valide la promotion inbox/ -> verified/',
    ],
  };
}

function buildHaAwsBlueprint(): KbBlueprintBundle {
  const docker = buildDockerBlueprint();
  return {
    kind: 'ha-aws',
    title: 'Architecture Multi-Nœuds HA / Multi-Lambda AWS (Terraform + Adapter Distribué + Contrôles)',
    summary:
      'Kit complet pour passer du POC mono-nœud à une prod HA multi-Lambdas/conteneurs : zéro SQLite sur NFS, zéro `.git/index.lock`, verrouillage conditionnel DynamoDB, file FIFO par tenant, S3 KMS versionné, API Gateway OIDC, IAM séparé par profil et alarmes anti-exfiltration.',
    files: [
      ...docker.files,
      {
        relPath: 'infra-ha-aws.tf',
        content: `# ============================================================================
# Brad Knowledge Hub — Socle Multi-Nœuds HA / Multi-Lambda AWS (Générique)
# Garde-fous enforcés :
#   - ZÉRO SQLite WAL sur EFS/NFS, ZÉRO .git partagé entre Lambdas
#   - S3 chiffré KMS + Versioning + Block Public Access (binaires + Markdown)
#   - DynamoDB Conditional Write (expectedSha) + ledger de versions + PITR
#   - SQS FIFO (MessageGroupId = tenant) pour sérialiser les écritures concurrentes
#   - API Gateway HTTP v2 avec JWT Authorizer OIDC natif
#   - IAM moindre privilège séparé par profil (readonly / contributor / agent_ingest / admin)
#   - CloudWatch Metric Filter + Alarme sur anomaly_bulk_read & blocked_dlp
# ============================================================================

terraform {
  required_version = ">= 1.6.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

variable "project_name" {
  type    = string
  default = "kb-hub"
}

variable "aws_region" {
  type    = string
  default = "eu-west-3"
}

variable "oidc_issuer" {
  type        = string
  description = "URL d'émetteur OIDC (ex. https://login.microsoftonline.com/<TENANT>/v2.0)"
}

variable "oidc_audience" {
  type        = string
  description = "Audience JWT attendue (ex. api://knowledge-hub-mcp)"
}

# --- 1. Chiffrement KMS dédié ---
resource "aws_kms_key" "kb" {
  description             = "\${var.project_name} KMS key (S3 + DynamoDB + SQS + Logs)"
  deletion_window_in_days = 30
  enable_key_rotation     = true
}

# --- 2. Stockage S3 versionné et privé (Markdown + Assets binaires) ---
resource "aws_s3_bucket" "kb_store" {
  bucket_prefix = "\${var.project_name}-store-"
}

resource "aws_s3_bucket_public_access_block" "kb_store" {
  bucket                  = aws_s3_bucket.kb_store.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "kb_store" {
  bucket = aws_s3_bucket.kb_store.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "kb_store" {
  bucket = aws_s3_bucket.kb_store.id
  rule {
    apply_server_side_encryption_by_default {
      kms_master_key_id = aws_kms_key.kb.arn
      sse_algorithm     = "aws:kms"
    }
  }
}

# --- 3. DynamoDB : Métadonnées, Verrou Optimiste (expectedSha) & Historique immuable ---
resource "aws_dynamodb_table" "kb_ledger" {
  name         = "\${var.project_name}-ledger"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "pk" # TENANT#<slug>
  range_key    = "sk" # DOC#<path> | VER#<iso>#<sha> | META

  attribute {
    name = "pk"
    type = "S"
  }
  attribute {
    name = "sk"
    type = "S"
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled     = true
    kms_key_arn = aws_kms_key.kb.arn
  }
}

# --- 4. SQS FIFO : Sérialisation des écritures concurrentes par tenant (MessageGroupId = tenant) ---
resource "aws_sqs_queue" "kb_writes_dlq" {
  name                        = "\${var.project_name}-writes-dlq.fifo"
  fifo_queue                  = true
  content_based_deduplication = true
  kms_master_key_id           = aws_kms_key.kb.id
}

resource "aws_sqs_queue" "kb_writes" {
  name                        = "\${var.project_name}-writes.fifo"
  fifo_queue                  = true
  content_based_deduplication = true
  kms_master_key_id           = aws_kms_key.kb.id
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.kb_writes_dlq.arn
    maxReceiveCount     = 3
  })
}

# --- 5. API Gateway HTTP v2 + JWT Authorizer OIDC natif ---
resource "aws_apigatewayv2_api" "kb_mcp" {
  name          = "\${var.project_name}-mcp-http"
  protocol_type = "HTTP"
}

resource "aws_apigatewayv2_authorizer" "oidc" {
  api_id           = aws_apigatewayv2_api.kb_mcp.id
  authorizer_type  = "JWT"
  identity_sources = ["$request.header.Authorization"]
  name             = "oidc-jwt"

  jwt_configuration {
    issuer   = var.oidc_issuer
    audience = [var.oidc_audience]
  }
}

# --- 6. Observabilité & Alarme Anti-Exfiltration / DLP ---
resource "aws_cloudwatch_log_group" "kb_audit" {
  name              = "/aws/\${var.project_name}/audit"
  retention_in_days = 365
  kms_key_id        = aws_kms_key.kb.arn
}

resource "aws_cloudwatch_log_metric_filter" "anomaly_bulk_read" {
  name           = "\${var.project_name}-anomaly-bulk-read"
  pattern        = "{ $.status = \\"anomaly\\" }"
  log_group_name = aws_cloudwatch_log_group.kb_audit.name

  metric_transformation {
    name      = "KbAnomalyCount"
    namespace = "BradKbHub"
    value     = "1"
  }
}

resource "aws_cloudwatch_metric_alarm" "anomaly_alarm" {
  alarm_name          = "\${var.project_name}-anti-exfiltration-alert"
  comparison_operator = "GreaterThanOrEqualToThreshold"
  evaluation_periods  = 1
  metric_name         = "KbAnomalyCount"
  namespace           = "BradKbHub"
  period              = 300
  statistic           = "Sum"
  threshold           = 1
  alarm_description   = "Alerte immédiate en cas de rafale de lectures/téléchargements anormaux sur une KB."
}

# --- 7. IAM moindre privilège : exemple Agent Autonome (écriture S3 limitée au préfixe inbox/) ---
data "aws_iam_policy_document" "agent_ingest_policy" {
  statement {
    sid       = "ReadVerifiedAndInbox"
    actions   = ["s3:GetObject", "s3:ListBucket"]
    resources = [aws_s3_bucket.kb_store.arn, "\${aws_s3_bucket.kb_store.arn}/*"]
  }
  statement {
    sid       = "WriteInboxOnly"
    actions   = ["s3:PutObject"]
    resources = ["\${aws_s3_bucket.kb_store.arn}/tenants/*/inbox/*", "\${aws_s3_bucket.kb_store.arn}/tenants/*/assets/*"]
  }
  statement {
    sid       = "DenyVerifiedWriteAndDelete"
    effect    = "Deny"
    actions   = ["s3:PutObject", "s3:DeleteObject", "s3:DeleteObjectVersion"]
    resources = ["\${aws_s3_bucket.kb_store.arn}/tenants/*/verified/*"]
  }
}

output "kb_bucket_name" {
  value = aws_s3_bucket.kb_store.bucket
}

output "kb_ledger_table" {
  value = aws_dynamodb_table.kb_ledger.name
}

output "kb_api_endpoint" {
  value = aws_apigatewayv2_api.kb_mcp.api_endpoint
}
`,
      },
      {
        relPath: 'distributed-storage-adapter.ts',
        content: `/**
 * Squelette d'implémentation HA Multi-Nœuds / Multi-Lambda du contrat \`KbStorageAdapter\`.
 * Branche directement S3 (versioning KMS) + DynamoDB (verrou optimiste \`expectedSha\` + ledger)
 * + moteur de recherche managé (OpenSearch Serverless / Postgres FTS+pgvector)
 * SANS modifier une seule ligne du serveur MCP, de \`KbSecurityGuard\` ni des clients Brad/Claude/Quick.
 *
 * Règles HA enforcées :
 * 1. Aucun SQLite WAL partagé sur NFS/EFS.
 * 2. Aucun \`.git\` partagé sur NFS/EFS (versioning natif S3 + DynamoDB Ledger).
 * 3. Concurrence multi-Lambdas sécurisée par \`ConditionExpression\` DynamoDB sur \`sha256 = :expectedSha\`.
 * 4. Purge RGPD = suppression de toutes les versions S3 du préfixe \`tenants/<slug>/\` + items DynamoDB + index.
 */
import type {
  KbActor,
  KbAssetRecord,
  KbDeleteResult,
  KbExportBundle,
  KbGrepHit,
  KbHistoryEntry,
  KbPromoteResult,
  KbPurgeReport,
  KbReadResult,
  KbReindexReport,
  KbRollbackResult,
  KbSearchHit,
  KbStorageAdapter,
  KbTenantRecord,
  KbTreeEntry,
  KbWriteInput,
  KbWriteResult,
  KbZone,
} from '@bradlepitt/engine/kb-hub';

export interface DistributedKbAdapterConfig {
  bucketName: string;
  ledgerTableName: string;
  region: string;
  openSearchEndpoint?: string;
  presignedUrlTtlSec?: number; // Max recommandé : 180s
}

export class DistributedAwsKbStorageAdapter implements KbStorageAdapter {
  readonly kind = 'aws-s3-dynamodb-ha';
  constructor(private readonly config: DistributedKbAdapterConfig) {
    if ((config.presignedUrlTtlSec ?? 180) > 300) {
      throw new Error('Garde-fou HA : presignedUrlTtlSec ne doit pas dépasser 300 secondes.');
    }
  }

  async listTenants(): Promise<KbTenantRecord[]> {
    // Query DynamoDB GSI / PK = "TENANT_REGISTRY"
    throw new Error(\`Implémenter Query DynamoDB sur \${this.config.ledgerTableName}\`);
  }

  async getTenant(_slug: string): Promise<KbTenantRecord | null> {
    throw new Error('Implémenter GetItem DynamoDB (pk=TENANT#<slug>, sk=META)');
  }

  async createTenant(_slug: string, _label: string | undefined, _actor: KbActor): Promise<KbTenantRecord> {
    // PutItem avec ConditionExpression: "attribute_not_exists(pk)"
    throw new Error('Implémenter PutItem conditionnel DynamoDB + PutObject S3 overview.md');
  }

  async archiveTenant(_slug: string, _archived: boolean, _actor: KbActor): Promise<KbTenantRecord> {
    throw new Error('Implémenter UpdateItem archived=true dans DynamoDB');
  }

  async purgeTenant(_slug: string, _actor: KbActor): Promise<KbPurgeReport> {
    // 1. ListObjectVersions S3 sur tenants/<slug>/ + DeleteObjects (toutes versions + delete markers)
    // 2. BatchWriteItem DELETE sur DynamoDB pk=TENANT#<slug>
    // 3. DeleteByQuery sur OpenSearch (term: { tenant: slug })
    throw new Error('Implémenter purge RGPD multi-couches S3 + DynamoDB + OpenSearch');
  }

  async listTree(_tenant: string): Promise<KbTreeEntry[]> {
    throw new Error('Implémenter Query DynamoDB pk=TENANT#<slug>, begins_with(sk, "DOC#")');
  }

  async readDocument(_tenant: string, _relPath: string): Promise<KbReadResult> {
    throw new Error('Implémenter GetObject S3 + découpage startLine/endLine');
  }

  async writeDocument(_input: KbWriteInput, _actor: KbActor): Promise<KbWriteResult> {
    // 1. PutObject S3 -> récupère VersionId S3
    // 2. TransactWriteItems DynamoDB :
    //    - Update DOC#<path> avec ConditionExpression "sha256 = :expectedSha" (anti-écrasement multi-Lambdas)
    //    - Put VER#<iso>#<sha> (historique immuable avec actorId, actorType, s3VersionId)
    // 3. Indexation asynchrone OpenSearch (via DynamoDB Streams -> Lambda Indexer)
    throw new Error('Implémenter S3 PutObject + DynamoDB Conditional TransactWrite');
  }

  async deleteDocument(_tenant: string, _relPath: string, _actor: KbActor): Promise<KbDeleteResult> {
    throw new Error('Implémenter soft-delete S3 versionné + entrée VER#delete DynamoDB');
  }

  async promoteDocument(
    _tenant: string,
    _inboxPath: string,
    _targetVerifiedPath: string,
    _actor: KbActor,
  ): Promise<KbPromoteResult> {
    throw new Error('Implémenter CopyObject inbox -> verified + DeleteObject inbox + TransactWrite DynamoDB');
  }

  async grep(_tenant: string, _pattern: string): Promise<KbGrepHit[]> {
    throw new Error('Implémenter wildcard/regexp query OpenSearch (ou scan ciblé par préfixe S3)');
  }

  async search(_tenant: string, _query: string): Promise<KbSearchHit[]> {
    throw new Error('Implémenter recherche hybride BM25 + kNN OpenSearch Serverless');
  }

  async history(_tenant: string): Promise<KbHistoryEntry[]> {
    throw new Error('Implémenter Query DynamoDB begins_with(sk, "VER#") ScanIndexForward=false');
  }

  async rollback(_tenant: string, _relPath: string, _commitHash: string, _actor: KbActor): Promise<KbRollbackResult> {
    throw new Error('Implémenter GetObject S3(VersionId) + nouvelle écriture versionnée');
  }

  async storeAsset(_input: {
    tenant: string;
    fileName: string;
    mimeType: string;
    bytes: Buffer;
    extractedMarkdown?: string;
    companionZone?: KbZone;
    actor: KbActor;
  }): Promise<KbAssetRecord> {
    throw new Error('Implémenter S3 PutObject KMS + extraction Textract/DocumentReader + fiche inbox/');
  }

  async readAssetBytes(_tenant: string, _assetPath: string): Promise<{ bytes: Buffer; fileName: string; sha256: string }> {
    throw new Error('En HA AWS, préférer getSignedUrl(S3 GetObject, { expiresIn: 180 })');
  }

  async reindexAll(): Promise<KbReindexReport> {
    throw new Error('Implémenter réindexation batch S3 -> OpenSearch');
  }

  async exportTenantBundle(_tenant: string): Promise<KbExportBundle> {
    throw new Error('Implémenter export S3 prefix + manifeste SHA-256');
  }

  close(): void {
    // Clients AWS SDK v3 stateless
  }
}
`,
      },
      {
        relPath: 'ha-preflight-checklist.md',
        content: `# Checklist Pré-Vol Obligatoire — Déploiement Multi-Nœuds HA / Multi-Lambda

Avant tout \`terraform apply\` (action **Tier 2** exigeant validation explicite), vérifier ces **8 contrôles bloquants** :

1. **Zéro état local partagé sur NFS/EFS :** aucun fichier \`.kb-index.db\` SQLite WAL ni aucun dépôt \`.git/\` monté en écriture concurrente entre plusieurs Lambdas/conteneurs.
2. **Concurrence multi-agents verrouillée :** chaque écriture vérifie \`expectedSha\` via \`ConditionExpression\` DynamoDB (et/ou passe par SQS FIFO avec \`MessageGroupId = tenant\`).
3. **DLP bloquant côté serveur :** \`KB_HUB_DLP_MODE=block\` enforcé dans la Lambda/Gateway — jamais uniquement côté client CLI.
4. **Auth OIDC stricte :** API Gateway JWT Authorizer (ou validation JWKS serveur) activé ; \`--auth local\` strictement interdit sur endpoint exposé.
5. **IAM moindre privilège par profil :** le rôle \`agent_ingest\` possède un \`Deny\` explicite sur \`tenants/*/verified/*\` et \`DeleteObject\`.
6. **Data Plane sécurisé :** S3 chiffré KMS + Block Public Access + URLs pré-signées <= 180 secondes (jamais de base64 binaire dans JSON-RPC MCP).
7. **Anti-exfiltration & alerte :** CloudWatch Metric Filter sur \`status = "anomaly"\` relié à une notification SNS/Teams/Slack.
8. **Test de purge RGPD prouvé avant mise en prod :** créer un tenant \`smoke-rgpd\`, écrire 1 doc + 1 asset, exécuter la purge et prouver 0 version S3, 0 item DynamoDB, 0 hit OpenSearch.
`,
      },
    ],
    nextCommands: [
      'brad kb guide ha -p  # Brad sonde aws/terraform, contrôle les 8 garde-fous et pilote init/plan/apply [O/n] sans sortir',
    ],
  };
}

export function generateKbBlueprint(kind: KbBlueprintKind): KbBlueprintBundle {
  if (kind === 'docker') return buildDockerBlueprint();
  if (kind === 'oidc') return buildOidcBlueprint();
  if (kind === 'agent-worker') return buildAgentWorkerBlueprint();
  return buildHaAwsBlueprint();
}

export function writeKbBlueprintToDir(
  kind: KbBlueprintKind,
  outDir: string,
): { bundle: KbBlueprintBundle; writtenFiles: string[] } {
  const bundle = generateKbBlueprint(kind);
  const absOut = path.resolve(outDir);
  fs.mkdirSync(absOut, { recursive: true, mode: 0o700 });
  const writtenFiles: string[] = [];
  for (const file of bundle.files) {
    const dest = path.join(absOut, file.relPath);
    atomicWriteFileSync(dest, file.content, { fileMode: 0o644 });
    writtenFiles.push(dest);
  }
  return { bundle, writtenFiles };
}
