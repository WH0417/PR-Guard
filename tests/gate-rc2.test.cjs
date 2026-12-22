'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildPlan, evaluate } = require('../.agents/skills/role-team/scripts/check-review.cjs');

function fixture(t, mode = 'code') {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'review-advice-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(root)), parent);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  fs.writeFileSync(path.join(root, 'store.cjs'),
    "module.exports = (op, n) => op === 'save' ? null : op === 'preview' ? n + 1 : n;");
  const source = `
    const fs = require('node:fs');
    const { root, target, args: [expected] } = JSON.parse(fs.readFileSync(0, 'utf8'));
    fs.appendFileSync('calls', target + '\\n');
    const candidate = require(root + '/store.cjs')(target, expected);
    const impact = candidate === expected ? 'none' : candidate === null ? 'data_loss' : 'wrong_result';
    console.log(JSON.stringify({ expected, baseline: expected, candidate, impact, evidence: 'stored value' }));
  `;
  const script = path.join(root, 'probe.cjs');
  fs.writeFileSync(script, source);
  const spec = { runtime: process.execPath, script, sha256: createHash('sha256').update(source).digest('hex') };
  const kind = mode === 'general' ? mode : 'code';
  const rules = {
    schema_version: 3, kind, intent: 'Retain the stored value', authors: ['author'],
    artifacts: ['store.cjs'], inputs: [],
    checks: [{ id: 'read', method: 'reopen store', pass_condition: 'same value', inputs: [] }],
  };
  if (kind === 'code') rules.code_review = { scope: 'shared', impacts: [], rollback: mode === 'high' ? 'hard' : 'easy' };
  if (mode === 'high') rules.checks.push({ ...rules.checks[0], id: 'write', lane: 'impact' });
  const { snapshot, briefs } = buildPlan(rules, root);
  const { review_sha256 } = snapshot;
  function review({ brief, brief_sha256, launch }, person) {
    const actor = person + '-' + brief.lane;
    return { actor, lane: brief.lane, review_sha256,
      context: { ...launch, mode: brief.mode, session_id: 'session-' + actor, brief_sha256 },
      checks: brief.checks.map(({ id }) => ({ id, status: 'pass', evidence: 'read back 7' })) };
  }
  function round(findings, person = 'first') {
    return { snapshot, findings, reviews: briefs.initial.map(item => review(item, person)),
      tests: { review_sha256, status: 'pass', evidence: 'unit tests passed' } };
  }
  const run = (rounds, verifier = spec) => evaluate(rules, { schema_version: 3, rounds }, root, null, false, verifier);
  const calls = () => fs.existsSync(path.join(root, 'calls')) ? fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n') : [];
  return { round, run, calls, spec, review, briefs };
}

function issue(id, severity = 'S3', target = 'preview') {
  return { id, status: 'open', severity, probe: { target, args: [7] }, evidence: 'check ' + target };
}

test('S3 and legacy notes preserve raw suggestions without running probes or creating follow-ups', async t => {
  const { round, run, calls } = fixture(t);
  const first = round([issue('label'), { ...issue('help'), status: 'note' },
    { id: 'docs', status: 'note', evidence: 'clarify inputs' }]);
  const original = structuredClone(first);
  const { status, release_allowed, open_findings, defects } = await run([first]);
  assert.equal(status, 'passed');
  assert.equal(release_allowed, true);
  assert.deepEqual(open_findings, []);
  for (const field of ['pending', 'confirmed', 'results', 'candidates']) assert.deepEqual(defects[field], []);
  assert.deepEqual(defects.advisories, original.findings.map(({ id, status, evidence, severity }) =>
    ({ id, status, severity: severity ?? null, evidence, reason: 'non_blocking' })));
  assert.deepEqual(first, original);
  assert.equal((await run([first, round([], 'second')])).status, 'passed');
  assert.deepEqual(calls(), []);
});

test('an advisory cannot clear failed or incomplete checks, and general reviews retain open issues', async t => {
  const { round, run, calls } = fixture(t);
  for (const status of ['fail', 'unverified']) {
    const current = round([issue('tip')]);
    current.reviews[0].checks[0].status = status;
    current.tests.status = status;
    const result = await run([current]);
    assert.equal(result.status, 'unverified');
    assert.equal(result.release_allowed, false);
    assert.deepEqual(result[status === 'fail' ? 'failed' : 'unverified'], ['read', 'tests']);
    assert.deepEqual(result.defects.confirmed, []);
  }
  const incomplete = round([issue('tip')]);
  incomplete.reviews = [];
  assert.equal((await run([incomplete])).status, 'unverified');
  await assert.rejects(run([round([{ ...issue('tip'), evidence: ' ' }])]), /invalid finding/);
  assert.deepEqual(calls(), []);
  const general = fixture(t, 'general');
  const result = await general.run([general.round([issue('open')])]);
  assert.equal(result.status, 'rejected');
  assert.deepEqual(result.open_findings, ['open']);
  assert.equal(result.defects, undefined);
});

test('only repeated S1 and S2 of the claimed impact reject, other evidence stays separate', async t => {
  const { run, round, calls } = fixture(t);
  const pending = [issue('overstated', 'S1'), issue('understated', 'S2', 'save'),
    issue('absent', 'S2', 'read'), { ...issue('missing', 'S2'), probe: null, confirmed: true },
    { ...issue('dispute'), status: 'disputed' }];
  const current = round([issue('label'), ...pending, issue('lost', 'S1', 'save'), issue('wrong', 'S2')]);
  const result = await run([current]);
  assert.equal(result.status, 'rejected');
  assert.deepEqual(result.defects.confirmed, ['lost', 'wrong']);
  assert.deepEqual(result.defects.advisories.map(a => a.id), ['label']);
  assert.deepEqual(result.defects.pending, pending.map(p => p.id));
  assert.deepEqual(result.defects.results.map(r => r.reason), ['severity_mismatch', 'severity_mismatch',
    'not_reproduced', 'invalid_probe', 'resolve_dispute', 'confirmed', 'confirmed']);
  assert.deepEqual(result.defects.results.filter(r => r.confirmed).map(r => r.attempts.length), [2, 2]);
  assert.deepEqual(calls(), ['preview', 'preview', 'save', 'save', 'read', 'read', 'save', 'save', 'preview', 'preview']);
  const held = await run([round([issue('hint'), ...pending])]);
  assert.equal(held.status, 'unverified');
  assert.equal(held.release_allowed, false);
  assert.deepEqual(held.defects.candidates, []);
});

test('changing an outstanding blocker or a dispute into S3 cannot close it', async t => {
  const { run, round, calls } = fixture(t);
  for (const status of ['open', 'disputed']) {
    const first = round([{ ...issue('same', 'S2'), status }]);
    for (const state of ['open', 'note']) {
      await assert.rejects(run([first, round([{ ...issue('same'), status: state }], 'second')]), /downgraded/);
    }
    await assert.rejects(run([first, round([issue('other')], 'second')]), /omitted/);
  }
  await assert.rejects(run([round([{ ...issue('same'), objections: [issue('same', 'S1')] }])]), /objections/);
  assert.deepEqual(calls(), []);
});

test('a disputed S3 and S2 require arbitration and the original blocking probe in either order', async t => {
  const { run, round, calls, review, briefs } = fixture(t);
  const suggestion = issue('same', 'S3', 'read'), blocker = issue('same', 'S2');
  for (const [first, other] of [[suggestion, blocker], [blocker, suggestion]]) {
    const initial = round([{ ...first, status: 'disputed', objections: [other] }]);
    const held = await run([initial]);
    assert.equal(held.status, 'unverified');
    assert.deepEqual(held.defects.advisories, []);
    assert.equal(held.defects.results[0].reason, 'resolve_dispute');
    const next = round([{ id: 'same', status: 'fixed', evidence: 'claimed repair' }], 'second');
    await assert.rejects(run([initial, next]), /verifier/);
    next.findings[0].verification = { ...review(briefs.verification, 'arbiter'), evidence: 'checked original' };
    const result = await run([initial, next]);
    assert.equal(result.status, 'rejected');
    assert.deepEqual(result.defects.confirmed, ['same']);
    assert.equal(result.defects.results[0].recheck, true);
  }
  assert.deepEqual(calls(), ['preview', 'preview', 'preview', 'preview']);
});

test('S3 cannot suppress a separately trusted regression on the same input', async t => {
  const { run, round, spec, calls } = fixture(t);
  const { defects: { candidates } } = await run([round([issue('bug', 'S2')])]);
  const result = await run([round([issue('tip')])], { ...spec, regressions: candidates });
  assert.equal(result.status, 'rejected');
  assert.deepEqual(result.defects.confirmed, [candidates[0].id]);
  assert.equal(result.defects.results[0].regression, true);
  assert.equal(result.defects.advisories[0].id, 'tip');
  assert.deepEqual(calls(), ['preview', 'preview', 'preview', 'preview']);
});

test('only suggestions still require the independent final and the high-risk human decision', async t => {
  const { round, run, review, briefs, calls } = fixture(t, 'high');
  const current = round([issue('help')]);
  assert.equal((await run([current])).next_action, 'run_fresh_final');
  current.final_review = review(briefs.final, 'last');
  const result = await run([current]);
  assert.equal(result.status, 'awaiting_human');
  assert.equal(result.release_allowed, false);
  current.final_review.checks[0].status = 'fail';
  assert.equal((await run([current])).status, 'unverified');
  assert.deepEqual(calls(), []);
});
