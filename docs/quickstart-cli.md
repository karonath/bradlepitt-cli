# BradLePiTt — Guide Terminal & Claude Code (2 minutes)

```text
⠀⠀⢀⣠⠴⠒⠛⠛⠒⠦⣄⡀⠀⠀   « Installe-moi en 1 commande, verrouille ton mode PRO,
⠀⣰⠋⠀⠀⠀⠀⠀⠀⠀⠀⠙⣆⠀     et arrête de coller tes clés AWS dans le cloud. »
⢰⠃⠀⢠⣄⠀⠀⠀⠀⣠⡄⠀⠘⡆
⣿⠀⠀⢸⣿⣷⠀⠀⣾⣿⡇⠀⠀⣿   100 % Terminal · MCP Natif · DLP Réversible · Knowledge Hub
⠸⡄⠀⠘⠿⠟⠀⠀⠻⠿⠃⠀⢠⠇
⠀⠹⣄⠀⠀⠀⠀⠀⠀⠀⠀⣠⠏⠀
⠀⠀⠈⠙⠲⠤⣤⣤⠤⠖⠋⠁⠀⠀
```

---

## 1. Installation (1 commande, zéro `sudo`)

Prérequis : **Node.js ≥ 22**.

```bash
./install.sh
```

`install.sh` compile `engine/` (3 dépendances runtime), installe `~/.local/bin/brad` et lance **`brad setup`** (Brad apparaît en Braille HD, détecte Claude Code / AWS Bedrock / Ollama, et configure tes propres règles `PRO`/`PERSO`, DLP et sarcasme dans `~/.bradlepitt/`).

### Mettre à jour Brad plus tard (1 commande, depuis n'importe quel dossier)

```bash
brad update --check           # Vérifie sans rien modifier si une nouvelle version est disponible
brad update                   # Récupère la dernière version, recompile et synchronise les binaires
```

> **Zéro risque pour tes données :** `brad update` ne touche jamais à `~/.bradlepitt/` (coffre, profils `PRO`/`PERSO`, mémoire, sessions, hubs KB) et s'arrête proprement si tu as des modifications locales non commitées dans le dépôt.  
> **Un blocage ou une question (PATH, DLP, Ollama, Claude Code, désinstallation) ?** Consulte la **[FAQ & Dépannage](./faq.md)**.

---

## 2. Les commandes réflexes du quotidien

```bash
brad                          # Ouvre le chat streaming (ou setup la 1re fois)
brad pro [acme/api]           # Ouvre Brad verrouillé PRO (optionnel : dossier projet)
brad perso                    # Ouvre Brad verrouillé PERSO
brad "Challenge cette archi"  # Question directe en streaming (accepte stdin pipé)
brad work acme/api -p         # Crée/ouvre le dossier, lie le repo (.) et indexe FTS5
brad review -p [--staged]     # Lit ton git diff et le fait challenger par Brad
brad demo --offline           # Démo express 30s : DLP réversible & challenge
brad kb demo                  # Démo express 30s : Knowledge Hub MCP multi-tenant
brad kb guide -p              # Pilote un Knowledge Hub étape par étape sans sortir de Brad
brad claude -p                # Branche Brad en MCP dans Claude Code (ton verbatim + dossiers)
brad check                    # Diagnostic complet 0 token (Bedrock SSO, PolicyGate, DLP, sandbox)
brad update [--check]         # Met à jour Brad depuis GitHub sans toucher à ~/.bradlepitt
```

---

## 3. Bibliothèque complète (`brad help all`)

* **Dossiers & Recherche :** `brad folder list|create|link|sync|watch|pin|archive|delete`, `brad search "<requête>"` (Mémoire Hybride + SQLite FTS5)
* **Knowledge Hub MCP multi-tenant :** `brad kb demo`, `brad kb guide [ha|oidc|docker|ingest] -p`, `brad kb start|status|stop`, `brad kb claude|cursor`, `brad kb doctor [--target ha] [--fix]`, `brad kb blueprint <docker|oidc|agent-worker|ha-aws>`, `brad kb list|tree|grep|search|read|write|delete|push|ingest|review|history|rollback|reindex|export|import|audit|tenant` (voir [docs/knowledge-hub.md](knowledge-hub.md))
* **Multi-Agents & Shadow Workspace :** `brad team "<mission>" -p`, `brad shadow list|diff|apply|discard`, `brad agents list|optimize|rollback`
* **Cerveau, Skills, Tool-Forge & AI-DLC :** `brad mem save|search|reindex`, `brad skills list|show`, `brad tools list|run`, `brad aidlc status|verify|close`
* **Modèles Cloud, Ollama Local & FinOps :** `brad models`, `brad local status|pull|bench|unload|delete`, `brad route balanced|opus_first|local_first`, `brad cost`
* **Sécurité & Résilience :** `brad shield list|add|test`, `brad backup export|inspect|import`, `brad undo`, `brad eval`, `brad trace`
* **Connecteurs & Automations :** `brad connect list|test|import <mcp.json>`, `brad auto list|run`, `brad daemon`

---

## 4. Utiliser les briques comme Framework SDK (TypeScript / Node 22)

```ts
import { PolicyGate } from '@bradlepitt/engine/policy';
import { DlpShield } from '@bradlepitt/engine/dlp';
import { TurnDlpPseudonymizer } from '@bradlepitt/engine/dlp-reverser';
import { FolderStore } from '@bradlepitt/engine/context-tree';
import { ShadowWorkspaceStore } from '@bradlepitt/engine/shadow';
import { ToolForgeStore } from '@bradlepitt/engine/tool-forge';
import {
  startKbHubStandalone,
  runKbHubDiagnostics,
  generateKbBlueprint,
} from '@bradlepitt/engine/kb-hub';
```
