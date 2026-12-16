# Brad Knowledge Hub (`brad kb`) — Guide & Mise en Scène

```text
⠀⠀⢀⣠⠴⠒⠛⠛⠒⠦⣄⡀⠀⠀   BradLePiTt · Knowledge Hub MCP Multi-Tenant
⠀⣰⠋⠀⠀⠀⠀⠀⠀⠀⠀⠙⣆⠀   ────────────────────────────────────────────────────────
⢰⠃⠀⢠⣶⣦⠀⠀⣴⣶⡄⠀⠘⡆   « Un clone local sur chaque laptop et des agents qui
⣿⠀⠀⢸⣿⣿⠀⠀⣿⣿⡇⠀⠀⣿     écrivent direct en prod ? Mauvaise idée. On passe par
⠸⡄⠀⠘⠿⠟⠀⠀⠻⠿⠃⠀⢠⠇     MCP HTTP profilé, DLP bloquant, sas inbox/ et audit. »
⠀⠹⣄⠀⠀⠀⠀⠀⠀⠀⠀⣠⠏⠀
⠀⠀⠈⠙⠲⠤⣤⣤⠤⠖⠋⠁⠀⠀   Feature isolée (`engine/src/kb-hub/`) · Zéro copie locale · RGPD
```

**Brad Knowledge Hub** est une **feature isolée et autonome** de Brad CLI qui permet à tout ingénieur de **cadrer, démontrer en 30 s, opérer et préparer en Multi-Nœuds HA / Multi-Lambda** une base de connaissances multi-tenant souveraine — **sans sortir de Brad** et **sans enfermer l’équipe dans un outil IA unique** (compatible Brad CLI, Claude Code, Cursor, Kiro et tout client MCP HTTP).

---

## 1. Voir Brad en action (30 secondes, 0 token, 0 résidu)

> **À savoir avant de commencer :** toutes les commandes `brad kb` (`demo`, `start`, `ingest`, `search`, `grep`, `doctor`, `blueprint`, `claude`) fonctionnent **à 0 token, même sans LLM configuré**. Seul le mode co-architecte interactif `brad kb guide -p` utilise ton moteur LLM configuré dans `brad setup`.

```bash
brad kb demo
```

```text
DEMO Brad Knowledge Hub — Démo Express (0 token, 0 résidu)
  ◉ Brad « Un POC multi-tenant avec DLP bloquant, sas inbox pour agents,
           recherche agentique et purge RGPD en 5 secondes. Pas besoin de
           40 slides. »
  ✓ DLP serveur bloquant : secret AWS rejeté avant écriture disque
  ✓ Recherche serveur : kb_grep=1 hit(s) · kb_search(FTS5)=1 hit(s)
  ✓ Sas agents autonomes : écriture directe verified/ bloquée · inbox/ -> promu
  ✓ Purge RGPD tenant "globex" : 2 fichier(s) + 2 entrée(s) FTS5 supprimés (zéro résidu)
```

---

## 2. Laisser Brad tout piloter étape par étape (Mode « Zéro Sortie »)

L’objectif n’est pas de retenir 15 flags : tu lances **`brad kb guide -p`** et **Brad pilote chaque étape directement dans la session** (1 question courte ou 1 GO `[O/n]` à la fois), sans te renvoyer bricoler dans un autre terminal :

```bash
brad kb guide -p          # Cadrage, démarrage, ingestion et stress-test étape par étape
brad kb guide ha -p       # Parcours Multi-Nœuds HA / Multi-Lambda AWS (contrôles + Terraform)
brad kb guide oidc -p     # Configuration OIDC (Entra ID / Okta / Keycloak) ou Plan B hybride
brad kb guide docker -p   # Conteneurisation Node 22 sans root
brad kb guide ingest -p   # Ingestion de transcripts / PDF via inbox/ -> verified/
```

Déjà dans un chat Brad (`brad pro` / `brad chat`) ? Utilise **`/kb`** sans quitter ta conversation (`/kb status`, `/kb doctor`, `/kb list`, `/kb search <q>`, `/kb review`, `/kb blueprint ha-aws`).

---

## 3. Ce qui se passe quand ça coince : Brad diagnostique et propose un Plan B

### Exemple 1 — Un secret se glisse dans une fiche
```text
$ brad kb write verified/test.md -t client-a --content "Secret AKIAIOSFODNN7EXAMPLE"

[brad] Erreur : Contenu refusé par le bouclier DLP serveur (Clé AWS (AKIA) x1).

  Solutions proposées par Brad :
    1. Retirer le secret / PII du fichier source puis relancer la commande.
    2. Si le terme est un faux positif métier, tester un brouillon nettoyé en zone `inbox/`.
    3. Pour une politique de masquage auto (non bloquante) sur un hub de test : `--dlp redact`.
```

### Exemple 2 — Auto-diagnostic, auto-réparation & initiatives proactives
```bash
brad kb doctor --fix           # Vérifie droits 0600, DLP, audit et reconstruit FTS5 si besoin
brad kb doctor --target ha     # Passe les contrôles pré-vol Multi-Nœuds HA / Multi-Lambda
```

Brad détecte proactivement les brouillons qui dorment dans `inbox/`, les `overview.md` encore vides, les anomalies d’audit (`anomaly_bulk_read`), les ports déjà occupés (bascule auto dans `brad kb start`) et propose immédiatement l’action suivante ou le Plan B si tu n’as pas encore les droits admin IAM/AWS.

---

## 4. Les commandes directes (1 seul terminal, zéro blocage)

```bash
brad kb start ./mon-kb --tenants client-a,client-b   # Init + arrière-plan + auto-connexion
brad kb status                                       # État live (PID, URL, DLP, tenants)
brad kb list                                         # Lister les tenants accessibles
brad kb ingest ./compte-rendu.md -t client-a         # Pré-scan DLP + dépôt en sas inbox/
brad kb push ./architecture.pdf -t client-a          # Upload binaire Data Plane (extrait + URL signée)
brad kb search "migration OIDC" -t client-a          # Recherche FTS5 BM25 à extraits courts
brad kb grep "Fargate" -t client-a                   # Recherche agentique exacte/regex côté serveur
brad kb read verified/context/overview.md -t client-a --lines 1:40
brad kb review -t client-a                           # Voir les brouillons inbox/ en attente
brad kb review -t client-a --promote inbox/... --to verified/...
brad kb delete verified/old.md -t client-a           # Suppression versionnée (rollback possible)
brad kb history -t client-a --diff                   # Historique Git headless (humains & agents)
brad kb audit                                        # Journal d'audit append-only (0600)
brad kb export -t client-a -o ./client-a.json        # Export portable SHA-256
brad kb import ./client-a.json -t client-b           # Import sous contrôle DLP serveur
brad kb tenant purge client-b --confirm              # Purge RGPD intégrale sans résidu
brad kb stop                                         # Arrêter proprement le serveur
```

*(Ajoute `--json` à n’importe quelle commande de lecture pour piper dans `jq`.)*

---

## 5. Garanties enforcées en code (côté serveur)

| Garantie | Comment Brad l’enforce |
| :--- | :--- |
| **Zéro copie locale** | Les docs restent côté serveur. Les retours MCP `kb_*` sont marqués `ephemeralRemote` et jamais persistés en clair dans `state/sessions/*.json`. |
| **DLP bloquant à l’entrée** | `DlpShield` scanne toute écriture Markdown et tout upload binaire **avant** persistance. |
| **Sas `inbox/` pour agents** | Un acteur `agent` (`agent_ingest`) reçoit `403 FORBIDDEN` sur `verified/`, `kb_delete`, `kb_promote`, `kb_rollback` et `kb_tenant_manage`. |
| **Endpoints MCP profilés** | `/mcp`, `/mcp/readonly`, `/mcp/contributor`, `/mcp/agent-ingest`, `/mcp/admin` — compatible avec tout client MCP qui cache statiquement `tools/list`. |
| **Concurrence & Versioning** | Verrou sérialisé par tenant (`TenantWriteLock`) + verrou optimiste (`expectedSha`) + Git headless invisible (diffs, auteurs humains/agents, rollback). |
| **Anti-exfiltration actif** | Quotas par fenêtre glissante (`429 RATE_LIMITED` + alerte `anomaly_bulk_read`). |
| **Data Plane binaire séparé** | Jamais de base64 en JSON-RPC : `POST /assets/upload` + `GET /assets/download?token=...` (HMAC-SHA256 courte durée). |
| **Garde-fou réseau prod** | Refus en dur de `--host 0.0.0.0` avec `--auth local` (exige `--auth oidc` ou `--allow-insecure-network`). |

---

## 6. Brancher Claude Code, Cursor ou un client MCP HTTP

En **1 commande** (zéro copier-coller, jeton écrit en `0600` et jamais affiché) :

```bash
brad kb claude --profile contributor     # Branche dans ~/.claude.json
brad kb cursor --profile readonly        # Branche dans ~/.cursor/mcp.json (lecture seule)
```

Pour un autre client MCP HTTP (ou orchestrateur cloud) :

```json
{
  "mcpServers": {
    "knowledge-hub": {
      "type": "http",
      "url": "http://127.0.0.1:4320/mcp/contributor",
      "headers": {
        "Authorization": "Bearer <TOKEN_ISSU_DE_kb-tokens.json_OU_JWT_OIDC>"
      }
    }
  }
}
```

En mode `--auth oidc --issuer <URL> --audience <AUD>`, le serveur valide RS256/ES256 via JWKS natif (`node:crypto`) et expose `GET /.well-known/oauth-protected-resource` (RFC 9728).

---

## 7. Passage Multi-Nœuds HA / Multi-Lambda AWS

Le backend embarqué (`fs-git` + SQLite FTS5) est conçu pour du **mono-nœud propre** (laptop, VM ou 1 conteneur). En multi-nœuds HA, il est **interdit** de partager SQLite WAL ou `.git/` sur NFS/EFS.

Lance **`brad kb guide ha -p`** (ou `brad kb blueprint ha-aws --out ./kb-ha-kit`) pour générer et piloter le kit complet :
* `infra-ha-aws.tf` — S3 KMS versionné + Block Public Access, DynamoDB Ledger (`expectedSha`), SQS FIFO par tenant, API Gateway HTTP v2 + JWT Authorizer OIDC, IAM `agent_ingest` avec `Deny` sur `verified/*`, alarme CloudWatch `anomaly_bulk_read`.
* `distributed-storage-adapter.ts` — Squelette `KbStorageAdapter` prêt à brancher sans changer le contrat MCP.
* `ha-preflight-checklist.md` — Les 8 contrôles bloquants avant tout `terraform apply` (Tier 2).
* `Dockerfile` — Image Node 22 Alpine non-root pour `brad-kb-hub`.

---

## 8. Utilisation comme module SDK isolé

```ts
import {
  startKbHubStandalone,
  runKbHubDiagnostics,
  generateKbBlueprint,
  KbHubClient,
} from '@bradlepitt/engine/kb-hub';
```

`engine/src/kb-hub/` n’importe rien du cœur personnel de Brad (`orchestrator`, `session-store`, `folder-store`, `memory-store`), vérifié automatiquement par test d’isolation.
