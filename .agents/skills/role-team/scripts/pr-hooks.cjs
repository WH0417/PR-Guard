'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ensure, git, read, inspect } = require('./pr-git.cjs');

const NAMES = ['pre-commit', 'pre-push'];
function hookPath(repo) {
  const dir = git(repo.root, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks').trim();
  ensure(path.resolve(dir) === path.resolve(repo.meta, 'hooks'),
    'custom/shared hooks path, no files changed');
  ensure(!fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink(), 'hook directory is a link');
  return dir;
}
function hookScript(name) {
  const quote = s => "'" + s.replaceAll('\\', '/').replaceAll("'", "'\\''") + "'";
  return '#!/bin/sh\n# role-team local PR gate v1\nexec ' + quote(process.execPath)
    + ' ' + quote(path.join(__dirname, 'local-pr.cjs')) + ' hook . ' + name + '\n';
}

function hooks(repo, action) {
  ensure(['install', 'remove'].includes(action), 'choose install or remove');
  const dir = hookPath(repo);
  const selected = action === 'install' ? read(repo.config).hooks ?? [] : NAMES;
  ensure(Array.isArray(selected) && selected.every(v => NAMES.includes(v)), 'unknown Git hook');
  const changes = [];
  for (const name of new Set(selected)) {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    const owned = stat?.isFile() && fs.readFileSync(file, 'utf8') === hookScript(name);
    if (action === 'install') {
      ensure(!stat || owned, 'existing hook preserved: ' + name);
      if (!stat) changes.push(name);
    } else if (owned) changes.push(name);
  }
  if (action === 'install' && changes.length) fs.mkdirSync(dir, { recursive: true });
  for (const name of changes) {
    const file = path.join(dir, name);
    if (action === 'install') fs.writeFileSync(file, hookScript(name), { flag: 'wx', mode: 0o755 });
    else fs.unlinkSync(file);
  }
  return { action, changed: changes };
}

function enforce(repo, name) {
  ensure(NAMES.includes(name), 'unrecognized hook');
  const config = read(repo.config);
  ensure(Array.isArray(config.hooks) && config.hooks.includes(name),
    'hook configuration changed; remove unused role-team hooks');
  const passed = read(path.join(repo.meta, 'role-team-pr', 'passed.json'));
  const { state, scope } = inspect(repo, config);
  ensure(passed.release_allowed === true && state === passed.state,
    'no current review: run local-pr.cjs prepare and verify again');
  const { digest } = require('./review-snapshot.cjs');
  const receipt = read(path.join(passed.run, 'receipt.json'));
  ensure(digest(receipt) === passed.receipt_sha256 && read(path.join(passed.run, 'result.json')).release_allowed === true,
    'missing or modified review receipt');
  for (const row of receipt.rounds.at(-1).tests.rows) {
    if (row.status === 'skipped') continue;
    ensure(digest(fs.readFileSync(path.join(passed.run, row.name + '.log'), 'utf8')) === row.log_sha256,
      'test evidence changed');
  }
  ensure(!scope.working.length && !scope.untracked.length, 'unreviewed working files or partial commit');
  if (name === 'pre-commit') {
    ensure(scope.staged.length, 'expected staged changes');
  } else {
    ensure(!scope.staged.length, 'push requires a reviewed clean commit');
    const updates = fs.readFileSync(0, 'utf8').trim().split(/\r?\n/);
    for (const line of updates) {
      const [local, oid, remote] = line.split(' ');
      ensure(local.startsWith('refs/heads/') && remote?.startsWith('refs/heads/')
        && oid === scope.baseline.head, 'push includes an unreviewed ref, tag or deletion');
    }
  }
  return { status: 'passed', hook: name };
}
module.exports = { hooks, enforce };
