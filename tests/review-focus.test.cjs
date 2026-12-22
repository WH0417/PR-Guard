'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { focus, priorityReport, screen } = require('../.agents/skills/role-team/scripts/review-focus.cjs');
const { briefFor } = require('../.agents/skills/role-team/scripts/review-context.cjs');
const issue = (id, severity, status='open') => ({ id, severity, status, evidence:id });

test('the signed brief carries a distinct direction, with a global single and independent final', () => {
  const rules = { kind:'code', intent:'open', checks:[], code_review:{scope:'shared',rollback:'easy',impacts:[]} };
  const get = lane => briefFor(rules, { review_sha256:'a'.repeat(64), artifacts:{}, inputs:{}, deleted:[] }, lane, lane==='final'?'fresh-final':'fresh');
  const single = get('correctness');
  assert.equal(single.brief.focus, focus('general'));
  rules.code_review.deep=true;
  rules.checks.push({lane:'impact',id:'effects',method:'read',pass_condition:'compatibility',inputs:[]});
  assert.equal(get('correctness').brief.focus, focus('correctness'));
  assert.notEqual(get('correctness').brief_sha256,single.brief_sha256);
  assert.notEqual(get('impact').brief.focus,get('correctness').brief.focus);
  assert.equal(get('final').brief.focus,focus('final'));
  assert.throws(()=>focus('toString'));
});

test('priority list never truncates the gate, hides a dispute or trusts reviewer self-certification', () => {
  const items=[issue('A','S3','note'),issue('B','S2'),{...issue('C','S1'),confirmed:true},
    {...issue('D','S2','disputed'),objections:[issue('D','S1')]},issue('E','S1')];
  const original=JSON.stringify(items);
  const report=priorityReport(items,{results:[{id:'E',confirmed:true,verified_severity:'S1'}]},1);
  assert.equal(report.top[0].id,'E');
  assert.deepEqual(report.overflow,['C','D','B','A']);
  assert.deepEqual(report.pending,['C','D','B']);
  assert.equal(JSON.stringify(items),original);
  assert.throws(()=>priorityReport([],{},0));
});

test('recommendations preserve contradictory votes and never authorize delivery', () => {
  const a={decision:'reject',findings:[issue('N','S3')]};
  const b={decision:'pass',findings:[issue('U','S1')]};
  assert.equal(screen([a]).next,'no_blocking_finding');
  assert.deepEqual(screen([a,b]).raw,['reject','pass']);
  assert.equal(screen([a,b]).next,'verify');
  assert.equal(screen([a,b]).release_allowed,false);
  assert.equal(screen([{...a,findings:[]}]).next,'verify');
  assert.throws(()=>screen([{decision:'pass',findings:[issue('n','s1')]}]));
});


test('failed repair and unlisted regression remain visible, even with two traces of one ID', () => {
  const report=priorityReport([issue('fix','S2','fixed')],{results:[
    {id:'fix',confirmed:true,verified_severity:'S2',recheck:true},
    {id:'fix',confirmed:false,recheck:true},
    {id:'regression',confirmed:true,verified_severity:'S1',regression:true}]});
  assert.deepEqual(report.top.map(row=>[row.id,row.state]),
    [['regression','confirmed'],['fix','confirmed']]);
});
