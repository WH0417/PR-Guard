'use strict';
// A display transformation only. The gate and all execution use the original tree.
// A CR-insensitive diff is insufficient by itself: mixed endings, missing final
// newlines and a literal CR in a string must never silently disappear.
function sections(text){
  if(!text.startsWith('diff --git ')||!text.endsWith('\n')||/[\0\ufffd]/.test(text))return;
  const map=new Map();
  for(const block of text.split(/(?=^diff --git )/m)){
    const header=block.slice(0,block.indexOf('\n'));
    if(!header||map.has(header))return;
    map.set(header,block);
  }
  return map;
}
function whole(chunk){
  const [meta,body,more]=chunk.split('\n@@ ');
  if(!body||more!==undefined||!/^index [a-f0-9]+\.\.[a-f0-9]+ 100(?:644|755)$/m.test(meta))return;
  const [header,...lines]=body.slice(0,-1).split('\n');
  const h=/^-1,(\d+) \+1,(\d+) @@/.exec(header);
  if(!h||lines.length!==+h[1]+ +h[2])return;
  const n=Number(h[1]);
  if(!n||!+h[2]||!lines.every((line,i)=>line[0]===(i<n?'-':'+')))return;
  function side(rows){
    const cr=rows[0].endsWith('\r');
    if(!rows.every(row=>row.endsWith('\r')===cr&&!row.slice(0,cr?-1:undefined).includes('\r')))return;
    return {eol:cr?'CRLF':'LF',text:rows.map(row=>row.slice(1,cr?-1:undefined))};
  }
  const old=side(lines.slice(0,n)),next=side(lines.slice(n));
  if(old&&next&&old.eol!==next.eol)return {old,next,meta};
}
function restores(pair,part){
  const old=pair.old.text, out=[];
  let cursor=0;
  if(part){
    const [meta,...hunks]=part.replace(/\r\n/g,'\n').split('\n@@ ');
    if(meta!==pair.meta||!hunks.length)return false;
    for(const chunk of hunks){
      const [header,...lines]=chunk.replace(/\n$/,'').split('\n');
      const h=/^-(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(header);
      if(!h)return false;
      const start=+h[1]-1,end=start+Number(h[2]??1);
      if(start<cursor||end>old.length)return false;
      for(;cursor<start;cursor++)out.push(old[cursor]);
      if(out.length!==+h[3]-1)return false;
      for(const line of lines){
        if(!/^[+ -]/.test(line))return false;
        if(line[0]!=='+'&&line.slice(1)!==old[cursor++])return false;
        if(line[0]!=='-')out.push(line.slice(1));
      }
      if(cursor!==end||out.length!==+h[3]-1+Number(h[4]??1))return false;
    }
  }
  return out.concat(old.slice(cursor)).join('\n')===pair.next.text.join('\n');
}
function compact(raw,changed,readDiff){
  if(raw.length<4096||raw.length>2097152||changed.length>128||!raw.includes('\r\n'))return;
  const input=sections(raw);
  if(!input||input.size!==changed.length)return;
  const updates=[],blocks=new Map(input);
  let normalized;
  for(const name of changed){
    if(!/^[\w./-]+\.(?:pyi?|json)$/.test(name))continue;
    const header='diff --git a/'+name+' b/'+name;
    const block=input.get(header),pair=block&&whole(block);
    if(!pair)continue;
    if(!normalized){
      const diff=readDiff();
      normalized=diff===''?new Map():sections(diff);
      if(!normalized)return;
    }
    const clean=normalized.get(header)||'';
    if(clean.length>=block.length||!restores(pair,clean))continue;
    // Keep an explicit entry even for files whose sole change is line endings.
    blocks.set(header,clean||pair.meta+'\n');
    updates.push([name,pair.old.eol,pair.next.eol,pair.next.text.length]);
  }
  const view=[...blocks.values()].join('');
  if(updates.length&&Buffer.byteLength(view)<Buffer.byteLength(raw)*0.85)
    return {view,updates};
}
module.exports={compact};
