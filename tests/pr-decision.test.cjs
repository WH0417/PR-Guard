'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {validate,tally,findings,stopReason}=require('../.agents/skills/pr-review/scripts/decision.cjs');
const issue={target:'median',args:[1,2],kind:'regression',severity:'S2',location:'file:2',evidence:'observed'};
const found={answer:{complete:true,findings:[issue]}};
const f=findings([found])[0];
const proof={status:'confirmed',severity:'S2'};
const rows=(...votes)=>votes.map(vote=>({answer:{votes:[{id:f.id,vote,reason:'evidence'}]}}));
test('same reproducer has one ballot even when two seats found it',()=>{
  const results=findings([found,found]);assert.equal(results.length,1);assert.equal(results[0].support.length,1);
});
test('outstanding evidence survives a clean new review without altering the receipt',()=>{
 const receipt={answer:{complete:true,findings:[]}};
 const items=findings([receipt],{outstanding:[f]});
 assert.equal(items.length,1);assert.equal(items[0].id,f.id);
 assert.deepEqual(receipt.answer.findings,[]);
 assert.equal(findings([found],{outstanding:[f]}).length,1);
});
test('illustrative arguments do not hide a second location without a verifier',()=>{
  const other={answer:{complete:true,findings:[{...issue,location:'caller:5'}]}};
  assert.equal(findings([found,other]).length,2);
  const second={answer:{complete:true,findings:[{...issue,evidence:'a different failure'}]}};
  assert.equal(findings([found,second]).length,2);
  assert.equal(findings([found,other],{verifiedTargets:true}).length,1);
});
test('one damage class cannot bypass proof and grading by being labelled advisory',()=>{
  const c={...f,severity:'S3',effect:'data_loss'}, yes=rows('yes','yes','yes');
  assert.equal(tally(c,yes,{status:'pending'}).status,'pending');
  assert.equal(tally(c,yes,{status:'confirmed',severity:'S1'}).status,'pending');
  assert.equal(tally({...f,effect:'unavailable'},yes,proof).status,'pending');
  assert.equal(tally({...f,effect:'unavailable'},yes,proof,{verdict:'confirmed',severity:'S2'}).status,'confirmed');
});
test('same probe keeps stronger grade and its own evidence together',()=>{
  const stronger={...issue,severity:'S1',effect:'unavailable',evidence:'blocked'};
  const [combined]=findings([found,{answer:{complete:true,findings:[stronger]}}],{verifiedTargets:true});
  assert.equal(combined.effect,'unavailable');
  assert.equal(combined.severity,'S1');
  assert.equal(combined.evidence,'blocked');
  assert.equal(combined.support[0].evidence,issue.evidence);
});
test('a blocked startup conflicts with local grading, a vote cannot override proof',()=>{
  const crash={...issue,location:'startup:7',startup:'blocked',effect:'wrong_result'};
  const [combined]=findings([found,{answer:{complete:true,findings:[crash]}}],{verifiedTargets:true});
  const yes=rows('yes','no','yes'),s1={status:'confirmed',severity:'S1'};
  for(const x of yes)x.answer.votes[0].id=combined.id;
  assert.equal(combined.startup,'blocked');
  assert.equal(tally(combined,yes,proof).status,'pending');
  assert.equal(tally(combined,yes,s1).status,'pending');
  assert.equal(tally(combined,yes,s1,{verdict:'confirmed',severity:'S1'}).status,'confirmed');
  const correct={...combined,severity:'S1',effect:'unavailable'};
  assert.equal(tally(correct,yes,s1).status,'confirmed');
  assert.equal(tally(correct,yes,{status:'pending'}).status,'pending');
  assert.equal(tally({...f,effect:'wrong_result'},rows('yes','yes','yes'),proof).status,'confirmed');
  assert.equal(require('../.agents/skills/pr-review/scripts/context.cjs').compactExtra({issues:[correct]}).issues[0].startup,'blocked');
});
test('vote alone cannot reject or hide a reproduced failure',()=>{
  const yes=rows('yes','no','yes'), no=rows('no','no','yes');
  assert.equal(tally(f,yes,proof).status,'confirmed');
  assert.equal(tally(f,no,proof).status,'pending');
  assert.equal(tally(f,no,{status:'cleared'}).status,'dismissed');
  assert.equal(tally(f,yes,{status:'pending'}).status,'pending');
  assert.equal(tally(f,yes,{status:'confirmed',severity:'S1'}).status,'pending');
  assert.throws(()=>tally(f,yes.slice(1),proof));
});
test('duplicate, late and nonoverlapping receipts cannot sign',()=>{
  const jobs=[1,2].map(token=>({token,phase:'review',issued:100,expires:1000}));
  const receipts=jobs.map(({token})=>({actor:'a'+token,started:200,finished:800,answer:{token,evidence:'e'}}));
  validate(jobs,receipts,new Set());
  for(const changes of [{actor:'a1'},{finished:1001},{started:800}]){
    assert.throws(()=>validate(jobs,[receipts[0],{...receipts[1],...changes}],new Set()));
  }
});
test('no-op, alternating, same outcome, and three distinct rounds stop',()=>{
  const r=t=>({snapshot:{tree:t},blocking:[{issue:f,proof,fingerprint:'stable'}]});
  assert.equal(stopReason([r('A')],'A'),'unchanged_or_cycle');
  assert.equal(stopReason([r('A'),r('B')],'A'),'unchanged_or_cycle');
  assert.equal(stopReason([r('A'),r('B')],null,r('B').blocking),'no_progress');
  assert.equal(stopReason(['A','B','C'].map(r),'D'),'round_limit');
  assert.equal(stopReason([r('A')],'B'),null);
});
