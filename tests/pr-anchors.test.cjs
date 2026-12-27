'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {execFileSync}=require('node:child_process');
const {dispatch}=require('../.agents/skills/pr-review/scripts/dispatch.cjs');
const {anchors}=require('../.agents/skills/pr-review/scripts/anchors.cjs');
function setup(t){
  const home=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'pr-links-'));
  t.after(()=>{assert.equal(fs.realpathSync.native(home),home);fs.rmSync(home,{recursive:true,maxRetries:3});});
  const source=path.join(home,'tree');fs.mkdirSync(source);
  const patch=path.join(home,'diff');
  fs.writeFileSync(patch,'diff --git a/a.py b/a.py\n--- a/a.py\n+++ b/a.py\n@@ -2 +2 @@\n-    return older()\n+    return combined()\n');
  fs.writeFileSync(path.join(source,'a.py'),'def entry():\n    return combined()\n'+'\n'.repeat(28)+'def combined():\n    return 42\n');
  return {source,home,patch,high:true,config:{timeoutMs:10000,intent:'review'},until:Date.now()+10000,rounds:[{version:'1',changed:['a.py']}]};
}
const read=j=>JSON.parse(fs.readFileSync(j.file,'utf8'));
test('independent readers share enough matching source for a multi-call patch',t=>{
  const s=setup(t);
  const file=path.join(s.source,'a.py');
  const calls=Array.from({length:12},(_,i)=>'def combined(arg'+i+'="'+('x'.repeat(114))+'"): pass');
  fs.writeFileSync(file,fs.readFileSync(file,'utf8')+'\n'.repeat(20)+calls.join('\n'));
  const packets=dispatch(s,'review').map(read);
  for(const p of packets){
    const printed=p.anchors[0].rows.map(([n,line])=>{
      assert.equal(fs.readFileSync(file,'utf8').split('\n')[n-1],line);
      return line;
    });
    assert(printed.filter(x=>calls.includes(x)).length>=9);
    assert(Buffer.byteLength(JSON.stringify(p.anchors))<=2600);
    assert(p.context.completePatch&&Buffer.byteLength(JSON.stringify(p))<=28672);
    assert.match(p.economy,/未覆盖必须补齐/);
  }
});
test('one bounded, literal lookup for three independent readers, subsequent batch skips only shown rows',t=>{
  const s=setup(t),jobs=dispatch(s,'review');
  assert.equal(jobs.length,3);
  for(const job of jobs){
    const p=read(job);
    assert.deepEqual(p.anchors,[{file:'a.py',rows:[[31,'def combined():']]}]);
    assert(p.schema.includes('outcome')&&p.severityGuide.includes('blocked'));
    const out=execFileSync(process.execPath,[p.rangeReader,job.file,'--batch','a.py:2-2,31-32'],{encoding:'utf8'});
    assert.match(out,/32 .*return 42/);assert.doesNotMatch(out,/combined/);
  }
  assert(!read(dispatch(s,'vote')[0]).anchors);
  const final=read(dispatch(s,'final')[0]);assert.deepEqual(final.anchors,read(jobs[0]).anchors);
});
test('unavailable context is not silently removed from later reads',t=>{
  const s=setup(t);
  const before=dispatch(s,'review')[0],len=fs.statSync(before.file).size;
  s.config.intent+='x'.repeat(28672-len+1);
  const trimmed=dispatch(s,'review')[0],p=read(trimmed);
  assert(!p.anchors&&p.context.completePatch);
  assert.match(execFileSync(process.execPath,[p.rangeReader,trimmed.file,'--batch','a.py:31-32'],{encoding:'utf8'}),/31 def combined/);
  const patch=fs.readFileSync(s.patch,'utf8');
  assert.deepEqual(anchors(s.source,['a.py'],patch,{}),[]);
  assert.deepEqual(anchors(s.source,['a.py'],patch,{'a.py':[[2,2]]},5),[]);
  for(const name of ['../b.py','.hidden.py','a.py']){
    if(name!=='a.py')fs.writeFileSync(path.join(s.source,name),'def combined(): pass\n');
    else fs.writeFileSync(path.join(s.source,name),'def combined():\0');
    assert.deepEqual(anchors(s.source,[name],patch.replaceAll('a.py',name),{[name]:[[2,2]]}),[]);
  }
});
