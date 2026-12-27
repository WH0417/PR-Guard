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
  const state=()=>JSON.parse(fs.readFileSync(path.join(root,'.git/pr-review-state/current.json'),'utf8'));
  return {root,put,git,head,set,run,state};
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
  let firstVersion;
  const receipt=(_,job)=>{
    const packet=JSON.parse(fs.readFileSync(job.file,'utf8'));
    if(job.phase==='review')firstVersion??=packet.version;
    const answer={token:job.token,evidence:'fixture'};
    if(job.phase==='vote')answer.votes=packet.issues.map(({id})=>({id,vote:'yes',reason:'reproduced'}));
    else if(job.phase==='verify')Object.assign(answer,{verdict:'confirmed',severity:'S1'});
    else Object.assign(answer,{complete:true,findings:job.phase==='review'&&packet.version===firstVersion?[issue]:[]});
    return {actor:job.task,started:job.issued,finished:job.issued+10,answer};
  };
  if(host.collectGroup)t.mock.method(host,'collectGroup',async (parent,jobs)=>jobs.map(job=>receipt(parent,job)));
  t.mock.method(host,'collect',receipt);
  const result=r=>JSON.parse(fs.readFileSync(path.join(r.output,'result.json'),'utf8'));
  return {...f,issue,result,next:()=>f.run('next')};
}
const verifier=(impact='data_loss')=>[process.execPath,'-e',`
  const n=require('node:fs').readFileSync('foo.py','utf8').trim();
  const lost=n==='n = 2'||n==='n = 4';
  console.log(JSON.stringify({control:true,value:!lost,expected:true,impact:lost?'${impact}':'none',evidence:'retention'}));
`];
const check=exit=>[process.execPath,'-e','process.exit('+exit+')'];
test('audit final is only available in full read-only mode',async t=>{
  const f=fixture(t);
  await assert.rejects(f.run('start','--audit-final'),/requires --only/);
  await assert.rejects(f.run('start','--only','--audit-final','--discovery'),/without --discovery/);
  f.set({routeProof:true});
  await assert.rejects(f.run('start','--only'),/absolute proof/);
});
test('audit final retains confirmed blockers, fresh seat sees no earlier answer, never fixes or commits',async t=>{
  const f=simulatedReview(t,'S1');
  f.set({allowRepair:true,proof:verifier()});
  await f.run('start','--only','--native','--audit-final');
  assert.equal((await f.next()).status,'awaiting_vote');
  const audit=await f.next();
  assert.equal(audit.status,'awaiting_final');
  assert.equal(f.state().technical,'rejected');
  const job=JSON.parse(fs.readFileSync(f.state().jobs[0].file,'utf8'));
  assert(!job.issues&&!job.recheck&&!JSON.stringify(job).includes(f.issue.evidence));
  const result=f.result(await f.next());
  assert.equal(result.technical,'rejected');
  assert.equal(result.status,'rejected');
  assert.equal(result.stages[0].findings[0].yes,3);
  assert.deepEqual(result.stages[0].groups.map(g=>g.phase),['review','vote','final']);
  assert.equal(f.git('rev-parse','HEAD'),f.head);
  assert.equal(fs.readFileSync(path.join(f.root,'foo.py'),'utf8'),'n = 2\n');
});
test('trusted measurements available to voters only, replay not repeated for three votes',async t=>{
  const f=simulatedReview(t,'S1');
  f.set({proof:verifier(),shareProofFacts:true});
  await f.run('start','--only','--native','--audit-final');
  const material=()=>f.state().jobs.map(j=>JSON.parse(fs.readFileSync(j.file,'utf8')));
  for(const p of material()) assert(!p.measurements);
  await f.next();
  const proof=f.state().rounds[0].awaitingProof[0];
  assert.equal(proof.attempts.length,4);
  for(const p of material()){
    assert.deepEqual(p.measurements,[[p.issues[0].id,'retention','retention']]);
    assert(!p.proof&&!p.decisions&&!p.ballots);
  }
  assert.equal((await f.next()).status,'awaiting_final');
  assert.deepEqual(f.state().rounds[0].decisions[0].proof,proof);
  assert(!material()[0].measurements&&!material()[0].issues);
  assert.equal((await f.next()).status,'rejected');
});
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
test('S1, old examples and the deadline survive a failed check between repairs',async t=>{
  const f=simulatedReview(t,'S1');
  f.set({allowRepair:true,proof:verifier(),checks:[[process.execPath,'-e',`
    if(require('node:fs').readFileSync('foo.py','utf8').trim()==='n = 3')process.exit(1)
  `]]});
  await f.run('start','--native');await f.next();
  const rejected=f.result(await f.next()),{until}=f.state();
  assert.equal(rejected.status,'rejected');
  f.put('foo.py','n = 3\n');
  const failed=await f.run('resume');
  assert.equal(failed.reason,'required_checks_failed');
  assert.equal(failed.round,2);
  f.put('foo.py','n = 5\n');
  const repaired=await f.run('start','--native');
  assert.equal(repaired.jobs.length,3);
  assert.equal(repaired.round,3);
  assert.equal(f.state().until,until);
  assert.equal((await f.next()).status,'awaiting_final');
  const result=f.result(await f.next());
  assert.equal(result.status,'awaiting_human');
  assert.equal(result.id,rejected.id);
  assert.deepEqual(result.riskUpgrade,rejected.riskUpgrade);
  assert.deepEqual(result.stages[2].replayed,['cleared']);
  assert.equal(f.git('rev-parse','HEAD'),f.head);
});
test('missing proof can be supplied on the same tree but a missed finding still needs votes',async t=>{
  const f=simulatedReview(t,'S1');
  await f.run('start','--native');await f.next();await f.next();
  const pending=await f.next();
  assert.equal(pending.status,'unverified');
  assert.deepEqual(await f.run('start','--native'),pending);
  f.set({proof:verifier(),allowRepair:true});
  await assert.rejects(f.run('start','--native'),/changed contract/);
  f.set({proof:verifier()});
  await assert.rejects(f.run('start','--native','--only'),/different active mode/);
  const fresh=await f.run('start','--native');
  assert.notEqual(fresh.version,pending.version);
  assert.equal(fresh.round,2);
  assert.equal((await f.next()).status,'awaiting_vote');
  const rejected=f.result(await f.next());
  assert.equal(rejected.status,'rejected');
  assert.equal(rejected.approval,'required');
  assert.equal(rejected.riskUpgrade.reason,'data_loss');
  assert.equal(f.git('rev-parse','HEAD'),f.head);
});
test('only failed check slots can change for one same-tree retry, without lowering risk',async t=>{
  const f=simulatedReview(t,'S1');
  const opts={impacts:['permissions'],checks:[check(0),check(2)]};
  f.set(opts);
  const old=await f.run('start','--native');
  assert.equal(old.status,'unverified');
  f.set({checks:[check(0),check(0)]});
  await assert.rejects(f.run('resume'),/changed contract/);
  f.set({...opts,checks:[check(0)]});
  await assert.rejects(f.run('resume'),/changed contract/);
  f.set({...opts,checks:[[process.execPath,'-e','void 0'],check(0)]});
  await assert.rejects(f.run('resume'),/changed contract/);
  f.set({...opts,checks:[check(0),check(0)]});
  const fresh=await f.run('start','--native');
  assert.equal(fresh.jobs.length,3);
  assert.equal(fresh.round,2);
  assert.notEqual(fresh.version,old.version);
  assert.equal(f.state().approval,'required');
});
test('changing a failing command again cannot buy retries or bypass the round limit',async t=>{
  const f=simulatedReview(t,'S1');
  f.set({checks:[check(2)]});
  await f.run('start','--native');
  f.set({checks:[check(3)]});
  assert.equal((await f.run('resume')).round,2);
  f.set({checks:[check(4)]});
  await assert.rejects(f.run('resume'),/changed contract/);
  f.set({checks:[check(3)]});
  f.put('foo.py','n = 3\n');
  assert.equal((await f.run('start','--native')).round,3);
  f.put('foo.py','n = 5\n');
  assert.equal((await f.run('start','--native')).reason,'round_limit');
  assert.equal((await f.run('start','--native')).status,'stopped');
});
test('stopped S1 requires explicit restart on an unseen tree with all old safeguards',async t=>{
  const f=simulatedReview(t,'S1');
  f.set({allowRepair:true,proof:verifier()});
  await f.run('start','--native');await f.next();
  const rejected=f.result(await f.next());
  f.put('foo.py','n = 4\n');
  await f.run('resume');
  assert.equal((await f.next()).reason,'no_progress');
  await assert.rejects(f.run('start','--native','--restart'),/new candidate/);
  f.put('foo.py','n = 5\n');
  assert.equal((await f.run('start','--native')).status,'stopped');
  process.env.CODEX_THREAD_ID='other-parent';
  await assert.rejects(f.run('start','--native','--restart'),/different active mode or parent/);
  process.env.CODEX_THREAD_ID='test-parent';
  const fresh=await f.run('start','--native','--restart');
  assert.equal(fresh.round,1);
  assert.equal(fresh.jobs.length,3);
  assert.equal((await f.next()).status,'awaiting_final');
  const result=f.result(await f.next());
  assert.notEqual(result.id,rejected.id);
  assert.equal(result.status,'awaiting_human');
  assert.deepEqual(result.riskUpgrade,rejected.riskUpgrade);
  assert.deepEqual(result.stages[0].replayed,['cleared']);
  assert.equal(f.git('rev-parse','HEAD'),f.head);
});
test('staged changes go back to the developer before automatic repair is dispatched',async t=>{
  const f=simulatedReview(t,'S2');
  f.set({allowRepair:true,proof:verifier('wrong_result')});
  f.git('add','--','foo.py');
  const index=()=>fs.readFileSync(path.join(f.root,'.git/index')),before=index();
  await f.run('start','--native');await f.next();
  const rejected=await f.next();
  assert.equal(rejected.status,'rejected');
  assert.equal(rejected.reason,'staged_changes_repair_required');
  assert.equal(rejected.jobs,undefined);
  assert.equal(f.state().rounds[0].scratch,undefined);
  assert.deepEqual(index(),before);
  assert.equal(fs.readFileSync(path.join(f.root,'foo.py'),'utf8'),'n = 2\n');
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
