# BradLePiTt — Guide Terminal & Claude Code (2 minutes)

BradLePiTt est un **orchestrateur IA souverain, multi-LLM et anti-complaisant**, utilisable à 100 % dans le terminal et dans Claude Code / Cursor (via MCP), avec **étanchéité `PRO` / `PERSO` enforcée en code**, **arbres de dossiers projets à contexte hérité** et **bouclier DLP réversible en RAM**.

---

## 1. Installation (1 commande, zéro `sudo`)

Prérequis : **Node.js ≥ 22**.

```bash
./install.sh
```

`install.sh` compile `engine/` (3 dépendances runtime), installe `~/.local/bin/brad` et lance **`brad setup`** (Brad apparaît en Braille HD, détecte Claude Code / AWS Bedrock / Ollama, et configure tes propres règles `PRO`/`PERSO`, DLP et sarcasme dans `~/.bradlepitt/`).

---

## 2. Les 8 commandes réflexes du quotidien

```bash
brad                          # Ouvre le chat streaming (ou setup la 1re fois)
brad pro                      # Ouvre Brad verrouillé PRO
brad pro acme/api             # Ouvre Brad PRO directement dans le dossier acme/api
brad perso                    # Ouvre Brad verrouillé PERSO
brad "Challenge cette archi"  # Question directe sans même taper "ask"
brad work acme/api            # Crée/ouvre le dossier, lie le repo (.), indexe FTS5 et ouvre le chat
brad review -p                # Lit automatiquement ton git diff et le fait challenger par Brad
brad claude                   # Branche Brad dans Claude Code (ton verbatim + dossiers)
brad check                    # Diagnostic complet 0 token (Bedrock SSO, PolicyGate, DLP, sandbox)
```

---

## 3. Bibliothèque complète (`brad help all`)

- **Dossiers & Recherche** : `brad folder list|create|link|sync|watch|pin|archive|delete`, `brad search "<requête>"` (Mémoire Hybride + SQLite FTS5)
- **Multi-Agents & Shadow Workspace** : `brad team "<mission>" -p`, `brad shadow list|diff|apply|discard`, `brad agents list|optimize|rollback`
- **Cerveau, Skills, Tool-Forge & AI-DLC** : `brad mem save|search|reindex`, `brad skills list|show`, `brad tools list|run`, `brad aidlc status|verify|close`
- **Modèles Cloud, Ollama Local & FinOps** : `brad models`, `brad local status|pull|bench|unload|delete`, `brad route balanced|opus_first|local_first`, `brad cost`
- **Sécurité & Résilience** : `brad shield list|add|test`, `brad backup export|inspect|import`, `brad undo`, `brad eval`, `brad trace`
- **Connecteurs & Automations** : `brad connect list|test|import <mcp.json>`, `brad auto list|run`, `brad daemon`

---

## 4. Utiliser les briques comme Framework SDK (TypeScript / Node 22)

```ts
import { PolicyGate } from '@bradlepitt/engine/policy';
import { DlpShield } from '@bradlepitt/engine/dlp';
import { TurnDlpPseudonymizer } from '@bradlepitt/engine/dlp-reverser';
import { FolderStore } from '@bradlepitt/engine/context-tree';
import { ShadowWorkspaceStore } from '@bradlepitt/engine/shadow';
import { ToolForgeStore } from '@bradlepitt/engine/tool-forge';
```
