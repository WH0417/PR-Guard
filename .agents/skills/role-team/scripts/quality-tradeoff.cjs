'use strict';

const QUALITY = { boundary: 50, performance: 20, readability: 15, maintainability: 15, overall: 100 };
const COSTS = ['total_s', 'output_tokens', 'total_tokens'];
const HARD_LIMITS = {
  total_s: ['unknown_delivery_time', 'delivery_time_limit'],
  output_tokens: ['unknown_output_tokens', 'output_token_limit'],
  input_tokens: ['unknown_input_tokens', 'input_token_limit'],
  total_tokens: ['unknown_total_tokens', 'total_token_limit'],
};
const LIMITS = [...Object.keys(HARD_LIMITS).map(key => `max_${key}`),
  'max_extra_s', 'max_extra_output_tokens', 'minimum_maintainability_gain'];

// The history records completed, same-condition runs. These are empirical bounds, not confidence intervals.
function bounds(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const base = sorted.length % 2 ? sorted[middle] : sorted[middle - 1] / 2 + sorted[middle] / 2;
  return { lo: sorted[0], base, hi: sorted.at(-1) };
}

function key({ mode, workers }) {
  return `${mode}:${workers}`;
}

function readEvidence(evidence) {
  const groups = new Map();
  if (evidence === undefined) return groups;
  if (typeof evidence?.source !== 'string' || !evidence.source.trim() || !Array.isArray(evidence.samples)) {
    throw new Error('evidence requires a source and a samples array');
  }
  for (const sample of evidence.samples) {
    const { mode, workers, block, quality } = sample ?? {};
    if (!['solo', 'team-one', 'team-many'].includes(mode)
        || !Number.isSafeInteger(workers) || (mode === 'team-many' ? workers < 2 : workers !== 1)
        || typeof block !== 'string' || !block || block.trim() !== block
        || !Number.isFinite(sample.total_s) || sample.total_s <= 0
        || !Number.isSafeInteger(sample.output_tokens) || sample.output_tokens < 0
        || !Number.isSafeInteger(sample.total_tokens) || sample.total_tokens < sample.output_tokens
        || !Object.entries(QUALITY).every(([metric, ceiling]) =>
          Number.isFinite(quality?.[metric]) && quality[metric] >= 0 && quality[metric] <= ceiling)) {
      throw new Error('invalid evidence sample: expected a block, exact mode and workers, costs, and all quality scores');
    }
    const id = key(sample);
    if (!groups.has(id)) groups.set(id, new Map());
    if (groups.get(id).has(block)) throw new Error(`duplicate evidence for ${id} in block ${block}`);
    groups.get(id).set(block, sample);
  }
  return groups;
}

function readPreferences(preferences = {}) {
  if (!preferences || typeof preferences !== 'object' || Array.isArray(preferences)
      || Object.keys(preferences).some(name => name !== 'priority' && !LIMITS.includes(name))) {
    throw new Error('invalid preferences fields');
  }
  const { priority = 'speed' } = preferences;
  if (!['speed', 'maintainability'].includes(priority)) throw new Error('invalid preferences.priority');
  for (const name of LIMITS) {
    const value = preferences[name];
    if (value !== undefined && (!Number.isFinite(value) || value < 0
        || (name.endsWith('_tokens') && !Number.isSafeInteger(value)))) {
      throw new Error(`invalid preferences.${name}`);
    }
  }
  if ((preferences.minimum_maintainability_gain ?? 0) > QUALITY.maintainability) {
    throw new Error('minimum_maintainability_gain is measured out of 15');
  }
  return { priority, max_extra_s: 0, max_extra_output_tokens: 0, minimum_maintainability_gain: 0, ...preferences };
}

function metrics(rows, cost, quality) {
  return {
    ...Object.fromEntries(COSTS.map(name => [name, bounds(rows.map(row => cost(row, name)))])),
    quality: Object.fromEntries(Object.keys(QUALITY).map(name =>
      [name, bounds(rows.map(row => quality(row, name)))])),
  };
}

function paired(groups, candidate, baseline) {
  const left = groups.get(key(candidate));
  const right = groups.get(key(baseline));
  if (!left || !right) return null;
  const blocks = [...left.keys()].filter(block => right.has(block)).sort();
  if (!blocks.length) return null;
  return {
    candidate: key(candidate), baseline: key(baseline), blocks,
    delta: metrics(blocks,
      (block, name) => left.get(block)[name] - right.get(block)[name],
      (block, name) => left.get(block).quality[name] - right.get(block).quality[name]),
  };
}

function applyLimits(candidate, preferences, group, requirePlan) {
  if (group) {
    const rows = [...group.values()];
    candidate.observed = { sample_count: rows.length, ...metrics(rows,
      (row, name) => row[name], (row, name) => row.quality[name]) };
    if (candidate.input_tokens !== undefined || preferences.max_input_tokens !== undefined) {
      candidate.observed.input_tokens = bounds(rows.map(row => row.total_tokens - row.output_tokens));
    }
  }
  if (!candidate.eligible) return;
  const observed = candidate.observed?.sample_count >= 2 ? candidate.observed : null;
  for (const [field, [unknown, exceeded]] of Object.entries(HARD_LIMITS)) {
    const limit = preferences[`max_${field}`];
    if (limit === undefined) continue;
    const planned = candidate[field]?.hi;
    const historical = observed?.[field]?.hi;
    if (planned > limit || historical > limit) candidate.reason = exceeded;
    else if (planned === undefined && (requirePlan || historical === undefined)) candidate.reason = unknown;
    if (candidate.reason) break;
  }
  if (candidate.reason) candidate.eligible = false;
}

function supportsParallelWork(candidate, oneWorker) {
  if (candidate.mode !== 'team-many') return true;
  const activeLanes = new Set(candidate.allocation?.filter(task => !task.exclusive && task.finish_s > task.start_s)
    .map(task => task.worker));
  return activeLanes.size === candidate.workers && candidate.implementation_s && oneWorker.implementation_s
    && candidate.implementation_s.base < oneWorker.implementation_s.base;
}

function faster(candidate, baseline, comparison, minimumSaving) {
  if (comparison?.blocks.length >= 2) return -comparison.delta.total_s.hi > minimumSaving;
  // An isolated or unmatched measurement is insufficient for a historical comparison.
  return candidate.total_s && baseline.total_s && baseline.total_s.lo - candidate.total_s.hi > minimumSaving;
}

function maintenanceDecision(comparison, preferences) {
  if (!comparison || comparison.blocks.length < 2) return 'need_two_matched_blocks';
  const { total_s: time, output_tokens: tokens, quality } = comparison.delta;
  if (quality.boundary.lo < 0) return 'boundary_regression';
  if (quality.maintainability.lo <= 0 || quality.maintainability.lo < preferences.minimum_maintainability_gain) {
    return 'maintainability_gain_not_repeated';
  }
  if (time.hi > preferences.max_extra_s) return 'additional_time_exceeds_allowance';
  if (tokens.hi > preferences.max_extra_output_tokens) return 'additional_output_tokens_exceed_allowance';
  return 'eligible_quality_tradeoff';
}

function reviewPromotion(option, baseline, comparison, preferences, minimumSaving) {
  const pairedEnough = comparison?.blocks.length >= 2;
  const historical = pairedEnough ? comparison.delta : null;
  const plannedTime = option.total_s && baseline.total_s ? option.total_s.hi - baseline.total_s.lo : null;
  const worstTime = historical && plannedTime !== null ? Math.max(historical.total_s.hi, plannedTime) : null;
  const plannedOutput = option.output_tokens && baseline.output_tokens
    ? option.output_tokens.hi - baseline.output_tokens.lo : null;
  const worstOutput = historical ? Math.max(historical.output_tokens.hi, plannedOutput ?? -Infinity) : null;
  const gain = historical?.quality.maintainability.lo ?? null;
  const boundary = historical?.quality.boundary.lo ?? null;
  const checks = {
    hard_limits: option.eligible,
    parallel_work: supportsParallelWork(option, baseline),
    matched_evidence: pairedEnough === true,
    additional_time: worstTime !== null && worstTime <= preferences.max_extra_s,
    additional_output_tokens: worstOutput !== null && worstOutput <= preferences.max_extra_output_tokens,
    maintainability: gain !== null && gain > 0 && gain >= preferences.minimum_maintainability_gain,
    boundary: boundary !== null && boundary >= 0,
    ...preferences.priority === 'speed' && { speed: worstTime !== null && -worstTime > minimumSaving },
  };
  return {
    option: key(option), baseline: key(baseline), qualified: Object.values(checks).every(Boolean),
    checks,
    planned_extra_s: plannedTime,
    observed_max_extra_s: historical?.total_s.hi ?? null,
    conservative_extra_s: worstTime,
    worst_extra_output_tokens: worstOutput,
    minimum_maintainability_gain: gain,
    minimum_boundary_delta: boundary,
    comparison,
  };
}

function chooseWithReview(candidates, groups, request, result) {
  const baseline = candidates.find(option => option.mode === 'team-one');
  const options = candidates.filter(option => option.mode === 'team-many').map(option => ({
    option, tradeoff: reviewPromotion(option, baseline, paired(groups, option, baseline),
      result.preferences, request.minimum_saving_s),
  }));
  result.review_baseline = key(baseline);
  result.tradeoffs = options.map(({ tradeoff }) => tradeoff);
  const pick = (option, reason) => ({ mode: option.mode, workers: option.workers, reason });
  const hold = reason => ({ mode: 'hold', workers: 0, reason });
  if (request.requested_mode === 'solo') return hold('independent_review_required');
  if (request.requested_mode === 'team-one') {
    return baseline.eligible ? pick(baseline, 'honor_requested_mode') : hold(baseline.reason);
  }
  const qualified = options.filter(({ tradeoff }) => tradeoff.qualified);
  qualified.sort((first, second) => {
    const a = first.tradeoff;
    const b = second.tradeoff;
    const byTime = a.conservative_extra_s - b.conservative_extra_s;
    const byGain = b.minimum_maintainability_gain - a.minimum_maintainability_gain;
    return (result.preferences.priority === 'speed' ? byTime || byGain : byGain || byTime)
      || first.option.workers - second.option.workers;
  });
  if (qualified.length) return pick(qualified[0].option, 'conservative_independent_review_tradeoff');
  if (request.requested_mode === 'team-many') return hold('independent_review_multi_worker_gate_not_met');
  return baseline.eligible ? pick(baseline, 'default_one_worker_for_independent_review')
    : hold(baseline.reason ?? 'no_feasible_independent_review_mode');
}

function choose(candidates, input, request, requirePlan = false) {
  const preferences = readPreferences(input.preferences);
  const groups = readEvidence(input.evidence);
  for (const option of candidates) applyLimits(option, preferences, groups.get(key(option)), requirePlan);

  const observed = candidates.filter(option => option.observed);
  const comparisons = observed.flatMap((candidate, index) =>
    observed.slice(0, index).map(baseline => paired(groups, candidate, baseline)).filter(Boolean));
  const evidenceSource = input.evidence?.source ?? null;
  const result = { preferences, evidence_source: evidenceSource, comparisons, tradeoffs: [] };
  if (request.requires_independent_review) {
    result.recommendation = chooseWithReview(candidates, groups, request, result);
    return result;
  }
  const oneWorker = candidates.find(option => option.mode === 'team-one');
  if (request.requested_mode === 'auto') {
    for (const option of candidates) {
      if (option.eligible && !supportsParallelWork(option, oneWorker)) {
        option.eligible = false;
        option.reason = 'no_modeled_parallel_overlap';
      }
    }
  }
  const eligible = candidates.filter(option => option.eligible);
  const pick = (option, reason) => ({ mode: option.mode, workers: option.workers, reason });
  if (request.requested_mode !== 'auto') {
    const forced = eligible.find(option => option.mode === request.requested_mode);
    const blocked = candidates.find(option => option.mode === request.requested_mode);
    result.recommendation = forced ? pick(forced, 'honor_requested_mode')
      : { mode: 'hold', workers: 0, reason: blocked.reason };
    return result;
  }
  if (!eligible.length) {
    result.recommendation = { mode: 'hold', workers: 0, reason: 'no_feasible_mode' };
    return result;
  }
  let baseline = eligible[0];
  for (const option of eligible) {
    if (option !== baseline && faster(option, baseline, paired(groups, option, baseline),
      request.minimum_saving_s)) baseline = option;
  }

  result.speed_baseline = pick(baseline, 'feasible_conservative_speed_baseline');
  let best = baseline;
  let bestGain = 0;
  for (const option of eligible.filter(item => item !== baseline)) {
    const comparison = paired(groups, option, baseline);
    const reason = maintenanceDecision(comparison, preferences);
    result.tradeoffs.push({ option: key(option), reason, comparison });
    if (preferences.priority === 'maintainability' && reason === 'eligible_quality_tradeoff'
        && comparison.delta.quality.maintainability.lo > bestGain) {
      best = option;
      bestGain = comparison.delta.quality.maintainability.lo;
    }
  }
  result.recommendation = pick(best, best !== baseline ? 'paired_maintainability_gain_within_allowances'
    : (preferences.priority === 'maintainability' ? 'no_quality_tradeoff_qualified' : 'prefer_delivery_speed'));
  return result;
}

module.exports = { choose };
