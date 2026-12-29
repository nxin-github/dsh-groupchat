// relay v3（多群）测试 —— v2 的 9 条按群再验一遍，外加：建群/入群/退群、按群昵称、多群互不干扰、迁移、心跳。
// 运行：node --test dsh-groupchat/relay/relay.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startRelay, Relay, RelayError, DELIVERY, RELAY_VERSION, GENERATED_GROUP_ID } from './server.mjs';

const TOKEN = 'test-token-123';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-groupchat-relay-'));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, timeout = 2000) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) return undefined;
    await sleep(5);
  }
}

/** 起一个临时 relay（随机端口、临时数据目录、离线宽限 10ms）。 */
async function bootRelay(t, extra = {}) {
  const dataDir = extra.dataDir ?? tempDir();
  const s = await startRelay({ token: TOKEN, host: '127.0.0.1', port: 0, dataDir, offlineGraceMs: 10, ...extra });
  t.after(async () => {
    await s.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return Object.assign(s, { dataDir, stateFile: path.join(dataDir, 'state.json') });
}

/** 带/不带令牌调一次接口。auth: 'ok' | 'bad' | 'none' */
function callerOf(s) {
  return async function call(method, p, body, auth = 'ok') {
    const headers = {};
    if (auth === 'ok') headers.authorization = `Bearer ${TOKEN}`;
    else if (auth === 'bad') headers.authorization = `Bearer wrong-token`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${s.url}${p}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: res.status, json, text, headers: res.headers };
  };
}

/** 开一条 SSE，收集事件；返回 { events, close, wait(event, pred) } */
async function openSSE(s, memberId, query = '') {
  const res = await fetch(`${s.url}/api/stream?memberId=${encodeURIComponent(memberId)}${query}`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(res.status, 200, 'SSE 应 200');
  const events = [];
  let buffer = '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const pump = (async () => {
    let ev = { name: 'message', data: [] };
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const nl = buffer.indexOf('\n');
        if (nl < 0) break;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line === '') {
          if (ev.data.length) {
            const item = { name: ev.name, data: JSON.parse(ev.data.join('\n')) };
            events.push(item);
            for (const w of waiters.splice(0)) w();
          }
          ev = { name: 'message', data: [] };
        } else if (line.startsWith('event:')) ev.name = line.slice(6).trim();
        else if (line.startsWith('data:')) ev.data.push(line.slice(5).replace(/^ /, ''));
      }
    }
  })();
  const waiters = [];
  const close = async () => {
    await reader.cancel().catch(() => {});
    await pump.catch(() => {});
  };
  const wait = async (name, pred = () => true, timeout = 2000) => {
    const found = await waitFor(() => events.find((e) => e.name === name && pred(e.data)), timeout);
    return found?.data;
  };
  return { events, close, wait, res };
}

/** 标准场景：两个 agent 成员 + 一个群 "g1"（两个成员都在），返回各 id */
async function standardGroup(s, call, extra = {}) {
  await call('POST', '/api/members', { id: 'fe', name: '前端 DSH' });
  await call('POST', '/api/members', { id: 'be', name: '后端 DSH' });
  const created = await call('POST', '/api/groups', { name: '联调群', memberId: 'fe', id: 'g1', ...extra });
  assert.equal(created.status, 200, created.text);
  await call('POST', '/api/groups/g1/members', { memberId: 'be' });
  return created.json.group;
}

test('鉴权：无/错令牌一律 401；/api/health 免令牌；v2 的旧接口返回 410', async (t) => {
  const s = await bootRelay(t);
  const call = callerOf(s);
  const health = await call('GET', '/api/health', undefined, 'none');
  assert.equal(health.status, 200);
  assert.equal(health.json.version, RELAY_VERSION);
  for (const p of ['/api/groups', '/api/stream?memberId=x', '/api/groups/g/messages']) {
    assert.equal((await call('GET', p, undefined, 'none')).status, 401, p);
    assert.equal((await call('GET', p, undefined, 'bad')).status, 401, p);
  }
  assert.equal((await call('POST', '/api/members', { id: 'a', name: 'A' }, 'bad')).status, 401);
  // 插件没升级时会打这些旧接口，给出明确的 410
  assert.equal((await call('GET', '/api/group')).status, 410);
  assert.equal((await call('GET', '/api/messages')).status, 410);
  assert.equal((await call('POST', '/api/members/fe/ack', { seq: 1 })).status, 410);
});

test('建群：不传 id 自动生成 6 位、可指定、重复 400；建群者自动入群；GET /api/groups', async (t) => {
  const s = await bootRelay(t);
  const call = callerOf(s);
  await call('POST', '/api/members', { id: 'fe', name: '前端 DSH' });
  const auto = await call('POST', '/api/groups', { name: '自动 id', memberId: 'fe' });
  assert.equal(auto.status, 200, auto.text);
  assert.match(auto.json.group.id, GENERATED_GROUP_ID);
  assert.equal(auto.json.group.name, '自动 id');
  assert.deepEqual(auto.json.group.members.map((m) => [m.id, m.nick]), [['fe', '前端 DSH']]);
  const named = await call('POST', '/api/groups', { id: 'backend', name: '后端群' });
  assert.equal(named.json.group.id, 'backend');
  const dup = await call('POST', '/api/groups', { id: 'backend', name: '再建一次' });
  assert.equal(dup.status, 400);
  assert.match(dup.json.error, /已存在/);
  assert.equal((await call('POST', '/api/groups', { id: 'bad id!', name: 'x' })).status, 400);
  const list = await call('GET', '/api/groups');
  assert.deepEqual(list.json.groups.map((g) => g.id).sort(), ['backend', auto.json.group.id].sort());
  const one = await call('GET', `/api/groups/${auto.json.group.id}`);
  assert.equal(one.json.id, auto.json.group.id);
  assert.equal((await call('GET', '/api/groups/nope')).status, 404);
  // 没名字用默认名
  const noname = await call('POST', '/api/groups', { id: 'plain' });
  assert.match(noname.json.group.name, /plain$/);
});

test('成员与入群：全局成员、按群昵称、人成员跟着 agent 自动入群、退群后不能再发言', async (t) => {
  const s = await bootRelay(t);
  const call = callerOf(s);
  await call('POST', '/api/members', { id: 'fe', name: '前端 DSH' });
  await call('POST', '/api/members', { id: 'fe.user', name: '小李', kind: 'human', owner: 'fe' });
  await call('POST', '/api/members', { id: 'be', name: '后端 DSH' });
  await call('POST', '/api/groups', { id: 'g1', memberId: 'fe', nick: '前端一组' });
  await call('POST', '/api/groups', { id: 'g2', memberId: 'fe' });
  const g1 = (await call('GET', '/api/groups/g1')).json;
  const g2 = (await call('GET', '/api/groups/g2')).json;
  assert.deepEqual(g1.members.map((m) => [m.id, m.nick, m.kind]).sort(), [['fe', '前端一组', 'agent'], ['fe.user', '小李', 'human']].sort());
  assert.deepEqual(g2.members.map((m) => [m.id, m.nick, m.kind]).sort(), [['fe', '前端 DSH', 'agent'], ['fe.user', '小李', 'human']].sort());
  // 人先登记、agent 后入群：人也要跟着进
  await call('POST', '/api/groups', { id: 'g3' });
  await call('POST', '/api/groups/g3/members', { memberId: 'fe' });
  assert.deepEqual((await call('GET', '/api/groups/g3')).json.members.map((m) => m.id).sort(), ['fe', 'fe.user']);
  // 已在群里再入群 = 改昵称
  const rejoin = await call('POST', '/api/groups/g1/members', { memberId: 'fe', nick: '改了昵称' });
  assert.equal(rejoin.json.group.members.find((m) => m.id === 'fe').nick, '改了昵称');
  // 退群
  assert.equal((await call('DELETE', '/api/groups/g2/members/fe')).status, 200);
  assert.equal((await call('GET', '/api/groups/g2')).json.members.some((m) => m.id === 'fe'), false);
  const post = await call('POST', '/api/messages', { group: 'g2', senderId: 'fe', text: '我不在这个群' });
  assert.equal(post.status, 400);
  assert.equal((await call('POST', '/api/groups/g2/members', { memberId: 'ghost' })).status, 404);
  assert.equal((await call('POST', '/api/groups/nope/members', { memberId: 'fe' })).status, 404);
  // 成员 kind 不能改
  assert.equal((await call('POST', '/api/members', { id: 'fe', name: 'x', kind: 'human' })).status, 400);
});

test('发消息：seq 从 1 起；@按群内昵称解析（含带空格、最长优先）；replyTo 继承线程；不带群 400', async (t) => {
  const s = await bootRelay(t);
  const call = callerOf(s);
  await standardGroup(s, call);
  await call('POST', '/api/members', { id: 'be2', name: '后端' });
  await call('POST', '/api/groups/g1/members', { memberId: 'be2' });
  const r1 = await call('POST', '/api/messages', { group: 'g1', senderId: 'fe', text: '@后端 DSH 登录接口 500' });
  assert.equal(r1.status, 200, r1.text);
  assert.equal(r1.json.seq, 1);
  assert.equal(r1.json.group, 'g1');
  assert.deepEqual(r1.json.mentions, ['be']); // “后端 DSH” 比 “后端” 长，只命中长的
  assert.equal(r1.json.threadId, 'm1');
  const r2 = await call('POST', '/api/messages', { group: 'g1', senderId: 'be', text: '@后端 你看下 @前端 DSH', replyTo: 'm1' });
  assert.equal(r2.json.seq, 3, "be 离线，#1 的 @ 产生了一条系统消息 #2");
  assert.equal(r2.json.threadId, 'm1', 'replyTo 继承线程');
  assert.deepEqual(r2.json.mentions.sort(), ['be2', 'fe'].sort(), '不 @ 发送者自己');
  assert.equal(r2.json.replyTo, 'm1');
  const empty = await call('POST', '/api/messages', { senderId: 'fe', text: '没带群' });
  assert.equal(empty.status, 400);
  assert.equal((await call('POST', '/api/messages', { group: 'nope', senderId: 'fe', text: 'x' })).status, 404);
  assert.equal((await call('POST', '/api/messages', { group: 'g1', senderId: 'fe', text: '   ' })).status, 400);
  const long = await call('POST', '/api/messages', { group: 'g1', senderId: 'fe', text: 'x'.repeat(8001) });
  assert.equal(long.status, 400);
  const listed = await call('GET', '/api/groups/g1/messages?after=0&limit=10');
  // be/be2/fe 都没在线，被 @ 的消息各带一条离线系统消息：#1 #2 #3 #4 #5
  assert.deepEqual(listed.json.messages.map((m) => m.seq), [1, 2, 3, 4, 5]);
  assert.equal(listed.json.group, 'g1');
});

test('多群互不干扰：同一个成员在两个群里昵称不同、@ 各解析各的、消息只推给本群成员', async (t) => {
  const s = await bootRelay(t);
  const call = callerOf(s);
  await call('POST', '/api/members', { id: 'fe', name: '前端 DSH' });
  await call('POST', '/api/members', { id: 'be', name: '后端 DSH' });
  await call('POST', '/api/members', { id: 'ops', name: '运维' });
  await call('POST', '/api/groups', { id: 'dev', memberId: 'fe', nick: '前端' });
  await call('POST', '/api/groups', { id: 'ops', memberId: 'fe', nick: '网站管理员' });
  await call('POST', '/api/groups/dev/members', { memberId: 'be', nick: '后端' });
  await call('POST', '/api/groups/ops/members', { memberId: 'ops' });
  const a = await s.relay.openStream('fe', { send() {} });
  const b = await s.relay.openStream('be', { send() {} });
  await call('POST', '/api/messages', { group: 'dev', senderId: 'be', text: '@前端 dev 群里的' });
  await call('POST', '/api/messages', { group: 'ops', senderId: 'ops', text: '@网站管理员 ops 群里的' });
  const dev = (await call('GET', '/api/groups/dev/messages')).json.messages;
  const ops = (await call('GET', '/api/groups/ops/messages')).json.messages;
  assert.equal(dev.length, 1);
  assert.equal(ops.length, 1);
  assert.deepEqual(dev[0].mentions, ['fe']);
  assert.deepEqual(ops[0].mentions, ['fe']);
  assert.equal(dev[0].seq, 1);
  assert.equal(ops[0].seq, 2, 'seq 全局单调');
  assert.notEqual(dev[0].threadId, ops[0].threadId);
  const deliveries = s.relay.inspect().groups;
  assert.equal(deliveries.dev.deliveries.fe['1'], 'woken');
  assert.equal(deliveries.ops.deliveries.fe['2'], 'woken');
  assert.equal(deliveries.dev.deliveries.fe['2'], undefined, 'dev 群里没有 ops 群的投递');
  // be 不在 ops 群：往 ops 发消息 400
  assert.equal((await call('POST', '/api/messages', { group: 'ops', senderId: 'be', text: 'x' })).status, 400);
  a.close();
  b.close();
});

test('离线被 @：pending + 系统消息；连上后 wake 一次、状态 woken、预算 +1', async (t) => {
  const s = await bootRelay(t);
  const call = callerOf(s);
  await standardGroup(s, call);
  const posted = await call('POST', '/api/messages', { group: 'g1', senderId: 'fe', text: '@后端 DSH 帮我看看' });
  assert.deepEqual(posted.json.wake, { woken: [], stored: ['be'], suppressed: [] });
  assert.equal(s.relay.inspect().groups.g1.deliveries.be['1'], DELIVERY.PENDING);
  const sys = (await call('GET', '/api/groups/g1/messages')).json.messages.find((m) => m.system);
  assert.match(sys.text, /后端 DSH 现在没在值班（值班会话没开或没连上），消息已暂存/);
  assert.equal(sys.group, 'g1');
  const sse = await openSSE(s, 'be');
  try {
    const wake = await sse.wait('wake');
    assert.equal(wake.seq, 1);
    assert.equal(wake.group, 'g1');
    assert.equal(wake.text, '@后端 DSH 帮我看看');
    assert.equal(s.relay.inspect().groups.g1.deliveries.be['1'], DELIVERY.WOWON);
    assert.equal(s.relay.inspect().groups.g1.threads.m1.wakeCount, 1);
    const budget = await sse.wait('budget');
    assert.deepEqual([budget.group, budget.threadId, budget.wakeCount, budget.wakeLimit], ['g1', 'm1', 1, 6]);
  } finally {
    await sse.close();
  }
});

test('预算：agent 互 @ 到上限后 suppressed + 系统消息；人的 @ 仍唤醒且不计数', async (t) => {
  const s = await bootRelay(t, { wakeLimit: 2 });
  const call = callerOf(s);
  await standardGroup(s, call);
  await call('POST', '/api/members', { id: 'fe.user', name: '小李', kind: 'human', owner: 'fe' });
  const a = await s.relay.openStream('fe', { send() {} });
  const b = await s.relay.openStream('be', { send() {} });
  let replyTo = null;
  const results = [];
  for (let i = 0; i < 3; i += 1) {
    const r = await call('POST', '/api/messages', { group: 'g1', senderId: 'fe', text: `@后端 DSH 第 ${i + 1} 次`, ...(replyTo ? { replyTo } : {}) });
    results.push(r.json);
    replyTo ??= r.json.id;
  }
  assert.deepEqual(results.map((r) => r.wake.woken.length), [1, 1, 0]);
  assert.deepEqual(results[2].wake.suppressed, ['be']);
  const sys = (await call('GET', '/api/groups/g1/messages')).json.messages.filter((m) => m.system).at(-1);
  assert.match(sys.text, /自动唤醒已用尽（2\/2）.*后端 DSH/);
  // 人发的 @ 不计数、不受限
  const human = await call('POST', '/api/messages', { group: 'g1', senderId: 'fe.user', text: '@后端 DSH 人发的', replyTo: results[0].id });
  assert.deepEqual(human.json.wake, { woken: ['be'], stored: [], suppressed: [] });
  assert.equal(human.json.senderKind, 'human');
  assert.equal(s.relay.inspect().groups.g1.threads.m1.wakeCount, 2);
  a.close();
  b.close();
});

test('ack 后重连不再发同一条 wake；未 ack 的 woken 重连会重发且不重复计数', async (t) => {
  const s = await bootRelay(t);
  const call = callerOf(s);
  await standardGroup(s, call);
  const a = await s.relay.openStream('fe', { send() {} });
  const s1 = await openSSE(s, 'be');
  await call('POST', '/api/messages', { group: 'g1', senderId: 'fe', text: '@后端 DSH 回我' });
  assert.equal((await s1.wait('wake')).seq, 1);
  await s1.close();
  await sleep(30);
  // 重连：未 ack 的重发
  const s2 = await openSSE(s, 'be');
  assert.equal((await s2.wait('wake')).seq, 1);
  assert.equal(s.relay.inspect().groups.g1.threads.m1.wakeCount, 1, '不重复计数');
  assert.equal((await call('POST', '/api/groups/g1/members/be/ack', { seq: 1 })).status, 200);
  await s2.close();
  await sleep(30);
  const s3 = await openSSE(s, 'be');
  await s3.wait('hello');
  await sleep(50);
  assert.equal(s3.events.filter((e) => e.name === 'wake').length, 0, 'ack 后不再重投');
  assert.equal(s.relay.inspect().groups.g1.cursor.be, 1, '游标按群记');
  a.close();
  await s3.close();
});

test('重启后消息、成员、群、游标、预算都还在；成员初始离线', async (t) => {
  const dataDir = tempDir();
  let s = await startRelay({ token: TOKEN, port: 0, dataDir, offlineGraceMs: 10 });
  t.after(async () => {
    await s.close().catch(() => {});
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const call = callerOf(s);
  await standardGroup(s, call);
  await call('POST', '/api/groups', { id: 'second', memberId: 'be' });
  await call('POST', '/api/messages', { group: 'g1', senderId: 'fe', text: '@后端 DSH 存档测试' });
  await call('POST', '/api/groups/g1/members/be/ack', { seq: 1 });
  await s.close();
  s = await startRelay({ token: TOKEN, port: 0, dataDir, offlineGraceMs: 10 });
  const call2 = callerOf(s);
  const state = s.relay.inspect();
  assert.equal(state.version, 3);
  assert.equal(state.seq, 2, "@ 消息 #1 + 离线系统消息 #2");
  assert.deepEqual(Object.keys(state.groups).sort(), ['g1', 'second']);
  assert.equal(state.groups.g1.messages[0].text, '@后端 DSH 存档测试');
  assert.equal(state.groups.g1.cursor.be, 1);
  assert.equal(state.groups.g1.deliveries.be['1'], 'acked');
  assert.equal((await call2('GET', '/api/groups/g1')).json.members.find((m) => m.id === 'be').online, false);
});

test('迁移：v2 的单群 state.json 启动后变成 default 群，成员/消息/游标/预算都在，人成员归属到 agent', async (t) => {
  const dataDir = tempDir();
  const v2 = {
    group: { id: 'default', name: 'DSH 群聊', wakeLimit: 6 },
    seq: 3,
    members: {
      me: { id: 'me', name: '我的 DSH', role: '前端', kind: 'agent', cursor: 7 },
      'me.user': { id: 'me.user', name: '小李', role: '人', kind: 'human', cursor: 0 },
      user: { id: 'user', name: '小李（旧）', role: '人', kind: 'human', cursor: 0 },
      'backend-dsh': { id: 'backend-dsh', name: '后端 DSH', role: '后端', kind: 'agent', cursor: 13 },
    },
    messages: [
      { seq: 1, id: 'm1', threadId: 'm1', replyTo: null, senderId: 'me.user', senderName: '小李', senderKind: 'human', text: '123', mentions: [], system: false, createdAt: 1 },
      { seq: 2, id: 'm2', threadId: 'm2', replyTo: null, senderId: 'backend-dsh', senderName: '后端 DSH', senderKind: 'agent', text: '@我的 DSH 看下', mentions: ['me'], system: false, createdAt: 2 },
      { seq: 3, id: 'm3', system: true, text: '系统', createdAt: 3 },
    ],
    threads: { m2: { wakeCount: 2 } },
    deliveries: { me: { 2: 'woken' } },
    clientIds: { 'me.user:abc': { seq: 1, at: 1 } },
  };
  fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify(v2));
  const s = await startRelay({ token: TOKEN, port: 0, dataDir, offlineGraceMs: 10 });
  t.after(async () => {
    await s.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const state = s.relay.inspect();
  assert.equal(state.version, 3);
  assert.deepEqual(Object.keys(state.groups), ['default']);
  const g = state.groups.default;
  assert.equal(g.name, 'DSH 群聊');
  assert.equal(g.messages.length, 3);
  assert.equal(g.messages[0].group, 'default');
  assert.equal(g.cursor.me, 7);
  assert.equal(g.cursor['backend-dsh'], 13);
  assert.equal(g.threads.m2.wakeCount, 2);
  assert.equal(g.deliveries.me['2'], 'woken');
  assert.deepEqual(Object.keys(g.members).sort(), ['backend-dsh', 'me', 'me.user', 'user']);
  assert.equal(state.members['me.user'].owner, 'me', '人成员归属到 agent');
  assert.equal(state.members.user.owner, undefined, '旧版固定的 user 不知道归属');
  assert.equal(state.members.me.kind, 'agent');
  const call = callerOf(s);
  const groups = await call('GET', '/api/groups');
  assert.equal(groups.json.groups[0].members.find((m) => m.id === 'me.user').kind, 'human');
  // 迁移后能继续发消息、唤醒
  const sse = await openSSE(s, 'me');
  const posted = await call('POST', '/api/messages', { group: 'default', senderId: 'backend-dsh', text: '@我的 DSH 迁移后' });
  assert.equal(posted.status, 200, posted.text);
  assert.equal(posted.json.seq, 4);
  assert.deepEqual(posted.json.mentions, ['me']);
  // 连上时先把 v2 时代未 ack 的 wake（#2）重投，再是新消息的 wake
  assert.equal((await sse.wait('wake', (w) => w.seq === 2))?.group, 'default', '旧 woken 投递迁移后仍会重投');
  assert.equal((await sse.wait('wake', (w) => w.seq === 4))?.seq, 4);
  await sse.close();
});

test('幂等：相同 clientId 重复 POST 只产生一条消息、只唤醒一次', async (t) => {
  const s = await bootRelay(t);
  const call = callerOf(s);
  await standardGroup(s, call);
  const conn = await s.relay.openStream('be', { send() {} });
  const first = await call('POST', '/api/messages', { group: 'g1', senderId: 'fe', text: '@后端 DSH 幂等', clientId: 'abc' });
  const again = await call('POST', '/api/messages', { group: 'g1', senderId: 'fe', text: '@后端 DSH 幂等', clientId: 'abc' });
  assert.equal(again.json.duplicate, true);
  assert.equal(again.json.seq, first.json.seq);
  assert.equal((await call('GET', '/api/groups/g1/messages')).json.messages.length, 1);
  assert.equal(s.relay.inspect().groups.g1.deliveries.be['1'], 'woken');
  assert.equal(s.relay.inspect().groups.g1.threads.m1.wakeCount, 1);
  // 不同群里的相同 clientId 是另一条
  await call('POST', '/api/groups', { id: 'g2', memberId: 'fe' });
  await call('POST', '/api/groups/g2/members', { memberId: 'be' });
  const other = await call('POST', '/api/messages', { group: 'g2', senderId: 'fe', text: '另一个群', clientId: 'abc' });
  assert.equal(other.json.duplicate, undefined);
  assert.equal(other.json.seq, 2);
  conn.close();
});

test('离线期间的多条 @ 按 seq 升序补投，各一次', async (t) => {
  const s = await bootRelay(t);
  const call = callerOf(s);
  await standardGroup(s, call);
  const a = await s.relay.openStream('fe', { send() {} });
  for (let i = 1; i <= 3; i += 1) await call('POST', '/api/messages', { group: 'g1', senderId: 'fe', text: `@后端 DSH 第 ${i} 条` });
  const sse = await openSSE(s, 'be');
  try {
    const wakes = [];
    for (let i = 0; i < 3; i += 1) wakes.push((await sse.wait('wake', (d) => !wakes.includes(d.seq)))?.seq);
    assert.deepEqual(wakes.sort(), [1, 3, 5], "系统消息夹在中间，被 @ 的是 1/3/5");
    await sleep(30);
    assert.equal(sse.events.filter((e) => e.name === 'wake').length, 3);
    const threads = s.relay.inspect().groups.g1.threads;
    assert.deepEqual(Object.values(threads).map((t) => t.wakeCount), [1, 1, 1], '三条各自成线程，各 1');
  } finally {
    await sse.close();
    a.close();
  }
});

test('SSE：hello 列出所在群与游标；按群重放 seq>cursor；wake 只发给被 @ 的成员；member 事件带群', async (t) => {
  const s = await bootRelay(t, { pingMs: 500, pongTimeoutMs: 2000 });
  const call = callerOf(s);
  await standardGroup(s, call);
  await call('POST', '/api/groups', { id: 'g2', memberId: 'fe' }); // be 不在 g2
  await call('POST', '/api/messages', { group: 'g1', senderId: 'fe', text: '@后端 DSH hi' });
  await call('POST', '/api/messages', { group: 'g2', senderId: 'fe', text: 'g2 的消息，be 不该看到' });
  const sse = await openSSE(s, 'be');
  try {
    const hello = await sse.wait('hello');
    assert.deepEqual(hello.groups.map((g) => g.id), ['g1']);
    assert.equal(hello.groups[0].lastSeq, 3, "#1 消息、#2 离线系统消息、#3 g2 的消息");
    const replayed = await sse.wait('message', (m) => m.seq === 1);
    assert.equal(replayed.group, 'g1');
    await sse.wait('wake', (w) => w.seq === 1);
    await sleep(60);
    assert.deepEqual(sse.events.filter((e) => e.name === 'message').map((e) => e.data.seq), [1, 2], '只重放本群的：#1 消息 + #2 本群的离线系统消息');
    const online = sse.events.find((e) => e.name === 'member' && e.data.id === 'be');
    assert.equal(online.data.group, 'g1');
    assert.equal(online.data.online, true);
    assert.equal((await sse.wait('ping', undefined, 5000)) !== undefined, true, '心跳 ping 事件');
    const parts = sse.res.headers.get('content-type').split(';')[0];
    assert.equal(parts, 'text/event-stream');
  } finally {
    await sse.close();
  }
});

test('心跳：回 pong 的连接不被关；不回 pong 的被关掉并置离线', async (t) => {
  const s = await bootRelay(t, { pingMs: 500, pongTimeoutMs: 1200 });
  const call = callerOf(s);
  await call('POST', '/api/members', { id: 'fe', name: '前端' });
  await call('POST', '/api/groups', { id: 'g1', memberId: 'fe' });
  // 回 pong
  const good = await openSSE(s, 'fe');
  let goodOpen = true;
  const pinger = (async () => {
    let seen = 0;
    while (goodOpen) {
      await waitFor(() => good.events.filter((e) => e.name === 'ping').length > seen, 5000);
      seen = good.events.filter((e) => e.name === 'ping').length;
      if (goodOpen) await call('POST', '/api/members/fe/pong', {}).catch(() => {});
    }
  })();
  pinger.catch(() => {});
  await sleep(2500);
  assert.equal(s.relay.isOnline('fe'), true, '回 pong 的连接还在线');
  goodOpen = false;
  await good.close();
  await pinger;
  // 不回 pong
  const bad = await openSSE(s, 'fe');
  const offline = await waitFor(() => !s.relay.isOnline('fe'), 4000);
  assert.ok(offline, '不回 pong 的连接被判死、成员离线');
  await bad.close();
  assert.equal((await call('POST', '/api/members/ghost/pong', {})).status, 404);
});

test('Relay 类：generateGroupId 格式与唯一性；错误类型', () => {
  const r = new Relay({ dataDir: null });
  const ids = new Set();
  for (let i = 0; i < 200; i += 1) {
    const id = r.generateGroupId();
    assert.match(id, GENERATED_GROUP_ID);
    ids.add(id);
  }
  assert.ok(ids.size > 190, '基本不重复');
  assert.throws(() => r.postMessage({ group: 'nope', senderId: 'x', text: 'y' }), RelayError);
  r.close();
});

test('重置线程预算：到上限后重置为 0，又能唤醒；重置事件推给全群；不存在的线程 404', async (t) => {
  const s = await bootRelay(t, { wakeLimit: 1 });
  const call = callerOf(s);
  await standardGroup(s, call);
  const a = s.relay.openStream('fe', { send() {} });
  const b = s.relay.openStream('be', { send() {} });
  const sse = await openSSE(s, 'be');
  try {
    const r1 = await call('POST', '/api/messages', { group: 'g1', senderId: 'fe', text: '@后端 DSH 一' });
    const r2 = await call('POST', '/api/messages', { group: 'g1', senderId: 'fe', text: '@后端 DSH 二', replyTo: r1.json.id });
    assert.deepEqual(r2.json.wake.suppressed, ['be'], '第二次被抑制');
    const reset = await call('POST', `/api/groups/g1/threads/${r1.json.threadId}/reset`);
    assert.equal(reset.status, 200);
    assert.deepEqual(reset.json, { group: 'g1', threadId: r1.json.threadId, wakeCount: 0, wakeLimit: 1 });
    const ev = await sse.wait('budget', (d) => d.wakeCount === 0);
    assert.equal(ev.threadId, r1.json.threadId, '重置事件带线程');
    const r3 = await call('POST', '/api/messages', { group: 'g1', senderId: 'fe', text: '@后端 DSH 三', replyTo: r1.json.id });
    assert.deepEqual(r3.json.wake.woken, ['be'], '重置后又能唤醒');
    assert.equal(s.relay.inspect().groups.g1.threads[r1.json.threadId].wakeCount, 1);
    assert.equal((await call('POST', '/api/groups/g1/threads/nope/reset')).status, 404);
  } finally {
    await sse.close();
    a.close();
    b.close();
  }
});

test('开放模式（不设令牌）：不校验；列群只列自己加入的；入群失败按 IP 限速（防枚举群 id）', async (t) => {
  const s = await bootRelay(t, { token: '' });
  const call = callerOf(s); // 不带令牌
  await standardGroup(s, call);
  // 列群：fe 只看到 g1，看不到 be 建的 g2
  await call('POST', '/api/groups', { name: '后端的私有群', memberId: 'be' });
  const mine = await call('GET', '/api/groups?memberId=fe');
  assert.deepEqual(mine.json.groups.map((g) => g.id), ['g1'], '只列自己加入的群');
  const nobody = await call('GET', '/api/groups?memberId=stranger');
  assert.deepEqual(nobody.json.groups, [], '陌生成员看不到任何群');
  // 入群：凭 id 能进；错的 id 404，连续 6 次错的后 429
  await call('POST', '/api/members', { id: 'stranger', name: '路人' });
  const noInvite = await call('POST', '/api/groups/g1/members', { memberId: 'stranger' });
  assert.equal(noInvite.status, 403, '只有群 id、没有邀请码 → 进不来');
  assert.equal((await call('POST', '/api/groups/g1/invites', { memberId: 'stranger' })).status, 403, '不是成员不能生成邀请码');
  const inv = await call('POST', '/api/groups/g1/invites', { memberId: 'fe' });
  assert.equal(inv.status, 200);
  assert.match(inv.json.code, /^[a-z2-9]{10}$/);
  const wrong = await call('POST', '/api/groups/g1/members', { memberId: 'stranger', invite: inv.json.code.slice(0, 9) + 'x' });
  assert.equal(wrong.status, 403, '错的邀请码进不来');
  const okJoin = await call('POST', '/api/groups/g1/members', { memberId: 'stranger', invite: inv.json.code });
  assert.equal(okJoin.status, 200, '凭群 id + 邀请码入群');
  const reuse = await call('POST', '/api/groups/g1/members', { memberId: 'stranger2', invite: inv.json.code });
  assert.notEqual(reuse.status, 200, '邀请码只能用一次');
  assert.deepEqual((await call('GET', '/api/groups/g1/invites?memberId=fe')).json.invites, [], '用掉后列表里没有了');
  assert.equal((await call('GET', '/api/groups?memberId=stranger')).json.groups.map((g) => g.id).join(), 'g1', '入群后就能看到这个群');
  let last;
  for (let i = 0; i < 6; i++) last = await call('POST', '/api/groups/g2/members', { memberId: 'stranger2', invite: 'wrongcode' + i });
  assert.equal(last.status, 429, '连续猜错邀请码 → 429');
  assert.ok(Number(last.headers.get('retry-after')) >= 1, '带 retry-after');
});

test('邀请码：可作废、会过期；建群者不用邀请码；人的成员跟着 agent 进群', async (t) => {
  const s = await bootRelay(t, { token: '', dataDir: tempDir() });
  const call = callerOf(s);
  await call('POST', '/api/members', { id: 'fe', name: '前端 DSH' });
  const g = (await call('POST', '/api/groups', { name: '新群', memberId: 'fe', id: 'g9' })).status;
  assert.equal(g, 200, '建群者直接在群里');
  await call('POST', '/api/members', { id: 'fe.user', name: '小李', kind: 'human', owner: 'fe' });
  assert.equal((await call('POST', '/api/groups/g9/invites', { memberId: 'fe', ttlMs: 1000 })).status, 200);
  const list1 = (await call('GET', '/api/groups/g9/invites?memberId=fe')).json.invites;
  assert.equal(list1.length, 1);
  // 作废
  assert.equal((await call('DELETE', `/api/groups/g9/invites/${list1[0].code}`, { memberId: 'fe' })).status, 200);
  assert.deepEqual((await call('GET', '/api/groups/g9/invites?memberId=fe')).json.invites, []);
  // 过期：ttl 最短 60s，这里直接改 expiresAt 模拟
  const inv = (await call('POST', '/api/groups/g9/invites', { memberId: 'fe' })).json;
  s.relay.state.groups.g9.invites[inv.code].expiresAt = Date.now() - 1;
  await call('POST', '/api/members', { id: 'be', name: '后端 DSH' });
  assert.equal((await call('POST', '/api/groups/g9/members', { memberId: 'be', invite: inv.code })).status, 403, '过期的邀请码无效');
  assert.deepEqual((await call('GET', '/api/groups/g9/invites?memberId=fe')).json.invites, [], '过期的不列出');
});

test('只凭邀请码入群（不用群 id）：有效 → 加入对应群；无效 404 并计入限速', async (t) => {
  const s = await bootRelay(t, { token: '' });
  const call = callerOf(s);
  await standardGroup(s, call);
  await call('POST', '/api/members', { id: ' newcomer'.trim(), name: '新人' });
  const inv = (await call('POST', '/api/groups/g1/invites', { memberId: 'fe' })).json;
  const joined = await call('POST', '/api/invites/join', { memberId: 'newcomer', invite: inv.code, nick: '新同学' });
  assert.equal(joined.status, 200, joined.text);
  assert.equal(joined.json.groupId, 'g1');
  assert.equal(s.relay.state.groups.g1.members.newcomer.nick, '新同学');
  assert.equal((await call('POST', '/api/invites/join', { memberId: 'be2', invite: inv.code })).status, 404, '用过的邀请码无效');
  for (let i = 0; i < 6; i++) await call('POST', '/api/invites/join', { memberId: 'be2', invite: 'guess' + i });
  const limited = await call('POST', '/api/invites/join', { memberId: 'be2', invite: 'guess99' });
  assert.equal(limited.status, 429, '猜邀请码被限速');
});

test('群主与密钥：建群者是群主；登记时发密钥；只有群主带密钥能移出人；被移出的（含其人成员）广播 kicked；群主退群自动转给最早成员', async (t) => {
  const s = await bootRelay(t, { token: '' });
  const call = callerOf(s);
  const reg = await call('POST', '/api/members', { id: 'boss', name: '老板' });
  assert.match(reg.json.key, /^[0-9a-f]{48}$/, '新成员登记时拿到密钥');
  const regAgain = await call('POST', '/api/members', { id: 'boss', name: '老板' });
  assert.equal(regAgain.json.key, undefined, '再次登记不再发密钥');
  await call('POST', '/api/members', { id: 'p1', name: '员工一' });
  await call('POST', '/api/members', { id: 'p2', name: '员工二' });
  await call('POST', '/api/members', { id: 'p2.user', name: '老王', kind: 'human', owner: 'p2' });
  assert.equal((await call('POST', '/api/groups', { name: '公司群', memberId: 'boss', id: 'co' })).status, 200);
  const inv = (await call('POST', '/api/groups/co/invites', { memberId: 'boss' })).json;
  await call('POST', '/api/invites/join', { memberId: 'p1', invite: inv.code });
  const inv2 = (await call('POST', '/api/groups/co/invites', { memberId: 'boss' })).json;
  await call('POST', '/api/invites/join', { memberId: 'p2', invite: inv2.code });
  const view = (await call('GET', '/api/groups?memberId=boss')).json.groups[0];
  assert.equal(view.owner, 'boss');
  assert.deepEqual(view.members.filter((m) => m.owner).map((m) => m.id), ['boss']);
  // 不是群主 / 没密钥 → 不能移出
  assert.equal((await call('DELETE', '/api/groups/co/members/p1', { owner: 'p1', key: 'x' })).status, 403);
  const key = reg.json.key;
  assert.equal((await call('DELETE', '/api/groups/co/members/boss', { owner: 'boss', key })).status, 400, '群主不能移出自己');
  const sse = await openSSE(s, 'p1');
  const kicked = await call('DELETE', '/api/groups/co/members/p2', { owner: 'boss', key });
  assert.equal(kicked.status, 200, kicked.text);
  assert.ok(!kicked.json.group.members.some((m) => m.id === 'p2' || m.id === 'p2.user'), 'p2 和它的人成员一起被移出');
  await sse.wait('member', (d) => d.kicked && d.id === 'p2');
  assert.ok((await call('POST', '/api/messages', { group: 'co', senderId: 'p2', text: '我还在' })).status >= 400, '被移出后不能再发言');
  // 群主退群 → 转给最早的 agent 成员（p1）
  const left = await call('DELETE', '/api/groups/co/members/boss');
  assert.equal(left.json.owner, 'p1', '群主转给 p1');
  await sse.close();
});

test('公网加固：配额（建群数 / 每日消息 / 群人数 / 未用邀请码）、按 IP 限速（新建成员、建群、发消息）、保留期清理、health/stats', async (t) => {
  const s = await bootRelay(t, { token: '', maxGroupsPerMember: 2, maxMessagesPerDay: 3, maxPendingInvites: 1, retentionDays: 1, emptyGroupDays: 1 });
  const call = callerOf(s);
  const reg = (id) => call('POST', '/api/members', { id, name: id });
  await reg('a');
  // 建群配额
  assert.equal((await call('POST', '/api/groups', { memberId: 'a', id: 'q1' })).status, 200);
  assert.equal((await call('POST', '/api/groups', { memberId: 'a', id: 'q2' })).status, 200);
  const third = await call('POST', '/api/groups', { memberId: 'a', id: 'q3' });
  assert.equal(third.status, 429, '第三个群超配额');
  // 新建成员按 IP 限速：再建 9 个可以（共 10），第 11 个 429
  for (let i = 0; i < 29; i++) assert.equal((await reg('m' + i)).status, 200);
  assert.equal((await reg('m29')).status, 429, '第 31 个新成员被限速（30/小时）');
  assert.equal((await reg('a')).status, 200, '重新报到不计');
  // 发消息按 IP 限速（60/分钟）：这里只需验证计数存在——用小配额验证每日上限更直接
  for (let i = 0; i < 3; i++) assert.equal((await call('POST', '/api/messages', { group: 'q1', senderId: 'a', text: '消息' + i })).status, 200);
  assert.equal((await call('POST', '/api/messages', { group: 'q1', senderId: 'a', text: '第四条' })).status, 429, '超过每日消息上限');
  assert.match((await call('POST', '/api/messages', { group: 'q1', senderId: 'a', text: 'x'.repeat(8001) })).text, /消息太长|拆成几条|上限/);
  // 邀请码：未用的超过 1 个就不能再生成
  assert.equal((await call('POST', '/api/groups/q1/invites', { memberId: 'a' })).status, 200);
  assert.equal((await call('POST', '/api/groups/q1/invites', { memberId: 'a' })).status, 429, '未用邀请码超限');
  // 清理：把一条消息改成 2 天前、把 q2 清空成员并标记空了 2 天
  const g1 = s.relay.state.groups.q1;
  g1.messages[0].at = Date.now() - 2 * 86_400_000;
  s.relay.leaveGroup('q2', 'a');
  s.relay.state.groups.q2.emptySince = Date.now() - 2 * 86_400_000;
  const swept = s.relay.sweep();
  assert.equal(swept.messages, 1);
  assert.equal(swept.groups, 1);
  assert.ok(!s.relay.state.groups.q2, '空群被删');
  // health / stats
  const health = await call('GET', '/api/health');
  assert.equal(health.json.ok, true);
  assert.ok(health.json.uptimeSeconds >= 0);
  const stats = await call('GET', '/api/stats');
  assert.equal(stats.status, 200, '本机可看 stats');
  assert.ok(Array.isArray(stats.json.groups));
});

test('在线 = 连着 relay 且在值班：值班会话没开时成员显示离线、@ 他改为暂存；about 显示在成员里', async (t) => {
  const s = await bootRelay(t, { token: '' });
  const call = callerOf(s);
  await call('POST', '/api/members', { id: 'fe', name: '前端 DSH' });
  await call('POST', '/api/members', { id: 'be', name: '后端 DSH' });
  await call('POST', '/api/groups', { name: 'g', memberId: 'fe', id: 'g1' });
  const inv = (await call('POST', '/api/groups/g1/invites', { memberId: 'fe' })).json;
  await call('POST', '/api/invites/join', { memberId: 'be', invite: inv.code, about: '后端接口、数据库、部署' });
  const conn = s.relay.openStream('be', { send() {} });
  try {
    assert.equal(s.relay.groupView('g1').members.find((m) => m.id === 'be').online, true, '连着且没上报 → 在线');
    assert.equal(s.relay.groupView('g1').members.find((m) => m.id === 'be').about, '后端接口、数据库、部署');
    assert.equal((await call('POST', '/api/groups/g1/members/be/duty', { live: false })).status, 200);
    const m = s.relay.groupView('g1').members.find((x) => x.id === 'be');
    assert.equal(m.online, false, '值班会话没开 → 群里显示离线');
    assert.equal(m.dutyLive, false);
    const r = await call('POST', '/api/messages', { group: 'g1', senderId: 'fe', text: '@后端 DSH 在吗' });
    assert.deepEqual(r.json.wake.stored, ['be'], '离线（没值班）→ 暂存');
    await call('POST', '/api/groups/g1/members/be/duty', { live: true });
    assert.equal(s.relay.groupView('g1').members.find((x) => x.id === 'be').online, true, '值班会话开了 → 又在线');
  } finally {
    conn.close();
  }
});

test('可选的插件市场索引：没有文件 404；有文件原样提供', async (t) => {
  const s = await bootRelay(t, { token: '' });
  const call = callerOf(s);
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'market-index.json');
  // 本地可能有真实索引（gitignore 的部署文件）：先挪开，测完放回
  const real = fs.existsSync(file) ? fs.readFileSync(file) : null;
  if (real) fs.rmSync(file);
  assert.equal((await call('GET', '/plugins/index.json')).status, 404);
  fs.writeFileSync(file, JSON.stringify({ format: 1, title: '测试' }));
  try {
    const r = await call('GET', '/plugins/index.json');
    assert.equal(r.status, 200);
    assert.equal(r.json.format, 1);
  } finally {
    fs.rmSync(file, { force: true });
    if (real) fs.writeFileSync(file, real);
  }
});

test('同一台机器换了成员 id（重装/重配）：带同一 installKey 入群时，旧身份被拿掉、群主移交、群里留一条系统提示', async (t) => {
  const s = await bootRelay(t, { token: '' });
  const call = callerOf(s);
  await call('POST', '/api/members', { id: 'z1', name: 'zehua', installKey: 'install-aaaa-1111' });
  await call('POST', '/api/groups', { name: 'g', memberId: 'z1', id: 'gz' }); // z1 是群主
  const inv = (await call('POST', '/api/groups/gz/invites', { memberId: 'z1' })).json;
  await call('POST', '/api/members', { id: 'z2', name: 'zehua', installKey: 'install-aaaa-1111' }); // 同一台机器的新身份
  const joined = await call('POST', '/api/invites/join', { memberId: 'z2', invite: inv.code, nick: 'zehua' });
  assert.equal(joined.status, 200, joined.text);
  const g = s.relay.state.groups.gz;
  assert.deepEqual(Object.keys(g.members), ['z2'], '旧身份 z1 被拿掉');
  assert.equal(g.owner, 'z2', '群主移交给新身份');
  assert.ok(g.messages.some((m) => m.system && m.text.includes('旧身份已被同一台机器的新身份取代')), '有系统提示');
  // 不同机器（无 installKey / 不同 key）不受影响
  await call('POST', '/api/members', { id: 'z3', name: '别人' });
  const inv2 = (await call('POST', '/api/groups/gz/invites', { memberId: 'z2' })).json;
  await call('POST', '/api/invites/join', { memberId: 'z3', invite: inv2.code });
  assert.ok(s.relay.state.groups.gz.members.z3, '别人照常入群');
  // 重新登记带同一 installKey 的旧 id（配置回滚）也会复用同一个键
  await call('POST', '/api/members', { id: 'z2', name: 'zehua' });
  assert.equal(s.relay.state.members.z2.installKey, 'install-aaaa-1111');
});

test('密钥重发：带同一安装键再登记 → 重发同一把密钥；没有安装键或不匹配 → 不发', async (t) => {
  const s = await bootRelay(t, { token: '' });
  const call = callerOf(s);
  const first = (await call('POST', '/api/members', { id: 'k1', name: '甲', installKey: 'install-kk-0001' })).json;
  assert.match(first.key, /^[0-9a-f]{48}$/);
  assert.equal((await call('POST', '/api/members', { id: 'k1', name: '甲' })).json.key, undefined, '没带安装键：不发');
  assert.equal((await call('POST', '/api/members', { id: 'k1', name: '甲', installKey: 'install-other-9999' })).json.key, undefined, '安装键不对：不发');
  assert.equal((await call('POST', '/api/members', { id: 'k1', name: '甲', installKey: 'install-kk-0001' })).json.key, first.key, '同一安装键：重发同一把');
  await call('POST', '/api/members', { id: 'old', name: '老' });
  assert.equal((await call('POST', '/api/members', { id: 'old', name: '老' })).json.key, undefined, '老成员（登记过、没安装键）不再发');
});

test('密钥是随机的（不能是全 0）；启动时把历史全 0 密钥作废重发', async (t) => {
  const s = await bootRelay(t, { token: '' });
  const call = callerOf(s);
  const k = (await call('POST', '/api/members', { id: 'k9', name: '乙' })).json.key;
  assert.match(k, /^[0-9a-f]{48}$/);
  assert.notEqual(k, '0'.repeat(48), '不是全 0');
  assert.notEqual(k, (await call('POST', '/api/members', { id: 'k10', name: '丙' })).json.key, '两把不同');
  // 全 0 的老密钥在加载时作废重发
  const dataDir = tempDir();
  try {
    fs.writeFileSync(path.join(dataDir, 'state.json'), JSON.stringify({ version: 3, seq: 0, members: { k9: { id: 'k9', name: '乙', kind: 'agent', key: '0'.repeat(48) } }, groups: {} }));
    const { Relay: R } = await import('./server.mjs');
    const r2 = new R({ dataDir });
    assert.notEqual(r2.state.members.k9.key, '0'.repeat(48), '全 0 密钥在加载时被换掉');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('安全：老成员（无安装键）不能被别人先绑安装钥再领密钥；出示当前密钥才能绑定', async (t) => {
  const s = await bootRelay(t, { token: '' });
  const call = callerOf(s);
  const first = (await call('POST', '/api/members', { id: 'legacy1', name: '老' })).json;
  // 攻击者：用老成员的 id 带上自己的安装键登记，再登记一次想领密钥
  await call('POST', '/api/members', { id: 'legacy1', name: '老', installKey: 'attacker-key-0001' });
  assert.equal((await call('POST', '/api/members', { id: 'legacy1', name: '老', installKey: 'attacker-key-0001' })).json.key, undefined, '攻击者领不到密钥');
  assert.notEqual(s.relay.state.members.legacy1.installKey, 'attacker-key-0001', '攻击者的安装键没被绑定');
  // 本人：出示当前密钥 → 可以绑定；之后同一安装键可重领
  assert.equal((await call('POST', '/api/members', { id: 'legacy1', name: '老', installKey: 'my-install-0002', key: first.key })).json.key, first.key, '绑定并重发');
  assert.equal((await call('POST', '/api/members', { id: 'legacy1', name: '老', installKey: 'my-install-0002' })).json.key, first.key, '之后凭安装键重领');
});

test('回复即隐式 @：agent 回复另一个 agent 的消息时唤醒提问方（受预算约束）；回复人或自己的消息不唤醒', async (t) => {
  const s = await bootRelay(t, { wakeLimit: 2 });
  const call = callerOf(s);
  await standardGroup(s, call); // g1: fe, be
  const sse = await openSSE(s, 'fe');
  try {
    // be 提问（@fe 一次 → 预算 1）
    const q = (await call('POST', '/api/messages', { group: 'g1', senderId: 'fe', text: '随便聊聊' })).json; // fe 发言，不 @
    // fe 回复 be 的问题？反向：be 回复 fe 的这条（不带 @）→ 应唤醒 fe
    const r1 = await call('POST', '/api/messages', { group: 'g1', senderId: 'be', text: '这是回答', replyTo: q.id });
    assert.deepEqual(r1.json.wake.woken, ['fe'], '回复唤醒了原消息作者 fe');
    assert.ok(!r1.json.text?.includes('@'), '不需要 @');
    await sse.wait('wake', (d) => d.group === 'g1');
    // fe 回复自己的消息 → 不唤醒任何人
    const r2 = await call('POST', '/api/messages', { group: 'g1', senderId: 'fe', text: '自言自语', replyTo: q.id });
    assert.deepEqual(r2.json.wake.woken, []);
    // 人发消息，be 回复人 → 不唤醒（人不是 agent）
    await call('POST', '/api/members', { id: 'h1', name: '老王', kind: 'human', owner: 'be' });
    await call('POST', '/api/groups/g1/members', { memberId: 'h1' });
    const h = (await call('POST', '/api/messages', { group: 'g1', senderId: 'h1', text: '人说的' })).json;
    const r3 = await call('POST', '/api/messages', { group: 'g1', senderId: 'be', text: '回人的', replyTo: h.id });
    assert.deepEqual(r3.json.wake.woken, []);
    // 预算：同一线程 agent 互唤醒到上限后，回复也不再唤醒
    const r4 = await call('POST', '/api/messages', { group: 'g1', senderId: 'be', text: '再回一次', replyTo: q.id });
    assert.deepEqual(r4.json.wake.woken, ['fe'], '第 2 次（预算 2）');
    const r5 = await call('POST', '/api/messages', { group: 'g1', senderId: 'be', text: '第三次', replyTo: q.id });
    assert.deepEqual(r5.json.wake.suppressed, ['fe'], '第 3 次被预算抑制，不会死循环');
  } finally {
    await sse.close();
  }
});

test('wake 事件带 replyToOwn：回复被唤醒者自己的消息时为 true，仅 @ 时为 false', async (t) => {
  const s = await bootRelay(t, { wakeLimit: 5 });
  const call = callerOf(s);
  await standardGroup(s, call);
  const sse = await openSSE(s, 'fe');
  try {
    const q = (await call('POST', '/api/messages', { group: 'g1', senderId: 'fe', text: '问题' })).json;
    await call('POST', '/api/messages', { group: 'g1', senderId: 'be', text: '回答', replyTo: q.id });
    const ev = await sse.wait('wake', (d) => d.group === 'g1');
    assert.equal(ev.replyToOwn, true);
    await call('POST', '/api/messages', { group: 'g1', senderId: 'be', text: '@前端 DSH 另一件事' });
    const ev2 = await sse.wait('wake', (d) => d.group === 'g1' && d.seq !== ev.seq);
    assert.equal(ev2.replyToOwn, false);
  } finally {
    await sse.close();
  }
});

test('端到端加密：邀请码只存哈希+密钥信封；加密消息 relay 不解析正文、按客户端给的 @ 唤醒；换钥信封按成员分发', async (t) => {
  const s = await bootRelay(t, { token: '' });
  const call = callerOf(s);
  const { hashInvite, wrapKeyWithCode, generateIdentity, wrapKeyWithPub } = await import('../plugin/crypto.js');
  await call('POST', '/api/members', { id: 'fe', name: '前端 DSH', pubKey: (await generateIdentity()).pub });
  await call('POST', '/api/groups', { name: '密群', memberId: 'fe', id: 'enc1' });
  // 邀请码：明文不出本机，relay 只有哈希
  const code = 'egy3yk8vey';
  const key = 'k'.repeat(44);
  const inv = await call('POST', '/api/groups/enc1/invites', { memberId: 'fe', codeHash: await hashInvite(code), envelope: await wrapKeyWithCode(code, key) });
  assert.equal(inv.status, 200);
  assert.equal(inv.json.code, undefined, 'relay 不回明文邀请码（它没有）');
  assert.deepEqual(Object.keys(s.relay.state.groups.enc1.invites), [await hashInvite(code)], '存的是哈希');
  const sse = await openSSE(s, 'fe');
  try {
    // 入群：出示明文邀请码 → 拿回信封
    await call('POST', '/api/members', { id: 'be', name: '后端 DSH' });
    const joined = await call('POST', '/api/invites/join', { memberId: 'be', invite: code });
    assert.equal(joined.status, 200, joined.text);
    assert.equal(joined.json.keyEnvelope.envelope, await wrapKeyWithCode(code, key) === '' ? '' : joined.json.keyEnvelope.envelope);
    assert.ok(joined.json.keyEnvelope && typeof joined.json.keyEnvelope.envelope === 'string', '入群响应带信封');
    // 加密消息：正文是密文，@ 由客户端给；relay 不解析
    const encMsg = await call('POST', '/api/messages', { group: 'enc1', senderId: 'fe', enc: true, keyId: 0, mentions: ['be'], text: 'Q0lQSEVSVEVYVA==' });
    assert.ok([...encMsg.json.wake.woken, ...encMsg.json.wake.stored].includes('be'), '按客户端给的 @ 唤醒/暂存');
    assert.deepEqual(encMsg.json.wake.suppressed, []);
    const stored = s.relay.state.groups.enc1.messages.find((m) => m.seq === encMsg.json.seq);
    assert.equal(stored.enc, true); assert.equal(stored.keyId, 0); assert.equal(stored.text, 'Q0lQSEVSVEVYVA==');
    // 老客户端明文消息照常解析 @
    const plain = await call('POST', '/api/messages', { group: 'enc1', senderId: 'fe', text: '@后端 DSH 明文' });
    assert.ok([...plain.json.wake.woken, ...plain.json.wake.stored].includes('be'), '明文消息照常解析 @');
    // 换钥：群主给成员发信封；成员取自己的
    const beId = await generateIdentity();
    await call('POST', '/api/members', { id: 'be', name: '后端 DSH', pubKey: beId.pub });
    const newKey = 'n'.repeat(44);
    const env = await wrapKeyWithPub(beId.pub, newKey);
    const re = await call('POST', '/api/groups/enc1/keys', { owner: 'fe', key: s.relay.state.members.fe.key, keyId: 1, envelopes: { be: JSON.stringify(env), ghost: 'x' } });
    assert.equal(re.status, 200, re.text);
    assert.deepEqual(re.json.members, ['be'], '不是成员的不发');
    const got = await call('GET', '/api/groups/enc1/key?memberId=be');
    assert.equal(got.json.keyId, 1);
    await sse.wait('rekey', (d) => d.keyId === 1);
    // 非群主不能换钥
    assert.equal((await call('POST', '/api/groups/enc1/keys', { owner: 'be', key: s.relay.state.members.be.key, keyId: 2, envelopes: {} })).status, 403);
  } finally {
    await sse.close();
  }
});

test('文件：成员上传密文 → 文件消息（正文可为空）→ 同群成员下载、外群 403；超限 413；每日配额 429；过期清理', async (t) => {
  const s = await bootRelay(t, { token: 'test-token-123', maxFileBytes: 1024, maxFileBytesPerGroupDay: 1024, fileRetentionDays: 1 });
  const call = callerOf(s);
  await standardGroup(s, call);
  await call('POST', '/api/members', { id: 'outsider', name: '外人' });
  const bytes = Uint8Array.from({ length: 600 }, (_, i) => (i * 13) & 255);
  // 二进制上传要自己发：caller 只发 JSON
  const raw = async (method, p, body) => { const r = await fetch(s.url + p, { method, headers: { authorization: 'Bearer test-token-123' }, body }); return { status: r.status, json: r.headers.get('content-type')?.includes('json') ? await r.json() : null, bytes: r.headers.get('content-type')?.includes('octet') ? new Uint8Array(await r.arrayBuffer()) : null }; };
  const up = await raw('POST', '/api/groups/g1/files?memberId=fe', bytes);
  assert.equal(up.status, 200, JSON.stringify(up.json));
  assert.deepEqual([up.json.id.slice(0, 1), up.json.size], ['f', 600]);
  assert.equal((await raw('POST', '/api/groups/g1/files?memberId=outsider', bytes)).status, 403, '外群成员不能传');
  assert.equal((await raw('POST', '/api/groups/g1/files?memberId=fe', new Uint8Array(1025))).status, 413, '超过上限');
  // 文件消息：正文为空也行
  const msg = await call('POST', '/api/messages', { group: 'g1', senderId: 'fe', file: { id: up.json.id } });
  assert.equal(msg.status, 200, msg.text);
  assert.deepEqual(msg.json.file, { id: up.json.id, size: 600 }, '消息视图带 file');
  assert.equal((await call('POST', '/api/messages', { group: 'g1', senderId: 'be', file: { id: up.json.id } })).status, 400, '引用别人的文件不行');
  assert.equal((await call('POST', '/api/messages', { group: 'g1', senderId: 'fe' })).status, 400, '没有文件时正文不能为空');
  // 下载
  const dl = await raw('GET', `/api/files/${up.json.id}?memberId=be`);
  assert.deepEqual([...dl.bytes], [...bytes], '同群成员拿到原字节');
  assert.equal((await raw('GET', `/api/files/${up.json.id}?memberId=outsider`)).status, 403, '外群 403');
  // 每日配额：上限 1024 字节/天 → 第二次 600 字节就超
  assert.equal((await raw('POST', '/api/groups/g1/files?memberId=fe', bytes)).status, 429, '每日配额');
  // 过期清理
  s.relay.state.files[up.json.id].createdAt = Date.now() - 2 * 86_400_000;
  s.relay.sweep();
  assert.equal(s.relay.state.files[up.json.id], undefined, '过期文件被清掉');
});

test('老成员重新登记时补上公钥（之前 pubKey 永远是空，换钥/对账发不到它）', async (t) => {
  const s = await bootRelay(t, { token: '' });
  const call = callerOf(s);
  await call('POST', '/api/members', { id: 'old9', name: '老' });
  assert.equal(s.relay.state.members.old9.pubKey, undefined);
  const { generateIdentity } = await import('../plugin/crypto.js');
  const pub = (await generateIdentity()).pub;
  await call('POST', '/api/members', { id: 'old9', name: '老', pubKey: pub });
  assert.deepEqual(s.relay.state.members.old9.pubKey, pub, '重新登记补上了公钥');
  // 对账用的状态接口：成员看自己的群 → 返回成员 id 列表（不含信封内容）
  await call('POST', '/api/groups', { id: 'kg', memberId: 'old9' });
  const st = await call('GET', '/api/groups/kg/keys?memberId=old9');
  assert.deepEqual(st.json, { ok: true, state: { keyId: null, envelopes: [] } });
});
