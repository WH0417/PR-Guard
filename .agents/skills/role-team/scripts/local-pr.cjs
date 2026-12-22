#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { digest } = require('./review-snapshot.cjs');
const { evaluate, buildPlan } = require('./check-review.cjs');
const { read, write, ensure, inspect, repository, runChecks } = require('./pr-git.cjs');
const { instruction, collect } = require('./pr-host.cjs');
const { withIssues } = require('./review-context.cjs');
const { priorityReport } = require('./review-focus.cjs');
const { isAdvisory } = require('./verify-defects.cjs');
const { hooks, enforce } = require('./pr-hooks.cjs');

function directory(base, name, label) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  ensure(fs.realpathSync(dir) === dir, 'unexpected ' + label + ' path');
  return dir;
}
const privateDir = repo => directory(repo.meta, 'role-team-pr', 'Git metadata');
const outputDir = repo => directory(repo.root, 'role-team-output', 'output');
function newRun(repo) {
  const now = new Date();
  const tz = -now.getTimezoneOffset();
  const local = new Date(now.valueOf() + tz * 60000).toISOString().slice(0, 19).replace(/[-:]/g, '');
  const pad = n => String(n).padStart(2, '0');
  const offset = (tz < 0 ? '-' : '+') + pad(Math.floor(Math.abs(tz) / 60)) + pad(Math.abs(tz) % 60);
  const dir = fs.mkdtempSync(path.join(outputDir(repo), local + offset + '_PR-'));
  fs.mkdirSync(path.join(dir, 'v001'));
  return path.join(dir, 'v001');
}
function stampPath(repo, run) {
  const dir = fs.realpathSync(run);
  ensure(path.dirname(path.dirname(dir)) === outputDir(repo) && path.basename(dir) === 'v001',
    'run must be a local PR version directory');
  return path.join(privateDir(repo), path.basename(path.dirname(dir)) + '.json');
}

function prepare(repo, previous) {
  const config = read(repo.config);
  // A second run, including a flaky test failure, invalidates the last local hook decision.
  write(path.join(privateDir(repo), 'passed.json'), { release_allowed: false });
  const current = inspect(repo, config);
  const prior = previous && read(stampPath(repo, previous));
  if (prior) {
    ensure(prior.receipt && prior.receipt.rounds.length < 3, 'no completed review or round limit reached');
    ensure(digest(read(path.join(previous, 'plan.json'))) === prior.plan, 'prior plan changed');
  }
  const run = newRun(repo);
  write(path.join(run, 'rules.json'), current.rules);
  write(path.join(run, 'scope.json'), current.scope);
  fs.writeFileSync(path.join(run, 'diff.patch'), current.patch);
  const last = prior?.receipt.rounds.at(-1);
  const plan = buildPlan(current.rules, repo.root, last?.snapshot);
  const b = plan.briefs;
  b.resume = b.resume.map(item => withIssues(item, last));
  b.arbitrations = (last?.findings ?? []).filter(f => !isAdvisory(f) && ['open','disputed'].includes(f.status))
    .map(f => withIssues(b.verification, last, f.id));
  if (current.analysis) write(path.join(run, 'analysis.json'), current.analysis);
  ensure(plan.snapshot.review_sha256 === current.snapshot.review_sha256, 'changed during planning');
  write(path.join(run, 'plan.json'), plan);
  const tests = runChecks(repo.root, config, plan.snapshot, run);
  write(path.join(run, 'tests.json'), tests);
  const after = inspect(repo, read(repo.config));
  ensure(current.state === after.state, 'working files, config, index or baseline changed during checks');
  const prepared = { state: current.state, plan: digest(plan), tests, previous: prior?.receipt,
    parent: process.env.CODEX_THREAD_ID || null, ready_ms: Date.now() };
  write(stampPath(repo, run), prepared);
  if (tests.status !== 'pass') {
    const result = { run, status: 'unverified', next_action: 'resolve_automation',
      release_allowed: false, reason: tests.evidence };
    write(path.join(run, 'result.json'), result);
    return result;
  }
  const dispatch = [...b.initial, ...b.resume, ...b.arbitrations, ...(b.final ? [b.final] : [])].map(item => {
    const issue_id = item.brief.lane === 'verification' ? item.brief.followups[0].id : undefined;
    write(path.join(run, item.brief_sha256 + '.json'), item.brief);
    return { mode: item.brief.mode, lane: item.brief.lane, issue_id, ...item.launch,
      message: instruction(run, item, issue_id) };
  });
  write(path.join(run, 'dispatch.json'), dispatch);
  return { run, status: 'ready_for_review', release_allowed: false, tests: tests.evidence,
    plan: plan.review_plan, changed: current.scope };
}

function mergeFindings(findings, incoming, lane) {
  ensure(Array.isArray(incoming), 'reviewer must return findings');
  for (const issue of incoming) {
    ensure(issue && typeof issue.id === 'string' && !issue.verification && !issue.objections
      && typeof issue.evidence === 'string' && issue.evidence.trim(), 'invalid reviewer finding');
    const old = findings.find(f => f.id === issue.id);
    if (!old) findings.push({ ...issue, owner: lane === 'final' ? 'correctness' : lane });
    else {
      if (old.status !== issue.status || digest(old.probe ?? null) !== digest(issue.probe ?? null)
          || old.severity !== issue.severity) {
        (old.objections ??= []).push({ ...issue, lane });
        old.status = 'disputed';
      } else old.evidence += '\n' + issue.evidence;
    }
  }
}

async function verify(repo, version, approval) {
  const run = fs.realpathSync(version);
  const stamp = stampPath(repo, run);
  const prepared = read(stamp);
  const current = inspect(repo, read(repo.config));
  ensure(current.state === prepared.state, 'scope, index, baseline or working files changed; review again');
  const plan = read(path.join(run, 'plan.json'));
  const tests = read(path.join(run, 'tests.json'));
  ensure(digest(plan) === prepared.plan && digest(tests) === digest(prepared.tests)
    && digest(read(path.join(run, 'rules.json'))) === digest(current.rules)
    && digest(read(path.join(run, 'scope.json'))) === digest(current.scope)
    && fs.readFileSync(path.join(run, 'diff.patch'), 'utf8') === current.patch,
  'frozen evidence changed');
  ensure(tests.status === 'pass', 'local automation has not passed');
  for (const row of tests.rows) {
    if (row.status === 'skipped') continue;
    ensure(digest(fs.readFileSync(path.join(run, row.name + '.log'), 'utf8')) === row.log_sha256,
      'check log changed: ' + row.name);
  }
  ensure(fs.existsSync(path.join(run, 'bindings.json')), 'missing bindings.json: independent review not yet verified');
  const bindings = read(path.join(run, 'bindings.json'));
  const parent = prepared.parent || bindings.parent_thread;
  const round = { snapshot: plan.snapshot, tests, reviews: [], findings: [] };
  const receipt = { schema_version: 3, rounds: [...(prepared.previous?.rounds ?? []), round] };
  const b = plan.briefs;
  async function review(item, actor, earliest) {
    const { context, answer } = await collect(parent, actor, run, item, earliest);
    ensure(Array.isArray(answer.checks), 'missing reviewer checks');
    mergeFindings(round.findings, answer.findings, item.brief.lane);
    const raw = answer.decision;
    ensure(raw === undefined || ['pass','reject','unsure'].includes(raw), 'invalid reviewer recommendation');
    return { lane: item.brief.lane, actor, context, ...(raw && { recommendation: raw }),
      review_sha256: answer.review_sha256, checks: answer.checks };
  }
  for (const item of b.initial) {
    const lane = item.brief.lane;
    const assignment = bindings.resume?.includes(lane) ? b.resume.find(x => x.brief.lane === lane) : item;
    ensure(assignment, 'incremental review unavailable for ' + lane);
    round.reviews.push(await review(assignment, bindings[lane], prepared.ready_ms));
  }
  const config = read(repo.config);
  // A named submission is a question, never a review result. Blind reviewers do not receive it.
  if (!prepared.previous) for (const question of config.objections ?? []) {
    ensure(question.id && question.evidence && !round.findings.some(f => f.id === question.id),
      'invalid or conflicting objection');
    const { id, evidence, severity, probe } = question;
    round.findings.push(JSON.parse(JSON.stringify({id,evidence,severity,probe,status:'disputed',origin:'request'})));
  }
  const firstDone = Math.max(...round.reviews.map(r => r.context.finished_ms));
  for (const [id, actor] of Object.entries(bindings.verification ?? {})) {
    const item = b.arbitrations.find(a => a.brief.followups[0].id === id);
    ensure(item, 'verification requires an earlier open or disputed finding');
    const { context, answer } = await collect(parent, actor, run, item, firstDone, id);
    const prior = item.brief.followups[0];
    ensure(answer.issue_id === id && ['open','fixed','dismissed'].includes(answer.status)
      && answer.evidence?.trim(), 'unmatched dispute resolution');
    let issue = round.findings.find(f => f.id === id);
    if (!issue) {
      // A fresh replacement must have finished its own blind assessment first.
      issue = { ...prior, status: answer.status, evidence: answer.evidence };
      round.findings.push(issue);
    }
    ensure(issue.status === answer.status, 'unmatched dispute resolution');
    issue.verification = { actor, context, review_sha256: answer.review_sha256, evidence: answer.evidence };
  }
  const verifier = config.defect_verifier;
  const check = () => evaluate(current.rules, receipt, repo.root, approval, false, verifier);
  let result = await check();
  if (result.next_action === 'run_fresh_final' && bindings.final) {
    const latest = Math.max(firstDone, ...round.findings.map(f => f.verification?.context.finished_ms ?? 0));
    round.final_review = await review(b.final, bindings.final, latest);
    result = await check();
  }
  ensure(inspect(repo, read(repo.config)).state === prepared.state, 'changed during verification');
  if (prepared.receipt) ensure(digest(prepared.receipt) === digest(receipt), 'review already sealed');
  // Preserve every finding on the signed receipt, even when the UI shows only the top four.
  result.priority = priorityReport(round.findings, result.defects);
  result.recommendations = [...round.reviews, ...(round.final_review ? [round.final_review] : [])]
    .map(r => ({ lane: r.lane, decision: r.recommendation ?? null }));
  write(path.join(run, 'receipt.json'), receipt);
  write(path.join(run, 'result.json'), result);
  if (result.next_action !== 'run_fresh_final') write(stamp, { ...prepared, receipt, result_sha256: digest(result) });
  if (result.release_allowed) {
    write(path.join(privateDir(repo), 'passed.json'), { state: current.state, run,
      receipt_sha256: digest(receipt), release_allowed: true });
  } else write(path.join(privateDir(repo), 'passed.json'), { release_allowed: false });
  return { run, ...result };
}

// Read-only handoff. A recommendation never applies a fix or approves a delivery.
function guidance(repo, run) {
  const stamp = read(stampPath(repo, run));
  const plan = read(path.join(run, 'plan.json'));
  ensure(stamp.plan === digest(plan), 'plan changed');
  const result = path.join(run, 'result.json');
  const live = inspect(repo, read(repo.config)).state === stamp.state;
  const prior = stamp.receipt ?? stamp.previous;
  const items = prior?.rounds.at(-1).findings ?? [];
  const decision = fs.existsSync(result) ? read(result) : null;
  if (stamp.result_sha256) ensure(digest(decision) === stamp.result_sha256, 'result changed');
  let next = decision?.next_action ?? 'dispatch_review';
  if (!live) next = 'prepare_again';
  if (next === 'deliver_locally') next = 'check_latest_release_record';
  return { next, live, round: stamp.receipt?.rounds.length ?? (stamp.previous?.rounds.length ?? 0) + 1,
    changed: plan.comparison.changed, tasks: items.filter(i=>!isAdvisory(i) && ['disputed','open'].includes(i.status))
      .map(i=>({id:i.id, route:i.status === 'disputed' ? 'independent_verifier'
        : decision?.defects?.confirmed.includes(i.id) ? 'author' : 'gather_evidence'})) };
}

async function main(args) {
  const [action, dir, parameter, approval, ...extra] = args;
  ensure(dir && !extra.length && (!approval || action === 'verify'),
    'usage: local-pr.cjs prepare root [previous-run] | status root run | verify root run [approval.json] | hooks root install|remove');
  const repo = repository(dir);
  if (action === 'status') return guidance(repo, parameter);
  if (action === 'prepare') return prepare(repo, parameter);
  if (action === 'verify') return verify(repo, parameter, approval);
  if (action === 'hooks') return hooks(repo, parameter);
  if (action === 'hook') return enforce(repo, parameter);
  throw new Error('unknown action');
}

if (require.main === module) main(process.argv.slice(2)).then(result => {
  console.log(JSON.stringify(result, null, 2));
  if (result.release_allowed === false && result.status !== 'ready_for_review') process.exitCode = 1;
}).catch(error => {
  const detail = error.stderr?.toString().trim() || error.message;
  console.error(JSON.stringify({ status: 'unverified', release_allowed: false, reason: detail }));
  process.exitCode = 2;
});
