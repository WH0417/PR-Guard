'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const scripts = path.resolve(__dirname, '../.agents/skills/role-team/scripts');
const gate = path.join(scripts, 'check-review.cjs');
const { createSnapshot, digest } = require(path.join(scripts, 'review-snapshot.cjs'));

const { briefFor } = require(path.join(scripts, 'review-context.cjs'));

function context(rules, snapshot, actor, lane, mode = 'fresh') {
  const { launch, brief_sha256 } = briefFor(rules, snapshot, lane, mode);
  return { ...launch, session_id: 'instance-' + actor, mode, brief_sha256 };
}

function fixture(t, high = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'role-team-gate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  function write(name, data) {
    const file = path.join(root, name);
    fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
    return file;
  }
  const artifact = write('sum.js', 'module.exports = (a, b) => a + b;');
  write('rows.csv', '2,3');
  const rules = {
    schema_version: 3, kind: 'code', intent: 'Sum both columns', authors: ['author'],
    artifacts: ['sum.js'], inputs: ['rows.csv'],
    code_review: { scope: 'shared', impacts: high ? ['permissions'] : [], rollback: 'easy' },
    checks: [{ id: 'total', inputs: ['rows.csv'], method: 'sum row', pass_condition: 'equals 5' }],
  };
  if (high) rules.checks.push({
    id: 'access', lane: 'security', inputs: ['rows.csv'], method: 'inspect access', pass_condition: 'read only',
  });

  function round(actor = 'A', findings = []) {
    const snapshot = createSnapshot(rules, root);
    const { review_sha256 } = snapshot;
    const reviews = [{
      lane: 'correctness', actor, review_sha256,
      checks: [{ id: 'total', status: 'pass', evidence: '2 + 3 = 5' }],
    }];
    if (high) reviews.push({
      lane: 'security', actor: 'specialist', review_sha256,
      checks: [{ id: 'access', status: 'pass', evidence: 'read only' }],
    });
    for (const r of reviews) r.context = context(rules, snapshot, r.actor, r.lane);
    const final_review = high ? {
      lane: 'final', actor: 'final-a', review_sha256, checks: structuredClone(reviews.flatMap(r => r.checks)),
      context: context(rules, snapshot, 'final-a', 'final', 'fresh-final'),
    } : undefined;
    return { snapshot, reviews, findings, ...(high ? { final_review } : {}), tests: { review_sha256, status: 'pass', evidence: 'unit tests passed' } };
  }
  function run(args, expected) {
    const { status, stdout, stderr, error } = spawnSync(process.execPath, [gate, ...args], {
      cwd: root, encoding: 'utf8',
    });
    assert.ifError(error);
    if (expected instanceof RegExp) {
      assert.equal(status, 2, stderr || stdout);
      assert.match(stderr, expected);
      return;
    }
    assert.equal(status, expected, stderr || stdout);
    return JSON.parse(stdout);
  }
  function check(rounds, expected, approval, verifier) {
    const args = [write('rules.json', rules), write('receipt.json', { schema_version: 3, rounds }), root];
    if (approval) args.push('--approval', write('approval.json', approval));
    if (verifier) args.push('--verifier', write('trusted.json', verifier));
    if (expected instanceof RegExp) return run(args, expected);
    const result = run(args, expected === 'passed' ? 0 : 1);
    assert.equal(result.status, expected);
    assert.equal(result.release_allowed, expected === 'passed');
    return result;
  }
  function append(snapshot, body, history, expected = 0) {
    const args = ['--append', write('snapshot.json', snapshot), write('round.json', body)];
    if (history) args.push(write('history.json', history));
    return run(args, expected);
  }
  return { rules, artifact, write, round, run, check, append };
}

test('--plan assigns the required checks before dispatch and feeds --append directly', t => {
  const { rules, write, run, artifact, round, append, check } = fixture(t, true);
  const prepare = (...rest) => ['--plan', write('rules.json', rules), path.dirname(artifact), ...rest];
  const plan = run(prepare(), 0);
  assert.deepEqual(plan.assignments, [
    { lane: 'correctness', checks: ['total'] }, { lane: 'security', checks: ['access'] },
  ]);
  assert.equal(plan.review_plan.human_required, true);
  assert.equal(plan.comparison.scope, 'full');
  const { snapshot, ...body } = round();
  assert.deepEqual(plan.snapshot, snapshot);
  check(append(plan, body).rounds, 'awaiting_human');
  write('sum.js', 'module.exports = (a, b) => b + a;');
  const next = run(prepare(write('first-plan.json', plan)), 0);
  assert.equal(next.comparison.scope, 'incremental');
  assert.deepEqual(next.comparison.changed, ['sum.js']);
  rules.checks.pop();
  run(prepare(), /no acceptance checks for security/);
});

test('--append preserves prior rounds and refuses to relabel stale evidence', t => {
  const { write, round, append, check } = fixture(t);
  const { snapshot, ...first } = round();
  const history = append(snapshot, first);
  assert.deepEqual(history, { schema_version: 3, rounds: [{ ...first, snapshot }] });
  assert.equal(check(history.rounds, 'passed').next_action, 'deliver_locally');
  write('sum.js', 'module.exports = (a, b) => b + a;');
  const { snapshot: revised, ...second } = round('B');
  append(revised, first, history, /correctness does not match/);
  append(revised, { ...second, tests: first.tests }, history, /tests does not match/);
  const next = append({ snapshot: revised, comparison: {} }, second, history);
  assert.deepEqual(next.rounds, [...history.rounds, { ...second, snapshot: revised }]);
  assert.equal(check(next.rounds, 'passed').comparison.scope, 'incremental');
  check([{ ...first, snapshot: revised }], /correctness does not match/);
  check([{ ...second, snapshot: revised, tests: first.tests }], /tests does not match/);
});

test('same check ID, changed requirement, input bytes or artifact invalidates the receipt', t => {
  const { rules, round, check, write, artifact } = fixture(t);
  const original = round();
  rules.checks[0].pass_condition = 'equals 4';
  check([original], /frozen snapshot/);
  rules.checks[0].pass_condition = 'equals 5';
  write('rows.csv', '3,2');
  check([original], /frozen snapshot/);
  assert.equal(check([original, round('B')], 'passed').comparison.reason, 'inputs_changed');
  write('rows.csv', '2,3');
  write('sum.js', 'module.exports = () => 5;');
  check([original], /frozen snapshot/);
  fs.unlinkSync(artifact);
  check([original], /Missing review target/);
});

test('check inputs must be covered and misspelled code_review cannot lower the risk', t => {
  const { rules, round, check } = fixture(t);
  rules.inputs = [];
  check([round()], /input outside the snapshot/);
  rules.inputs = ['rows.csv'];
  rules.code_reviews = { scope: 'shared', impacts: ['security'], rollback: 'hard' };
  delete rules.code_review;
  const untested = round();
  delete untested.tests;
  check([untested], /require code_review/);
});

test('missing checks, tests or specialist block release, malformed evidence is invalid', t => {
  const { round, check } = fixture(t, true);
  const r = round();
  r.reviews.pop();
  r.reviews[0].checks = [];
  delete r.tests;
  assert.deepEqual(check([r], 'unverified').missing.sort(), ['review:security', 'tests', 'total']);
  const empty = round();
  empty.reviews[0].checks[0].evidence = ' ';
  check([empty], /needs evidence/);
  const duplicate = round();
  duplicate.reviews[0].checks.push(duplicate.reviews[0].checks[0]);
  check([duplicate], /duplicate/);
});

test('reviewers are distinct from authors and one another, including prior receipts', t => {
  const { round, check } = fixture(t, true);
  check([round('author')], /distinct/);
  check([round('specialist')], /distinct/);
  check([round('author'), round()], /distinct/);
  const old = round();
  old.reviews[0].review_sha256 = '0'.repeat(64);
  check([old, round()], /correctness does not match/);
});

test('a failing code check without a counterexample holds delivery without a technical rejection', t => {
  const { round, check } = fixture(t);
  for (const [state, expected, field] of [['fail', 'unverified', 'failed'], ['unverified', 'unverified', 'unverified']]) {
    const r = round();
    r.tests.status = state;
    r.reviews[0].checks[0].status = state;
    const result = check([r], expected);
    assert.deepEqual(result[field].sort(), ['tests', 'total']);
    assert.equal(result.next_action, state === 'fail' ? 'verify_counterexamples' : 'resolve_and_recheck');
  }
});

test('only independent repeatable probes of the right impact can reject code, including final review', t => {
  const { write, round, check } = fixture(t, true);
  const source = `
    const fs = require('node:fs');
    const p = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (p.target !== 'sum') process.exit(2);
    const [a,b] = p.args;
    const candidate = require(require('node:path').join(p.root,'sum.js'))(a,b);
    console.log(JSON.stringify({ baseline:a+b, expected:a+b, candidate, impact:'wrong_result', evidence:'sum' }));
  `;
  const spec = { script:write('trusted.cjs',source),runtime:process.execPath,
    sha256:createHash('sha256').update(source).digest('hex') };
  write('sum.js','module.exports=(a,b)=>a-b;');
  const issue = {id:'D',status:'open',severity:'S2',probe:{target:'sum',args:[2,3]},evidence:'2+3 yields -1'};
  const r = round('A',[issue]);
  r.final_review.checks[0].status='fail';
  const verdict = check([r],'rejected',null,spec);
  assert.deepEqual(verdict.defects.confirmed,['D']);
  assert.equal(verdict.defects.results[0].attempts.length,2);
  assert.equal(verdict.defects.results[0].observed.candidate,-1);
  const pending = (reason, config=spec) => {
    const v = check([r],'unverified',null,config);
    assert.equal(v.defects.results[0].reason, reason);
    assert.deepEqual(v.defects.candidates, []);
    assert.equal(v.release_allowed,false);
  };
  pending('trusted_verifier_required', null);
  issue.severity='S1';
  pending('severity_mismatch');
  issue.severity='S2';
  issue.probe.args=[2,0];
  pending('not_reproduced');
  issue.probe.target='other';
  pending('execution_failed');
  issue.probe.command='must never run';
  pending('invalid_probe');
  delete issue.probe.command;
  write('trusted.cjs','process.exit(0)');
  pending('verifier_drift');
});

test('fixes must pass the original counterexample, including in later rounds', t => {
  const {write,round,check}=fixture(t);
  const source=`
    const p=JSON.parse(require('node:fs').readFileSync(0,'utf8'));
    const [a,b]=p.args;
    const candidate=require(require('node:path').join(p.root,'sum.js'))(a,b);
    console.log(JSON.stringify({baseline:a+b,expected:a+b,candidate,
      impact:candidate===a+b?'none':'wrong_result',evidence:'actual addition'}));
  `;
  const spec={script:write('sum-test.cjs',source),runtime:process.execPath,
    sha256:createHash('sha256').update(source).digest('hex')};
  write('sum.js','module.exports=(a,b)=>a-b;');
  const first=round('first',[{id:'A',status:'open',severity:'S2',evidence:'subtract',probe:{target:'sum',args:[3,2]}}]);
  const closure={id:'A',status:'fixed',evidence:'fixed',probe:{target:'sum',args:[3,0]}};
  const falseFix=round('second',[closure]);
  check([first,falseFix],'rejected',null,spec);
  check([first,falseFix,round('third')],'rejected',null,spec);
  write('sum.js','module.exports=(a,b)=>a+b;');
  const actualFix=round('second',[closure]);
  const result=check([first,actualFix],'passed',null,spec);
  assert.equal(result.defects.restored[0].observed.candidate,5);
  check([first,actualFix],'unverified');
});

test('old defects, unstable probes, timeouts and notes cannot trigger a rejection', t => {
  const {write,round,check}=fixture(t);
  const source=`
    const fs=require('node:fs');
    const p=JSON.parse(fs.readFileSync(0,'utf8'));
    const baseline=p.target==='existing'?3:4;
    const candidate=p.target==='vary' && fs.existsSync('attempt')?2:3;
    if(p.target==='vary')fs.writeFileSync('attempt','second');
    const impact=p.target==='label'?'cosmetic':'wrong_result';
    console.log(JSON.stringify({baseline,candidate,expected:4,impact,evidence:'comparison'}));
  `;
  const spec={script:write('runner.cjs',source),runtime:process.execPath,
    sha256:createHash('sha256').update(source).digest('hex')};
  const finding={id:'D',status:'open',severity:'S2',probe:{target:'existing',args:[]},evidence:'comparison'};
  const r=round('A',[finding]);
  function held(reason,params=spec) {
    const result=check([r],'unverified',null,params);
    assert.equal(result.defects.results[0].reason,reason);
    assert.deepEqual(result.defects.confirmed,[]);
    assert.deepEqual(result.defects.candidates,[]);
  }
  held('pre_existing_or_wrong_baseline');
  finding.probe.target='vary';
  held('inconsistent_reproduction');
  held('ETIMEDOUT',{...spec,timeout_ms:1});
  finding.probe.target='label';
  held('severity_mismatch');
  finding.severity='S3';
  const advice=check([r],'passed',null,spec);
  assert.deepEqual(advice.defects.results,[]);
  assert.equal(advice.defects.advisories[0].reason,'non_blocking');
  finding.status='note';
  assert.equal(check([r],'passed').release_allowed,true);
});

function regressionFixture(t) {
  const { write, round, check } = fixture(t);
  const pin = (name, source) => ({
    path: write(name, source), sha256: createHash('sha256').update(source).digest('hex'),
  });
  const oracle = pin('oracle.cjs', 'module.exports = (a, b) => a + b;');
  const verifier = pin('sum-test.cjs', `
    const p = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
    const expected = require('./oracle.cjs')(...p.args);
    const candidate = require(require('node:path').join(p.root, 'sum.js'))(...p.args);
    console.log(JSON.stringify({ baseline: expected, expected, candidate,
      impact: candidate === expected ? 'none' : 'wrong_result', evidence: 'sum comparison' }));
  `);
  const spec = { script: verifier.path, sha256: verifier.sha256, runtime: process.execPath, dependencies: [oracle] };
  write('sum.js', 'module.exports = (a, b) => a - b;');
  const issue = { id: 'D', status: 'open', severity: 'S2', probe: { target: 'sum', args: [2, 3] }, evidence: '2+3 yields -1' };
  const original = round('A', [issue]);
  const { defects } = check([original], 'rejected', null, spec);
  assert.deepEqual(defects.confirmed, ['D']);
  assert.equal(defects.candidates.length, 1);
  return { write, round, check, issue, original, spec: { ...spec, regressions: defects.candidates } };
}

test('a trusted regression replays on fresh receipts even when reviewers report no findings', t => {
  const { write, round, check, issue, original, spec } = regressionFixture(t);
  const [entry] = spec.regressions;
  const body = {
    id: 'regression:' + digest(issue.probe), severity: 'S2', probe: issue.probe,
    source: { review_sha256: original.snapshot.review_sha256, issue_sha256: digest(issue) },
  };
  assert.deepEqual(entry, { ...body, sha256: digest(body) });

  write('sum.js', 'module.exports = (a, b) => a * b;');
  const fresh = round('B');
  check([fresh], 'passed');
  const recurrence = check([fresh], 'rejected', null, spec).defects;
  assert.deepEqual(recurrence.confirmed, [entry.id]);
  assert.deepEqual(recurrence.candidates, []);
  assert.equal(recurrence.results[0].regression, true);
  assert.deepEqual(recurrence.results[0].source, entry.source);
  assert.equal(recurrence.results[0].review_sha256, fresh.snapshot.review_sha256);
  assert.equal(recurrence.results[0].observed.candidate, 6);
  assert.equal(recurrence.results[0].attempts.length, 2);

  write('sum.js', 'module.exports = (a, b) => a + b;');
  const fixed = check([round('C')], 'passed', null, spec).defects;
  assert.deepEqual(fixed.confirmed, []);
  assert.deepEqual(fixed.pending, []);
  assert.equal(fixed.restored.length, 1);
  assert.equal(fixed.restored[0].id, entry.id);
  assert.equal(fixed.restored[0].regression, true);
  assert.equal(fixed.restored[0].observed.candidate, 5);
  assert.equal(fixed.restored[0].attempts.length, 2);

  write('sum.js', 'module.exports = () => { throw new Error("unavailable"); };');
  const failed = check([round('D')], 'unverified', null, spec).defects;
  assert.deepEqual(failed.pending, [entry.id]);
  assert.deepEqual(failed.confirmed, []);
  assert.deepEqual(failed.restored, []);
  assert.deepEqual(failed.candidates, []);
  assert.equal(failed.results[0].reason, 'execution_failed');
});

test('corrupt or duplicate trusted regressions cannot clear an otherwise passing receipt', t => {
  const { write, round, check, spec } = regressionFixture(t);
  write('sum.js', 'module.exports = (a, b) => a + b;');
  const fresh = round('B');
  const [entry] = spec.regressions;
  for (const [regressions, reason] of [
    [entry, 'invalid_regressions'],
    [[null], 'invalid_regression'],
    [[entry, entry], 'duplicate_regression'],
    [[{ ...entry, sha256: '0'.repeat(64) }], 'regression_drift'],
    [[{ ...entry, probe: { ...entry.probe, args: [2, 0] } }], 'regression_drift'],
    [[{ ...entry, source: { ...entry.source, issue_sha256: '0'.repeat(64) } }], 'regression_drift'],
  ]) {
    const { defects } = check([fresh], 'unverified', null, { ...spec, regressions });
    assert.deepEqual(defects.pending, ['regression:config']);
    assert.equal(defects.results[0].reason, reason);
    assert.deepEqual(defects.results[0].attempts, []);
    assert.deepEqual(defects.confirmed, []);
    assert.deepEqual(defects.restored, []);
    assert.deepEqual(defects.candidates, []);
  }
});

test('a changed verifier dependency blocks release even when its output is unchanged', t => {
  const { write, round, check, spec } = regressionFixture(t);
  write('sum.js', 'module.exports = (a, b) => a + b;');
  const fresh = round('B');
  check([fresh], 'passed', null, spec);
  write('oracle.cjs', 'module.exports = (a, b) => b + a;');
  const { defects } = check([fresh], 'unverified', null, spec);
  assert.deepEqual(defects.pending, [spec.regressions[0].id]);
  assert.equal(defects.results[0].reason, 'dependency_drift');
  assert.deepEqual(defects.results[0].attempts, []);
  assert.deepEqual(defects.confirmed, []);
  assert.deepEqual(defects.restored, []);
  assert.deepEqual(defects.candidates, []);
});

test('high risk requires a human decision bound to the exact receipt', t => {
  const { round, check } = fixture(t, true);
  const r = round();
  const pending = check([r], 'awaiting_human');
  assert.equal(pending.risk, 'high');
  assert.equal(pending.next_action, 'request_confirmation');
  assert.match(pending.approval_sha256, /^[a-f0-9]{64}$/);
  const approval = {
    approval_sha256: pending.approval_sha256, actor: 'owner', decision: 'approve', evidence: 'signed review',
  };
  check([r], 'passed', approval);
  check([r], /cannot provide the human decision/, { ...approval, actor: 'specialist' });
  for (const reviewer of [...r.reviews, r.final_review]) {
    check([r], /cannot provide the human decision/, { ...approval, actor: reviewer.context.session_id });
  }
  assert.equal(check([r], 'rejected', { ...approval, decision: 'reject' }).next_action, 'escalate');
  r.tests.evidence = 'repeated unit tests passed';
  check([r], /different review/, approval);
});

test('rotating reviewers cannot verify their own earlier dispute', t => {
  const { rules, round, check } = fixture(t);
  const dispute = { id: 'F1', status: 'disputed', evidence: 'boundary row contested' };
  const first = round('A', [dispute]);
  const second = round('B', [dispute]);
  const third = round('C', [{ ...dispute, status: 'dismissed', evidence: 'boundary included' }]);
  check([first, second, third], /verifier/);
  const verification = { actor: 'A', review_sha256: third.snapshot.review_sha256, evidence: 'replayed boundary' };
  third.findings[0].verification = verification;
  for (const actor of ['A', 'B', 'C', 'author']) {
    verification.actor = actor;
    check([first, second, third], /verifier must be independent/);
  }
  verification.actor = 'D';
  verification.context = context(rules, third.snapshot, 'D', 'verification');
  check([first, second, third], 'passed');
  verification.review_sha256 = '0'.repeat(64);
  check([first, second, third], /verification F1 does not match/);
});

test('open issues must carry forward, third rejection escalates and a fourth round is invalid', t => {
  const { round, check, append } = fixture(t);
  const issue = { id: 'F1', status: 'open', evidence: 'row skipped' };
  const r = round('A', [issue]);
  assert.deepEqual(check([r], 'unverified').open_findings, ['F1']);
  check([r, round()], /omitted/);
  check([r, round('B', [{ ...issue, status: 'note' }])], /downgraded/);
  const closure = round('B', [{ ...issue, status: 'fixed', evidence: 'included on rerun' }]);
  check([r, closure], 'unverified');
  check([closure], /closure without/);
  check([r, round('B', [{...issue,status:'dismissed'}])], /verifier/);
  check([round('B', [{...issue,status:'note',severity:'S1'}])], /cannot be a note/);
  const rounds = [r, round('B', [issue]), round('C', [issue])];
  assert.equal(check(rounds, 'unverified').next_action, 'escalate');
  check([...rounds, r], /one to three/);
  const { snapshot, ...body } = r;
  append(snapshot, body, { schema_version: 3, rounds }, /round limit/);
});

test('non-code reviews stay independent without requiring a code test suite', t => {
  const { rules, round, check } = fixture(t);
  rules.kind = 'general';
  delete rules.code_review;
  const r = round();
  delete r.tests;
  assert.equal(check([r], 'passed').risk, 'general');
  r.reviews[0].actor = 'author';
  check([r], /distinct/);
  r.reviews = [];
  assert.deepEqual(check([r], 'unverified').missing, ['review:correctness']);
});

test('ordinary check IDs cannot impersonate the final review stage', t => {
  const { rules, round, check } = fixture(t);
  rules.checks[0].id = 'review:final';
  const r = round();
  r.reviews[0].checks = [];
  assert.equal(check([r], 'unverified').next_action, 'resolve_and_recheck');
});

test('--legacy can replay a successful historical receipt without granting release', t => {
  const { artifact, write, run } = fixture(t);
  const artifact_sha256 = createHash('sha256').update(fs.readFileSync(artifact)).digest('hex');
  const rules = write('old-rules.json', { artifact_sha256, checks: [{ id: 'sum' }] });
  const receipt = write('old-receipt.json', {
    artifact_sha256, checks: [{ id: 'sum', status: 'pass', evidence: 'recorded' }],
  });
  const result = run(['--legacy', rules, receipt, artifact], 0);
  assert.equal(result.status, 'passed');
  assert.equal(result.historical_only, true);
  assert.equal(result.release_allowed, false);
  run([rules, receipt, path.dirname(artifact)], /schema_version 3/);
});

test('brief excludes background, unrelated lanes and result hints, binds actual check content', t => {
  const { rules, run, artifact, write } = fixture(t, true);
  rules.author_note = 'DO_NOT_DISCLOSE';
  rules.feedback = 'DO_NOT_DISCLOSE';
  rules.checks[0].answer = 'DO_NOT_DISCLOSE';
  const plan = run(['--plan', write('rules.json', rules), path.dirname(artifact)], 0);
  assert.equal(JSON.stringify(plan.briefs).includes('DO_NOT_DISCLOSE'), false);
  assert.deepEqual(plan.briefs.initial[0].brief.checks.map(c => c.id), ['total']);
  assert.equal(plan.briefs.initial[0].launch.fork_turns, 'none');
  assert.equal(plan.briefs.final.brief.checks.length, 2);
  assert.equal(plan.briefs.resume.length, 0);
});

test('fresh first review blocks reused, inherited, missing or forged contexts', t => {
  const { round, check } = fixture(t);
  const r = round();
  const ctx = r.reviews[0].context;
  ctx.fork_turns = 'all';
  check([r], /fork_turns/);
  ctx.fork_turns = 'none';
  check([r, r], /reused/);
  ctx.brief_sha256 = '0'.repeat(64);
  check([r], /brief does not match/);
  delete r.reviews[0].context;
  check([r], /missing or invalid review context/);
});

test('only same-lane same-session follow-up after an artifact change can reuse its context', t => {
  const { rules, round, check, write } = fixture(t);
  const first = round();
  write('sum.js', 'module.exports = (a,b) => b + a;');
  const second = round();
  const ctx = context(rules, second.snapshot, 'A', 'correctness', 'incremental');
  second.reviews[0].context = ctx;
  check([first, second], 'passed');
  check([second], /same session/);
  ctx.session_id = 'other';
  check([first, second], /same session/);
  write('rows.csv', '3,2');
  const third = round();
  third.reviews[0].context = context(rules, third.snapshot, 'A', 'correctness', 'incremental');
  check([first, third], /same session/);
});

test('large and high-risk deliveries require an independent final covering every check', t => {
  const { rules, round, check } = fixture(t);
  rules.code_review.large = true;
  const r = round();
  assert.equal(check([r], 'unverified').next_action, 'run_fresh_final');
  r.final_review = { ...structuredClone(r.reviews[0]), actor: 'F', lane: 'final',
    context: context(rules, r.snapshot, 'F', 'final', 'fresh-final') };
  check([r], 'passed');
  r.final_review.context.session_id = r.reviews[0].context.session_id;
  check([r], /reused/);
  const high = fixture(t, true);
  const dual = high.round();
  dual.final_review.checks[0].status = 'fail';
  assert.deepEqual(high.check([dual], 'unverified').failed, ['final:total']);
  dual.final_review.checks = [];
  high.check([dual], 'unverified');
  delete dual.final_review;
  assert.equal(high.check([dual], 'unverified').next_action, 'run_fresh_final');
});

test('v2 archive is replayable but cannot authorize a new delivery', t => {
  const { rules, round, run, write, artifact } = fixture(t);
  rules.schema_version = 2;
  const old = round();
  delete old.reviews[0].context;
  const args = [write('rules.json', rules), write('receipt.json', { schema_version: 2, rounds: [old] }),
    path.dirname(artifact)];
  run(args, /schema_version 3/);
  const replay = run(['--replay-v2', ...args], 0);
  assert.equal(replay.status, 'passed');
  assert.equal(replay.release_allowed, false);
  assert.equal(replay.historical_only, true);
});
