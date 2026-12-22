'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const script = require.resolve('../.agents/skills/role-team/scripts/review-snapshot.cjs');
const { createSnapshot, compareSnapshots, digest, validateSnapshot } = require(script);

function fixture(t) {
  const temp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, 'role-review-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(root)), temp);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const write = (name, value) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
    return file;
  };
  const rules = {
    schema_version: 2,
    artifacts: ['src'],
    inputs: ['输入/流水.json'],
    checks: [{ id: 'cutoff', pass_condition: 't <= deadline' }],
  };
  write('src/stock.js', 'module.exports = 80;');
  write('输入/流水.json', '[78,2]');
  return { root, rules, write };
}

test('bindings preserve evidence versions and ignore JSON object key order', t => {
  const { root, rules, write } = fixture(t);
  const original = createSnapshot(rules, root);
  const reordered = createSnapshot({ ...rules, checks: [{ pass_condition: 't <= deadline', id: 'cutoff' }] }, root);
  assert.deepEqual(original, reordered);
  assert.equal(compareSnapshots(null, original).scope, 'full');
  assert.equal(compareSnapshots(original, reordered).scope, 'unchanged');
  const strict = createSnapshot({ ...rules, checks: [{ id: 'cutoff', pass_condition: 't < deadline' }] }, root);
  assert.equal(original.artifact_sha256, strict.artifact_sha256);
  assert.notEqual(original.review_sha256, strict.review_sha256);
  assert.equal(compareSnapshots(original, strict).scope, 'full');
  write('输入/流水.json', '[78,3]');
  const updated = createSnapshot(rules, root);
  assert.deepEqual(compareSnapshots(original, updated), {
    scope: 'full', changed: ['输入/流水.json'], reason: 'inputs_changed',
  });
  assert.notEqual(original.review_sha256, updated.review_sha256);
  assert.notEqual(digest(['a', 'b']), digest(['b', 'a']));
});

test('directory coverage includes binary content, additions, removals and modifications', t => {
  const { root, rules, write } = fixture(t);
  write('src/.git/config', 'skip');
  write('src/role-team-output/work.json', 'original');
  write('role-team-output/v001/input.json', 'evidence');
  rules.inputs.push('role-team-output/v001/input.json');
  write('src/old.js', 'old');
  const before = createSnapshot(rules, root);
  assert.deepEqual(Object.keys(before.artifacts), ['src/old.js', 'src/role-team-output/work.json', 'src/stock.js']);
  assert.ok(Object.hasOwn(before.inputs, 'role-team-output/v001/input.json'));
  const content = Buffer.alloc(600000, 0xff);
  write('src/new/a.bin', content);
  write('src/role-team-output/work.json', 'edited');
  write('src/stock.js', 'module.exports = 78;');
  fs.unlinkSync(path.join(root, 'src/old.js'));
  const after = createSnapshot(rules, root);
  assert.equal(after.artifacts['src/new/a.bin'], createHash('sha256').update(content).digest('hex'));
  assert.deepEqual(compareSnapshots(before, after), {
    scope: 'incremental', reason: 'artifacts_changed',
    changed: ['src/new/a.bin', 'src/old.js', 'src/role-team-output/work.json', 'src/stock.js'],
  });
});

test('explicit deletions may stand alone but must be absent', t => {
  const { root, write } = fixture(t);
  const removed = { schema_version: 2, artifacts: [], inputs: [], deleted: ['src\\old.js'] };
  assert.deepEqual(createSnapshot(removed, root).deleted, ['src/old.js']);
  write('src/old.js', 'restored');
  assert.throws(() => createSnapshot(removed, root), /still exists/);
});

test('rejects missing, empty, overlapping and unsafe scopes for all path classes', t => {
  const { root, rules } = fixture(t);
  fs.mkdirSync(path.join(root, 'empty'));
  for (const artifacts of [[], ['empty'], ['missing'], ['src', 'src/stock.js']]) {
    assert.throws(() => createSnapshot({ ...rules, artifacts }, root));
  }
  for (const field of ['artifacts', 'inputs', 'deleted']) {
    for (const name of ['.', '..', 'src/../other', '/absolute', 'C:\\tmp', 'a:b', 'aux.log', '.git/config', '*']) {
      assert.throws(() => createSnapshot({ ...rules, [field]: [name] }, root), /Unsafe review path/);
    }
  }
});

test('rejects links and junctions even for missing files underneath', t => {
  const { root, rules } = fixture(t);
  const outside = fixture(t);
  const link = path.join(root, 'src', 'link');
  fs.symlinkSync(outside.root, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => createSnapshot(rules, root), /Symbolic links/);
  assert.throws(() => createSnapshot({ ...rules, artifacts: ['src/link/src/stock.js'] }, root), /Symbolic links/);
  assert.throws(() => createSnapshot({ ...rules, artifacts: [], deleted: ['src/link/lost'] }, root), /Symbolic links/);
});

test('rejects malformed snapshots and prior manifests with inconsistent hashes', t => {
  const { root, rules } = fixture(t);
  const current = createSnapshot(rules, root);
  for (const field of ['artifact_sha256', 'inputs_sha256', 'requirements_sha256', 'review_sha256']) {
    assert.throws(() => validateSnapshot({ ...current, [field]: '0'.repeat(64) }), /mismatch/);
  }
  const forged = { ...current, artifacts: { 'src/stock.js': '0'.repeat(64) } };
  assert.throws(() => compareSnapshots(forged, current), /mismatch/);
  assert.throws(() => validateSnapshot({ ...current, deleted: ['src/stock.js'] }), /Invalid deletion/);
});

test('native CLI accepts BOM-prefixed input and compares prior JSON snapshots', t => {
  const { root, rules, write } = fixture(t);
  const file = write('规则.json', '\uFEFF' + JSON.stringify(rules));
  const snapshot = execFileSync(process.execPath, [script, file, root], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(snapshot), createSnapshot(rules, root));
  const prior = write('快照.json', snapshot);
  write('src/stock.js', 'module.exports = 78;');
  const result = JSON.parse(execFileSync(process.execPath, [script, file, root, prior], { encoding: 'utf8' }));
  assert.deepEqual(result.comparison.changed, ['src/stock.js']);
  assert.deepEqual(result.snapshot, createSnapshot(rules, root));
  const second = write('第二轮.json', JSON.stringify(result));
  write('src/next.js', 'module.exports = 1;');
  const third = JSON.parse(execFileSync(process.execPath, [script, file, root, second], { encoding: 'utf8' }));
  assert.deepEqual(third.comparison.changed, ['src/next.js']);
  assert.deepEqual(third.snapshot, createSnapshot(rules, root));
});
