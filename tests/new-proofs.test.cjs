'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const scripts = path.resolve(__dirname, '../.agents/skills/role-team/scripts');
const { createSnapshot } = require(path.join(scripts, 'review-snapshot.cjs'));
const { reproduce, verifyDefects } = require(path.join(scripts, 'verify-defects.cjs'));

const js = {
  ext: 'cjs', runtime: process.execPath,
  project: `module.exports = n => {
    require('node:fs').writeFileSync('result', String(n), {flag:'wx'});
    return 'saved';
  };`,
  adapter: `
    const fs = require('node:fs'), p = JSON.parse(fs.readFileSync(0, 'utf8'));
    const [n] = p.args;
    if (p.root !== process.cwd() || fs.existsSync('.git')) process.exit(2);
    if (fs.readFileSync('中文 样本.bin').toString('hex') !== '00ff0d0a') process.exit(3);
    const local = require(p.root + '/save.cjs')(n);
    const final = Number(fs.readFileSync('result', 'utf8'));
    console.log(JSON.stringify({ legal: n >= 0, local, final,
      impact: final === n ? 'none' : 'wrong_result', evidence:'reopened result' }));
  `,
  broken: text => text.replace('String(n)', 'String(n === 2 ? 0 : n)')
};
const py = {
  ext: 'py',
  project: `from pathlib import Path
def save(n):
    with Path("result").open("x") as f:
        f.write(str(n))
    return "saved"
`,
  adapter: `import json, sys, runpy
from pathlib import Path
p = json.load(sys.stdin)
n, = p['args']
assert Path.cwd() == Path(p['root']) and sys.flags.isolated
local = runpy.run_path("save.py")['save'](n)
final = int(Path("result").read_text())
print(json.dumps(dict(legal=n >= 0, local=local, final=final,
    impact="none" if final == n else "wrong_result", evidence="reopened result")))
`,
  broken: text => text.replace('str(n)', 'str(0 if n == 2 else n)')
};

function fixture(t, lang = js) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parent, 'proof-test-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(dir)), parent);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const root = path.join(dir, 'repo');
  fs.mkdirSync(root);
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'core.autocrlf=false', ...args],
    { windowsHide: true, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim();
  const name = 'save.' + lang.ext;
  const put = text => fs.writeFileSync(path.join(root, name), text);
  git('init');
  put(lang.project);
  fs.writeFileSync(path.join(root, '中文 样本.bin'), Buffer.from([0, 255, 13, 10]));
  git('add', name, '中文 样本.bin');
  git('-c','user.name=Test','-c','user.email=offline@example.invalid','commit','-m','base');
  const baseline = { merge_base: git('rev-parse','HEAD') };
  put(lang.broken(lang.project));
  function pin(name, contents) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, contents);
    return { path: file, sha256: createHash('sha256').update(contents).digest('hex') };
  }
  const adapter = pin('adapter.' + lang.ext, lang.adapter);
  const runtime = lang.runtime ?? execFileSync('python', ['-I','-c','import sys; print(sys.executable)'],
    { windowsHide: true, encoding: 'utf8' }).trim();
  const probe = { target: 'report.save', args: [2] };
  const issue = { id: 'F1', status: 'open', severity: 'S2', probe };
  const spec = { runtime, adapter: adapter.path, sha256: adapter.sha256,
    dependencies: [pin('fixture.txt', 'approved')],
    cases: [{ ...probe, operation: ['保存报告', '重新读取文件'], expected: 2,
      control_args: [1], control_expected: 1 }] };
  const rules = { schema_version: 3, artifacts: [name], inputs: [], baseline };
  const snapshot = createSnapshot(rules, root);
  const run = () => reproduce(issue, snapshot, baseline, root, spec);
  return { root, issue, snapshot, spec, run, rules, put, pin };
}

for (const lang of [js, py]) test(lang.ext + ' compares real Git/worktree outputs and replays after a fix', t => {
  const f = fixture(t, lang);
  const trace = f.run();
  assert.equal(trace.reason, 'confirmed');
  assert.equal(trace.attempts.length, 8);
  const { baseline, candidate, control } = trace.observed.details;
  assert.deepEqual([baseline.local, candidate.local], ['saved', 'saved']);
  assert.deepEqual([baseline.final, candidate.final], [2, 0]);
  assert.deepEqual([control.baseline.final, control.candidate.final], [1, 1]);
  assert.equal(fs.existsSync(path.join(f.root, 'result')), false);
  f.put(lang.project);
  assert.equal(f.run().reason, 'candidate_drift');
  const fixed = { snapshot: createSnapshot(f.rules, f.root), findings: [] };
  const verdict = verifyDefects(fixed, f.rules, f.root, f.spec, [f.issue]);
  assert.equal(verdict.restored[0].observed.candidate, 2);
});

test('changes to intermediate responses alone cannot reject a valid final result', t => {
  const { root, put, rules, issue, spec } = fixture(t);
  put(js.project.replace("'saved'", "'ok'"));
  const result = reproduce(issue, createSnapshot(rules, root), rules.baseline, root, spec);
  assert.equal(result.reason, 'not_reproduced');
  assert.equal(result.observed.details.candidate.local, 'ok');
  assert.equal(result.observed.candidate, 2);
});

test('unknown probes, ambiguous adapters, invalid controls, timeouts and dependency drift cannot reject', t => {
  const { spec, run, issue, root } = fixture(t);
  const item = spec.cases[0];
  issue.probe.args = ['exec'];
  assert.equal(run().reason, 'unknown_or_duplicate_case');
  issue.probe.args = [2];
  spec.script = spec.adapter;
  assert.equal(run().reason, 'trusted_verifier_required');
  delete spec.script;
  const adapter = spec.adapter;
  spec.adapter = path.join(root, 'local.cjs');
  fs.copyFileSync(adapter, spec.adapter);
  assert.equal(run().reason, 'untrusted_worktree_program');
  spec.adapter = adapter;
  item.control_args = [2];
  assert.equal(run().reason, 'invalid_operation_or_control');
  item.control_args = [-1];
  assert.equal(run().reason, 'illegal_input');
  item.control_args = [1];
  item.control_expected = 9;
  assert.equal(run().reason, 'control_failed');
  spec.timeout_ms = 1;
  assert.equal(run().reason, 'ETIMEDOUT');
  fs.appendFileSync(spec.dependencies[0].path, 'changed');
  const result = run();
  assert.equal(result.reason, 'dependency_drift');
  assert.deepEqual(result.attempts, []);
});

test('separate evidence binds to the reviewed version and never overwrites a record', t => {
  const { issue, root, spec, rules, snapshot, put, pin } = fixture(t);
  const json = (name, value) => pin(name, JSON.stringify(value)).path;
  const original = { ...issue, status: 'disputed', review_sha256: snapshot.review_sha256 };
  const output = path.join(path.dirname(root), 'proof.json');
  const args = [path.join(scripts, 'project-proof.cjs'), json('trusted', spec), json('rules', rules),
    root, json('issue', original), output];
  const invoke = () => spawnSync(process.execPath, args, { windowsHide: true, encoding: 'utf8' });
  const first = invoke();
  assert.equal(first.status, 0, first.stdout + first.stderr);
  const proof = JSON.parse(fs.readFileSync(output, 'utf8'));
  assert.deepEqual(proof.original, original);
  assert.equal(proof.trace.confirmed, true);
  assert.match(invoke().stderr, /EEXIST/);
  put(js.project);
  assert.match(invoke().stderr, /stale_supplement/);
});
