'use strict';

// Only local trusted configuration can select a program. Findings are data, never commands.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { digest } = require('./review-snapshot.cjs');
const { projectProof, ensure: requireThat } = require('./project-proof.cjs');

const LEVELS = new Map([['data_loss','S1'], ['unavailable','S1'], ['wrong_result','S2'],
  ['cosmetic','S3'], ['none',null]]);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

// A conflict is never a suggestion. The gate checks continuity with earlier rounds.
function isAdvisory(issue) {
  if (issue.objections?.length) return false;
  if (issue.status === 'note') return issue.severity == null || issue.severity === 'S3';
  return issue.status === 'open' && issue.severity === 'S3';
}

function runner(spec) {
  const file = spec?.adapter ?? spec?.script;
  requireThat(typeof file === 'string' && path.isAbsolute(file)
    && !(Object.hasOwn(spec, 'adapter') && Object.hasOwn(spec, 'script'))
    && typeof spec.runtime === 'string' && path.isAbsolute(spec.runtime), 'trusted_verifier_required');
  const script = fs.realpathSync.native(file);
  requireThat(fs.statSync(script).isFile() && hash(fs.readFileSync(script)) === spec.sha256, 'verifier_drift');
  if (Object.hasOwn(spec, 'dependencies')) {
    requireThat(Array.isArray(spec.dependencies), 'invalid_dependencies');
    for (const dep of spec.dependencies) {
      requireThat(typeof dep?.path === 'string' && path.isAbsolute(dep.path)
        && fs.statSync(dep.path).isFile() && hash(fs.readFileSync(dep.path)) === dep.sha256,
      'dependency_drift');
    }
  }
  const timeout = spec.timeout_ms ?? 15000;
  requireThat(Number.isSafeInteger(timeout) && timeout > 0 && timeout <= 120000, 'invalid_timeout');
  const runtime = fs.realpathSync.native(spec.runtime);
  const python = /^python(?:[0-9.]+)?(?:\.exe)?$/i.test(path.basename(runtime));
  requireThat(python || /^node(?:\.exe)?$/i.test(path.basename(runtime)), 'unsupported_runtime');
  return { runtime, script, timeout, flags: python ? ['-I','-B','-X','utf8'] : [] };
}

function observe(spec, input, attempts, context) {
  const { runtime, script, timeout, flags } = runner(spec);
  const start = performance.now();
  const proc = spawnSync(runtime, [...flags, script], {
    input, cwd: context?.cwd ?? path.dirname(script), env: context?.env,
    shell: false, windowsHide: true, encoding: 'utf8',
    timeout, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024
  });
  const ms = Math.round(performance.now() - start);
  const record = { ms, exit: proc.status, stdout_sha256: hash(proc.stdout || ''),
    stderr_sha256: hash(proc.stderr || '') };
  if (context) Object.assign(record, context.label);
  attempts.push(record);
  requireThat(!proc.error && proc.status === 0, proc.error?.code || 'execution_failed');
  let result;
  try { result = JSON.parse(proc.stdout); } catch { throw new Error('invalid_output'); }
  const fields = context ? ['local', 'final'] : ['baseline','candidate','expected'];
  if (!result || !fields.every(k => Object.hasOwn(result, k))
      || !LEVELS.has(result.impact) || typeof result.evidence !== 'string' || !result.evidence.trim()) {
    throw new Error('incomplete_observation');
  }
  return result;
}

function reproduce(issue, snapshot, baseline, root, spec) {
  const { id, severity, probe } = issue;
  const version = snapshot.review_sha256;
  const trace = { id, review_sha256: version, issue_sha256: digest(issue), claimed: severity ?? null,
    verified_severity: null, confirmed: false, attempts: [] };
  try {
    requireThat(/^[0-9a-f]{64}$/.test(version), 'invalid_version');
    requireThat(issue.status === 'open', 'resolve_dispute');
    requireThat(['S1','S2'].includes(severity), severity === 'S3' ? 'non_blocking' : 'missing_severity');
    requireThat(probe && typeof probe.target === 'string' && probe.target.trim() &&
      Array.isArray(probe.args) && Object.keys(probe).every(k => ['args','target'].includes(k)), 'invalid_probe');
    const request = { id, review_sha256: version, root: fs.realpathSync.native(root),
      baseline: baseline ?? null, target: probe.target, args: probe.args };
    const input = JSON.stringify(request);
    requireThat(Buffer.byteLength(input) <= 65536, 'probe_too_large');
    trace.request_sha256 = digest(request);
    if (spec) trace.verifier_sha256 = digest(spec);
    const run = (data, context) => observe(spec, data, trace.attempts, context);
    if (spec?.adapter) runner(spec);
    for (let pass = 0; pass < 2; pass++) {
      const result = spec?.adapter ? projectProof(spec, request, snapshot, pass, run) : run(input);
      if (pass === 0) trace.observed = result;
      else requireThat(digest(trace.observed) === digest(result), 'inconsistent_reproduction');
    }
    runner(spec);
    const observation = trace.observed;
    if (spec.adapter) {
      const { control, baseline } = observation.details;
      requireThat(baseline.impact === 'none', 'pre_existing_or_wrong_baseline');
      requireThat([control.baseline, control.candidate].every(item => item.impact === 'none'
        && digest(item.final) === digest(control.expected)), 'control_failed');
    }
    requireThat(digest(observation.baseline) === digest(observation.expected), 'pre_existing_or_wrong_baseline');
    requireThat(digest(observation.candidate) !== digest(observation.expected), 'not_reproduced');
    trace.verified_severity = LEVELS.get(observation.impact);
    requireThat(trace.verified_severity, 'unproven_impact');
    requireThat(trace.verified_severity === severity, 'severity_mismatch');
    trace.confirmed = true;
    trace.reason = 'confirmed';
  } catch (error) {
    trace.reason = error.code ?? error.message;
  }
  return trace;
}

// Entries contain only replay data. Selection and custody belong to the trusted caller.
function candidate(trace, probe) {
  const source = { review_sha256: trace.review_sha256, issue_sha256: trace.issue_sha256 };
  const body = { id: 'regression:' + digest(probe), source, severity: trace.verified_severity, probe };
  return { ...body, sha256: digest(body) };
}

function selected(spec, round) {
  if (!spec || !Object.hasOwn(spec, 'regressions')) return [];
  const suite = spec.regressions;
  requireThat(Array.isArray(suite), 'invalid_regressions');
  const ids = new Set(round.findings.map(i => i.id));
  for (const item of suite) {
    const validHash = s => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
    requireThat(item && ['S1','S2'].includes(item.severity) && item.probe
      && validHash(item.source?.review_sha256) && validHash(item.source?.issue_sha256),
      'invalid_regression');
    const clean = candidate({ ...item.source, verified_severity: item.severity }, item.probe);
    requireThat(digest(item) === digest(clean), 'regression_drift');
    requireThat(!ids.has(item.id), 'duplicate_regression');
    ids.add(item.id);
  }
  return suite;
}

function verifyDefects(round, rules, root, spec, repairs = []) {
  const results = [], restored = [], advisories = [], exports = new Map();
  for (const issue of round.findings) {
    if (isAdvisory(issue)) {
      const { id, status, severity, evidence } = issue;
      advisories.push({ id, status, severity: severity ?? null, evidence, reason: 'non_blocking' });
      continue;
    }
    if (!['open','disputed'].includes(issue.status)) continue;
    const trace = reproduce(issue, round.snapshot, rules.baseline, root, spec);
    results.push(trace);
    if (trace.confirmed) {
      const entry = candidate(trace, issue.probe);
      exports.set(entry.id, entry);
    }
  }
  function recheck(prior, regression) {
    const trace = reproduce({ ...prior, status: 'open' }, round.snapshot, rules.baseline, root, spec);
    trace.recheck = true;
    if (regression) {
      trace.regression = true;
      trace.source = prior.source;
    }
    if (trace.reason === 'not_reproduced' && trace.observed.impact === 'none') restored.push(trace);
    else results.push(trace);
  }
  for (const prior of repairs) recheck(prior, false);
  let suite = [];
  try {
    suite = selected(spec, round);
  } catch (err) {
    results.push({ id: 'regression:config', review_sha256: round.snapshot.review_sha256,
      regression: true, confirmed: false, attempts: [], reason: err.message });
  }
  for (const prior of suite) recheck(prior, true);
  const unique = rows => [...new Set(rows.map(r => r.id))];
  return { results, restored, advisories, candidates: [...exports.values()],
    confirmed: unique(results.filter(r => r.confirmed)),
    pending: unique(results.filter(r => !r.confirmed)) };
}

module.exports = { isAdvisory, reproduce, verifyDefects };
