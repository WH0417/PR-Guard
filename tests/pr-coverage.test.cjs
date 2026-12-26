'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {spawnSync}=require('node:child_process');
const {createHash}=require('node:crypto');
const script=require.resolve('../.agents/skills/pr-review/scripts/coverage.cjs');
const {coverage,coverageInfo,saveIndex,loadIndex,merge,gaps}=require(script);
const section=name=>'diff --git a/'+name+' b/'+name+'\n';
const one='@@ -1 +1 @@\n-old\n+new\n';

test('one-based interval arithmetic clips without mutating caller state',()=>{
  const source=[[9,10],[2,4],[12,16],[4,6],[8,8],[6,6]],copy=structuredClone(source);
  assert.deepEqual(merge(source),[[2,6],[8,10],[12,16]]);
  assert.deepEqual(gaps(source,1,13),[[1,1],[7,7],[11,11]]);
  assert.deepEqual(gaps(source,4,6),[]);
  assert.deepEqual(gaps(source,11,11),[[11,11]]);
  assert.deepEqual(gaps(source,20,24),[[20,24]]);
  assert.deepEqual(gaps([null,[0,3],[2,1],['1',9],[3,4,5]],1,3),[[1,3]]);
  assert.deepEqual(source,copy);
});
test('Git context and additions count once, zero-count deletions never cover a candidate line',()=>{
  const patch=section('a')+'index abcd..cdef 100644\n--- a/a\n+++ b/a\n'+
    '@@ -4,3 +4,4 @@ foo\n before\n-old\n+new\n+more\n after\n'+
    '@@ -7 +8 @@\n-old\n+new\n@@ -12,2 +12,0 @@\n-o\n-k\n'+
    '@@ -18 +17 @@\n-old\n\\ No newline at end of file\n+n\n\\ No newline at end of file\n'+
    section('b')+'new file mode 100644\n--- /dev/null\n+++ b/b\n@@ -0,0 +1,2 @@\n+\n+++ hello\n';
  assert.deepEqual(coverage(['b','a'],patch),{a:[[4,8],[17,17]],b:[[1,2]]});
  assert.deepEqual(coverage(['b'],patch.replaceAll('\n','\r\n')),{b:[[1,2]]});
});
test('unverified names, deletions, binary data and non-regular entries are omitted',()=>{
  for(const meta of ['deleted file mode 100644','--- a/a\n+++ /dev/null','--- a/a\n+++ b/b',
    '--- a/b\n+++ b/a','--- a/a','+++ b/a','GIT binary patch','Binary files a/a and b/a differ',
    'new file mode 120000','index aaaa..cccc 160000']){
    assert.deepEqual(coverage(['a'],section('a')+meta+'\n'+one),{});
  }
  assert.deepEqual(coverage(['a'],'diff --git a/b b/a\n'+one+section('a')+one.replace('new','n\0ew')),{});
  for(const name of ['../foo','a:stream','x/.git/HEAD','c:/file','/abs','a\\b','nul.txt','dir./x']){
    assert.deepEqual(coverage([name],section(name)+one),{});
  }
});
test('incomplete or overfull bodies do not claim the header range',()=>{
  for(const part of ['@@ -2,2 +2 @@\n-x\n+y\n','@@ -2 +2,2 @@\n-x\n+y\n','@@ -2 +2 @@\n-x\n+y',
    '@@ -2 +2 @@\n-x\n+y\n+extra\n','@@ -2 +2 @@\n...\n','@@ -2 +0 @@\n-x\n+y\n']){
    assert.deepEqual(coverage(['a'],section('a')+one+part),{a:[[1,1]]});
  }
  assert.deepEqual(coverage(['a'],section('a')+one+'@@ -2 +2 @@\n-x\n+'+'y'.repeat(2100000)+'\n'),{a:[[1,1]]});
});
test('Git octal UTF-8, spaces and special object keys are exact, JSON stays bounded',()=>{
  const q='\\344\\270\\255',quoted='diff --git "a/'+q+'" "b/'+q+'"\n--- "a/'+q+'"\n+++ "b/'+q+'"\n';
  const patch=quoted+one+section('a b')+'--- a/a b\t\n+++ b/a b\t\n'+one+section('__proto__')+one;
  assert.deepEqual(coverage(['中','a b','__proto__'],patch),{'中':[[1,1]],'a b':[[1,1]],['__proto__']:[[1,1]]});
  const files=Array.from({length:400},(_,i)=>'长路径'+i);
  const map=coverage(files,files.map(s=>section(s)+one).join(''));
  assert(Buffer.byteLength(JSON.stringify(map))<=3072);
  assert(Object.keys(map).length>0&&Object.keys(map).length<files.length);
  for(const range of Object.values(map))assert.deepEqual(range,[[1,1]]);
});
test('expanded index retains ranges beyond 3 KiB and marks truncation within a single file',()=>{
  const files=Array.from({length:600},(_,i)=>'长路径'+i);
  const full=coverageInfo(files,files.map(s=>section(s)+one).join(''));
  assert.equal(full.partial,false);
  assert.deepEqual(Object.keys(full.coverage),files);
  assert(Buffer.byteLength(JSON.stringify(full.coverage))>3072);
  const parts=Array.from({length:14000},(_,i)=>'@@ -'+(2*i+1)+' +'+(2*i+1)+' @@\n-x\n+y\n');
  const {coverage:{a},partial}=coverageInfo(['a'],section('a')+parts.join(''));
  assert.equal(partial,true);
  assert(a.length>10000&&a.length<parts.length);
  const size=Buffer.byteLength(JSON.stringify({a}));
  assert(size<=128*1024&&size>128*1024-15);
  assert.deepEqual(a.at(-1),[2*a.length-1,2*a.length-1]);
});
test('partial coverage retains verified hunks only and distinguishes pure deletion from clipping',()=>{
  const prefix=section('a')+one;
  assert.deepEqual(coverageInfo(['a'],prefix+'@@ -2 +1,0 @@\n-x\n'),{coverage:{a:[[1,1]]},partial:false});
  for(const tail of ['@@ -2 +2 @@\n-x\n+y','@@ -2 +2 @@\n-x\n','@@ -2 +2 @@\n-x\n+y\n+z\n',
    '@@ -2 +2 @@\n-x\n+'+'y'.repeat(2100000)+'\n',section('b')+one,section('a')+'GIT binary patch\n']){
    assert.deepEqual(coverageInfo(['a'],prefix+tail),{coverage:{a:[[1,1]]},partial:true});
  }
  assert.equal(coverageInfo(['a','missing'],prefix).partial,true);
  assert.equal(coverageInfo(['../x'],section('../x')+one).partial,true);
  assert.equal(coverageInfo(['a'],'').partial,true);
});

function fixture(t){
  const tmp=fs.realpathSync.native(os.tmpdir()),home=fs.mkdtempSync(path.join(tmp,'pr-coverage-'));
  t.after(()=>{
    assert.equal(path.dirname(fs.realpathSync.native(home)),tmp);
    assert.equal(fs.realpathSync.native(home),home);
    fs.rmSync(home,{recursive:true,maxRetries:3});
  });
  const root=path.join(home,'tree-1'),file=path.join(home,'prabc123de.json');
  fs.mkdirSync(root);
  const packet={version:'one',root,changed:['a'],output:{token:'abc123de11223344'},coverage:{a:[[2,3],[5,5]]}};
  const write=overrides=>fs.writeFileSync(file,JSON.stringify({...packet,...overrides}));
  write();
  fs.writeFileSync(path.join(root,'a'),'start\r\nnot returned\nnot returned\n中\nnot returned\n\nend');
  const invoke=(...args)=>spawnSync(process.execPath,[script,file,...args],{encoding:'utf8',windowsHide:true,timeout:5000});
  const run=(name,lo=1,hi=7,prior='')=>invoke(name,String(lo),String(hi),prior);
  const batch=(...args)=>invoke('--batch',...args);
  return {root,home,file,write,run,batch};
}
test('coverage files bind exact content and version, reuse only intact files and never overwrite on failure',t=>{
  const {home}=fixture(t),info=coverageInfo(['中'],section('中')+one);
  const sha=saveIndex(home,'one',info),file=path.join(home,'coverage-'+sha+'.json');
  const raw=fs.readFileSync(file);
  assert.match(sha,/^[a-f0-9]{64}$/);
  assert.equal(createHash('sha256').update(raw).digest('hex'),sha);
  assert.deepEqual(JSON.parse(raw),{version:'one',...info});
  assert.deepEqual(loadIndex(home,'one',sha),{version:'one',...info});
  assert.throws(()=>loadIndex(home,'two',sha),/version/);
  assert.equal(saveIndex(home,'one',info),sha);
  assert.notEqual(saveIndex(home,'two',info),sha);
  assert.notEqual(saveIndex(home,'one',{...info,partial:true}),sha);
  fs.appendFileSync(file,' ');
  assert.throws(()=>loadIndex(home,'one',sha),/digest/);
  assert.throws(()=>saveIndex(home,'one',info),/digest/);
  assert.equal(fs.readFileSync(file,'utf8'),raw.toString()+' ');
});
test('reject invalid index entries, malformed references, oversized maps and linked indexes',t=>{
  const {home}=fixture(t),info=coverageInfo(['a'],section('a')+one);
  for(const coverage of [{a:[[0,1]]},{a:[[2,1]]},{a:[[2,3,4]]},{a:Array(1)},{'../x':[[1,1]]},null,[],new Map(),
    {a:Array(22000).fill([1,1])}]){
    assert.throws(()=>saveIndex(home,'one',{coverage,partial:false}),/coverage/);
  }
  assert.throws(()=>saveIndex(home,'one',{coverage:{}}),/coverage/);
  for(const sha of ['../x','A'.repeat(64),'a'.repeat(63),{},null])assert.throws(()=>loadIndex(home,'one',sha),/reference/);
  const bad=JSON.stringify({version:'one',coverage:{a:[[1,0]]},partial:false});
  const forged=createHash('sha256').update(bad).digest('hex');
  fs.writeFileSync(path.join(home,'coverage-'+forged+'.json'),bad);
  assert.throws(()=>loadIndex(home,'one',forged),/coverage/);
  const sha=saveIndex(home,'one',info);
  fs.linkSync(path.join(home,'coverage-'+sha+'.json'),path.join(home,'hard'));
  assert.throws(()=>loadIndex(home,'one',sha),/link/);
  assert.throws(()=>saveIndex(home,'one',info),/link/);
});
test('CLI resolves only the referenced local index, warns on partial data and fails without fallback',t=>{
  const {home,run,write,batch}=fixture(t);
  const coverageRef=saveIndex(home,'one',{coverage:{a:[[4,4]]},partial:true});
  write({coverageRef});
  assert.equal(run('a',3,5).stdout,'partial=true\n3 not returned\n5 not returned\nadded=3-3,5-5\n');
  assert.equal(batch('a:4-4').stdout,'partial=true\nfile=a\nadded=none\n');
  write({coveragePartial:true});
  assert.equal(batch('a:4-4').stdout,'partial=true\nfile=a\n4 中\nadded=4-4\n');
  for(const props of [{coverageRef:null},{coverageRef:'../fake'},{coverageRef:'0'.repeat(64)},{coverageRef,version:'two'}]){
    write(props);
    const r=batch('a:1-5');
    assert.equal(r.status,1);assert.equal(r.stdout,'');assert.match(r.stderr,/coverage index/);
  }
  write({coverageRef});
  fs.appendFileSync(path.join(home,'coverage-'+coverageRef+'.json'),'\n');
  const r=run('a');
  assert.equal(r.status,1);assert.equal(r.stdout,'');assert.match(r.stderr,/digest/);
});
test('batch merges requests and seat-local prior ranges per file, preserving holes, order and EOF',t=>{
  const {root,home,batch}=fixture(t);
  fs.mkdirSync(path.join(root,'src'));
  fs.writeFileSync(path.join(root,'src','b 乙.py'),'one\ntwo\nthree\nfour\nfive\nsix\nseven\n');
  const result=batch('a:7-8,1-1','src/b 乙.py:1-3,5-9,11-12','a:4-6,5-8','--seen','a:4-4,9-20','src/b 乙.py:2-2,5-5','src/b 乙.py:3-3');
  assert.equal(result.status,0,result.stderr);
  assert.equal(result.stdout,'file=a\n1 start\n6 \n7 end\nadded=1-1,6-7\npastEOF=8-8\n'+
    'file=src/b 乙.py\n1 one\n6 six\n7 seven\nadded=1-1,6-7\npastEOF=8-9,11-12\n');
  assert.equal(batch('a:2-4,6-7','--seen','a:1-7').stdout,'file=a\nadded=none\n');
  assert.equal(batch('a:4-4').stdout,'file=a\n4 中\nadded=4-4\n');
  assert.deepEqual(fs.readdirSync(home).sort(),['prabc123de.json','tree-1']);
});
test('batch uses late entries from an expanded index and the positional CLI still accepts a file called --batch',t=>{
  const {home,root,write,batch,run}=fixture(t);
  const hunks=Array.from({length:600},(_,i)=>'@@ -'+(2*i+1)+' +'+(2*i+1)+' @@\n-x\n+y\n');
  const info=coverageInfo(['--batch'],section('--batch')+hunks.join(''));
  const coverageRef=saveIndex(home,'one',info);
  write({coverage:undefined,coverageRef});
  fs.writeFileSync(path.join(root,'--batch'),'y\nz\n'.repeat(600));
  assert.equal(batch('--batch:2-4,1197-1201','--seen','--batch:2-1198').stdout,
    'file=--batch\n1200 z\nadded=1200-1200\npastEOF=1201-1201\n');
  assert.equal(run('--batch',1198,1200).stdout,'1198 z\n1200 z\nadded=1198-1198,1200-1200\n');
});
test('batch shares one UTF-8 output budget and reports all pending ranges, even in later files',t=>{
  const {root,batch}=fixture(t);
  for(const file of ['x','y'])fs.writeFileSync(path.join(root,file),('数'.repeat(2650)+'\n').repeat(8));
  const r=batch('x:1-3','y:1-3,5-6,8-10','--seen','y:2-2');
  assert.equal(r.status,0,r.stderr);
  assert(Buffer.byteLength(r.stdout)>30000&&Buffer.byteLength(r.stdout)<=40960&&!r.stdout.includes('\ufffd'));
  assert.match(r.stdout,/added=1-3\nfile=y\n1 数+\nadded=1-1\npending=3-3,5-6,8-8 \(output limit\)\npastEOF=9-10\n$/);
  fs.writeFileSync(path.join(root,'x'),'ok\nbad\x1b\nlast\n');
  assert.match(batch('x:1-3','a:4-4').stdout,/added=1-1\npending=2-3 .*manually.*\nfile=a\n4 中\nadded=4-4\n$/);
});
test('batch does not emit partial successes for malformed requests, unsafe files or excessive metadata',t=>{
  const {root,write,batch}=fixture(t);
  for(const args of [[],['a:1-3','missing:1-1'],['a:1-3','../x:1-3'],['a:1-3','a:x:1-3'],['a:1-2,3-2'],
    ['a:1-3','--seen'],['a:1-2','--seen','b:1-1'],['a:1-2','--seen','a:2-1'],['a:1-3','--seen','a:1-2','--seen','a:1-1'],
    ['a:1-9007199254740992'],Array.from({length:17},(_,i)=>'x'+i+':1-3')]){
    const r=batch(...args);
    assert.equal(r.status,1,JSON.stringify(args));assert.equal(r.stdout,'');assert(r.stderr);
  }
  fs.writeFileSync(path.join(root,'x'),'ok\n'.repeat(6000));
  write({coverage:{x:Array.from({length:3000},(_,i)=>[i*2+1,i*2+1])}});
  const r=batch('x:1-6000');
  assert.equal(r.status,1);assert.equal(r.stdout,'');assert.match(r.stderr,/smaller range/);
});
test('CLI reports only new lines, carries no state and clips EOF, including empty files',t=>{
  const {root,home,run,write}=fixture(t);
  const first=run('a',1,20,'4-4,7-7');
  assert.equal(first.status,0,first.stderr);
  assert.equal(first.stdout,'1 start\n6 \nadded=1-1,6-6\npastEOF=8-20\n');
  assert.equal(run('a',1,7,'1-1,4-4,6-7').stdout,'added=none\n');
  assert.equal(run('a').stdout,'1 start\n4 中\n6 \n7 end\nadded=1-1,4-4,6-7\n');
  write({coverage:undefined});
  fs.mkdirSync(path.join(root,'src'));
  fs.writeFileSync(path.join(root,'src','other'),'outside diff\n');
  assert.equal(run('src/other').stdout,'1 outside diff\nadded=1-1\npastEOF=2-7\n');
  fs.writeFileSync(path.join(root,'src','other'),'');
  assert.equal(run('src/other').stdout,'added=none\npastEOF=1-7\n');
  assert.deepEqual(fs.readdirSync(home).sort(),['prabc123de.json','tree-1']);
  assert.deepEqual(fs.readdirSync(root).sort(),['a','src']);
});
test('CLI leaves oversized rows and unreturned pages pending, never splits UTF-8',t=>{
  const {root,run}=fixture(t);
  fs.writeFileSync(path.join(root,'x'),'ok\n'+'数'.repeat(20000)+'\nlast\n');
  assert.match(run('x',1,3).stdout,/^1 ok\nadded=1-1\npending=2-3 .*manually/);
  fs.writeFileSync(path.join(root,'x'),('数'.repeat(1000)+'\n').repeat(8));
  const {stdout}=run('x',1,8);
  assert(Buffer.byteLength(stdout)<16384&&!stdout.includes('\ufffd'));
  assert.match(stdout,/added=1-4\npending=5-8 \(output limit\)/);
});
test('CLI rejects traversal, ADS, links, binaries, bad ranges and unbound dispatches',t=>{
  const {root,home,run,write}=fixture(t);
  const other=path.join(home,'other');fs.mkdirSync(other);
  fs.writeFileSync(path.join(other,'private'),'sentinel');
  fs.linkSync(path.join(other,'private'),path.join(root,'hard'));
  fs.symlinkSync(other,path.join(root,'jump'),process.platform==='win32'?'junction':'dir');
  fs.writeFileSync(path.join(root,'binary'),'sentinel\0');
  function reject(...args){
    const r=run(...args);
    assert.equal(r.status,1,JSON.stringify(args));
    assert.equal(r.stdout,'');assert(!r.stderr.includes('sentinel'));
  }
  for(const name of ['../other/private','a:stream','jump/private','hard','binary','a/../a'])reject(name);
  reject('a',1,7,'2-1');
  reject('a',0,1);
  write({output:{token:'ffffffff11223344'}});reject('a');
  write({root:other});reject('private');
  write({version:''});reject('a');
});
