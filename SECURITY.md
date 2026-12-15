# Sécurité & Souveraineté — BradLePiTt

Ce document décrit le modèle de sécurité, les garanties déterministes et les limites connues de **BradLePiTt** (édition Terminal-First).

---

## 1. Invariants non négociables (`PolicyGate`)

Les règles de cloisonnement `PRO` / `PERSO` sont **enforcées en code TypeScript** dans `engine/src/policy-gate.ts` — jamais confiées uniquement au prompt système :

- **1 conversation = 1 mode verrouillé** : une session créée en `PRO` ne peut jamais basculer en `PERSO` (et inversement).
- **Filtrage physique des providers LLM** : toute tentative d’appel ou de fallback vers un provider non autorisé pour le mode actif lève une erreur bloquante `POLICY_DENIED_PROVIDER` avant tout appel réseau.
- **Cloisonnement physique des données** :
  - Coffres séparés (`~/.bradlepitt/vault-pro/` et `~/.bradlepitt/vault-perso/`, `chmod 0700`).
  - Index SQLite FTS5 séparés (`vault-index-pro.db` et `vault-index-perso.db`, `chmod 0600`).
  - Dossiers, mémoire hybride, connecteurs et agents filtrés par mode.
- **Immutabilité des garde-fous** : `validatePolicyInvariants()` rejette toute configuration `policies.yaml` qui tenterait de désactiver `lockModeOnStart` ou de croiser les scopes `PRO` ↔ `PERSO`.

---

## 2. Bouclier Anti-Fuite (DLP) Réversible & Irréversible

Avant chaque requête vers un provider cloud (les appels locaux `127.0.0.1` Ollama restent 100 % sur la machine) :

1. **Secrets techniques (masquage irréversible)** — `engine/src/dlp-shield.ts` :
   - Clés privées PEM, clés Anthropic/OpenAI (`sk-...`), clés AWS (`AKIA...`, `AWS_SECRET_ACCESS_KEY`), Service Accounts GCP (`private_key_id`), jetons JWT nus, tokens Bearer, GitHub/GitLab/Slack/Stripe/SendGrid/Supabase, IBAN (validation mod-97), cartes bancaires (validation Luhn), NIR français.
   - Ne sont jamais réhydratés : ils ne quittent jamais la machine.
2. **Termes métier confidentiels (pseudonymisation réversible en RAM)** — `engine/src/dlp-reverser.ts` :
   - Les `customTerms` configurés (`brad shield add "Client_X"`) sont remplacés par `[DLP:CONFIDENTIEL_n]` avant envoi au cloud, puis réhydratés localement en RAM pendant le streaming SSE.
   - Aucune table de correspondance n’est jamais écrite sur disque.

---

## 3. Protection du système de fichiers, ReAct & Taint-Tracking

- **Patterns sensibles unifiés** (`engine/src/security-patterns.ts`) : lecture et écriture physiquement bloquées (`POLICY_DENIED_PATH`) sur `.env*`, `secrets.json`, `.ssh/`, `.aws/credentials`, `.gnupg/`, `.kube/`, `.docker/config.json`, `.git-credentials`, `.netrc`, `Keychains/`, `id_rsa/id_ed25519/id_ecdsa`, `*.pem/*.key/*.p12/*.pfx/*.kdbx`.
- **Confinement `file_read` autonome** : la lecture Tier 0 sans validation humaine est confinée au workspace actif et aux coffres autorisés. Toute lecture hors workspace escalade en validation explicite HITL (`[O/n]`).
- **Taint-Tracking anti-prompt-injection** : dès qu’un contenu externe (page Web, recherche Web, outil externe) entre dans un tour, l’exécution autonome Tier 1 et les écritures sont automatiquement rétrogradées en validation humaine stricte.
- **Écritures atomiques** : la persistance d’état et les éditions locales utilisent des écritures atomiques (`tmp` + `renameSync`) avec permissions `0600`.

---

## 4. API locale & Authentification

- Le daemon local écoute **exclusivement sur `127.0.0.1`** (jamais `0.0.0.0`).
- Toutes les routes `/api/*` exigent un **jeton aléatoire 256 bits** généré automatiquement dans `state/local-auth-token` (`chmod 0600`) et vérifié en temps constant (`crypto.timingSafeEqual`).
- Garde-fous réseau actifs : validation stricte de l’en-tête `Host` (anti-DNS Rebinding), blocage `Sec-Fetch-Site: cross-site`, vérification `Origin` + `Content-Type: application/json` sur les mutations (anti-CSRF), `X-Frame-Options: DENY`, `Content-Security-Policy` et vérification canonique `fs.realpathSync` sur les fichiers servis.

---

## 5. Sandbox (Shadow Workspace & Tool-Forge) — Transparence OS

- **Sur macOS** : le Shadow Workspace et Tool-Forge s’exécutent sous profil noyau `sandbox-exec` (réseau bloqué, écritures confinées au répertoire sandbox, blocage lecture des secrets `$HOME` et de `state/`), environnement en liste blanche, et signature **SHA-256** des micro-outils forgés.
- **Sur Linux** : le filtrage strict des variables d’environnement, la liste blanche de commandes de vérification, le blocage des fichiers de build/hooks (`package.json`, `Makefile`, `.git/hooks/`, etc.) et le proxy blackhole sont actifs, mais **le confinement noyau OS n’est pas encore activé** (l’intégration `bubblewrap` / `bwrap` est prévue). En environnement haute sensibilité sous Linux, privilégiez la validation unitaire HITL (`ask`).
- **Stockage des secrets** (`state/secrets.json`) : protégé en `chmod 0600` hors Git et jamais exposé au LLM ni aux routes API publiques. Sur AWS Bedrock, privilégiez toujours **AWS SSO** (zéro clé statique stockée).

---

## 6. Vérification locale

Exécutez à tout moment la preuve automatisée (0 token) :

```bash
brad check
brad eval
```
