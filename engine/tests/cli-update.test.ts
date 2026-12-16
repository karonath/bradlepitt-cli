import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runBradUpdate } from '../src/cli-update.js';

function git(cwd: string, args: string[]): string {
  const res = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Brad Test',
      GIT_AUTHOR_EMAIL: 'brad@example.test',
      GIT_COMMITTER_NAME: 'Brad Test',
      GIT_COMMITTER_EMAIL: 'brad@example.test',
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return (res.stdout || '').trim();
}

test('brad update: check, dirty guard, ff-only pull, wrappers sync, and up-to-date idempotence', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'brad-update-test-'));
  const remoteBare = path.join(tmpRoot, 'remote.git');
  const authorRepo = path.join(tmpRoot, 'author');
  const userRepo = path.join(tmpRoot, 'user-install');
  const binDir = path.join(tmpRoot, 'bin');

  try {
    // 1. Créer un dépôt distant bare + un clone auteur avec v0.3.0
    fs.mkdirSync(remoteBare, { recursive: true });
    git(remoteBare, ['init', '--bare', '--initial-branch=main']);

    fs.mkdirSync(path.join(authorRepo, 'engine', 'dist', 'src', 'kb-hub'), { recursive: true });
    git(authorRepo, ['init', '--initial-branch=main']);
    fs.writeFileSync(path.join(authorRepo, 'README.md'), '# Brad v0.3.0\n', 'utf8');
    fs.writeFileSync(
      path.join(authorRepo, 'engine', 'package.json'),
      JSON.stringify({ name: '@bradlepitt/engine', version: '0.3.0' }),
      'utf8',
    );
    git(authorRepo, ['add', '.']);
    git(authorRepo, ['commit', '-m', 'chore: initial v0.3.0']);
    git(authorRepo, ['tag', 'v0.3.0']);
    git(authorRepo, ['remote', 'add', 'origin', remoteBare]);
    git(authorRepo, ['push', '-u', 'origin', 'main', '--tags']);

    // 2. Cloner côté utilisateur
    const cloneRes = spawnSync('git', ['clone', remoteBare, userRepo], { encoding: 'utf8' });
    assert.equal(cloneRes.status, 0, cloneRes.stderr);

    // Créer de faux dist/*.js pour vérifier la sync des wrappers sans lancer tsc
    fs.mkdirSync(path.join(userRepo, 'engine', 'dist', 'src', 'kb-hub'), { recursive: true });
    fs.writeFileSync(path.join(userRepo, 'engine', 'dist', 'src', 'cli.js'), '// cli\n', 'utf8');
    fs.writeFileSync(
      path.join(userRepo, 'engine', 'dist', 'src', 'kb-hub', 'standalone.js'),
      '// kb-hub\n',
      'utf8',
    );

    // 3. Pousser une nouvelle version côté auteur
    fs.writeFileSync(path.join(authorRepo, 'README.md'), '# Brad v0.3.1\n', 'utf8');
    git(authorRepo, ['add', 'README.md']);
    git(authorRepo, ['commit', '-m', 'feat: nouvelle amélioration Brad']);
    git(authorRepo, ['tag', 'v0.3.1']);
    git(authorRepo, ['push', 'origin', 'main', '--tags']);

    // 4. --check détecte 1 commit en retard sans modifier le disque
    const check = runBradUpdate({ repoRoot: userRepo, checkOnly: true });
    assert.equal(check.ok, true);
    assert.equal(check.mode, 'check');
    assert.equal(check.upToDate, false);
    assert.equal(check.behindCount, 1);
    assert.equal(check.incomingCommits.length, 1);
    assert.match(check.incomingCommits[0]!.subject, /nouvelle amélioration Brad/);
    assert.equal(fs.readFileSync(path.join(userRepo, 'README.md'), 'utf8'), '# Brad v0.3.0\n');

    // 5. Garde-fou working tree sale : refuse proprement avec solution stash
    fs.writeFileSync(path.join(userRepo, 'README.md'), '# Modif locale non commitée\n', 'utf8');
    assert.throws(
      () => runBradUpdate({ repoRoot: userRepo, skipBuild: true }),
      /Solutions proposées par Brad/,
    );
    git(userRepo, ['checkout', '--', 'README.md']);

    // 6. Mise à jour effective : pull --ff-only + wrappers synchronisés
    const applied = runBradUpdate({
      repoRoot: userRepo,
      skipBuild: true,
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.updated, true);
    assert.equal(applied.afterVersion, 'v0.3.1');
    assert.notEqual(applied.beforeCommit, applied.afterCommit);
    assert.equal(fs.readFileSync(path.join(userRepo, 'README.md'), 'utf8'), '# Brad v0.3.1\n');

    // 7. Re-lancer avec binDir sans build (en testant idempotence + sync wrappers via rebuild non requis)
    const upToDateRes = runBradUpdate({ repoRoot: userRepo, skipBuild: true });
    assert.equal(upToDateRes.upToDate, true);
    assert.equal(upToDateRes.updated, false);

    // 8. Erreur propre sur un répertoire sans .git
    const noGitDir = path.join(tmpRoot, 'no-git');
    fs.mkdirSync(noGitDir, { recursive: true });
    assert.throws(
      () => runBradUpdate({ repoRoot: noGitDir }),
      /Installation sans dépôt Git/,
    );

    // 9. Vérifier la création des wrappers quand binDir est fourni et dist existe
    fs.mkdirSync(binDir, { recursive: true });
    // On recrée un commit distant pour vérifier le chemin complet syncWrappers (sans npm/tsc car node_modules absent)
    fs.mkdirSync(path.join(userRepo, 'engine', 'node_modules', 'typescript', 'bin'), { recursive: true });
    fs.writeFileSync(
      path.join(userRepo, 'engine', 'node_modules', 'typescript', 'bin', 'tsc'),
      'process.exit(0);\n',
      'utf8',
    );
    const rebuilt = runBradUpdate({
      repoRoot: userRepo,
      rebuildIfUpToDate: true,
      binDir,
    });
    assert.equal(rebuilt.rebuilt, true);
    assert.equal(rebuilt.wrappersUpdated.length, 2);
    assert.ok(fs.existsSync(path.join(binDir, 'brad')));
    assert.ok(fs.existsSync(path.join(binDir, 'brad-kb-hub')));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
