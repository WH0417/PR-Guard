'use strict';
const fs=require('node:fs'),path=require('node:path');
const assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const environment=require('./python-env.cjs');
function lockEnvironment(root,c){
  if(c.pythonEnvironment===undefined)return;
  assert(c.pythonEnvironment&&typeof c.pythonEnvironment==='object','invalid pythonEnvironment');
  const tool=validateTools(root,c.pythonRuntimes)[0]?.[0];
  return environment.seal(root,c.pythonEnvironment,tool);
}
// Fixed standard-library checks only. Never pass candidate text or paths to Python.
const version='import sys,json;out=dict(version=sys.version.split()[0],implementation=sys.implementation.name)\n';
const fields=`from dataclasses import dataclass,field
def observe(f):
    try:
        f()
        return "ok"
    except Exception as e:
        return type(e).__name__
def construct(slots,kwargs):
    @dataclass(slots=slots,kw_only=True,frozen=True)
    class Sample:
        value:int=field(init=False,**kwargs)
    return Sample().value
out["features"]=dict(typeUnion=observe(lambda:int|str),
    regularDefault=observe(lambda:construct(False,dict(default=0))),
    slotDefault=observe(lambda:construct(True,dict(default=0))),
    slotFactory=observe(lambda:construct(True,dict(default_factory=int))))
`;
const functions=`import inspect,functools
def gen(x): yield x
def forms(f,check,kind):
    @functools.wraps(f)
    def wrapped(x): return f(x)
    rows=[]
    for call,args in [(f,(1,)),(functools.partial(f,1),()),(wrapped,(1,))]:
        result=call(*args)
        try:
            rows.append([check(call),kind(result)])
        finally:
            if hasattr(result,'close'): result.close()
    return rows
out["callbacks"]=dict(isgeneratorfunction=forms(gen,inspect.isgeneratorfunction,inspect.isgenerator))
if sys.version_info >= (3,5):
    exec("async def task(x): return x")
    out["callbacks"]["iscoroutinefunction"]=forms(task,inspect.iscoroutinefunction,inspect.isawaitable)
if sys.version_info >= (3,6):
    exec("async def stream(x): yield x")
    out["callbacks"]["isasyncgenfunction"]=forms(stream,inspect.isasyncgenfunction,inspect.isasyncgen)
`;
function validateTools(root,tools=[]){
  assert(Array.isArray(tools)&&tools.length<=4,'expected at most four pythonRuntimes');
  return tools.map(tool=>{
    assert(typeof tool==='string'&&path.isAbsolute(tool)&&!/^[/\\]{2}/.test(tool)&&fs.statSync(tool).isFile(),'expected trusted absolute local Python path');
    const real=fs.realpathSync.native(tool),rel=path.relative(fs.realpathSync.native(root),real);
    assert(path.isAbsolute(rel)||rel.startsWith('..'+path.sep),'interpreter must be outside candidate');
    return [real];
  });
}
function sample(tool,until,details=true,callbacks=false){
  const timeout=Math.min(2500,until-Date.now());
  if(!(timeout>0))return {unavailable:'deadline'};
  // Do not compile dataclass annotations on interpreters predating dataclasses.
  const optionalFields='if sys.version_info >= (3,7): exec('+JSON.stringify(fields)+')\n';
  const program=version+(details?optionalFields:'')+(callbacks?functions:'')+'print(json.dumps(out))';
  const result=spawnSync(tool,['-I','-S','-B','-c',program],{cwd:path.dirname(tool),env:environment.cleanEnv(),encoding:'utf8',timeout,windowsHide:true,maxBuffer:16384});
  if(result.status!==0)return {unavailable:result.error?.code||'probe failed'};
  try{
    const data=JSON.parse(result.stdout);
    if(data.version&&data.implementation&&(!callbacks||data.callbacks))return data;
  }catch{}
  return {unavailable:'invalid result'};
}
function inventory(root){
  const rows=[];
  for(const name of ['pyproject.toml','setup.cfg','.python-version','setup.py']){
    const file=path.join(root,name);
    if(!fs.existsSync(file))continue;
    const stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.size>262144||fs.realpathSync.native(file)!==file)continue;
    const lines=fs.readFileSync(file,'utf8').split(/\r?\n/);
    for(const [i,line] of lines.entries()){
      if(name==='.python-version'?/^\s*\d/.test(line):/^\s*(?:requires-python|python_requires|python)\s*=/.test(line))
        rows.push([name,i+1,line.trim().slice(0,128)]);
      if(rows.length===5)return rows;
    }
  }
  return rows;
}
function observe(state,r,patch,tests=new Map()){
  if(Object.hasOwn(r,'runtime'))return r.runtime||undefined;
  const lock=state.config.environmentLock;
  if(!lock&&!r.changed.some(name=>/\.pyi?$|^(?:pyproject\.toml|setup\.cfg|\.python-version)$/.test(name))){r.runtime=null;return;}
  const declarations=inventory(state.source);
  const details=patch===undefined||/\b(?:dataclass|slots|kw_only|default_factory)\b|\binit\s*=\s*False/.test(patch);
  const observations=[];
  for(const [tool] of validateTools(state.root||state.source,state.config.pythonRuntimes)){
    const row=sample(tool,Math.min(state.until??Infinity,Date.now()+2500),details,tests.size>0);
    if(row.callbacks){
      for(const key of Object.keys(row.callbacks))if(!tests.has(key))delete row.callbacks[key];
      if(!Object.keys(row.callbacks).length)delete row.callbacks;
    }
    observations.push(row);
  }
  const python=lock&&environment.preflight(lock,state.until);
  const discovered=!lock&&environment.hint(state.root||state.source);
  r.runtime={declarations,observations,...(python?{python}:discovered?{discovered}:{}),
    scope:'仅声明线索，核实适用范围。仅实测所列解释器，未测版本未知。'+
      (observations.some(x=>x.features)?'typeUnion=int|str。frozen、kw_only 数据类构造后读 init=False 字段，regularDefault 普通 default，slotDefault 加 slots，slotFactory 加 slots 改用 default_factory。独立核实可达性。':'')};
  return r.runtime;
}
function forSeat(runtime,role){
  if(!runtime?.observations.some(row=>row.callbacks))return runtime;
  if(role==='main'||role==='final')return {...runtime,
    scope:runtime.scope+'callbacks 依次为裸函数、partial、wraps 同步转发。每项为[函数被识别,返回对应对象]。'};
  return {...runtime,observations:runtime.observations.map(({callbacks,...row})=>row)};
}
module.exports={observe,sample,validateTools,forSeat,lockEnvironment};
