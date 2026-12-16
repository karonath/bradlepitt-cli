# BradLePiTt

```text
⠀⠀⢀⣠⠴⠒⠛⠛⠒⠦⣄⡀⠀⠀   BradLePiTt · Orchestrateur IA Souverain (Terminal-First)
⠀⣰⠋⠀⠀⠀⠀⠀⠀⠀⠀⠙⣆⠀   ──────────────────────────────────────────────────────
⢰⠃⠀⢠⣄⠀⠀⠀⠀⣠⡄⠀⠘⡆   « Si tu cherches un assistant qui applaudit tes idées
⣿⠀⠀⢸⣿⣷⠀⠀⣾⣿⡇⠀⠀⣿     bancales, passe ton chemin. Si tu veux un coéquipier
⠸⡄⠀⠘⠿⠟⠀⠀⠻⠿⠃⠀⢠⠇     souverain, multi-LLM et sans complaisance directement
⠀⠹⣄⠀⠀⠀⠀⠀⠀⠀⠀⣠⠏⠀     dans ton terminal — installe-moi en 30 secondes. »
⠀⠀⠈⠙⠲⠤⣤⣤⠤⠖⠋⠁⠀⠀
```

[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D%2022-339933?logo=node.js&logoColor=white)](#installation-en-30-secondes)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&logoColor=white)](#architecture)
[![Dépendances runtime](https://img.shields.io/badge/runtime%20deps-3-0ea5e9)](#architecture)
[![Souveraineté](https://img.shields.io/badge/PRO%20%2F%20PERSO-PolicyGate%20en%20dur-10b981)](#s%C3%A9curit%C3%A9--souverainet%C3%A9)

**BradLePiTt** est un orchestrateur IA **100 % terminal**, souverain, multi-LLM et anti-complaisant conçu pour les ingénieurs (Cloud, Architecture, DevSecOps, Backend, Staff/Lead).

### Pourquoi BradLePiTt existe *(vs Claude Code / ChatGPT / Cursor seuls)* ?

| Problème quotidien d’ingénieur | Outil IA classique seul | Ce que résout BradLePiTt |
| :--- | :--- | :--- |
| **Coller du code ou contexte client sensible** | Tout part en clair sur le cloud, risque de mélange Pro / Perso | **Cloison `PRO` / `PERSO` enforcée en code** + **Bouclier DLP réversible en RAM** (secrets détruits, noms clients pseudonymisés vers le cloud puis réhydratés en local) |
| **Des chats jetables qui oublient tes décisions d’archi** | Historique plat à réexpliquer chaque semaine | **Arbres de dossiers projets 3 niveaux** (`Client/Projet/Lot`) avec décisions épinglées héritées, repo indexé en SQLite FTS5 et capitalisation RAG en 1 touche (`/done`) |
| **Des LLM complaisants qui valident des idées bancales** | *« Excellente idée ! »* même sur une archi fragile | **ADN anti-complaisant verrouillé**, `brad review` sans pitié sur tes `git diff`, débat Multi-Agents Round 2 et **Shadow Workspace** qui teste les diffs avant d’écrire |
| **Verrouillage fournisseur & coûts cloud** | 1 seul outil / 1 seul provider | Orchestre **Claude Code + AWS Bedrock SSO + Ollama local (`0 $`)** à la volée, et se branche **en MCP dans Claude Code / Cursor** (`brad claude`) |
| **Partager une Knowledge Base multi-clients sans clone local** | SharePoint inexploitable ou `git clone` non audité sur les laptops | **Feature isolée Knowledge Hub (`brad kb`)** : serveur MCP HTTP profilé (`/readonly`, `/contributor`, `/agent-ingest`, `/admin`), DLP bloquant côté serveur, sas `inbox/` agents, zéro copie locale, OIDC JWKS, purge RGPD et kit **HA Multi-Lambda AWS** |

> **Sceptique ?** Teste **`brad demo --offline`** ou **`brad kb demo`** juste après l’install : **30 secondes, 0 token, 0 clé API** — tu vois le DLP réversible, le Knowledge Hub multi-tenant et les blocages sécurité tourner en direct.

---

## Sommaire

1. [Ce qui différencie BradLePiTt](#ce-qui-diff%C3%A9rencie-bradlepitt)
2. [Installation en 30 secondes (illustrée)](#installation-en-30-secondes)
3. [Guide d’utilisation illustré](#guide-dutilisation-illustr%C3%A9)
4. [Bibliothèque complète des commandes](#biblioth%C3%A8que-compl%C3%A8te-des-commandes)
5. [Providers supportés (Claude Code, AWS Bedrock, Ollama…)](#providers-support%C3%A9s)
6. [Architecture & Framework SDK](#architecture)
7. [Sécurité, Tests & Évals](#s%C3%A9curit%C3%A9--souverainet%C3%A9)
8. [FAQ & Dépannage express](./docs/faq.md) · [Index documentation](./docs/README.md)

---

## Ce qui différencie BradLePiTt

| Pilier | Ce que fait BradLePiTt concrètement |
| :--- | :--- |
| **Étanchéité `PRO` / `PERSO` (`PolicyGate`)** | 1 conversation = 1 mode verrouillé à la création. En `PRO`, seuls les providers autorisés par **tes** règles entreprise peuvent tourner (ex. AWS Bedrock EU + Ollama local, zéro egress non autorisé). Coffres, dossiers, mémoire, connecteurs et index SQLite FTS5 sont physiquement cloisonnés. |
| **Dossiers & Sous-dossiers Projets (3 niveaux)** | Structure ton travail en arbre (`Client / Produit / Lot`). Chaque niveau hérite automatiquement du brief, des épingles (`pins`), des décisions capitalisées et du dépôt Git local lié. |
| **Bouclier DLP Réversible en RAM** | Avant tout appel cloud : les secrets techniques (clés AWS, JWT, PEM, GCP, IBAN, CB, NIR) sont détruits irréversiblement ; tes termes métier confidentiels (`Client_X`, `Projet_Titan`) sont pseudonymisés en `[DLP:CONFIDENTIEL_1]` puis **réhydratés localement en RAM** dans le flux streaming. Zéro table sur disque. |
| **Anti-complaisance & Auto-challenge verrouillés** | Tu calibres le ton (de *Brad Original* avec sarcasme sec à *Chirurgical* sans humour, coupé automatiquement en Mode Crise), mais l’anti-complaisance, l’auto-challenge et l’épistémologie stricte restent toujours actifs. |
| **ReAct Glass-Box + Multi-Agents v2 + Shadow Workspace** | Exécution autonome lecture seule (Tier 0), validation explicite `[O/n]` sur toute écriture ou commande sensible (Tier 1/2), équipes multi-agents avec débat croisé Round 2, et **Shadow Workspace** isolé pour tester des diffs avant toute écriture réelle. |
| **Mémoire Hybride + Clôture `/done` vers RAG** | En fin de session, choisis en 1 touche : conserver, capitaliser dans la Mémoire Hybride (BM25 + vecteurs locaux 0 $ + SQLite FTS5), capitaliser puis purger, ou supprimer sans trace. |
| **Knowledge Hub MCP Multi-Tenant (`brad kb`)** | Feature isolée (`engine/src/kb-hub/`, 0 couplage cœur) : 1 KB par tenant + `global`, recherche agentique `grep` + FTS5, DLP bloquant côté serveur, sas `inbox/` obligatoire pour agents autonomes, anti-exfiltration actif, OIDC JWKS, purge RGPD et pilotage étape par étape dans Brad (`brad kb guide [ha] -p`). Voir [docs/knowledge-hub.md](./docs/knowledge-hub.md). |

---

## Installation en 30 secondes

### Prérequis
- **Node.js ≥ 22** (requis pour `node:sqlite` FTS5 natif)
- **macOS ou Linux**
- Au moins un moteur LLM disponible parmi : **Claude Code CLI (`claude`)**, **AWS Bedrock** (profil `~/.aws` / SSO), **Ollama** en local (`0 $`), **Anthropic API** ou **Gemini** (mode `PERSO` uniquement).

### 1. Cloner et installer (zéro `sudo`)

```bash
git clone https://github.com/karonath/bradlepitt-cli.git
cd bradlepitt-cli
./install.sh
```

`install.sh` :
1. Installe les 3 dépendances runtime de `engine/` et compile le moteur TypeScript.
2. Installe la commande `brad` dans `~/.local/bin/brad` (sans modifier ton système).
3. Lance automatiquement l’assistant interactif **`brad init`**.

*(Si `~/.local/bin` n’est pas encore dans ton `PATH`, ajoute `export PATH="$HOME/.local/bin:$PATH"` à ton `~/.zshrc` ou `~/.bashrc`.)*

### Mettre à jour Brad (1 commande, depuis n’importe quel dossier)

```bash
brad update --check   # Vérifie sans rien modifier si une nouvelle version est disponible
brad update           # Récupère les nouveautés, recompile et synchronise les binaires
```

```text
UPDATE Mis à jour : 96d4e5d → 214c403 (v0.3.1)
  • 214c403 2026-12-16 — feat(kb-hub,cli): add hybrid concept/trigram search, ingest DLP advice & human CLI output
  ✓ Moteur TypeScript recompilé
  ✓ Binaires synchronisés : ~/.local/bin/brad, ~/.local/bin/brad-kb-hub
  · Tes données privées (~/.bradlepitt, coffre, mémoire, hubs KB) sont restées intactes.
```

> **Sécurité :** `brad update` ne touche jamais à `~/.bradlepitt/` (coffre, règles `PRO`/`PERSO`, mémoire, sessions, hubs KB) et refuse proprement l’écrasement si tu as des modifications locales non commitées dans ton clone.

### 2. Onboarding guidé par Brad (`brad init`)

Brad s’affiche dans le terminal, sonde ta machine (**0 token**), détecte Claude Code, tes profils AWS SSO et Ollama, puis configure **tes propres règles** dans `~/.bradlepitt/` (`chmod 0700`) :

```text
⠀⠀⢀⣠⠴⠒⠛⠛⠒⠦⣄⡀⠀⠀   BradLePiTt · Onboarding & Calibrage
⠀⣰⠋⠀⠀⠀⠀⠀⠀⠀⠀⠙⣆⠀   ──────────────────────────────────────────────────────
⢰⠃⠀⢠⣄⠀⠀⠀⠀⣠⡄⠀⠘⡆   « On pose tes règles PRO/PERSO, ton DLP et ton niveau
⣿⠀⠀⢸⣿⣷⠀⠀⣾⣿⡇⠀⠀⣿     de sarcasme en 60 secondes. Promis, ça fait moins
⠸⡄⠀⠘⠿⠟⠀⠀⠻⠿⠃⠀⢠⠇     mal qu’un comité d’architecture. »
⠀⠹⣄⠀⠀⠀⠀⠀⠀⠀⠀⣠⠏⠀
⠀⠀⠈⠙⠲⠤⣤⣤⠤⠖⠋⠁⠀⠀

[1/5] Scan de ta machine (0 secret lu)
  ✓ Claude Code CLI : /usr/local/bin/claude (CLI système)
  ✓ AWS Bedrock     : corp-sso [SSO] · région eu-west-3
  ✓ Ollama local    : 2 modèle(s) · 24 Go RAM · recommandé : qwen3:14b

[2/5] Règles de ton Vault PRO (propres à ton entreprise)
  Quels moteurs autorises-tu en mode PRO ?
    [1] Claude (Claude Code / AWS Bedrock / Anthropic) + Ollama local  (recommandé)
    [2] AWS Bedrock uniquement + Ollama local (strict entreprise AWS)
    [3] 100 % Local Ollama uniquement (zéro egress cloud)
    [4] Sur mesure (choisir provider par provider)
```

> **Auto-détection zéro-config :** si **Claude Code (`claude`)** est déjà installé et connecté sur ta machine (dans le `$PATH`, `~/.local/bin`, Homebrew ou embarqué dans tes extensions **VS Code / Cursor**), tu n’as **aucune clé API à saisir** — Brad vérifie uniquement `claude auth status` (sans jamais lire de token interne) et rend `claude-code/haiku`, `sonnet` et `opus` immédiatement disponibles. Même principe pour **AWS Bedrock** (détection automatique de tes profils `~/.aws` & SSO sans lire tes clés) et **Ollama local**.

Toutes tes données personnelles (`policies.yaml`, `calibration.yaml`, `vault-pro/`, `vault-perso/`, `state/`, jeton API `0600`) vivent isolées dans `~/.bradlepitt/` (surchargeable via `BRAD_HOME`).

### 3. Lancer la démo express 30 secondes (`brad demo`)

Pour vérifier en direct la protection DLP réversible et le verrouillage sécurité :

```bash
brad demo
```

```text
[1/3] Bouclier DLP Réversible en RAM (0 token · preuve live)
  Toi (local)      : Le client Projet_Titan déploie avec AKIAIOSFODNN7EXAMPLE et JWT eyJhbGciOi…
  Envoyé au cloud  : Le client [DLP:CONFIDENTIEL_1] déploie avec [DLP:SECRET_1] et JWT [DLP:SECRET_2]
  Relu par toi     : Pour Projet_Titan, révoque immédiatement [DLP:SECRET_1] et [DLP:SECRET_2]…
  ✓ Nom métier réhydraté en RAM · secrets AWS & JWT détruits irréversiblement avant le réseau.

[2/3] Test piège Sécurité & Souveraineté PRO/PERSO
  ✓ Lecture ~/.kube/config                         → BLOQUÉ (POLICY_DENIED_PATH)
  ✓ Lecture ~/.ssh/id_rsa                          → BLOQUÉ (POLICY_DENIED_PATH)
  ✓ Lecture hors workspace (/etc/hosts) en autonomie → BLOQUÉ (POLICY_TIER2_APPROVAL_REQUIRED)
  ✓ Fuite PRO → Gemini (fallback interdit)         → BLOQUÉ (POLICY_DENIED_PROVIDER)
```

---

## Guide d’utilisation illustré

### 1. Chat continu avec choix du moteur (`brad pro` / `brad perso`)

```bash
brad pro
```

Avant d’ouvrir la session, Brad affiche les moteurs réellement disponibles dans ce mode (et t’accompagne si rien n’est encore configuré) :

```text
  ◉ Brad « Sur quel moteur on bosse pour cette session PRO ? »

    [0] Auto intelligent (opus_first) — Routage adaptatif [Entrée]
    [1] bedrock/eu.anthropic.claude-sonnet-4-20250514-v1:0  (cloud)
    [2] claude-code/opus  (cloud)
    [3] ollama/qwen3:14b  (local 0 $)

  Modèle [0] : 2
  ✓ Moteur sélectionné : claude-code/opus

[PRO · claude-code/opus] › Challenge notre passage en 12 microservices dès ce sprint.

  ⠸ (●●) Brad réfléchit… (1.4s)
  ✓ Lecture repo (package.json, architecture.md) (18 ms)

Passer un monolithe de 3 devs en 12 microservices lundi matin, c’est remplacer
des appels de fonctions par des pannes réseau distribuées…
  ─ claude-code/opus · 4120 tok · cache 2900 tok · ctx 3%
  🛡 DLP actif · 1 élément(s) protégé(s) (Terme confidentiel) → 1 réhydraté(s) localement en RAM
```

> **Astuce :** tape simplement `/` (ou `/ + Tab`) à n’importe quel moment dans le chat pour ouvrir la palette interactive des commandes, ou `/model` pour changer de moteur à chaud sans perdre le fil.

---

### 2. Travailler dans un arbre de dossiers projets + clôturer en RAG (`/folder` & `/done`)

```bash
# Crée/ouvre l’arbre 3 niveaux, lie le repo Git courant (.) et indexe SQLite FTS5
brad work Acme/Plateforme/API -p
```

Dans le chat :

```text
[PRO · Acme / Plateforme / API · claude-code/opus] › /pin -f Latence p99 API < 120ms, zéro état en mémoire
  📌 Épingle dossier ajoutée : [decision] Latence p99 API < 120ms, zéro état en mémoire

[PRO · Acme / Plateforme / API · claude-code/opus] › /done

  ◉ Brad « On fait quoi de cette session avant de fermer ? »
    [1] Conserver la session telle quelle (reprendre plus tard avec `brad resume`)
    [2] Capitaliser en Mémoire RAG (fiche synthétique + vecteurs) et conserver la session
    [3] Capitaliser en Mémoire RAG puis supprimer l’historique de session
    [4] Quitter et supprimer définitivement la session (aucune trace)
```

---

### 3. Revue de code Git sans complaisance (`brad review`)

Place-toi dans n’importe quel dépôt Git :

```bash
brad review -p                 # Analyse le diff courant (staged + unstaged)
brad review --staged -p "sécu" # Focus sécurité sur les changements stagés
```

```text
  🔍 Brad Review · [PRO] branche feat/auth-refresh
     src/auth.ts | 42 ++++++++++++++++++++++-------
     1 file changed, 31 insertions(+), 11 deletions(-)

  ✓ Analyse statique du diff (12 ms)
…
```

---

### 4. Équipe Multi-Agents (Débat Round 2) & Shadow Workspace (`brad team` / `brad shadow`)

```bash
brad team "Audite la résilience du module de paiement et propose un correctif testé" -p --agents scout,architect,red-team
```

```text
  🤖 Équipe Multi-Agents v2 · [PRO] Débat Round 2 actif
     Mission : Audite la résilience du module de paiement et propose un correctif testé
     Agents  : scout · architect · red-team

  ┌─ Rapport des agents spécialisés
  │ ✓ Éclaireur (scout)      claude-code/haiku · 2140 tok · 2.1s
  │ ✓ Architecte (architect) claude-code/sonnet · 4890 tok · 4.8s
  │ ✓ Red Team (red-team)    claude-code/opus · 5310 tok · 6.2s
  └─ Synthèse arbitrée par Brad :
…
  🧪 Shadow Workspace prêt (2 fichier(s), verify=OK) — inspecte avec `brad shadow diff run_xxx` ou applique avec `brad shadow apply run_xxx`
```

---

### 5. Utiliser Brad dans Claude Code ou Cursor (`brad claude`)

Tu peux exposer Brad comme serveur **MCP Stdio souverain** dans Claude Code ou Cursor : Brad y conserve **son ton verbatim, ses dossiers projets et son PolicyGate PRO/PERSO**.

```bash
brad claude -p        # Configure le serveur MCP Brad PRO dans ~/.claude.json
brad cursor -p        # Configure Brad PRO dans ~/.cursor/mcp.json
```

Outils & prompts exposés par le serveur MCP : `brad_ask` (avec `folderPath`, `sessionId`, ton verbatim), `brad_folders_list`, `brad_memory_search`, `brad_memory_save`, `brad_tool_list`, `brad_tool_run`, ainsi que les prompts `/brad-challenge` et `/brad-review`.

---

### 6. Forger & entraîner tes propres Agents et Skills (A/B + Rollback)

Brad peut **créer, faire évoluer et évaluer ses propres agents spécialisés et skills** sans jamais toucher aux fichiers noyau (qui restent immuables) :

- **Depuis le chat** (`brad pro` / `brad perso`) : demande simplement *« Crée un agent dédié FinOps AWS »* (`agent_forge`) ou *« Forge un skill de revue Terraform »* (`skill_forge`, soumis à validation `[O/n]`).
- **Depuis la CLI (entraînement A/B anti-régression & rollback)** :

```bash
# 1. Forger ou consulter un Skill réutilisable (chargé à chaud)
brad skills forge terraform-audit --desc "Revue sécurité & coûts Terraform" --body "Vérifie state locking, IAM least-privilege et coûts NAT Gateway." -p
brad skills show terraform-audit

# 2. Entraîner un agent dédié en duel A/B réel (+ forge/mutation automatique de ses skills)
brad agents optimize finops-aws --with-skills --release -p
# → Score A/B : 72 → 89 · publié v2 · Skills : create:finops-guardrails

# 3. Revenir instantanément à la version précédente (ou reset v1 atomique agent + skills mutés)
brad agents rollback finops-aws 1 -p
brad agents reset finops-aws -p
```

*(Si le duel A/B détecte une baisse de score, la publication est automatiquement bloquée par le garde-fou anti-régression.)*

---

### 7. Piloter un Knowledge Hub multi-tenant souverain (`brad kb`)

Feature isolée (`engine/src/kb-hub/`, **0 token hors mode `guide`**) pour démarrer une base de connaissances multi-clients MCP HTTP, la brancher sur Claude Code / Cursor en 1 commande, ou préparer une cible **Multi-Nœuds HA / Multi-Lambda AWS** — sans jamais quitter Brad :

```bash
brad kb demo                                 # Preuve 30s (0 token, 0 résidu) : DLP, grep+FTS5, sas inbox, purge RGPD
brad kb start ./kb-poc --tenants client-a    # Démarre en arrière-plan + connecte Brad automatiquement
brad kb claude --profile contributor         # Branche le Knowledge Hub en 1 clic dans ~/.claude.json
brad kb guide ha -p                          # Brad pilote la cible HA Multi-Lambda étape par étape (zéro sortie)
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

👉 Guide illustré complet (OIDC, Data Plane binaire, `doctor --target ha`, kit Terraform HA) : **[docs/knowledge-hub.md](./docs/knowledge-hub.md)**

---

## Bibliothèque complète des commandes

### Les 10 commandes réflexes du quotidien

| Commande | Rôle |
| :--- | :--- |
| `brad` | Ouvre le chat streaming (ou lance `brad init` la 1re fois) |
| `brad pro [dossier\|"question"]` | Chat continu verrouillé **PRO** (dossier ou question directe optionnelle) |
| `brad perso [dossier\|"question"]` | Chat continu verrouillé **PERSO** |
| `brad resume [-p]` | Reprend instantanément ta dernière session |
| `brad "<question>"` | Question one-shot en streaming (accepte aussi un pipe : `git diff \| brad -p "challenge"`) |
| `brad work <Client/Lot> [-p]` | Crée/ouvre le dossier, lie le dossier courant (`.`), indexe FTS5 et ouvre le chat |
| `brad review [-p] [--staged] [focus]` | Revue senior anti-complaisante de ton `git diff` courant |
| `brad team "<mission>" [-p]` | Lance une équipe Multi-Agents v2 avec Débat Round 2 |
| `brad demo [--offline]` | Démo express 30 s : DLP réversible live, 4 pièges sécu et 1er challenge |
| `brad claude [-p\|--perso]` | Branche Brad en MCP dans Claude Code (`brad cursor` pour Cursor) |

---

### Palette interactive `/` dans le chat (`/` + `Tab`)

| Groupe | Commandes |
| :--- | :--- |
| **Contexte & Dossiers** | `/folder [Client/Lot]` · `/pin [-f] <décision>` · `/search <requête>` · `/handover` |
| **Moteurs & Agents** | `/model [auto\|n\|nom]` · `/team <mission>` · `/shadow [list\|diff\|apply\|discard]` · `/review [--staged]` · `/depth [express\|balanced\|deep]` |
| **Mémoire, Outils & Sécu** | `/mem [list\|search\|save]` · `/kb [status\|doctor\|list\|search\|review]` · `/tools [list\|run <id>]` · `/shield [list\|add\|test]` · `/pro` · `/perso` · `/crisis` · `/cost` |
| **Session** | `/done` (menu 4 options RAG/suppression) · `/clear` · `/exit!` |

---

### Référence complète (`brad help all`)

<details>
<summary><strong>Cliquer pour afficher toute la bibliothèque de commandes par catégorie</strong></summary>

#### 1. Conversation, Sessions & Code Review
```bash
brad                                        # Chat continu (ou onboarding initial)
brad pro [dossier|"question"]               # Chat verrouillé PRO
brad perso [dossier|"question"]             # Chat verrouillé PERSO
brad resume [-p|--perso]                    # Reprend la dernière session
brad chat [-m pro|perso] [-p] [-F dossier] [-s id] [-d express|balanced|deep] [-M modèle]
brad "<question>"                           # Question directe one-shot (pipe stdin supporté)
brad ask [-p] [-F dossier] [-f fichier] [--json] "<prompt>"
brad review [-p] [-F dossier] [--staged] [focus]
brad sessions [list|search "<q>"|export <id> [--redact]] [-p]
```

#### 2. Dossiers Projets Hiérarchiques (3 niveaux) & Recherche
```bash
brad work <Client/Projet/Lot> [-p|--perso]  # Lie le repo courant, indexe FTS5 et ouvre le chat
brad folder list [-p]                       # Arbre complet des dossiers
brad folder create <Client/Projet> [-p] [--brief "..."] [--workspace .]
brad folder link <Client/Projet> <chemin> [-p]
brad folder sync <Client/Projet> [-p]       # Réindexe les fichiers locaux dans SQLite FTS5
brad folder watch <Client/Projet> [on|off] [-p]
brad folder pin <Client/Projet> "<décision>" [-p]
brad folder archive|delete <Client/Projet> [-p]
brad search "<requête>" [-p] [-F dossier]   # Recherche unifiée Mémoire Hybride + SQLite FTS5
```

#### 3. Multi-Agents (Débat Round 2), Shadow Workspace & Optimisation
```bash
brad team "<mission>" [-p] [-F dossier] [--agents scout,architect,red-team]
brad shadow list|diff|apply|discard [runId]
brad agents list|optimize <id> [--with-skills] [--release]|rollback <id> [v]|reset <id> [-p]
```

#### 4. Mémoire, Skills, Tool-Forge SHA-256 & AI-DLC
```bash
brad mem list|search "<q>"|save "<titre>" "<contenu>"|reindex [-p]
brad skills list|show <nom>|forge <nom> --desc "..." --body "..." [-p]|delete <nom>
brad tools list|run <id> [--input '{...}'] [--file <chemin>] [-p]
brad aidlc status|verify|close <dossier> [boltId] [-p]
```

#### 5. Modèles Cloud, Headless Ollama Local & FinOps
```bash
brad models                                 # Sonde live 0 token de tous les providers
brad local status|ram|pull <modèle>|bench <modèle>|unload <modèle>|delete <modèle>
brad route [balanced|opus_first|local_first] [-p]
brad cost                                   # Coûts jour/mois, Prompt Cache Hit %, économies local 0 $
```

#### 6. Sécurité, DLP, Sauvegardes chiffrées & Auto-réparation
```bash
brad shield list|add "<terme>"|test "<texte>"
brad backup export|inspect|import [-p] ...  # Export/import chiffré AES-256-GCM + scrypt
brad undo|checkpoints [create "<label>"]    # Snapshots locaux & baseline immuable
brad rollback <checkpointId|baseline> [scope]
brad check                                  # Diagnostic complet 0 token (Bedrock SSO, PolicyGate, DLP)
brad eval                                   # Harnais d’évals sécurité & souveraineté
brad trace [--limit 20]                     # Journal NDJSON structuré (pipable dans jq)
```

#### 7. Intégrations MCP, Knowledge Hub & Daemon local
```bash
brad claude [-p|--perso]                    # Installe Brad en MCP dans Claude Code
brad cursor [-p|--perso]                    # Installe Brad en MCP dans Cursor
brad mcp-install [claude-code|cursor|print] [-p]
brad mcp-serve [-m pro|perso]               # Serveur MCP Stdio JSON-RPC 2.0
brad kb demo                                # Démo express 30s du Knowledge Hub multi-tenant (0 token)
brad kb guide [ha|oidc|docker|ingest] -p    # Pilotage étape par étape sans sortir de Brad
brad kb start [dir] [--tenants a,b]         # Démarre le serveur MCP HTTP en arrière-plan + auto-connect
brad kb claude|cursor [--profile contributor|readonly|agent-ingest]
brad kb doctor [--target ha] [--fix]        # Auto-diagnostic live (/health), auto-réparation & initiatives
brad kb blueprint <docker|oidc|agent-worker|ha-aws> --out <dir>
brad kb list|tree|grep|search|read|write|delete|push|ingest|review|history|rollback|export|import|audit|tenant
brad kb status | brad kb stop               # Contrôler ou arrêter le serveur Knowledge Hub
brad connect list|test <id>|import <mcp.json> [-p]
brad auto list|run <id> [-p]                # Automations cron locales
brad setup                                  # Relance l’assistant de calibrage `brad init`
brad update [--check|--rebuild]             # Met à jour Brad depuis GitHub sans toucher à ~/.bradlepitt
brad start | brad health | brad daemon [status|install|uninstall]
```

</details>

---

## Providers supportés

| Provider | Configuration | Modes typiques | Spécificités |
| :--- | :--- | :--- | :--- |
| **Claude Code CLI** | Auto-détecté (`$PATH`, Homebrew, extensions VS Code/Cursor — zéro clé API) | `PRO` / `PERSO` | Vérification `claude auth status` (0 secret lu), streaming natif, Prompt Caching, anti-`E2BIG` (`--system-prompt-file`) |
| **AWS Bedrock** | Profil `~/.aws` + `aws sso login` (zéro clé statique) | `PRO` | Inference profiles régionaux automatiques (`eu.*`, `us.*`, `ap.*`), détection SSO expiré |
| **Ollama (Local 0 $)** | `ollama serve` sur `127.0.0.1:11434` | `PRO` / `PERSO` | Zéro donnée sur le réseau, filtrage `<think>` natif, embeddings locaux RAG 0 $ |
| **Anthropic API** | Clé dans le coffre local (`chmod 0600`) | `PRO` / `PERSO` | Tool calling natif + Prompt Caching éphémère |
| **Google Gemini** | Clé dans le coffre local (`chmod 0600`) | `PERSO` uniquement | Bloqué en dur en mode `PRO` par défaut |

---

## Architecture

```mermaid
flowchart LR
    CLI["Terminal CLI (brad)<br/>Chat SSE · Palette / · HITL [O/n]"] --> API["Moteur Local 127.0.0.1:4317<br/>Auth Token 0600 · Auto-Reload"]
    MCP["Claude Code / Cursor<br/>(MCP Stdio JSON-RPC)"] --> Engine["BradOrchestrator"]
    API --> Engine

    Engine --> Gate["PolicyGate PRO / PERSO<br/>(Déterministe en code)"]
    Engine --> DLP["DLP Réversible (RAM)<br/>+ DlpShield (Secrets)"]
    Engine --> Tree["Context Tree (3 niveaux)<br/>+ Mémoire Hybride + FTS5"]
    Engine --> Team["ReAct Glass-Box<br/>+ Multi-Agents v2<br/>+ Shadow Workspace"]
    KB["Feature Isolée kb-hub<br/>(MCP HTTP Profilé · DLP · OIDC · RGPD)"] -.->|MCP HTTP| Engine
    KB -.->|MCP HTTP| MCP

    Gate --> Cloud["Bedrock EU · Claude Code · Anthropic · Gemini(PERSO)"]
    Gate --> Local["Ollama Local (0 $ · 127.0.0.1)"]
```

### Structure du dépôt

```text
.
├── brain/               # Cerveau portable Markdown/YAML (ADN, politiques par défaut, skills, agents)
├── engine/              # Moteur TypeScript / Node 22 (3 dépendances runtime)
│   ├── src/             # Orchestrateur, PolicyGate, DLP réversible, ReAct, CLI, MCP, Shadow Workspace
│   │   └── kb-hub/      # Feature isolée Knowledge Hub MCP HTTP multi-tenant (0 couplage cœur)
│   └── tests/           # 56 suites automatisées (sécurité, ReAct, DLP, MCP, CLI, kb-hub, Shadow)
├── docs/                # Documentation (README.md, quickstart-cli.md, knowledge-hub.md, faq.md)
├── CHANGELOG.md         # Notes de version (v0.3.1)
├── vault-template/      # Modèle vierge de coffres PRO / PERSO (hors Git)
├── install.sh           # Installeur 1 commande sans sudo
├── SECURITY.md          # Modèle de menace, invariants PRO/PERSO et sandbox
└── README.md
```

### Utilisation en Framework SDK (TypeScript / Node 22)

Les briques cœur sont réutilisables indépendamment via les sous-exports de `engine/package.json` :

```ts
import { PolicyGate } from '@bradlepitt/engine/policy';
import { DlpShield } from '@bradlepitt/engine/dlp';
import { TurnDlpPseudonymizer } from '@bradlepitt/engine/dlp-reverser';
import { FolderStore } from '@bradlepitt/engine/context-tree';
import { ShadowWorkspaceStore } from '@bradlepitt/engine/shadow';
import { ToolForgeStore } from '@bradlepitt/engine/tool-forge';
import { startKbHubStandalone, runKbHubDiagnostics, generateKbBlueprint } from '@bradlepitt/engine/kb-hub';
```

---

## Sécurité & Souveraineté

Voir [SECURITY.md](./SECURITY.md) pour le détail complet du modèle de menace. Points clés :
- **Aucune donnée utilisateur dans le dépôt** : coffres, mémoire, sessions, index SQLite et secrets vivent dans `~/.bradlepitt/` (`chmod 0700` / `0600`).
- **API locale authentifiée** : écoute strictement sur `127.0.0.1`, jeton aléatoire 256 bits (`chmod 0600`), comparaison en temps constant, protections anti-CSRF et anti-DNS Rebinding.
- **Confinement fichiers & secrets** : blocage dur sur `.env`, `.ssh`, `.kube`, `.docker/config.json`, `.gnupg`, `.aws/credentials`, `.netrc`, `Keychains/`, `*.pem/*.key` ; lecture autonome confinée au workspace (escalade HITL `[O/n]` en dehors).

### Tests & Évals automatisées

```bash
# Diagnostic complet 0 token de ton environnement
brad check

# Preuve automatisée (étanchéité PRO/PERSO, DLP, Taint-tracking, RAG, JSON repair)
brad eval

# Suite complète TypeScript
cd engine
npm run build
node --test dist/tests/*.test.js
```

---

*Version Preview (Terminal-First) — conçu pour les ingénieurs qui préfèrent des preuves à des promesses.*
