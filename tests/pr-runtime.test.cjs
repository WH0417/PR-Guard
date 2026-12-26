'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {observe,validateTools,sample}=require('../.agents/skills/pr-review/scripts/runtime.cjs');
const {dispatch}=require('../.agents/skills/pr-review/scripts/dispatch.cjs');
function setup(t){
 const home=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'rt8-')), source=path.join(home,'tree-1'),patch=path.join(home,'diff.patch');
 t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
 fs.mkdirSync(source);fs.writeFileSync(path.join(source,'p.py'),'y\n');
 fs.writeFileSync(patch,'diff --git a/p.py b/p.py\n--- a/p.py\n+++ b/p.py\n@@ -1 +1 @@\n-x\n+y\n');
 return {home,source,patch,root:home,high:true,config:{intent:'change',timeoutMs:10000},until:Date.now()+10000,rounds:[{version:'1',changed:['p.py']}]};
}
test('interpreter is opt-in, local, bounded and outside the project',t=>{
 const s=setup(t);assert.deepEqual(validateTools(s.root),[]);
 for(const paths of [['python'],[s.root],[s.patch],new Array(5).fill(process.execPath),null])
   assert.throws(()=>validateTools(s.root,paths));
 assert.deepEqual(sample(process.execPath,0),{unavailable:'deadline'});
 assert.deepEqual(validateTools(s.root,[process.execPath]),[[fs.realpathSync.native(process.execPath)]]);
});
test('declarations are clues only and observations are per round',t=>{
 const s=setup(t),r=s.rounds[0],file=path.join(s.source,'pyproject.toml');
 assert.equal(observe(s,{changed:['lib.js']}),undefined);
 fs.writeFileSync(file,'# only\nrequires-python = ">=3.9"\n');
 const one=observe(s,r);
 assert.deepEqual(one.declarations,[['pyproject.toml',2,'requires-python = ">=3.9"']]);
 assert.deepEqual(one.observations,[]);
 fs.writeFileSync(file,'requires-python = ">=3.11"\n');
 assert.equal(observe(s,r),one);
 assert.notDeepEqual(observe(s,{changed:r.changed}),one);
});
test('independent directions, objective evidence, no hints in voting',t=>{
 const s=setup(t),brief=phase=>dispatch(s,phase).map(x=>JSON.parse(fs.readFileSync(x.file)));
 const rows=brief('review');assert.equal(new Set(rows.map(x=>x.instructions)).size,3);
 for(const packet of [...rows,...brief('final')]){
   assert.deepEqual(packet.coverage,{'p.py':[[1,1]]});
   assert.equal(packet.rangeReader,require.resolve('../.agents/skills/pr-review/scripts/coverage.cjs'));
   assert.deepEqual(packet.environment,rows[0].environment);
 }
 for(const item of brief('vote'))assert(!item.environment&&!item.coverage&&!item.rangeReader);
});
test('large multi-file reviews preserve a version-bound index and do not echo it',async t=>{
 const s=setup(t),{runGroup}=require('../.agents/skills/pr-review/scripts/dispatch.cjs');
 const files=Array.from({length:54},(_,i)=>'module'+i+'.py');
 const patch=files.map(f=>'diff --git a/'+f+' b/'+f+'\n--- a/'+f+'\n+++ b/'+f+'\n@@ -1 +1 @@\n-x\n+y\n').join('');
 s.rounds[0].changed=files;fs.writeFileSync(s.patch,patch);
 const jobs=dispatch(s,'review'),packets=jobs.map(j=>JSON.parse(fs.readFileSync(j.file)));
 const ref=packets[0].coverageRef;
 assert.match(ref,/^[0-9a-f]{64}$/);
 for(const pkt of packets){
   assert.equal(pkt.coverageRef,ref);
   assert(!pkt.coverage&&pkt.readingTool.includes('--batch'));
   assert(!pkt.context.completePatch&&pkt.context.map.pages.length);
   assert(pkt.instructions.includes('禁止回显'));
 }
 const file=path.join(s.home,'coverage-'+ref+'.json');
 const data=JSON.parse(fs.readFileSync(file));
 assert.equal(Object.keys(data.coverage).length,54);
 fs.writeFileSync(file,JSON.stringify({...data,version:'other'}));
 await assert.rejects(runGroup({...s,jobs,native:true}),/index|digest|coverage/);
});
test('verbose JSON escaping falls back to original patch while preserving ranges',t=>{
 const s=setup(t),raw='diff --git a/p.py b/p.py\n--- a/p.py\n+++ b/p.py\n@@ -1 +1 @@\n-x\n+'+'"'.repeat(18500)+'\n';
 fs.writeFileSync(s.patch,raw);
 const job=dispatch(s,'review')[0],packet=JSON.parse(fs.readFileSync(job.file));
 assert(fs.statSync(job.file).size<=28672);
 assert(packet.coverageRef&&!packet.context.completePatch);
 assert.deepEqual(packet.context.map.pages,[[1,6]]);
 assert.equal(fs.readFileSync(packet.patch,'utf8'),raw);
});
test('docs alone never spawn a language probe',t=>{
 const s=setup(t);
 fs.writeFileSync(path.join(s.source,'pyproject.toml'),'requires-python = ">=3.9"\n');
 s.config.pythonRuntimes=[s.patch];
 assert.equal(observe(s,{changed:['README.md']}),undefined);
});
