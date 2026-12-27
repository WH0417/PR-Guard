'use strict';
const fs=require('node:fs'),path=require('node:path');
const {createHash}=require('node:crypto');
const cp=require('node:child_process');
const {sourceText}=require('./coverage.cjs');
const {validateTools}=require('./runtime.cjs');
const {cleanEnv}=require('./python-env.cjs');

// Only fixed code runs. Both source texts are data on stdin. The parser
// sees Unicode, so it cannot load a codec selected by a source file.
const program=String.raw`import ast,sys
if sys.version_info < (3,8) or sys.implementation.name != 'cpython':
    sys.exit(1)
def tree(data):
    return ast.dump(ast.parse(data.decode('utf-8-sig'), type_comments=True), include_attributes=False)
before, after = sys.stdin.buffer.read().split(b'\0')
if tree(before) == tree(after):
    print(sys.version.split()[0])
`;
function blob(text,algorithm){
  return createHash(algorithm).update('blob '+Buffer.byteLength(text)+'\0').update(text).digest('hex');
}
function restore(root,name,raw){
  if(typeof name!=='string'||name.length>128||!/^[-\w./]+\.pyi?$/.test(name)||
     typeof raw!=='string'||raw.length>8192||Buffer.byteLength(raw)>8192||
     !raw.endsWith('\n')||/[\0\ufffd]|\r(?!\n)/.test(raw))return;
  const rows=raw.slice(0,-1).split('\n');
  if(rows.shift()!=='diff --git a/'+name+' b/'+name)return;
  const index=/^index ([a-f0-9]{4,64})\.\.([a-f0-9]{4,64}) 100(?:644|755)$/.exec(rows[0]);
  if(index)rows.shift();
  if(rows.shift()!=='--- a/'+name||rows.shift()!=='+++ b/'+name)return;
  const h=/^@@ -([1-9]\d{0,6})(?:,(\d+))? \+([1-9]\d{0,6})(?:,(\d+))? @@(?: .*)?$/.exec(rows.shift());
  if(!h||h[1]!==h[3]||rows.length>32)return;
  // One contiguous line replacement, insertion or deletion. This cheap
  // filter only decides whether to probe. Even a '#' may be inside a string.
  const edits=rows.filter(s=>s[0]!==' ');
  if(!/^(?:-|\+|-\+)$/.test(edits.map(s=>s[0]).join(''))||rows.some(s=>!s||s.length>1024))return;
  const i=rows.indexOf(edits[0]);
  if(edits.length===2&&rows[i+1]!==edits[1])return;
  const hint=sign=>(edits.find(s=>s[0]===sign)||'').slice(1).split('#',1)[0].replace(/[() \t\r]/g,'');
  if(hint('-')!==hint('+'))return;
  const side=sign=>rows.filter(s=>s[0]!==sign).map(s=>s.slice(1));
  const old=side('+'),next=side('-'),start=Number(h[1])-1;
  if(old.length!==Number(h[2]??1)||next.length!==Number(h[4]??1)||!old.length||!next.length)return;

  if(!path.isAbsolute(root)||/^[/\\]{2}/.test(root))return;
  root=path.resolve(root);
  if(!fs.lstatSync(root).isDirectory()||fs.realpathSync.native(root)!==root)return;
  const after=sourceText(root,name,192*1024),lines=after.split('\n');
  if(start+next.length>=lines.length||!next.every((s,j)=>s===lines[start+j]))return;
  lines.splice(start,next.length,...old);
  const before=lines.join('\n');
  if(before===after||Buffer.byteLength(before)>192*1024||[before,after].some(s=>/\r(?!\n)/.test(s)||
    /^[ \t\f]*#.*coding[:=]/m.test(s.split('\n',2).join('\n'))))return;
  if(index&&!['sha1','sha256'].some(alg=>blob(before,alg).startsWith(index[1])&&blob(after,alg).startsWith(index[2])))return;
  return {input:before+'\0'+after,line:start+i+1};
}
function observeEquality(state,r,raw){
  if(Object.hasOwn(r,'equality'))return r.equality||undefined;
  if(r.endings||!Array.isArray(r.changed)||r.changed.length!==1||!state.config?.pythonRuntimes?.length)return;
  const deadline=Math.min(state.until??Infinity,Date.now()+Math.min(1200,state.config.timeoutMs??Infinity));
  if(!(deadline>Date.now()))return;
  try{
    const name=r.changed[0],pair=restore(state.source,name,raw);
    if(!pair)return;
    r.equality=null;
    const [[tool]]=validateTools(state.root||state.source,state.config.pythonRuntimes);
    if(/^[/\\]{2}/.test(tool))return;
    if(state.root&&state.root!==state.source)validateTools(state.source,[tool]);
    const timeout=deadline-Date.now();
    if(timeout<=0)return;
    const result=cp.spawnSync(tool,['-I','-S','-B','-c',program],{input:pair.input,encoding:'utf8',
      cwd:path.dirname(tool),env:cleanEnv(),windowsHide:true,maxBuffer:1024,timeout});
    if(Date.now()>deadline||result.error||result.status!==0||result.stderr||!/^3\.(?:[89]|[1-9]\d)\.\d{1,3}\r?\n$/.test(result.stdout))return;
    r.equality='仅测 CPython '+result.stdout.trim()+'，'+name+' 第 '+pair.line+' 行附近，基线与候选整文件 AST 相同（含类型注释，忽略位置）。无需重复此检查。仍须审完整补丁及注释指令、位置依赖、生成物和文档，不能据此放行。';
    return r.equality;
  }catch{} // Optional evidence only. Leave the ordinary review unchanged.
}
module.exports={observeEquality};
