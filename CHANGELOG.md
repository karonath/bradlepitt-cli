# Changelog — BradLePiTt (`brad` CLI)

Toutes les évolutions majeures du socle générique Terminal-First BradLePiTt sont recensées ici.

---

## [v0.3.1] — 2026-12-16

### Ajouté — Mise à jour en 1 commande (`brad update`)
* **Commande `brad update [--check|--rebuild|--json]`** (`alias: brad upgrade`) : utilisable depuis n'importe quel répertoire. Détecte automatiquement le dépôt d'installation, vérifie la propreté du working tree (refuse proprement avec conseils si des fichiers trackés sont modifiés), fait `git pull --ff-only`, réinstalle les dépendances uniquement si `package.json`/`package-lock.json` a changé, recompile `engine/` et synchronise les wrappers `brad` et `brad-kb-hub` sans jamais toucher à `~/.bradlepitt/`.
* **`install.sh` durci** : détecte automatiquement les mises à jour de `package-lock.json` pour relancer `npm ci` quand nécessaire.

### Amélioré — Knowledge Hub (`brad kb`)
* **Recherche hybride locale (0 $, offline)** : `kb_search` combine désormais BM25 SQLite FTS5 + trigrammes + expansion conceptuelle métier pour retrouver les documents même sur des requêtes synonymiques sans recouvrement lexical exact.
* **Remédiation DLP unifiée & sortie CLI humaine** : conseils *Solutions proposées par Brad* également affichés sur `brad kb ingest` et `brad kb push`, et sorties colorées lisibles par défaut sur `push`, `rollback` et `tenant` (`--json` conservé pour le scripting).

---

## [v0.3.0] — 2026-12-16

### Ajouté — Feature isolée Knowledge Hub (`brad kb` / `@bradlepitt/engine/kb-hub`)
* **Module serveur autonome strictement isolé (`engine/src/kb-hub/`)** : zéro dépendance npm ajoutée, zéro couplage avec le cœur personnel de Brad (vérifié par test d’architecture), extractible tel quel via le binaire `brad-kb-hub`.
* **Multi-tenant & RGPD :** espace `global` + espaces isolés par tenant (`tenants/<slug>`) avec structure normalisée (`INDEX.md`, `verified/`, `inbox/`, `assets/`), archivage lecture seule et purge intégrale sans résidu.
* **Serveur MCP Streamable HTTP profilé :** `/mcp`, `/mcp/readonly`, `/mcp/contributor`, `/mcp/agent-ingest`, `/mcp/admin` avec outils Progressive Disclosure (`kb_list_tenants`, `kb_tree`, `kb_grep`, `kb_search`, `kb_read`, `kb_write`, `kb_delete`, `kb_promote`, `kb_history`, `kb_rollback`, `kb_get_download_url`, `kb_tenant_manage`, `kb_audit_tail`).
* **Sécurité côté serveur :** `DlpShield` bloquant avant écriture/upload, sas `inbox/` obligatoire pour agents autonomes (`403` sur `verified/` et suppressions), verrou par tenant (`TenantWriteLock`) + verrou optimiste (`expectedSha`), anti-exfiltration actif (`RATE_LIMITED` + `anomaly_bulk_read`), garde-fou réseau refusant `0.0.0.0` avec `--auth local`, et Data Plane binaire séparé (`POST /assets/upload` + URLs signées HMAC courte durée).
* **Auth pluggable :** jetons locaux par rôle (`chmod 0600`), **OIDC RS256/ES256 JWKS** (`node:crypto` natif) + métadonnées RFC 9728 (`/.well-known/oauth-protected-resource`), et mode hybride.
* **Pilotage zéro sortie dans Brad :** `brad kb demo`, `brad kb guide [ha|oidc|docker|ingest] -p` (étape par étape), `brad kb start|status|stop` (daemon détaché + auto-connexion + bascule auto de port), `brad kb doctor [--target ha] [--fix]` (auto-réparation FTS5 + initiatives proactives), `brad kb blueprint <docker|oidc|agent-worker|ha-aws>`, `brad kb export|import|reindex`, commande slash `/kb` dans `brad chat`, et sanitisation `ephemeralRemote` dans `SessionStore`.
* **Skill & Documentation :** `brain/skills/knowledge-hub/SKILL.md`, `docs/knowledge-hub.md` et `docs/inception-knowledge-hub.md`.

### Amélioré — Lisibilité Terminal (`cli-chat.ts`, `cli.ts`, `cli-kb.ts`)
* **Streamer Markdown ANSI en direct (`createTerminalMarkdownStreamer`)** : titres, gras, italique, code inline, puces, listes numérotées, tableaux, citations et wrapping propre à 96 colonnes.
* **Traces outils compactes :** en-tête visuel `◉ Brad`, pied de tour compact (`╰─ modèle · 12.3k tok · cache`), filtrage du bruit interne (`BRAD_VERBOSE=1` pour tout voir), masquage par défaut des jetons KB (`--token-file` / `--show-tokens`) et sorties humaines lisibles (`--json` pour `jq`).
