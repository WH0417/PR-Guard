'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { estimate } = require('../.agents/skills/role-team/scripts/estimate-workload.cjs');
const prior = require('../.agents/skills/role-team/references/workload-calibration.json');

const range = (base, hi = base) => ({ lo: base, base, hi });
const stage = (seconds, input, output) => ({
  wall_s: range(seconds, seconds + 1), input_tokens: range(input), output_tokens: range(output),
});
const simple = { scope: 'isolated', impacts: [], rollback: 'easy' };
const tasks = [{ id: 'edit', deps: [], effort_s: range(10) }];
const overhead = { stages: { startup: range(2) }, input_tokens: range(300), output_tokens: range(60) };
const costs = {
  fresh: stage(5, 100, 10), incremental_rounds: 2, incremental: stage(2, 20, 5),
  fresh_final: stage(4, 80, 10),
};
const job = {
  worker_slots: 1, tasks, overheads: { 'team-one': overhead },
  code_review: { ...simple, large: true }, review_cost: costs,
};
const baseline = report => report.candidates.find(candidate => candidate.mode === 'team-one');

test('large and sensitive changes include a final round and count each phase once across reviewer lanes', () => {
  for (const code_review of [job.code_review, { ...simple, impacts: ['permissions'] }]) {
    const report = estimate({ ...job, code_review });
    const review = report.review_cost;
    assert.equal(review.fresh.rounds, 1);
    assert.equal(review.incremental.rounds, 2);
    assert.deepEqual(review.incremental.wall_s, range(4, 6));
    assert.equal(review.fresh_final.rounds, 1);
    assert.deepEqual(review.total, {
      wall_s: range(13, 17), input_tokens: range(220), output_tokens: range(30), total_tokens: range(250),
    });
    assert.deepEqual(baseline(report).total_s, range(25, 29));
    assert.deepEqual(baseline(report).total_tokens, range(610));
    assert.deepEqual(baseline(report).unknown_inputs, []);
  }
});

test('end-to-end limits include non-review work and pass exactly at the upper bound', () => {
  for (const [field, limit, reason] of [
    ['max_total_s', 29, 'delivery_time_limit'], ['max_input_tokens', 520, 'input_token_limit'],
    ['max_output_tokens', 90, 'output_token_limit'], ['max_total_tokens', 610, 'total_token_limit'],
  ]) {
    const decide = cap => estimate({ ...job, preferences: { [field]: cap } }).recommendation;
    assert.equal(decide(limit).mode, 'team-one');
    assert.deepEqual(decide(limit - 1), { mode: 'hold', workers: 0, reason });
  }
});

test('unknown rounds or costs propagate independently, only unscheduled phases cost zero', () => {
  const firstOnly = estimate({ ...job, code_review: simple, review_cost: { fresh: costs.fresh, incremental_rounds: 0 } });
  assert.deepEqual(firstOnly.review_cost.fresh_final.wall_s, range(0));
  assert.deepEqual(firstOnly.review_cost.total.output_tokens, range(10));
  const unknown = estimate({ ...job, review_cost: { ...costs, incremental_rounds: null } });
  assert.equal(unknown.review_cost.total.wall_s, null);
  assert.ok(baseline(unknown).unknown_inputs.includes('review_cost.incremental_rounds'));
  const partial = estimate({ ...job, review_cost: { ...costs, fresh_final: { ...costs.fresh_final, input_tokens: null } },
    preferences: { max_total_tokens: 10000 } });
  assert.equal(baseline(partial).total_tokens, null);
  assert.deepEqual(baseline(partial).output_tokens, range(90));
  assert.equal(partial.recommendation.reason, 'unknown_total_tokens');
  assert.deepEqual(baseline(partial).unknown_inputs, ['review_cost.fresh_final.input_tokens']);
});

test('one-review history cannot stand in for mandatory final or incremental work', () => {
  const { profile, model, effort } = prior;
  const shared = { ...job, tasks: ['a', 'b'].map(id => ({ ...tasks[0], id, parallel_safe: true })),
    calibration: { profile, model, effort }, preferences: { max_output_tokens: 64000 } };
  const large = estimate({ ...shared, review_cost: undefined });
  assert.equal(large.calibration.status, 'scope_mismatch');
  assert.equal(large.recommendation.reason, 'unknown_output_tokens');
  const repeated = estimate({ ...shared, code_review: simple, review_cost: { ...costs, fresh_final: undefined } });
  assert.equal(repeated.calibration.status, 'scope_mismatch');
  const missingFinal = estimate({ ...shared, evidence: prior, review_cost: { ...costs, fresh_final: undefined },
    preferences: { max_total_s: 1000 } });
  assert.equal(missingFinal.recommendation.reason, 'unknown_delivery_time');
  const noBase = estimate({ ...shared, evidence: prior, overheads: { 'team-one': { stages: {} } } });
  assert.equal(noBase.recommendation.reason, 'unknown_output_tokens');
});

test('paired evidence cannot mask projected extra output or a higher observed input cost', () => {
  const samples = ['a', 'b'].flatMap(block => [1, 2].map(workers => ({
    block, workers, mode: workers === 1 ? 'team-one' : 'team-many',
    total_s: 60 / workers, output_tokens: 80, total_tokens: 680,
    quality: { boundary: 50, performance: 20, readability: 15, maintainability: 10 + workers, overall: 95 + workers },
  })));
  const compare = preferences => estimate({ ...job, preferences, worker_slots: 2,
    tasks: ['a', 'b'].map(id => ({ ...tasks[0], id, parallel_safe: true })),
    overheads: { ...job.overheads, 'team-many': { ...overhead, output_tokens: range(65) } },
    evidence: { source: 'test fixture', samples } });
  assert.equal(compare({ max_extra_output_tokens: 4 }).recommendation.mode, 'team-one');
  assert.equal(compare({ max_extra_output_tokens: 5 }).recommendation.mode, 'team-many');
  assert.equal(compare({ max_input_tokens: 599 }).recommendation.reason, 'input_token_limit');
});

test('invalid review fields, counts, ranges and unsafe token sums fail before budgeting', () => {
  for (const patch of [{ incremental_rounds: -1 }, { incremental_rounds: 3 }, { incremental_rounds: '1' },
    { freshFinal: {} }, { fresh: { tokens: 10 } }, { incremental: { wall_s: range(2, 1) } },
    { fresh: { output_tokens: range(0.1) } }, { fresh: { input_tokens: range(Number.MAX_SAFE_INTEGER) } }]) {
    assert.throws(() => estimate({ ...job, review_cost: { ...costs, ...patch } }), /review_cost|token/);
  }
  assert.throws(() => estimate({ ...job, code_review: undefined }), /requires code_review/);
  assert.throws(() => estimate({ ...job, code_review: simple }), /fresh_final/);
});

test('generic mode keeps the original overhead and report shape', () => {
  const report = estimate({ worker_slots: 0, tasks, overheads: { solo: overhead } });
  assert.equal(report.recommendation.mode, 'solo');
  assert.deepEqual(report.candidates[0].total_s, range(12));
  assert.ok(!Object.hasOwn(report, 'review_cost'));
  assert.ok(!Object.hasOwn(report.candidates[0], 'output_tokens'));
});
