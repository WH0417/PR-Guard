#!/usr/bin/env node
'use strict';

const fs = require('node:fs');

const BASE_ROLES = new Set(['designer', 'allocator', 'worker', 'reviewer', 'adjuster']);
const ROLE_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function requireObject(value, fields, path) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${path} must be an object`);
  }
  for (const key of Object.keys(value)) {
    if (!fields.includes(key)) {
      throw new Error(`${path} has unknown field ${JSON.stringify(key)}`);
    }
  }
}

function requireText(value, path) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${path} must be a non-empty string`);
  }
}

function requireTextList(value, path) {
  if (!Array.isArray(value) || !value.length) {
    throw new Error(`${path} must be a non-empty array of strings`);
  }
  for (const [index, item] of value.entries()) {
    requireText(item, `${path}[${index}]`);
  }
}

function validate(config) {
  requireObject(config, ['schema_version', 'domain', 'roles'], 'configuration');
  if (config.schema_version !== 1) {
    throw new Error('schema_version must be the number 1');
  }
  requireText(config.domain, 'domain');
  if (!Array.isArray(config.roles) || !config.roles.length) {
    throw new Error('roles must be a non-empty array');
  }

  const ids = new Set();
  for (const [index, role] of config.roles.entries()) {
    const path = `roles[${index}]`;
    requireObject(role, ['id', 'base_role', 'title', 'strengths', 'deliverables', 'handoffs'], path);
    if (typeof role.id !== 'string' || !ROLE_ID.test(role.id)) {
      throw new Error(`${path}.id must use lowercase ASCII kebab-case`);
    }
    if (ids.has(role.id)) {
      throw new Error(`${path}.id duplicates ${JSON.stringify(role.id)}`);
    }
    ids.add(role.id);
    if (!BASE_ROLES.has(role.base_role)) {
      throw new Error(`${path}.base_role must be designer, allocator, worker, reviewer, or adjuster`);
    }
    requireText(role.title, `${path}.title`);
    requireTextList(role.strengths, `${path}.strengths`);
    requireTextList(role.deliverables, `${path}.deliverables`);
    if (!Array.isArray(role.handoffs)) {
      throw new Error(`${path}.handoffs must be an array`);
    }
  }

  for (const [index, role] of config.roles.entries()) {
    for (const [handoffIndex, handoff] of role.handoffs.entries()) {
      const path = `roles[${index}].handoffs[${handoffIndex}]`;
      requireObject(handoff, ['to', 'artifact'], path);
      requireText(handoff.to, `${path}.to`);
      if (handoff.to === role.id || !ids.has(handoff.to)) {
        throw new Error(`${path}.to must reference another role id in this configuration`);
      }
      requireText(handoff.artifact, `${path}.artifact`);
    }
  }
}

function main(args) {
  if (args.length !== 1) {
    console.error('Usage: node validate-roles.cjs <roles.json>');
    return 2;
  }

  const [file] = args;
  try {
    const contents = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const config = JSON.parse(contents);
    validate(config);
    console.log(`Valid role configuration: ${config.roles.length} role template(s).`);
    return 0;
  } catch (error) {
    console.error(`${file}: ${error.message}`);
    return 1;
  }
}

process.exitCode = main(process.argv.slice(2));
