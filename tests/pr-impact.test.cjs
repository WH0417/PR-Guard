'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { git, inspect } = require('../.agents/skills/role-team/scripts/pr-git.cjs');
const { detectTests, assess } = require('../.agents/skills/role-team/scripts/pr-impact.cjs');
const { planReview } = require('../.agents/skills/role-team/scripts/review-policy.cjs');

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-impact-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const put = (name, text) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  const config = { base: 'main', intent: 'export', authors: ['author'],
    code_review: { scope: 'isolated', impacts: [], rollback: 'easy' },
    checks: [{ id: 'export', inputs: [], method: 'compare', pass_condition: 'identical' }] };
  return { root, put, config };
}

test('removing protection, untracked destructive SQL and sensitive paths raise the floor', t => {
  const { root, put, config } = fixture(t);
  git(root, 'init', '-b', 'main');
  put('服务.py', 'check_permission(user)\nexport()\n');
  git(root, 'add', '.');
  git(root, '-c', 'user.name=Local', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-m', 'base');
  put('服务.py', 'export()\n');
  put('migrations/new.sql', 'DROP TABLE exports;');
  put('.github/workflows/publish.yml', 'on: push');
  config.code_review.deep = true;
  config.code_review.impacts.push('payments');
  config.checks.push({ ...config.checks[0], lane: 'impact', id: 'auto-security' });
  config.probe_contract = { target: 'export' };
  const { analysis, rules } = inspect({ root }, config);
  assert.equal(analysis.risk_floor, 'high');
  assert.deepEqual(rules.code_review.impacts, ['payments', 'data_loss', 'migration', 'permissions', 'release']);
  assert.equal(rules.code_review.rollback, 'hard');
  assert.ok(analysis.signals.some(s => s.file === '服务.py' && s.trigger === 'diff'));
  assert.deepEqual(rules.local_pr.probe_contract, config.probe_contract);
  assert.deepEqual(rules.checks.map(c => c.lane), [undefined, 'security', 'security']);
  assert.equal(new Set(rules.checks.map(c => c.id)).size, 3);
  assert.equal(config.checks[1].lane, 'impact');
  assert.equal(planReview(rules.code_review).human_required, true);
});

test('reverse imports include indirect and cyclic callers, with no context-line risk leakage', t => {
  const { root, put, config } = fixture(t);
  const files = { 'pkg/reader.py': 'from . import report', 'main.py': 'from pkg.reader import run',
    'ui.js': "import './api'", 'api.js': "require('./ui'); require('./model.js')",
    'model.js': 'module.exports = 2' };
  for (const entry of Object.entries(files)) put(...entry);
  const index = Object.keys(files).map(f => '100644 hash 0\t' + f + '\0').join('');
  const patch = 'diff --git a/model.js b/model.js\n--- a/model.js\n+++ b/model.js\n@@ -1,2 +1,2 @@\n verifyToken()\n-1\n+2';
  const { analysis, code_review } = assess(root, config, ['pkg/report.py', 'model.js'],
    { untracked: [], deleted: ['pkg/report.py'] }, patch, index, { deep: false });
  assert.equal(analysis.risk_floor, 'medium');
  assert.equal(code_review.scope, 'shared');
  assert.deepEqual(analysis.outside_diff, ['api.js', 'main.py', 'pkg/reader.py', 'ui.js']);
  assert.match(analysis.warnings.join(' '), /incremental/);
});

test('ordinary CSV edits preserve policy, optional history can only add a specialist', t => {
  const { root, put, config } = fixture(t);
  const name = 'report.py';
  put(name, 'import csv\ncsv.writer(stream).writerows(rows)\n');
  const analyze = (deep = false) => assess(root, config, [name], { untracked: [name], deleted: [] },
    '', '', { deep, samples: 2 });
  assert.equal(analyze().checks.length, 1);
  assert.equal(analyze(true).checks[1].lane, 'impact');
  Object.assign(config.code_review, { scope: 'shared', large: true, deep: true });
  const review = analyze();
  assert.deepEqual(review.code_review, config.code_review);
  assert.equal(review.analysis.effective_risk, 'medium');
  config.code_review.rollback = 'hard';
  assert.equal(analyze().analysis.effective_risk, 'high');
  config.code_review.impacts = ['misspelled'];
  assert.throws(analyze, /code_review/);
});

test('sensitive callers in a Python src layout do not link to same-name JS modules', t => {
  const { root, put, config } = fixture(t);
  put('src/util.py', 'def encode(x): return x');
  put('src/util.js', 'export const encode = x => x');
  put('auth.py', 'from util import encode');
  const run = name => assess(root, config, [name], { untracked: [name], deleted: [] }, '',
    '100644 hash 0\tauth.py\0', { deep: false });
  assert.equal(run('src/util.js').analysis.risk_floor, 'low');
  const python = run('src/util.py');
  assert.deepEqual(python.analysis.outside_diff, ['auth.py']);
  assert.equal(python.analysis.risk_floor, 'high');
  assert.equal(python.checks[1].lane, 'security');
});

test('test discovery reads metadata only and never copies project command text', t => {
  const { root, put } = fixture(t);
  put('package.json', JSON.stringify({ scripts: { test: 'node --test && echo unsafe > marker' },
    devDependencies: { vitest: '1' } }));
  put('tests/test_report.py', 'import unittest');
  put('tests/a.test.cjs', "require('node:fs').writeFileSync('marker','unsafe');require('node:test')");
  put('pyproject.toml', '[tool.pytest.ini_options]');
  const tests = detectTests(root);
  assert.deepEqual(tests.map(t => t.framework).sort(), ['node:test', 'pytest', 'unittest', 'vitest']);
  assert.ok(!JSON.stringify(tests).includes('unsafe'));
  assert.equal(fs.existsSync(path.join(root, 'marker')), false);
});
