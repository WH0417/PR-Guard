'use strict';
// Hints point into the submitted diff, never to a stored answer. No filesystem reads.
const {addHeaders}=require('./coverage.cjs');
const checks=/\b(is(?:coroutine|generator|asyncgen)function)\s*\(/g;
const literals=/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|#.*/g;
const guard=/^(?:if|elif|while|and|or)\s+(?:not\s+)?isinstance\(\s*([A-Za-z_]\w{0,63})\s*,\s*(str|bytes|int|float|bool|list|tuple|dict|set)\s*\)/;
// Static cue only. Runtime parsing and public metadata can use different
// readers of the same declaration. Ignore literals, comments and local moves.
const fallback=/(?:^|[,(.\s])default\s*=\s*(?:None|True|False|(?:\w+\.)*[A-Z_][A-Z_0-9]+)\s*(?=[,)]|$)/;
function scan(changed,patch){
  const tests=new Map(),removed=[],defaults=[],accesses=[];
  // Record positions, never user strings. A shape check does not imply a length.
  const subscript=/(?<=[\w)\]])\s*\[\s*(-?\d{1,6})\s*\]/g;
  const optional=/(?:\.(?:get|pop)\s*\([^()]{0,160}\)\s*[.[]|\bdel\s+[\w.]+\s*\[)/;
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
      for(const [,index] of line.matchAll(subscript)){
        const value=Number(index);
        if(accesses.length<128)accesses.push([n,value,value<0?-value:value+1]);
      }
      if(optional.test(line)&&accesses.length<128)accesses.push([n]);
    }
    for(const [side,other] of [[before,after],[after,before]]){
      for(const [line,{n,count}] of side)
        if(defaults.length<3&&count>(other.get(line)?.count??0)&&fallback.test(line))defaults.push(n);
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
    if(!guard.test(line)&&!line.includes('function')&&!fallback.test(line)&&!line.includes('[')&&!optional.test(line))continue;
    const side=raw[0]==='-'?before:after;
    if(side.has(line))side.get(line).count++;
    else side.set(line,{n,count:1});
  }
  flush();
  const result={tests,removed};
  if(defaults.length)result.defaults=defaults;
  if(accesses.length){
    // Multi-element assumptions first. Hints are bounded and advisory.
    const all=accesses.sort((a,b)=>(b[2]??1)-(a[2]??1));
    result.accesses=all.slice(0,12);
  }
  return result;
}
function focus({tests,removed,defaults,accesses},role){
  const items=[];
  if(tests.size&&(role==='main'||role==='final')){
    const locations=[...tests].map(([name,n])=>n+' '+name).join('、');
    items.push('补丁新增判型（原文行）'+locations+'。对照裸函数、functools.partial 预绑定和装饰器，按功能实际最低版本核对识别行为的版本分界（包括未安装的受支持版本），追到调用结果被消费处。区分静态依据和本机实测。');
  }
  if(removed.length&&(role==='edge'||role==='final')){
    items.push('旧类型判断（补丁原文行、类型）'+JSON.stringify(removed)+'。跨文件追踪原条件的两条分支到新路径，核对是否有等效保护。用程序化入口直接传同值不同原生类型，分别测试有值、省略和后续输入，比较转换前行为。对照既有测试与注解，区分既有兼容行为和未承诺的误用。');
  }
  if(defaults&&(role==='edge'||role==='final')){
    items.push('默认声明变化在补丁原文行 '+defaults.join(',')+'。分别追踪运行值与元数据查询两个入口，定位所有读取默认值并推断类型的分支，比较新旧声明的查询结果与实际值。多个声明共享目标时逐项核实，不能只测解析或展示。');
  }
  if(accesses?.length&&(role==='edge'||role==='final')){
    items.unshift('优先逐处查新访问 '+JSON.stringify(accesses)+'。每组为补丁行、下标、序列最少长度，仅行号表示可缺项。先构造短一项、空值或缺键，逐分支找真实长度或存在性保证。类型正确不保证长度。区分处理程序接收的输入与被处理代码实际执行，覆盖不迭代也会被分析的结构。找到属性错误仍要单查其余越界。');
  }
  if(items.length)return items.join('')+' 在 evidence 简述对照。线索本身不构成缺陷。';
}
module.exports={scan,focus};
