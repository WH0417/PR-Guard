'use strict';
const test=require('node:test');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const assert=require('node:assert/strict');
const {excerpt,compactExtra}=require('../.agents/skills/pr-review/scripts/context.cjs');
const {dispatch}=require('../.agents/skills/pr-review/scripts/dispatch.cjs');
const diff='diff --git a/a b/a\n@@ -2 +2 @@\n-old\n+new\n';
function setup(t){
  const parent=fs.realpathSync.native(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,'pr-brief-'));
  t.after(()=>{
    assert.equal(fs.realpathSync.native(root),root);
    assert.equal(path.dirname(root),parent);
    fs.rmSync(root,{recursive:true,maxRetries:3});
  });
  fs.writeFileSync(path.join(root,'a'),'start\nnew\nend\n');
  return root;
}
test('complete short patch, numbered neighbours and explicit fallback for large input',t=>{
  const root=setup(t),ctx=excerpt(root,['a'],diff);
  assert.equal(ctx.diff,diff);assert.equal(ctx.completePatch,true);
  assert.equal(ctx.nearby[0].selected,'1 start\n3 end');
  assert.equal(excerpt(root,['a'],diff+'@@ -3 +3 @@\n-found\n+end\n').nearby[0].selected,'1 start');
  assert.equal(excerpt(root,['a'],diff,diff.length).diff,diff);
  for(const a of [excerpt(root,['a'],'汉'.repeat(5201)),excerpt(root,Array(9).fill('a'),diff)]){
    assert.equal(a.completePatch,false);assert.equal(a.diff,undefined);
    assert.equal(a.nearby,undefined);
  }
  assert.equal(excerpt(root,['../a'],diff).nearby.length,0);
});
test('vote retains counterexample, fresh final sees no votes, verdicts or old recheck',t=>{
  const root=setup(t),patch=path.join(root,'change.patch');fs.writeFileSync(patch,diff);
  const a={id:'a',target:'foo',args:[1],kind:'regression',evidence:'counterexample',location:'a:2',severity:'S2'};
  assert.deepEqual(compactExtra({issues:[{...a,support:['secret'],votes:['yes']}]}),{issues:[a]});
  const state={source:root,patch,home:root,rounds:[{changed:['a'],version:'v',recheck:{unresolved:[a]},decisions:['secret']}],
    config:{intent:'update a',timeoutMs:10000},until:Date.now()+10000};
  const [job]=dispatch(state,'final');
  const packet=fs.readFileSync(job.file,'utf8');
  assert(!/secret|counterexample|recheck/.test(packet));
  assert.equal(JSON.parse(packet).context.diff,diff);
});
