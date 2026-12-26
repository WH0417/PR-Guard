'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {execFileSync}=require('node:child_process');
const entry=path.resolve(__dirname,'../.agents/skills/pr-review/scripts/review.cjs');
const {execute}=require(entry);

function fixture(t) {
  const parent=fs.realpathSync.native(os.tmpdir());
  const root=fs.mkdtempSync(path.join(parent,'pr-entry-'));
  t.after(()=>{
    assert.equal(fs.realpathSync.native(root),root);
    assert.equal(path.dirname(root),parent);
    fs.rmSync(root,{recursive:true,maxRetries:3});
  });
  const put=(f,v)=>fs.writeFileSync(path.join(root,f),v);
  const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
  git('init','-q','-b','main');
  git('config','user.name','Local review'); git('config','user.email','test@localhost');
  put('foo.py','n = 1\n');git('add','--','foo.py');git('commit','-qm','base');
  const head=git('rev-parse','HEAD');
  const set=(opts={})=>put('.git/pr-review.json',JSON.stringify({intent:'n changes',paths:['foo.py'],
    checks:[[process.execPath,'-e','process.exit(0)']],...opts}));
  set();put('foo.py','n = 2\n');
  const run=(action,...args)=>execute(root,path.join(root,'.git'),action,args);
  return {root,put,git,head,set,run};
}
test('real entry blocks unknown flags and untrusted proof programs before launch',async t=>{
  const f=fixture(t);
  await assert.rejects(f.run('start','--onyl'),/unknown option/);
  await assert.rejects(f.run('start','--discovery'),/requires --only/);
  await assert.rejects(f.run('sign','approve'),/unexpected arguments/);
  f.set({proof:['python',path.join(f.root,'foo.py')]});
  await assert.rejects(f.run('start','--native'),/outside candidate/);
  assert.equal(f.git('rev-parse','HEAD'),f.head);
});
test('failed automation prevents dispatch and commit',async t=>{
  const f=fixture(t);
  f.set({checks:[[process.execPath,'-e','process.exit(2)']]});
  const result=await f.run('start');
  assert.equal(result.status,'unverified');assert.equal(result.jobs,undefined);
  assert.equal(f.git('rev-parse','HEAD'),f.head);
});
test('high-risk plan dispatches independent seats and loses validity after drift',async t=>{
  const f=fixture(t);
  const start=()=>JSON.parse(execFileSync(process.execPath,[entry,'start',f.root,'--native','--only'],
    {encoding:'utf8',env:{...process.env,CODEX_THREAD_ID:'test-parent-no-receipts'}}));
  f.set({impacts:['permissions']});
  const first=start();
  assert.equal(first.jobs.length,3);
  assert.equal(new Set(first.jobs.map(x=>x.task)).size,3);
  assert.deepEqual(start().jobs,first.jobs);
  f.put('foo.py','n = 3\n');
  assert.equal(start().reason,'snapshot_or_policy_changed');
  assert.equal(f.git('rev-parse','HEAD'),f.head);
});
test('stored human decision cannot be supplied noninteractively',async t=>{
  const f=fixture(t);
  await assert.rejects(f.run('approve','bogus'),/missing task/);
  assert.equal(f.git('rev-parse','HEAD'),f.head);
});

// Only the receipt transport is simulated. The Git snapshots, vote checks,
// verifier subprocesses, round transitions and sign-off gate run normally.
function simulatedReview(t,severity){
  const f=fixture(t),host=require('../.agents/skills/pr-review/scripts/host.cjs');
  const old=process.env.CODEX_THREAD_ID;
  process.env.CODEX_THREAD_ID='test-parent';
  t.after(()=>{if(old===undefined)delete process.env.CODEX_THREAD_ID;else process.env.CODEX_THREAD_ID=old;});
  const issue={target:'n',args:[],kind:'regression',location:'foo.py:1',severity,evidence:'existing value lost'};
  const receipt=(_,job)=>{
    const packet=JSON.parse(fs.readFileSync(job.file,'utf8'));
    const answer={token:job.token,evidence:'fixture'};
    if(job.phase==='vote')answer.votes=packet.issues.map(({id})=>({id,vote:'yes',reason:'reproduced'}));
    else if(job.phase==='verify')Object.assign(answer,{verdict:'confirmed',severity:'S1'});
    else Object.assign(answer,{complete:true,findings:job.phase==='review'&&!packet.recheck?[issue]:[]});
    return {actor:job.task,started:job.issued,finished:job.issued+10,answer};
  };
  if(host.collectGroup)t.mock.method(host,'collectGroup',async (parent,jobs)=>jobs.map(job=>receipt(parent,job)));
  t.mock.method(host,'collect',receipt);
  const result=r=>JSON.parse(fs.readFileSync(path.join(r.output,'result.json'),'utf8'));
  return {...f,issue,result,next:()=>f.run('next')};
}
test('a reproduced S1 overrides the reported S2, survives repair and requires sign-off',async t=>{
  const f=simulatedReview(t,'S2');
  f.set({allowRepair:true,proof:[process.execPath,'-e',`
    const lost=require('node:fs').readFileSync('foo.py','utf8').trim()==='n = 2';
    console.log(JSON.stringify({control:true,value:!lost,expected:true,impact:lost?'data_loss':'none',evidence:'retention'}));
  `]});
  assert.equal((await f.run('start','--native')).jobs.length,2);
  assert.equal((await f.next()).status,'awaiting_vote');
  assert.equal((await f.next()).status,'awaiting_verify');
  const rejected=await f.next();
  assert.equal(rejected.status,'rejected');
  const first=f.result(rejected);
  assert.equal(first.originalRisk,'medium');
  assert.equal(first.risk,'high');
  assert.equal(first.approval,'required');
  assert.equal(first.riskUpgrade.reason,'data_loss');
  assert.equal(first.stages[0].findings[0].severity,'S1');
  assert.equal(first.stages[0].findings[0].reportedSeverity,'S2');
  f.put('foo.py','n = 3\n');
  assert.equal((await f.run('resume')).jobs.length,3);
  assert.equal((await f.next()).status,'awaiting_final');
  const verified=await f.next();
  assert.equal(verified.status,'awaiting_human');
  assert.ok(verified.approvalCode);
  assert.deepEqual(f.result(verified).riskUpgrade,first.riskUpgrade);
  assert.equal(f.git('rev-parse','HEAD'),f.head);
});
test('static S1 and unanimous votes cannot substitute for a trusted proof',async t=>{
  const f=simulatedReview(t,'S1');
  await f.run('start','--native');
  await f.next();await f.next();
  const r=f.result(await f.next());
  assert.equal(r.status,'unverified');
  assert.equal(r.risk,'medium');
  assert.equal(r.stages[0].findings[0].status,'pending');
  assert.equal(f.git('rev-parse','HEAD'),f.head);
});
test('discovery retains both original S1 leads without voting or technical clearance',async t=>{
  const f=simulatedReview(t,'S1');
  await f.run('start','--native','--only','--discovery');
  const r=f.result(await f.next());
  assert.equal(r.status,'discovery_only');
  assert.equal(r.technical,'not_evaluated');
  assert.equal(r.risk,'medium');
  assert.deepEqual(r.stages[0].leads,[f.issue,f.issue]);
  assert.deepEqual(r.stages[0].findings,[]);
  assert.equal(f.git('rev-parse','HEAD'),f.head);
});
