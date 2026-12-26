'use strict';

// Optional adapter for a running Codex collaboration. Read only the bound
// rollouts. Never copy logs, tool output, ciphertext or parse errors into reports.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');

const threadId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
function check(ok, reason) {
  if (!ok) throw new Error('Codex 回执核对失败，' + reason);
}

function rollout(home, id) {
  check(typeof id === 'string' && threadId.test(id), '线程编号无效');
  // A resumed thread can have a second UUID after the original thread ID.
  const entries = fs.globSync('**/rollout-*-' + id + '{,_*}.jsonl', { cwd: home });
  check(entries.length === 1, '找不到唯一的活动会话日志');
  const file = fs.realpathSync.native(path.join(home, entries[0]));
  const relative = path.relative(home, file);
  check(relative && !path.isAbsolute(relative) && !relative.split(path.sep).includes('..')
    && relative === entries[0] && fs.statSync(file).isFile(), '会话日志路径异常');
  return file;
}

function parse(value) {
  try { return JSON.parse(value); } catch { check(false, '日志或终答不是有效 JSON'); }
}

async function scan(file, relevant, visit) {
  // Bound reads to the current file size, even if the parent is still running.
  const size = fs.statSync(file).size;
  check(size > 0, '会话日志为空');
  const input = fs.createReadStream(file, { encoding: 'utf8', end: size - 1 });
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (!relevant(line)) continue;
      const { type, payload, timestamp } = parse(line);
      visit(type, payload, Date.parse(timestamp));
    }
  } finally { input.destroy(); }
}

async function dispatch(file, parent, tasks) {
  let sender;
  const calls = new Map();
  function relevant(line) {
    if (line.includes('"session_meta"') || line.includes('"spawn_agent"')) return true;
    if (!calls.size || !(line.includes('"SubAgentActivity"') || line.includes('"function_call_output"'))) return false;
    for (const id of calls.keys()) if (line.includes(id)) return true;
    return false;
  }
  await scan(file, relevant, (type, p, time) => {
    if (type === 'session_meta') {
      check(!sender && p.id === parent, '父会话不匹配');
      sender = p.agent_path || '/root';
    }
    if (type === 'response_item' && p.type === 'function_call' && p.name === 'spawn_agent') {
      const args = parse(p.arguments);
      const task = tasks.get(args.task_name);
      if (!task) return;
      check(!task.id && !calls.has(p.call_id) && sender && p.namespace === 'collaboration' && typeof p.call_id === 'string'
        && p.call_id && args.fork_turns === 'none', '派发重复或子会话继承了历史');
      const encrypted = typeof args.message === 'string' && /^gAAAA[A-Za-z0-9_=-]{70,}$/.test(args.message);
      check(encrypted || args.message === task.message, '派发内容不匹配');
      Object.assign(task, { id: p.call_id, time, encrypted: encrypted ? args.message : null,
        sender, recipient: sender + '/' + args.task_name });
      calls.set(p.call_id, task);
    }
    if (type === 'event_msg' && p.type === 'item_completed' && p.item?.type === 'SubAgentActivity'
        && p.item.kind === 'started') {
      const call = calls.get(p.item.id);
      check(call !== null, '席位不足的派发出现迟到的启动记录');
      if (!call) return;
      check(!Object.hasOwn(call, 'actor') && p.item.agent_path === call.recipient, '子会话启动记录不匹配');
      call.actor = p.item.agent_thread_id;
    }
    if (type === 'response_item' && p.type === 'function_call_output') {
      const call = calls.get(p.call_id);
      check(call !== null, '席位不足的派发出现重复回执');
      if (!call) return;
      if (p.output === 'collab spawn failed: agent thread limit reached') {
        // The host rejected this attempt before creating a worker. Reserve
        // its call ID permanently, so a late start or reply cannot be ignored.
        check(!Object.hasOwn(call,'actor') && !call.confirmed && !call.capacityRetry,
          '席位不足重试冲突或已用尽');
        calls.set(p.call_id, null);
        call.capacityRetry = true;
        delete call.id;
        return;
      }
      const output = parse(p.output);
      check(!call.confirmed && output.task_name === call.recipient, '派发结果不匹配');
      call.confirmed = output;
    }
  });
  const actors = new Set();
  for (const call of tasks.values()) {
    const { confirmed } = call;
    call.actor ??= confirmed?.agent_id;
    check(call.id && confirmed && call.actor && call.actor !== parent && (!confirmed.agent_id || confirmed.agent_id === call.actor),
      '没有可核验的子会话派发记录');
    check(!actors.has(call.actor), '子会话重复');
    actors.add(call.actor);
  }
}

async function collectGroup(parentThreadId, assignments) {
  check(Array.isArray(assignments), '缺少派发任务列表');
  if (!assignments.length) return [];
  const tasks = new Map();
  for (const assignment of assignments) {
    const { task, message } = assignment || {};
    check(typeof task === 'string' && /^[a-z0-9_]+$/.test(task) && typeof message === 'string'
      && message.trim(), '缺少派发任务名或消息');
    check(!tasks.has(task), '派发任务名重复');
    tasks.set(task, { message });
  }
  const home = fs.realpathSync.native(path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions'));
  await dispatch(rollout(home, parentThreadId), parentThreadId, tasks);
  return Promise.all(Array.from(tasks.values(), call => collectChild(home, parentThreadId, call)));
}

async function collect(parentThreadId, assignment) {
  return (await collectGroup(parentThreadId, [assignment]))[0];
}

async function collectChild(home, parentThreadId, call) {
  const { actor, sender, recipient, message } = call;
  let meta, turn, delivered, started, finished, answer, tokens = null;
  await scan(rollout(home, actor), line => /"(session_meta|agent_message|task_started|task_complete|turn_aborted|user_message|token_usage_record)"|"role"\s*:\s*"user"/.test(line),
    (type, p, time) => {
      if (type === 'session_meta') {
        check(!meta && p.id === actor && p.parent_thread_id === parentThreadId && p.agent_path === recipient
          && !p.forked_from_id && !p.subagent_history_start_ordinal, '子会话来源或继承记录不符');
        meta = true;
      }
      if (type === 'response_item' && p.type === 'message' && p.role === 'user') {
        // A fresh worker still gets Codex's automatic project/environment context.
        check(!delivered && p.content.every(c => c.type === 'input_text'
          && (c.text.startsWith('# AGENTS.md instructions for ') || c.text.startsWith('<environment_context>'))),
        '子会话收到额外用户指令');
      }
      if (type === 'response_item' && p.type === 'agent_message') {
        check(turn && !finished && !delivered && p.author === sender && p.recipient === recipient,
          '子会话收到额外消息或派发来源不符');
        const header = 'Message Type: NEW_TASK\nTask name: ' + recipient + '\nSender: ' + sender + '\nPayload:\n';
        const parts = [...p.content];
        if (parts[0]?.type === 'input_text' && parts[0].text === header) parts.shift();
        check(parts.length === 1, '派发消息包含额外内容');
        if (call.encrypted) {
          check(parts[0].type === 'encrypted_content' && parts[0].encrypted_content === call.encrypted,
            '父子会话派发密文不匹配');
        } else {
          check(parts[0].type === 'input_text' && [message, header + message].includes(parts[0].text),
            '子会话收到的消息不匹配');
        }
        delivered = true;
      }
      if (type === 'token_usage_record' && turn && p.thread_id === actor && p.turn_id === turn) {
        const total = p.turn_token_usage?.total_tokens;
        if (Number.isSafeInteger(total) && total >= 0) tokens = total;
      }
      if (type !== 'event_msg') return;
      check(p.type !== 'turn_aborted' && p.type !== 'user_message', '子会话中断或有额外用户输入');
      if (p.type === 'task_started') {
        check(meta && !turn && p.turn_id && time >= call.time, '子会话重复启动或时间不符');
        turn = p.turn_id;
        started = time;
      }
      if (p.type === 'task_complete') {
        check(delivered && !finished && p.turn_id === turn && time >= started, '子会话终答与派发不匹配');
        finished = time;
        answer = parse(p.last_agent_message);
      }
    });
  check(finished && answer && typeof answer === 'object' && !Array.isArray(answer), '尚无结构化终答');
  // Encrypted rollout messages cannot be compared to plaintext directly. Bind
  // the exact ciphertext above and require the reviewer to echo the full prompt.
  if (call.encrypted || Object.hasOwn(answer, 'dispatch_echo')) {
    check(answer.dispatch_echo === message, '终答没有逐字回显本次派发消息');
    delete answer.dispatch_echo;
  }
  return { actor, started, finished, tokens, answer, ...(call.capacityRetry?{capacityRetry:true}:{}) };
}

module.exports = { collect, collectGroup, rollout, scan };
