'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { planReview } = require('../.agents/skills/role-team/scripts/review-policy.cjs');

const estimator = path.resolve(__dirname, '../.agents/skills/role-team/scripts/estimate-workload.cjs');
const isolated = { scope: 'isolated', impacts: [], rollback: 'easy' };
const workload = { worker_slots: 1, tasks: [{ id: 'edit', deps: [] }] };

function estimate(input) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'role-team-policy-'));
  const file = path.join(directory, '估算输入.json');
  try {
    fs.writeFileSync(file, JSON.stringify(input));
    return JSON.parse(execFileSync(process.execPath, [estimator, file], { encoding: 'utf8' }));
  } finally {
    fs.rmSync(file, { force: true });
    fs.rmdirSync(directory);
  }
}

test('routine and uncertain changes get one independent reviewer, deep adds a specialist', () => {
  assert.equal(planReview(isolated).risk, 'low');
  for (const patch of [{ scope: 'shared' }, { scope: 'unknown' }, { rollback: 'unknown' }]) {
    const plan = planReview({ ...isolated, ...patch });
    assert.equal(plan.risk, 'medium');
    assert.deepEqual(plan.reviewers, ['correctness']);
  }
  const deep = planReview({ ...isolated, deep: true });
  assert.deepEqual(deep.reviewers, ['correctness', 'impact']);
  assert.equal(deep.risk, 'low');
  assert.equal(deep.human_required, false);
});

test('any sensitive impact or hard rollback triggers two reviewers and human confirmation', () => {
  const impacts = ['permissions', 'security', 'payments', 'data_loss', 'migration', 'release', 'review_rules'];
  for (const impact of impacts) {
    const plan = planReview({ ...isolated, impacts: [impact] });
    assert.equal(plan.risk, 'high');
    assert.equal(plan.human_required, true);
    const lane = ['permissions', 'security'].includes(impact) ? 'security' : 'impact';
    assert.deepEqual(plan.reviewers, ['correctness', lane]);
    assert.ok(plan.reasons.includes(`impact:${impact}`));
  }
  assert.equal(planReview({ ...isolated, rollback: 'hard' }).risk, 'high');
  const mixed = planReview({ ...isolated, impacts: ['release', 'permissions'] });
  assert.deepEqual(mixed.reviewers, ['correctness', 'security']);
});

test('invalid or misspelled risk data cannot quietly reduce the review depth', () => {
  for (const policy of [null, {}, [], { ...isolated, impacts: ['paymnets'] },
    { ...isolated, scope: 'module' }, { ...isolated, rollback: false },
    { ...isolated, impacts: 'security' }, { ...isolated, impacts: ['security', 'security'] },
    { ...isolated, deep: 'false' }, { ...isolated, dep: true }]) {
    assert.throws(() => planReview(policy), /code_review/);
  }
});

test('the CLI keeps worker count independent of audit depth and refuses conflicting solo mode', () => {
  const prior = estimate(workload);
  assert.equal(prior.recommendation.mode, 'solo');
  assert.ok(!Object.hasOwn(prior, 'review_plan'));
  const input = { ...workload, requires_independent_review: false,
    code_review: { ...isolated, impacts: ['payments'] } };
  const report = estimate(input);
  assert.equal(report.request.requires_independent_review, true);
  assert.equal(report.recommendation.mode, 'team-one');
  assert.equal(report.recommendation.workers, 1);
  assert.deepEqual(report.review_plan, planReview(input.code_review));
  assert.equal(estimate({ ...input, requested_mode: 'solo' }).recommendation.mode, 'hold');
  assert.equal(estimate({ ...input, worker_slots: 0 }).recommendation.mode, 'hold');
});

test('the CLI does not certify a two-reviewer token budget from one-reviewer data', () => {
  const input = {
    worker_slots: 2,
    tasks: ['inventory', 'freight'].map(id => ({ id, deps: [], parallel_safe: true })),
    calibration: { profile: 'large-two-independent-python-modules', model: 'gpt-6.2-sol', effort: 'ultra' },
    preferences: { max_output_tokens: 64000 },
  };
  const regular = estimate({ ...input, code_review: isolated });
  assert.equal(regular.calibration.status, 'applied_prior');
  assert.equal(regular.recommendation.mode, 'team-one');
  const deep = estimate({ ...input, code_review: { ...isolated, deep: true } });
  assert.equal(deep.calibration.status, 'scope_mismatch');
  assert.equal(deep.recommendation.mode, 'hold');
  assert.equal(deep.recommendation.reason, 'unknown_output_tokens');
});
