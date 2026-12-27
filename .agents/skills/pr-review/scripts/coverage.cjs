#!/usr/bin/env node
'use strict';
// Stateless navigation only. Supply the original dispatch and ranges seen by
// this seat on this version. No reviewer logs or shared mutable state.
const fs=require('node:fs'),path=require('node:path');
const {isUtf8}=require('node:buffer');
const {createHash}=require('node:crypto');
const MAX_MAP=3072, MAX_INDEX=128*1024, MAX_PATCH=2097152;
const SINGLE_TEXT=12*1024,BATCH_TEXT=32*1024,MAX_METADATA=8*1024;
const valid=([a,b])=>Number.isSafeInteger(a)&&Number.isSafeInteger(b)&&a>=1&&a<=b;
const interval=r=>Array.isArray(r)&&r.length===2&&valid(r);
function merge(ranges){
  const out=[];
  for(const [a,b] of ranges.filter(interval).sort((a,b)=>a[0]-b[0])){
    const last=out.at(-1);
    if(last&&a<=last[1]+1)last[1]=Math.max(last[1],b);
    else out.push([a,b]);
  }
  return out;
}
// Both lists are sorted and disjoint. Walk the index once for all requests.
function subtract(want,known){
  const out=[];
  let k=0;
  for(let [lo,hi] of want){
    while(k<known.length&&known[k][0]<=hi){
      const [a,b]=known[k];
      if(a>lo)out.push([lo,a-1]);
      lo=Math.max(lo,b+1);
      if(b>=hi)break;
      k++;
    }
    if(lo<=hi)out.push([lo,hi]);
  }
  return out;
}
function gaps(ranges,lo,hi){
  return valid([lo,hi])?subtract([[lo,hi]],merge(ranges)):[];
}
function safe(name){
  return typeof name==='string'&&name.length<=1024&&!/[\\:*?"<>|\x00-\x1f\x7f-\x9f\u2028\u2029\ud800-\udfff\ufffd]/u.test(name)&&
    name.split('/').every(s=>s&&!/[ .]$/.test(s)&&!/^(?:\.git|git~\d+|role-team-output)$/i.test(s)&&
      !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(s));
}

// Verify BOTH counts against the displayed body. A preview may end midway
// through either side of a replacement, even after its last candidate line.
function hunk(text){
  const [header,...body]=text.split('\n');
  const m=/^-(\d{1,15})(?:,(\d{1,15}))? \+(\d{1,15})(?:,(\d{1,15}))? @@(?: |$)/.exec(header);
  if(!m)return;
  const start=Number(m[3]),count=Number(m[4]??1);
  let old=Number(m[2]??1),next=count;
  if((count&&!start)||(old&&!Number(m[1]))||(!old&&!count))return;
  for(const row of body){
    if(row==='\\ No newline at end of file')continue;
    if(!/^[-+ ]/.test(row))return;
    if(row[0]!=='+')old--;
    if(row[0]!=='-')next--;
  }
  if(!old&&!next)return count?[start,start+count-1]:null; // Verified pure deletion.
}
function addHeaders(names,name){
  function register(a,b){names.set(a+' '+b,{name,a,b});}
  register('a/'+name,'b/'+name);
  // Git's default core.quotePath octal-escapes non-ASCII UTF-8 bytes.
  if(/[^\x00-\x7f]/.test(name)){
    const q=Buffer.from(name).toString('latin1').replace(/[\x80-\xff]/g,c=>'\\'+c.charCodeAt(0).toString(8));
    register('"a/'+q+'"','"b/'+q+'"');
  }
}
function extract(changed,patch,limit,maxNames){
  if(!Array.isArray(changed)||typeof patch!=='string')return {coverage:{},partial:true};
  const names=new Map(),found=new Map(),verified=new Set();
  let partial=patch.length>MAX_PATCH||changed.length>maxNames;
  for(const name of changed.slice(0,maxNames)){
    if(!safe(name)){partial=true;continue;}
    addHeaders(names,name);
  }
  const chunks=('\n'+patch.slice(0,MAX_PATCH).replace(/\r\n/g,'\n')).split('\ndiff --git ');
  if(chunks[0].trim())partial=true;
  for(let i=1;i<chunks.length;i++){
    const final=i===chunks.length-1,whole=final&&chunks[i].endsWith('\n');
    const chunk=whole?chunks[i].slice(0,-1):chunks[i];
    if(/[\0\ufffd]/.test(chunk)){partial=true;continue;}
    const [meta,...parts]=chunk.split('\n@@ ');
    if(final&&!whole){partial=true;parts.pop();} // Final line could be a clipped addition.
    const [header,...rows]=meta.split('\n'),file=names.get(header);
    if(!file){partial=true;continue;}
    const {name,a,b}=file;
    if(rows.at(-1)?.startsWith('+++ ')){
      if(rows.pop().replace(/\t$/,'')!=='+++ '+b||
        !['--- '+a,'--- /dev/null'].includes(rows.pop()?.replace(/\t$/,''))){partial=true;continue;}
      if(!parts.length)partial=true;
    }
    // Unknown headers include deletions, binary patches, submodules and links.
    if(rows.some(row=>!/^(?:index [\da-f]+\.\.[\da-f]+(?: 100(?:644|755))?|(?:new file|old|new) mode 100(?:644|755))$/.test(row))){
      partial=true;continue;
    }
    if(!parts.length&&!rows.some(row=>row.startsWith('new ')))partial=true;
    verified.add(name);
    const ranges=found.get(name)||[];
    for(const part of parts){
      const range=hunk(part);
      if(range)ranges.push(range);
      else if(range===undefined)partial=true;
    }
    if(ranges.length)found.set(name,ranges);
  }
  const out=new Map();
  let left=limit-2;
  for(const [name,ranges] of found){
    const listed=[];
    let bytes=Buffer.byteLength(JSON.stringify(name))+3+(out.size?1:0);
    for(const pair of merge(ranges)){
      const size=JSON.stringify(pair).length+(listed.length?1:0);
      if(bytes+size>left){partial=true;break;}
      listed.push(pair);bytes+=size;
    }
    if(listed.length){out.set(name,listed);left-=bytes;}
  }
  return {coverage:Object.fromEntries(out),partial:partial||verified.size!==changed.length};
}
function coverage(changed,patch){
  return extract(changed,patch,MAX_MAP,512).coverage;
}
function coverageInfo(changed,patch){
  return extract(changed,patch,MAX_INDEX,4096);
}

function check(ok,reason){if(!ok)throw Error(reason);}
function read(file,max){
  const stat=fs.lstatSync(file);
  check(stat.isFile()&&stat.nlink===1&&fs.realpathSync.native(file)===file,'unsafe file or link');
  check(stat.size<=max,'file too large, inspect manually');
  const fd=fs.openSync(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));
  try{
    const actual=fs.fstatSync(fd);
    check(actual.dev===stat.dev&&actual.ino===stat.ino&&actual.nlink===1&&actual.size===stat.size,'file changed');
    const buf=Buffer.alloc(stat.size);
    check(fs.readSync(fd,buf)===stat.size&&isUtf8(buf)&&!buf.includes(0),'incomplete or binary file');
    return buf.toString('utf8');
  }finally{fs.closeSync(fd);}
}
const local=file=>!/^[/\\]{2}/.test(file)&&!file.slice(path.parse(file).root.length).includes(':');
const sha256=text=>createHash('sha256').update(text).digest('hex');
function validateCoverage(map){
  check(map&&typeof map==='object'&&[Object.prototype,null].includes(Object.getPrototypeOf(map))&&
    Buffer.byteLength(JSON.stringify(map))<=MAX_INDEX,
    'invalid coverage map');
  for(const [name,ranges] of Object.entries(map)){
    check(safe(name)&&Array.isArray(ranges),'invalid coverage entry');
    for(const pair of ranges)check(interval(pair),'invalid coverage range');
  }
}
function indexPath(home,sha){
  check(typeof sha==='string'&&/^[a-f0-9]{64}$/.test(sha),'invalid coverage reference');
  const dir=path.resolve(home);
  check(local(dir)&&fs.lstatSync(dir).isDirectory()&&fs.realpathSync.native(dir)===dir,'unsafe coverage directory');
  return path.join(dir,'coverage-'+sha+'.json');
}
function validateIndex(index,version){
  check(typeof version==='string'&&version.trim()&&index?.version===version,'coverage version mismatch');
  check(Object.keys(index).length===3&&typeof index.partial==='boolean','invalid coverage index');
  validateCoverage(index.coverage);
}
function loadIndex(home,version,sha){
  const text=read(indexPath(home,sha),MAX_INDEX+4096);
  check(sha256(text)===sha,'coverage digest mismatch');
  const index=JSON.parse(text);
  validateIndex(index,version);
  return index;
}
function saveIndex(home,version,info){
  const index={version,coverage:info.coverage,partial:info.partial};
  validateIndex(index,version);
  const text=JSON.stringify(index),sha=sha256(text),file=indexPath(home,sha);
  check(Buffer.byteLength(text)<=MAX_INDEX+4096,'coverage index too large');
  try{fs.writeFileSync(file,text,{flag:'wx',mode:0o600});}
  catch(e){
    if(e.code!=='EEXIST')throw e;
    loadIndex(home,version,sha); // Reuse only an intact, version-bound regular file.
  }
  return sha;
}

const format=ranges=>ranges.map(([a,b])=>a+'-'+b).join(',')||'none';
function parseRanges(text){
  check(text.length<=MAX_MAP,'too many ranges');
  return text.split(',').map(s=>{
    const pair=s.split('-').map(Number);
    check(/^[1-9]\d*-[1-9]\d*$/.test(s)&&interval(pair),'invalid line range');
    return pair;
  });
}
function requests(args,batch){
  const [name,first,last,seen='']=args;
  if(!batch){
    check([3,4].includes(args.length)&&safe(name),
      'usage: node coverage.cjs <task.json> <relative/path> <first> <last> [1-30,55-80]');
    const pair=[Number(first),Number(last)];
    check(/^[1-9]\d*$/.test(first)&&/^[1-9]\d*$/.test(last)&&valid(pair),'invalid line range');
    return new Map([[name,{want:[pair],prior:seen?parseRanges(seen):[]}]]);
  }
  check(args.length>1&&args.length<=66&&Buffer.byteLength(args.join('\n'))<=16384&&args.at(-1)!=='--seen',
    'usage: --batch path:1-30,55-80 [path:1-10 ...] [--seen path:2-4 ...] (max 16 files)');
  const files=new Map();
  let prior=false;
  for(const item of args.slice(1)){
    if(item==='--seen'){
      check(!prior&&files.size,'misplaced --seen');
      prior=true;continue;
    }
    const [file,ranges,...extra]=item.split(':');
    check(safe(file)&&ranges&&!extra.length,'invalid batch request');
    if(!files.has(file)){
      check(!prior,'unrequested file in --seen');
      check(files.size<16,'too many files, request a smaller batch');
      files.set(file,{want:[],prior:[]});
    }
    const req=files.get(file);
    (prior?req.prior:req.want).push(...parseRanges(ranges));
  }
  return files;
}
function supplied(pkt,name,lines){
  const shown=[];
  function include(n,text){
    if(n>=1&&lines[n-1]===text)shown.push([n,n]);
  }
  for(const entry of pkt.anchors||[])if(entry.file===name)
    for(const [n,text] of entry.rows)include(n,text);
  if(pkt.context?.completePatch)
    for(const entry of pkt.context.nearby||[])if(entry.file===name)
      for(const row of entry.selected.split('\n')){
        const match=/^([1-9]\d*) (.*)$/.exec(row);
        if(match)include(Number(match[1]),match[2]);
      }
  return shown;
}
function dispatch(task){
  const file=path.resolve(task),base=path.basename(file);
  check(/^pr[a-f0-9]{8}\.json$/.test(base)&&local(file),'invalid dispatch path');
  const pkt=JSON.parse(read(file,1048576)),token=pkt.output?.token;
  check(typeof pkt.version==='string'&&pkt.version.trim()&&typeof token==='string'&&/^[a-f0-9]{16}$/.test(token)&&
    base==='pr'+token.slice(0,8)+'.json'&&path.isAbsolute(pkt.root),'invalid dispatch');
  const root=path.resolve(pkt.root);
  check(path.dirname(root)===path.dirname(file)&&/^tree(?:-[1-9]\d*)?$/.test(path.basename(root))&&
    fs.lstatSync(root).isDirectory()&&fs.realpathSync.native(root)===root,'unsafe candidate tree');
  if(Object.hasOwn(pkt,'coverageRef')){
    try{return {root,pkt,...loadIndex(path.dirname(file),pkt.version,pkt.coverageRef)};}
    catch(e){throw Error('coverage index: '+(e.code||(e instanceof SyntaxError?'invalid JSON':e.message)));}
  }
  const coverage=Object.hasOwn(pkt,'coverage')?pkt.coverage:{};
  validateCoverage(coverage);
  return {root,pkt,coverage,partial:pkt.coveragePartial===true};
}
function sourceText(root,name,maxBytes=8388608){
  check(safe(name),'invalid source path');
  // Reject a directory junction before stat or realpath follows it to a
  // target outside the tree, including a network share on Windows.
  const parts=name.split('/'),leaf=parts.pop();
  let dir=root;
  for(const part of parts){
    dir=path.join(dir,part);
    check(fs.lstatSync(dir).isDirectory(),'unsafe directory or link');
  }
  return read(path.join(dir,leaf),maxBytes);
}
function sourceLines(root,name,maxBytes){
  const lines=sourceText(root,name,maxBytes).split(/\r?\n/);
  if(lines.at(-1)==='')lines.pop();
  return lines;
}
function appendSource(out,budget,lines,want,known){
  const added=[],past=[],present=[];
  let reason='';
  for(const [lo,hi] of merge(want)){
    if(lo<=lines.length)present.push([lo,Math.min(hi,lines.length)]);
    if(hi>lines.length)past.push([Math.max(lo,lines.length+1),hi]);
  }
  const missing=subtract(present,merge(known));
  scan:for(const [a,b] of missing){
    for(let i=a;i<=b;i++){
      const row=i+' '+lines[i-1]+'\n',size=Buffer.byteLength(row);
      if(size>budget.left||/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]/.test(row)){
        reason=size<=budget.limit&&size>budget.left?'output limit':'inspect line '+i+' manually (long or control characters)';
        break scan;
      }
      out.push(row);budget.left-=size;
      if(i===a)added.push([i,i]);else added.at(-1)[1]=i;
    }
  }
  out.push('added='+format(added)+'\n');
  if(reason)out.push('pending='+format(subtract(missing,added))+' ('+reason+')\n');
  if(past.length)out.push('pastEOF='+format(past)+'\n');
}
function cli(args){
  const [task,...specs]=args;
  // The legacy positional form can also refer to a file named "--batch".
  const batch=specs[0]==='--batch'&&!/^[1-9]\d*$/.test(specs[1]);
  const files=requests(specs,batch);
  const {root,coverage,partial,pkt}=dispatch(task);
  const limit=batch?BATCH_TEXT:SINGLE_TEXT;
  const out=partial?['partial=true\n']:[],budget={left:limit,limit};
  for(const [name,{want,prior}] of files){
    if(batch)out.push('file='+name+'\n');
    const shown=Object.hasOwn(coverage,name)?coverage[name]:[];
    try{
      const lines=sourceLines(root,name);
      appendSource(out,budget,lines,want,[...shown,...prior,...supplied(pkt,name,lines)]);
    }
    catch(e){throw Error(name+': '+(e.code||e.message));}
  }
  const result=out.join('');
  check(Buffer.byteLength(result)-(limit-budget.left)<=MAX_METADATA,'too many gaps, request a smaller range');
  return result;
}
if(require.main===module){
  try{process.stdout.write(cli(process.argv.slice(2)));}
  catch(e){console.error(e.code|| (e instanceof SyntaxError?'invalid dispatch':e.message));process.exitCode=1;}
}
module.exports={sourceText,sourceLines,addHeaders,coverage,coverageInfo,saveIndex,loadIndex,gaps,merge};
