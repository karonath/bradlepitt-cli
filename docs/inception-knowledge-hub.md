# Inception AI-DLC — Module Isolé Knowledge Hub (`kb-hub` / `brad kb`)

> **Méthodologie :** AI-Driven Development Lifecycle (AI-DLC) — *AI proposes, human approves.*
> **Statut :** Phase 1 → Phase 2 (Construction en Bolts)
> **Règle d’isolation :** Feature 100 % générique (zéro nom d’entreprise ou de client), isolée dans `engine/src/kb-hub/`, orchestrée par Brad via MCP standard.

---

## 1. Intention & Problème à résoudre

Permettre à tout ingénieur ou équipe d’**évaluer, déployer en POC et opérer une base de connaissances (Knowledge Base) multi-tenant souveraine** directement via BradLePiTt, tout en restant **100 % agnostique des outils IA** (Brad CLI, Claude Code, Cursor, Kiro, orchestrateurs cloud MCP) :

1. **Cloisonnement multi-tenant & cycle de vie RGPD** : 1 espace `global` + 1 espace isolé par tenant (`tenants/<slug>`), structure normalisée (`INDEX.md`, `verified/`, `inbox/`, `assets/`), archivage lecture seule et purge intégrale sans résidu.
2. **Zéro copie locale sur les postes** : la KB vit côté serveur MCP ; Brad CLI ne persiste jamais le contenu brut des lectures KB distantes dans `state/sessions/*.json`.
3. **Sécurité enforcée en dur côté serveur** :
   - **DLP bloquant / rédacteur** (`DlpShield`) avant toute écriture ou ingestion.
   - **Anti-exfiltration actif** : quotas de lecture/téléchargement par fenêtre glissante (`maxReadsPerWindow`, `maxBytesPerWindow`, `maxDownloadUrlsPerWindow`) + alerte d’audit `anomaly_bulk_read`.
   - **Sas `inbox/` obligatoire pour les agents autonomes** : un acteur `agent` ne peut jamais écraser `verified/` ni purger un tenant ; toute promotion passe par `kb_promote`.
   - **Audit append-only** (`audit.ndjson`, `chmod 0600`) traçant humains et agents.
4. **Recherche agentique + hybride sans surcoût tokens** :
   - `kb_tree`, `kb_grep` (recherche exacte serveur), `kb_search` (SQLite FTS5 BM25 à extraits courts), `kb_read(startLine, endLine)` en Progressive Disclosure.
5. **Versioning transparent sans branching complexe** :
   - Git headless par tenant (auto-commit avec auteur humain ou agent), sérialisation des écritures par tenant (`TenantWriteLock`) + verrou optimiste (`expectedSha`), `history`, `diff` et `rollback`.
6. **Data Plane séparé pour les binaires** :
   - Jamais de base64 dans les appels JSON-RPC MCP : upload HTTP dédié + extraction Markdown (`DocumentReader`) + téléchargement par URL signée HMAC-SHA256 à durée de vie courte.
7. **Endpoints MCP HTTP profilés** :
   - `/mcp` (filtrage dynamique selon rôle) + `/mcp/readonly`, `/mcp/contributor`, `/mcp/agent-ingest`, `/mcp/admin` pour compatibilité native avec les plateformes MCP qui mettent en cache statiquement `tools/list`.

---

## 2. Frontière d’isolation architecturale

```text
engine/src/kb-hub/  ──▶  Peut importer UNIQUEMENT :
                         - dlp-shield.ts (sans état global)
                         - document-reader.ts (extraction locale)
                         - atomic-fs.ts (écritures atomiques)
                         - Node.js 22+ built-ins (node:http, node:crypto, node:sqlite, node:child_process)

                    ──✗  INTERDIT d'importer :
                         - orchestrator.ts, server.ts, session-store.ts,
                           folder-store.ts, memory-store.ts, meeting-copilot.ts,
                           ollama-manager.ts, ui/*
```

Cette frontière est **vérifiée automatiquement par un test d’architecture** dans `engine/tests/kb-hub-isolation-and-core.test.ts` et permet d’extraire `engine/src/kb-hub/standalone.ts` tel quel dans un conteneur Docker/ECS minimal.

---

## 3. Chemin de scale assumé (POC mono-nœud → Prod distribuée)

- **v1 (`FsGitKbStorageAdapter`)** : idéal pour un POC rapide, une démo ou un serveur mono-nœud (1 conteneur Fargate / App Runner / VM). La sérialisation par tenant élimine `.git/index.lock` et SQLite FTS5 reste strictement local au nœud.
- **Scale multi-nœuds / multi-Lambdas** : ne jamais partager une base SQLite WAL ni un dépôt `.git` sur NFS/EFS entre plusieurs réplicas. Brancher un adaptateur distribué sur l’interface `KbStorageAdapter` (ex. file FIFO par tenant + stockage objet S3 versionné + index OpenSearch/Postgres) sans modifier le contrat MCP ni les clients.

---

## 4. Découpage en Bolts

| Bolt | Périmètre | Critères d’acceptation vérifiés |
|---|---|---|
| **Bolt 1** | Spec AI-DLC + Skill `brain/skills/knowledge-hub/SKILL.md` | Skill chargé par `BrainLoader`, posture challenge & double registre pro, zéro référence entreprise. |
| **Bolt 2** | `kb-hub` Core : `types.ts`, `security-guard.ts`, `storage-fs-git.ts` | Multi-tenant, DLP bloquant, concurrence sérialisée + `expectedSha`, Git headless (`history`/`diff`/`rollback`), `grep` + FTS5, sas `inbox/` → `promote`, Data Plane assets + HMAC, purge RGPD zéro résidu. |
| **Bolt 3** | `kb-hub` Serveur & Auth : `auth-adapter.ts`, `mcp-http-server.ts`, `client.ts`, `standalone.ts` | Auth `local` + `oidc` RS256/JWKS + `agent-token`, endpoints MCP profilés (`/readonly`, `/contributor`, `/agent-ingest`, `/admin`), `/.well-known/oauth-protected-resource`, upload/download Data Plane. |
| **Bolt 4** | Intégration Brad CLI : `feature-flags.ts`, `session-store.ts` (`ephemeralRemote`), `react-runner.ts`, `cli-kb.ts`, `cli.ts`, `package.json` | `brad kb` (guidé), `brad kb demo`, `init`, `serve`, `connect`, `list/tree/grep/search/read/write/push/ingest/review/history/rollback/audit/tenant`, zéro persistance disque des contenus KB distants en session. |
| **Bolt 5** | Tests unitaires, isolation, OIDC, concurrence, RGPD & non-régression complète | 100 % des tests nouveaux + existants verts (`npm run build && node --test dist/tests/*.test.js`). |
