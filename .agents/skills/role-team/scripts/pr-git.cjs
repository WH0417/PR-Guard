'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { digest, createSnapshot } = require('./review-snapshot.cjs');
const { assess } = require('./pr-impact.cjs');

function ensure(value, message) {
  if (!value) throw new Error(message);
}
function read(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}
function write(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}
function git(root, ...args) {
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', root, ...args],
    { encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 30000,
      stdio: ['ignore', 'pipe', 'pipe'] });
}
function repository(directory) {
  const root = fs.realpathSync.native(directory);
  ensure(fs.realpathSync.native(git(root, 'rev-parse', '--show-toplevel').trim()) === root,
    'use the repository root');
  const meta = fs.realpathSync.native(git(root, 'rev-parse', '--absolute-git-dir').trim());
  return { root, meta, config: path.join(meta, 'role-team-pr.json') };
}
function resolveRef(root, ref) {
  ensure(typeof ref === 'string' && ref.trim() && !ref.startsWith('-'), 'provide a local base ref');
  return git(root, 'rev-parse', '--verify', '--end-of-options', ref + '^{commit}').trim();
}
function lines(data) {
  ensure(!data.includes('\uFFFD'), 'non UTF-8 path in diff');
  return data.split('\0').filter(Boolean).sort();
}
const reserved = name => name === 'role-team-output' || name.startsWith('role-team-output/');
function inspect(repo, config) {
  const { root } = repo;
  const base = resolveRef(root, config.base);
  const head = resolveRef(root, 'HEAD');
  const common = git(root, 'merge-base', '--all', base, head).trim();
  ensure(/^[0-9a-f]{40,64}$/.test(common), 'a single common ancestor is required');
  const diff = (...refs) => lines(git(root, 'diff', '--no-ext-diff', '--no-textconv',
    '--ignore-submodules=none', '--no-renames', '--name-only', '-z', ...refs, '--'));
  ensure(!git(root, 'ls-files', '--unmerged', '-z'), 'resolve merge conflicts first');
  const committed = diff(common, head);
  const staged = diff('--cached', head);
  const working = diff();
  const untracked = lines(git(root, 'ls-files', '--others', '--exclude-standard', '-z'))
    .filter(name => !reserved(name));
  const changed = [...new Set([...committed, ...staged, ...working, ...untracked])].sort();
  ensure(!changed.some(reserved), 'tracked changes in reserved role-team-output are not allowed');
  const loose = new Set([...working, ...untracked]);
  ensure(!staged.some(name => loose.has(name)), 'partial staging detected: align working copy and index');
  const paths = [], deleted = [];
  for (const name of changed) {
    const stat = fs.lstatSync(path.join(root, name), { throwIfNoEntry: false });
    ensure(!stat || stat.isFile(), 'unsupported link, submodule or directory: ' + name);
    (stat ? paths : deleted).push(name);
  }
  const index = git(root, 'ls-files', '--stage', '-z');
  const patch = git(root, '-c', 'core.quotePath=false', 'diff', '--no-ext-diff', '--no-textconv',
    '--no-color', '--src-prefix=a/', '--dst-prefix=b/', '--binary', '--no-renames', common, '--');
  const baseline = { ref: config.base, base, head, merge_base: common };
  const scope = { committed, staged, working, untracked, deleted, baseline,
    index_sha256: digest(index), patch_sha256: digest(patch) };
  const history = config.history_auto_deep === true
    ? require('./review-history.cjs').recommendation(repo, config) : { deep: false };
  const { analysis, code_review, checks } = assess(root, config, changed, scope, patch, index, history);
  const local_pr = { config_sha256: digest(config) };
  if (analysis.outside_diff.length) local_pr.outside_diff = analysis.outside_diff;
  if (config.probe_contract !== undefined) local_pr.probe_contract = config.probe_contract;
  const rules = {
    schema_version: 3, kind: 'code', intent: config.intent, authors: config.authors,
    code_review, checks, inputs: config.inputs ?? [], artifacts: paths, deleted, baseline, local_pr,
  };
  const snapshot = createSnapshot(rules, root);
  return { scope, patch, rules, snapshot, analysis, state: digest({ scope, version: snapshot.review_sha256 }) };
}

// The config is local to the Git administration directory. Never discover commands in the diff.
function runChecks(root, config, snapshot, run) {
  const stages = config.automation;
  ensure(stages && Object.keys(stages).every(k => ['lint', 'test', 'build'].includes(k)),
    'expected automation.lint, test and build');
  const rows = [];
  for (const name of ['lint', 'test', 'build']) {
    const spec = stages[name];
    if (name !== 'test' && typeof spec?.skip === 'string' && spec.skip.trim()) {
      rows.push({ name, status: 'skipped', reason: spec.skip });
      continue;
    }
    ensure(Array.isArray(spec) && spec.length > 0 && spec.every(x => typeof x === 'string')
      && spec[0].trim(), 'missing executable and arguments for ' + name);
    const timeout = config.timeout_ms ?? 120000;
    ensure(Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 3600000, 'invalid timeout_ms');
    const start = performance.now();
    const proc = spawnSync(spec[0], spec.slice(1), { cwd: root, shell: false, windowsHide: true,
      timeout, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const log = (proc.stdout ?? '') + '\n' + (proc.stderr ?? '');
    fs.writeFileSync(path.join(run, name + '.log'), log);
    const status = proc.error || proc.signal ? 'unverified' : proc.status === 0 ? 'pass' : 'fail';
    rows.push({ name, command: spec, status, exit: proc.status, signal: proc.signal,
      error: proc.error?.code, elapsed_ms: Math.round(performance.now() - start), log_sha256: digest(log) });
  }
  const status = rows.some(row => row.status === 'fail') ? 'fail'
    : rows.some(row => row.status === 'unverified') ? 'unverified' : 'pass';
  return { status, review_sha256: snapshot.review_sha256, rows,
    evidence: rows.map(row => row.name + '=' + row.status).join(', ') };
}
module.exports = { ensure, read, write, git, repository, inspect, runChecks };
