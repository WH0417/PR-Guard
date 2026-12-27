'use strict';
// A bounded neutral extract. No old verdicts, testcase answers or author commentary.
const fs=require('node:fs'),path=require('node:path');
function excerpt(root,changed,patch,limit=5200){
  if (patch.length>limit || changed.length>8) return {completePatch:false,bytes:Buffer.byteLength(patch)};
  const result={completePatch:true,diff:patch,nearby:[]};
  let left=limit-patch.length;
  for (const file of changed){
    if(left<160)break;
    const full=path.resolve(root,file);
    if(!full.startsWith(path.resolve(root)+path.sep))continue;
    const stat=fs.lstatSync(full,{throwIfNoEntry:false});
    if(!stat?.isFile()||stat.size>512000||fs.realpathSync.native(full)!==full)continue;
    const chunk=patch.split(/^diff --git /m).find(x=>x.startsWith('a/'+file+' b/'+file+'\n'));
    if(!chunk)continue;
    const lines=fs.readFileSync(full,'utf8').split(/\r?\n/);
    if(lines.at(-1)==='')lines.pop();
    const hunks=[...chunk.matchAll(/^@@ -[\d,]+ \+(\d+)(?:,(\d+))? @@/gm)];
    const indexes=new Set(),shown=new Set();
    for(const [,start,n] of hunks){
      const a=Number(start)-1,b=a+Number(n??1);
      for(let j=Math.max(0,a);j<Math.min(lines.length,b);j++)shown.add(j);
      for(let j=Math.max(0,a-12);j<Math.min(lines.length,b+19);j++)
        if(j<a||j>=b)indexes.add(j);
    }
    const selected=[...indexes].filter(i=>!shown.has(i)).sort((a,b)=>a-b).map(i=>(i+1)+' '+lines[i]).join('\n');
    if(selected&&left>=selected.length){result.nearby.push({file,selected});left-=selected.length;}
  }
  return result;
}
function compactExtra(extra){
  if(!extra.issues)return extra;
  return {issues:extra.issues.map(({id,target,args,kind,evidence,location,severity,effect,startup,outcome})=>
    ({id,target,args,kind,evidence,location,severity,...(effect===undefined?{}:{effect}),
      ...(outcome===undefined?{}:{outcome}),
      ...(startup==='blocked'?{startup}:{})}))};
}
module.exports={excerpt,compactExtra};
