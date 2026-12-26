'use strict';

// Synthetic rollouts only. No installed Codex account or database is required.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { collect, collectGroup } = require('../.agents/skills/pr-review/scripts/host.cjs');

function fixture(t) {
  const tmp = fs.realpathSync.native(os.tmpdir());
  const home = fs.mkdtempSync(path.join(tmp, 'pr-host-'));
  const old = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => {
    if (old === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = old;
    assert.equal(path.dirname(fs.realpathSync.native(home)), tmp);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  const dir = path.join(home, 'sessions', '2026', '12', '26');
  fs.mkdirSync(dir, { recursive: true });
  const parent = randomUUID(), actor = randomUUID(), turn = randomUUID();
  const task = 'prabc', recipient = '/root/' + task;
  const message = '只读核对 E:/目录/单独派发.json，返回 JSON 和 dispatch_echo。';
  const args = { task_name: task, fork_turns: 'none', message: 'gAAAA' + 'x'.repeat(90) };
  const answer = { dispatch_echo: message, token: 'opaque', findings: [] };
  const delivery = { type: 'agent_message', author: '/root', recipient, content: [
    { type: 'input_text', text: 'Message Type: NEW_TASK\nTask name: ' + recipient + '\nSender: /root\nPayload:\n' },
    { type: 'encrypted_content', encrypted_content: args.message }
  ] };
  const meta = { id: actor, parent_thread_id: parent, agent_path: recipient };
  const activity = { id: 'dispatch', type: 'SubAgentActivity', kind: 'started', agent_path: recipient, agent_thread_id: actor };
  const output = { task_name: recipient };
  const time = Date.UTC(2026, 11, 26);
  const row = (type, payload, offset = 0) => ({ type, payload, timestamp: new Date(time + offset).toISOString() });
  const start = row('event_msg', { type: 'task_started', turn_id: turn }, 1000);
  const usage = count => row('token_usage_record', { thread_id: actor, turn_id: turn,
    turn_token_usage: { total_tokens: count } }, 1300);
  const write = (id, rows) => {
    const suffix = id === parent ? '_' + randomUUID() : '';
    const file = path.join(dir, 'rollout-2026-12-26T01-00-00-' + id + suffix + '.jsonl');
    fs.writeFileSync(file, rows.map(e => JSON.stringify(e)).join('\r\n') + '\r\n');
    return file;
  };
  function run(edit = () => {}, submit = collect) {
    const parentRows = [
      row('session_meta', { id: parent }),
      row('response_item', { type: 'function_call', name: 'spawn_agent', namespace: 'collaboration',
        arguments: JSON.stringify(args), call_id: 'dispatch' }),
      row('event_msg', { type: 'item_completed', item: activity }, 10),
      row('response_item', { type: 'function_call_output', call_id: 'dispatch', output: JSON.stringify(output) }, 11)
    ];
    const childRows = [
      row('session_meta', meta), start, row('response_item', delivery, 1100), usage(400), usage(700),
      row('event_msg', { type: 'task_complete', turn_id: turn, last_agent_message: JSON.stringify(answer) }, 1500)
    ];
    edit(parentRows, childRows);
    write(parent, parentRows);
    write(actor, childRows);
    return submit(parent, { task, message });
  }
  return { run, actor, parent, write, time, args, delivery, answer, activity, output, meta, message };
}

function busyAttempt(parent, id='busy') {
  const first=structuredClone(parent[1]),failed=structuredClone(parent.at(-1));
  first.payload.call_id=failed.payload.call_id=id;
  failed.payload.output='collab spawn failed: agent thread limit reached';
  parent.splice(1,0,first,failed);
}
test('one host capacity refusal before startup allows exactly one genuine receipt',async t=>{
  const f=fixture(t),r=await f.run(p=>busyAttempt(p));
  assert.equal(r.actor,f.actor);
  assert.equal(r.capacityRetry,true);
});
for(const [name,edit] of [
  ['late worker',p=>{const row=structuredClone(p[4]);row.payload.item.id='busy';p.push(row);}],
  ['earlier worker',p=>{const row=structuredClone(p[4]);row.payload.item.id='busy';p.splice(2,0,row);}],
  ['duplicate receipt',p=>p.push(p[2])],
  ['used twice',p=>busyAttempt(p,'busy2')],
  ['call ID reused',p=>{p[3].payload.call_id='busy';}],
  ['unrelated error',p=>{p[2].payload.output='unknown host failure';}],
  ['missing retry',p=>{p.splice(3);}]
]) test('rejects invalid capacity retry: '+name,async t=>{
  await assert.rejects(fixture(t).run(p=>{busyAttempt(p);edit(p);}),/回执核对失败/);
});

function group(t, edit = () => {}) {
  const f = fixture(t);
  const actor = randomUUID(), task = 'second', message = '第二份派发', recipient = '/root/' + task;
  const assignments = [{ task, message }, { task: f.args.task_name, message: f.message }];
  const run = () => f.run((parent, child) => {
    const [, spawn, , result] = structuredClone(parent);
    spawn.payload.call_id = result.payload.call_id = 'second-call';
    spawn.payload.arguments = JSON.stringify({ task_name: task, fork_turns: 'none', message });
    result.payload.output = JSON.stringify({ agent_id: actor, task_name: recipient });
    parent.splice(2, 0, spawn, result);
    const other = structuredClone(child);
    Object.assign(other[0].payload, { id: actor, agent_path: recipient });
    Object.assign(other[2].payload, { recipient, content: [{ type: 'input_text', text: message }] });
    other.at(-1).payload.last_agent_message = JSON.stringify({ token: 'second' });
    edit({ parent, child, other, assignments });
    f.write(actor, other);
  }, id => collectGroup(id, assignments));
  return { run, parent: f.parent, actors: [actor, f.actor] };
}

test('one parent read for interleaved plaintext and encrypted spawns in reverse assignment order', async t => {
  const g = group(t);
  const read = t.mock.method(fs, 'createReadStream');
  const results = await g.run();
  assert.deepEqual(results.map(r => r.actor), g.actors);
  assert.deepEqual(results.map(r => r.answer.token), ['second', 'opaque']);
  assert.deepEqual(results.map(r => r.tokens), [null, 700]);
  const files = read.mock.calls.map(c => c.arguments[0]);
  assert.equal(files.length, 3);
  for (const id of [g.parent, ...g.actors]) assert.equal(files.filter(file => file.includes(id)).length, 1);
});

for (const [name, edit, reason] of [
  ['duplicate task', ({ assignments: a }) => a.push(a[0]), /任务名重复/],
  ['duplicate call ID', ({ parent: p }) => { p[2].payload.call_id = p[1].payload.call_id; }, /派发重复/],
  ['duplicate worker', ({ parent: p }) => { p[4].payload.item.agent_thread_id = JSON.parse(p[3].payload.output).agent_id; }, /子会话重复/],
  ['duplicate output', ({ parent: p }) => p.push(p[3]), /派发结果不匹配/],
  ['missing output', ({ parent: p }) => p.splice(3, 1), /没有可核验/],
  ['wrong plaintext delivery', ({ other }) => { other[2].payload.content[0].text += 'x'; }, /消息不匹配/],
  ['wrong encrypted echo', ({ child }) => { child.at(-1).payload.last_agent_message = '{}'; }, /逐字回显/]
]) {
  test('group rejects ' + name, async t => {
    await assert.rejects(group(t, edit).run(), reason);
  });
}

test('encrypted dispatch binds the exact receipt and uses cumulative turn usage once', async t => {
  const f = fixture(t);
  const result = await f.run((_, child) => {
    child.splice(2, 0, { type: 'response_item', payload: { type: 'message', role: 'user', content: [
      { type: 'input_text', text: '# AGENTS.md instructions for E:/目录' },
      { type: 'input_text', text: '<environment_context>...</environment_context>' }
    ] } });
  });
  assert.deepEqual(result, {
    actor: f.actor, started: f.time + 1000, finished: f.time + 1500, tokens: 700,
    answer: { token: 'opaque', findings: [] }
  });
});

test('plaintext dispatch verifies message, supports actor in spawn output, leaves absent usage unknown', async t => {
  const f = fixture(t);
  f.args.message = f.message;
  f.delivery.content = [{ type: 'input_text', text: f.message }];
  delete f.answer.dispatch_echo;
  f.output.agent_id = f.actor;
  const result = await f.run((parent, child) => {
    parent.splice(2, 1);
    child.splice(3, 2);
  });
  assert.equal(result.tokens, null);
  assert.equal(result.answer.token, 'opaque');
});

for (const [name, before, edit] of [
  ['inherited history', f => { f.args.fork_turns = 'all'; }],
  ['forked metadata', f => { f.meta.forked_from_id = randomUUID(); }],
  ['wrong child', f => { f.meta.id = randomUUID(); }],
  ['wrong parent', f => { f.meta.parent_thread_id = randomUUID(); }],
  ['agent path mismatch', f => { f.activity.agent_path = '/root/other'; }],
  ['unconfirmed dispatch', f => { f.output.task_name = '/root/other'; }],
  ['different delivery', f => { f.delivery.content[1].encrypted_content += 'a'; }],
  ['modified header', f => { f.delivery.content[0].text += 'extra instruction'; }],
  ['extra user input', null, (_, c) => c.splice(2, 0, { type: 'response_item', payload: {
    type: 'message', role: 'user', content: [{ type: 'input_text', text: 'extra instruction' }] } })],
  ['different echo', f => { f.answer.dispatch_echo += ' '; }],
  ['missing echo', f => { delete f.answer.dispatch_echo; }],
  ['different plaintext', f => { f.args.message = f.message + ' '; }],
  ['repeated spawn', null, p => p.push(p[1])],
  ['extra message', null, (_, c) => c.splice(3, 0, c[2])],
  ['second turn', null, (_, c) => c.push(c[1])],
  ['mismatched turn', null, (_, c) => { c.at(-1).payload.turn_id = 'other'; }],
  ['missing completion', null, (_, c) => c.pop()],
  ['text instead of JSON', null, (_, c) => { c.at(-1).payload.last_agent_message = 'private text'; }]
]) {
  test('rejects ' + name + ' without leaking the log', async t => {
    const f = fixture(t);
    before?.(f);
    await assert.rejects(f.run(edit), error => {
      assert.match(error.message, /Codex 回执核对失败/);
      assert.doesNotMatch(error.message, /private text|单独派发|gAAAA/);
      return true;
    });
  });
}
