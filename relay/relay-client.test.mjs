// dsh-groupchat 插件 Host 侧 relay 客户端（v3 多群）的测试：对着真实 relay 跑（内存数据，不落盘）。
// 运行：node --test dsh-groupchat/relay/relay-client.test.mjs

import assert from 'node:assert/strict';
import test from 'node:test';
import { startRelay } from './server.mjs';
import { RelayError, createRelayClient, formatMessageLine, summarizePost } from '../plugin/relay-client.js';

const TOKEN = 'test-token';
/** 本机 me 加入了 g1、g2 两个群，g2 里用昵称“前端二号” */
const BASE = { relayUrl: '', token: TOKEN, memberId: 'me', displayName: '本机 DSH', role: '前端', humanName: '小李', baseBackoffMs: 20, idleTimeoutMs: 2_000, groups: [{ id: 'g1' }, { id: 'g2', nick: '前端二号' }] };

/** 等到条件成立，否则超时失败。 */
async function until(predicate, what, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`等待超时：${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
async function untilReconnectingWith(client, part) {
  await until(() => client.status === 'reconnecting' && String(client.state.error ?? '').includes(part), `状态变成 reconnecting 且错误包含「${part}」`);
}

/** 起内存 relay，并登记另一个 agent 成员 other，建好 g1、g2。 */
async function startFresh(port = 0, extra = {}) {
  const srv = await startRelay({ token: TOKEN, port, dataDir: null, offlineGraceMs: 0, ...extra });
  srv.relay.registerMember({ id: 'other', name: '别人 DSH', kind: 'agent' });
  srv.relay.createGroup({ id: 'g1', memberId: 'other' });
  srv.relay.createGroup({ id: 'g2', memberId: 'other', nick: '别人二号' });
  return srv;
}
const clientFor = (srv, extra = {}) => createRelayClient({ ...BASE, relayUrl: srv.url, ...extra });
const bucketOf = (client, g) => client.state.groups.get(g);

test('连上 relay：登记 agent+人、加入配置里的群、状态 connected、两个群的消息各进各的缓存、人发消息带群', async () => {
  const srv = await startFresh();
  const client = clientFor(srv);
  const controller = new AbortController();
  const done = client.start(controller.signal);
  try {
    await until(() => client.status === 'connected', '连上');
    assert.equal(srv.relay.isOnline('me'), true);
    assert.equal(srv.relay.hasMember('me.user'), true, '人成员登记了');
    assert.equal(srv.relay.state.members['me.user'].owner, 'me', '人成员归属到 agent');
    assert.deepEqual(srv.relay.groupsOf('me'), ['g1', 'g2']);
    assert.deepEqual(srv.relay.groupsOf('me.user'), ['g1', 'g2'], '人成员跟着 agent 入群');
    assert.equal(srv.relay.state.groups.g2.members.me.nick, '前端二号', '按群昵称');
    assert.deepEqual(client.snapshot().groups.map((g) => g.id).sort(), ['g1', 'g2']);
    assert.equal(client.groupSnapshot('g1').name, srv.relay.state.groups.g1.name);

    srv.relay.postMessage({ group: 'g1', senderId: 'other', text: '@本机 DSH 看下这个' });
    srv.relay.postMessage({ group: 'g2', senderId: 'other', text: '二号群的事' });
    await until(() => bucketOf(client, 'g1')?.messages.length === 1 && bucketOf(client, 'g2')?.messages.length === 1, '两个群的消息各进各的缓存');
    assert.equal(bucketOf(client, 'g1').messages[0].mentions[0], 'me');
    assert.equal(bucketOf(client, 'g2').messages[0].text, '二号群的事');

    const first = await client.postMessage({ group: 'g1', senderId: client.humanId, text: '大家好', clientId: 'c1' });
    const again = await client.postMessage({ group: 'g1', senderId: client.humanId, text: '大家好', clientId: 'c1' });
    assert.equal(again.duplicate, true);
    assert.equal(again.seq, first.seq);
    assert.equal(first.senderKind, 'human');
    await until(() => bucketOf(client, 'g1').messages.some((m) => m.seq === first.seq), '自己的消息回流到缓存');
    await assert.rejects(client.postMessage({ senderId: client.humanId, text: '没带群' }), /指定群/);

    // readMessages：默认不要系统消息、默认取最近一段；@ 一个离线成员产生系统消息
    srv.relay.registerMember({ id: 'away', name: '离线 DSH', kind: 'agent' });
    srv.relay.joinGroup('g1', { memberId: 'away' });
    srv.relay.postMessage({ group: 'g1', senderId: 'other', text: '@离线 DSH 在吗' });
    const read = await client.readMessages('g1', {});
    assert.ok(read.messages.length >= 2);
    assert.ok(read.messages.every((m) => !m.system));
    const withSystem = await client.readMessages('g1', { includeSystem: true });
    assert.ok(withSystem.messages.length > read.messages.length);
    assert.match(withSystem.messages.find((m) => m.system).text, /离线 DSH 现在没在值班/);
    await assert.rejects(client.readMessages('g1', { limit: 0 }), RelayError);
    assert.equal((await client.readMessages('g2', {})).messages.length, 1, 'g2 里只有一条');
  } finally {
    controller.abort();
    await done;
    await srv.close();
  }
});

test('收到 wake 事件：未处理时只计数不 ack；relay 侧仍是 woken；不带 @ 不产生 wake', async () => {
  const srv = await startFresh();
  const wakes = [];
  const client = clientFor(srv, { onWake: (wake) => wakes.push(wake) });
  const controller = new AbortController();
  const done = client.start(controller.signal);
  try {
    await until(() => client.status === 'connected', '连上');
    srv.relay.postMessage({ group: 'g2', senderId: 'other', text: '@前端二号 帮我看看' });
    await until(() => wakes.length === 1, 'wake 事件');
    assert.equal(wakes[0].group, 'g2');
    assert.equal(wakes[0].text, '@前端二号 帮我看看');
    assert.equal(client.state.pendingWakes, 1);
    assert.equal(srv.relay.inspect().groups.g2.deliveries.me['1'], 'woken', '未 ack 时 relay 保留 woken');
    srv.relay.postMessage({ group: 'g2', senderId: 'other', text: '随便聊聊' });
    await until(() => bucketOf(client, 'g2').messages.length >= 2, '第二条消息进缓存');
    assert.equal(wakes.length, 1);
    await client.ack('g2', 1);
    assert.equal(srv.relay.inspect().groups.g2.cursor.me, 1, 'ack 带群');
  } finally {
    controller.abort();
    await done;
    srv.relay.close();
    await srv.close();
  }
});

test('relay 重启后自动重连，按各群游标续传，缓存里的消息不重复', async () => {
  const dir = `/tmp/dsgc-client-test-${process.pid}-${Date.now()}`;
  const srv = await startFresh(0, { dataDir: dir });
  const port = srv.port;
  const client = clientFor(srv);
  const controller = new AbortController();
  const done = client.start(controller.signal);
  const cleanup = async () => {
    controller.abort();
    await done.catch(() => {});
    srv.relay.close();
    await srv.close().catch(() => {});
    (await import('node:fs')).rmSync(dir, { recursive: true, force: true });
  };
  try {
    await until(() => client.status === 'connected', '连上');
    // 本机入群后再 @，才会产生 wake
    srv.relay.postMessage({ group: 'g1', senderId: 'other', text: '第一条' });
    srv.relay.postMessage({ group: 'g2', senderId: 'other', text: '@前端二号 第一条' });
    await until(() => bucketOf(client, 'g1')?.messages.length === 1 && bucketOf(client, 'g2')?.messages.length === 1, '两个群的消息都到了');
    await until(() => client.state.pendingWakes === 1, 'g2 的 wake');
    const g1Before = client.groupSnapshot('g1').messages.map((m) => m.seq);
    const g2Before = client.groupSnapshot('g2').messages.map((m) => m.seq);
    await srv.close();
    await untilReconnectingWith(client, '不可达');
    const revived = await startRelay({ token: TOKEN, port, dataDir: dir, offlineGraceMs: 0 });
    try {
      await until(() => client.status === 'connected', '重连成功', 8_000);
      await until(() => revived.relay.isOnline('me'), '重新上线');
      await until(() => client.state.pendingWakes === 2, '未 ack 的 wake 被重放一次');
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.deepEqual(client.groupSnapshot('g1').messages.map((m) => m.seq), g1Before, 'g1 不重复');
      assert.deepEqual(client.groupSnapshot('g2').messages.map((m) => m.seq), g2Before, 'g2 不重复');
      revived.relay.postMessage({ group: 'g2', senderId: 'other', text: '重启后发的' });
      await until(() => bucketOf(client, 'g2').messages.length === 2, '新消息到达 g2');
      assert.equal(bucketOf(client, 'g1').messages.length, 1, 'g1 不受影响');
    } finally {
      revived.relay.close();
      await revived.close();
    }
  } catch (err) {
    await cleanup();
    throw err;
  }
  await cleanup();
});

test('relay 一开始不在：reconnecting 并带原因，起来后自动连上', async () => {
  const probe = await startFresh();
  const url = probe.url;
  const port = probe.port;
  await probe.close();
  const client = createRelayClient({ ...BASE, relayUrl: url });
  const controller = new AbortController();
  const done = client.start(controller.signal);
  try {
    await untilReconnectingWith(client, '不可达');
    const srv = await startRelay({ token: TOKEN, port, dataDir: null, offlineGraceMs: 0 });
    srv.relay.registerMember({ id: 'other', name: '别人 DSH', kind: 'agent' });
    try {
      await until(() => client.status === 'connected', 'relay 起来后连上', 8_000);
      assert.equal(client.snapshot().error, null);
      assert.equal(client.snapshot().groups.length, 0, '这个 relay 上还没有群');
    } finally {
      controller.abort();
      await done;
      srv.relay.close();
      await srv.close();
    }
  } catch (err) {
    controller.abort();
    await done.catch(() => {});
    throw err;
  }
});

test('令牌不对：连接和请求都报 401，原因里写清楚要核对 token', async () => {
  const srv = await startFresh();
  const client = clientFor(srv, { token: 'wrong' });
  const controller = new AbortController();
  const done = client.start(controller.signal);
  try {
    await untilReconnectingWith(client, '401');
    await assert.rejects(client.postMessage({ group: 'g1', senderId: client.humanId, text: 'x' }), (err) => err instanceof RelayError && err.status === 401 && /token/.test(err.message));
    await assert.rejects(client.postMessage({ group: 'g1', senderId: client.humanId, text: '   ' }), /不能为空/);
  } finally {
    controller.abort();
    await done;
    await srv.close();
  }
});

test('人成员登记失败（如 id 超长被 relay 拒绝）：只记 warn，连接和 agent 侧照常，页面发送报错', async () => {
  const srv = await startFresh();
  const longId = 'm'.repeat(60); // 人成员 id = 60 + 5 位 = 65 位 > relay 上限 64
  const logs = [];
  const client = createRelayClient({ ...BASE, relayUrl: srv.url, memberId: longId, log: (level, msg) => logs.push([level, msg]) });
  const controller = new AbortController();
  const done = client.start(controller.signal);
  try {
    await until(() => client.status === 'connected', '连上');
    assert.ok(logs.some(([level, msg]) => level === 'warn' && /登记人成员失败/.test(msg)));
    assert.equal(srv.relay.hasMember(`${longId}.user`), false);
    const sent = await client.postMessage({ group: 'g1', senderId: client.memberId, text: 'agent 侧不受影响' });
    assert.equal(sent.ok, true);
    await assert.rejects(client.postMessage({ group: 'g1', senderId: client.humanId, text: '页面' }), (err) => err.status === 404);
  } finally {
    controller.abort();
    await done;
    await srv.close();
  }
});

test('配置里有一个 relay 上不存在的群：记日志、不阻塞其它群；建群/入群/退群方法可用', async () => {
  const srv = await startFresh();
  const logs = [];
  const client = clientFor(srv, { groups: [{ id: 'g1' }, { id: 'ghost' }], log: (level, msg) => logs.push([level, msg]) });
  const controller = new AbortController();
  const done = client.start(controller.signal);
  try {
    await until(() => client.status === 'connected', '连上');
    assert.deepEqual([...client.state.joined].sort(), ['g1']);
    assert.ok(logs.some(([level, msg]) => level === 'warn' && /群 ghost/.test(msg) && /没有这个群/.test(msg)));
    // 建群：自动 id，建群者入群
    const created = await client.createGroup({ name: '新群', nick: '本机新号' });
    assert.match(created.id, /^[a-z0-9]{6}$/);
    assert.equal(srv.relay.state.groups[created.id].members.me.nick, '本机新号');
    // 入群（已在群里 = 改昵称）
    const rejoined = await client.joinGroup('g1', { nick: '改了昵称' });
    assert.equal(rejoined.members.find((m) => m.id === 'me').nick, '改了昵称');
    assert.equal(bucketOf(client, 'g1').members.get('me').nick, '改了昵称', '缓存同步更新');
    await assert.rejects(client.joinGroup('nope'), (err) => err.status === 404);
    // 退群
    await client.leaveGroup(created.id);
    assert.equal(srv.relay.state.groups[created.id].members.me, undefined);
    await assert.rejects(client.leaveGroup(created.id), (err) => err.status === 404);
    // 名字解析
    assert.equal(client.nameOf('g1', 'me'), '改了昵称');
    assert.equal(client.nameOf('g1', 'nobody'), 'nobody');
  } finally {
    controller.abort();
    await done;
    await srv.close();
  }
});

test('应用层心跳：插件自动回 pong 不被判死', async () => {
  const srv = await startFresh(0, { pingMs: 500, pongTimeoutMs: 1200 });
  const client = clientFor(srv);
  const controller = new AbortController();
  const done = client.start(controller.signal);
  try {
    await until(() => client.status === 'connected', '连上');
    await new Promise((r) => setTimeout(r, 2800)); // 远超 pongTimeoutMs
    assert.equal(client.status, 'connected', '回了 pong 的插件连接不会被关');
    assert.equal(srv.relay.isOnline('me'), true);
  } finally {
    controller.abort();
    await done;
    await srv.close();
  }
});

test('summarizePost：把唤醒情况写成一句给模型看的话（带群名解析昵称）', () => {
  const nameOf = (g, id) => ({ backend: '后端 DSH', fe: '前端 DSH' })[id] ?? id;
  assert.equal(
    summarizePost({ group: 'g1', seq: 7, mentions: ['backend', 'fe'], wake: { woken: ['backend'], stored: ['fe'], suppressed: [] } }, 'g1', nameOf),
    '已发送 g1 #7；@了：@后端 DSH、@前端 DSH；唤醒了：后端 DSH；对方离线，已暂存，上线后补投：前端 DSH',
  );
  assert.equal(summarizePost({ seq: 8, mentions: [], wake: {} }, 'g1', nameOf), '已发送 g1 #8；没有 @ 任何人');
  assert.match(formatMessageLine({ seq: 1, createdAt: 0, senderName: 'a', text: 'x'.repeat(400) }), /已截断/);
});

test('昵称按群设：配置里有昵称的群重连时同步新昵称；没设的群沿用 relay 里原来的名字', async () => {
  const srv = await startFresh();
  const c1 = clientFor(srv, { groups: [{ id: 'g1', nick: '本机一号' }, { id: 'g2' }] });
  const a1 = new AbortController();
  const done1 = c1.start(a1.signal);
  await until(() => c1.status === 'connected', '首次连上');
  assert.equal(srv.relay.state.groups.g1.members.me.nick, '本机一号');
  assert.equal(srv.relay.state.groups.g2.members.me.nick, '本机 DSH', 'g2 配置里没昵称 → relay 用成员名');
  a1.abort();
  await done1;
  const c2 = createRelayClient({ ...BASE, relayUrl: srv.url, memberId: 'me', displayName: '另一个默认名', groups: [{ id: 'g1', nick: '本机新名' }, { id: 'g2' }] });
  const a2 = new AbortController();
  const done2 = c2.start(a2.signal);
  await until(() => c2.status === 'connected', '再次连上');
  assert.equal(srv.relay.state.groups.g1.members.me.nick, '本机新名', 'g1 有昵称 → 同步');
  assert.equal(srv.relay.state.groups.g2.members.me.nick, '本机 DSH', 'g2 没昵称 → 不跟着默认名变');
  a2.abort();
  await done2;
  await srv.close();
});

test('groupSnapshot 带 owner（页面据此决定群主是否显示「移出」）', async () => {
  const srv = await startFresh();
  const c1 = clientFor(srv, { groups: [{ id: 'g1' }] });
  const a1 = new AbortController();
  const done1 = c1.start(a1.signal);
  await until(() => c1.status === 'connected', '连上');
  assert.equal(c1.groupSnapshot('g1').owner, 'other', 'g1 是 other 建的');
  a1.abort();
  await done1;
  await srv.close();
});
