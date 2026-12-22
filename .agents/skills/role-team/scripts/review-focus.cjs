'use strict';

// The experiment consumes these same directions. Only policy chooses production seats.
const DIRECTIONS = Object.freeze({
  general: '全局独审。自主选择最值得检验的用户操作，同时核对功能结果、失败路径及其实际影响。',
  correctness: '功能契约独审。从用户正常入口出发，沿跨模块调用、配置与返回结果向前追踪，验证主要功能、输入边界和兼容性。',
  impact: '影响与恢复独审。从持久化结果反向追溯写入者。优先核对失败、中断、并发与重试后既有状态是否完好，能否恢复，调用方能否识别失败。',
  security: '独立核对权限边界和敏感数据处理，并确认失败时的影响范围、状态和恢复条件。',
  final: '独立终审。复核全部必验项和真实使用结果，包括前置阶段可能未覆盖的高代价失败路径。',
  verification: '依据契约独立核实指定争议项的触发条件和实际后果，给出反证或复现结果。'
});
const PRIORITY = '报告前按已核实后果排序，优先保留既有数据损失和核心操作中断。即使超出分工也要上报重大问题。区分已观察的后果与可能性，写明触发条件、预期、实际、范围和恢复办法。S1 为已有数据丢失或受支持的核心操作不可用，S2 为实质功能错误，S3 为不影响行为的建议。仅 S3 不得驳回，证据不足标未核实，严重度有分歧时提交复核。';

function focus(lane) {
  if (!Object.hasOwn(DIRECTIONS, lane)) throw new Error('unknown review focus: ' + lane);
  return DIRECTIONS[lane] + PRIORITY;
}

// No authorization logic here. Rank only the display, never truncate evidence or the gate input.
function priorityReport(findings, defects = {}, limit = 4) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('positive display limit required');
  const traces = new Map();
  for (const t of defects.results ?? []) {
    const previous = traces.get(t.id);
    if (!previous?.confirmed || (t.confirmed && t.verified_severity === 'S1')) traces.set(t.id, t);
  }
  const items = new Map(findings.map(f => [f.id, f]));
  for (const t of traces.values()) {
    if (!items.has(t.id)) items.set(t.id, { id:t.id, status:'open', severity:t.claimed });
  }
  const level = { S1: 0, S2: 1, S3: 2 };
  const rows = [...items.values()].map(issue => {
    const trace = traces.get(issue.id);
    const grades = [issue.severity, ...(issue.objections ?? []).map(x => x.severity), trace?.verified_severity];
    const severity = grades.filter(s => Object.hasOwn(level, s)).sort((a,b) => level[a]-level[b])[0] ?? null;
    const closed = ['fixed', 'dismissed'].includes(issue.status);
    const advice = issue.status === 'note' || (issue.status === 'open' && severity === 'S3');
    const state = trace?.confirmed ? 'confirmed' : issue.status === 'disputed' ? 'disputed'
      : trace ? 'pending' : closed ? 'closed' : advice ? 'advice' : 'pending';
    const weight = state === 'closed' ? 9 : state === 'advice' ? 8 :
      (level[severity] ?? 1) * 3 + (state === 'confirmed' ? 0 : issue.probe ? 1 : 2);
    return { id: issue.id, severity, state, weight };
  }).sort((a,b) => a.weight - b.weight);
  const all = rows.map(({weight, ...row}) => row);
  return { top: all.slice(0, limit), overflow: all.slice(limit).map(x => x.id),
    pending: all.filter(x => ['pending','disputed'].includes(x.state)).map(x => x.id),
    advice: all.filter(x => x.state === 'advice').map(x => x.id) };
}

// An advisory screen for untrusted first-pass submissions. It cannot grant a release.
function screen(submissions) {
  if (!Array.isArray(submissions) || !submissions.length) throw new Error('missing reviews');
  const incoming = [];
  for (const item of submissions) {
    if (!['pass','reject','unsure'].includes(item.decision) || !Array.isArray(item.findings))
      throw new Error('invalid first-pass review');
    for (const f of item.findings) {
      if (!['S1','S2','S3'].includes(f?.severity) || typeof f.evidence !== 'string' || !f.evidence.trim())
        throw new Error('invalid first-pass finding');
      incoming.push({id: String(incoming.length + 1), status:'open', severity:f.severity});
    }
  }
  const raw = submissions.map(s => s.decision);
  const report = priorityReport(incoming);
  const needsEvidence = submissions.some(s => s.decision === 'unsure' ||
    (s.decision === 'reject' && s.findings.length === 0));
  return { raw, ...report, next: report.pending.length || needsEvidence ? 'verify' : 'no_blocking_finding',
    release_allowed: false };
}

module.exports = { focus, priorityReport, screen };
