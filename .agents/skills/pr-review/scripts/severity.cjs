'use strict';

// The same mapping is used by discovery, verification and the trusted probe.
const levels = Object.freeze({data_loss:'S1', unavailable:'S1', wrong_result:'S2', presentation:'S3'});
const effects = Object.freeze({blocked:'unavailable', loss:'data_loss', partial:'wrong_result', cosmetic:'presentation'});
const level = effect => typeof effect==='string' && Object.hasOwn(levels,effect) ? levels[effect] : null;
const expectedEffect = outcome => typeof outcome==='string' && Object.hasOwn(effects,outcome) ? effects[outcome] : null;
const rubric = [
  '固定受支持的入口、原配置、合法输入和用户要拿到的结果。对照改动前后及原样重试，先写 outcome，再报 effect 和 severity。',
  '任一合法任务必然中断、无可用交付物且原样重试无效，记 blocked → unavailable/S1。即使只影响一种命令或输入，换输入、改配置才可绕行也不降级。加载、注册或初始化阻断另标 startup="blocked"。',
  '已有数据不可恢复地丢失或损坏记 loss → data_loss/S1，核对最终写回与回退。仍能完成但结果局部错误记 partial → wrong_result/S2。纯展示记 cosmetic → presentation/S3。',
  '不同后果分开举证。非法输入、可恢复异常或内部某分支失败不足以认定阻断。结局不明写 unknown 待复核。'
].join('');

// Missing outcome is a legacy receipt. Explicit unknown is an unresolved claim.
// Check every observation against its own grade before comparing the group.
function conflicts(issue,proof) {
  const reasons=new Set();
  const reports=[issue,...(issue.support||[])];
  const distinct=key=>new Set(reports.map(f=>f[key]).filter(value=>value!==undefined)).size;
  const outcomes=distinct('outcome');
  if(issue.gradeDisagreement||distinct('effect')>1||outcomes>1||(outcomes&&distinct('severity')>1))
    reasons.add('disagreement');
  for(const f of reports){
    if(f.outcome!==undefined){
      const expected=expectedEffect(f.outcome);
      if(!expected)reasons.add('unknown_outcome');
      else if(f.effect!==expected||f.severity!==level(expected))reasons.add('outcome_mismatch');
    }
    if(f.startup==='blocked'&&(f.effect!=='unavailable'||f.severity!=='S1'))reasons.add('startup_mismatch');
    if(f.effect!==undefined&&level(f.effect)!==f.severity)reasons.add('effect_mismatch');
    if(proof?.status==='confirmed'&&(
      (proof.candidate?.impact!==undefined&&f.effect!==undefined&&proof.candidate.impact!==f.effect)||
      (f===issue&&proof.severity!==f.severity)))reasons.add('proof_mismatch');
  }
  return [...reasons];
}
const mismatch=(issue,proof)=>conflicts(issue,proof).length>0;
module.exports={level,expectedEffect,rubric,conflicts,mismatch};
