#!/usr/bin/env bash
set -euo pipefail

# BradLePiTt — Installeur Terminal-First (zéro sudo, données privées isolées dans ~/.bradlepitt)
# Usage :
#   ./install.sh                  (depuis un clone local)
#   ./install.sh --no-init        (installe le binaire `brad` sans lancer le wizard `brad init`)
#   BRAD_REPO_URL=... ./install.sh

RUN_INIT=1
for arg in "$@"; do
  case "$arg" in
    --no-init) RUN_INIT=0 ;;
    -h|--help)
      echo "Usage: ./install.sh [--no-init]"
      exit 0
      ;;
  esac
done

BRAD_HOME="${BRAD_HOME:-$HOME/.bradlepitt}"
BIN_DIR="${BRAD_BIN_DIR:-$HOME/.local/bin}"

find_node() {
  for candidate in \
    "${BRAD_NODE_BIN:-}" \
    "$(command -v node 2>/dev/null || true)" \
    "$HOME/.local/node/bin/node" \
    "/opt/homebrew/bin/node" \
    "/usr/local/bin/node"; do
    if [[ -n "$candidate" && -x "$candidate" ]]; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

NODE_BIN="$(find_node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "[BradLePiTt] Erreur : Node.js >= 22 introuvable." >&2
  echo "Installe Node.js 22+ (ex. brew install node@22 ou https://nodejs.org) puis relance ./install.sh." >&2
  exit 1
fi

NODE_DIR="$(dirname "$NODE_BIN")"
NPM_BIN="$NODE_DIR/npm"
if [[ ! -x "$NPM_BIN" ]]; then
  NPM_BIN="$(command -v npm 2>/dev/null || true)"
fi
if [[ -z "$NPM_BIN" || ! -x "$NPM_BIN" ]]; then
  echo "[BradLePiTt] Erreur : npm introuvable à côté de $NODE_BIN." >&2
  exit 1
fi

NODE_MAJOR="$("$NODE_BIN" -p "Number(process.versions.node.split('.')[0])")"
if [[ "$NODE_MAJOR" -lt 22 ]]; then
  echo "[BradLePiTt] Erreur : Node.js v$NODE_MAJOR détecté (>= 22 requis pour SQLite FTS5 natif)." >&2
  exit 1
fi

# Détermine si on est déjà dans un dépôt BradLePiTt ou s'il faut cloner dans ~/.bradlepitt/app
SCRIPT_DIR=""
if [[ -n "${BASH_SOURCE[0]:-}" && -f "${BASH_SOURCE[0]}" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

if [[ -n "$SCRIPT_DIR" && -f "$SCRIPT_DIR/engine/package.json" ]]; then
  APP_DIR="$SCRIPT_DIR"
else
  APP_DIR="$BRAD_HOME/app"
  REPO_URL="${BRAD_REPO_URL:-}"
  if [[ ! -f "$APP_DIR/engine/package.json" ]]; then
    if [[ -z "$REPO_URL" ]]; then
      echo "[BradLePiTt] Erreur : exécute ./install.sh depuis le dépôt BradLePiTt ou définis BRAD_REPO_URL=<url-git>." >&2
      exit 1
    fi
    mkdir -p "$BRAD_HOME"
    chmod 700 "$BRAD_HOME"
    echo "[BradLePiTt] Clonage dans $APP_DIR..."
    git clone --depth 1 "$REPO_URL" "$APP_DIR"
  else
    echo "[BradLePiTt] Mise à jour dans $APP_DIR..."
    git -C "$APP_DIR" pull --ff-only || true
  fi
fi

echo "[BradLePiTt] Build du moteur TypeScript (3 dépendances runtime)..."
export PATH="$NODE_DIR:$PATH"
(
  cd "$APP_DIR/engine"
  if [[ -f package-lock.json && ( ! -d node_modules || package-lock.json -nt node_modules/.package-lock.json ) ]]; then
    "$NPM_BIN" ci --no-audit --no-fund
  elif [[ ! -d node_modules ]]; then
    "$NPM_BIN" install --no-audit --no-fund
  fi
  "$NPM_BIN" run build
)

mkdir -p "$BIN_DIR"
WRAPPER="$BIN_DIR/brad"
cat > "$WRAPPER" <<EOF
#!/usr/bin/env bash
exec "$NODE_BIN" "$APP_DIR/engine/dist/src/cli.js" "\$@"
EOF
chmod 755 "$WRAPPER"

KB_WRAPPER="$BIN_DIR/brad-kb-hub"
cat > "$KB_WRAPPER" <<EOF
#!/usr/bin/env bash
exec "$NODE_BIN" "$APP_DIR/engine/dist/src/kb-hub/standalone.js" "\$@"
EOF
chmod 755 "$KB_WRAPPER"

echo "[BradLePiTt] Binaires installés : $WRAPPER et $KB_WRAPPER"
echo "[BradLePiTt] Astuce : pour mettre à jour plus tard depuis n'importe où, tape simplement \`brad update\`."
if [[ ":$PATH:" != *":$BIN_DIR:"* ]]; then
  echo ""
  echo "  ⚠️  Ajoute $BIN_DIR à ton PATH pour utiliser \`brad\` partout :"
  echo "     export PATH=\"$BIN_DIR:\$PATH\""
  echo ""
fi

if [[ "$RUN_INIT" -eq 1 ]]; then
  exec "$WRAPPER" init
fi
