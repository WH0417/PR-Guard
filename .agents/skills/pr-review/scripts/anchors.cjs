'use strict';
// A single bounded scan of changed sources. Share literal, numbered lines,
// never a generated explanation or a different seat's search history.
const path=require('node:path');
const {sourceLines}=require('./coverage.cjs');
const code=/\.(py|[cm]?[jt]sx?|go|rs|java|cpp|cs|rb)$/i;
const tokens=/[A-Za-z_$][\w$]{4,80}/g;
const skip=new Set('return yield raise async await catch except throw export import class function const default static public private super false False true True undefined assert string Error'.split(' '));
function changedTerms(text){
  const words=new Set();
  for(const line of text.split('\n')){
    if(!/^[+-](?![+-])/.test(line)||line.length>768)continue;
    const clean=line.slice(1).replace(/"[^"]*"|'[^']*'|#.*$|\/\/.*$/g,' ');
    for(const word of clean.match(tokens)||[])if(!skip.has(word)&&words.size<64)words.add(word);
  }
  return words;
}
function linesOf(root,name){
  if(name.split('/').some(s=>s.startsWith('.')))return;
  try{return sourceLines(root,name,256*1024);}catch{return;}
}
function anchors(root,changed,patch,coverage,limit=2600){
  if(changed.length>16||patch.length>24576||!path.isAbsolute(root))return [];
  const files=changed.filter(n=>code.test(n)&&!/(^|\/)(?:__)?(?:tests?|fixtures?|vendor|dist)(?:__)?\/|(?:^|\/)test_|[._]test\./i.test(n));
  const parts=patch.split(/^diff --git /m).slice(1);
  const hits=[];
  for(const name of files){
    const ranges=Object.hasOwn(coverage,name)&&coverage[name];
    const chunk=parts.find(p=>p.startsWith('a/'+name+' b/'+name+'\n'));
    if(!ranges||!chunk||name.length>200)continue;
    const words=changedTerms(chunk);
    if(!words.size)continue;
    const lines=linesOf(root,name);
    if(!lines)continue;
    let j=0;
    for(const [i,line] of lines.entries()){
      const n=i+1;
      while(j<ranges.length&&ranges[j][1]<n)j++;
      if(j<ranges.length&&ranges[j][0]<=n)continue;
      if(line.length>180||!line.trim()||/^\s*(#|\/\/|\*)|[\x00-\x08\x0b-\x1f\u2028\u2029]/.test(line))continue;
      const matches=(line.match(tokens)||[]).filter(w=>words.has(w));
      if(!matches.length)continue;
      const score=(/\b(def|function|class|import|require|export)\b/.test(line)?6:0)+
        (line.includes('(')?2:0)+Math.min(3,matches.length);
      hits.push({name,n,line,score});
      if(hits.length>=512)break;
    }
    if(hits.length>=512)break;
  }
  const kept=new Map();
  for(const h of hits.sort((a,b)=>b.score-a.score)){
    const cost=Buffer.byteLength(JSON.stringify(h.line))+12+(kept.has(h.name)?0:Buffer.byteLength(h.name)+32);
    if(cost>limit)continue;
    if(!kept.has(h.name))kept.set(h.name,[]);
    const rows=kept.get(h.name);
    if(rows.length>=12)continue;
    rows.push([h.n,h.line]);limit-=cost;
  }
  return [...kept].map(([file,rows])=>({file,rows:rows.sort((a,b)=>a[0]-b[0])}));
}
module.exports={anchors};
