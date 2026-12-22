#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { choose } = require('./quality-tradeoff.cjs');
const { planReview } = require('./review-policy.cjs');

const POINTS = ['lo', 'base', 'hi'];
const MODES = ['solo', 'team-one', 'team-many'];
const ZERO = { lo: 0, base: 0, hi: 0 };

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isId(value) {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function nonnegative(value) {
  return Number.isFinite(value) && value >= 0;
}

function range(value, label) {
  if (value === null || value === undefined) return null;
  if (!isObject(value) || !POINTS.every(point => nonnegative(value[point]))
      || value.lo > value.base || value.base > value.hi) {
    throw new Error(`${label} must be null or a non-negative ordered {lo, base, hi} range`);
  }
  return Object.fromEntries(POINTS.map(point => [point, value[point]]));
}

function addSeconds(first, second) {
  const total = first + second;
  if (!Number.isFinite(total)) throw new Error('duration arithmetic overflow');
  return total;
}

function sumRanges(items) {
  if (items.some(item => item === null)) return null;
  return Object.fromEntries(POINTS.map(point => [
    point,
    items.reduce((total, item) => addSeconds(total, item[point]), 0),
  ]));
}

function tokenRange(value, label) {
  const result = range(value, label);
  if (result && !POINTS.every(point => Number.isSafeInteger(result[point]))) {
    throw new Error(`${label} requires safe integer token counts`);
  }
  return result;
}

function tokenTotals(items) {
  const sum = key => tokenRange(sumRanges(items.map(item => item?.[key] ?? null)), key);
  const input_tokens = sum('input_tokens');
  const output_tokens = sum('output_tokens');
  return { input_tokens, output_tokens, total_tokens: tokenRange(sumRanges([input_tokens, output_tokens]), 'total_tokens') };
}

function reviewCosts(input = {}, plan) {
  if (!plan) throw new Error('review_cost requires code_review');
  if (!isObject(input) || Object.keys(input).some(key =>
    !['fresh', 'incremental', 'incremental_rounds', 'fresh_final'].includes(key))) {
    throw new Error('invalid review_cost fields');
  }
  const count = input.incremental_rounds ?? null;
  if (count !== null && ![0, 1, 2].includes(count)) throw new Error('invalid review_cost.incremental_rounds');
  if (!plan.fresh_final_required && input.fresh_final != null) {
    throw new Error('review_cost.fresh_final is outside the review plan');
  }
  const unknown = count === null ? ['review_cost.incremental_rounds'] : [];
  const stages = {};
  const totals = rows => ({ wall_s: sumRanges(rows.map(row => row?.wall_s ?? null)), ...tokenTotals(rows) });
  // A round covers all its reviewers. Net wall time already accounts for parallel work.
  for (const [name, rounds] of Object.entries({
    fresh: 1, incremental: count, fresh_final: Number(plan.fresh_final_required),
  })) {
    const raw = input[name] ?? {};
    const fields = ['wall_s', 'input_tokens', 'output_tokens'];
    if (!isObject(raw) || Object.keys(raw).some(key => !fields.includes(key))) {
      throw new Error(`invalid review_cost.${name}`);
    }
    const unit = {};
    for (const field of fields) {
      const label = `review_cost.${name}.${field}`;
      unit[field] = (field === 'wall_s' ? range : tokenRange)(raw[field], label);
      if (rounds !== 0 && !unit[field]) unknown.push(label);
    }
    const rows = rounds === null ? [null] : Array(rounds).fill(unit);
    stages[name] = { rounds, ...totals(rows) };
  }
  return { ...stages, total: totals(Object.values(stages)), unknown_inputs: unknown };
}

function compareId(a, b) {
  return Number(a.id > b.id) - Number(a.id < b.id);
}

function readTasks(input) {
  if (!Array.isArray(input)) throw new Error('tasks must be an array');
  const tasks = new Map();
  for (const [index, item] of input.entries()) {
    if (!isObject(item) || !isId(item.id)) throw new Error(`tasks[${index}] requires a trimmed non-empty id`);
    const { id, deps, parallel_safe: parallelSafe = false, evidence } = item;
    if (tasks.has(id)) throw new Error(`duplicate task id: ${id}`);
    if (!Array.isArray(deps) || !deps.every(isId) || new Set(deps).size !== deps.length) {
      throw new Error(`${id}: deps must contain distinct task ids`);
    }
    if (typeof parallelSafe !== 'boolean' || (evidence !== undefined && !isId(evidence))) {
      throw new Error(`${id}: invalid parallel_safe or evidence`);
    }
    tasks.set(id, {
      id, deps: [...deps], parallel_safe: parallelSafe,
      effort_s: range(item.effort_s, `${id}.effort_s`),
      ...(evidence !== undefined ? { evidence } : {}),
      successors: [],
    });
  }
  for (const task of tasks.values()) {
    for (const id of task.deps) {
      if (!tasks.has(id)) throw new Error(`${task.id}: missing dependency ${id}`);
      tasks.get(id).successors.push(task);
    }
  }
  return tasks;
}

const topologicalOrder = require('./task-order.cjs');

function readOverheads(input, reviewCost) {
  if (input !== undefined && !isObject(input)) throw new Error('overheads must be an object');
  const result = new Map();
  for (const [mode, overhead] of Object.entries(input ?? {})) {
    if (!MODES.includes(mode) || !isObject(overhead) || !isObject(overhead.stages)) {
      throw new Error(`overheads.${mode} requires stages`);
    }
    const stages = Object.fromEntries(Object.entries(overhead.stages).map(([key, value]) => [
      key, range(value, `${mode}.stages.${key}`),
    ]));
    result.set(mode, {
      stages,
      ...(reviewCost && {
        input_tokens: tokenRange(overhead.input_tokens, `overheads.${mode}.input_tokens`),
        output_tokens: tokenRange(overhead.output_tokens, `overheads.${mode}.output_tokens`),
      }),
      per_extra_worker_s: range(overhead.per_extra_worker_s, `${mode}.per_extra_worker_s`),
      has_extra: Object.hasOwn(overhead, 'per_extra_worker_s'),
    });
  }
  return result;
}

function longestTail(order) {
  const tail = new Map();
  for (const task of [...order].reverse()) {
    const successor = Math.max(0, ...task.successors.map(item => tail.get(item.id)));
    tail.set(task.id, addSeconds(task.effort_s.base, successor));
  }
  return tail;
}

function latest(ids, finishes) {
  return ids.reduce((last, id) => Math.max(last, finishes.get(id)), 0);
}

function placeTasks(order, workers) {
  // Fix base-scenario lane links once. Replaying lo/hi on these same links preserves dependency bounds.
  const lanes = new Array(workers).fill(null);
  const finishes = new Map();
  const plan = [];
  for (const task of order) {
    const dependencyFinish = latest(task.deps, finishes);
    let lane = 0;
    let after = task.deps;
    if (task.parallel_safe) {
      const startOn = id => id === null ? dependencyFinish : Math.max(dependencyFinish, finishes.get(id));
      for (let index = 1; index < lanes.length; index += 1) {
        if (startOn(lanes[index]) < startOn(lanes[lane])) lane = index;
      }
      if (lanes[lane] !== null) after = [...after, lanes[lane]];
      lanes[lane] = task.id;
    } else {
      after = [...after, ...lanes.filter(id => id !== null)];
      lanes.fill(task.id);
    }
    const start = latest(after, finishes);
    const finish = addSeconds(start, task.effort_s.base);
    finishes.set(task.id, finish);
    plan.push({ task, after, lane: lane + 1, start_s: start, finish_s: finish });
  }
  return plan;
}

function planBounds(plan) {
  return Object.fromEntries(POINTS.map(point => {
    const finishes = new Map();
    let elapsed = 0;
    for (const { task, after } of plan) {
      const end = addSeconds(latest(after, finishes), task.effort_s[point]);
      finishes.set(task.id, end);
      elapsed = Math.max(elapsed, end);
    }
    return [point, elapsed];
  }));
}

function candidate(context, mode, workers, constraint = null) {
  const { order, unknownTasks, overheads, reviewCost } = context;
  if (constraint) return { mode, workers, eligible: false, reason: constraint };
  const plan = order.length && !unknownTasks.length ? placeTasks(order, workers) : null;
  const implementation = plan ? planBounds(plan) : null;
  const overhead = overheads.get(mode);
  const extra = overhead?.has_extra && workers > 1
    ? (overhead.per_extra_worker_s && Object.fromEntries(POINTS.map(point => [
      point, overhead.per_extra_worker_s[point] * (workers - 1),
    ])))
    : ZERO;
  const phaseOverhead = overhead ? sumRanges([...Object.values(overhead.stages), extra]) : null;
  return {
    mode, workers, eligible: true, implementation_s: implementation,
    overhead_s: phaseOverhead,
    ...(reviewCost && { review_s: reviewCost.total.wall_s, ...tokenTotals([overhead, reviewCost.total]) }),
    total_s: sumRanges([implementation, phaseOverhead, reviewCost ? reviewCost.total.wall_s : ZERO]),
    overhead_stages_s: overhead?.stages ?? null, extra_worker_overhead_s: overhead ? extra : null,
    allocation: plan?.map(({ task, lane, start_s, finish_s }) => ({
      id: task.id, worker: lane, exclusive: !task.parallel_safe, start_s, finish_s,
    })) ?? null,
    unknown_inputs: [
      ...unknownTasks.map(id => `tasks.${id}.effort_s`),
      ...(!order.length ? ['tasks'] : []),
      ...(!overhead ? [`overheads.${mode}`] : Object.entries(overhead.stages)
        .filter(([, estimate]) => estimate === null).map(([name]) => `overheads.${mode}.stages.${name}`)),
      ...(extra === null ? [`overheads.${mode}.per_extra_worker_s`] : []),
      ...(reviewCost?.unknown_inputs ?? []),
      ...(reviewCost && overhead ? ['input_tokens', 'output_tokens'].filter(key => !overhead[key])
        .map(key => `overheads.${mode}.${key}`) : []),
    ],
  };
}

function recommend(candidates, requestedMode, reviewRequired, minimumSaving) {
  const initial = candidates.find(item => item.mode === (reviewRequired ? 'team-one' : 'solo'));
  const preferred = requestedMode === 'auto' ? initial : candidates.find(item => item.mode === requestedMode);
  if (!preferred.eligible) {
    return { mode: 'hold', workers: 0, reason: preferred.reason };
  }

  const alternatives = candidates.filter(item => item.eligible && (
    requestedMode === 'auto' ? item.mode !== 'solo' : item.mode === requestedMode));
  const oneWorker = candidates.find(item => item.mode === 'team-one');
  let best = preferred;
  for (const option of alternatives) {
    if (!option.total_s || !best.total_s) continue;
    if (requestedMode === 'auto' && option.mode === 'team-many' && (
      !oneWorker.implementation_s || option.implementation_s.base >= oneWorker.implementation_s.base
    )) continue;
    if (best.total_s.lo - option.total_s.hi > minimumSaving) best = option;
  }
  let reason = 'keep_simpler_when_ranges_overlap';
  if (requestedMode !== 'auto') reason = 'honor_requested_mode';
  else if (best !== preferred) reason = 'conservative_wall_clock_saving';
  else if (!best.total_s || alternatives.some(item => !item.total_s)) reason = 'insufficient_estimates';
  else if (reviewRequired && best.mode === 'team-one') reason = 'independent_review_required';
  return { mode: best.mode, workers: best.workers, reason };
}

function calibrate(input, tasks, review, reviewPlan) {
  if (input.calibration === undefined) return {};
  const { calibration } = input;
  if (!isObject(calibration) || !['profile', 'model', 'effort'].every(name => isId(calibration[name]))) {
    throw new Error('calibration requires a profile, model and effort');
  }
  const reference = JSON.parse(fs.readFileSync(
    path.join(__dirname, '../references/workload-calibration.json'), 'utf8',
  ).replace(/^\uFEFF/, ''));
  const parallelTasks = [...tasks.values()].filter(task => task.parallel_safe);
  const scopes = [reference.profile === calibration.profile, reference.model === calibration.model,
    reference.effort === calibration.effort, reference.scope.independent_review === review,
    // The prior covers one review only, even when the project has just one initial reviewer.
    !reviewPlan || (reviewPlan.reviewers.length === 1 && !reviewPlan.fresh_final_required
      && (input.review_cost === undefined || input.review_cost.incremental_rounds === 0)),
    reference.scope.independent_modules === parallelTasks.length];
  const status = input.evidence !== undefined ? 'explicit_evidence_used'
    : scopes.every(Boolean) ? 'applied_prior' : 'scope_mismatch';
  return {
    evidence: status === 'applied_prior' ? reference : input.evidence,
    calibration: {
      ...calibration, status,
      source: status === 'applied_prior' ? reference.source : null,
    },
  };
}

function estimate(input) {
  if (!isObject(input)) throw new Error('input must be an object');
  const {
    worker_slots: slots, worker_cap: cap = slots, requested_mode: requested = 'auto',
    requires_independent_review: explicitReview = false, minimum_saving_s: minimumSaving = 0,
  } = input;
  if (!Number.isSafeInteger(slots) || slots < 0 || !Number.isSafeInteger(cap) || cap < 0) {
    throw new Error('worker_slots and worker_cap must be non-negative integers');
  }
  if (!['auto', ...MODES].includes(requested) || typeof explicitReview !== 'boolean' || !nonnegative(minimumSaving)) {
    throw new Error('invalid requested_mode, requires_independent_review or minimum_saving_s');
  }
  if (Object.hasOwn(input, 'code_reviews')) throw new Error('unexpected code_reviews, use code_review');
  const reviewPlan = input.code_review === undefined ? null : planReview(input.code_review);
  const review = explicitReview || reviewPlan !== null;
  const reviewCost = reviewPlan || input.review_cost !== undefined ? reviewCosts(input.review_cost, reviewPlan) : null;
  const overheads = readOverheads(input.overheads, reviewCost);
  const tasks = readTasks(input.tasks);
  let order = topologicalOrder(tasks, compareId);
  const unknownTasks = order.filter(task => task.effort_s === null).map(task => task.id);
  if (!unknownTasks.length) {
    const tail = longestTail(order);
    order = topologicalOrder(tasks, (a, b) => tail.get(b.id) - tail.get(a.id) || compareId(a, b));
  }
  const workerLimit = Math.min(slots, cap);
  const parallelLimit = Math.min(workerLimit, order.filter(task => task.parallel_safe).length);
  const context = { order, unknownTasks, overheads, reviewCost };
  const solo = candidate(context, 'solo', 1, review ? 'independent_review_required' : null);
  const teamOne = candidate(context, 'team-one', 1, workerLimit < 1 ? 'no_worker_slot' : null);
  const many = [];
  for (let workers = 2; workers <= parallelLimit; workers += 1) {
    many.push(candidate(context, 'team-many', workers));
  }
  if (!many.length) {
    many.push(candidate(context, 'team-many', 2,
      workerLimit < 2 ? 'not_enough_worker_slots' : 'fewer_than_two_parallel_tasks'));
  }
  const candidates = [solo, teamOne, ...many];
  const noLaneLinks = order.length && !unknownTasks.length
    ? order.map(task => ({ task, after: task.deps }))
    : null;
  const request = { requested_mode: requested, requires_independent_review: review,
    worker_slots: slots, worker_cap: cap, minimum_saving_s: minimumSaving };
  const calibration = calibrate(input, tasks, review, reviewPlan);
  const comparisonInput = { ...input, evidence: calibration.evidence ?? input.evidence };
  const requirePlan = reviewPlan?.fresh_final_required || input.review_cost !== undefined;
  const tradeoff = review || input.preferences !== undefined || comparisonInput.evidence !== undefined
    ? choose(candidates, comparisonInput, request, requirePlan) : null;
  return {
    schema_version: 1,
    method: 'critical_path_priority_with_fixed_worker_lanes',
    decision_rule: review ? 'independent_review_defaults_to_one_worker_with_conservative_promotion'
      : tradeoff ? 'compare_feasible_modes_by_speed_or_paired_maintainability'
        : 'recommend_more_parallelism_only_when_worst_case_saving_exceeds_margin',
    request,
    ...(reviewPlan ? { review_plan: reviewPlan, review_cost: reviewCost } : {}),
    ...(calibration.calibration ? { calibration: calibration.calibration } : {}),
    tasks: order.map(({ successors, ...task }) => task),
    critical_path_s: noLaneLinks ? planBounds(noLaneLinks) : null,
    candidates,
    ...(tradeoff ?? { recommendation: recommend(candidates, requested, review, minimumSaving) }),
  };
}

function main(args) {
  if (args.length < 1 || args.length > 2) {
    console.error('Usage: node estimate-workload.cjs <input.json> [report.json]');
    return 2;
  }
  const [inputFile, outputFile] = args;
  try {
    if (outputFile && path.resolve(inputFile) === path.resolve(outputFile)) {
      throw new Error('input and report must use different paths');
    }
    const input = JSON.parse(fs.readFileSync(inputFile, 'utf8').replace(/^\uFEFF/, ''));
    const report = `${JSON.stringify(estimate(input), null, 2)}\n`;
    if (outputFile) fs.writeFileSync(outputFile, report, 'utf8');
    else process.stdout.write(report);
    return 0;
  } catch (error) {
    console.error(`Invalid workload estimate: ${error.message}`);
    return 1;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { estimate };
