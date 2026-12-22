#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { planReview } = require('./review-policy.cjs');
const { isAdvisory, verifyDefects } = require('./verify-defects.cjs');
const { dispatchBriefs, verifyContexts } = require('./review-context.cjs');
const { createSnapshot, compareSnapshots, validateSnapshot, digest } = require('./review-snapshot.cjs');

const SHA256 = /^[0-9a-f]{64}$/;
const REVIEW_STATES = new Set(['pass', 'fail', 'unverified']);
const FINDING_STATES = new Set(['open', 'disputed', 'fixed', 'dismissed', 'note']);
const MAX_ROUNDS = 3;

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function hasText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function uniqueId(value, label) {
  check(hasText(value) && value === value.trim(), label + ' needs a nonempty trimmed id');
  return value;
}

function keyed(entries, field, label) {
  check(Array.isArray(entries), label + ' must be an array');
  const items = new Map();
  for (const entry of entries) {
    const id = uniqueId(entry?.[field], label + '.' + field);
    check(!items.has(id), 'duplicate ' + label + ': ' + id);
    items.set(id, entry);
  }
  return items;
}

function checkEvidence(entry, label) {
  check(REVIEW_STATES.has(entry.status), label + ' needs pass, fail or unverified');
  check(hasText(entry.evidence), label + ' needs evidence');
}

function verifyChecks(expected, checks, label) {
  const received = keyed(checks, 'id', label);
  for (const [id, entry] of received) {
    check(expected.has(id), 'unexpected check ' + id + ' in ' + label);
    checkEvidence(entry, id);
  }
  const failed = [], missing = [], unverified = [];
  for (const id of expected.keys()) {
    const entry = received.get(id);
    if (!entry) missing.push(id);
    else if (entry.status === 'fail') failed.push(id);
    else if (entry.status === 'unverified') unverified.push(id);
  }
  return { failed, missing, unverified };
}

// Legacy records never bound the wording of the checks or the contents of the inputs.
async function replayLegacy(rules, receipt, artifact) {
  check(rules.schema_version === undefined && receipt.schema_version === undefined,
    '--legacy accepts only original unversioned records');
  check(typeof rules.artifact_sha256 === 'string' && SHA256.test(rules.artifact_sha256)
    && rules.artifact_sha256 === receipt.artifact_sha256, 'legacy artifact digest mismatch');
  if (artifact) {
    const hash = createHash('sha256');
    for await (const chunk of fs.createReadStream(artifact)) hash.update(chunk);
    check(hash.digest('hex') === rules.artifact_sha256, 'actual artifact digest differs from requirements');
  }
  const expected = keyed(rules.checks, 'id', 'requirements');
  check(expected.size, 'at least one check is required');
  const result = verifyChecks(expected, receipt.checks, 'legacy receipt');
  const status = result.failed.length ? 'rejected'
    : result.missing.length || result.unverified.length ? 'unverified' : 'passed';
  return { status, ...result, historical_only: true, release_allowed: false };
}

function reviewRequirements(rules, snapshot) {
  check(['code', 'general'].includes(rules.kind), 'kind must be code or general');
  check((rules.kind === 'code') === Object.hasOwn(rules, 'code_review'),
    'code reviews require code_review, general reviews must omit it');
  check(!Object.hasOwn(rules, 'code_reviews'), 'unexpected code_reviews, use code_review');
  check(hasText(rules.intent), 'intent is required');
  check(Array.isArray(rules.authors) && rules.authors.length > 0, 'authors are required');
  const authors = new Set(rules.authors.map(id => uniqueId(id, 'author')));
  check(authors.size === rules.authors.length, 'duplicate author');
  const policy = rules.kind === 'general'
    ? { risk: 'general', reviewers: ['correctness'], human_required: false }
    : planReview(rules.code_review);
  const lanes = new Map(policy.reviewers.map(lane => [lane, new Map()]));
  const checks = keyed(rules.checks, 'id', 'requirements');
  const boundInputs = new Set([...rules.inputs, ...Object.keys(snapshot.inputs)]);
  for (const [id, item] of checks) {
    const lane = item.lane === undefined ? 'correctness' : item.lane;
    const finalOnly = lane === 'final' && policy.fresh_final_required && rules.schema_version === 3;
    check(lanes.has(lane) || finalOnly, 'unexpected review lane for ' + id);
    check(Array.isArray(item.inputs) && item.inputs.every(name => boundInputs.has(name)),
      'check ' + id + ' uses an input outside the snapshot');
    check(hasText(item.method) && hasText(item.pass_condition),
      'missing method or pass_condition for ' + id);
    if (!finalOnly) lanes.get(lane).set(id, item);
  }
  for (const [lane, items] of lanes) check(items.size, 'no acceptance checks for ' + lane);
  return { authors, policy, lanes, checks };
}

// Validate the actual coverage and assign each check before spending reviewer time.
function prepareReview(args) {
  const [file, root, previousFile] = checkArgs(args, '--plan rules.json root [previous-snapshot.json]');
  const previous = previousFile ? readJson(previousFile) : null;
  console.log(JSON.stringify(buildPlan(readJson(file), root, previous?.snapshot ?? previous), null, 2));
}

function buildPlan(rules, root, previous = null) {
  const snapshot = createSnapshot(rules, root);
  const { policy, lanes } = reviewRequirements(rules, snapshot);
  const comparison = compareSnapshots(previous, snapshot);
  const assignments = [...lanes].map(([lane, items]) => ({ lane, checks: [...items.keys()] }));
  const briefs = rules.schema_version === 3 ? dispatchBriefs(rules, snapshot, policy, comparison) : undefined;
  if (!briefs) delete policy.fresh_final_required;
  return { snapshot, comparison, review_plan: policy, assignments, briefs };
}

function checkVersion(entry, snapshot, label) {
  check(entry.review_sha256 === snapshot.review_sha256, label + ' does not match this review version');
}

function verifyReviews(round, requirements) {
  const { lanes, authors } = requirements;
  const actors = new Set(authors);
  const reviews = keyed(round.reviews, 'lane', 'reviews');
  const problems = { missing: [], failed: [], unverified: [] };
  for (const [lane, review] of reviews) {
    check(lanes.has(lane), 'unexpected review lane: ' + lane);
    const actor = uniqueId(review.actor, 'reviewer');
    check(!actors.has(actor), 'reviewers must be distinct from authors and each other');
    actors.add(actor);
    checkVersion(review, round.snapshot, lane);
    const results = verifyChecks(lanes.get(lane), review.checks, lane);
    for (const key of Object.keys(problems)) problems[key].push(...results[key]);
  }
  for (const lane of lanes.keys()) {
    if (!reviews.has(lane)) problems.missing.push('review:' + lane);
  }
  if (requirements.policy.risk !== 'general' || round.tests !== undefined) {
    if (!round.tests) problems.missing.push('tests');
    else {
      checkVersion(round.tests, round.snapshot, 'tests');
      checkEvidence(round.tests, 'tests');
      if (round.tests.status === 'fail') problems.failed.push('tests');
      if (round.tests.status === 'unverified') problems.unverified.push('tests');
    }
  }
  if (round.snapshot.schema_version === 3) {
    const final = round.final_review;
    if (final) {
      check(requirements.policy.fresh_final_required && final.lane === 'final', 'unexpected final review');
      check(!actors.has(uniqueId(final.actor, 'final reviewer')), 'final reviewer must be distinct');
      checkVersion(final, round.snapshot, 'final');
      const results = verifyChecks(requirements.checks, final.checks, 'final');
      for (const key of Object.keys(problems)) problems[key].push(...results[key].map(id => 'final:' + id));
    } else if (requirements.policy.fresh_final_required) problems.missing.push('review:final');
  }
  return problems;
}

function verifyFindings(rounds, authors, code) {
  let open = new Map();
  const recheck = new Map();
  for (const round of rounds) {
    const findings = keyed(round.findings, 'id', 'findings');
    const reviewers = keyed(round.reviews, 'lane', 'reviews');
    const actors = new Set(round.final_review ? [round.final_review.actor] : []);
    for (const review of reviewers.values()) {
      const actor = uniqueId(review.actor, 'reviewer');
      check(!actors.has(actor), 'duplicate reviewer');
      actors.add(actor);
      checkVersion(review, round.snapshot, review.lane);
    }
    if (round.tests) checkVersion(round.tests, round.snapshot, 'tests');
    const remaining = new Map();
    for (const [id, issue] of findings) {
      check(FINDING_STATES.has(issue.status) && hasText(issue.evidence), 'invalid finding: ' + id);
      const old = open.get(id);
      const advisory = code && isAdvisory(issue);
      check(!(old && (issue.status === 'note' || advisory)), 'unresolved finding downgraded: ' + id);
      if (code) {
        if (issue.objections !== undefined) {
          check(Array.isArray(issue.objections) && (!issue.objections.length || issue.status === 'disputed'
            || (old?.status === 'disputed' && issue.verification)), 'unresolved objections: ' + id);
        }
        check(issue.status !== 'note' || advisory, 'blocking severity cannot be a note: ' + id);
        if (advisory) continue;
        check(old || !['fixed','dismissed'].includes(issue.status), 'closure without previous finding: ' + id);
        if (issue.status === 'fixed') {
          // Even a later final round must still demonstrate that the original probes are fixed.
          for (const claim of old.probes.length ? old.probes : [old.last]) {
            recheck.set(digest([id,claim.probe ?? null]), { ...claim, id });
          }
        }
      }
      if ((old?.status === 'disputed' && issue.status !== 'disputed') ||
          (code && issue.status === 'dismissed')) {
        const verification = issue.verification;
        const actor = uniqueId(verification?.actor, 'verifier');
        check(!actors.has(actor) && !authors.has(actor) && !old.actors.has(actor),
          'dispute verifier must be independent');
        checkVersion(verification, round.snapshot, 'verification ' + id);
        check(hasText(verification.evidence), 'missing dispute evidence: ' + id);
      }
      if (issue.status === 'open' || issue.status === 'disputed') {
        const probes = [...(old?.probes ?? [])];
        // Preserve a blocking counterexample even if the first reviewer only reported S3.
        if (code) {
          const claims = [issue, ...(issue.objections ?? [])]
            .filter(claim => claim.severity !== 'S3' && claim.status !== 'note');
          if (claims.some(claim => claim.probe)) probes.push(...claims);
        }
        remaining.set(id, { status: issue.status, last: issue, probes,
          actors: new Set([...(old?.actors ?? []), ...actors]) });
      }
    }
    for (const id of open.keys()) check(findings.has(id), 'unresolved finding omitted: ' + id);
    open = remaining;
  }
  return { open: [...open.keys()], repairs: [...recheck.values()] };
}

async function evaluate(rules, receipt, root, approvalFile, historical, verifier) {
  const version = historical ? 2 : 3;
  check(rules.schema_version === version && receipt.schema_version === version,
    'release requires schema_version 3. Historical replay requires schema_version 2 with --replay-v2 or unversioned --legacy');
  const { rounds } = receipt;
  check(Array.isArray(rounds) && rounds.length >= 1 && rounds.length <= MAX_ROUNDS,
    'expected one to three review rounds');
  for (const round of rounds) validateSnapshot(round.snapshot);
  const current = rounds.at(-1);
  const actual = await createSnapshot(rules, root);
  checkVersion(current.snapshot, actual, 'frozen snapshot');
  const requirements = reviewRequirements(rules, actual);
  for (const prior of rounds.slice(0, -1)) {
    if (prior.snapshot.requirements_sha256 === actual.requirements_sha256) verifyReviews(prior, requirements);
  }
  const comparison = compareSnapshots(rounds.at(-2)?.snapshot ?? null, actual);
  const problems = verifyReviews(current, requirements);
  const code = !historical && rules.kind === 'code';
  const { open, repairs } = verifyFindings(rounds, requirements.authors, code);
  if (!historical) verifyContexts(rules, rounds);
  const result = {
    round: rounds.length, risk: requirements.policy.risk, review_sha256: actual.review_sha256,
    comparison, ...problems, open_findings: open, release_allowed: false,
  };
  let rejected = problems.failed.length || open.length;
  const replay = verifier && Object.hasOwn(verifier, 'regressions');
  if (code && (rejected || repairs.length || replay || current.findings.some(isAdvisory))) {
    // Never trust reviewer-provided execution records. A negative verdict is a hypothesis.
    result.defects = verifyDefects(current, rules, root, verifier, repairs);
    check(createSnapshot(rules, root).review_sha256 === actual.review_sha256, 'review changed during reproduction');
    rejected = result.defects.confirmed.length;
    if (!rejected && (problems.failed.length || open.length || result.defects.pending.length)) {
      result.status = 'unverified';
      result.next_action = rounds.length === MAX_ROUNDS ? 'escalate' : 'verify_counterexamples';
      return result;
    }
  }
  if (rejected || problems.missing.length || problems.unverified.length) {
    result.status = rejected ? 'rejected' : 'unverified';
    const needsFinal = !historical && requirements.policy.fresh_final_required && !current.final_review
      && !rejected && !problems.unverified.length
      && problems.missing.length === 1 && problems.missing[0] === 'review:final';
    result.next_action = needsFinal ? 'run_fresh_final'
      : rounds.length === MAX_ROUNDS ? 'escalate' : 'resolve_and_recheck';
    return result;
  }
  if (requirements.policy.human_required) {
    result.approval_sha256 = digest(receipt);
    if (!approvalFile) return { ...result, status: 'awaiting_human', next_action: 'request_confirmation' };
    const approval = readJson(approvalFile);
    check(approval.approval_sha256 === result.approval_sha256, 'human decision refers to a different review');
    check(hasText(approval.actor) && hasText(approval.evidence), 'missing human decision source');
    const decisionMaker = uniqueId(approval.actor, 'human approver');
    const isDecisionMaker = entry => entry?.actor === decisionMaker || entry?.context?.session_id === decisionMaker;
    check(!rounds.some(round => isDecisionMaker(round.final_review)
      || round.reviews.some(isDecisionMaker)
      || round.findings.some(issue => isDecisionMaker(issue.verification))),
      'a reviewer or dispute verifier cannot provide the human decision');
    check(['approve', 'reject'].includes(approval.decision), 'invalid human decision');
    if (approval.decision === 'reject') return { ...result, status: 'rejected', next_action: 'escalate' };
  } else {
    check(!approvalFile, 'unexpected human decision for this policy');
  }
  return { ...result, status: 'passed', release_allowed: true, next_action: 'deliver_locally' };
}

// Keep the reviewers' own version references. Never stamp an old result with a new hash.
function checkArgs(args, usage) {
  check([2, 3].includes(args.length), 'Usage: check-review.cjs ' + usage);
  return args;
}

function appendRound(args) {
  const [snapshotFile, roundFile, historyFile] = checkArgs(args, '--append snapshot.json round.json [previous-receipt.json]');
  const input = readJson(snapshotFile);
  const snapshot = validateSnapshot(input.snapshot ?? input);
  const round = readJson(roundFile);
  check(!Object.hasOwn(round, 'snapshot'), 'supply the snapshot separately');
  const version = snapshot.schema_version ?? 2;
  const history = historyFile ? readJson(historyFile) : { schema_version: version, rounds: [] };
  check([2, 3].includes(version) && history.schema_version === version
    && Array.isArray(history.rounds) && history.rounds.length < MAX_ROUNDS,
    'invalid history or review round limit reached');
  const rounds = [...history.rounds, { ...round, snapshot }];
  for (const item of rounds) validateSnapshot(item.snapshot);
  for (const review of keyed(round.reviews, 'lane', 'reviews').values()) checkVersion(review, snapshot, review.lane);
  if (round.tests) checkVersion(round.tests, snapshot, 'tests');
  if (round.final_review) checkVersion(round.final_review, snapshot, 'final');
  keyed(round.findings, 'id', 'findings');
  console.log(JSON.stringify({ schema_version: version, rounds }, null, 2));
}

async function main(args) {
  if (args[0] === '--plan') return prepareReview(args.slice(1));
  if (args[0] === '--append') return appendRound(args.slice(1));
  const legacy = args[0] === '--legacy';
  const historical = args[0] === '--replay-v2';
  if (legacy || historical) args.shift();
  const withVerifier = args.at(-2) === '--verifier';
  const verifier = withVerifier ? readJson(args.pop()) : undefined;
  if (withVerifier) args.pop();
  const [rulesFile, receiptFile, target, flag, approval] = args;
  const valid = legacy ? args.length === 2 || args.length === 3
    : args.length === 3 || (args.length === 5 && flag === '--approval');
  check(valid && (!withVerifier || (!historical && !legacy)), 'Usage: check-review.cjs rules.json receipt.json root [--approval decision.json] [--verifier trusted.json] or --legacy rules.json receipt.json [artifact]');
  const rules = readJson(rulesFile);
  const receipt = readJson(receiptFile);
  check(!rules.local_pr || historical, 'local Git PRs require local-pr.cjs verify with host evidence');
  const result = legacy ? await replayLegacy(rules, receipt, target)
    : await evaluate(rules, receipt, target, approval, historical, verifier);
  if (historical) Object.assign(result, { historical_only: true, release_allowed: false, next_action: 'historical_only' });
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.status === 'passed' ? 0 : 1;
}

module.exports = { evaluate, buildPlan };
if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error('Invalid review input: ' + error.message);
  process.exitCode = 2;
});
