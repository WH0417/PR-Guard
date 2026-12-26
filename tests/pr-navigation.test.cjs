'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {prepare,index,shared,pages,guide,preview}=require('../.agents/skills/pr-review/scripts/navigation.cjs');
const {dispatch}=require('../.agents/skills/pr-review/scripts/dispatch.cjs');
const a='diff --git a/a.py b/a.py\n@@ -0,0 +1 @@\n+def factory(): return some_call()\n',b='diff --git a/b b/b\n@@ -0,0 +1 @@\n+';
function setup(t){
 const base=fs.realpathSync.native(os.tmpdir()),root=fs.mkdtempSync(path.join(base,'pr-nav-'));
 t.after(()=>{assert.equal(path.dirname(fs.realpathSync.native(root)),base);fs.rmSync(root,{recursive:true,maxRetries:3});});
 const work=path.join(root,'tree');fs.mkdirSync(work);
 const patch=path.join(root,'change.patch');
 fs.writeFileSync(patch,a+b+'Z'.repeat(6500)+'\n');
 fs.writeFileSync(path.join(work,'ext.py'),'def some_call():\n    return "do-not-export"\nfactory()\n');
 const r={version:'one',changed:['a.py','b']};
 return {home:root,source:work,patch,rounds:[r],config:{intent:'Review',timeoutMs:10000},until:Date.now()+10000};
}
test('numbered sections, cross-file locations but no source or labels from external files',t=>{
 const s=setup(t),ctx=shared(s,s.rounds[0]);
 assert.equal(ctx.diff,fs.readFileSync(s.patch,'utf8'));
 assert.deepEqual(ctx.map.sections,[[1,3],[4,6]]);
 assert.deepEqual(ctx.map.external,[{file:'ext.py',hits:[[1,'some_call','def'],[3,'factory','use']]}]);
 assert(!JSON.stringify(ctx).includes('do-not-export'));
 assert.deepEqual(index(s.source,['a.py','b'],a+b+'x').sections,[[1,3],[4,6]]);
});
test('large multi-byte patch is not marked complete or truncated into the brief',t=>{
 const s=setup(t),ctx=prepare(s.source,['a.py','b'],a+b+'数'.repeat(9000));
 assert(!ctx.completePatch&&!ctx.diff&&ctx.map.partial);
 assert.equal(prepare(s.source,[], 'x'.repeat(2097153)).mapUnavailable,true);
});
test('one source pack survives independent seats, new version rebuilds and classic opts out',t=>{
 const s=setup(t);
 const first=dispatch(s,'review'),final=dispatch(s,'final');
 const read=j=>JSON.parse(fs.readFileSync(j.file,'utf8'));
 assert.notEqual(read(first[0]).output.token,read(first[1]).output.token);
 assert.deepEqual(read(first[0]).context,read(final[0]).context);
 assert.equal(fs.readdirSync(s.home).filter(n=>n.startsWith('source-')).length,1);
 s.rounds.push({...s.rounds[0],version:'two'});dispatch(s,'review');
 assert.equal(fs.readdirSync(s.home).filter(n=>n.startsWith('source-')).length,2);
 s.config.reading='classic';assert(!read(dispatch(s,'review')[0]).context.completePatch);
});
test('cache and patch drift fail closed',t=>{
 const s=setup(t),r=s.rounds[0];shared(s,r);
 fs.writeFileSync(path.join(s.home,'source-'+s.sourcePack.key+'.json'),'{}');
 assert.throws(()=>shared(s,r),/modified/);
 fs.appendFileSync(s.patch,'x');assert.throws(()=>shared(s,r),/patch changed/);
});
test('binary, hidden and oversized siblings are not read as symbol sources',t=>{
 const s=setup(t);
 for(const [name,tail] of [['.hidden.py',''],['binary.py','\0'],['large.py','x'.repeat(524288)]]){
    fs.writeFileSync(path.join(s.source,name),'factory()\n'+tail);
 }
 const ctx=shared(s,s.rounds[0]);assert.deepEqual(ctx.map.external.map(x=>x.file),['ext.py']);
});
test('pre-read follows direct Python imports and local siblings, skips unrelated subtrees',t=>{
  const s=setup(t);
  for(const name of ['dep','unrelated']){
    fs.mkdirSync(path.join(s.source,name));
    fs.writeFileSync(path.join(s.source,name,'lib.py'),'def some_call(): pass\n');
    fs.writeFileSync(path.join(s.source,name,'other.py'),'def some_call(): pass\n');
  }
  const map=index(s.source,['a.py'],a+'+from dep.lib import some_call\n');
  assert.equal(map.scanned,2);
  assert.deepEqual(map.external.map(x=>x.file),['ext.py','dep/lib.py']);
});
test('bounded discovery still preserves the whole brief and marks its index partial',t=>{
  const s=setup(t);
  for(let n=0;n<40;n++)fs.writeFileSync(path.join(s.source,n+'.py'),'factory()\n');
  const ctx=shared(s,s.rounds[0]);
  assert.equal(ctx.map.scanned,32);
  assert(ctx.map.partial&&ctx.completePatch);
  assert.equal(ctx.diff,fs.readFileSync(s.patch,'utf8'));
});
test('default keeps the original short review path, indexed remains selectable',t=>{
  const s=setup(t);fs.writeFileSync(s.patch,a);
  const brief=()=>JSON.parse(fs.readFileSync(dispatch(s,'review')[0].file,'utf8'));
  const original=brief();
  assert(original.context.completePatch&&!original.context.map);
  s.config.reading='classic';assert.equal(brief().reading,original.reading);
  s.config.reading='indexed';assert.notEqual(brief().reading,original.reading);
});
test('all pages are contiguous including UTF-8, blank, oversize and last lines',t=>{
  assert.deepEqual(pages('中\n\n12\n123456\nx',5),[[1,2],[3,3],[4,4],[5,5]]);
  assert.deepEqual(pages('中\n\n12\n123456\nx\n',5),[[1,2],[3,3],[4,4],[5,5]]);
  assert.deepEqual(pages(''),[]);
  assert.equal(pages('xx\n'.repeat(129),2),undefined);
  const s=setup(t),ctx=prepare(s.source,['a.py'],a+'+value\n'.repeat(10000));
  assert(!ctx.completePatch&&guide(ctx).includes('map.pages'));
  const flat=ctx.map.pages.flatMap(([l,r])=>Array.from({length:r-l+1},(_,i)=>l+i));
  assert.equal(flat.length,10003);assert(flat.every((x,i)=>x===i+1));
});
test('embedded first segment and original line ranges form a lossless partition',t=>{
  const s=setup(t);
  for(const body of ['+return fn(value)\n'.repeat(6500),'+节点\t"甲"🚀\r\n'.repeat(1850),'+rx\n'.repeat(24000)+'last']){
    const raw=a+body,initial=prepare(s.source,['a.py'],raw),ctx=preview(initial,raw);
    assert(ctx.first&&!ctx.completePatch&&!initial.first);
    assert.equal(initial.map.pages[0][0],1);
    assert(ctx.map.pages.length<initial.map.pages.length);
    let result=ctx.first.text,last=ctx.first.through;
    const lines=raw.match(/[^\n]*\n|[^\n]+$/g);
    for(const [lo,hi] of ctx.map.pages){
      assert.equal(lo,last+1);result+=lines.slice(lo-1,hi).join('');last=hi;
    }
    assert.equal(last,lines.length);assert.equal(result,raw);
  }
});
test('fallback when no turn saved, preview too large, or front line oversized',t=>{
  const s=setup(t);
  for(const raw of ['x'.repeat(35000)+'\nabc\n','x\n'.repeat(12500),'a\n'.repeat(28000)]){
    const initial=prepare(s.source,['a.py'],raw);
    assert.equal(preview(initial,raw),initial);
  }
  fs.writeFileSync(s.patch,a+'+row\n'.repeat(14000));
  const brief=(phase)=>JSON.parse(fs.readFileSync(dispatch(s,phase)[0].file,'utf8'));
  assert(brief('review').context.first&&brief('final').context.first);
  assert(!brief('vote').context.first&&!brief('verify').context.first);
  s.config.reading='paged';
  const plain=brief('review');
  assert(!plain.context.first&&plain.context.map.pages[0][0]===1);
  assert.deepEqual(plain.context.map.pages,pages(fs.readFileSync(s.patch,'utf8')));
  assert(!brief('final').context.first);
  delete s.config.reading;
  s.config.intent='任务'.repeat(3000);
  const big=brief('review');assert(!big.context.first);assert.equal(big.context.map.pages[0][0],1);
  assert(!big.reading.includes('first.text'));
  s.config.reading='classic';assert(!brief('review').context.first);
});
