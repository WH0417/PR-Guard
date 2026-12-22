#!/usr/bin/env node
'use strict';

// Only the local adapter is executable. Each process gets one disposable project tree.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { digest, createSnapshot, validateSnapshot } = require('./review-snapshot.cjs');

function ensure(ok, reason) {
  if (!ok) throw new Error(reason);
}

function resolveCase(spec, { target, args }) {
  ensure(Array.isArray(spec.cases), 'missing_cases');
  const matches = spec.cases.filter(c => c?.target === target && Array.isArray(c.args)
    && digest(args) === digest(c.args));
  ensure(matches.length === 1, 'unknown_or_duplicate_case');
  const item = matches[0];
  ensure(Array.isArray(item.control_args) && digest(args) !== digest(item.control_args)
    && Object.hasOwn(item, 'expected') && Object.hasOwn(item, 'control_expected')
    && Array.isArray(item.operation) && item.operation.length >= 2
    && item.operation.every(step => typeof step === 'string' && step.trim()), 'invalid_operation_or_control');
  return item;
}

function environment(dir) {
  const env = { TMP: dir, TEMP: dir, TMPDIR: dir, HOME: dir, USERPROFILE: dir,
    GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' };
  for (const k of ['PATH', 'SystemRoot', 'WINDIR', 'LANG']) {
    if (process.env[k]) env[k] = process.env[k];
  }
  return env;
}

// Read raw blobs. System tar may transcode UTF-8 paths, and archives can rewrite tracked files.
function writeBaseline(dir, tree, gitArgs, options) {
  const spool = path.join(options.cwd, 'objects');
  const fd = fs.openSync(spool, 'wx+');
  let offset = 0;
  function read(size) {
    const data = Buffer.alloc(size);
    for (let n = 0; n < size;) {
      const k = fs.readSync(fd, data, n, size - n, offset + n);
      ensure(k, 'incomplete_blob');
      n += k;
    }
    offset += size;
    return data;
  }
  try {
    execFileSync('git', [...gitArgs, 'cat-file', '--batch'], { ...options,
      input: tree.map(([oid]) => oid + '\n').join(''), stdio: ['pipe', fd, 'pipe'] });
    for (const [oid, size, name] of tree) {
      const header = oid + ' blob ' + size + '\n';
      ensure(read(header.length).toString() === header, 'invalid_blob_header');
      const data = read(Number(size));
      const hash = createHash(oid.length === 64 ? 'sha256' : 'sha1');
      ensure(hash.update('blob ' + size + '\0').update(data).digest('hex') === oid
        && read(1)[0] === 10, 'blob_drift');
      const out = path.join(dir, name);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, data, { flag: 'wx' });
    }
    ensure(offset === fs.fstatSync(fd).size, 'unexpected_blob');
  } finally {
    fs.closeSync(fd);
  }
}

function prepareTrees(tmp, root, ref, snapshot) {
  const options = { cwd: tmp, env: environment(tmp), windowsHide: true, timeout: 30000,
    maxBuffer: 32 * 1024 * 1024, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] };
  const gitArgs = ['--no-replace-objects', '-c', 'core.fsmonitor=false',
    '-c', 'core.autocrlf=false', '-C', root];
  const git = (...args) => execFileSync('git', [...gitArgs, ...args], options);
  ensure(fs.realpathSync.native(git('rev-parse', '--show-toplevel').trim()) === root, 'invalid_review_root');
  const tree = git('ls-tree', '-rlz', '--full-tree', ref).split('\0').filter(Boolean).map(row => {
    const match = /^100(?:644|755) blob ([a-f0-9]+) +(\d+)\t([^\x00-\x1f\\:\uFFFD]+)$/.exec(row);
    ensure(match && !match[3].split('/').some(p => !p || /[ .]$/.test(p) || /^\.git$/i.test(p)),
      'unsupported_baseline_path');
    return match.slice(1);
  });
  const baseline = path.join(tmp, 'source');
  fs.mkdirSync(baseline);
  writeBaseline(baseline, tree, gitArgs, options);

  // Include the index's tracked names, but always copy live bytes, including uncommitted edits.
  const frozen = { ...snapshot.artifacts, ...snapshot.inputs };
  const removed = new Set(snapshot.deleted);
  const files = new Set(git('ls-files', '--cached', '-z').split('\0').filter(n => n && !removed.has(n)));
  for (const name of Object.keys(frozen)) files.add(name);
  ensure(tree.every(([, , name]) => files.has(name) || removed.has(name)), 'unreviewed_deletion');
  const inventory = { schema_version: 3, artifacts: [...files], inputs: [], deleted: snapshot.deleted };
  const candidate = path.join(tmp, 'working');
  fs.mkdirSync(candidate);
  const before = createSnapshot(inventory, root);
  for (const name of files) {
    if (Object.hasOwn(frozen, name)) ensure(before.artifacts[name] === frozen[name], 'candidate_drift');
    const out = path.join(candidate, name);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.copyFileSync(path.join(root, name), out, fs.constants.COPYFILE_EXCL);
  }
  ensure(createSnapshot(inventory, candidate).review_sha256 === before.review_sha256, 'candidate_drift');
  return { baseline, candidate, candidate_sha256: before.artifact_sha256 };
}

function projectProof(spec, request, snapshot, pass, run) {
  const { root, target, args } = request;
  const ref = request.baseline?.merge_base;
  ensure(typeof ref === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(ref), 'invalid_merge_base');
  validateSnapshot(snapshot);
  const { operation, expected, control_args, control_expected } = resolveCase(spec, request);
  for (const file of [spec.runtime, spec.adapter, ...(spec.dependencies ?? []).map(dep => dep.path)]) {
    const relative = path.relative(root, fs.realpathSync.native(file));
    ensure(path.isAbsolute(relative) || ['..', '.git'].includes(relative.split(path.sep)[0]),
      'untrusted_worktree_program');
  }
  const parent = fs.realpathSync.native(os.tmpdir());
  const tmp = fs.mkdtempSync(path.join(parent, 'role-proof-'));
  try {
    const trees = prepareTrees(tmp, root, ref, snapshot);
    function execute(side, sample, values) {
      const cwd = fs.mkdtempSync(path.join(tmp, 'case-'));
      fs.cpSync(trees[side], cwd, { recursive: true });
      const input = JSON.stringify({ target, args: values, operation, root: cwd });
      ensure(Buffer.byteLength(input) <= 65536, 'probe_too_large');
      const result = run(input, { cwd, env: environment(cwd), label: { pass: pass + 1, side, sample } });
      ensure(result.legal === true, 'illegal_input');
      return result;
    }
    const pair = (sample, values) => ({ baseline: execute('baseline', sample, values),
      candidate: execute('candidate', sample, values) });
    const example = pair('probe', args);
    const control = { args: control_args, expected: control_expected, ...pair('control', control_args) };
    return { expected, baseline: example.baseline.final, candidate: example.candidate.final,
      impact: example.candidate.impact, evidence: example.candidate.evidence,
      details: { target, args, operation, merge_base: ref, candidate_sha256: trees.candidate_sha256,
        ...example, control } };
  } finally {
    ensure(path.dirname(tmp) === parent && fs.realpathSync.native(tmp) === tmp, 'invalid_temp_path');
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}
module.exports = { projectProof, ensure };

// Supplemental evidence is tied to a frozen review, never a modification of a submitted verdict.
if (require.main === module) {
  try {
    const read = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const [config, rulesFile, root, issueFile, output, ...rest] = process.argv.slice(2);
    ensure(output && !rest.length, 'Usage: project-proof.cjs trusted.json rules.json root issue.json new-proof.json');
    const rules = read(rulesFile), issue = read(issueFile), spec = read(config);
    const snapshot = createSnapshot(rules, root);
    ensure(issue.review_sha256 === snapshot.review_sha256, 'stale_supplement');
    ensure(['open', 'disputed'].includes(issue.status) && issue.id, 'invalid_supplement');
    ensure(!fs.existsSync(output), 'EEXIST: choose a new proof file');
    const { reproduce } = require('./verify-defects.cjs');
    const trace = reproduce({ ...issue, status: 'open' }, snapshot, rules.baseline, root, spec);
    ensure(createSnapshot(rules, root).review_sha256 === snapshot.review_sha256, 'candidate_drift');
    const proof = { supplemental: true, original: issue, original_sha256: digest(issue), trace };
    fs.writeFileSync(output, JSON.stringify(proof, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify({ output, sha256: digest(proof), reason: trace.reason }));
    if (!trace.confirmed) process.exitCode = 1;
  } catch (err) {
    console.error(err.message);
    process.exitCode = 2;
  }
}
