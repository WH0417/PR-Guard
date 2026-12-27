'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const {compact}=require('../.agents/skills/pr-review/scripts/lineview.cjs');
const {findings}=require('../.agents/skills/pr-review/scripts/decision.cjs');
const {prove}=require('../.agents/skills/pr-review/scripts/proof.cjs');
const {sameCounterexample}=require('../.agents/skills/pr-review/scripts/review.cjs');
test('read-only audit matches the confirmed effect, not an earlier overgrade',()=>{
  const p={issue:{id:'x',startup:'blocked',severity:'S1',effect:'unavailable'},status:'confirmed',
    proof:{status:'confirmed',severity:'S2',candidate:{impact:'wrong_result'}}};
  const f={id:'x',severity:'S2',effect:'wrong_result'};
  assert(sameCounterexample(p,f));
  for(const delta of [{id:'z'},{startup:'blocked'},{severity:'S1'},{unbound:true},{effect:'data_loss'}])
    assert(!sameCounterexample(p,{...f,...delta}));
  assert(!sameCounterexample({...p,status:'pending'},f));
  assert(!sameCounterexample({...p,proof:{...p.proof,status:'pending'}},f));
});
test('unbound evidence remains pending even with consensus and low severity',()=>{
  const {tally}=require('../.agents/skills/pr-review/scripts/decision.cjs');
  const issue={id:'a',severity:'S3',effect:'presentation',unbound:true};
  const ballots=Array.from({length:3},()=>({answer:{votes:[{id:'a',reason:'seen',vote:'yes'}]}}));
  const result=tally(issue,ballots,{status:'pending',reason:'unbound_counterexample'});
  assert.equal(result.status,'pending');
  assert.equal(result.yes,3);
});
const names=['x.py'],meta='diff --git a/x.py b/x.py\nindex 000..123 100644\n--- a/x.py\n+++ b/x.py\n';
const lines=Array.from({length:500},(_,i)=>'n='+i);
const before=lines.map(l=>'-'+l+'\n').join(''),after=lines.map(l=>'+'+l+'\r\n').join('');
const raw=meta+'@@ -1,500 +1,500 @@\n'+before+after.replace('+n=3\r','+n=10\r');
const delta=meta+'@@ -3,3 +3,3 @@\n n=2\n-n=3\n+n=10\r\n n=4\n';
test('lossless EOL display requires full reconstruction and preserves original line numbers',()=>{
  const mini=compact(raw,names,()=>delta);
  assert.equal(mini.view,delta);
  assert.deepEqual(mini.updates,[['x.py','LF','CRLF',500]]);
  assert.equal(compact(raw,names,()=>''),undefined);
  assert.equal(compact(raw,names,()=>delta.replace('n=10','n=11')),undefined);
  assert.equal(compact(raw,names,()=>delta.replace('3,3 +3','3,3 +5')),undefined);
  assert.equal(compact(raw.replace('+n=10\r','+n=3\r'),names,()=>'').updates.length,1);
});
test('no compaction of ambiguous or mixed endings, mode, binary, missing newline, shell scripts',()=>{
  for(const entry of [raw.replace('+n=2\r','+n=2'),raw.replace('n=0','n=0\rX'),raw+'\\ No newline at end of file\n',raw.replace('100644','100755'),raw+'\0\n'])
    assert.equal(compact(entry,names,()=>delta),undefined);
  assert.equal(compact(raw.replaceAll('x.py','x.sh'),['x.sh'],()=>delta),undefined);
});
test('routing splits independent conditions before voting, never confirms unmatched findings',()=>{
  const fs=['a','b','a','c','d'].map(evidence=>({target:'same',args:[],kind:'requirement',severity:'S2',location:'f:1',evidence}));
  const issues=findings([{answer:{complete:true,findings:fs}}],{verifiedTargets:true,
    bind:x=>x.evidence<'c'?{...x,args:[x.evidence]}:{...x,unbound:true}});
  assert.equal(issues.length,4);
  assert.equal(issues[0].support.length,1);
  assert.equal(prove(null,null,null,{},issues.at(-1)).reason,'unbound_counterexample');
});
