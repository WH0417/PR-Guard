'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {scan,focus}=require('../.agents/skills/pr-review/scripts/boundaries.cjs');
const {forSeat}=require('../.agents/skills/pr-review/scripts/runtime.cjs');
const {dispatch}=require('../.agents/skills/pr-review/scripts/dispatch.cjs');
const file='api.py';
test('changed default cues cover only declaration readers and cancel same-hunk moves',()=>{
  const detect=rows=>scan([file],diff(rows));
  for(const row of ['+    default=NOT_SET,','-field(default=lib.MISSING)','+entry.default = None']){
    const hints=detect([row]);
    assert.deepEqual(hints.defaults,[5]);
    assert.match(focus(hints,'edge'),/元数据/);
    assert.match(focus(hints,'final'),/元数据/);
    for(const role of ['main','risk','verify','vote'])assert.equal(focus(hints,role),undefined);
  }
  for(const rows of [['+  # default=NONE'],['+  text="default=NONE"'],['+default==NONE'],['-default=OLD','+ default=OLD']])
    assert(!focus(detect(rows),'edge'));
});
function diff(lines,name=file){
  const count=sign=>lines.filter(s=>s[0]===sign||s[0]===' ').length;
  return ['diff --git a/'+name+' b/'+name,'--- a/'+name,'+++ b/'+name,
    '@@ -1,'+count('-')+' +1,'+count('+')+' @@',...lines,''].join('\n');
}
const change=['-    if isinstance(payload, bytes):','+    if inspect.isgeneratorfunction(source):'];
test('boundary review uses patch coordinates and distinct roles, not verdicts',()=>{
  const hints=scan([file],diff(change));
  assert.deepEqual([...hints.tests],[['isgeneratorfunction',6]]);
  assert.deepEqual(hints.removed,[[5,'bytes']]);
  assert.match(focus(hints,'main'),/isgeneratorfunction/);
  assert(!focus(hints,'main').includes('bytes'));
  assert.match(focus(hints,'edge'),/bytes/);
  assert(!focus(hints,'edge').includes('isgeneratorfunction'));
  assert.match(focus(hints,'final'),/isgeneratorfunction.*bytes/);
  for(const role of ['risk','vote','verify','fix'])assert.equal(focus(hints,role),undefined);
});
test('guard in a deleted file survives same spelling elsewhere and pagination',()=>{
  const cut=diff([change[0]],'legacy.py').replace('+++ b/legacy.py','+++ /dev/null');
  const copy=diff(['+    if isinstance(payload, bytes):']);
  const patch=diff(['+'+'a'.repeat(36000)],'note.md')+cut+copy;
  const hints=scan(['note.md',file,'legacy.py'],patch);
  assert.deepEqual(hints.removed,[[10,'bytes']]);
  assert.equal(scan([file],patch).removed.length,0);
});
test('a same-hunk move cancels once, but inversion or changed tested variable remains',()=>{
  const guard='if isinstance(part, dict):';
  const expr='if inspect.iscoroutinefunction(x):';
  function both(pairs){return scan([file],diff(pairs))}
  assert(!focus(both(['-'+guard,'+  '+guard,'-'+expr,'+'+expr]),'final'));
  assert.equal(both(['-'+guard,'-'+guard,'+'+guard]).removed.length,1);
  assert.equal(both(['-'+guard,'+if not isinstance(part, dict):']).removed.length,1);
  assert(both(['-'+expr,'+'+expr.replace('(x)','(other)')]).tests.has('iscoroutinefunction'));
});
test('quoted UTF-8 filenames and compound predicates work without copying source strings',()=>{
  const name='组件.py';
  const quote=Buffer.from('组件').toString('latin1').replace(/./g,c=>'\\'+c.charCodeAt(0).toString(8));
  const patch=diff(['+if isasyncgenfunction(p) or inspect.isgeneratorfunction(q):'],name)
    .replace('a/'+name+' b/'+name,'"a/'+quote+'.py" "b/'+quote+'.py"').replaceAll('\n','\r\n');
  assert.deepEqual([...scan([name],patch).tests.keys()],['isasyncgenfunction','isgeneratorfunction']);
});
test('unchanged source, documentation, literals and comments never trigger these probes',()=>{
  const patch=diff(['+s = "inspect.iscoroutinefunction(fn)"','+# isasyncgenfunction(j)',
    ' if isinstance(item, list):','-# if isinstance(item, tuple):','+check() # isgeneratorfunction(j)']);
  assert(!focus(scan([file],patch),'final'));
  assert(!focus(scan(['manual.md'],diff(change,'manual.md')),'final'));
  assert(!focus(scan([file],diff(change,'unlisted.py')),'final'));
});
test('guard hints bounded and limited to built-in names',()=>{
  const inputs=Array.from({length:10},(_,i)=>'- and isinstance(v'+i+', int)');
  const hints=scan([file],diff(inputs));assert.equal(hints.removed.length,4);
  assert.equal(focus(hints,'edge').includes('v0'),false);
});
test('filtered callback measurements do not mutate a shared environment',()=>{
  const r={scope:'scope',observations:[{version:'3.9',callbacks:{flag:true}},{unavailable:'missing'}]};
  const redacted=forSeat(r,'risk');
  assert.deepEqual(redacted.observations,[{version:'3.9'},{unavailable:'missing'}]);
  assert.equal(forSeat(r,'main').observations[0].callbacks.flag,true);
  assert.equal(forSeat(r,'final').scope,forSeat(r,'main').scope);
  assert.equal(r.scope,'scope');
});
test('actual dispatch keeps boundaries out of ballots, retries read the new diff, no interpreter required',t=>{
  const home=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'boundary-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const source=path.join(home,'tree-1'),patch=path.join(home,'diff.patch');
  fs.mkdirSync(source);fs.writeFileSync(path.join(source,file),change[1].slice(1)+'\n');
  fs.writeFileSync(patch,diff(change));
  const s={home,root:home,source,patch,high:true,until:Date.now()+10000,
    config:{intent:'review',timeoutMs:10000},rounds:[{changed:[file],version:'1',scratch:source}]};
  const packets=phase=>dispatch(s,phase).map(j=>JSON.parse(fs.readFileSync(j.file)));
  for(const mode of ['classic','indexed','paged']){
    s.config.reading=mode;
    const [main,edge,risk]=packets('review');
    assert.match(main.boundaries,/isgeneratorfunction/);
    assert.deepEqual(main.environment.observations,[]);
    assert.match(edge.boundaries,/bytes/);assert(!risk.boundaries);
    assert.match(packets('final')[0].boundaries,/isgeneratorfunction.*bytes/);
    for(const phase of ['vote','verify','fix'])for(const p of packets(phase))assert(!p.boundaries&&!p.environment);
  }
  fs.writeFileSync(patch,diff(['-x','+y']));
  s.rounds.push({changed:[file],version:'2'});
  assert(packets('review').every(p=>!p.boundaries));
});
