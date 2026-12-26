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
function shared(state,r){
  const patch=fs.readFileSync(state.patch,'utf8');
  if(state.config.reading==='classic')return excerpt(state.source,r.changed,patch);
  const dir=state.home, key=digest([r.version,patch,r.changed]);
  const file=path.join(dir,'source-'+key+'.json');
  if(state.sourcePack?.key===key){
    const stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.size>262144||fs.realpathSync.native(file)!==file)throw Error('unsafe source pack');
    const ctx=JSON.parse(fs.readFileSync(file,'utf8'));
    if(digest(ctx)!==state.sourcePack.hash)throw Error('modified source pack');
    return ctx;
  }
  if(state.sourcePack?.version===r.version)throw Error('review patch changed');
  const ctx=prepare(state.source,r.changed,patch);
  fs.writeFileSync(file,JSON.stringify(ctx),{flag:'wx',mode:0o600});
  state.sourcePack={version:r.version,key,hash:digest(ctx)};
  return ctx;
}

function guide(ctx){
  const read=ctx.completePatch?
    '已附完整文本补丁，若本次工具完整返回就不要再打开同一差异。':
    (ctx.map?.pages?'map.pages 是从 1 起、含两端且无重叠的补丁行段。':'自行把原始差异划为不重叠的小段。')+
    '先缓存 patch 原文到本会话，按段逐次查看，每次只输出一段。不要先输出整份再分页。大段或超长行再细分，遇截断只补缺口。已完整看过的变更行不要再输出，调用链优先补查未展示部分。';
  const map=ctx.map?'map.sections 是原补丁各节起止行，external 是部分静态同名定义或引用的[源码行号,符号,类型]，仅用于导航，不能据此认定依赖。':'';
  return read+map+'独立审完全部变化。先用现成材料，缺什么再合并成一次针对性源码查询与无副作用核验。避免重复列目录、重复搜索或逐文件重读。必要时继续追查，证据不足不得通过。';
}
module.exports={prepare,index,shared,guide,pages};
