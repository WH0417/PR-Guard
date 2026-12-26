#!/usr/bin/env node
'use strict';
const fs=require('node:fs'), path=require('node:path');
const {randomUUID}=require('node:crypto'), {execFileSync}=require('node:child_process');
const assert=require('node:assert/strict');
const digest=require('./digest.cjs');
const {assess}=require('./pr-impact.cjs');
const {capture,commit,rollback}=require('./gitops.cjs');
const {materialize,checks,prove}=require('./proof.cjs');
const {dispatch,runGroup}=require('./dispatch.cjs');
const {validate,findings,tally,stopReason}=require('./decision.cjs');

const read=file=>JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const last=s=>s.rounds.at(-1);
function save(file,obj){
  const temp=file+'.'+randomUUID();
  fs.writeFileSync(temp, typeof obj==='string'?obj:JSON.stringify(obj,null,2),{flag:'wx',mode:0o600});
  fs.renameSync(temp,file);
}
function dir(parent,name){
  const target=path.join(parent,name);
  if(!fs.existsSync(target))fs.mkdirSync(target);
  assert(fs.lstatSync(target).isDirectory()&&fs.realpathSync.native(target)===target,'unsafe directory');
  return target;
}
function git(root,...args){
  return execFileSync('git',['--no-optional-locks','-c','core.fsmonitor=false','-C',root,...args],
    {encoding:'utf8',timeout:30000,maxBuffer:64000000,windowsHide:true});
}
function config(root,meta){
  const c=read(path.join(meta,'pr-review.json'));
  assert(c.reading===undefined||['classic','indexed'].includes(c.reading),'unknown reading mode');
  assert(typeof c.intent==='string' && c.intent.trim() && Array.isArray(c.paths),'missing intent or explicit scope');
  if(!c.base){
    const choices=git(root,'branch','--list','--format=%(refname:short)','main','master').trim().split('\n').filter(Boolean);
    assert(choices.length===1,'ambiguous local base');c.base=choices[0];
  }
  for(const [k,d] of [['budgetMs',1800000],['timeoutMs',600000]]){
    c[k]??=d;assert(Number.isSafeInteger(c[k])&&c[k]>0&&c[k]<=d,'bad limit');
  }
  // Trusted external check scripts must not change after a dispatch.
  const programs=[...(c.checks||[]),c.proof,c.post].filter(Boolean);
  for(const argv of programs)
    assert(Array.isArray(argv)&&argv.length&&argv.every(v=>typeof v==='string'&&v.trim()),'invalid command');
  for(const argv of [c.proof,c.post].filter(Boolean)){
    const tool=argv.find((arg,i)=>i>0&&path.isAbsolute(arg))||argv[0];
    assert(path.isAbsolute(tool)&&fs.statSync(tool).isFile(),'expected absolute trusted verifier path');
    const rel=path.relative(root,fs.realpathSync.native(tool));
    assert(rel.startsWith('..'+path.sep)||path.isAbsolute(rel),'verifier must be outside candidate');
  }
  for(const key of ['large','allowRepair'])assert([true,false,undefined].includes(c[key]),'invalid '+key);
  c.trusted=programs.flat().filter(x=>typeof x==='string'&&path.isAbsolute(x)&&fs.statSync(x).isFile())
    .map(x=>digest(fs.readFileSync(x).toString('base64')));
  assert(c.checks?.length,'missing trusted project checks');
  return c;
}
function publish(s){
  const r=last(s);
  const receipts=s.rounds.flatMap(x=>x.groups.flatMap(g=>g.rows));
  const result={id:s.id,version:r?.version,round:s.rounds.length,status:s.status,reason:s.reason,
    technical:s.technical,approval:s.approval,human:s.human,approvalCode:s.status==='awaiting_human'?s.code:undefined,
    risk:r?.risk,originalRisk:r?.originalRisk,riskUpgrade:r?.riskUpgrade,stages:s.rounds.map(x=>({
      risk:x.risk,originalRisk:x.originalRisk,riskUpgrade:x.riskUpgrade,
      version:x.version,tree:x.snapshot.tree,checks:x.checks?.ok,replayed:x.replayed?.map(p=>p.status),
      leads:x.discovery ? x.groups.flatMap(g=>g.rows.flatMap(row=>row.answer.findings)) : undefined,
      groups:x.groups.map(g=>({phase:g.phase,
        dispatchWaitMs:Math.min(...g.rows.map(a=>a.started))-Math.min(...g.tasks.map(t=>t.issued)),
        activeMs:Math.max(...g.rows.map(a=>a.finished))-Math.min(...g.rows.map(a=>a.started)),
        agents:g.rows.map(({actor,started,finished,tokens})=>({actor,started,finished,tokens}))})),
      findings:x.decisions.map(({issue,proof,yes,no,abstain,status})=>({id:issue.id,location:issue.location,
        evidence:issue.evidence,reportedSeverity:issue.severity,
        severity:status==='confirmed'?proof.severity:issue.severity,yes,no,abstain,status}))})),
    actors:receipts.length,tokens:receipts.every(x=>Number.isFinite(x.tokens))?receipts.reduce((a,x)=>a+x.tokens,0):null,
    elapsedMs:(s.finished||Date.now())-s.created,
    humanWaitMs:s.pausedAt?Math.max(0,(s.human?.at||s.finished||Date.now())-s.pausedAt):0,
    commit:s.committed?.commit,rollback:s.reverted?.commit,post:s.post?.status};
  save(s.control,s);
  const output=s.out||s.top;
  save(path.join(output,'result.json'),result);
  if(r)save(path.join(output,'evidence.json'),{...r,snapshot:{head:r.snapshot.head,tree:r.snapshot.tree,
    branch:r.snapshot.branch,base:r.snapshot.base},post:s.post,committed:s.committed,reverted:s.reverted,
    repairs:s.rounds.flatMap(x=>x.groups.filter(g=>g.phase==='fix'))});
  save(path.join(output,'报告.md'),['# 本地 PR 审阅','',s.status+' · '+(s.reason||'')+' · '+(r?.risk||'未分级'),
    '',s.config.intent,'','版本 '+(r?.version||'')+' / 第 '+s.rounds.length+' 轮',
    ...(r?.riskUpgrade?['','第 '+r.riskUpgrade.round+' 轮文件预判为 '+r.riskUpgrade.from+'，可信复算确认 S1（'+
      r.riskUpgrade.reason+'，问题 '+r.riskUpgrade.id+'），修复后仍须专项复审、终审和本人签收。']:[]),
    '','提交 '+(result.commit||'无')+'　撤销 '+(result.rollback||'无')+'　Token '+(result.tokens??'未知'),'',
    ...result.stages.flatMap((x,i)=>['## 第 '+(i+1)+' 轮','',
      ...x.groups.map(g=>'- '+g.phase+'　'+g.agents.length+' 人，等待 '+g.dispatchWaitMs+' ms，执行 '+g.activeMs+' ms'),
      '',
      ...(x.leads?['仅首审，原始线索 '+x.leads.length+' 条，可能重复。未投票、未验真、未放行。','',
        ...x.leads.map(f=>'- '+f.severity+' '+f.location+' · '+f.evidence),'']:[]),
      ...x.findings.map(f=>'- '+f.status+' '+f.severity+
      ' '+f.location+' · 成立 '+f.yes+' / 不成立 '+f.no+' / 存疑 '+f.abstain+' · '+f.evidence),'']),
    result.commit&&!result.rollback?'如需撤销，调用 $pr-review 回滚上次。':'',r?'[证据与检查记录](evidence.json)':''].join('\n'));
  return {status:s.status,reason:s.reason,round:result.round,version:result.version,output,commit:result.commit,rollback:result.rollback,
    approvalCode:result.approvalCode,jobs:s.jobs?.map(({task,message})=>({task,message}))};
}
function end(s,status,reason){
  s.status=status;s.reason=reason;s.jobs=null;
  if(!['committing','awaiting_human'].includes(status))s.finished=Date.now();
}
function onTime(s){
  assert(Date.now()<s.until && (!s.jobs||s.jobs.every(x=>Date.now()<x.expires)),'timeout');
}
function same(s){
  assert.equal(digest(config(s.root,s.meta)),digest(s.config),'policy or inputs changed');
  const current=capture(s.root,s.config.base,s.config.paths);
  assert.equal(digest(current),digest(last(s).snapshot),'candidate changed');
}
function queue(s,phase,extra){
  onTime(s);
  s.jobs=dispatch(s,phase,extra);s.status='awaiting_'+phase;s.reason=null;
}
function analyze(root,c,snapshot){
  const args=['diff','--no-ext-diff','--no-textconv','--no-renames'];
  const versions=[snapshot.base,snapshot.tree,'--'];
  const changed=git(root,...args,'--name-only','-z',...versions).split('\0').filter(Boolean);
  const deleted=git(root,...args,'--diff-filter=D','--name-only','-z',...versions).split('\0').filter(Boolean);
  const patch=git(root,...args,'--no-color',...versions);
  const impacts=[...(c.impacts||[])];
  if(changed.some(f=>/^(\.agents\/|\.gitlab-ci|\.codex\/)/i.test(f))&&!impacts.includes('review_rules'))impacts.push('review_rules');
  const policy={scope:'shared',rollback:c.rollback||'easy',large:!!c.large,impacts};
  const {analysis,code_review}=assess(root,{code_review:policy,checks:[]},changed,{deleted,untracked:[]},patch,
    git(root,'ls-files','--stage','-z'),{deep:false});
  assert(!analysis.warnings.some(x=>x.includes('Binary delta')),'unverified binary changes');
  return {analysis,changed,patch,code_review};
}
function replay(s,r,issue){
  onTime(s);
  return prove(s.root,r.snapshot.base,r.snapshot.tree,s.config,issue,s.until);
}
function begin(s,snapshot){
  delete s.finished;
  const c=s.config,prior=last(s);
  const stop=stopReason(s.rounds,snapshot.tree);
  if(stop)return end(s,'stopped',stop);
  const {analysis,changed,patch}=analyze(s.root,c,snapshot);
  if(!changed.length)return end(s,'no_changes','empty diff');
  const version=digest({snapshot,config:c});
  const originalRisk=analysis.effective_risk,riskUpgrade=prior?.riskUpgrade;
  const r={version,snapshot,changed,analysis,originalRisk,riskUpgrade,
    risk:riskUpgrade?'high':originalRisk,groups:[],decisions:[],blocking:[]};
  s.rounds.push(r);s.high=r.risk==='high';s.approval=s.high?'required':'not_required';s.technical='pending';
  s.out=dir(s.top,'v'+String(s.rounds.length).padStart(3,'0'));
  s.source=path.join(s.home,'tree-'+s.rounds.length);
  s.patch=path.join(s.home,'diff-'+s.rounds.length+'.patch');
  fs.writeFileSync(s.patch,patch,{flag:'wx'});
  r.checks=checks(s.root,snapshot.tree,c,s.until);
  if(!r.checks.ok)return end(s,'unverified','required_checks_failed');
  materialize(s.root,snapshot.tree,s.source,s.until);
  if(prior){
    r.replayed=prior.blocking.map(x=>replay(s,r,x.issue));
    if(r.risk===prior.risk&&prior.snapshot.base===snapshot.base){
      r.recheck={unresolved:prior.blocking.map(x=>x.issue),delta:git(s.root,'diff','--no-textconv','--no-ext-diff',
        prior.snapshot.tree,snapshot.tree,'--'),callers:analysis.outside_diff};
    }
  }
  same(s);
  queue(s,'review');
}

function finish(s) {
  onTime(s);same(s);
  const r=last(s);
  s.technical='passed';
  if(s.only||!s.config.paths.length)return end(s,'reviewed',s.only?'review_only':'no_uncommitted_changes');
  if(s.high&&s.approval!=='approved'){
    s.pausedAt=Date.now();
    if(s.native){
      s.nonce=randomUUID();
      s.code=challenge(s);
    }
    return end(s,'awaiting_human','high_risk');
  }
  onTime(s);
  end(s,'committing','commit_in_progress');
  publish(s);
  s.committed=commit(s.root,r.snapshot,s.config.message || s.config.intent.slice(0,100),s.id);
  end(s,'committed_pending','verify_postcommit');
  publish(s);
  const {commit:sha,parent}=s.committed;
  assert.equal(git(s.root,'rev-parse',sha+'^{tree}').trim(),r.snapshot.tree,'commit tree changed');
  if(s.config.post){
    s.post=prove(s.root,parent,sha,{...s.config,proof:s.config.post},
      {kind:'regression',target:'postcommit',args:[]},s.until);
    if(s.post.status==='confirmed'){
      onTime(s);
      s.reverted=rollback(s.root,sha);
      return end(s,'rolled_back','confirmed_postcommit_regression');
    }
    if(s.post.status!=='cleared')return end(s,'committed_pending','inconclusive_postcheck');
  }else{
    s.postChecks=checks(s.root,sha,s.config,s.until);
    s.post={status:s.postChecks.ok?'cleared':'pending',...s.postChecks};
    if(!s.postChecks.ok)return end(s,'committed_pending','postcheck_failed');
  }
  end(s,'committed','verified_local_commit');
}
function conclude(s){
  const r=last(s);
  // A prior failed example cannot disappear merely because a fresh review missed it.
  r.blocking=r.decisions.filter(d=>d.status==='confirmed');
  for(const [i,p] of (r.replayed||[]).entries()){
    const prior=s.rounds.at(-2).blocking[i];
    if(p.status==='confirmed'&&!r.blocking.some(d=>d.issue.id===prior.issue.id))
      r.blocking.push({...prior,proof:p,replayed:true});
  }
  if(r.blocking.length){
    // Classification follows the reproduced impact, including an independently
    // resolved disagreement. The initial reviewer label stays in the evidence.
    const critical=r.blocking.find(d=>d.proof.status==='confirmed'&&d.proof.severity==='S1');
    if(critical&&!r.riskUpgrade){
      r.riskUpgrade={from:r.originalRisk,round:s.rounds.length,id:critical.issue.id,
        severity:critical.proof.severity,reason:critical.proof.reason};
      r.risk='high';s.high=true;s.approval='required';
    }
    s.technical='rejected';
    for(const d of r.blocking)d.fingerprint=digest(d.proof.candidate.value);
    const reason=stopReason(s.rounds,null,r.blocking);
    if(reason)return end(s,'stopped',reason);
    if(s.config.allowRepair===true&&!s.only&&s.config.paths.length&&!s.high){
      r.scratch=path.join(s.home,'repair-'+s.rounds.length);
      materialize(s.root,r.snapshot.tree,r.scratch,s.until);
      return queue(s,'fix',{allowed:s.config.paths,rejected:r.blocking.map(x=>x.issue)});
    }
    return end(s,'rejected','repair_required');
  }
  if(r.decisions.some(d=>d.status==='pending')||r.replayed?.some(p=>p.status!=='cleared'))
    return end(s,'unverified','evidence_incomplete');
  if((s.high||s.config.large)&&!r.groups.some(g=>g.phase==='final'))return queue(s,'final');
  return finish(s);
}
function arbitrate(s){
  const r=last(s),conflict=r.decisions.find(x=>x.status==='pending'&&!x.rechecked);
  if(!conflict)return conclude(s);
  conflict.rechecked=true;
  return queue(s,'verify',{dispute:conflict.issue,observation:conflict.proof.candidate||null});
}
function applyRepair(s) {
  const r=last(s), input=[];
  // Only edits to existing authorized text files are eligible. Git apply is
  // all-or-nothing. The normal candidate checks run again before any commit.
  for(const name of r.snapshot.paths){
    // Git's patch header parser needs POSIX separators even on Windows.
    const rel=path.posix.join(path.basename(s.source),name),fixed=path.posix.join(path.basename(r.scratch),name);
    for(const item of [rel,fixed]){
      const f=path.join(s.home,item);
      assert(fs.lstatSync(f).isFile()&&fs.realpathSync.native(f)===f,'unsafe repair file');
    }
    try{git(s.home,'diff','--no-index','--no-ext-diff','--no-textconv','--',rel,fixed);}
    catch(e){
      assert(e.status===1&&e.stdout?.startsWith('diff --git '),'cannot create repair diff');
      input.push(e.stdout);
    }
  }
  if(!input.length)return end(s,'stopped','unchanged_or_cycle');
  same(s);
  const opts={input:input.join(''),windowsHide:true,timeout:20000,cwd:s.root};
  const args=['apply','-p2','--whitespace=nowarn'];
  execFileSync('git',[...args,'--check','-'],opts);
  execFileSync('git',[...args,'-'],opts);
  return begin(s,capture(s.root,s.config.base,s.config.paths));
}
async function advance(s){
  onTime(s);
  const group=s.jobs, phase=group[0].phase;
  const rows=await runGroup(s);
  onTime(s);
  for(const j of group)assert.equal(digest(read(j.file)),j.hash,'dispatch modified before receipt');
  const r=last(s);
  const used=new Set(s.rounds.flatMap(x=>x.groups.flatMap(g=>g.rows.map(a=>a.actor))));
  validate(group,rows,used);
  same(s);
  r.groups.push({phase,tasks:group.map(({task,issued,hash,role})=>({task,issued,hash,role})),rows});
  s.jobs=null;
  if(phase==='review'||phase==='final'){
    const issues=findings(rows,{verifiedTargets:!!s.config.proof});
    if(s.discovery&&s.only&&phase==='review'){
      r.discovery=issues;
      s.technical='not_evaluated';
      return end(s,'discovery_only','first_pass_only');
    }
    if(issues.length){
      r.issues=issues;
      return queue(s,'vote',{issues});
    }
    return conclude(s);
  }
  if(phase==='vote'){
    for(const {answer} of rows)assert.equal(answer.votes?.length,r.issues.length,'ballot size');
    for(const issue of r.issues){
      const proof=replay(s,r,issue);
      r.decisions.push(tally(issue,rows,proof));
    }
    return arbitrate(s);
  }
  if(phase==='verify'){
    const item=r.decisions.findLast(x=>x.issue.id===read(group[0].file).dispute.id&&x.status==='pending');
    const ballots=r.groups.findLast(g=>g.phase==='vote').rows;
    const again=replay(s,r,item.issue);
    const original=item.proof;
    Object.assign(item,tally(item.issue,ballots,again,rows[0].answer),{original});
    if(original.status!=='pending'&&original.status!==again.status)item.status='pending';
    return arbitrate(s);
  }
  assert(phase==='fix'&&rows[0].answer.complete===true,'incomplete repair');
  return applyRepair(s);
}

function challenge(s){
  return digest([s.id,s.parent,s.pausedAt,last(s).version,s.nonce,digest(last(s).groups)]).slice(0,12);
}
async function execute(root,meta,action,args){
  if(action==='start'){
    assert(args.every(x=>['--native','--only','--discovery'].includes(x)),'unknown option');
    assert(!args.includes('--discovery')||args.includes('--only'),'discovery requires --only');
  }
  else assert(args.length===(['approve','deny'].includes(action)?1:0),'unexpected arguments');
  const home=dir(meta,'pr-review-state'),control=path.join(home,'current.json');
  let s=fs.existsSync(control)?read(control):null;
  if(action==='rollback'){
    assert(!s?.jobs,'finish or stop active review before rollback');
    const result=rollback(root);
    if(!result.already&&s?.committed?.commit===result.reverted){
      s.reverted=result;end(s,'rolled_back',s.reason==='confirmed_postcommit_regression'?s.reason:'explicit_revert');
      publish(s);
    }
    return result;
  }
  if(action==='start'){
    const c=config(root,meta),snap=capture(root,c.base,c.paths);
    const only=args.includes('--only'),native=args.includes('--native');
    if(s?.jobs||s?.status==='awaiting_human'){
      if(s.jobs&&Date.now()>=s.jobs[0].expires){end(s,'stopped','timeout');return publish(s);}
      assert(s.only===only&&s.native===native&&!!s.discovery===args.includes('--discovery'),'different active mode');
      try{same(s);}catch{end(s,'stopped','snapshot_or_policy_changed');return publish(s);}
      return publish(s);
    }
    if(s&&['rejected','unverified','stopped'].includes(s.status)&&s.config.intent===c.intent
       &&s.config.base===c.base&&s.rounds.length){
      if(s.rounds.some(r=>r.snapshot.tree===snap.tree)){
        if(s.status==='rejected')end(s,'stopped','unchanged_or_cycle');
        return publish(s);
      }
      if(s.status==='rejected'){
        assert(s.only===only&&s.native===native&&!!s.discovery===args.includes('--discovery'),'different active mode');
        action='resume';
      }
    }
    if(action==='start'){
      const id=new Date().toISOString().replace(/[-:.]/g,'')+'_PR-'+randomUUID().slice(0,8);
      const top=dir(dir(root,'role-team-output'),id);
      if(native)assert(process.env.CODEX_THREAD_ID,'native dispatch requires a Codex parent');
      s={root,meta,control,id,home:dir(home,id),top,only,native,discovery:args.includes('--discovery'),parent:process.env.CODEX_THREAD_ID||null,
        config:c,created:Date.now(),until:Date.now()+c.budgetMs,rounds:[]};
      begin(s,snap);
    }
  }
  assert(s&&s.root===root&&s.control===control,'missing task');
  try{
    if(action==='status'){
      if(s.jobs&&Date.now()>=s.jobs[0].expires)end(s,'stopped','timeout');
      return publish(s);
    }
    if(action==='resume'){
      assert.equal(s.status,'rejected','nothing to resume');
      assert.equal(digest(s.config),digest(config(root,meta)),'changed contract');
      onTime(s);begin(s,capture(root,s.config.base,s.config.paths));
    }else if(action==='next'){
      assert(s.jobs&&s.native,'no native dispatch');
      await advance(s);
    }else if(action==='sign'){
      assert(s.status==='awaiting_human'&&s.native&&s.technical==='passed'&&s.high&&s.code&&
        s.parent===process.env.CODEX_THREAD_ID&&s.code===challenge(s),'no matching chat approval');
      same(s);
      const event=await require('./signoff.cjs').decision(s.parent,s.pausedAt,s.code);
      s.human={...event,version:last(s).version,source:'Codex.UserMessage',code:s.code};
      s.approval=event.decision==='approve'?'approved':'denied';
      if(s.approval==='approved'){s.until+=Date.now()-s.pausedAt;finish(s);}
      else end(s,'denied','human_denied');
    }else if(action==='approve'||action==='deny'){
      assert.equal(s.status,'awaiting_human');
      assert(!s.code,'use sign for this chat-bound task');
      assert.equal(args[0],last(s).version,'approval version mismatch');
      assert(process.stdin.isTTY,'requires interactive confirmation');
      const rl=require('node:readline/promises').createInterface({input:process.stdin,output:process.stdout});
      try{
        const reply=await rl.question('Confirm '+action+' for '+args[0]+' (type the complete version): ');
        assert(reply===args[0],'not confirmed');
      }finally{rl.close();}
      s.approval=action==='approve'?'approved':'denied';
      if(action==='approve'){s.until+=Date.now()-s.pausedAt;finish(s);}
      else end(s,'denied','human_denied');
    }else assert(action==='start','invalid action');
    while(s.jobs&&!s.native){publish(s);await advance(s);}
  }catch(e){
    if(action==='next'&&s.jobs&&/没有可核验|尚无结构化终答|未找到|找不到/.test(e.message)&&Date.now()<s.jobs[0].expires)throw e;
    if(s.jobs||['committing','committed_pending','rejected'].includes(s.status)||
      (s.status?.startsWith('awaiting_')&&s.status!=='awaiting_human')){
      end(s,s.committed?'committed_pending':'stopped',e.message);
      publish(s);
    }
    throw e;
  }
  return publish(s);
}
async function main(){
  const [action,folder,...args]=process.argv.slice(2);
  assert(folder&&['start','next','status','resume','approve','deny','sign','rollback'].includes(action),
    'review.cjs start|next|resume|status|approve|deny|sign|rollback <repo> [--native] [--only [--discovery]]');
  const root=fs.realpathSync.native(folder);
  assert.equal(fs.realpathSync.native(git(root,'rev-parse','--show-toplevel').trim()),root);
  const meta=fs.realpathSync.native(git(root,'rev-parse','--absolute-git-dir').trim());
  const lock=path.join(meta,'pr-review.run.lock');
  fs.writeFileSync(lock,String(process.pid),{flag:'wx'});
  try{console.log(JSON.stringify(await execute(root,meta,action,args),null,2));}
  finally{fs.unlinkSync(lock);}
}
if(require.main===module)main().catch(e=>{console.error(e.message);process.exitCode=1;});
module.exports={begin,analyze,execute};
