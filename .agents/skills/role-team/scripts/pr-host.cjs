'use strict';

// Read only the relevant Codex dispatch and public completion. Never persist the chat log.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { ensure, read } = require('./pr-git.cjs');
const { digest } = require('./review-snapshot.cjs');

function instruction(run, assignment, issueId) {
  const file = path.join(run, assignment.brief_sha256 + '.json').replaceAll('\\', '/');
  const shape = assignment.brief.lane === 'verification'
    ? '争议 ' + JSON.stringify(issueId) + ' 返回 issue_id、evidence、status(fixed/dismissed/open)。'
    : '返回 decision(pass/reject/unsure) 作为原始建议、checks 数组(id,status=pass/fail/unverified,evidence)和 findings 数组(id,status=open/fixed/dismissed/disputed/note,evidence)。阻断项必须按简报补 severity 和 probe。复审沿用原问题编号并逐项结案。';
  return '只读独审。单独用 Get-Content -Raw -Encoding utf8 -LiteralPath 读取 ' + file
    + ' 。向上三级目录为工程根。仅核验简报范围，不读其他记录。只返回 JSON，含 review_sha256 和 dispatch_echo(本条派发消息全文逐字复制)。' + shape;
}

async function scan(file, visit) {
  const input = fs.createReadStream(file, { encoding: 'utf8' });
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; } // a live log may end in a partial line
      visit(event);
    }
  } finally { input.destroy(); }
}

function locate(parent, actor) {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(home, 'state_5.sqlite'), { readOnly: true });
  try {
    const rows = db.prepare('SELECT t.id, t.rollout_path child, p.rollout_path parent FROM threads t '
      + 'JOIN thread_spawn_edges e ON e.child_thread_id=t.id JOIN threads p ON e.parent_thread_id=p.id '
      + 'WHERE p.id=? AND t.agent_path=? LIMIT 2').all(parent, actor);
    ensure(rows.length === 1, 'missing or ambiguous host session for ' + actor);
    // Compare real, consistently namespaced paths. Windows SQLite can mix drive and extended-length paths.
    const canonical = file => path.toNamespacedPath(fs.realpathSync.native(file));
    const base = canonical(path.join(home, 'sessions'));
    for (const key of ['child', 'parent']) {
      const file = canonical(rows[0][key]);
      const relative = path.relative(base, file);
      ensure(relative && !path.isAbsolute(relative) && !relative.split(path.sep).includes('..')
        && file.endsWith('.jsonl'), 'unexpected session location');
      rows[0][key] = file;
    }
    return rows[0];
  } finally { db.close(); }
}

// Match the whole read. A command mentioning the filename in a comment is insufficient.
function readsBrief(command, file) {
  if (!Array.isArray(command) || command.length !== 3 || !command.every(x => typeof x === 'string')) return false;
  const [shell, flag, line] = command;
  if (!/^(?:pwsh|powershell)(?:\.exe)?$/i.test(path.basename(shell)) || !/^-(?:command|c)$/i.test(flag)) return false;
  const match = /^Get-Content[ \t]+-Raw[ \t]+-Encoding[ \t]+utf8[ \t]+-LiteralPath[ \t]+(.+)$/i.exec(line.trim());
  if (!match) return false;
  const expected = path.resolve(file);
  return [expected, expected.replaceAll('\\', '/')].some(name =>
    match[1] === "'" + name.replaceAll("'", "''") + "'"
    || (!/[$"`]/.test(name) && match[1] === '"' + name + '"')
    || (/^[\p{L}\p{N}._+:/\\-]+$/u.test(name) && match[1] === name));
}

async function collect(parent, actor, run, assignment, notBefore, issueId) {
  ensure(typeof parent === 'string' && parent && typeof actor === 'string' && actor.startsWith('/root/'),
    'provide a real Codex parent thread and canonical reviewer path');
  const files = locate(parent, actor);
  const { brief, brief_sha256, launch } = assignment;
  const message = instruction(run, assignment, issueId);
  ensure(digest(read(path.join(run, brief_sha256 + '.json'))) === brief_sha256, 'brief file drift');
  let parentOk = false, call, confirmed = false;
  const actorName = actor.split('/').at(-1);
  await scan(files.parent, event => {
    const p = event.payload;
    if (event.type === 'session_meta') parentOk = p.id === parent;
    if (event.type !== 'response_item') return;
    if (p.type === 'function_call' && p.name === launch.action) {
      const args = JSON.parse(p.arguments);
      if (Date.parse(event.timestamp) < notBefore) return;
      const encrypted = p.namespace === 'collaboration' && typeof args.message === 'string'
        && /^gAAAA[A-Za-z0-9_=-]{70,}$/.test(args.message);
      if (args.message !== message && !encrypted) return;
      if (p.name === 'spawn_agent') {
        if (args.task_name !== actorName) return;
        ensure(args.fork_turns === 'none', 'host dispatch inherited a parent conversation');
      } else if (![actor, actorName].includes(args.target)) return;
      ensure(!call && p.call_id, 'ambiguous dispatch');
      call = { id: p.call_id, at: Date.parse(event.timestamp), encrypted: encrypted ? args.message : null };
    }
    if (p.type === 'function_call_output' && call && p.call_id === call.id) {
      if (launch.action === 'spawn_agent') confirmed = JSON.parse(p.output).task_name === actor;
      else confirmed = typeof p.output === 'string' && !/error|failed|not found/i.test(p.output);
    }
  });
  ensure(parentOk && call && confirmed && call.at >= notBefore, 'missing or mismatched dispatch for ' + actor);
  let metaOk = false, turn, answer, finish, turns = 0;
  let received = false, observedBrief = false;
  await scan(files.child, event => {
    const p = event.payload;
    if (event.type === 'session_meta') {
      metaOk = p.id === files.id && p.parent_thread_id === parent && p.agent_path === actor
        && !p.forked_from_id && !p.subagent_history_start_ordinal;
    }
    if (turn && !finish && call.encrypted) {
      if (event.type === 'response_item' && p.type === 'agent_message') {
        const parts = p.content?.filter(part => part.type === 'encrypted_content');
        ensure(!received && p.author === '/root' && p.recipient === actor && parts?.length === 1
          && parts[0].encrypted_content === call.encrypted, 'unexpected or mismatched reviewer message');
        received = true;
      }
      const item = p.item;
      if (received && event.type === 'event_msg' && p.type === 'item_completed'
          && p.turn_id === turn && item?.type === 'CommandExecution' && item.exit_code === 0
          && readsBrief(item.command, path.join(run, brief_sha256 + '.json'))) {
        let value;
        try { value = JSON.parse(item.aggregated_output.replace(/^\uFEFF/, '')); } catch { return; }
        if (digest(value) === brief_sha256) observedBrief = true;
      }
    }
    if (event.type !== 'event_msg') return;
    if (p.type === 'task_started') {
      turns++;
      if (!turn && Date.parse(event.timestamp) >= call.at) {
        ensure(launch.action === 'spawn_agent' ? turns === 1 : turns > 1, 'wrong reviewer turn');
        turn = p.turn_id;
      }
    }
    if (turn && p.type === 'task_complete' && p.turn_id === turn) {
      answer = JSON.parse(p.last_agent_message);
      finish = Date.parse(event.timestamp);
    }
  });
  ensure(metaOk && turn && answer && finish >= call.at && answer.review_sha256 === brief.review_sha256,
    'unverified host result or inherited session for ' + actor);
  if (call.encrypted) {
    ensure(received, 'missing matching encrypted delivery for ' + actor);
    ensure(observedBrief, 'no successful matching brief read for ' + actor);
    ensure(answer.dispatch_echo === message, 'dispatch echo mismatch for ' + actor);
  }
  const context = { ...launch, session_id: files.id, mode: brief.mode, brief_sha256,
    call_id: call.id, turn_id: turn, host_thread: parent, finished_ms: finish,
    dispatch_evidence: call.encrypted ? 'matched_delivery_brief_read_and_echo' : 'plaintext',
    dispatch_sha256: digest(message) };
  return { actor, context, answer };
}

module.exports = { instruction, collect };
