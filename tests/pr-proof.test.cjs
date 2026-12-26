'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { materialize, checks, prove } = require('../.agents/skills/pr-review/scripts/proof.cjs');

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const tmp = fs.mkdtempSync(path.join(parent, 'proof-test-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(tmp)), parent);
    fs.rmSync(tmp, { recursive: true, maxRetries: 3 });
  });
  const root = path.join(tmp, '中文 仓库');
  fs.mkdirSync(root);
  const git = (...args) => execFileSync('git', ['-c','core.autocrlf=false', ...args], {
    cwd: root, windowsHide: true, encoding: 'utf8', stdio: ['ignore','pipe','pipe']
  }).trim();
  git('init','-q');
  fs.mkdirSync(path.join(root, '样本'));
  fs.writeFileSync(path.join(root, '样本/原文.bin'), Buffer.from([0,255,13,10]));
  fs.writeFileSync(path.join(root, '.gitattributes'), '*.bin export-ignore -text\n');
  const version = n => {
    fs.writeFileSync(path.join(root, 'n'), String(n));
    git('add', '.');
    return git('write-tree');
  };
  const base = version(1), broken = version(0);
  fs.writeFileSync(path.join(root, 'n'), '999');
  const adapter = path.join(tmp, '独立 校验.cjs');
  fs.writeFileSync(adapter, [
    "const fs = require('node:fs'), input = JSON.parse(fs.readFileSync(0,'utf8'));",
    "const {target, args:[mode]} = input;",
    "if (target !== '读取' || Object.keys(input).length !== 2 || fs.existsSync('.git')) process.exit(2);",
    "if (fs.readFileSync('样本/原文.bin').toString('hex') !== '00ff0d0a') process.exit(3);",
    "fs.writeFileSync('marker', 'x', {flag:'wx'});",
    "let value = Number(fs.readFileSync('n','utf8'));",
    "if (mode === 'unstable' && !value) value = process.cwd();",
    "const impact = value === 1 ? 'none' : ['unstable','downgrade'].includes(mode) ? 'wrong_result' : mode;",
    "const startup = mode === 'downgrade' && !value ? 'blocked' : undefined;",
    "console.log(JSON.stringify({ value, expected:1, impact, startup, control: mode !== 'control', evidence:'回读文件' }));"
  ].join('\n'));
  const config = { proof: [process.execPath, adapter] };
  const issue = { kind:'regression', target:'读取', args:['wrong_result'], command:['never-run'] };
  const run = (mode, b = base, c = broken, kind = 'regression') =>
    prove(root, b, c, config, { ...issue, kind, args:[mode] });
  return { root, tmp, git, base, broken, config, run, issue };
}

test('raw object materialization preserves binary, UTF-8 and reviewed bytes and rejects links', t => {
  const { root, tmp, git, base } = fixture(t);
  const dest = path.join(tmp, 'export');
  materialize(root, base, dest);
  assert.equal(fs.readFileSync(path.join(dest, 'n'), 'utf8'), '1');
  assert.equal(fs.readFileSync(path.join(dest, '样本/原文.bin')).toString('hex'), '00ff0d0a');
  assert.throws(() => materialize(root, base, dest), /need_empty_directory/);
  git('update-index', '--add', '--cacheinfo', '120000,' + git('rev-parse', ':n') + ',link');
  assert.throws(() => materialize(root, git('write-tree'), path.join(tmp,'links')), /unsupported_tree_entry/);
});

test('checks run in disposable copies and preserve nonzero exits, missing checks and timeouts', t => {
  const { root, base } = fixture(t);
  const script = "require('fs').writeFileSync('fresh','',{flag:'wx'}); console.log(process.cwd())";
  const good = [process.execPath, '-e', script];
  const bad = [process.execPath, '-e', "console.error('失败'); process.exit(7)"];
  assert.equal(checks(root, base, { checks: [good] }).ok, true);
  const result = checks(root, base, { checks:[good,good,bad] });
  assert.equal(result.ok, false);
  assert.deepEqual(result.rows.map(r => r.exit), [0,0,7]);
  assert.match(result.rows[2].stderr, /失败/);
  assert.notEqual(result.rows[0].stdout, result.rows[1].stdout);
  assert.equal(fs.existsSync(result.rows[0].stdout.trim()), false);
  assert.equal(fs.existsSync(path.join(root, 'fresh')), false);
  assert.equal(checks(root, base, { checks: [] }).ok, false);
  assert.equal(checks(root, base, { checks:[good] }, Date.now()-1).rows[0].reason, 'deadline_exceeded');
  const hang = [process.execPath, '-e', 'setTimeout(()=>{},10000)'];
  assert.equal(checks(root, base, { checks:[hang], timeoutMs: 50 }).rows[0].reason, 'ETIMEDOUT');
});

test('four independent observations determine impact, restoration and history', t => {
  const { run, base, broken, root } = fixture(t);
  const regression = run('wrong_result');
  assert.equal(regression.status, 'confirmed', JSON.stringify(regression));
  assert.equal(regression.severity, 'S2');
  assert.equal(regression.attempts.length, 4);
  assert.equal(regression.candidate.value, 0);
  assert.equal(run('data_loss').severity, 'S1');
  assert.equal(run('wrong_result', base, base).status, 'cleared');
  const prior = run('wrong_result', broken, broken);
  assert.equal(prior.status, 'pending');
  assert.equal(prior.preexisting, true);
  assert.equal(run('unavailable', broken, broken, 'requirement').severity, 'S1');
  assert.equal(fs.existsSync(path.join(root,'marker')), false);
  assert.equal(fs.readFileSync(path.join(root,'n'),'utf8'), '999');
});

test('bad control, inconsistent impact, unstable results, invalid receipts or missing verifier stay pending', t => {
  const { run, root, base, broken, issue } = fixture(t);
  for (const [mode, reason] of [['control','control_failed'],['none','inconsistent_impact'],
    ['unstable','unstable_candidate'],['bad','incomplete_observation'],['downgrade','inconsistent_startup_impact']]) {
    const result = run(mode);
    assert.equal(result.status, 'pending');
    assert.equal(result.reason, reason);
    assert.equal(result.severity, null);
  }
  assert.equal(prove(root, base, broken, {}, issue).reason, 'missing_proof');
  const invalid = { proof:[process.execPath, '-e', "process.stdin.resume(); console.log('not json')"] };
  assert.equal(prove(root, base, broken, invalid, issue).reason, 'invalid_proof_output');
});
