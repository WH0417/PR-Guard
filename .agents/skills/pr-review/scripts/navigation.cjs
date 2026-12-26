'use strict';
// A navigation aid for a materialized candidate tree. No verdicts, generated
// tests, author history, executable imports or previous reviewers' output.
const fs=require('node:fs'),path=require('node:path');
const digest=require('./digest.cjs');
const {excerpt}=require('./context.cjs');
const {isUtf8}=require('node:buffer');
const FULL=24576, MAX_MAP=3200;
const code=/\.(?:py|[cm]?[jt]sx?|go|rs|java|cpp|cs|rb)$/i;
const hidden=/(?:^|\/)(?:\.|role-team-output(?:\/|$)|node_modules\/|vendor\/|dist\/|build\/)/i;
const declaration=/^\s*(?:(?:export|default|public|private|static|async|pub)\s+)*(?:def|function|class|fn|func|interface)\s+([A-Za-z_]\w*)/;
const symbols=/\b([A-Za-z_]\w{3,80})\s*\(/g;

function index(root,changed,patch){
  const chunks=patch.split(/^diff --git /m).slice(1);
  const ranges=[],calls=new Set(),defs=new Set(),spots=[],frequencies=new Map();
  const files=new Set(changed);
  const dirs=new Set(), parents=new Set(), modules=new Set();
  // Sections refer to positions in the original diff, never assume a quoted
  // Git path equals a native path. Mark very large inputs as partial.
  let start=1;
  for(const [i,chunk] of chunks.entries()){
    const lines=chunk.split('\n'),end=start+lines.length-1-(chunk.endsWith('\n')?1:0);
    if(i<96)ranges.push([start,end]);
    start=end+1;
    const file=changed[i];
    if(!file||!code.test(file)||!chunk.startsWith('a/'+file+' b/'+file+'\n'))continue;
    const dir=path.posix.dirname(file);
    dirs.add(dir==='.'?'':dir);
    for(const line of lines){
      if(!line.startsWith('+')||line.startsWith('+++')||line.length>1024)continue;
      const imported=file.endsWith('.py')&&line.match(/^\+\s*(?:from|import)\s+([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\b/)?.[1];
      if(imported){
        const base=imported.replaceAll('.','/');
        modules.add(base+'.py');modules.add(base+'/__init__.py');
      }
      const name=line.slice(1).match(declaration)?.[1];
      if(name)defs.add(name);
      for(const [,call] of line.matchAll(symbols))if(calls.size<600)calls.add(call);
    }
  }
  for(const name of [...dirs,...modules]){
    let prefix='';
    for(const segment of name.split('/')){
      prefix=prefix?prefix+'/'+segment:segment;
      parents.add(prefix);
    }
  }
  let remaining=2097152,scanned=0,visited=0;
  const folders=[''];
  while(folders.length&&scanned<32&&remaining>0&&visited<2500&&(calls.size||defs.size)){
    const rel=folders.shift();
    const dir=path.resolve(root,rel);
    if(fs.realpathSync.native(dir)!==dir)continue;
    for(const entry of fs.readdirSync(dir,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){
      if(++visited>2500||scanned>=32||remaining<=0)break;
      const name=rel?rel+'/'+entry.name:entry.name;
      if(hidden.test(name)||entry.isSymbolicLink())continue;
      if(entry.isDirectory()){if(parents.has(name))folders.push(name);continue;}
      if(!dirs.has(rel)&&!modules.has(name))continue;
      if(files.has(name)||!code.test(name)||!entry.isFile()||name.length>220)continue;
      const file=path.resolve(root,name);
      if(!file.startsWith(root+path.sep)||fs.realpathSync.native(file)!==file)continue;
      const stat=fs.lstatSync(file);
      if(!stat.isFile()||stat.size>Math.min(remaining,524288))continue;
      const buf=fs.readFileSync(file);
      remaining-=buf.length;scanned++;
      if(buf.includes(0)||!isUtf8(buf))continue;
      const hits=[];
      for(const [i,line] of buf.toString('utf8').split(/\r?\n/).entries()){
        if(line.length>1024||hits.length>=10)continue;
        const def=line.match(declaration)?.[1];
        if(def&&calls.has(def))hits.push([i+1,def,'def']);
        else if(!def)for(const [,call] of line.matchAll(symbols))if(defs.has(call)){
          hits.push([i+1,call,'use']);break;
        }
      }
      if(hits.length){
        spots.push({file:name,hits});
        for(const symbol of new Set(hits.map(h=>h[1])))frequencies.set(symbol,(frequencies.get(symbol)||0)+1);
      }
    }
  }
  const map={sections:ranges,sectionCount:chunks.length,external:[],scanned,partial:true};
  for(const spot of spots.sort((a,b)=>Number(b.hits.some(h=>h[2]==='def'))-Number(a.hits.some(h=>h[2]==='def')))){
    spot.hits=spot.hits.filter(h=>frequencies.get(h[1])<=4);
    if(!spot.hits.length)continue;
    if(JSON.stringify(map).length+JSON.stringify(spot).length>=MAX_MAP)break;
    map.external.push(spot);
  }
  return map;
}

// One-based inclusive lines. An oversized line stands alone and must be
// inspected in slices. An ending newline does not create an extra Git line.
function pages(patch,limit=28672){
  const out=[];
  let first=1,row=0,size=0;
  for(const match of patch.matchAll(/[^\n]*\n|[^\n]+$/g)){
    const bytes=Buffer.byteLength(match[0]);
    if(size&&size+bytes>limit){
      out.push([first,row]);first=row+1;size=0;
      if(out.length>=128)return;
    }
    size+=bytes;row++;
  }
  if(size)out.push([first,row]);
  return out;
}

// Build the accelerated view once per dispatch. Leave the authenticated
// source pack intact for fallback, voting, repair and verification.
function preview(ctx,patch){
  if(ctx.completePatch||!ctx.map?.pages||ctx.map.pages.length<2)return ctx;
  const capacity=18432;
  let end=0,lines=0,left=capacity;
  for(const [line] of patch.matchAll(/[^\n]*\n|[^\n]+$/g)){
    left-=Buffer.byteLength(JSON.stringify(line))-2;
    if(left<0)break;
    lines++;end+=line.length;
  }
  if(!lines||end===patch.length)return ctx;
  const rest=patch.slice(end);
  // Dense punctuation, escapes and non-ASCII text cost more per page.
  const dense=Buffer.byteLength(rest)>rest.length*1.1||
    rest.replace(/[a-zA-Z0-9_ \t\r\n]/g,'').length>rest.length*0.32;
  const tail=pages(rest,dense?24576:32768);
  if(!tail||tail.length>=ctx.map.pages.length)return ctx;
  return {...ctx,first:{through:lines,text:patch.slice(0,end)},
    map:{...ctx.map,pages:tail.map(([a,b])=>[a+lines,b+lines])}};
}

function prepare(root,changed,patch){
  const bytes=Buffer.byteLength(patch);
  if(patch.length<=5200&&changed.length<=8)return excerpt(root,changed,patch);
  const full=bytes<=FULL&&changed.length<=32;
  const ctx=full?{completePatch:true,diff:patch,bytes}:{completePatch:false,bytes};
  if(bytes<=2097152&&changed.length<=512){
    try{
      ctx.map=index(root,changed,patch);
      if(!full)ctx.map.pages=pages(patch);
    }
    catch{ctx.mapUnavailable=true;}
  }else ctx.mapUnavailable=true;
  return ctx;
}

// Keep one private, digest-bound copy per round. Never publish source excerpts
// in the result report. Rechecking a modified pack must fail closed.
function shared(state,r,select=ctx=>ctx){
  const patch=fs.readFileSync(state.patch,'utf8');
  if(state.config.reading==='classic')return select(excerpt(state.source,r.changed,patch),patch);
  const dir=state.home, key=digest([r.version,patch,r.changed]);
  const file=path.join(dir,'source-'+key+'.json');
  if(state.sourcePack?.key===key){
    const stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.size>262144||fs.realpathSync.native(file)!==file)throw Error('unsafe source pack');
    const ctx=JSON.parse(fs.readFileSync(file,'utf8'));
    if(digest(ctx)!==state.sourcePack.hash)throw Error('modified source pack');
    return select(ctx,patch);
  }
  if(state.sourcePack?.version===r.version)throw Error('review patch changed');
  const ctx=prepare(state.source,r.changed,patch);
  fs.writeFileSync(file,JSON.stringify(ctx),{flag:'wx',mode:0o600});
  state.sourcePack={version:r.version,key,hash:digest(ctx)};
  return select(ctx,patch);
}

function guide(ctx){
  const read=ctx.completePatch?'已附完整补丁，勿重读。':
    (ctx.first?'first.text 已含补丁 1–'+ctx.first.through+' 行。':'')+
    (ctx.map?.pages?'map.pages 是待看原文行段，含两端。':'从 patch 原文分段读取。')+
    '一次缓存 patch，按输出容量合并相邻段。超长行细分，截断补齐。';
  const hints=ctx.map?.external?.length?'external 仅为部分同名位置，需核实。':'';
  return read+hints+'独立审完全部变化。先列缺口，读完补丁后争取用一次工具调用合并查询调用链，再用一次核验所有反例。每次可包含多个本地步骤。只返回关键行和实测结果，避免整文件。材料足够即交卷，有缺口才追加。';
}
module.exports={prepare,index,shared,guide,pages,preview};
