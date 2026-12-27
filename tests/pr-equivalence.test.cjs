'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const cp=require('node:child_process'),{createHash}=require('node:crypto');
const {observeEquality}=require('../.agents/skills/pr-review/scripts/equivalence.cjs');
const {dispatch}=require('../.agents/skills/pr-review/scripts/dispatch.cjs');
const name='mod.py',before='out = flag or (compute(item))',after='out = flag or compute(item)';
function patch(body='-'+before+'\n+'+after,range='-1 +1',file=name,index=''){
  return 'diff --git a/'+file+' b/'+file+'\n'+index+'--- a/'+file+'\n+++ b/'+file+
    '\n@@ '+range+' @@\n'+body+'\n';
}
function fixture(t,tool=process.execPath){
  const tmp=fs.realpathSync.native(os.tmpdir()),home=fs.mkdtempSync(path.join(tmp,'ast-pr-'));
  t.after(()=>{
    assert.equal(path.dirname(fs.realpathSync.native(home)),tmp);
    fs.rmSync(home,{recursive:true,force:true});
  });
  const source=path.join(home,'tree-1'),file=path.join(source,name);
  fs.mkdirSync(source);fs.writeFileSync(file,after+'\n');
  const s={source,home,root:home,high:true,patch:path.join(home,'diff.patch'),until:Date.now()+10000,
    config:{pythonRuntimes:[tool],intent:'review',timeoutMs:10000},rounds:[{changed:[name],version:'v1'}]};
  return {s,file,run:(raw,r={})=>observeEquality(s,{changed:[name],...r},raw)};
}
function probe(t,stdout='3.11.0\n'){
  return t.mock.method(cp,'spawnSync',()=>({status:0,stdout,stderr:''})).mock;
}
test('one isolated probe per round, bounded data on stdin only, no ballot hints',t=>{
  const {s}=fixture(t),mock=probe(t);
  fs.writeFileSync(s.patch,patch());
  // The general runtime inventory is independent of the AST probe.
  s.rounds[0].runtime=null;
  const packets=phase=>dispatch(s,phase).map(job=>JSON.parse(fs.readFileSync(job.file)));
  const review=packets('review');
  assert.equal(review.length,3);
  for(const p of [...review,...packets('final')]){
    assert.match(p.equality,/3\.11\.0.*mod\.py.*第 1 行.*整文件 AST 相同.*位置.*注释指令.*生成物.*文档.*放行/);
    assert.equal(p.equality,review[0].equality);
    assert.equal(p.context.diff,patch());
  }
  for(const p of packets('vote'))assert(!p.equality);
  assert.equal(mock.callCount(),1);
  const [tool,args,opts]=mock.calls[0].arguments;
  assert.equal(tool,fs.realpathSync.native(process.execPath));
  assert.deepEqual(args.slice(0,4),['-I','-S','-B','-c']);
  assert.equal(args.length,5);assert(!args[4].includes('compute'));
  assert.equal(opts.input,before+'\n\0'+after+'\n');
  assert(!opts.env.PYTHONPATH&&!opts.env.PATH&&!opts.shell);
  assert.equal(opts.cwd,path.dirname(tool));
  assert(opts.maxBuffer<=1024&&opts.timeout>0&&opts.timeout<=1200);
});
test('skip ordinary edits, incomplete hunks, drift, excess data or missing authorization without spawning',t=>{
  const {s,file,run}=fixture(t),mock=probe(t),raw=patch();
  for(const bad of [raw.replace('flag','other'),raw.slice(0,-1),raw+raw,
    patch('-'+before+'\n+'+after+'\n extra','-1,2 +1,2'),raw.replace('-1 +1','-1 +2'),
    raw.replace('-1 +1','-1,2 +1'),raw.replace('---','index deadbeef..feedface 100644\n---'),
    raw.replace('---','old mode 100755\nnew mode 100644\n---'),raw.replace('+++ b/mod.py','+++ b/t.py'),
    raw+'\\ No newline at end of file\n',raw+' '.repeat(8193),raw.replace('flag','\ufffd')])
    assert.equal(run(bad),undefined);
  for(const changed of [[],[name,'b.py'],['module.js']])assert.equal(run(raw,{changed}),undefined);
  assert.equal(run(raw,{endings:{}}),undefined);
  fs.writeFileSync(file,'#'.repeat(200000)+'\n'+after+'\n');
  assert.equal(run(raw.replace('-1 +1','-2 +2')),undefined);
  for(const prefix of ['# coding: latin-1\n','\0\n']){
    fs.writeFileSync(file,prefix+after+'\n');
    assert.equal(run(raw.replace('-1 +1','-2 +2')),undefined);
  }
  fs.writeFileSync(file,after+'\n');
  for(const tools of [undefined,[],['python'],[file],[s.patch]]){
    s.config.pythonRuntimes=tools;assert.equal(run(raw),undefined);
  }
  s.config.pythonRuntimes=[process.execPath];s.until=0;
  assert.equal(run(raw),undefined);assert.equal(mock.callCount(),0);
});
test('reject traversal, linked directories and hard links before spawning',t=>{
  const {s,run}=fixture(t),mock=probe(t),outside=path.join(s.home,'elsewhere');
  fs.mkdirSync(outside);fs.writeFileSync(path.join(outside,name),after+'\n');
  fs.linkSync(path.join(outside,name),path.join(s.source,'alias.py'));
  fs.symlinkSync(outside,path.join(s.source,'link'),process.platform==='win32'?'junction':'dir');
  for(const f of ['../elsewhere/mod.py','..\\elsewhere\\mod.py','link/mod.py','alias.py','/mod.py'])
    assert.equal(run(patch(undefined,undefined,f),{changed:[f]}),undefined);
  assert.equal(mock.callCount(),0);
});
test('failed or noisy Python cannot publish source or tool output',t=>{
  const {run}=fixture(t),mock=probe(t,'3.10.0\nextra\n');
  assert.equal(run(patch()),undefined);
  for(const failure of [{status:1},{stderr:'SyntaxWarning'},{error:new Error('timeout')}]){
    mock.mockImplementation(()=>({status:0,stdout:'3.11.0\n',...failure}));
    assert.equal(run(patch()),undefined);
  }
  assert.equal(mock.callCount(),4);
});

// Only tests discover the local Python installation. Production uses the
// caller's explicitly configured and validated executable.
const tool=(process.env.PATH||'').split(path.delimiter).filter(d=>path.isAbsolute(d)&&!/^[/\\]{2}/.test(d))
  .map(dir=>path.join(dir,process.platform==='win32'?'python.exe':'python3'))
  .find(p=>fs.statSync(p,{throwIfNoEntry:false})?.isFile()&&!/WindowsApps/i.test(p));
test('real parser verifies both complete blobs and never imports or runs the candidate',{skip:!tool},t=>{
  const {s,run,file}=fixture(t,tool);
  const frame="raise RuntimeError('do not run')\r\n# 示例\r\n";
  const old=frame+before+'\r\n',next=frame+after+'\r\n';
  fs.writeFileSync(file,next);
  fs.writeFileSync(path.join(s.source,'ast.py'),'raise AssertionError()');
  const id=data=>createHash('sha1').update('blob '+Buffer.byteLength(data)+'\0'+data).digest('hex').slice(0,12);
  const raw=patch(' # 示例\r\n-'+before+'\r\n+'+after+'\r','-2,2 +2,2',name,
    'index '+id(old)+'..'+id(next)+' 100644\n');
  assert.match(run(raw),/CPython 3\.\d+\.\d+.*第 3 行.*AST 相同/);
  fs.writeFileSync(file,next.replace('do not run','drift'));
  assert.equal(run(raw),undefined);
  assert.deepEqual(fs.readdirSync(s.source).sort(),['ast.py',name]);
});
test('real AST handles comments and rejects precedence, calls, literals, type comments and parse errors',{skip:!tool},t=>{
  const {file,run}=fixture(t,tool);
  fs.writeFileSync(file,'# sample\nx=1\n');
  assert.match(run(patch('+# sample\n x=1','-1 +1,2')),/AST 相同/);
  for(const [a,b] of [['x=(a+b)*c','x=a+b*c'],['x=fn()','x=fn'],['x="#a"','x="#b"'],
    ['x=1 # type: int','x=1 # type: str'],['x=(a','x=a']]){
    fs.writeFileSync(file,b+'\n');
    assert.equal(run(patch('-'+a+'\n+'+b)),undefined);
  }
  fs.writeFileSync(file,after+'\nsyntax error\n');
  assert.equal(run(patch()),undefined);
});
