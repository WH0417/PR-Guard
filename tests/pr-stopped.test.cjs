'use strict';
const {test,mock}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {randomUUID}=require('node:crypto');
const digest=require('../.agents/skills/pr-review/scripts/digest.cjs');
// Start at a pending native dispatch. Stub only the Git snapshot. Read synthetic
// rollouts through the production host, including task binding and token usage.
const gitops=require('../.agents/skills/pr-review/scripts/gitops.cjs');
const capture=mock.method(gitops,'capture',()=>({tree:'fixed'}));
const {execute}=require('../.agents/skills/pr-review/scripts/review.cjs');
capture.mock.restore();

function fixture(t,windows,{usage=[10,20,30],badToken=false,drift=false,prior=false}={}){
  const tmp=fs.realpathSync.native(os.tmpdir()),root=fs.mkdtempSync(path.join(tmp,'pr-stopped-'));
  const old=process.env.CODEX_HOME;
  process.env.CODEX_HOME=root;
  t.after(()=>{
    if(old===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=old;
    assert.equal(path.dirname(root),tmp);
    assert.equal(fs.realpathSync.native(root),root);
    fs.rmSync(root,{recursive:true,maxRetries:3});
  });
  const sessions=path.join(root,'sessions'),home=path.join(root,'pr-review-state');
  fs.mkdirSync(sessions);fs.mkdirSync(home);
  const parent=randomUUID(),issued=Date.now()-4000,until=issued+600000,control=path.join(home,'current.json');
  const row=(type,payload,offset=0)=>({type,payload,timestamp:new Date(issued+offset).toISOString()});
  const log=(id,rows)=>fs.writeFileSync(path.join(sessions,'rollout-test-'+id+'.jsonl'),
    rows.map(x=>JSON.stringify(x)).join('\n')+'\n');
  const calls=[row('session_meta',{id:parent})];
  const jobs=windows.map(([start,end],i)=>{
    const task='seat'+i,actor=randomUUID(),turn_id=randomUUID(),message='private-dispatch'+i,token='private-token'+i;
    const recipient='/root/'+task,file=path.join(home,task+'.json'),packet={token};
    fs.writeFileSync(file,JSON.stringify(packet));
    calls.push(row('response_item',{type:'function_call',name:'spawn_agent',namespace:'collaboration',call_id:task,
      arguments:JSON.stringify({task_name:task,fork_turns:'none',message})}),
      row('response_item',{type:'function_call_output',call_id:task,
        output:JSON.stringify({agent_id:actor,task_name:recipient})}));
    const count=n=>row('token_usage_record',{thread_id:actor,turn_id,turn_token_usage:{total_tokens:n}},start);
    const answer={token:badToken&&i===1?'private-unbound':token,dispatch_echo:message,
      complete:true,evidence:'private-answer',findings:[]};
    log(actor,[row('session_meta',{id:actor,parent_thread_id:parent,agent_path:recipient}),
      row('event_msg',{type:'task_started',turn_id},start),
      row('response_item',{type:'agent_message',author:'/root',recipient,content:[{type:'input_text',text:message}]},start),
      ...(usage[i]==null?[]:[count(1),count(usage[i])]),
      row('event_msg',{type:'task_complete',turn_id,last_agent_message:JSON.stringify(answer)},end)]);
    return {task,role:['main','edge','risk'][i],file,hash:digest(packet),message,token,phase:'review',issued,expires:until};
  });
  log(parent,calls);
  const config={base:'main',intent:'fixture',paths:[],checks:[['noop']],trusted:[[]],budgetMs:1800000,timeoutMs:600000};
  fs.writeFileSync(path.join(root,'pr-review.json'),JSON.stringify(config));
  const round={version:'v',snapshot:{tree:drift?'changed':'fixed'},groups:[],decisions:[],pending:[],examples:[]};
  const rounds=prior?[{...round,groups:[{phase:'review',tasks:[{issued}],rows:[
    {actor:'old',started:issued,finished:issued+1,tokens:13}]}]},round]:[round];
  fs.writeFileSync(control,JSON.stringify({root,meta:root,control,home,out:root,config,parent,jobs,rounds,
    native:true,only:true,discovery:true,created:issued,until,status:'awaiting_review',technical:'pending'}));
  const read=name=>fs.readFileSync(path.join(root,name),'utf8');
  return {issued,run:action=>execute(root,root,action,[]),report:()=>read('报告.md'),result:()=>JSON.parse(read('result.json')),
    persisted:()=>['pr-review-state/current.json','result.json','evidence.json','报告.md'].map(read).join('\n')};
}

test('three verified seats without a common active instant stop and retain cost only, once',async t=>{
  const f=fixture(t,[[100,300],[200,600],[400,500]]);
  await assert.rejects(f.run('next'),/reviewers did not overlap/);
  const result=f.result(),stage=result.stages[0],g=stage.stoppedGroup;
  assert.equal(result.status,'stopped');assert.equal(result.technical,'pending');
  assert.deepEqual([result.actors,result.tokens,result.acceptedActors,result.acceptedTokens],[3,60,0,0]);
  assert.deepEqual([stage.groups,stage.findings,stage.leads,result.commit],[[],[],undefined,undefined]);
  assert.equal(g.accepted,false);
  assert.deepEqual([g.issued,g.started,g.finished],[f.issued,f.issued+100,f.issued+600]);
  assert.deepEqual([g.actors,g.tokens,g.dispatchWaitMs,g.activeMs,g.gapMs],[3,60,100,500,100]);
  assert.deepEqual(g.agents.map(a=>[a.role,a.dispatchWaitMs,a.tokens]),[['main',100,10],['edge',200,20],['risk',400,30]]);
  assert.match(f.report(),/未通过并行校验.*3 席.*等待 100 ms.*跨度 500 ms.*token 60/);
  assert.ok(f.report().includes(new Date(f.issued+300).toISOString()));
  assert.doesNotMatch(f.persisted(),/private-/);
  const status=await f.run('status');
  assert.equal(status.jobs,undefined);assert.deepEqual(status.stoppedGroup,g);
  assert.deepEqual(f.result(),result);
  await assert.rejects(f.run('next'),/no native dispatch/);
});
test('touching intervals fail, absent usage stays unknown and prior accepted work remains separate',async t=>{
  const f=fixture(t,[[50,100],[100,200]],{usage:[10,null],prior:true});
  await assert.rejects(f.run('next'),/reviewers did not overlap/);
  const result=f.result(),g=result.stages[1].stoppedGroup;
  assert.deepEqual([result.actors,result.tokens,result.acceptedActors,result.acceptedTokens],[3,null,1,13]);
  assert.equal(g.gapMs,0);assert.equal(g.tokens,null);
  assert.deepEqual(g.agents.map(a=>a.tokens),[10,null]);
  assert.match(f.report(),/Token 未知/);
});
for(const [option,reason] of [['badToken',/^wrong task token$/],['drift',/candidate changed/]]){
  test('unverified '+option+' cannot create an attributed stopped group',async t=>{
    const f=fixture(t,[[50,100],[110,200]],{[option]:true});
    await assert.rejects(f.run('next'),{message:reason});
    assert.equal(f.result().status,'stopped');
    assert.equal(f.result().stages[0].stoppedGroup,undefined);
    assert.doesNotMatch(f.persisted(),/private-/);
  });
}
test('a positive overlap still takes the existing discovery path',async t=>{
  const f=fixture(t,[[100,301],[300,500]]);
  assert.equal((await f.run('next')).status,'discovery_only');
  const r=f.result();
  assert.deepEqual([r.actors,r.tokens,r.stages[0].groups.length],[2,30,1]);
  assert.ok(!('stoppedGroup' in r.stages[0])&&!('acceptedActors' in r));
});
