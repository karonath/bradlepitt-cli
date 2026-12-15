import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Écriture disque atomique (write tmp dans le même répertoire + renameSync).
 * Empêche toute corruption de fichier d'état (sessions.json, folders.json, secrets.json…)
 * en cas d'arrêt brutal, de crash ou de coupure courant.
 */
export function atomicWriteFileSync(
  targetPath: string,
  content: string | Buffer,
  options: { fileMode?: number; dirMode?: number } = {},
): void {
  const dir = path.dirname(targetPath);
  const fileMode = options.fileMode ?? 0o600;
  const dirMode = options.dirMode ?? 0o700;

  fs.mkdirSync(dir, { recursive: true, mode: dirMode });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, content, { mode: fileMode });
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

export function atomicWriteJsonSync(
  targetPath: string,
  data: unknown,
  options: { fileMode?: number; dirMode?: number; pretty?: boolean } = {},
): void {
  const serialized =
    options.pretty === false ? JSON.stringify(data) : JSON.stringify(data, null, 2);
  atomicWriteFileSync(targetPath, serialized, options);
}
