'use strict';
const assert = require('node:assert/strict');
const digest = require('./digest.cjs');
const {conflicts}=require('./severity.cjs');
const text = v => typeof v === 'string' && v.trim().length > 0;
const levels = ['S1','S2','S3'];

// Never count a repeated seat, a different task or an unbound reply.
function validate(group, rows, used) {
  assert.equal(rows.length, group.length, 'incomplete group');
  for (const [i,row] of rows.entries()) {
    assert(text(row.actor) && !used.has(row.actor),'duplicate or reused agent');
    used.add(row.actor);
    assert.equal(row.answer?.token,group[i].token,'wrong task token');
    assert(Number.isFinite(row.finished) && row.finished >= row.started && row.started >= group[i].issued - 1000,
      'dispatch timestamp invalid');
    assert(row.finished <= group[i].expires,'receipt too late');
    assert(text(row.answer.evidence),'empty evidence');
  }
  if (group[0].phase === 'review') {
    assert(rows.length >= 2 && Math.max(...rows.map(x=>x.started)) < Math.min(...rows.map(x=>x.finished)),
      'reviewers did not overlap');
  }
}
function observation({evidence,location,severity,effect,startup,outcome}){
  return {evidence,location,severity,...(effect===undefined?{}:{effect}),
    ...(startup===undefined?{}:{startup}),...(outcome===undefined?{}:{outcome})};
}
function findings(rows,{verifiedTargets=false,outstanding=[],bind}={}) {
  const issues = new Map();
  const candidates=[];
  for (const {answer} of rows) {
    assert.equal(answer.complete,true,'incomplete inspection');
    assert(Array.isArray(answer.findings),'findings must be an array');
    candidates.push(answer.findings.map(f=>{
      // Only the controller binds experiments and attaches other observations.
      const {target,args,kind}=f;
      const raw={target,args,kind,...observation(f)};
      return bind?bind(raw):raw;
    }));
  }
  // Carry unresolved evidence forward without creating a reviewer receipt.
  for (const batch of [...candidates,outstanding]) {
    for (const f of batch) {
      assert(text(f.location) && text(f.evidence) && text(f.target) && levels.includes(f.severity)
        && ['regression','requirement'].includes(f.kind) && Array.isArray(f.args), 'bad finding');
      // Without a verifier, reviewers can use the same illustrative arguments
      // for unrelated failures. Keep their source locations separately votable.
      const key=[f.target,f.kind,f.args];
      if(!verifiedTargets||f.unbound)key.push(f.location,f.evidence);
      const id = digest(key).slice(0,16);
      const old = issues.get(id);
      if(!old){
        issues.set(id,{...f,id,support:[...(f.support||[])]});
        continue;
      }
      // Keep each original outcome, grade and evidence together. A carried
      // dispute may itself contain reports from more than one earlier seat.
      const prefer=levels.indexOf(f.severity)<levels.indexOf(old.severity)||
        (f.severity===old.severity&&f.startup==='blocked'&&old.startup!=='blocked');
      const support=[...old.support,observation(prefer?old:f),...(f.support||[])];
      const merged={...(prefer?f:old),id,support};
      if(old.gradeDisagreement||f.gradeDisagreement||f.severity!==old.severity)merged.gradeDisagreement=true;
      issues.set(id,merged);
    }
  }
  return [...issues.values()];
}
function tally(issue, rows, proof, correction) {
  const ballot = rows.map(r => {
    const matches = r.answer.votes.filter(v=>v.id===issue.id);
    assert(matches.length===1 && text(matches[0].reason) &&
      ['yes','no','unknown'].includes(matches[0].vote),'invalid ballot');
    return matches[0];
  });
  assert.equal(ballot.length,3,'need 3 ballots');
  const yes=ballot.filter(b=>b.vote==='yes').length, no=ballot.filter(b=>b.vote==='no').length;
  const result={issue,yes,no,abstain:3-yes-no,proof,status:'pending'};
  const reasons=conflicts(issue,proof), conflict=reasons.length>0;
  if(conflict)Object.assign(result,{gradeConflict:true,conflictReasons:reasons});
  if(issue.unbound)return result;
  if (issue.severity==='S3' && proof.status!=='confirmed' && !conflict) result.status='advisory';
  else if (yes>=2 && proof.status==='confirmed' &&
      ((!conflict && !correction) || (correction?.verdict==='confirmed' && correction.severity===proof.severity)))
    result.status='confirmed';
  else if (no>=2 && ((proof.status==='cleared'&& !conflict && !correction) ||
      ((proof.status==='cleared'||(proof.status==='pending'&&proof.preexisting))&&correction?.verdict==='dismissed')))
    result.status='dismissed';
  return result;
}
function stopReason(rounds, tree, previous = []) {
  if (rounds.some(r=>r.snapshot.tree===tree)) return 'unchanged_or_cycle';
  if (rounds.length>=3) return 'round_limit';
  if (rounds.length>=2 && previous.length) {
    const earlier=rounds.at(-2).blocking || [];
    if(previous.some(x=>earlier.some(y=>x.issue.id===y.issue.id &&
      x.proof.severity===y.proof.severity && x.fingerprint===y.fingerprint))) return 'no_progress';
  }
  return null;
}
module.exports={validate,findings,tally,stopReason};
