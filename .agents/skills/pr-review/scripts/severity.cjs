'use strict';

// The same mapping is used by discovery, verification and the trusted probe.
const levels = Object.freeze({data_loss:'S1', unavailable:'S1', wrong_result:'S2', presentation:'S3'});
const level = effect => Object.hasOwn(levels,effect) ? levels[effect] : null;
const rubric = [
  '每项写 effect 和 severity。固定合法的原配置，沿入口核实最终后果。先判是否能启动，再判局部功能。',
  '受支持配置在加载、注册、初始化或第一次核心操作时必然中断，原样重试无效，标 startup="blocked"、unavailable/S1。即使只影响一种合法组合，改配置、改声明、换版本或删功能才可绕过也不降级。写明阻断点和原配置为何无法进入正常服务。',
  '其他核心流程整体不可用也是 unavailable/S1。已有数据实际被覆盖、丢失或不可逆损坏为 data_loss/S1，核实最终写回与回退，不含可重建的临时输出。',
  '同一配置能正常启动，仅部分输入或操作失败为 wrong_result/S2。纯文案或外观为 presentation/S3。区分既有缺陷、误用与本次影响，不按最坏猜想升级。不同输入导致的不同后果分别举证。'
].join('');
// Disagreement goes to independent verification. Never turn a self-reported
// startup marker into proof or silently overwrite the original grade.
function mismatch(finding) {
  if(finding.startup==='blocked' &&
     (finding.effect!=='unavailable'||finding.severity!=='S1'))return true;
  return finding.effect !== undefined && level(finding.effect) !== finding.severity;
}
module.exports={level,rubric,mismatch};
