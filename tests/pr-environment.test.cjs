'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path'),os=require('node:os'),fs=require('node:fs');
const {spawnSync}=require('node:child_process');
const runtime=require('../.agents/skills/pr-review/scripts/runtime.cjs');
const envProbe=require('../.agents/skills/pr-review/scripts/python-env.cjs');
const host=spawnSync(process.platform==='win32'?'python':'python3',
  ['-I','-S','-B','-c','import sys; print(sys.executable); print(sys.version.split()[0])'],
  {encoding:'utf8',timeout:3000,env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot}});
const [tool,version]=(host.status===0?host.stdout.trim():'').split(/\r?\n/);
function fixture(t){
  const dir=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'local-env-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const root=path.join(dir,'source'),venv=path.join(dir,"test 'one"),v=version||'3.11.0';
  fs.mkdirSync(root);fs.mkdirSync(venv);
  const site=path.join(venv,process.platform==='win32'?'Lib':'lib/python'+v.split('.').slice(0,2).join('.'),'site-packages');
  fs.mkdirSync(site,{recursive:true});
  fs.writeFileSync(path.join(venv,'pyvenv.cfg'),'version_info = '+v+'.final.0\r\n');
  const mod=path.join(site,'review_sample.py');
  fs.writeFileSync(mod,'import os,sys\nassert sys.flags.isolated and sys.flags.no_site and sys.dont_write_bytecode\nassert "PATH" not in os.environ and "SECRET_CANARY" not in os.environ\n__version__="0.1"');
  fs.writeFileSync(path.join(site,'bad.pth'),'import os;os._exit(99)\n');
  fs.writeFileSync(path.join(root,'review_sample.py'),'raise AssertionError()');
  const config={pythonRuntimes:[tool||process.execPath],pythonEnvironment:{venv,packages:['review_sample']}};
  return {root,source:root,venv,site,mod,config};
}
test('local venv without trusted host configuration is only an inert hint',t=>{
  const s=fixture(t),local=path.join(s.root,'.venv');
  fs.mkdirSync(local);
  fs.writeFileSync(path.join(local,'pyvenv.cfg'),'home = arbitrary\nversion = 3.11.2\n');
  assert.equal(runtime.lockEnvironment(s.root,{}),undefined);
  const first=runtime.observe({...s,config:{}},{changed:['src/a.py']},'');
  assert.equal(first.discovered.location,'.venv');
  assert.equal(first.discovered.version,'3.11.2');
  assert.equal(first.python,undefined);
  assert.throws(()=>runtime.lockEnvironment(s.root,{...s.config,pythonEnvironment:{venv:local,packages:['review_sample']}}),/outside/);
});
test('refuse relative paths, absent interpreters, empty or executable-looking imports and missing libraries',t=>{
  const s=fixture(t),bind=(venv,packages,pythonRuntimes=s.config.pythonRuntimes)=>runtime.lockEnvironment(s.root,{pythonRuntimes,pythonEnvironment:{venv,packages}});
  for(const name of ['../foo','a.b','os;pass','pkg-1',''])assert.throws(()=>bind(s.venv,[name]),/invalid package/);
  assert.throws(()=>bind('relative',['ok']),/absolute/);
  assert.throws(()=>bind(s.venv,['ok'],[]),/trusted/);
  assert.throws(()=>bind(s.venv,['ok']),/ENOENT/);
});
test('environment lock binds selected package entry, metadata and venv declaration',t=>{
  const s=fixture(t),bind=()=>runtime.lockEnvironment(s.root,s.config);
  const first=bind();
  assert.deepEqual(bind(),first);
  fs.appendFileSync(s.mod,'\n# changed');
  const next=bind();assert.notEqual(first.fingerprint,next.fingerprint);
  const info=path.join(s.site,'review_sample-1.dist-info');
  fs.mkdirSync(info);fs.writeFileSync(path.join(info,'RECORD'),'a');
  const changed=bind();assert.notEqual(changed.fingerprint,next.fingerprint);
  fs.appendFileSync(path.join(s.venv,'pyvenv.cfg'),'# other');
  assert.notEqual(changed.fingerprint,bind().fingerprint);
});
test('fresh seats share one real isolated import, without credentials, candidate or .pth',{skip:!tool},t=>{
  const s=fixture(t),r={changed:['package.py']};
  process.env.SECRET_CANARY='do not pass me';
  t.after(()=>delete process.env.SECRET_CANARY);
  s.config.environmentLock=runtime.lockEnvironment(s.root,s.config);
  const facts=runtime.observe(s,r,'');
  assert.equal(facts.python.version,version);
  for(const key of ['stdout','stderr']){
    assert.equal(facts.python.redirected[key].length,2);
    assert(facts.python.redirected[key].every(x=>typeof x==='string'&&x.length>0));
  }
  assert.equal(facts.python.site,s.site);
  assert.equal(facts.python.packages.review_sample,'0.1');
  assert(facts.python.example.includes('-I'));
  assert(!JSON.stringify(facts).includes(process.env.SECRET_CANARY));
  for(const role of ['main','edge','risk','final','vote','verify'])
    assert.strictEqual(runtime.forSeat(facts,role).python,facts.python);
  assert.strictEqual(runtime.observe(s,r,''),facts);
  assert(!fs.existsSync(path.join(s.site,'__pycache__')));
});
test('wrong interpreter version, late or failing import cannot be treated as available',{skip:!tool},t=>{
  const s=fixture(t),lock=runtime.lockEnvironment(s.root,s.config);
  assert.throws(()=>envProbe.preflight(lock,0),/deadline/);
  assert.throws(()=>envProbe.preflight({...lock,version:'0.0.1'}),/version_mismatch/);
  fs.writeFileSync(s.mod,'import socket\nsocket.socket()');
  assert.throws(()=>envProbe.preflight(runtime.lockEnvironment(s.root,s.config)),/PermissionError/);
});
