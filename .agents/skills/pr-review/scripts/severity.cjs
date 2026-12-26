'use strict';

// The same mapping is used by discovery, verification and the trusted probe.
const levels = Object.freeze({data_loss:'S1', unavailable:'S1', wrong_result:'S2', presentation:'S3'});
const level = effect => Object.hasOwn(levels,effect) ? levels[effect] : null;
const rubric = [
  '先沿真实入口追踪到最终状态，再分级。每项加 effect，evidence 简写触发条件、受影响对象、最终后果与重试能否恢复。',
  'data_loss=S1，已有或其他任务的数据实际被覆盖、删除或不可逆损坏。区分本次可重建的临时输出。遇到失败回退，分别考虑目标未变、已改变和由其他调用持有，不能只看到异常就停止追踪。',
  'unavailable=S1，在受支持的正常环境中，整条核心工作流无法启动、完成或恢复。某一种受支持的部署或入口整体不可用也算，即使别的入口能运行或需要用户手工改动状态才能恢复。说明该入口为何必然受阻。',
  '先界定入口。项目明确交付的标准操作步骤本身也是受支持入口。若照其固定步骤使用任意有效输入都会在启动前失败，属于 unavailable，即使自行改写流程可以绕过。指出支持承诺和必然失败的位置。分开判断各个根因，不能用下游独立故障替上游定级。',
  'wrong_result=S2，局部处理、状态或结果错误，个别参数组合失败但同一标准流程仍能完成。可选示例有误而同一流程有明确可用的替代写法，不因此升档。用户自行误填并被正确拒绝不算缺陷。presentation=S3，仅呈现、文案或非阻断性导航问题。',
  '不要按文件风险、操作名或最坏猜想升档。区分原有问题与本次引入的可达后果，主动寻找使判断不成立的条件，缺乏依据不要报为已证实。'
].join('');
function mismatch(finding) {
  return finding.effect !== undefined && level(finding.effect) !== finding.severity;
}
module.exports={level,rubric,mismatch};
