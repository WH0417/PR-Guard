'use strict';

// All dispatch records in this file are synthetic. No Codex session or remote Git service is used.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');
const scripts = path.resolve(__dirname, '../.agents/skills/role-team/scripts');
const cli = path.join(scripts, 'local-pr.cjs');
const { inspect, repository, read, write, runChecks } = require(path.join(scripts, 'pr-git.cjs'));

function setup(t, real) {
  const tmp = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(tmp, 'pr-check-'));
  let db;
  t.after(() => {
    if (db?.isOpen) db.close();
    assert.equal(fs.realpathSync(dir), dir);
    assert.equal(path.dirname(dir), tmp);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const root = path.join(dir, 'project');
  const home = path.join(dir, 'simulated-codex');
  const sessions = path.join(home, 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const env = { ...process.env, CODEX_HOME: home, CODEX_THREAD_ID: 'test-owner',
    GIT_CONFIG_GLOBAL: path.join(dir, 'no-global-config'), GIT_CONFIG_NOSYSTEM: '1' };
  function cmd(exe, args, pass = true, input) {
    const r = spawnSync(exe, args, { env, input, cwd: dir, windowsHide: true, encoding: 'utf8', timeout: 60000 });
    assert.ifError(r.error);
    assert.equal(r.status === 0, pass, [exe, ...args, r.stdout, r.stderr].join(' '));
    return (r.stdout || r.stderr).trim();
  }
  const git = (...args) => cmd('git', ['-C', root, ...args]);
  const file = name => path.join(root, name);
  const put = (name, text) => fs.writeFileSync(file(name), text);
  const invoke = (action, extra = [], pass = true, input) => {
    const raw = cmd(process.execPath, [cli, action, root, ...extra], pass, input);
    return JSON.parse(raw.split('\n').filter(line => !line.includes('ExperimentalWarning')).join('\n'));
  };
  if (real) {
    assert.equal(require('node:child_process').execFileSync('git', ['-C', real, 'rev-parse', 'main'],
      { encoding: 'utf8' }).trim(), 'cab64f8db43eeadf8270ed53cb0c4e56a2f7a318');
    cmd('git', ['clone', '--no-hardlinks', '--no-tags', '--', path.resolve(real), root]);
    git('branch', 'main', 'origin/main');
    git('remote', 'remove', 'origin');
    fs.copyFileSync(path.join(real, 'study.py'), file('study.py'));
    git('add', 'study.py');
  } else {
    cmd('git', ['init', '-b', 'main', root]);
    put('src.js', 'module.exports = 1;\n');
    put('old.txt', 'old');
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=offline@example.invalid', 'commit', '-m', 'base');
    git('switch', '-c', 'local-change');
    put('src.js', 'module.exports = 2;\n');
    git('add', 'src.js');
  }
  git('config', 'user.name', 'Local fixture');
  git('config', 'user.email', 'offline@example.invalid');
  const config = real ? read(path.join(real, '.git/role-team-pr.json')) : {
    base: 'main', intent: 'Change a constant', authors: ['author'],
    code_review: { scope: 'shared', rollback: 'easy', impacts: [], large: true },
    checks: [{ id: 'constant', method: 'read', pass_condition: 'two', inputs: [] }],
    automation: { lint: [process.execPath, '--check', 'src.js'],
      test: [process.execPath, '-e', "require('node:assert/strict').equal(require('./src.js'),2)"],
      build: { skip: 'plain JS' } },
  };
  const saveConfig = () => write(file('.git/role-team-pr.json'), config);
  saveConfig();
  db = new DatabaseSync(path.join(home, 'state_5.sqlite'));
  db.exec('CREATE TABLE threads(id TEXT, rollout_path TEXT, agent_path TEXT);' +
    'CREATE TABLE thread_spawn_edges(parent_thread_id TEXT,child_thread_id TEXT)');
  const parent = path.join(sessions, 'fixture-parent.jsonl');
  const insert = db.prepare('INSERT INTO threads VALUES(?,?,?)');
  insert.run(env.CODEX_THREAD_ID, parent, '/root');
  const event = (file, type, payload) => fs.appendFileSync(file, JSON.stringify({
    timestamp: new Date().toISOString(), type, payload,
  }) + '\n');
  event(parent, 'session_meta', { id: env.CODEX_THREAD_ID });
  // Offline parser fixtures, created in a temporary CODEX_HOME. They are never used for a live review.
  function record(run, lane, options = {}) {
    const { fork = 'none', inherited = false, wrong = false, failed = false, resume } = options;
    const dispatch = read(path.join(run, 'dispatch.json')).find(d => d.lane === lane &&
      d.mode === (resume ? 'incremental' : lane === 'final' ? 'fresh-final' : 'fresh'));
    const plan = read(path.join(run, 'plan.json'));
    const id = resume?.id ?? randomUUID();
    const actor = '/root/mock-' + id;
    const child = path.join(sessions, id + '.jsonl');
    const call_id = randomUUID();
    const message = dispatch.message + (wrong ? ' extra' : '');
    event(parent, 'response_item', { type: 'function_call', name: dispatch.action, call_id,
      arguments: JSON.stringify(resume ? { target: actor, message }
        : { task_name: actor.split('/').at(-1), fork_turns: fork, message }) });
    if (!resume) {
      insert.run(id, child, actor);
      db.prepare('INSERT INTO thread_spawn_edges VALUES (?,?)').run(env.CODEX_THREAD_ID, id);
      event(child, 'session_meta', { id, parent_thread_id: env.CODEX_THREAD_ID, agent_path: actor,
        forked_from_id: inherited ? env.CODEX_THREAD_ID : undefined });
    }
    event(parent, 'response_item', { type: 'function_call_output', call_id,
      output: resume ? 'sent' : JSON.stringify({ task_name: actor }) });
    const turn_id = randomUUID();
    event(child, 'event_msg', { type: 'task_started', turn_id });
    const answer = { review_sha256: plan.snapshot.review_sha256, findings: options.findings ?? [],
      ...(options.decision && {decision: options.decision}),
      checks: config.checks.filter(c => lane === 'final' || (c.lane ?? 'correctness') === lane)
        .map(c => ({ id: c.id, status: failed ? 'fail' : 'pass',
        evidence: 'SIMULATION ONLY, fixture for receipt parser' })) };
    if (lane === 'verification') Object.assign(answer, { issue_id: dispatch.issue_id, status: 'dismissed',
      evidence: 'offline test verification' });
    event(child, 'event_msg', { type: 'task_complete', turn_id, last_agent_message: JSON.stringify(answer) });
    return { id, actor, child };
  }
  const bind = (run, roles) => write(path.join(run, 'bindings.json'), roles);
  return { root, dir, file, put, git, cmd, config, saveConfig, record, bind, invoke };
}

test('scope includes the four sources, rename and deletion; partial staging blocks', t => {
  const f = setup(t);
  f.git('commit', '-m', 'change');
  f.git('mv', 'old.txt', 'new name.txt');
  f.put('src.js', 'module.exports=3;\n');
  f.put('中文.txt', 'test');
  const result = inspect(repository(f.root), f.config);
  assert.deepEqual(result.scope.committed, ['src.js']);
  assert.deepEqual(result.scope.staged, ['new name.txt', 'old.txt']);
  assert.deepEqual(result.scope.deleted, ['old.txt']);
  assert.deepEqual(result.scope.untracked, ['中文.txt']);
  assert.deepEqual(result.scope.working, ['src.js']);
  f.put('new name.txt', 'modified');
  assert.throws(() => inspect(repository(f.root), f.config), /partial staging/);
});

test('check failures, timeout and missing executable cannot pass', t => {
  const f = setup(t);
  f.config.automation.test = [process.execPath, '-e', 'process.exit(3)'];
  f.saveConfig();
  const fail = f.invoke('prepare', [], false);
  assert.equal(fail.status, 'unverified');
  assert.equal(fail.next_action, 'resolve_automation');
  const snap = read(path.join(fail.run, 'plan.json')).snapshot;
  f.config.automation.test = ['definitely-missing-program-719'];
  assert.equal(runChecks(f.root, f.config, snap, f.dir).status, 'unverified');
  f.config.timeout_ms = 30;
  f.config.automation.test = [process.execPath, '-e', 'setTimeout(()=>{},10000)'];
  assert.equal(runChecks(f.root, f.config, snap, f.dir).status, 'unverified');
});

test('unverified host, inherited conversation, extra prompt and stale test logs block', t => {
  const f = setup(t);
  const { run } = f.invoke('prepare');
  assert.match(f.invoke('verify', [run], false).reason, /bindings/);
  for (const [opts, expected] of [[{ fork: 'all' }, /inherited/], [{ inherited: true }, /inherited/],
    [{ wrong: true }, /dispatch/]]) {
    f.bind(run, { correctness: f.record(run, 'correctness', opts).actor });
    assert.match(f.invoke('verify', [run], false).reason, expected);
  }
  fs.appendFileSync(path.join(run, 'test.log'), 'edited');
  assert.match(f.invoke('verify', [run], false).reason, /log changed/);
});

test('Git verifies only confirmed blockers, with trusted program and real baseline', t => {
  const f = setup(t);
  const source = `
    const p = JSON.parse(require('node:fs').readFileSync(0,'utf8'));
    const old = require('node:child_process').execFileSync('git',
      ['-C',p.root,'show',p.baseline.merge_base+':src.js'],{encoding:'utf8'});
    const baseline = Number(old.match(/= (\\d+)/)[1]) + p.args[0];
    const candidate = require(require('node:path').join(p.root,'src.js')) + p.args[0];
    console.log(JSON.stringify({expected:4,baseline,candidate,impact:'wrong_result',evidence:'consumer result'}));
  `;
  const script=path.join(f.dir,'probe.cjs');
  fs.writeFileSync(script,source);
  f.config.defect_verifier={runtime:process.execPath,script,
    sha256:require('node:crypto').createHash('sha256').update(source).digest('hex')};
  f.saveConfig();
  const first=f.invoke('prepare').run;
  const issue={id:'D1',status:'open',probe:{target:'consumer',args:[3]},severity:'S2',evidence:'incompatible consumer'};
  const findings=[issue,{...issue,id:'D2',severity:'S1'},{...issue,id:'D3',probe:null}];
  f.bind(first,{correctness:f.record(first,'correctness',{failed:true,findings}).actor});
  const result=f.invoke('verify',[first],false);
  assert.equal(result.status,'rejected');
  assert.deepEqual(result.defects.confirmed,['D1']);
  assert.deepEqual(result.defects.pending,['D2','D3']);
  assert.equal(result.defects.results[0].observed.candidate,5);
  assert.equal(result.defects.results[0].attempts.length,2);
  assert.equal(result.release_allowed,false);
});

test('same direction can resume after a hold but a new final review remains mandatory', t => {
  const f = setup(t);
  const first = f.invoke('prepare').run;
  const original = f.record(first, 'correctness', { failed: true });
  f.bind(first, { correctness: original.actor });
  assert.equal(f.invoke('verify', [first], false).next_action, 'verify_counterexamples');
  f.put('src.js', 'module.exports = 2; // revised\n');
  f.git('add', 'src.js');
  const second = f.invoke('prepare', [first]).run;
  f.record(second, 'correctness', { resume: original });
  f.bind(second, { correctness: original.actor, resume: ['correctness'] });
  assert.equal(f.invoke('verify', [second], false).next_action, 'run_fresh_final');
  const final = f.record(second, 'final');
  f.bind(second, { correctness: original.actor, resume: ['correctness'], final: final.actor });
  assert.equal(f.invoke('verify', [second]).release_allowed, true);
});

test('host-linked verification closes a dispute in a separate fresh session', t => {
  const f = setup(t);
  const first = f.invoke('prepare').run;
  const original = f.record(first, 'correctness', { findings: [
    { id: 'F1', status: 'disputed', evidence: 'test dispute' }] });
  f.bind(first, { correctness: original.actor });
  assert.equal(f.invoke('verify', [first], false).next_action, 'verify_counterexamples');
  const second = f.invoke('prepare', [first]).run;
  f.record(second, 'correctness', { resume: original, findings: [
    { id: 'F1', status: 'dismissed', evidence: 'test counterexample' }] });
  const verifier = f.record(second, 'verification');
  const final = f.record(second, 'final');
  f.bind(second, { correctness: original.actor, resume: ['correctness'],
    verification: { F1: verifier.actor }, final: final.actor });
  assert.equal(f.invoke('verify', [second]).release_allowed, true);
});

test('host-linked specialist and final cannot replace human approval', t => {
  const f = setup(t);
  f.config.code_review.impacts = ['permissions'];
  f.config.checks.push({ id: 'rights', lane: 'security', method: 'review', pass_condition: 'unchanged', inputs: [] });
  f.saveConfig();
  const { run } = f.invoke('prepare');
  f.bind(run, { correctness: f.record(run, 'correctness').actor, security: f.record(run, 'security').actor,
    final: f.record(run, 'final').actor });
  const result = f.invoke('verify', [run], false);
  assert.equal(result.status, 'awaiting_human');
  assert.equal(result.release_allowed, false);
});

test('existing hooks are preserved and both switches default off', t => {
  const f = setup(t);
  assert.deepEqual(f.invoke('hooks', ['install']).changed, []);
  f.config.hooks = ['pre-commit', 'pre-push'];
  f.saveConfig();
  f.put('.git/hooks/pre-push', 'existing');
  assert.match(f.invoke('hooks', ['install'], false).reason, /preserved/);
  assert.equal(fs.existsSync(f.file('.git/hooks/pre-commit')), false);
  assert.deepEqual(f.invoke('hooks', ['remove']).changed, []);
  assert.equal(fs.readFileSync(f.file('.git/hooks/pre-push'), 'utf8'), 'existing');
});

test('offline simulated host, real Git commit and pre-push stdin, no remote', t => {
  const f = setup(t, process.env.ROLE_TEAM_TEST_TEMPLATE);
  f.config.hooks = ['pre-commit', 'pre-push'];
  f.saveConfig();
  assert.equal(f.invoke('hooks', ['install']).changed.length, 2);
  assert.equal(f.git('remote'), '');
  const commit = ['-C', f.root, 'commit', '-m', 'local test only'];
  assert.match(f.cmd('git', commit, false), /unverified/);
  function approveFixture() {
    const { run } = f.invoke('prepare');
    const initial = f.record(run, 'correctness');
    const final = f.record(run, 'final');
    f.bind(run, { correctness: initial.actor, final: final.actor });
    assert.equal(f.invoke('verify', [run]).release_allowed, true);
    return run;
  }
  const run = approveFixture();
  const name = process.env.ROLE_TEAM_TEST_TEMPLATE ? 'study.py' : 'src.js';
  const original = fs.readFileSync(f.file(name));
  fs.appendFileSync(f.file(name), '\n');
  assert.match(f.cmd('git', commit, false), /unverified/);
  fs.writeFileSync(f.file(name), original);
  f.cmd('git', commit);
  assert.match(f.invoke('verify', [run], false).reason, /changed/);
  const oid = f.git('rev-parse', 'HEAD');
  const line = 'refs/heads/test ' + oid + ' refs/heads/test ' + '0'.repeat(40) + '\n';
  f.invoke('hook', ['pre-push'], false, line);
  approveFixture();
  const stdin = path.join(f.dir, 'push-input.txt');
  const hook = ['-C', f.root, 'hook', 'run', '--to-stdin=' + stdin, 'pre-push'];
  fs.writeFileSync(stdin, line);
  assert.match(f.cmd('git', hook), /passed/);
  fs.writeFileSync(stdin, line.replace(oid, '1'.repeat(40)));
  assert.match(f.cmd('git', hook, false), /unreviewed ref/);
  assert.equal(f.invoke('hooks', ['remove']).changed.length, 2);
  assert.equal(f.git('remote'), '');
});


test('new HEAD requires a new signature, not a full restart unless the contract changes', t => {
  const f=setup(t);
  const one=f.invoke('prepare').run;
  const a=f.record(one,'correctness',{failed:true});
  f.bind(one,{correctness:a.actor});
  f.invoke('verify',[one],false);
  f.git('commit','-m','preserve reviewed scope');
  const two=f.invoke('prepare',[one]).run;
  const getPlan=run=>read(path.join(run,'plan.json'));
  const next=getPlan(two);
  assert.equal(next.comparison.scope,'incremental');
  assert.notEqual(getPlan(one).snapshot.review_sha256,next.snapshot.review_sha256);
  f.config.intent+='; new requirement';
  f.saveConfig();
  assert.equal(getPlan(f.invoke('prepare',[one]).run).comparison.scope,'full');
});

test('clean replacement and final see no earlier claim; issue-specific verifier can close it',t=>{
  const f=setup(t);
  f.config.objections=[{id:'Q09',evidence:'old disputed argument'}];
  f.saveConfig();
  const one=f.invoke('prepare').run;
  f.bind(one,{correctness:f.record(one,'correctness').actor});
  assert.equal(f.invoke('verify',[one],false).status,'unverified');
  const two=f.invoke('prepare',[one]).run;
  const b=read(path.join(two,'plan.json')).briefs;
  assert.ok(!JSON.stringify([b.initial,b.final]).includes('old disputed argument'));
  assert.equal(b.resume[0].brief.followups[0].id,'Q09');
  assert.equal(b.arbitrations[0].brief.followups[0].evidence,'old disputed argument');
  const fresh=f.record(two,'correctness'),arb=f.record(two,'verification');
  f.bind(two,{correctness:fresh.actor,verification:{Q09:arb.actor},final:f.record(two,'final').actor});
  assert.equal(f.invoke('verify',[two]).status,'passed');
});

test('final-only contracts are checked in full, previous final findings reach the responsible lane',t=>{
  const f=setup(t);
  f.config.checks.push({id:'E2E',lane:'final',inputs:[],method:'invoke consumer',pass_condition:'read value'});
  f.saveConfig();
  const one=f.invoke('prepare').run;
  const issue={id:'integration',status:'open',severity:'S2',probe:{target:'consumer',args:[1]},evidence:'consumer failed'};
  f.bind(one,{correctness:f.record(one,'correctness').actor,final:f.record(one,'final',{findings:[issue]}).actor});
  assert.equal(f.invoke('verify',[one],false).status,'unverified');
  const two=f.invoke('prepare',[one]).run;
  const b=read(path.join(two,'plan.json')).briefs;
  assert.deepEqual(b.resume[0].brief.followups[0].probe,issue.probe);
  assert.equal(b.final.brief.followups,undefined);
  assert.equal(b.initial[0].brief.checks.length,1);
  assert.equal(b.final.brief.checks.length,2);
  assert.equal(f.invoke('status',[two]).live,true);
});


test('an S3-only rejection remains an advisory, with its original intent and no rework task', t => {
  const f=setup(t);
  const first=f.invoke('prepare').run;
  const r=f.record(first,'correctness',{decision:'reject',findings:[
    {id:'hint',status:'open',severity:'S3',evidence:'punctuation only'}]});
  f.bind(first,{correctness:r.actor});
  assert.equal(f.invoke('verify',[first],false).next_action,'run_fresh_final');
  f.bind(first,{correctness:r.actor,final:f.record(first,'final').actor});
  const result=f.invoke('verify',[first]);
  assert.equal(result.status,'passed');
  assert.deepEqual(result.recommendations[0],{lane:'correctness',decision:'reject'});
  assert.deepEqual(result.priority.advice,['hint']);
  assert.deepEqual(f.invoke('status',[first]).tasks,[]);
  const next=f.invoke('prepare',[first]).run;
  assert.equal(read(path.join(next,'plan.json')).briefs.arbitrations.length,0);
});
