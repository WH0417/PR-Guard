'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {execFileSync}=require('node:child_process');
const {mismatch,expectedEffect,level,rubric}=require('../.agents/skills/pr-review/scripts/severity.cjs');
const {findings,tally}=require('../.agents/skills/pr-review/scripts/decision.cjs');
const {compactExtra}=require('../.agents/skills/pr-review/scripts/context.cjs');
const {execute,sameCounterexample}=require('../.agents/skills/pr-review/scripts/review.cjs');
const base={target:'export',args:['valid'],kind:'regression',location:'export.js:1',evidence:'result missing'};
const blocked={...base,outcome:'blocked',effect:'unavailable',severity:'S1'};
const partial={...base,outcome:'partial',effect:'wrong_result',severity:'S2'};
const under={...partial,outcome:'blocked'};
const cosmetic={...base,outcome:'cosmetic',effect:'presentation',severity:'S3'};
const collect=(...claims)=>findings(claims.map(f=>({answer:{complete:true,findings:[f]}})),{verifiedTargets:true})[0];
const ballots=(issue,vote='yes')=>Array.from({length:3},()=>({answer:{votes:[{id:issue.id,vote,reason:'checked'}]}}));
const proof={status:'confirmed',severity:'S1',candidate:{impact:'unavailable'}};
const verified={verdict:'confirmed',severity:'S1'};

test('outcomes grade the original operation, independently of prose and old startup markers',()=>{
  for(const [outcome,effect,severity] of [['blocked','unavailable','S1'],['loss','data_loss','S1'],
      ['partial','wrong_result','S2'],['cosmetic','presentation','S3']]){
    assert.equal(expectedEffect(outcome),effect);
    assert.equal(level(effect),severity);
    assert.equal(mismatch({outcome,effect,severity,evidence:'crash 丢失 不能启动'}),false);
    assert(mismatch({outcome,severity}));
    assert(mismatch({outcome,effect,severity:severity==='S3'?'S1':'S3'}));
  }
  assert(mismatch({...blocked,effect:'data_loss'}));
  assert(mismatch({...partial,startup:'blocked'}));
  assert(!mismatch({severity:'S1',effect:'unavailable',startup:'blocked'}));
  assert(!mismatch({severity:'S2'}));
  assert.match(rubric,/只影响一种命令或输入/);
  assert.doesNotMatch(rubric,/仅部分输入或操作失败为/);
});

test('a lower or tied conflicting report survives merging, fresh votes and a later supplement',()=>{
  const second={...under,evidence:'same input aborts',location:'caller.js:3'};
  for(const pair of [[blocked,second],[second,blocked],[partial,second],[second,partial]]){
    const raw=structuredClone(pair),issue=collect(...pair);
    assert.deepEqual(pair,raw);
    assert.equal(issue.support.length,1);
    assert(mismatch(issue));
    assert.equal(compactExtra({issues:[issue]}).issues[0].outcome,issue.outcome);
    const again=findings([],{verifiedTargets:true,outstanding:[issue]})[0];
    assert.deepEqual(again,issue);
    const [merged]=findings([{answer:{complete:true,findings:[blocked]}}],
      {verifiedTargets:true,outstanding:[again]});
    assert.equal(merged.support.length,2);
    assert.equal(merged.severity,'S1');
    assert(merged.support.some(f=>f.evidence===second.evidence&&f.outcome==='blocked'&&f.effect==='wrong_result'));
    assert.equal(tally(merged,ballots(merged),proof).status,'pending');
    assert.equal(sameCounterexample({issue:collect(blocked),status:'confirmed',proof},merged),false);
  }
  const coherent=collect(blocked,{...blocked,evidence:'second source'});
  assert(!mismatch(coherent));
  assert(sameCounterexample({issue:coherent,status:'confirmed',proof},coherent));
  assert(mismatch(collect(blocked,partial)));
  assert(mismatch(collect({...base,severity:'S1'},{...base,severity:'S2'})));
  assert(mismatch(collect(blocked,{...blocked,outcome:'loss',effect:'data_loss'})));
});

test('contradictory or unknown S3 claims need independent evidence even with three negative votes',()=>{
  const pending={status:'pending'}, cleared={status:'cleared'};
  for(const outcome of ['blocked','loss','partial','unknown','invalid']){
    const issue=collect({...cosmetic,outcome});
    const yes=ballots(issue),no=ballots(issue,'no');
    assert.equal(tally(issue,yes,pending).status,'pending');
    assert.equal(tally(issue,yes,pending,verified).status,'pending');
    assert.equal(tally(issue,no,cleared).status,'pending');
    assert.equal(tally(issue,no,cleared,{verdict:'unknown'}).status,'pending');
    assert.equal(tally(issue,no,cleared,{verdict:'dismissed'}).status,'dismissed');
    assert.equal(tally({...issue,unbound:true},yes,pending).gradeConflict,true);
    assert.equal(tally({...issue,unbound:true},yes,proof,verified).status,'pending');
  }
  const issue=collect(cosmetic);
  assert.equal(tally(issue,ballots(issue),pending).status,'advisory');
});

test('proof impact, original grade and independent correction must be consistent',()=>{
  const issue=collect(under),yes=ballots(issue);
  assert.equal(tally(issue,yes,proof).status,'pending');
  assert.equal(tally(issue,yes,proof,{...verified,severity:'S2'}).status,'pending');
  assert.equal(tally(issue,ballots(issue,'no'),proof,verified).status,'pending');
  assert.equal(tally(issue,yes,proof,verified).status,'confirmed');
  const loss=collect({...blocked,outcome:'loss',effect:'data_loss'});
  const disputed=tally(loss,ballots(loss),proof);
  assert.equal(disputed.status,'pending');
  assert(disputed.conflictReasons.includes('proof_mismatch'));
  assert.deepEqual(issue.severity,'S2');
});

// Only the receipt transport is mocked. Use a disposable local repository,
// the normal controller, and the same two-pass proof protocol as real reviews.
test('discovery and formal reports keep the raw grade separate from the verified grade',async t=>{
  const parent=fs.realpathSync.native(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,'pr-outcomes-'));
  const before=process.env.CODEX_THREAD_ID;
  process.env.CODEX_THREAD_ID='pr-outcomes-test';
  t.after(()=>{
    if(before===undefined)delete process.env.CODEX_THREAD_ID;else process.env.CODEX_THREAD_ID=before;
    assert.equal(path.dirname(root),parent);
    assert.equal(fs.realpathSync.native(root),root);
    fs.rmSync(root,{recursive:true,maxRetries:3});
  });
  const write=(file,value)=>fs.writeFileSync(path.join(root,file),value);
  const git=(...args)=>execFileSync('git',args,{cwd:root,windowsHide:true,encoding:'utf8'}).trim();
  git('init','-q','-b','main');
  git('config','user.name','Local review');git('config','user.email','test@localhost');
  write('export.js','module.exports = true;\n');
  git('add','--','export.js');git('commit','-qm','base');
  write('export.js','module.exports = false;\n');
  write('.git/pr-review.json',JSON.stringify({intent:'check export',paths:['export.js'],
    checks:[[process.execPath,'-e','process.exit(0)']],proof:[process.execPath,'-e',
      "const value=require('node:fs').readFileSync('export.js','utf8').includes('true');"+
      "console.log(JSON.stringify({control:true,value,expected:true,impact:value?'none':'unavailable',evidence:'export'}))"]}));
  const host=require('../.agents/skills/pr-review/scripts/host.cjs');
  t.mock.method(host,'collectGroup',async (_,jobs)=>jobs.map(job=>{
    const packet=JSON.parse(fs.readFileSync(job.file,'utf8'));
    const answer={token:job.token,evidence:'checked'};
    if(job.phase==='vote'){
      assert.equal(packet.issues[0].outcome,'blocked');
      answer.votes=packet.issues.map(({id})=>({id,vote:'yes',reason:'reproduced'}));
    }else if(job.phase==='verify')Object.assign(answer,verified);
    else Object.assign(answer,{complete:true,findings:job.role==='main'?[under]:[]});
    return {actor:job.task,started:job.issued,finished:job.issued+10,answer};
  }));
  const run=(action,...args)=>execute(root,path.join(root,'.git'),action,args);
  const stage=(r)=>JSON.parse(fs.readFileSync(path.join(r.output,'result.json'),'utf8')).stages[0];
  await run('start','--native','--only','--discovery');
  const first=await run('next');
  assert.equal(first.status,'discovery_only');
  const raw=stage(first);
  assert.deepEqual(raw.leads,[under]);
  assert.equal(raw.gradeConflicts[0].reportedSeverity,'S2');
  assert.equal(raw.gradeConflicts[0].expectedSeverity,'S1');
  assert.deepEqual(raw.findings,[]);
  assert.match(fs.readFileSync(path.join(first.output,'报告.md'),'utf8'),/分级冲突/);
  await run('start','--native','--only');
  assert.equal((await run('next')).status,'awaiting_vote');
  assert.equal((await run('next')).status,'awaiting_verify');
  const final=await run('next'),result=stage(final);
  assert.equal(final.status,'rejected');
  assert.equal(result.risk,'high');
  assert.deepEqual(result.groups.map(g=>g.phase),['review','vote','verify']);
  const [f]=result.findings;
  assert.equal(f.gradeConflict,true);
  assert.equal(f.reportedSeverity,'S2');
  assert.equal(f.outcome,'blocked');
  assert.equal(f.severity,'S1');
  assert.equal(f.verifiedEffect,'unavailable');
  assert.deepEqual(f.correction,verified);
  const evidence=JSON.parse(fs.readFileSync(path.join(final.output,'evidence.json'),'utf8'));
  assert.equal(evidence.decisions[0].original.attempts.length,4);
  assert.equal(evidence.decisions[0].proof.attempts.length,4);
});
