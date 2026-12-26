'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { capture, commit, rollback } = require('../.agents/skills/pr-review/scripts/gitops.cjs');

function fixture(t) {
  const tmp = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, 'pr-git-test-'));
  const file = p => path.join(root, p);
  const put = (p, value) => fs.writeFileSync(file(p), value);
  const get = p => fs.readFileSync(file(p), 'utf8');
  const old = { ...process.env };
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = file('no-global');
  t.after(() => {
    for (const key of ['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL']) {
      if (key in old) process.env[key] = old[key];
      else delete process.env[key];
    }
    assert.equal(fs.realpathSync.native(root), root);
    assert.equal(path.dirname(root), tmp);
    fs.rmSync(root, { recursive: true, maxRetries: 3 });
  });
  const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 15000 }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  put('source', 'old\n');
  put('delete', 'remove\n');
  put('.gitignore', 'ignored\n');
  git('add', '--', 'source', 'delete', '.gitignore');
  git('commit', '-m', 'baseline');
  git('switch', '-c', 'topic');
  const head = git('rev-parse', 'HEAD');
  return { root, file, put, get, git, head };
}

test('exact mixed snapshot commits once, recovers index and bytes, rehearses and reverts once', t => {
  const { root, git, file, get, put, head } = fixture(t);
  fs.mkdirSync(file('role-team-output'));
  put('role-team-output/report.md', 'local');
  assert.equal(capture(root, head, []).tree, git('rev-parse', 'HEAD^{tree}'));
  put('source', 'changed\n');
  git('add', 'source');
  fs.unlinkSync(file('delete'));
  put('-[新 文件]', Buffer.from([0, 1, 254]));
  const before = fs.readFileSync(file('.git/index'));
  const paths = ['source', '-[新 文件]', 'delete'];
  const s = capture(root, 'main', paths);
  assert.deepEqual(fs.readFileSync(file('.git/index')), before);
  assert.equal(s.head, head);
  assert.equal(s.branch, 'topic');
  const result = commit(root, JSON.parse(JSON.stringify(s)), 'precise commit', 'run-1');
  assert.equal(result.parent, head);
  assert.equal(git('rev-parse', 'HEAD^{tree}'), s.tree);
  assert.deepEqual(fs.readFileSync(path.join(result.recovery, 'index')), before);
  assert.deepEqual(fs.readFileSync(path.join(result.recovery, '0')), Buffer.from([0, 1, 254]));
  assert.equal(git('status', '--porcelain'), '?? role-team-output/');
  assert.equal(commit(root, s, 'same task', 'run-1').already, true);
  assert.throws(() => rollback(root, head), /matching/);
  put('other', 'preserve');
  assert.throws(() => rollback(root), /changed/);
  assert.equal(get('other'), 'preserve');
  fs.unlinkSync(file('other'));
  const undo = rollback(root, result.commit);
  assert.equal(undo.reverted, result.commit);
  assert.equal(git('rev-parse', 'HEAD^'), result.commit);
  assert.equal(git('rev-parse', 'HEAD^{tree}'), git('rev-parse', 'main^{tree}'));
  assert.equal(rollback(root).already, true);
  assert.equal(git('rev-list', '--count', 'HEAD'), '3');
  assert.equal(get('role-team-output/report.md'), 'local');
  assert.throws(() => commit(root, s, 'again', 'run-1'), /reverted/);
});

test('rejects unauthorized, sensitive, partial, operation, detached and unintegrated states', t => {
  const { root, git, put, file } = fixture(t);
  put('source', 'changed');
  assert.throws(() => capture(root, 'main', []), /scope/);
  put('.env', 'fixture');
  assert.throws(() => capture(root, 'main', ['source', '.env']), /secret/);
  fs.unlinkSync(file('.env'));
  git('add', 'source');
  put('source', 'other');
  assert.throws(() => capture(root, 'main', ['source']), /partial/);
  put('.git/MERGE_HEAD', 'fake');
  assert.throws(() => capture(root, 'main', ['source']), /in progress/);
  fs.unlinkSync(file('.git/MERGE_HEAD'));
  git('add', 'source');
  git('commit', '-m', 'topic only');
  git('switch', 'main');
  assert.throws(() => capture(root, 'topic', []), /merge-base/);
  git('switch', '--detach');
  assert.throws(() => capture(root, 'HEAD', []), /symbolic-ref/);
});

test('file drift, index drift and HEAD advancement leave user work intact', t => {
  const { root, git, head, put, get } = fixture(t);
  put('source', 'one');
  const s = capture(root, 'main', ['source']);
  put('source', 'two');
  assert.throws(() => commit(root, s, 'drift', 'x'), /drift/);
  assert.equal(get('source'), 'two');
  put('source', 'one');
  git('add', 'source');
  assert.throws(() => commit(root, s, 'index drift', 'x'), /drift/);
  assert.equal(git('rev-parse', 'HEAD'), head);
  commit(root, capture(root, 'main', ['source']), 'ok', 'x');
  git('commit', '--allow-empty', '-m', 'another author');
  assert.throws(() => rollback(root), /HEAD moved/);
  assert.equal(git('log', '-1', '--format=%s'), 'another author');
});

test('a rejecting hook leaves original index and work intact, interrupted intent blocks retries', t => {
  const { root, git, head, put, get, file } = fixture(t);
  put('source', 'value');
  const s = capture(root, 'HEAD', ['source']);
  const hook = '.git/hooks/pre-commit';
  put(hook, '#!/bin/sh\nexit 1\n');
  fs.chmodSync(file(hook), 0o755);
  assert.throws(() => commit(root, s, 'blocked', 'x'), /unverified/);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('diff', '--cached', '--name-only'), '');
  assert.equal(get('source'), 'value');
  assert.throws(() => commit(root, s, 'retry', 'x'), /interrupted/);
  assert.throws(() => rollback(root), /interrupted/);
});

test('hook rewriting the proposed tree is detected and cannot authorize rollback', t => {
  const { root, put, file, git, head } = fixture(t);
  put('source', 'new');
  const hook = '.git/hooks/pre-commit';
  put(hook, '#!/bin/sh\necho changed > source\ngit add source\n');
  fs.chmodSync(file(hook), 0o755);
  const s = capture(root, 'HEAD', ['source']);
  assert.throws(() => commit(root, s, 'hook drift', 'x'), /unexpected branch, parent or tree/);
  assert.notEqual(git('rev-parse', 'HEAD'), head);
  assert.throws(() => rollback(root), /interrupted/);
});

test('rollback never replaces an ignored file created after a deletion', t => {
  const { root, put, get, git, file } = fixture(t);
  put('ignored', 'tracked');
  git('add', '-f', 'ignored');
  git('commit', '-m', 'tracked despite ignore');
  git('rm', '--cached', 'ignored');
  assert.throws(() => capture(root, 'HEAD', ['ignored']), /deleted path restored/);
  fs.unlinkSync(file('ignored'));
  const s = capture(root, 'HEAD', ['ignored']);
  const result = commit(root, s, 'remove ignored', 'delete');
  put('ignored', 'new user content');
  assert.throws(() => rollback(root), /overwrite ignored/);
  assert.equal(get('ignored'), 'new user content');
  assert.equal(git('rev-parse', 'HEAD'), result.commit);
});
