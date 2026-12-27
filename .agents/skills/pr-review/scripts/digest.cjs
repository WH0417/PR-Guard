#!/usr/bin/env node
'use strict';

const { createHash } = require('node:crypto');


// Preserve array order and the original spelling of strings, including file names.
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    const fields = Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key]));
    return '{' + fields.join(',') + '}';
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined || (typeof value === 'number' && !Number.isFinite(value))) {
    throw new Error('Expected a JSON value');
  }
  return encoded;
}

function digest(value) {
  return createHash('sha256').update(canonical(value)).digest('hex');
}
module.exports = digest;
