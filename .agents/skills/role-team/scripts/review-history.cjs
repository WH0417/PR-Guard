#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ensure, read, repository } = require('./pr-git.cjs');
const { digest, validateSnapshot } = require('./review-snapshot.cjs');
const runName = /^\d{8}T\d{6}[+-]\d{4}_PR-[A-Za-z0-9_-]+$/;
const hasText = s => typeof s === 'string' && s.trim();
const history = repo => path.join(repo.meta, 'role-team-history');
const stamps = repo => path.join(repo.meta, 'role-team-pr');
const runDir = (repo, id) => path.join(repo.root, 'role-team-output', id, 'v001');
const validMs = n => Number.isSafeInteger(n) && n >= 0;

function local(file) {
  ensure(fs.realpathSync.native(file) === file, 'unexpected history link');
  return file;
}

function sample(repo, id, prepared = false) {
  ensure(runName.test(id), 'invalid run');
  const stamp = read(local(path.join(stamps(repo), id + '.json')));
  const get = name => read(local(path.join(runDir(repo, id), name + '.json')));
  const plan = get('plan'), rules = get('rules'), scope = get('scope');
  const s = validateSnapshot(plan.snapshot);
  ensure(stamp.plan === digest(plan) && s.requirements_sha256 === digest(rules) &&
    stamp.state === digest({ scope, version: s.review_sha256 }), 'changed plan, rules or scope');
  const key = s.artifact_sha256;
  const benchmark = digest([key, s.inputs_sha256, scope.baseline.merge_base, rules.intent, rules.checks]);
  const truthFile = path.join(history(repo), key + '.json');
  const scoreFile = path.join(history(repo), id + '.json');
  const truth = fs.existsSync(truthFile) ? read(local(truthFile)) : null;
  const info = { id, key, benchmark, truthFile, scoreFile, truth };
  if (prepared) return info;
  const receipt = get('receipt'), round = receipt.rounds.at(-1);
  ensure(stamp.receipt && digest(receipt) === digest(stamp.receipt) &&
    digest(round.snapshot) === digest(s), 'unsealed receipt');
  const result = stamp.result_sha256 ? get('result') : null;
  if (result) ensure(stamp.result_sha256 === digest(result) && result.review_sha256 === s.review_sha256,
    'changed result');
  return { ...info, round, result, stamp, policy: rules.code_review, risk: plan.review_plan.risk };
}

function validateCases(cases) {
  ensure(Array.isArray(cases) && cases.length && new Set(cases.map(c => c.id)).size === cases.length &&
    cases.every(c => hasText(c.id) && hasText(c.evidence)), 'each case needs a unique id and evidence');
}

function classify(row, input) {
  const { truth, benchmark, round, result } = row;
  ensure(result && truth?.benchmark === benchmark, 'requires sealed result and matching frozen benchmark');
  validateCases(input.matches);
  ensure(input.matches.length === truth.cases.length, 'incomplete matches');
  const used = new Set();
  const scores = { misses: [], false_positives: [], severity_errors: [], detected: [], clean: [], uncertain: [] };
  for (const { id, expected } of truth.cases) {
    const match = input.matches.find(c => c.id === id);
    ensure(match && Object.hasOwn(match, 'finding'), 'missing match or finding');
    if (match.finding === null) {
      const normal = result.status === 'unverified' ? 'uncertain' : 'clean';
      scores[expected === 'clean' ? normal : 'misses'].push(id);
      continue;
    }
    const issue = round.findings.find(f => f.id === match.finding);
    ensure(issue && !used.has(issue.id) && ['open','disputed','note'].includes(issue.status),
      'invalid or reused finding');
    used.add(issue.id);
    if (expected === 'clean') scores.false_positives.push(id);
    else {
      if (issue.severity !== expected) scores.severity_errors.push({ id, expected, claimed: issue.severity ?? null });
      const proven = result.defects?.results.some(t => t.id === issue.id && t.confirmed && !t.recheck);
      scores[expected === 'S3' || proven ? 'detected' : 'misses'].push(id);
    }
  }
  return scores;
}

function record(repo, action, run, source) {
  const dir = fs.realpathSync.native(run);
  const id = path.basename(path.dirname(dir));
  ensure(dir === runDir(repo, id), 'expected this repository’s PR version directory');
  const file = fs.realpathSync.native(source);
  ensure(path.dirname(file) === repo.meta, 'keep evaluation labels directly inside the Git directory');
  const input = read(file);
  const row = sample(repo, id, action === 'freeze');
  let destination, value;
  if (action === 'freeze') {
    validateCases(input.cases);
    ensure(['train','holdout'].includes(input.split) &&
      input.cases.every(c => ['S1','S2','S3','clean'].includes(c.expected)), 'invalid split or truth');
    destination = row.truthFile;
    value = { ...input, benchmark: row.benchmark };
  } else {
    classify(row, input);
    ensure(input.tokens === undefined || validMs(input.tokens), 'invalid total tokens');
    destination = row.scoreFile;
    value = { ...input, truth_sha256: digest(row.truth), result_sha256: row.stamp.result_sha256 };
  }
  fs.mkdirSync(history(repo), { recursive: true });
  local(history(repo));
  fs.writeFileSync(destination, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return { action, run: id, benchmark: row.benchmark };
}

function incident(row) {
  const { stamp, id, key, round, policy, risk, result, truth, scoreFile } = row;
  const { results = [], restored = [] } = result?.defects ?? {};
  const matching = truth?.benchmark === row.benchmark;
  const labels = fs.existsSync(scoreFile) ? read(local(scoreFile)) : null;
  if (labels) ensure(matching && labels.truth_sha256 === digest(truth) &&
    labels.result_sha256 === stamp.result_sha256, 'stale labels');
  const reviews = [...round.reviews, round.final_review, ...round.findings.map(f => f.verification)].filter(Boolean);
  const elapsed = Math.max(...reviews.map(r => r.context.finished_ms)) - stamp.ready_ms;
  const durations = rows => rows.every(validMs) ? rows.reduce((a, b) => a + b, 0) : null;
  const automation = round.tests.rows.filter(r => r.status !== 'skipped').map(r => r.elapsed_ms);
  const probes = [...results, ...restored].flatMap(t => t.attempts.map(a => a.ms));
  const states = status => round.findings.filter(f => f.status === status).map(f => f.id);
  const regressed = results.filter(t => t.regression && t.confirmed).map(t => t.id);
  const fixed = states('fixed').filter(name => restored.some(t => !t.regression && t.id === name)
    && !results.some(t => t.id === name));
  return { id, key, scope: policy.scope, risk, deep: !!policy.deep, ready_ms: stamp.ready_ms,
    status: result?.status ?? 'legacy_receipt_only', benchmark: matching ? truth.benchmark : null,
    confirmed: results.filter(t => t.confirmed && !t.recheck).map(t => t.id), fixed,
    disputed: states('disputed'), dismissed: states('dismissed'), regressed,
    pending: result?.defects?.pending ?? [], scores: labels ? classify(row, labels) : null,
    cost: { reviews: reviews.length, review_window_ms: validMs(elapsed) ? elapsed : null,
      automation_ms: durations(automation), probe_ms: result ? durations(probes) : null, tokens: labels?.tokens ?? null } };
}

function report(repo, split = 'train') {
  ensure(['train','holdout'].includes(split), 'unknown split');
  const rows = [], groups = new Map();
  let skipped = 0;
  const files = fs.existsSync(stamps(repo)) ? fs.readdirSync(local(stamps(repo))) : [];
  for (const file of files) {
    if (!file.endsWith('.json') || !runName.test(file.slice(0, -5))) continue;
    try {
      const row = sample(repo, file.slice(0, -5));
      if ((row.truth?.split ?? 'train') === split) rows.push(incident(row));
    } catch { skipped++; }
  }
  rows.sort((a, b) => a.ready_ms - b.ready_ms);
  for (const row of rows) {
    const name = [row.scope, row.risk, row.deep ? 'deep' : 'standard'].join('/');
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(row);
  }
  return { split, skipped, groups: Array.from(groups, ([name, series]) => {
    const sum = k => series.reduce((n, r) => n + (r[k] ?? r.scores?.[k] ?? []).length, 0);
    const counts = Object.fromEntries(['confirmed','fixed','disputed','dismissed','regressed','pending',
      'misses','false_positives','severity_errors','detected','clean','uncertain'].map(k => [k, sum(k)]));
    const cost_delta = Object.fromEntries(Object.keys(series[0].cost).map(k => {
      const first = series[0].cost[k], last = series.at(-1).cost[k];
      return [k, series.length > 1 && first !== null && last !== null ? last - first : null];
    }));
    const advice = [];
    if (split === 'train') {
      if (counts.misses || counts.regressed) advice.push('增加独立专项复核，并核对历史反例。');
      if (counts.false_positives) advice.push('给正常路径补充阴性对照。');
      if (counts.severity_errors) advice.push('按可复现的业务后果核定分级。');
    }
    return { name, samples: new Set(series.map(r => r.key)).size,
      scored_runs: series.filter(r => r.scores).length, counts, advice, cost_delta, series };
  }) };
}

function recommendation(repo, config) {
  if (config.history_auto_deep === true) {
    const rows = report(repo).groups.flatMap(g => g.series);
    const samples = new Set(rows.filter(r => r.scope === config.code_review.scope && !r.deep &&
      r.scores && (r.scores.misses.length || r.regressed.length)).map(r => r.key)).size;
    if (samples >= 2) return { deep: true, samples };
  }
  return { deep: false };
}

module.exports = { recommendation, report };
if (require.main === module) {
  const [action, root, param, source, ...extra] = process.argv.slice(2);
  try {
    ensure(root && !extra.length && (action === 'report' ? !source :
      ['freeze','score'].includes(action) && source), 'usage: report root [train|holdout] or freeze|score root run labels.json');
    const repo = repository(root);
    const data = action === 'report' ? report(repo, param) : record(repo, action, param, source);
    console.log(JSON.stringify(data, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
