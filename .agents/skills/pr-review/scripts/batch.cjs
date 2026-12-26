#!/usr/bin/env node
'use strict';
// Local native, review-only. Each repository retains its own lock, timeout,
// snapshot and receipts. No autonomous spawning or cross-project approvals.
const path=require('node:path'),fs=require('node:fs'),assert=require('node:assert/strict');
const {promisify}=require('node:util');
const execFile=promisify(require('node:child_process').execFile);
const entry=path.join(__dirname,'review.cjs');

function order(groups) {
  // Stable shortest-first within this finite set. Do not mix seats from two
  // groups or let later arrivals preempt an already queued large review.
  return [...groups].sort((a,b)=>a.bytes-b.bytes || a.jobs.length-b.jobs.length);
}
async function startOne(root,discovery,script=entry){
  const flags=['start',root,'--native','--only',...(discovery?['--discovery']:[])];
  const {stdout}=await execFile(process.execPath,[script,...flags],{windowsHide:true,maxBuffer:2097152});
  const result=JSON.parse(stdout);
  if(!result.jobs)return {...result,root};
  const {stdout:meta}=await execFile('git',['-C',root,'rev-parse','--absolute-git-dir'],{windowsHide:true});
  const state=JSON.parse(fs.readFileSync(path.join(meta.trim(),'pr-review-state','current.json'),'utf8'));
  assert(state.native&&state.only&&!!state.discovery===discovery&&state.parent===process.env.CODEX_THREAD_ID,
    'not a native review for this parent');
  assert.deepEqual(state.jobs.map(({task,message})=>({task,message})),result.jobs);
  return {...result,root,bytes:fs.statSync(state.patch).size,issued:state.jobs[0].issued,expires:state.jobs[0].expires};
}
async function prepare(dirs,discovery=false,runner=startOne){
  const arrival=Date.now();
  const roots=dirs.map(d=>fs.realpathSync.native(d));
  assert(roots.length>0&&roots.length<=8&&new Set(roots).size===roots.length,'expected 1..8 distinct repositories');
  const results=await Promise.all(roots.map(async root=>{
    try{return await runner(root,discovery);}
    catch(e){return {root,status:'failed',reason:e.stderr?.trim()||e.message};}
  }));
  const ready=results.filter(g=>g.jobs?.length);
  return {arrival,prepared:Date.now(),ready,other:results.filter(g=>!g.jobs?.length)};
}
async function batch(dirs,discovery=false){
  const result=await prepare(dirs,discovery);
  return {...result,ready:order(result.ready)};
}
if(require.main===module){
  const args=process.argv.slice(2);
  const discovery=args[0]==='--discovery';
  batch(discovery?args.slice(1):args,discovery).then(result=>{
    console.log(JSON.stringify(result,null,2));
    if(result.other.some(x=>x.status==='failed')) process.exitCode=1;
  }).catch(e=>{console.error(e.message);process.exitCode=1;});
}
module.exports={order,startOne,prepare,batch};
