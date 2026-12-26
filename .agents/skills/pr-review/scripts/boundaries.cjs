'use strict';
// Hints point into the submitted diff, never to a stored answer. No filesystem reads.
const {addHeaders}=require('./coverage.cjs');
const checks=/\b(is(?:coroutine|generator|asyncgen)function)\s*\(/g;
const literals=/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|#.*/g;
const guard=/^(?:if|elif|while|and|or)\s+(?:not\s+)?isinstance\(\s*([A-Za-z_]\w{0,63})\s*,\s*(str|bytes|int|float|bool|list|tuple|dict|set)\s*\)/;
function scan(changed,patch){
  const tests=new Map(),removed=[];
  if(typeof patch!=='string'||!changed.some(s=>s.endsWith('.py')))return {tests,removed};
  const headers=new Map();
  for(const name of changed.slice(0,4096))if(name.endsWith('.py'))addHeaders(headers,name);
  let file=false,hunk=false,n=0;
  const before=new Map(),after=new Map();
  function flush(){
    // Cancel literal moves only within the same hunk. A guard in a different
    // file (even with identical spelling) does not establish equivalence.
    for(const [line,{n,count}] of before){
      if(removed.length>=4)break;
      if(count>(after.get(line)?.count??0)){
        const g=guard.exec(line);
        if(g)removed.push([n,g[2]]);
      }
    }
    for(const [line,{n,count}] of after)if(count>(before.get(line)?.count??0)){
      for(const [,name] of line.matchAll(checks))if(!tests.has(name))tests.set(name,n);
    }
    before.clear();after.clear();
  }
  for(const raw of patch.slice(0,2097152).split(/\r?\n/)){
    n++;
    if(raw.startsWith('diff --git ')){flush();file=headers.has(raw.slice(11));hunk=false;continue;}
    if(!file)continue;
    if(raw.startsWith('@@ ')){flush();hunk=true;continue;}
    if(!hunk||raw.length>1024||!/^[-+]/.test(raw))continue;
    const line=raw.slice(1).replace(literals,' ').trim();
    if(!guard.test(line)&&!line.includes('function'))continue;
    const side=raw[0]==='-'?before:after;
    if(side.has(line))side.get(line).count++;
    else side.set(line,{n,count:1});
  }
  flush();
  return {tests,removed};
}
function focus({tests,removed},role){
  const items=[];
  if(tests.size&&(role==='main'||role==='final')){
    const locations=[...tests].map(([name,n])=>n+' '+name).join('、');
    items.push('补丁新增判型（原文行）'+locations+'。对照裸函数、functools.partial 预绑定和装饰器，按功能实际最低版本核对识别行为的版本分界（包括未安装的受支持版本），追到调用结果被消费处。区分静态依据和本机实测。');
  }
  if(removed.length&&(role==='edge'||role==='final')){
    items.push('旧类型判断（补丁原文行、类型）'+JSON.stringify(removed)+'。跨文件追踪原条件的两条分支到新路径，核对是否有等效保护。用程序化入口直接传同值不同原生类型，分别测试有值、省略和后续输入，比较转换前行为。对照既有测试与注解，区分既有兼容行为和未承诺的误用。');
  }
  if(items.length)return items.join('')+' 在 evidence 简述对照。线索本身不构成缺陷。';
}
module.exports={scan,focus};
