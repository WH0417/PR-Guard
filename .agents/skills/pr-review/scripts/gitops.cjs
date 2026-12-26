'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual: same } = require('node:util');

const hash = data => createHash('sha256').update(data).digest('hex');
const stat = p => fs.lstatSync(p, { throwIfNoEntry: false });
const read = p => JSON.parse(fs.readFileSync(p, 'utf8'));
const split = s => s.split('\0').filter(Boolean);
function check(ok, reason) { if (!ok) throw new Error(reason); }
function git(root, args, index, input) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' };
  if (index) env.GIT_INDEX_FILE = index;
  const r = spawnSync('git', ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false',
    ...args], { cwd: root, env, input, windowsHide: true, encoding: 'utf8',
    timeout: 60000, maxBuffer: 64 * 1024 * 1024 });
  check(!r.error && r.status === 0, 'git ' + args[0] + ' failed: ' +
    (r.error?.message || r.stderr || r.signal || r.status));
  check(!r.stdout.includes('\uFFFD'), 'non UTF-8 Git output');
  return r.stdout.replace(/\r?\n$/, '');
}
function repository(root) {
  check(path.isAbsolute(root), 'absolute repository root required');
  check(!Object.keys(process.env).some(k => /^GIT_(DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE)$/i.test(k)),
    'remove Git repository overrides');
  root = fs.realpathSync.native(root);
  const dirs = git(root, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']).split(/\r?\n/);
  check(dirs.length === 3 && fs.realpathSync.native(dirs[0]) === root, 'use the repository root');
  const gitDir = fs.realpathSync.native(dirs[1]);
  const common = fs.realpathSync.native(dirs[2]);
  return { root, gitDir, common, indexPath: path.join(gitDir, 'index'), log: path.join(common, 'pr-review-git') };
}
function ready(repo, locked = false) {
  const markers = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD',
    'BISECT_LOG', 'rebase-apply', 'rebase-merge', 'sequencer', 'HEAD.lock', 'index.lock'];
  for (const name of markers) {
    if (locked && name === 'index.lock') continue;
    check(!stat(path.join(repo.gitDir, name)), 'Git operation in progress: ' + name);
  }
  check(stat(repo.indexPath)?.isFile(), 'missing or unsupported Git index');
  const ref = git(repo.root, ['symbolic-ref', '-q', 'HEAD']);
  check(ref.startsWith('refs/heads/'), 'local branch required');
  check(!stat(path.join(repo.common, ref + '.lock')), 'branch update in progress');
  return ref.slice('refs/heads/'.length);
}
function resolveBase(root, ref) {
  check(typeof ref === 'string' && ref && !ref.startsWith('-'), 'local base required');
  let base = ref;
  if (ref !== 'HEAD' && !/^[a-f0-9]{7,64}$/i.test(ref)) {
    if (!ref.startsWith('refs/heads/')) base = 'refs/heads/' + ref;
    git(root, ['check-ref-format', base]);
  }
  const sha = git(root, ['rev-parse', '--verify', '--end-of-options', base + '^{commit}']);
  if (/^[a-f0-9]{7,64}$/i.test(ref)) check(sha.startsWith(ref.toLowerCase()), 'ambiguous base');
  return sha;
}
const report = p => /^role-team-output(?:\/|$)/i.test(p);
function permitted(p) {
  check(typeof p === 'string' && !/[\\:\x00-\x1f]/.test(p) &&
    !p.split('/').some(s => !s || s === '.' || s === '..' || s.toLowerCase() === '.git'), 'unsafe Git path');
  check(!report(p) && !/(^|\/)(\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.ssh|\.aws|\.vscode|\.idea|credentials\.json|secrets?\..+|id_(rsa|ed25519)|[^/]+\.(pem|key|pfx|p12|local))(\/|$)/i.test(p),
    'report, secret or local configuration: ' + p);
}
function fileAt(root, name) {
  permitted(name);
  let file = root;
  for (const part of name.split('/')) {
    file = path.join(file, part);
    const info = stat(file);
    if (!info) return null;
    check(file === path.join(root, name) ? info.isFile() : info.isDirectory(), 'unsupported file or link: ' + name);
  }
  return file;
}
function work(repo, paths, backup) {
  return paths.map((name, i) => {
    const file = fileAt(repo.root, name);
    if (!file) return null;
    const bytes = fs.readFileSync(file);
    if (backup) fs.writeFileSync(path.join(backup, String(i)), bytes, { flag: 'wx', mode: 0o600 });
    return { sha256: hash(bytes), mode: fs.statSync(file).mode };
  });
}
function changes(root, index) {
  const rows = split(git(root, ['status', '--porcelain=v1', '-z', '--no-renames',
    '--untracked-files=all', '--ignore-submodules=none'], index));
  const found = new Map();
  for (const row of rows) {
    const code = row.slice(0, 2), name = row.slice(3);
    if (code === '??' && report(name)) continue;
    permitted(name);
    check(!found.has(name) && /^(\?\?|[AMD] | [MD])$/.test(code), 'partial staging or unsupported change: ' + name);
    found.set(name, code);
  }
  return found;
}
function temporary(parent, fn) {
  const dir = fs.mkdtempSync(path.join(parent, 'pr-git-'));
  try { return fn(dir); } finally {
    check(path.dirname(dir) === parent && stat(dir)?.isDirectory(), 'unexpected temporary directory');
    fs.rmSync(dir, { recursive: true, maxRetries: 3 });
  }
}
function inspect(repo, baseRef, allow, index, locked = false) {
  const { root, gitDir, indexPath } = repo;
  const branch = ready(repo, locked);
  const head = resolveBase(root, 'HEAD');
  const base = resolveBase(root, baseRef);
  if (base !== head) git(root, ['merge-base', '--is-ancestor', base, head]);
  check(Array.isArray(allow), 'explicit paths required');
  allow.forEach(permitted);
  const rows = changes(root);
  const paths = [...rows.keys()].sort();
  check(same(paths, [...allow].sort()), 'dirty paths differ from authorized scope');
  const entries = git(root, ['ls-files', '-v', '--stage', '-z']);
  check(split(entries).every(line => /^H 100(644|755) [a-f0-9]+ 0\t/.test(line)),
    'unsupported index flags, links, conflicts or submodules');
  check(split(git(root, ['ls-tree', '-r', '-z', head])).every(line => line.startsWith('100')),
    'unsupported links or submodules in HEAD');
  const working = work(repo, paths);
  paths.forEach((name, i) => {
    check((working[i] === null) === rows.get(name).includes('D'),
      'deleted path restored or file disappeared: ' + name);
  });
  fs.copyFileSync(indexPath, index, fs.constants.COPYFILE_EXCL);
  const unstaged = paths.filter(p => rows.get(p)[1] !== ' ');
  if (unstaged.length) git(root, ['add', '--pathspec-from-file=-', '--pathspec-file-nul'], index, unstaged.join('\0') + '\0');
  const tree = git(root, ['write-tree'], index);
  const changed = split(git(root, ['diff-tree', '--no-renames', '-r', '-z', '--name-only', head, tree, '--'])).sort();
  check(same(paths, changed), 'candidate tree differs from authorized scope');
  return { root, gitDir, branch, head, baseRef, base, tree, paths, index: hash(entries), working };
}
function capture(root, base, paths) {
  const repo = repository(root);
  return temporary(repo.gitDir, dir => inspect(repo, base, paths, path.join(dir, 'index')));
}

// Keep a durable intent before starting Git. An interrupted or unexpected result
// blocks new writes even if the caller retries with a different task identifier.
function save(file, value) {
  const tmp = file + '.new';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true });
  fs.renameSync(tmp, file);
}
function guarded(root, operation) {
  const repo = repository(root);
  const { log } = repo;
  if (!stat(log)) fs.mkdirSync(log, { mode: 0o700 });
  check(stat(log).isDirectory(), 'unsupported Git ledger');
  const lock = path.join(log, 'operation.lock');
  const pending = path.join(log, 'pending.json');
  const head = resolveBase(root, 'HEAD');
  check(!stat(lock) && !stat(pending), 'Git operation active or interrupted, inspect HEAD ' + head + ' and ' + log);
  fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
  try {
    const branch = ready(repo);
    const latest = path.join(log, hash(branch) + '.json');
    const last = stat(latest) ? read(latest) : null;
    return operation({ ...repo, head, branch, last, pending, latest });
  } catch (e) {
    if (stat(pending)) {
      let actual = 'unknown';
      try { actual = resolveBase(root, 'HEAD'); } catch {}
      throw new Error('Git result unverified, further writes stopped. Before ' + head + ', HEAD ' + actual + ', see ' + pending + '. ' + e.message);
    }
    throw e;
  } finally { fs.unlinkSync(lock); }
}
function verify(repo, parent, tree, index) {
  const sha = resolveBase(repo.root, 'HEAD');
  check(ready(repo, !!index) === repo.branch &&
    git(repo.root, ['show', '-s', '--format=%P %T', sha]) === parent + ' ' + tree,
    'unexpected branch, parent or tree: ' + sha);
  check(!changes(repo.root, index).size, 'workspace or index changed during Git operation');
  return sha;
}
function commit(root, snapshot, message, runId) {
  check(typeof runId === 'string' && runId.trim() && typeof message === 'string' && message.trim(), 'runId and message required');
  check(snapshot.paths?.length, 'nothing to commit');
  return guarded(root, repo => {
    const { branch, head, indexPath, log, pending, latest, last } = repo;
    const key = hash(JSON.stringify([runId, snapshot.tree]));
    const recovery = path.join(log, key);
    if (stat(recovery)) {
      check(last?.recovery === recovery && last.commit === head && !last.rollback &&
        same(read(path.join(recovery, 'snapshot.json')), snapshot), 'candidate already attempted or reverted');
      return { ...last, already: true };
    }
    const lock = indexPath + '.lock';
    fs.writeFileSync(lock, '', { flag: 'wx' });
    let published = false;
    try {
      return temporary(repo.gitDir, dir => {
        const index = path.join(dir, 'candidate');
        const current = inspect(repo, snapshot.baseRef, snapshot.paths, index, true);
        check(same(snapshot, current) && current.head === head && current.branch === branch, 'snapshot drift');
        fs.mkdirSync(recovery, { mode: 0o700 });
        fs.copyFileSync(indexPath, path.join(recovery, 'index'));
        save(path.join(recovery, 'snapshot.json'), current);
        const { paths, tree } = current;
        check(same(work(repo, paths, recovery), current.working) && same([...changes(repo.root).keys()].sort(), paths) &&
          ready(repo, true) === branch && resolveBase(repo.root, 'HEAD') === head &&
          resolveBase(repo.root, snapshot.baseRef) === snapshot.base, 'workspace or branch drift');
        const intent = { runId, branch, parent: head, tree, recovery };
        save(pending, { operation: 'commit', ...intent });
        // Hooks and signing run normally with a private index. Publish it only
        // after checking the exact Git result. Never write business files.
        git(repo.root, ['commit', '-m', message], index);
        const sha = verify(repo, head, tree, index);
        check(git(repo.root, ['write-tree'], index) === tree, 'hook modified the index');
        fs.copyFileSync(index, lock);
        fs.renameSync(lock, indexPath);
        published = true;
        const result = { ...intent, commit: sha };
        save(path.join(recovery, 'commit.json'), result);
        save(latest, result);
        fs.unlinkSync(pending);
        return result;
      });
    } finally {
      // Another Git process may already own a new lock once the rename succeeds.
      if (!published && stat(lock)?.size === 0) fs.unlinkSync(lock);
    }
  });
}
function rollback(root, expectedSha) {
  return guarded(root, repo => {
    const { branch, head, last, pending, latest, log } = repo;
    check(last && last.branch === branch && (!expectedSha || last.commit === expectedSha), 'no matching tool commit on this branch');
    const { commit: original, parent, recovery } = last;
    const { rollback: done, ...record } = last;
    check(recovery === path.join(log, hash(JSON.stringify([last.runId, last.tree]))) &&
      same(read(path.join(recovery, 'commit.json')), record), 'invalid tool ledger');
    if (done) {
      check(done.commit === head, 'HEAD moved after rollback: ' + done.commit + ' -> ' + head);
      return { ...done, already: true };
    }
    check(original === head, 'HEAD moved: ' + original + ' -> ' + head);
    const before = read(path.join(recovery, 'snapshot.json'));
    check(before.head === parent && before.tree === last.tree && before.branch === branch, 'invalid recovery snapshot');
    const tree = git(repo.root, ['rev-parse', parent + '^{tree}']);
    const clean = () => {
      check(verify(repo, parent, last.tree) === original, 'HEAD drift');
      const current = capture(repo.root, 'HEAD', []);
      check(current.tree === last.tree && current.head === original && current.branch === branch, 'rollback drift');
      before.paths.forEach((name, i) => {
        if (before.working[i] === null) check(!fileAt(repo.root, name), 'would overwrite ignored file: ' + name);
      });
    };
    clean();
    temporary(fs.realpathSync.native(os.tmpdir()), dir => {
      const copy = path.join(dir, 'repo');
      git(repo.root, ['clone', '--quiet', '--local', '--no-hardlinks', '--no-checkout', '--', repo.root, copy]);
      git(copy, ['checkout', '--detach', original]);
      git(copy, ['revert', '--no-commit', original]);
      check(git(copy, ['write-tree']) === tree, 'rollback rehearsal failed');
    });
    clean();
    save(pending, { operation: 'revert', ...record });
    git(repo.root, ['revert', '--no-edit', original]);
    const result = { commit: verify(repo, original, tree), reverted: original, tree, branch, recovery };
    save(path.join(recovery, 'rollback.json'), result);
    save(latest, { ...last, rollback: result });
    fs.unlinkSync(pending);
    return result;
  });
}

module.exports = { capture, commit, rollback };
