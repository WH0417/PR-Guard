#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const SHA256 = /^[a-f0-9]{64}$/;
const DEVICE = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

// Preserve array order and the original spelling of strings, including file names.
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const fields = Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key]));
    return '{' + fields.join(',') + '}';
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined || (typeof value === 'number' && !Number.isFinite(value))) {
    throw new Error('Expected a JSON value');
  }
  return encoded;
}

function digest(value) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}

function relativePath(name) {
  if (typeof name !== 'string') throw new Error('Expected a relative file or directory name');
  const parts = name.replaceAll('\\', '/').split('/');
  for (const part of parts) {
    if (!part || /[\x00-\x1f<>:"|?*]|[. ]$/.test(part) || DEVICE.test(part) || part.toLowerCase() === '.git') {
      throw new Error('Unsafe review path: ' + name);
    }
  }
  return parts.join('/');
}

function checkIdentity(file, before, after) {
  if (before.dev !== after.dev || before.ino !== after.ino ||
      before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || before.size !== after.size) {
    throw new Error('Path changed during review snapshot: ' + file);
  }
}

function fileHash(file, before, buffer) {
  const hash = createHash('sha256');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    checkIdentity(file, before, fs.fstatSync(fd, { bigint: true }));
    let count;
    while ((count = fs.readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, count));
    checkIdentity(file, before, fs.fstatSync(fd, { bigint: true }));
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

function inspect(file) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) throw new Error('Symbolic links are not review targets: ' + file);
  return stat;
}

function scan(root, names, buffer) {
  const files = new Map();
  function visit(name, stat) {
    const file = path.join(root, name);
    if (!stat) throw new Error('Missing review target: ' + name);
    if (stat.isFile()) {
      if (files.has(name)) throw new Error('Overlapping review paths: ' + name);
      files.set(name, fileHash(file, stat, buffer));
    } else if (stat.isDirectory()) {
      for (const child of fs.readdirSync(file).sort()) {
        if (child.toLowerCase() === '.git') continue;
        const nested = name + '/' + child;
        if (relativePath(nested) !== nested) throw new Error('Ambiguous file name: ' + nested);
        visit(nested, inspect(path.join(root, nested)));
      }
    } else {
      throw new Error('Expected a regular file or directory: ' + name);
    }
    checkIdentity(file, stat, fs.lstatSync(file, { bigint: true }));
  }
  for (const entry of names) {
    const name = relativePath(entry);
    const count = files.size;
    visit(name, inspectPath(root, name));
    if (files.size === count) throw new Error('Empty review directory: ' + name);
  }
  return Object.fromEntries(files);
}

// Check every parent, including for a missing leaf listed as deleted.
function inspectPath(root, name) {
  let file = root;
  let stat;
  for (const part of name.split('/')) {
    file = path.join(file, part);
    stat = inspect(file);
    if (!stat) return undefined;
  }
  return stat;
}

function version(artifacts, inputs, deleted, requirementsHash, continuity) {
  const hashes = {
    artifact_sha256: digest({ artifacts, deleted }),
    inputs_sha256: digest(inputs),
    requirements_sha256: requirementsHash,
    ...(continuity ? { continuity_sha256: continuity } : {}),
  };
  return { ...hashes, review_sha256: digest(hashes) };
}

function validateSnapshot(snapshot) {
  if (!snapshot || typeof snapshot.requirements_sha256 !== 'string' ||
      !SHA256.test(snapshot.requirements_sha256) || !Array.isArray(snapshot.deleted)) {
    throw new Error('Invalid review snapshot');
  }
  if (Object.hasOwn(snapshot, 'continuity_sha256') && !SHA256.test(snapshot.continuity_sha256)) {
    throw new Error('Invalid continuity hash');
  }
  const { artifacts, inputs, deleted, requirements_sha256: rulesHash } = snapshot;
  for (const files of [artifacts, inputs]) {
    if (!files || typeof files !== 'object' || Array.isArray(files)) throw new Error('Invalid snapshot file map');
    for (const [name, hash] of Object.entries(files)) {
      if (relativePath(name) !== name || typeof hash !== 'string' || !SHA256.test(hash)) {
        throw new Error('Invalid snapshot entry: ' + name);
      }
    }
  }
  const seen = new Set();
  for (const name of deleted) {
    if (relativePath(name) !== name || seen.has(name) || Object.hasOwn(artifacts, name) || Object.hasOwn(inputs, name)) {
      throw new Error('Invalid deletion: ' + name);
    }
    seen.add(name);
  }
  if (!deleted.length && !Object.keys(artifacts).length) throw new Error('Empty artifact coverage');
  for (const [field, hash] of Object.entries(version(artifacts, inputs, deleted, rulesHash, snapshot.continuity_sha256))) {
    if (snapshot[field] !== hash) throw new Error('Snapshot mismatch: ' + field);
  }
  return snapshot;
}

function createSnapshot(rules, root) {
  if (![2, 3].includes(rules?.schema_version) || !Array.isArray(rules.artifacts) || !Array.isArray(rules.inputs) ||
      (rules.deleted !== undefined && !Array.isArray(rules.deleted))) {
    throw new Error('Review rules require schema_version 2 or 3, artifacts and inputs arrays, and optional deleted array');
  }
  const base = fs.realpathSync(root);
  if (!fs.statSync(base).isDirectory()) throw new Error('Review root must be a directory');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  const artifacts = scan(base, rules.artifacts, buffer);
  const inputs = scan(base, rules.inputs, buffer);
  const deleted = (rules.deleted ?? []).map(relativePath).sort();
  for (const name of deleted) {
    if (inspectPath(base, name)) throw new Error('Deleted file still exists: ' + name);
  }
  const format = rules.schema_version === 3 ? { schema_version: 3 } : {};
  // A commit changes the version even when the review contract and merge base did not change.
  let continuity;
  if (rules.local_pr && rules.baseline?.head) {
    const { head, ...base } = rules.baseline;
    const { artifacts: paths, deleted: removed, ...contract } = rules;
    continuity = digest({ ...contract, baseline: base });
  }
  return validateSnapshot({ ...format, ...version(artifacts, inputs, deleted, digest(rules), continuity), artifacts, inputs, deleted });
}

function compareSnapshots(previous, current) {
  validateSnapshot(current);
  if (previous !== null) validateSnapshot(previous);
  const changes = new Set();
  for (const field of ['artifacts', 'inputs']) {
    const before = previous?.[field] ?? {};
    const after = current[field];
    for (const name of [...Object.keys(before), ...Object.keys(after)]) {
      if (before[name] !== after[name]) changes.add(name);
    }
  }
  const oldDeleted = new Set(previous?.deleted);
  const newDeleted = new Set(current.deleted);
  for (const name of [...oldDeleted, ...newDeleted]) {
    if (oldDeleted.has(name) !== newDeleted.has(name)) changes.add(name);
  }
  const changed = [...changes].sort();
  if (!previous) return { scope: 'full', changed, reason: 'initial_review' };
  const stable = current.continuity_sha256 && previous.continuity_sha256 === current.continuity_sha256;
  if (!stable && previous.requirements_sha256 !== current.requirements_sha256) {
    return { scope: 'full', changed, reason: 'requirements_changed' };
  }
  if (previous.inputs_sha256 !== current.inputs_sha256) {
    return { scope: 'full', changed, reason: 'inputs_changed' };
  }
  return changed.length || previous.review_sha256 !== current.review_sha256 ? { scope: 'incremental', changed, reason: 'artifacts_changed' }
    : { scope: 'unchanged', changed, reason: 'same_version' };
}

module.exports = { createSnapshot, compareSnapshots, digest, validateSnapshot };

if (require.main === module) {
  const read = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  const [rulesPath, root, previous, ...extra] = process.argv.slice(2);
  try {
    if (!rulesPath || !root || extra.length) {
      throw new Error('Usage: node review-snapshot.cjs <rules.json> <root> [previous-snapshot.json]');
    }
    const snapshot = createSnapshot(read(rulesPath), root);
    let output = snapshot;
    if (previous) {
      const prior = read(previous);
      const comparison = compareSnapshots(prior.snapshot ?? prior, snapshot);
      output = { snapshot, comparison };
    }
    console.log(JSON.stringify(output, null, 2));
  } catch (error) {
    console.error('Invalid review snapshot: ' + error.message);
    process.exitCode = 2;
  }
}
