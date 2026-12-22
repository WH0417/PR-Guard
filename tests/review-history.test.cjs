'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const scripts = path.resolve(__dirname, '../.agents/skills/role-team/scripts');
const cli = path.join(scripts, 'review-history.cjs');
const { report, recommendation } = require(cli);
const { createSnapshot, digest } = require(path.join(scripts, 'review-snapshot.cjs'));
const { repository, write } = require(path.join(scripts, 'pr-git.cjs'));
const config = { history_auto_deep: true, code_review: { scope: 'shared' } };

// Real temporary Git repository and snapshot digests, synthetic sealed rounds. No host sessions.
function setup(t) {
  const tmp = fs.realpathSync.native(require('node:os').tmpdir());
  const root = fs.mkdtempSync(path.join(tmp, 'history-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(root)), tmp);
    fs.rmSync(root, { recursive: true, maxRetries: 3 });
  });
  execFileSync('git', ['init', '-q', root], { windowsHide: true });
  const repo = repository(root);
  const privateDir = path.join(repo.meta, 'role-team-pr');
  fs.mkdirSync(privateDir);
  let i = 0;
  function run(content, options = {}) {
    const id = '20261221T010000+0800_PR-' + ++i;
    const dir = path.join(root, 'role-team-output', id, 'v001');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(root, 'file'), content);
    const rules = { schema_version: 3, intent: 'fixture', artifacts: ['file'], inputs: [],
      checks: options.checks ?? [], code_review: config.code_review };
    const snapshot = createSnapshot(rules, root);
    const version = snapshot.review_sha256;
    const plan = { snapshot, review_plan: { risk: 'medium' } };
    const scope = { baseline: { merge_base: 'base' } };
    const round = { snapshot, tests: { rows: [{ elapsed_ms: 17 }] },
      reviews: [{ context: { finished_ms: i + 40 } }], findings: options.findings ?? [] };
    const receipt = { rounds: [{ findings: [{ id: 'old', status: 'disputed' }] }, round] };
    const result = { review_sha256: version, status: 'rejected', defects: options.defects };
    const stamp = { plan: digest(plan), state: digest({ scope, version }), ready_ms: i, receipt,
      result_sha256: digest(JSON.parse(JSON.stringify(result))) };
    write(path.join(privateDir, id + '.json'), stamp);
    for (const [name, value] of Object.entries({ rules, scope, plan, receipt, result })) {
      write(path.join(dir, name + '.json'), value);
    }
    function invoke(action, data) {
      const file = path.join(repo.meta, 'labels.json');
      write(file, data);
      return JSON.parse(execFileSync(process.execPath, [cli, action, root, dir, file],
        { windowsHide: true, stdio: 'pipe', encoding: 'utf8' }));
    }
    const withEvidence = rows => rows.map(row => ({ ...row, evidence: 'private truth' }));
    return { dir,
      freeze: (split = 'train', cases = [{ id: 'a', expected: 'S1' }]) =>
        invoke('freeze', { split, cases: withEvidence(cases) }),
      score: (matches = [{ id: 'a', finding: null }], tokens) =>
        invoke('score', { matches: withEvidence(matches), tokens }) };
  }
  return { repo, run };
}

test('holdout stays private, repeated artifacts count once and promotion needs explicit opt-in', t => {
  const { repo, run } = setup(t);
  const a = run('a');
  a.freeze('holdout');
  a.score();
  assert.throws(() => a.freeze(), /EEXIST/);
  assert.equal(report(repo).groups.length, 0);
  assert.equal(report(repo, 'holdout').groups[0].counts.misses, 1);
  const b = run('b');
  b.freeze();
  b.score();
  run('b').score();
  const repeated = report(repo).groups[0];
  assert.equal(repeated.samples, 1);
  assert.equal(repeated.scored_runs, 2);
  assert.equal(repeated.cost_delta.automation_ms, 0);
  assert.equal(repeated.cost_delta.tokens, null);
  assert.throws(() => run('b', { checks: ['drift'] }).score(), /matching/);
  assert.equal(recommendation(repo, config).deep, false);
  const c = run('c');
  c.freeze();
  c.score();
  assert.equal(recommendation(repo, { ...config, history_auto_deep: 'true' }).deep, false);
  assert.equal(recommendation(repo, { ...config, code_review: { scope: 'isolated' } }).deep, false);
  assert.deepEqual(recommendation(repo, config), { deep: true, samples: 2 });
  assert.doesNotMatch(JSON.stringify(report(repo)), /private truth/);
  write(path.join(c.dir, 'result.json'), {});
  assert.equal(report(repo).skipped, 1);
  assert.equal(recommendation(repo, config).deep, false);
});

test('only current round, verified fixes, separate regressions, grading errors and real cost units', t => {
  const { repo, run } = setup(t);
  const trace = { confirmed: true, attempts: [{ ms: 9 }] };
  const item = run('v', { findings: [
    { id: 'wrong', status: 'open', severity: 'S2' }, { id: 'noise', status: 'disputed' },
    { id: 'repair', status: 'fixed' }, { id: 'unproven', status: 'fixed' }],
  defects: { confirmed: ['wrong', 'regression:x'], results: [
    { ...trace, id: 'wrong' }, { ...trace, id: 'regression:x', regression: true, recheck: true }],
    restored: [{ id: 'repair', attempts: [{ ms: 2 }] }] } });
  item.freeze('train', [{ id: 'a', expected: 'S1' }, { id: 'b', expected: 'clean' }]);
  assert.throws(() => item.score(), /incomplete/);
  const match = { id: 'a', finding: 'wrong' };
  assert.throws(() => item.score([match, { id: 'b', finding: 'wrong' }]), /reused/);
  item.score([match, { id: 'b', finding: 'noise' }], 201);
  const { series, counts } = report(repo).groups[0];
  for (const k of ['confirmed','fixed','disputed','regressed','false_positives','severity_errors','detected']) {
    assert.equal(counts[k], 1, k);
  }
  assert.deepEqual(series[0].cost, { reviews: 1, review_window_ms: 40, automation_ms: 17, probe_ms: 20, tokens: 201 });
});
