'use strict';
// A virtualenv is a trusted dependency root only when explicitly selected
// outside the candidate. A discovered pyvenv.cfg is data, never authority.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process');
const {createHash}=require('node:crypto');
const digest=require('./digest.cjs');
const remote=p=>/^[/\\]{2}/.test(p);
function plain(p,dir=false){
  const st=fs.lstatSync(p);
  assert((dir?st.isDirectory():st.isFile())&&fs.realpathSync.native(p)===p,'unsafe environment path');
  return st;
}
function bytes(file,max){
  assert(plain(file).size<=max,'environment metadata too large');
  return fs.readFileSync(file);
}
function config(dir){
  const raw=bytes(path.join(dir,'pyvenv.cfg'),32768);
  const match=/^version(?:_info)?\s*=\s*(\d+\.\d+)(?:\.(\d+))?(?:\.[\w.]+)?[ \t]*\r?$/mi.exec(raw.toString());
  assert(match,'unknown venv version');
  return {version:match[1]+(match[2]?'.'+match[2]:''),minor:match[1],raw};
}
function hint(root){
  for(const name of ['.venv','venv']){
    const dir=path.join(root,name);
    try{
      plain(dir,true);
      return {location:name,version:config(dir).version,trust:'仅本地声明，未授权加载。禁止执行或导入。'};
    }catch{}
  }
}
function seal(root,requested,tool){
  const {venv,packages}=requested;
  assert(typeof venv==='string'&&path.isAbsolute(venv)&&!remote(venv),'expected absolute local venv');
  assert(tool&&!remote(tool),'pythonEnvironment requires trusted pythonRuntimes[0]');
  assert(Array.isArray(packages)&&packages.length&&packages.length<=12&&new Set(packages).size===packages.length&&
    packages.every(x=>typeof x==='string'&&/^[a-zA-Z_]\w{0,62}$/.test(x)),'invalid package names');
  const dir=path.resolve(venv);
  plain(dir,true);
  root=fs.realpathSync.native(root);
  for(const rel of [path.relative(root,dir),path.relative(dir,root)])
    assert(path.isAbsolute(rel)||rel.startsWith('..'+path.sep),'venv must be outside candidate');
  const {version,minor,raw}=config(dir);
  const site=path.join(dir,process.platform==='win32'?'Lib':'lib/python'+minor,'site-packages');
  plain(site,true);
  const entries=fs.readdirSync(site).sort();
  assert(entries.length<=16384,'oversized site');
  const h=createHash('sha256').update(raw);
  function bind(file){
    const data=bytes(file,8388608);
    h.update(digest([path.relative(site,file),data.length])).update(data);
  }
  for(const name of packages){
    const pkg=path.join(site,name);
    if(fs.existsSync(pkg)){
      plain(pkg,true);
      bind(path.join(pkg,'__init__.py'));
    }else bind(pkg+'.py');
    for(const entry of entries){
      if(!entry.toLowerCase().startsWith(name.toLowerCase()+'-')||!entry.endsWith('.dist-info'))continue;
      for(const meta of ['METADATA','RECORD']){
        const file=path.join(site,entry,meta);
        if(fs.existsSync(file))bind(file);
      }
    }
  }
  // Also bind the tool and the package list. The caller hashes the interpreter.
  return {site,version,tool,packages,fingerprint:h.digest('hex')};
}
function cleanEnv(tmp){
  const env={};
  for(const name of ['SystemRoot','WINDIR','LANG','LC_ALL'])if(process.env[name])env[name]=process.env[name];
  if(tmp)Object.assign(env,{TMP:tmp,TEMP:tmp,TMPDIR:tmp,USERPROFILE:tmp,HOME:tmp});
  return env;
}
// No site initialization, editable installs, candidate imports or inherited
// PYTHONPATH. Importing explicitly trusted libraries is not an OS sandbox.
const probe=String.raw`import sys,os,importlib,json,sysconfig,contextlib
# Windows adds user and machine variables even if absent from the spawn environment.
for key in list(os.environ):
    if key.upper() not in ("TMP","TEMP","TMPDIR","HOME","USERPROFILE","SYSTEMROOT","WINDIR","LANG","LC_ALL"):
        del os.environ[key]
site,declared,*names=sys.argv[1:]
actual=sys.version.split()[0]
if not (actual==declared or actual.startswith(declared+".")):sys.exit("version_mismatch")
def guard(event,args):
    if event.startswith("socket.") or event in ("subprocess.Popen","os.system","os.exec","os.posix_spawn"):
        raise PermissionError("offline")
sys.addaudithook(guard)
os.environ.update(HF_HUB_OFFLINE="1",HF_HUB_DISABLE_TELEMETRY="1",HF_HUB_DISABLE_IMPLICIT_TOKEN="1",OMP_NUM_THREADS="1",MKL_NUM_THREADS="1")
sys.path.append(site)
packages={}
with contextlib.redirect_stdout(sys.stderr):
    for name in names:
        try:
            mod=importlib.import_module(name)
            entry=os.path.realpath(mod.__file__)
            if os.path.commonpath([entry,site])!=site:raise ImportError()
            packages[name]=str(getattr(mod,"__version__","imported"))[:80]
        except Exception as exc:
            sys.exit("failed:"+name+":"+type(exc).__name__)
streams={n:[getattr(sys,n).encoding,getattr(sys,n).errors] for n in ('stdout','stderr')}
print(json.dumps(dict(version=actual,platform=sysconfig.get_platform(),packages=packages,redirected=streams)))
`;
function preflight(lock,until=Infinity){
  const {tool,site,packages,version}=lock;
  const timeout=Math.min(45000,until-Date.now());
  assert(timeout>0,'environment preflight deadline');
  const tmp=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'pr-env-'));
  let p;
  try{
    p=spawnSync(tool,['-I','-S','-B','-c',probe,site,version,...packages],
      {cwd:tmp,env:cleanEnv(tmp),encoding:'utf8',timeout,windowsHide:true,maxBuffer:65536});
  }finally{fs.rmSync(tmp,{recursive:true,force:true,maxRetries:3});}
  const diagnosis=p.error?.code||p.stderr?.match(/^(version_mismatch|failed:\w+:\w+)\r?$/m)?.[1]||'probe_failed';
  assert(p.status===0,'environment preflight: '+diagnosis);
  const facts=JSON.parse(p.stdout);
  assert(packages.every(name=>Object.hasOwn(facts.packages,name)),'incomplete dependency probe');
  const quote=s=>"'"+s.replaceAll("'","''")+"'";
  const example=process.platform==='win32'?
    '& '+quote(tool)+' -I -S -B -c '+quote('import sys;sys.path.append(sys.argv[1]);import '+packages.join(','))+' '+quote(site):
    JSON.stringify([tool,'-I','-S','-B','-c','import sys;sys.path.append(sys.argv[1]);import '+packages.join(','),site]);
  return {...facts,executable:tool,site,example,
    scope:'受信父进程已离线实导入，勿重复探测或搜索其他环境。仅可用该解释器及所列依赖做只读离线复核，不运行安装、联网或加载用户数据。'};
}
module.exports={hint,seal,preflight,cleanEnv};
