'use strict';

// Read the current parent's user events only. The caller owns the one-use
// challenge and its binding to the paused version. Never return chat text.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { rollout, scan } = require('./host.cjs');

const only = (obj, keys) => Object.keys(obj).every(k => keys.includes(k));
const empty = v => v == null || (Array.isArray(v) && v.length === 0);
const nonempty = v => typeof v === 'string' && v.length > 0;

function plainText(p, parent, since, at) {
  if (p.type === 'user_message') {
    // Older rollouts store the text and all attachment lists on the event.
    if (only(p, ['type', 'thread_id', 'turn_id', 'message', 'images', 'local_images', 'text_elements'])
        && (p.thread_id === undefined || p.thread_id === parent)
        && empty(p.images) && empty(p.local_images) && empty(p.text_elements)) return p.message;
    return;
  }
  // Current Codex desktop emits a completed UserMessage. Context, AGENTS.md
  // and tool output are separate response_items. Keep the original text intact.
  const item = p.item;
  if (!only(p, ['type', 'thread_id', 'turn_id', 'started_at_ms', 'completed_at_ms', 'item'])
      || p.thread_id !== parent || !nonempty(p.turn_id)
      || !Number.isSafeInteger(p.started_at_ms) || !Number.isSafeInteger(p.completed_at_ms)
      || p.started_at_ms <= since || p.completed_at_ms < p.started_at_ms || p.completed_at_ms > at
      || !only(item, ['type', 'id', 'client_id', 'content']) || !nonempty(item.id) || !nonempty(item.client_id)
      || !Array.isArray(item.content) || item.content.length !== 1) return;
  const [part] = item.content;
  if (part?.type === 'text' && only(part, ['type', 'text', 'text_elements'])
      && empty(part.text_elements)) return part.text;
}

// Compare the entire user event. Desktop can append a line ending when
// copying one line, including the bold inline-code form shown in chat.
// No trimming, Markdown parsing, substring match, or extraction from quotes.
function matchDecision(text, code, at, desktop) {
  if (typeof text !== 'string') return;
  for (const [label, decision] of [['批准', 'approve'], ['拒绝', 'deny']]) {
    const command = label + ' ' + code;
    if (text === command) return { decision, at };
    if (!desktop) continue;
    const displayed = '**`' + command + '`**';
    for (const ending of ['', '\n', '\r\n']) {
      if (text === command + ending) return { decision, at, format: 'desktop-line' };
      if (text === displayed + ending || text === displayed + '  ' + ending)
        return { decision, at, format: 'desktop-bold-code' };
    }
  }
}

async function decision(parentThreadId, sinceEpochMs, code) {
  const now = Date.now();
  if (!parentThreadId || process.env.CODEX_THREAD_ID !== parentThreadId
      || !Number.isSafeInteger(sinceEpochMs) || sinceEpochMs < 0 || sinceEpochMs >= now
      || typeof code !== 'string' || !/^[0-9a-f]{12}$/.test(code)) {
    throw new Error('聊天签收失败，当前会话、暂停时间或签收码无效');
  }
  let bound = false, result, ambiguous = false;
  try {
    const home = fs.realpathSync.native(path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions'));
    const file = rollout(home, parentThreadId);
    await scan(file, line => /"(session_meta|user_message|UserMessage|thread_rolled_back)"/.test(line), (type, p, at) => {
      if (type === 'session_meta') {
        if (bound || p.id !== parentThreadId || p.parent_thread_id || p.source?.subagent
            || (p.agent_path && p.agent_path !== '/root')) throw new Error();
        bound = true;
      }
      if (type !== 'event_msg') return;
      const user = p.type === 'user_message' || (p.type === 'item_completed' && p.item?.type === 'UserMessage');
      if (!user && p.type !== 'thread_rolled_back') return;
      if (!bound || !Number.isSafeInteger(at) || at > now) throw new Error();
      if (at <= sinceEpochMs) return;
      // Another user turn could retract a previous decision. Never silently
      // reuse it, or choose between multiple approvals/denials for one code.
      if (result) ambiguous = true;
      if (!user) return;
      const text = plainText(p, parentThreadId, sinceEpochMs, at);
      result ??= matchDecision(text, code, at, p.type === 'item_completed');
    });
  } catch {
    // Host / filesystem errors can contain private paths or log fragments.
    throw new Error('聊天签收失败，无法核验当前父会话的记录');
  }
  if (ambiguous) throw new Error('聊天签收失败，已有决定后又出现其他输入或会话回退');
  if (!result) throw new Error('未找到暂停后与本次签收码对应的独立用户决定');
  return result;
}

module.exports = { decision };
