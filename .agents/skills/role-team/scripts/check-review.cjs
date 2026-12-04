#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { createHash } = require('node:crypto');

const SHA256 = /^[0-9a-f]{64}$/;
const REVIEW_STATES = new Set(['pass', 'fail', 'unverified']);

function readRecord(file, label) {
  const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    throw new Error(`${label} must contain valid JSON`);
  }
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new Error(`${label} must be an object`);
  }
  if (typeof record.artifact_sha256 !== 'string' || !SHA256.test(record.artifact_sha256)) {
    throw new Error(`${label}.artifact_sha256 must be a lowercase SHA-256 digest`);
  }
  if (!Array.isArray(record.checks)) {
    throw new Error(`${label}.checks must be an array`);
  }

  const checks = new Map();
  for (const [index, entry] of record.checks.entries()) {
    const location = `${label}.checks[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${location} must be an object`);
    }
    if (typeof entry.id !== 'string' || !entry.id.trim() || entry.id.trim() !== entry.id) {
      throw new Error(`${location}.id must be a nonempty string with no surrounding whitespace`);
    }
    if (checks.has(entry.id)) {
      throw new Error(`${location}.id duplicates ${JSON.stringify(entry.id)}`);
    }
    checks.set(entry.id, entry);
  }
  return { artifactSha256: record.artifact_sha256, checks };
}

function checkReview(requirements, receipt) {
  if (requirements.checks.size === 0) {
    throw new Error('requirements.checks must contain at least one required check');
  }
  if (requirements.artifactSha256 !== receipt.artifactSha256) {
    throw new Error('receipt digest differs from the required artifact digest');
  }
  for (const [id, { status, evidence }] of receipt.checks) {
    if (!requirements.checks.has(id)) {
      throw new Error(`receipt contains unknown check ${JSON.stringify(id)}`);
    }
    if (!REVIEW_STATES.has(status)) {
      throw new Error(`receipt check ${JSON.stringify(id)} must have status pass, fail or unverified`);
    }
    if (typeof evidence !== 'string' || !evidence.trim()) {
      throw new Error(`receipt check ${JSON.stringify(id)} must include nonempty evidence text`);
    }
  }

  const failed = [];
  const unverified = [];
  const missing = [];
  for (const id of requirements.checks.keys()) {
    const check = receipt.checks.get(id);
    if (!check) {
      missing.push(id);
    } else if (check.status === 'fail') {
      failed.push(id);
    } else if (check.status === 'unverified') {
      unverified.push(id);
    }
  }
  let status = 'passed';
  if (failed.length) {
    status = 'rejected';
  } else if (unverified.length || missing.length) {
    status = 'unverified';
  }
  return { status, failed, unverified, missing };
}

async function main(args) {
  if (args.length !== 2 && args.length !== 3) {
    console.error('Usage: node check-review.cjs <requirements.json> <receipt.json> [artifact]');
    return 2;
  }
  const [requirementsPath, receiptPath, artifactPath] = args;
  try {
    const requirements = readRecord(requirementsPath, 'requirements');
    const receipt = readRecord(receiptPath, 'receipt');
    const result = checkReview(requirements, receipt);
    if (artifactPath !== undefined) {
      const hash = createHash('sha256');
      for await (const chunk of fs.createReadStream(artifactPath)) {
        hash.update(chunk);
      }
      if (hash.digest('hex') !== requirements.artifactSha256) {
        throw new Error('actual artifact digest differs from the required artifact digest');
      }
    }
    console.log(JSON.stringify(result, null, 2));
    return result.status === 'passed' ? 0 : 1;
  } catch (error) {
    console.error(`Invalid review input: ${error.message}`);
    return 2;
  }
}

main(process.argv.slice(2)).then(code => {
  process.exitCode = code;
});
