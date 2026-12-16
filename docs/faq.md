# FAQ & Dépannage — BradLePiTt (`brad` CLI)

```text
⠀⠀⢀⣠⠴⠒⠛⠛⠒⠦⣄⡀⠀⠀   BradLePiTt · FAQ & Dépannage Terrain
⠀⣰⠋⠀⠀⠀⠀⠀⠀⠀⠀⠙⣆⠀   ────────────────────────────────────────────────────────
⢰⠃⠀⢠⣄⠀⠀⠀⠀⣠⡄⠀⠘⡆   « Avant d'ouvrir un ticket ou de tout réinstaller,
⣿⠀⠀⢸⣿⣷⠀⠀⣾⣿⡇⠀⠀⣿     regarde ici. 90 % des blocages se règlent en 1 commande
⠸⡄⠀⠘⠿⠟⠀⠀⠻⠿⠃⠀⢠⠇     et 0 token. »
⠀⠹⣄⠀⠀⠀⠀⠀⠀⠀⠀⣠⠏⠀
⠀⠀⠈⠙⠲⠤⣤⣤⠤⠖⠋⠁⠀⠀   100 % Terminal · Zéro copie cloud non contrôlée · Node ≥ 22
```

> **Réflexe n°1 avant tout :** lance **`brad check`** (diagnostic 0 token du socle) ou **`brad kb doctor`** (diagnostic du Knowledge Hub). Dans la majorité des cas, Brad te donne directement la cause exacte et la commande de correction.

---

## Sommaire

1. [Installation, `PATH` & Mises à jour](#1-installation-path--mises-à-jour)
2. [Sécurité, `PRO` / `PERSO` & Bouclier DLP](#2-sécurité-pro--perso--bouclier-dlp)
3. [Modèles LLM, Coûts & Ollama Local](#3-modèles-llm-coûts--ollama-local)
4. [Claude Code, Cursor & Knowledge Hub (`brad kb`)](#4-claude-code-cursor--knowledge-hub-brad-kb)
5. [Dépannage express (Symptôme → Solution)](#5-dépannage-express-symptôme--solution)
6. [Où sont mes données ? Réinitialiser ou désinstaller](#6-où-sont-mes-données--réinitialiser-ou-désinstaller)

---

## 1. Installation, `PATH` & Mises à jour

### `command not found: brad` après `./install.sh`
`install.sh` installe `brad` et `brad-kb-hub` dans `~/.local/bin` sans `sudo`. Si ce dossier n'est pas encore dans ton `PATH`, ajoute-le à ton shell :

```bash
# macOS / zsh
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc && source ~/.zshrc

# Linux / bash
echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.bashrc && source ~/.bashrc
```

### Erreur « Node.js >= 22 requis » ou SQLite FTS5 introuvable
Brad s'appuie sur le module natif `node:sqlite` (zéro compilation C++). Vérifie ta version avec `node -v`.
- **macOS (Homebrew) :** `brew install node@22`
- **nvm / fnm :** `nvm install 22 && nvm use 22`
- Tu peux aussi forcer un binaire Node précis lors de l'installation : `BRAD_NODE_BIN=/chemin/vers/node ./install.sh`.

### Comment mettre à jour Brad facilement ?
Depuis **n'importe quel dossier** dans ton terminal :

```bash
brad update --check   # Vérifie sans rien modifier si une nouvelle version existe
brad update           # Met à jour (git pull --ff-only), recompile et synchronise les binaires
```

`brad update` **ne touche jamais** à `~/.bradlepitt/` (coffre, profils `PRO`/`PERSO`, mémoire, sessions, hubs KB). Si tu as modifié des fichiers dans ton clone local, Brad refuse proprement l'écrasement et t'indique la commande `git stash` exacte.

*(Si tu es encore sur une version antérieure à `v0.3.1`, fais une seule fois `cd <ton-clone> && git pull --ff-only && ./install.sh --no-init`, puis toutes les mises à jour suivantes passeront par `brad update`.)*

---

## 2. Sécurité, `PRO` / `PERSO` & Bouclier DLP

### Qu'est-ce qui part réellement vers le cloud ?
- **En mode `PRO` :** uniquement les providers que **tu** as autorisés dans `~/.bradlepitt/policies.yaml` (ex. AWS Bedrock EU, Claude Code CLI, ou 100 % Ollama local = zéro egress). Gemini est bloqué en dur en mode `PRO`.
- **Avant tout envoi vers un LLM cloud**, le **Bouclier DLP (`DlpShield`)** scanne ton message en local :
  - les **secrets techniques** (clés AWS `AKIA…`, clés Anthropic/OpenAI, tokens GitHub/GitLab, clés privées PEM, JWT, IBAN, cartes bancaires, NIR) sont masqués/bloqués ;
  - tes **termes confidentiels personnalisés** (`brad shield add "MonClient"`) sont pseudonymisés en RAM (`[DLP:CONFIDENTIEL_1]`) avant l'appel cloud puis réhydratés localement en streaming. Aucune table de correspondance n'est écrite sur disque.
- **À 0 token (aucun LLM appelé) :** `brad demo --offline`, `brad check`, `brad shield test`, `brad kb demo`, `brad kb start|ingest|search|grep|doctor|blueprint|claude`.

### Quelle est la différence entre `brad pro` et `brad perso` ?
1 session = 1 mode **verrouillé à la création** par `PolicyGate` (impossible de basculer une conversation en cours de `PRO` vers `PERSO` ou inversement). Les dossiers, mémoires, connecteurs MCP, index FTS5 et coffres sont physiquement séparés.

### Le DLP bloque un document ou un terme alors que c'est un faux positif
Tu peux tester ce qui déclenche le DLP en 1 seconde sans rien envoyer :

```bash
brad shield test "colle ici l'extrait suspect"
```

- **Sur `brad kb` (Knowledge Hub) :** le serveur est en `--dlp block` par défaut pour empêcher qu'un secret soit écrit sur disque ou dans Git. Retire le secret du document source avant d'ingérer. Sur un hub de test local uniquement, tu peux choisir `--dlp redact` à l'initialisation (`brad kb init ... --dlp redact`).
- **Dans le chat Brad :** liste tes termes personnalisés avec `brad shield list`.

### Les jetons du Knowledge Hub sont-ils exposés ?
Non :
- Les jetons locaux sont écrits dans `kb-tokens.json` en **`chmod 0600`** et masqués par défaut à l'affichage terminal (`kba_490e…9206`).
- Pour éviter de laisser un jeton dans ton historique shell (`~/.zsh_history`), utilise **`brad kb start`** (auto-connexion transparente) ou **`brad kb connect <url> --token-file <dossier> --role admin`** (ou la variable `BRAD_KB_TOKEN`).
- Le contenu lu sur un Knowledge Hub distant est marqué `ephemeralRemote` : **il n'est jamais recopié dans tes sessions locales** (`state/sessions/*.json`).

---

## 3. Modèles LLM, Coûts & Ollama Local

### Comment savoir quel moteur Brad utilise et combien ça coûte ?

```bash
brad models             # Sonde live 0 token des 5 providers disponibles
brad route              # Voir ou changer la stratégie (balanced | opus_first | local_first)
brad cost               # Coûts jour/mois, Prompt Cache Hit %, économies local 0 $
```

Dans une session `brad chat`, tape `/model` pour changer de moteur à la volée.

### Ollama est détecté mais Brad passe quand même sur Claude
Vérifie qu'Ollama tourne et possède au moins un modèle téléchargé :

```bash
brad local status
brad local ram          # Recommande un modèle adapté à ta RAM
brad local pull qwen3:8b
brad route local_first -p
```

### Comment utiliser Brad sans clé API Anthropic ?
Deux options zéro clé API manuelle :
1. **Claude Code CLI (`claude`)** déjà connecté sur ton poste : Brad le détecte automatiquement via `claude auth status` (sans jamais lire de token interne).
2. **AWS Bedrock** via ton profil `~/.aws` / SSO (`aws sso login`), ou **Ollama local** (`0 $`).

Lance `brad setup` à tout moment pour recalibrer tes providers autorisés.

---

## 4. Claude Code, Cursor & Knowledge Hub (`brad kb`)

### Comment brancher Brad dans Claude Code ou Cursor ?
En 1 commande, sans éditer de JSON à la main (et sans écraser tes autres serveurs MCP) :

```bash
brad claude -p          # Branche le cerveau Brad (verbatim + dossiers) dans Claude Code
brad cursor -p          # Même chose dans Cursor

# Et pour brancher directement un Knowledge Hub MCP HTTP :
brad kb claude --profile contributor
brad kb cursor --profile readonly
```

**Important :** redémarre Claude Code ou Cursor après la commande pour qu'il recharge `~/.claude.json` / `~/.cursor/mcp.json`.

### Quelle est la différence entre `brad kb start` et `brad kb serve` ?
- **`brad kb start ./mon-kb --tenants client-a,client-b`** *(recommandé au quotidien)* : initialise si besoin, lance le serveur en arrière-plan (sans bloquer ton terminal), bascule sur un port libre si `4320` est pris, et connecte automatiquement Brad CLI. Arrêt avec `brad kb stop`.
- **`brad kb serve ./mon-kb`** : lance le serveur au premier plan (utile en conteneur Docker, CI ou débogage réseau).

### Est-ce que `brad kb` fonctionne en multi-nœuds / HA / Multi-Lambda AWS ?
Oui, avec accompagnement étape par étape sans sortir de Brad :

```bash
brad kb doctor --target ha      # Vérifie les prérequis HA (OIDC, stockage distribué, DLP, audit)
brad kb guide ha -p             # Brad pilote la bascule HA étape par étape avec validation [O/n]
brad kb blueprint ha-aws --out ./kb-ha-kit
```

Le mode local (`fs-git + SQLite FTS5`) est conçu pour 1 nœud (ne jamais partager SQLite WAL ou `.git` sur EFS/NFS). Le blueprint `ha-aws` génère la cible distribuée propre : S3 Versioning KMS + DynamoDB Conditional Lock + SQS FIFO par tenant + API Gateway OIDC + IAM séparé par profil + alarmes anti-exfiltration.

### Pourquoi `brad kb search` trouve-t-il même des synonymes sans Ollama ?
`kb_search` utilise un moteur **hybride 100 % local (0 $, offline)** : score **BM25 SQLite FTS5** combiné à des trigrammes et groupes conceptuels métier. Pour une correspondance exacte sur un identifiant, une variable ou un code erreur, utilise `brad kb grep "<motif>"`.

---

## 5. Dépannage express (Symptôme → Solution)

| Symptôme | Cause probable | Commande qui débloque |
| :--- | :--- | :--- |
| `command not found: brad` | `~/.local/bin` absent du `PATH` | `export PATH="$HOME/.local/bin:$PATH"` |
| `Aucun Knowledge Hub connecté` | Serveur KB non démarré ou arrêté | `brad kb start ./mon-kb --tenants client-a` |
| `fetch failed` sur `brad kb ...` | Le serveur KB n'écoute plus sur ce port | `brad kb status` puis `brad kb start` |
| `Garde-fou sécurité réseau` sur `0.0.0.0` | Exposition réseau avec `--auth local` refusée par sécurité | Passer en `--auth oidc --issuer <url>` (ou rester sur `127.0.0.1`) |
| `Index FTS5 absent ou désynchronisé` | Fichier `.kb-index.db` manquant ou modifié hors CLI | `brad kb doctor --fix` ou `brad kb reindex` |
| `RATE_LIMITED` sur `brad kb` | Bouclier anti-exfiltration déclenché (> 40 lectures / 5 min) | Vérifier `brad kb audit --status anomaly` puis ajuster si légitime |
| `brad update` refuse de mettre à jour | Fichiers modifiés localement dans ton clone Git | `git -C "<dossier>" stash push -m "pre-update" && brad update` |
| Traces trop succinctes lors d'un débogage | Filtrage du bruit interne actif par défaut | Lancer avec `BRAD_VERBOSE=1 brad ...` |
| Claude Code / Cursor ne voit pas `brad` MCP | Client MCP non redémarré après l'installation | Relancer `brad claude -p` puis redémarrer Claude Code / Cursor |

---

## 6. Où sont mes données ? Réinitialiser ou désinstaller

### Où vit quoi ?
- **Code & binaires :** ton dossier cloné (`bradlepitt-cli/`) + les 2 wrappers `~/.local/bin/brad` et `~/.local/bin/brad-kb-hub`.
- **Données privées (hors Git, `chmod 0700`) :** `~/.bradlepitt/` (`policies.yaml`, `calibration.yaml`, `vault-pro/`, `vault-perso/`, `state/`). Surchargeable via `BRAD_HOME`.
- **Knowledge Hubs créés :** dans le dossier que tu as passé à `brad kb start|init <dossier>`.

### Recalibrer mes règles sans perdre mes données
```bash
brad setup
```

### Faire une sauvegarde chiffrée avant un changement de machine
```bash
brad backup export -p --out ./brad-pro-backup.enc
```

### Désinstaller proprement Brad
```bash
brad kb stop 2>/dev/null || true
brad daemon uninstall 2>/dev/null || true
rm -f ~/.local/bin/brad ~/.local/bin/brad-kb-hub
# Optionnel — supprimer aussi le clone et tes données privées :
# rm -rf ~/.bradlepitt
```
