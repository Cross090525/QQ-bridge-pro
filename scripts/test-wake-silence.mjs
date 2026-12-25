import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { UsageQuotas } from '../src/core/usage-quotas.mjs';
import { bridgeHarness } from './audit-bridge-harness.mjs';
const KEY = 'group:456';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
test('an early wake preserves the original finite timer', async t => {
  const { h, st } = await fixture(t); h.setReady(true);
  const deadline = new Date(Date.now() + 60000).toISOString();
  Object.assign(st.wakeConfig, { infinite: false, sleepUntil: deadline });
  h.setupSleepTimerV2(KEY);
  h.scheduleWakeV2(KEY, 'observation');
  assert.ok(st.sleepTimer);
  await h.sendWakePromptV2(KEY, 'admin');
  assert.equal(st.wakeConfig.sleepUntil, deadline);
  assert.ok(st.sleepTimer);
  assert.equal(h.calls.prompts.length, 1);
});

test('overlapping timeout callbacks consume the same deadline once', async t => {
  const { h, st } = await fixture(t); h.setReady(true);
  Object.assign(st.wakeConfig, { infinite: false, sleepUntil: new Date(Date.now() - 1000).toISOString() });
  await Promise.all([h.sendWakePromptV2(KEY, 'timeout'), h.sendWakePromptV2(KEY, 'timeout')]);
  assert.equal(h.calls.prompts.length, 1);
  assert.equal(st.wakeConfig.sleepUntil, null);
});

test('an idle V2 turn leaves explicit unread and reminders intact and releases a newer wake', async t => {
  const { h, st } = await fixture(t);
  h.appendSocialV2Message(KEY, '成员', '先观察一下', '先观察一下', false, false, '100');
  const deadline = new Date(Date.now() + 60000).toISOString();
  Object.assign(st.wakeConfig, { infinite: false, sleepUntil: deadline, noActionCount: 2 });
  h.setupSleepTimerV2(KEY);
  await h.sendWakePromptV2(KEY, 'admin');
  const { sessionId } = h.calls.prompts[0];
  let complete;
  const streamed = new Promise(resolve => { complete = resolve; });
  h.api.events.mux = async function* () {
    yield { payload: { type: 'session/event', sessionId, event: { type: 'turn/start', data: { turn: 1 } } } };
    h.appendSocialV2Message(KEY, '成员', '有个新问题', '有个新问题', false, false, '101');
    h.scheduleWakeV2(KEY, 'atMention');
    yield { payload: { type: 'session/event', sessionId, event: { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } } };
    complete();
    await new Promise(() => {});
  };
  void h.pumpMux();
  await streamed;
  assert.equal(h.calls.prompts.length, 1, 'ordinary completion must not create a reminder turn');
  assert.equal(st.unread.length, 2, 'a terminal event is not a read receipt');
  assert.equal(st.wakeConfig.sleepUntil, deadline);
  assert.ok(st.sleepTimer);
  assert.equal(st.pendingWakeReason, 'atMention');
});

test('a completion recovered only from a DSH snapshot releases a newer wake without forwarding history', async t => {
  const { h, st } = await fixture(t);
  const stop = new AbortController();
  t.after(() => stop.abort());
  h.dshSessions.wait = async () => {};
  h.appendSocialV2Message(KEY, '成员', '原来信', '原来信', false, false, '100');
  await h.sendWakePromptV2(KEY, 'admin');
  const { sessionId } = h.calls.prompts[0];
  const start = { type: 'turn/start', data: { turn: 3 } };
  const message = { type: 'assistant/message', data: { turn: 3, message: { content: [{ type: 'text', text: '断线期间已结束的历史输出' }] } } };
  const end = { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } };
  const live = event => ({ payload: { type: 'session/event', sessionId, event } });
  let connection = 0, complete;
  const finished = new Promise(resolve => { complete = resolve; });
  h.api.events.mux = async function* () {
    if (++connection === 1) {
      yield live(start);
      h.appendSocialV2Message(KEY, '成员', '断线前到达的新来信', '断线前到达的新来信', false, false, '101');
      h.scheduleWakeV2(KEY, 'atMention');
      return;
    }
    yield { payload: { type: 'session/snapshot', sessionId, snapshot: { records: [start, message, end] } } };
    for (const event of [start, message, end]) yield live(event);
    complete();
    await new Promise(resolve => stop.signal.addEventListener('abort', resolve, { once: true }));
  };
  const runner = h.pumpMux(stop.signal);
  await finished;
  assert.equal(connection, 2);
  assert.equal(h.calls.prompts.length, 1);
  assert.equal(h.calls.sent.length, 0);
  assert.equal(st.unread.length, 2);
  assert.equal(st.pendingWakeReason, 'atMention');
  assert.equal(h.dshSessions.activeTurn(sessionId), null);
  stop.abort();
  await runner;
});

test('an open DSH turn can be restored repeatedly without resetting the clock or duplicating text', async t => {
  const { h } = await fixture(t);
  const sessionId = await h.ensureSession(KEY);
  const start = { type: 'turn/start', data: { turn: 5 } };
  const text = { type: 'assistant/message', data: { turn: 5, message: { content: [{ type: 'text', text: '继续处理' }] } } };
  const { started } = h.dshSessions.acceptEvent(sessionId, start);
  h.dshSessions.acceptEvent(sessionId, text);
  h.dshSessions.now = () => started.startedAt + 20000;
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(h.dshSessions.restore(sessionId, [start, text]).active.startedAt, started.startedAt);
    assert.equal(h.dshSessions.acceptEvent(sessionId, start).started, undefined);
  }
  const end = { type: 'turn/end', data: { turn: 5, reason: { kind: 'completed' } } };
  assert.equal(h.dshSessions.acceptEvent(sessionId, end).ended.text, '继续处理');
  assert.equal(h.dshSessions.acceptEvent(sessionId, end).ended, undefined);
});

test('a recovered tool result suppresses duplicate automatic forwarding in ordinary chat', async t => {
  const h = await bridgeHarness({ config: { allow: { groups: ['456'] } } });
  t.after(() => h.close());
  h.setMode('chat');
  const sessionId = await h.ensureSession(KEY);
  const stop = new AbortController();
  t.after(() => stop.abort());
  h.dshSessions.wait = async () => {};
  const start = { type: 'turn/start', data: { turn: 8 } };
  const call = { type: 'tool/call', data: { turn: 8, callId: 'send-1', name: 'mcp__snowluma__qq_send_group_message' } };
  const result = { type: 'tool/result', data: { turn: 8, message: { source: { callId: 'send-1' }, content: [{ type: 'text', text: '已发送' }] } } };
  const text = { type: 'assistant/message', data: { turn: 8, message: { content: [{ type: 'text', text: '已经通过工具发送过' }] } } };
  const end = { type: 'turn/end', data: { turn: 8, reason: { kind: 'completed' } } };
  const live = event => ({ payload: { type: 'session/event', sessionId, event } });
  let connection = 0, complete;
  const finished = new Promise(resolve => { complete = resolve; });
  h.api.events.mux = async function* () {
    if (++connection === 1) {
      yield live(start);
      yield live(call);
      await h.sendToQQ(KEY, '工具已发送的合成消息');
      return;
    }
    yield { payload: { type: 'session/snapshot', sessionId, snapshot: { records: [start, call, result, text] } } };
    yield live(end);
    complete();
    await new Promise(resolve => stop.signal.addEventListener('abort', resolve, { once: true }));
  };
  const runner = h.pumpMux(stop.signal);
  await finished;
  assert.equal(connection, 2);
  assert.equal(h.calls.sent.length, 1);
  assert.equal(h.dshSessions.activeTurn(sessionId), null);
  stop.abort();
  await runner;
});

test('a lost DSH prompt response waits for live events without submitting the same wake again', async t => {
  const { h, st } = await fixture(t);
  const stop = new AbortController();
  t.after(() => stop.abort());
  h.api.sessions.prompt = async params => {
    h.calls.prompts.push(params);
    throw new Error('fixture connection interrupted after dispatch');
  };
  await h.sendWakePromptV2(KEY, 'admin');
  const { sessionId } = h.calls.prompts[0];
  h.appendSocialV2Message(KEY, '成员', '需要留到下一轮的新问题', '需要留到下一轮的新问题', false, false, '101');
  await h.sendWakePromptV2(KEY, 'atMention');
  assert.equal(h.calls.prompts.length, 1);
  let complete;
  const finished = new Promise(resolve => { complete = resolve; });
  h.api.events.mux = async function* () {
    for (const event of [
      { type: 'turn/start', data: { turn: 4 } },
      { type: 'turn/end', data: { turn: 4, reason: { kind: 'completed' } } },
    ]) yield { payload: { type: 'session/event', sessionId, event } };
    complete();
    await new Promise(resolve => stop.signal.addEventListener('abort', resolve, { once: true }));
  };
  const runner = h.pumpMux(stop.signal);
  await finished;
  assert.equal(h.calls.prompts.length, 1);
  assert.equal(st.pendingWakeReason, 'atMention');
  assert.equal(st.unread.length, 1);
  stop.abort();
  await runner;
});

test('repeated content risk outcomes preserve unread messages and finite reminders and defer automatic wakes', async t => {
  const { h, st } = await fixture(t);
  h.appendSocialV2Message(KEY, '测试成员', '测试输入', '测试输入', false, false, '100');
  const deadline = new Date(Date.now() - 1000).toISOString();
  Object.assign(st.wakeConfig, { infinite: false, sleepUntil: deadline, noActionCount: 2 });
  await h.sendWakePromptV2(KEY, 'admin');
  const sessionId = h.calls.prompts.at(-1).sessionId;
  let complete;
  const streamed = new Promise(resolve => { complete = resolve; });
  h.api.events.mux = async function* () {
    for (let turn = 1; turn <= 6; turn++) {
      yield { payload: { type: 'session/event', sessionId, event: { type: 'turn/start', data: { turn } } } };
      yield { payload: { type: 'session/event', sessionId, event: { type: 'turn/end', data: { turn,
        reason: { kind: 'error', error: { code: 'INVALID_REQUEST', message: 'Content Exists Risk [synthetic-private-detail]' } },
      } } } };
    }
    complete();
    await new Promise(() => {});
  };
  void h.pumpMux();
  await streamed;
  assert.equal(st.contentRisk.count, 6);
  assert.equal(st.contentRisk.until - st.contentRisk.at, 300000);
  assert.equal(st.unread.length, 1);
  assert.equal(st.wakeConfig.noActionCount, 2);
  assert.equal(st.wakeConfig.sleepUntil, deadline);
  assert.equal(h.calls.prompts.length, 1);
  assert.equal(h.calls.sent.length, 0);
  assert.equal(h.calls.http.length, 0);
  await h.sendWakePromptV2(KEY, 'timeout');
  assert.ok(st.sleepTimer);
  assert.equal(st.wakeConfig.sleepUntil, deadline);
  h.scheduleWakeV2(KEY, 'atMention');
  assert.ok(st.pendingWakeAt >= st.contentRisk.until);
  const server = h.startConsoleServer(); if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const url = `http://127.0.0.1:${server.address().port}/api/socialV2/state?key=${KEY}`;
  const admin = await (await fetch(url, { headers: { 'x-console-token': 'fixture-console-token' } })).json();
  assert.deepEqual(Object.keys(admin.contentRisk).sort(), ['at', 'count', 'turn', 'until']);
  const agent = await (await fetch(url, { headers: { 'x-console-token': 'fixture-console-token', 'x-agent-token': st.agentToken } })).json();
  assert.ok(!Object.hasOwn(agent, 'contentRisk'));
  assert.equal(h.calls.prompts.length, 1);
});
async function fixture(t, quotas = false) {
  const h = await bridgeHarness({ config: { dualMode: { enabled: true }, allow: { groups: ['456'] },
    quotas: { enabled: quotas, rules: [{ id: 'wake', resource: 'model.wake', scope: 'global', limit: 1, windowMinutes: 60 }] },
    socialV2: { workingMemory: { enabled: true }, proactive: { enabled: false }, sticker: { enabled: false } } },
    globals: { UsageQuotas: class extends UsageQuotas { constructor(options) { super({ ...options, waitMs: 500 }); } } } });
  t.after(() => h.close()); await h.ensureSession(KEY);
  const st = h.getSocialV2State(KEY); st.bootstrapSent = true;
  return { h, st };
}

test('passive observations are batched after recent model activity while raw messages remain stored', async t => {
  const { h, st } = await fixture(t);
  st.wakeConfig.lastWakeAt = Date.now();
  const before = Date.now(); h.scheduleWakeV2(KEY, 'observation');
  assert.ok(st.pendingWakeAt >= before + 59000, 'ordinary observation should wait for the 60-second interval');
  h.appendSocialV2Message(KEY, '成员', '新的合成消息', '新的合成消息', false, false, 1, [], '234');
  assert.equal(h.workingMemory.get(KEY).messages.length, 1);
  assert.equal(h.usageQuotas.list().length, 0, 'merging messages must not consume model quota');
});

test('a direct mention preempts the passive batching timer', async t => {
  const { h, st } = await fixture(t);
  st.wakeConfig.lastWakeAt = Date.now(); h.scheduleWakeV2(KEY, 'observation');
  const passiveAt = st.pendingWakeAt;
  h.scheduleWakeV2(KEY, 'atMention');
  assert.equal(st.pendingWakeReason, 'atMention');
  assert.ok(st.pendingWakeAt < passiveAt, 'direct address must shorten an existing observation timer');
  assert.ok(st.pendingWakeAt < Date.now() + 10000);
});

test('quota waiting is finite, visible as quotaWait and clears without a process restart', async t => {
  const { h, st } = await fixture(t, true);
  h.usageQuotas.consume(KEY, 'model.wake');
  const pending = h.sendWakePromptV2(KEY, 'observation');
  try {
    await pause(5); assert.equal(st.wakeQuotaWaiting, true);
    h.scheduleWakeV2(KEY, 'observation');
    const log = fs.readFileSync(path.join(h.temp, 'state/bridge.log'), 'utf8');
    assert.match(log, /原因=quotaWait/);
    assert.ok(st.wakeQuotaWait.deadline > st.wakeQuotaWait.startedAt);
    assert.ok(st.wakeQuotaWait.resetsAt > st.wakeQuotaWait.deadline);
  } finally { await pending; }
  assert.equal(st.wakeQuotaWaiting, false); assert.equal(st.wakeQuotaWait, null);
  assert.equal(h.usageQuotas.waiters.size, 0);
});

test('multiple passive arrivals share one deadline and a completed batch spends no model allowance', async t => {
  const callbacks = new Map();
  const h = await bridgeHarness({ config: { dualMode: { enabled: true }, allow: { groups: ['456'] },
    socialV2: { workingMemory: { enabled: true }, proactive: { enabled: false } } },
    globals: { setTimeout: (fn, ms, ...args) => { const timer = setTimeout(fn, ms, ...args); callbacks.set(timer, fn); return timer; } } });
  t.after(() => h.close()); await h.ensureSession(KEY);
  const st = h.getSocialV2State(KEY); st.wakeConfig.lastWakeAt = Date.now();
  h.appendSocialV2Message(KEY, '成员', '第一条合成消息', '第一条合成消息', false, false, 1, [], '234');
  h.scheduleWakeV2(KEY, 'observation'); const timer = st.pendingWakeTimer, at = st.pendingWakeAt;
  h.appendSocialV2Message(KEY, '成员', '第二条合成消息', '第二条合成消息', false, false, 2, [], '234');
  h.scheduleWakeV2(KEY, 'observation'); assert.equal(st.pendingWakeTimer, timer); assert.equal(st.pendingWakeAt, at);
  const snapshot = h.workingMemory.snapshot(KEY); h.workingMemory.offered(KEY, snapshot);
  h.workingMemory.update(KEY, { revision: snapshot.revision, decision: { action: 'observe', note: '本轮已处理', sources: snapshot.messages.map(message => message.id) } });
  assert.equal(h.workingMemory.snapshot(KEY).pendingCount, 0);
  clearTimeout(timer); callbacks.get(timer)(); await pause(5);
  assert.equal(st.pendingWakeAt, null); assert.equal(h.calls.prompts.length, 0);
  assert.equal(h.usageQuotas.list().length, 0);
});

test('a silent model observation spends one wake allowance and no outgoing message allowance', async t => {
  const { h } = await fixture(t, true); h.setReady(true);
  h.appendSocialV2Message(KEY, '成员', '合成群聊消息', '合成群聊消息', false, false, 1, [], '234');
  await h.sendWakePromptV2(KEY, 'observation');
  assert.equal(h.calls.prompts.length, 1); assert.equal(h.calls.sent.length, 0);
  assert.equal(h.usageQuotas.list().find(bucket => bucket.resource === 'model.wake').used, 1);
  assert.equal(h.usageQuotas.list().some(bucket => bucket.resource === 'send.message'), false);
});

test('administrator wake also preempts a delayed passive batch', async t => {
  const { h, st } = await fixture(t); h.setReady(true);
  st.wakeConfig.lastWakeAt = Date.now(); h.scheduleWakeV2(KEY, 'observation');
  await h.sendWakePromptV2(KEY, 'admin');
  assert.equal(st.pendingWakeTimer, null); assert.equal(st.pendingWakeAt, null); assert.equal(h.calls.prompts.length, 1);
});

test('console reports quota waits and validates the observation interval without changing quota rules', async t => {
  const { h, st } = await fixture(t, true);
  const server = h.startConsoleServer(); if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const admin = (route, body) => fetch(base + route, { headers: { 'x-console-token': 'fixture-console-token', 'content-type': 'application/json' },
    ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
  const before = JSON.stringify(h.cfg.quotas);
  assert.equal((await admin('/api/socialV2/config', { workingMemory: { enabled: true, observationIntervalMs: -1 } })).status, 400);
  assert.equal((await admin('/api/socialV2/config', { workingMemory: { enabled: true, observationIntervalMs: 120000 } })).status, 200);
  assert.equal(h.cfg.socialV2.workingMemory.observationIntervalMs, 120000); assert.equal(JSON.stringify(h.cfg.quotas), before);
  h.usageQuotas.consume(KEY, 'model.wake'); const pending = h.sendWakePromptV2(KEY, 'observation');
  try {
    await pause(5);
    const status = await (await admin('/api/socialV2/state?key=' + KEY)).json();
    assert.equal(status.busyReason, 'quotaWait'); assert.ok(status.wakeQuotaWait.deadline);
  } finally { await pending; }
  assert.equal(st.wakeQuotaWaiting, false);
});
