/**
 * Patterns de sécurité centralisés (source unique de vérité côté moteur) :
 * - Fichiers secrets / clés système interdits en lecture/écriture/contexte IDE
 * - Variables d'environnement sensibles
 * - Fichiers de build/hooks interdits en écriture dans le Shadow Workspace
 */

export const SENSITIVE_FILE_RE =
  /(^|\/)(\.env(\.|$)|secrets\.json$|\.ssh(\/|$)|\.aws\/credentials$|\.gnupg(\/|$)|\.kube(\/|$)|\.docker\/config\.json$|\.git-credentials$|\.netrc$|Keychains\/|id_(rsa|ed25519|ecdsa)|\.(pem|key|p12|pfx|kdbx)$)/i;

export const SENSITIVE_ENV_RE =
  /(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|AUTH_HEADER|AWS_|ANTHROPIC|GEMINI|OPENAI|SSH_AUTH_SOCK|DATABASE_URL|GH_|GITHUB_|NPM_CONFIG_)/i;

/**
 * Fichiers de configuration/hooks exécutables par npm, pytest, cargo, vitest/jest ou make :
 * interdits en écriture/édition dans le Shadow Workspace afin qu'un agent ne puisse
 * pas détourner `npm test` / `pytest` / `cargo test` pour exécuter du code arbitraire.
 */
export const SHADOW_FORBIDDEN_WRITE_RE =
  /(^|\/)(?:(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|\.npmrc|\.yarnrc(?:\.yml)?|conftest\.py|setup\.py|pyproject\.toml|pytest\.ini|build\.rs|Cargo\.toml|Makefile|GNUmakefile|tsconfig\.json|vitest\.config\.[a-z]+|jest\.config\.[a-z]+)$|(?:\.git|\.husky|\.home|\.tmp)(?:\/|$))/i;

export function isSensitiveFilePath(filePath: string): boolean {
  return SENSITIVE_FILE_RE.test(filePath.replace(/\\/g, '/'));
}

export function isShadowForbiddenWritePath(relPosixPath: string): boolean {
  const norm = relPosixPath.replace(/\\/g, '/').replace(/^\/+/, '');
  return SHADOW_FORBIDDEN_WRITE_RE.test(norm);
}
