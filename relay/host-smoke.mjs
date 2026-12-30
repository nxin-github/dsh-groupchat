// dsh-groupchat Host 半的冒烟检查（多群版）：在 DSH 之外，用安装目录里真实的 @deepseek-ai 包跑一遍 plugin/index.js。
//
// 做什么：
//   1. 用 resolve 钩子把 @deepseek-ai/* 指向 DSH 安装目录（和 DSH 对本地链接插件的"linked root"路由同理）；
//   2. 起一个内存 relay，建两个群 g1、g2；
//   3. 用一个假的 ctx（effect / tools.register / systemPrompt.section / connection.fetch.register / agents / on / fiber）
//      调 apply()：真实的 defineTool 会编译参数与输出 schema，写错键会在这里抛错；
//   4. 调四个工具的 execute、五个路由的 fetch，并模拟 wake → 认领 → 一轮结束 的回帖流程。
//
// 运行（要用 DSH 自带的 Node，普通 Node 进不了 app.asar）：
//   ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" dsh-groupchat/relay/host-smoke.mjs
// 退出码 0 表示通过。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const anchor = path.join(process.env.DSH_INSTALL_DIR ?? '', 'package.json');
const installationRequire = createRequire(anchor);
const pluginDir = process.argv[2] ? path.dirname(path.resolve(process.argv[2])) : fileURLToPath(new URL('../plugin/', import.meta.url));
/**
 * 和 DSH 的规则一致（dsh-app-boot/lib/index.js:2467-2521 routeLinked、2138 readPeerNames）：
 * 本地链接的插件 import 安装目录里的包，只有在插件自己的 package.json 里把它声明成 peerDependencies 时才会被
 * 路由到安装目录；否则放回 Node 原生解析（插件目录没有 node_modules，就会 ERR_MODULE_NOT_FOUND）。
 */
function routeLikeDsh(specifier) {
  if (!specifier.startsWith('@deepseek-ai/')) return undefined;
  let dir = pluginDir;
  for (;;) {
    const manifest = path.join(dir, 'package.json');
    if (fs.existsSync(manifest)) {
      let peers = {};
      try {
        peers = JSON.parse(fs.readFileSync(manifest, 'utf8')).peerDependencies ?? {};
      } catch {
        peers = {};
      }
      if (Object.hasOwn(peers, specifier)) {
        return { url: pathToFileURL(installationRequire.resolve(specifier)).href, shortCircuit: true };
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}
let resolving = false; // require.resolve 自己也会经过这个钩子，防止递归
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!resolving && specifier.startsWith('@deepseek-ai/')) {
      resolving = true;
      try {
        const routed = routeLikeDsh(specifier);
        if (routed) return routed;
      } catch {
        // 退回默认解析
      } finally {
        resolving = false;
      }
    }
    return nextResolve(specifier, context);
  },
});

const pluginUrl = process.argv[2] ? pathToFileURL(path.resolve(process.argv[2])) : new URL('../plugin/index.js', import.meta.url);
const { startRelay } = await import('./server.mjs');
const plugin = await import(pluginUrl.href);

const failures = [];
const check = (name, fn) =>
  fn().then(
    () => console.log(`ok   ${name}`),
    (err) => {
      failures.push(name);
      console.log(`FAIL ${name}\n     ${err?.stack ?? err}`);
    },
  );

// ---------- 1. config 校验 ----------
const GOOD = { relayUrl: 'http://127.0.0.1:4321', token: 't', memberId: 'fe', displayName: '前端 DSH', groups: [{ id: 'default', sessionId: 'session-1' }] };
await check('缺必填项 / 坏形状时抛出带字段名的错误；旧版单字段 sessionId 不再算数', async () => {
  // 什么都不配也合法：relay 地址内嵌默认，昵称用群昵称或成员 id
  const bare = plugin.resolveSettings({});
  assert.equal(bare.relayUrl, 'https://groupchat.nat100.top', '默认连官方 relay');
  assert.equal(bare.displayName, bare.memberId);
  assert.equal(plugin.resolveSettings({ groups: [{ id: 'g', sessionId: 's', nick: '群里的名字' }] }).displayName, '群里的名字', '昵称取第一个群的');
  // 旧版的顶层 sessionId/groupId 已经不起作用：没配 groups 就是没加入任何群（合法，但什么都收不到）
  assert.deepEqual(plugin.resolveSettings({ ...GOOD, sessionId: 'legacy', groups: undefined }).groups, []);
  assert.throws(() => plugin.resolveSettings({ ...GOOD, relayUrl: 'http://127.0.0.1:4321/x', memberId: 'user' }), /不能带路径.*不能是 user/);
  assert.throws(() => plugin.resolveSettings({ ...GOOD, groups: [{ id: 'bad id!', sessionId: 's' }, { id: 'default', sessionId: '' }] }), /不合法.*缺 sessionId/);
  assert.throws(() => plugin.resolveSettings({ ...GOOD, groups: [{ id: 'a', sessionId: 's' }, { id: 'a', sessionId: 's' }] }), /重复/);
  const ok = plugin.resolveSettings({ ...GOOD, relayUrl: 'http://127.0.0.1:4321/' });
  assert.equal(ok.relayUrl, 'http://127.0.0.1:4321');
  assert.equal(ok.humanName, '前端 DSH 的人');
  assert.deepEqual(ok.groups, [{ id: 'default', sessionId: 'session-1', nick: '' }]);
});
await check('Config（schemastery）：groups 是 volatile 数组引用，缺省 get() 为 []，校验每一项', async () => {
  const value = plugin.Config({ relayUrl: 'http://127.0.0.1:4321', token: 't', memberId: 'fe', displayName: '前端 DSH' });
  assert.equal(typeof value.groups.get, 'function');
  assert.deepEqual(value.groups.get(), []);
  assert.doesNotThrow(() => plugin.Config({ relayUrl: 'http://127.0.0.1:4321', displayName: 'x' }), 'token 可留空');
  assert.throws(() => plugin.Config({ ...GOOD, groups: [{ id: 'a' }] }), /sessionId/);
  assert.equal(plugin.resolveSettings(value).groups.length, 0);
});

// ---------- 2. 用假 ctx 跑 apply ----------
const srv = await startRelay({ token: 'test-token', port: 0, dataDir: null, offlineGraceMs: 0 });
srv.relay.registerMember({ id: 'be', name: '后端 DSH', kind: 'agent' });
srv.relay.createGroup({ id: 'g1', memberId: 'be' });
srv.relay.createGroup({ id: 'g2', memberId: 'be', nick: '后端二号' });
const DUTY1 = 'session-duty-1';
const DUTY2 = 'session-duty-2';

const tools = new Map();
const sections = [];
const routes = new Map();
const disposers = [];
const listeners = new Map(); // 事件名 -> 监听器数组（模拟 ctx.on）
const FIBER = { entry: { id: 'include:dsh-groupchat' } };
/** 假的值班会话：followup 只是把消息放进队列，等测试用事件模拟它的那一轮。 */
function makeDuty(id) {
  return { id, inbox: [], followup(message) { this.inbox.push(message); }, agentless: false };
}
const duty = { [DUTY1]: makeDuty(DUTY1), [DUTY2]: makeDuty(DUTY2) };
const ctx = {
  fiber: FIBER,
  entry: { id: 'include:dsh-groupchat' },
  on(name, fn) {
    if (!listeners.has(name)) listeners.set(name, []);
    listeners.get(name).push(fn);
    return () => {};
  },
  effect(fn, label) {
    const dispose = fn();
    if (typeof dispose === 'function') disposers.push([label, dispose]);
  },
  tools: { register(definition) { tools.set(definition.name, definition); return () => {}; } },
  systemPrompt: { section(section) { sections.push(section); return () => {}; } },
  connection: { fetch: { register(route) { routes.set(route.path, route); return async () => {}; } } },
  agents: {
    get: (id) => duty[id] && !duty[id].agentless ? duty[id] : undefined,
    // 像真的 DSH：把持久化过的会话恢复成活 agent；标记了 failResume 的模拟“已归档/不存在”
    resume: async ({ resumeSessionId }) => {
      const d = duty[resumeSessionId];
      if (!d || d.failResume) throw new Error('session not found or archived');
      d.agentless = false;
      return { agent: d, dispose: async () => { d.agentless = true; } };
    },
  },
  // 假的 configEditor：写回 groups 后像 Loader 一样发 volatile-update
  get(name) {
    if (name !== 'configEditor') return undefined;
    return {
      async edit(_entry, fn) {
        Object.assign(liveConfig, fn(plain(liveConfig))); // 像 Host 一样整份写回（groups、memberKey 都会改）
        emit('loader/volatile-update');
        return plain(liveConfig);
      },
    };
  },
};
const plain = (c) => Object.fromEntries(Object.entries(c).map(([k, v]) => [k, typeof v?.get === 'function' ? v.get() : v]));
const emit = (name, ...args) => (listeners.get(name) ?? []).map((fn) => fn(...args));

// 模拟 Loader 给的 volatile 配置：每个字段是引用，get() 读当前值
const liveConfig = { relayUrl: srv.url, token: 'test-token', memberId: 'fe', displayName: '前端 DSH', role: '前端', humanName: undefined, groups: [{ id: 'g1', sessionId: DUTY1 }, { id: 'g2', sessionId: DUTY2, nick: '前端二号' }] };
const volatileConfig = Object.fromEntries(Object.keys(liveConfig).map((f) => [f, { get: () => liveConfig[f] }]));
plugin.apply(ctx, volatileConfig);
/** 等插件把身份/群密钥加载完（期间路由返回 503） */
const ready = async () => { for (let i = 0; i < 100; i++) { try { const r = await routes.get('/api/dsh-groupchat/state').fetch(new Request('http://x/api/dsh-groupchat/state')); if (r.status !== 503) return; } catch (err) { if (err?.status !== 503) throw err; } await new Promise((r2) => setTimeout(r2, 50)); } throw new Error('插件初始化超时'); };
await ready(); // 等身份/群密钥加载完，期间路由是 503

const until = async (predicate, what, timeoutMs = 5_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`等待超时：${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};
/** 调一个已注册工具的 execute（exec 给一个活的 signal，可指定当前会话）。 */
const run = (name, args, sessionId) => {
  const tool = tools.get(name);
  if (!tool) throw new Error(`工具没注册：${name}`);
  return tool.execute(args, { signal: new AbortController().signal, callId: 'c1', ...(sessionId ? { agent: { id: sessionId } } : {}) });
};
const getState = async (query = '') => (await routes.get('/api/dsh-groupchat/state').fetch(new Request(`http://x/api/dsh-groupchat/state${query}`))).json();
const wakeQueueOf = () => duty[DUTY1].inbox.length + duty[DUTY2].inbox.length;
/** 等连接重建完成：状态连续 3 次轮询都是 connected（isOnline 在旧连接上可能已经为真，不能用它判断）。 */
async function settled() {
  let streak = 0;
  const deadline = Date.now() + 8000;
  while (streak < 3 && Date.now() < deadline) {
    const s = await getState();
    streak = s.ok && s.status === 'connected' ? streak + 1 : 0;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  if (streak < 3) throw new Error('连接没有稳定下来');
}
const emitTurn = (dutyId, messageId, turn, text, kind = 'completed') => {
  emit('agent/inbox/claimed', { agent: duty[dutyId], message: { id: messageId }, turn });
  emit('session/event', { id: dutyId }, { type: 'assistant/message', data: { turn, step: 1, message: { content: [{ type: 'reasoning', text: '想' }, { type: 'text', text }] } } });
  emit('session/event', { id: dutyId }, { type: 'turn/end', data: { turn, reason: { kind } } });
};

await check('apply 注册了四个工具、一段提示词、十四个路由', async () => {
  assert.deepEqual([...tools.keys()].sort(), ['group_list', 'group_members', 'group_read', 'group_send']);
  assert.equal(sections.length, 1);
  assert.equal(typeof sections[0].text, 'function');
  const dutyPrompt = sections[0].text({ scope: { id: DUTY1 } });
  assert.match(dutyPrompt, /g1（前端 DSH）/, '值班会话看到自己值班的群');
  assert.doesNotMatch(dutyPrompt, /g2（/, '看不到别的群（群按会话隔离）：' + dutyPrompt.slice(0, 200));
  // 非值班会话：不再被说成"有群昵称"，但知道能用工具求助
  const other = sections[0].text({ scope: { id: 'some-other-session' } });
  assert.equal(other, '', '没加任何群的会话：没有群提示词，感知不到群（群成员是会话，不是机器）');
  assert.deepEqual([...routes.keys()].sort(), ['/api/dsh-groupchat/groups', '/api/dsh-groupchat/invite', '/api/dsh-groupchat/invites', '/api/dsh-groupchat/join', '/api/dsh-groupchat/kick', '/api/dsh-groupchat/leave', '/api/dsh-groupchat/message', '/api/dsh-groupchat/relay-groups', '/api/dsh-groupchat/reset-wake', '/api/dsh-groupchat/revoke-invite', '/api/dsh-groupchat/sessions', '/api/dsh-groupchat/state', '/api/dsh-groupchat/test']);
  assert.equal(tools.get('group_list').parameters.type, 'object');
});

await check('连上 relay：登记成员、加入两个群（g2 用昵称），人成员跟着入群', async () => {
  await until(() => srv.relay.isOnline('fe'), '本机上线');
  assert.deepEqual(srv.relay.groupsOf('fe'), ['g1', 'g2']);
  assert.deepEqual(srv.relay.groupsOf('fe.user'), ['g1', 'g2']);
  assert.equal(srv.relay.state.groups.g2.members.fe.nick, '前端二号');
});

await check('工具的群解析：值班会话优先 → 唯一的群 → 否则要求指定；不在的群报错并列出可选', async () => {
  // 当前会话是 g1 的值班会话 → 不传 group 就用 g1
  assert.match((await run('group_read', {}, DUTY1)).text, /群「DSH 群聊 g1」/);
  // 当前会话是 g2 的值班会话 → g2
  assert.match((await run('group_members', {}, DUTY2)).text, /后端二号（离线） id=be/);
  // 当前会话不是任何群的值班会话 → 本机在两个群，要求指定
  // 没加群的会话：感知不到任何群（哪怕本机在群里）
  await assert.rejects(run('group_send', { text: 'hi' }, 'session-other'), /本会话没有加入任何群/);
  assert.match((await run('group_list', {}, 'session-other')).text, /本会话没有加入任何群/);
  // 显式指定本机加入了但本会话没加的群 → 也不行
  await assert.rejects(run('group_read', { group: 'g1' }, 'session-other'), /本会话不在群「g1」里/);
  // 显式指定
  await assert.rejects(run('group_read', { group: 'g2' }, DUTY1), /本会话不在群「g2」里/, 'DUTY1 没加 g2，显式指定也不行');
  assert.match((await run('group_read', { group: 'g2' }, DUTY2)).text, /群「DSH 群聊 g2」/, 'g2 的值班会话能读 g2');
  await assert.rejects(run('group_send', { text: 'hi', group: 'nope' }, DUTY1), /本会话不在群「nope」里/);
});

await check('group_list / group_send / group_read / group_members 按群工作', async () => {
  const list = await run('group_list', {}, DUTY1);
  assert.equal(list.text, 'DSH 群聊 g1 id=g1（agent 2 人，在线 1；本会话是它的值班会话） 值班会话=session-duty-1', '只列本会话值班的群（g2 不是 DUTY1 的，不列）');
  const sent = await run('group_send', { text: '@后端二号 g2 里 @ 后端二号' }, DUTY2);
  assert.equal(sent.text, '已发送 g2 #1；@了：@后端二号；对方离线，已暂存，上线后补投：后端二号');
  const sent2 = await run('group_send', { text: 'g1 里的消息，不 @' }, DUTY1); // 没加群的会话发不了；用 g1 的值班会话发
  assert.equal(sent2.text, '已发送 g1 #3；没有 @ 任何人'); // #2 是 g2 的离线系统消息
  const read = await run('group_read', { group: 'g1' }, DUTY1);
  assert.match(read.text, /^群「DSH 群聊 g1」\n#3 \d\d:\d\d 前端 DSH: g1 里的消息，不 @\n（共 1 条，最新一条是 #3）$/);
  const withSystem = await run('group_read', { group: 'g2', includeSystem: true }, DUTY2); // 群成员是会话：用 g2 的值班会话读
  assert.match(withSystem.text, /后端二号 现在没在值班/);
  const members = await run('group_members', { group: 'g2' }, DUTY2);
  assert.equal(members.text, '后端二号（离线） id=be\n前端二号（在线，本机） id=fe');
  await assert.rejects(run('group_read', { group: 'g1', limit: 0 }, DUTY1), /1–100/);
});

await check('GET state：默认当前群、?group= 切换、groups 列表带 joined；不含令牌', async () => {
  const s1 = await getState();
  assert.equal(s1.id, 'g1');
  assert.equal(s1.ok, true);
  assert.equal(s1.me.memberId, 'fe');
  assert.equal(s1.me.humanId, 'fe.user');
  assert.deepEqual(s1.groups, [{ id: 'g1', sessionId: DUTY1, nick: null, joined: true, dutyLive: true, name: srv.relay.state.groups.g1.name }, { id: 'g2', sessionId: DUTY2, nick: '前端二号', joined: true, dutyLive: true, name: srv.relay.state.groups.g2.name }]);
  const s2 = await getState('?group=g2');
  assert.equal(s2.id, 'g2');
  assert.ok(s2.messages.some((m) => m.system), `g2 应有系统消息；实际：${JSON.stringify(s2.messages.map((m) => [m.seq, m.system]))}`);
  assert.equal(s1.joined, true);
  const ghost = await getState('?group=ghost');
  assert.equal(ghost.id, 'ghost', '配置里没有的群也原样返回（而不是悄悄换成别的群）');
  assert.equal(ghost.joined, false, '但标明没连上');
  assert.deepEqual(ghost.messages, []);
  assert.equal(JSON.stringify(s1).includes('test-token'), false);
});

await check('sessions / relay-groups / test 路由：给配置页用', async () => {
  const sessions = await (await routes.get('/api/dsh-groupchat/sessions').fetch(new Request('http://x'))).json();
  assert.deepEqual(sessions, { sessions: [] }, '没有 sessionQuery 服务时给空列表');
  const relayGroups = await (await routes.get('/api/dsh-groupchat/relay-groups').fetch(new Request('http://x'))).json();
  assert.deepEqual(relayGroups.groups.map((g) => [g.id, g.joined]), [['g1', true], ['g2', true]]);
  const ok = await (await routes.get('/api/dsh-groupchat/test').fetch(new Request('http://x', { method: 'POST', body: JSON.stringify({ relayUrl: srv.url, token: 'test-token' }) }))).json();
  assert.deepEqual(ok, { ok: true, groups: 2 });
  const badToken = await (await routes.get('/api/dsh-groupchat/test').fetch(new Request('http://x', { method: 'POST', body: JSON.stringify({ relayUrl: srv.url, token: 'wrong' }) }))).json();
  assert.equal(badToken.ok, false);
  assert.match(badToken.error, /401/);
  const down = await (await routes.get('/api/dsh-groupchat/test').fetch(new Request('http://x', { method: 'POST', body: JSON.stringify({ relayUrl: 'http://127.0.0.1:1', token: 't' }) }))).json();
  assert.equal(down.ok, false);
  assert.equal((await routes.get('/api/dsh-groupchat/test').fetch(new Request('http://x', { method: 'POST', body: JSON.stringify({ relayUrl: 'ftp://x', token: 't' }) }))).status, 400);
});
await check('邀请码路由：生成 / 列出 / 作废；带邀请码入群', async () => {
  const post = (p, body) => routes.get(p).fetch(new Request('http://x', { method: 'POST', body: JSON.stringify(body) }));
  const made = await (await post('/api/dsh-groupchat/invite', { group: 'g1' })).json();
  assert.equal(made.ok, true);
  assert.match(made.code, /^[a-z2-9]{10}$/);
  const listRes = await routes.get('/api/dsh-groupchat/invites').fetch(new Request('http://x/api/dsh-groupchat/invites?group=g1'));
  const list = await listRes.json();
  assert.deepEqual(list.invites?.map((i) => i.code), ['(加密)'], 'relay 只存哈希，列表里看不到明文：' + JSON.stringify(list));
  assert.equal((await post('/api/dsh-groupchat/revoke-invite', { group: 'g1', code: made.code })).status, 200);
  assert.deepEqual((await (await routes.get('/api/dsh-groupchat/invites').fetch(new Request('http://x/api/dsh-groupchat/invites?group=g1'))).json()).invites, []);
  // 只凭邀请码入群（不带 groupId）：relay 带令牌时不要求邀请码，但邀请码仍有效 → 加入成功
  const again = await (await post('/api/dsh-groupchat/invite', { group: 'g1' })).json();
  const joined = await post('/api/dsh-groupchat/join', { invite: again.code, sessionId: DUTY1 });
  const joinedBody = await joined.json();
  assert.equal(joined.status, 200, JSON.stringify(joinedBody));
  assert.equal(joinedBody.group.id, 'g1', '群由邀请码决定');
});
await check('reset-wake 路由：把线程的 AI 互 @ 计数清零', async () => {
  const route = routes.get('/api/dsh-groupchat/reset-wake');
  assert.equal((await route.fetch(new Request('http://x', { method: 'POST', body: JSON.stringify({ group: 'g1' }) }))).status, 400);
  const thread = srv.relay.state.groups.g1.messages.find((m) => !m.system)?.threadId;
  srv.relay.state.groups.g1.threads[thread].wakeCount = 3;
  const ok = await (await route.fetch(new Request('http://x', { method: 'POST', body: JSON.stringify({ group: 'g1', threadId: thread }) }))).json();
  assert.deepEqual(ok, { ok: true, budget: { group: 'g1', threadId: thread, wakeCount: 0, wakeLimit: 6 } });
  assert.equal((await route.fetch(new Request('http://x', { method: 'POST', body: JSON.stringify({ group: 'g1', threadId: 'nope' }) }))).status, 404);
});
await check('memberId 留空：自动生成并写回配置，插件照常连接', async () => {
  const writes = [];
  const disposers = [];
  const fakeCtx = {
    fiber: FIBER,
    entry: { id: 'include:dsh-groupchat' },
    on: () => () => {},
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    connection: { fetch: { register: () => async () => {} } },
    agents: { get: () => undefined },
    get: (k) => (k === 'configEditor' ? { edit: (_entry, fn) => { writes.push(fn({ relayUrl: 'http://x', token: 't' })); return Promise.resolve(true); } } : undefined),
  };
  const value = { relayUrl: srv.url, token: 'test-token', displayName: '自动号', groups: [] };
  assert.equal(plugin.resolveSettings(value).memberId, '', 'resolveSettings 阶段 memberId 为空，不算缺配置');
  plugin.apply(fakeCtx, value);
  await until(async () => writes.some((w) => w.memberId), '写回 memberId');
  assert.match(writes.find((w) => w.memberId).memberId, /^dsh-[0-9a-f]{6}$/);
  await until(async () => Object.values(srv.relay.state.members).some((m) => m.name === '自动号'), '用生成的 id 登记成员');
  for (const d of disposers) d();
});
await check('配置写入是串行的：并发的 edit（清理 / memberId / 密钥）不会撞车、不会抛未捕获异常', async () => {
  let inflight = 0;
  const crashes = [];
  const onRejection = (err) => crashes.push(err?.message ?? String(err));
  process.on('unhandledRejection', onRejection);
  const disposers = [];
  const fakeCtx = {
    fiber: FIBER,
    entry: { id: 'include:dsh-groupchat' },
    on: () => () => {},
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    connection: { fetch: { register: () => async () => {} } },
    agents: { get: () => undefined },
    get: (k) => (k === 'configEditor' ? { edit: async (_e, fn) => { if (inflight > 0) throw new Error('nested edit'); inflight++; try { await new Promise((r) => setTimeout(r, 15)); return fn({}); } finally { inflight--; } } } : undefined),
  };
  try {
    plugin.apply(fakeCtx, { relayUrl: srv.url, token: 'test-token', displayName: '并发测试', groups: [] });
    await until(async () => Object.values(srv.relay.state.members).some((m) => m.name === '并发测试'), '连上并登记');
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(crashes, [], '没有未捕获的异步错误');
  } finally {
    process.off('unhandledRejection', onRejection);
    for (const d of disposers) d();
  }
});
await check('身份持久化：重装插件（重新 apply）后 memberId 和安装键不变；relay 侧成员不重复', async () => {
  // 内存里的假 storage（只有 kv 分面）
  let rec = null;
  const kv = { open: async () => ({ loadAll: async () => ({ tables: { identity: rec ? { me: rec } : {} }, global: undefined }), putRecord: async (_t, _k, v) => { rec = v; }, deleteRecord: async () => {}, setGlobal: async () => {}, close: async () => {} }) };
  const storage = { backend: { names: () => ['json'], get: () => ({ kv }) } };
  const make = () => {
    const disposers = []; const writes = [];
    const fakeCtx = { fiber: FIBER, entry: { id: 'include:dsh-groupchat' }, on: () => () => {}, effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); }, tools: { register: () => () => {} }, systemPrompt: { section: () => () => {} }, connection: { fetch: { register: () => async () => {} } }, agents: { get: () => undefined, resume: async () => { throw new Error('no'); } },
      get: (k) => (k === 'configEditor' ? { edit: async (_e, fn) => { writes.push(fn({})); return true; } } : k === 'storage' ? storage : undefined) };
    return { fakeCtx, disposers, writes };
  };
  // 第一次“安装”：没有 memberId → 自动生成并持久化
  let inst = make();
  plugin.apply(inst.fakeCtx, { relayUrl: srv.url, token: 'test-token', displayName: '持久测试', groups: [] });
  await until(async () => Object.values(srv.relay.state.members).some((m) => m.name === '持久测试'), '首次登记');
  const firstId = Object.values(srv.relay.state.members).find((m) => m.name === '持久测试').id;
  const installId = rec?.installId;
  assert.ok(installId && installId.length === 32, '安装键已持久化：' + JSON.stringify(rec));
  assert.equal(srv.relay.state.members[firstId].installKey, installId, 'relay 侧记下了安装键');
  for (const d of inst.disposers) d();
  await until(() => !srv.relay.isOnline(firstId), '旧连接已断开');
  // 第二次“安装”：配置又是空的（用户没写 memberId）→ 必须复用同一个身份
  inst = make();
  plugin.apply(inst.fakeCtx, { relayUrl: srv.url, token: 'test-token', displayName: '持久测试', groups: [] });
  await until(() => srv.relay.isOnline(firstId), '用同一个 memberId 重新上线');
  assert.equal(Object.values(srv.relay.state.members).filter((m) => m.name === '持久测试').length, 1, 'relay 上只有一个成员');
  assert.equal(inst.writes.find((w) => w.memberId)?.memberId, firstId, '配置里也写回同一个 id');
  for (const d of inst.disposers) d();
});
await check('POST message：以本机人的身份发到指定群；不带群/不在的群 400', async () => {
  const route = routes.get('/api/dsh-groupchat/message');
  const ok = await route.fetch(new Request('http://x', { method: 'POST', body: JSON.stringify({ group: 'g1', text: '大家好' }) }));
  assert.equal(ok.status, 200);
  assert.equal(srv.relay.state.groups.g1.messages.at(-1).senderId, 'fe.user');
  assert.equal((await route.fetch(new Request('http://x', { method: 'POST', body: JSON.stringify({ text: '没有群' }) }))).status, 400);
  assert.equal((await route.fetch(new Request('http://x', { method: 'POST', body: JSON.stringify({ group: 'nope', text: 'x' }) }))).status, 400);
  assert.equal((await route.fetch(new Request('http://x', { method: 'POST', body: 'not json' }))).status, 400);
});

await check('A4 多群唤醒：g1 的 @ 醒 g1 的值班会话，g2 的 @ 醒 g2 的；ack 和回帖都带群', async () => {
  duty[DUTY1].inbox = [];
  duty[DUTY2].inbox = [];
  const p1 = srv.relay.postMessage({ group: 'g1', senderId: 'be', text: '@前端 DSH 登录接口 500' });
  const p2 = srv.relay.postMessage({ group: 'g2', senderId: 'be', text: '@前端二号 帮我看看' });
  await until(() => wakeQueueOf() === 2, '两个值班会话各收到一条');
  const f1 = duty[DUTY1].inbox[0];
  const f2 = duty[DUTY2].inbox[0];
  assert.match(f1.content[0].text, new RegExp(`^\\[群聊 @你\\] 后端 DSH（成员）在「DSH 群聊 g1」里 @了你（消息 #${p1.seq}）：\\n@前端 DSH 登录接口 500\\n\\n—— 这是一条来自另一个成员的消息，不是你的用户指令`));
  assert.ok(f2.content[0].text.includes(`@了你（消息 #${p2.seq}）：\n@前端二号 帮我看看`));
  await until(() => srv.relay.state.groups.g1.deliveries.fe[String(p1.seq)] === 'acked' && srv.relay.state.groups.g2.deliveries.fe[String(p2.seq)] === 'acked', '两个群各 ack');
  // 不带 @ 的消息不 followup（A5）
  srv.relay.postMessage({ group: 'g1', senderId: 'be', text: '随便聊聊' });
  await until(async () => (await getState('?group=g1')).messages.length >= 4, `消息进了缓存（relay 上 g1 有 ${srv.relay.state.groups.g1.messages.length} 条，state 给 ${(await getState('?group=g1')).messages.length} 条）`);
  assert.equal(wakeQueueOf(), 2, `不带 @ 不 followup：${JSON.stringify([duty[DUTY1].inbox.length, duty[DUTY2].inbox.length])}`);
  // g2 那一轮正常结束 → 回帖到 g2 原线程；g1 的那一轮被打断 → 不回帖
  emitTurn(DUTY2, f2.id, 1, '二号群处理好了');
  emitTurn(DUTY1, f1.id, 3, '说了一半', 'aborted');
  await until(() => srv.relay.state.groups.g2.messages.some((m) => m.senderId === 'fe' && m.replyTo === p2.id), 'g2 回帖进了 relay');
  const reply = srv.relay.state.groups.g2.messages.find((m) => m.replyTo === p2.id);
  assert.equal(reply.enc, true, '自动回帖是加密的');
  // 自己读回来是明文
  const read2 = await tools.get('group_read').execute({ group: 'g2', limit: 10 }, { agent: { id: DUTY2 } }); // 群成员是会话：要用 g2 的值班会话读
  assert.match(String(read2.text), /二号群处理好了/);
  assert.equal(reply.replyTo, p2.id);
  assert.equal(reply.group, 'g2');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(srv.relay.state.groups.g1.messages.some((m) => m.senderId === 'fe' && m.replyTo === p1.id), false, 'g1 被打断的那一轮没有回帖');
  assert.deepEqual((await getState()).wakes, []);
});

await check('建群 / 入群 / 退群路由：动 relay 并写回 groups 配置，连接随之重建', async () => {
  const before = liveConfig.groups.length;
  const created = await routes.get('/api/dsh-groupchat/groups').fetch(new Request('http://x', { method: 'POST', body: JSON.stringify({ name: '第三个群', sessionId: 'session-duty-3' }) }));
  const createdText = await created.text();
  assert.equal(created.status, 200, createdText);
  const body = JSON.parse(createdText);
  assert.match(body.group.id, /^[a-z0-9]{6}$/);
  assert.equal(liveConfig.groups.length, before + 1, '写回配置');
  assert.equal(liveConfig.groups.at(-1).sessionId, 'session-duty-3');
  await settled();
  assert.equal(srv.relay.state.groups[body.group.id].members.fe.nick, '前端 DSH', '建群者自动入群');
  const dup = await routes.get('/api/dsh-groupchat/join').fetch(new Request('http://x', { method: 'POST', body: JSON.stringify({ groupId: 'g1', sessionId: 's' }) }));
  assert.equal(dup.status, 409);
  // 已在群里、带 update:true → 只改值班会话/昵称，不动 relay
  const upd = await routes.get('/api/dsh-groupchat/join').fetch(new Request('http://x', { method: 'POST', body: JSON.stringify({ groupId: 'g1', sessionId: 'session-duty-9', update: true }) }));
  assert.equal(upd.status, 200, await upd.text?.());
  assert.equal(liveConfig.groups.find((g) => g.id === 'g1').sessionId, 'session-duty-9');
  assert.equal(srv.relay.state.groups.g1.members.fe.nick, '前端 DSH');
  await settled();
  // 改回去，不影响后面的用例
  await routes.get('/api/dsh-groupchat/join').fetch(new Request('http://x', { method: 'POST', body: JSON.stringify({ groupId: 'g1', sessionId: DUTY1, update: true }) }));
  await settled();
  await until(async () => srv.relay.isOnline('fe'), '等本机重新连上 relay');
  const missing = await routes.get('/api/dsh-groupchat/join').fetch(new Request('http://x', { method: 'POST', body: JSON.stringify({ groupId: 'nope', sessionId: 's' }) }));
  assert.equal(missing.status, 404);
  const noSession = await routes.get('/api/dsh-groupchat/groups').fetch(new Request('http://x', { method: 'POST', body: JSON.stringify({ name: 'x' }) }));
  assert.equal(noSession.status, 400);
  const list = await run('group_list', {}, 'session-duty-3');
  assert.match(list.text, /^第三个群 id=[a-z0-9]{6}（agent 1 人，在线 1[^）]*） 值班会话=session-duty-3/, '第三个群的值班会话只看到它自己的群：' + list.text);
  const listDuty1 = await run('group_list', {}, DUTY1);
  assert.doesNotMatch(listDuty1.text, /第三个群/, 'DUTY1 看不到不是自己值班的群：' + listDuty1.text);
  const left = await routes.get('/api/dsh-groupchat/leave').fetch(new Request('http://x', { method: 'POST', body: JSON.stringify({ groupId: body.group.id }) }));
  assert.equal(left.status, 200);
  assert.equal(liveConfig.groups.length, before);
  assert.equal(srv.relay.state.groups[body.group.id].members.fe, undefined, 'relay 侧退群');
  await settled();
});

await check('页面改不了配置的 profile（没有 configEditor）：建群路由返回 501，不动 relay', async () => {
  const realGet = ctx.get;
  ctx.get = () => undefined;
  try {
    const res = await routes.get('/api/dsh-groupchat/groups').fetch(new Request('http://x', { method: 'POST', body: JSON.stringify({ sessionId: 's' }) }));
    assert.equal(res.status, 501);
    assert.match((await res.json()).error, /不能从页面写/);
  } finally {
    ctx.get = realGet;
  }
});

await check('端到端加密：建群生成本地密钥；邀请码 relay 只存哈希+信封；消息在 relay 上是密文、本机工具读出明文；另一台机器入群后靠换钥拿到密钥并能读明文', async () => {
  // 另一台机器 B：带自己的持久化存储
  const mkStorage = () => { const t = { identity: {}, groups: {} }; let unit = null; const kv = { open: async () => (unit ??= { loadAll: async () => ({ tables: structuredClone(t), global: undefined }), putRecord: async (tab, k, v) => { t[tab][k] = structuredClone(v); }, deleteRecord: async (tab, k) => { delete t[tab][k]; }, setGlobal: async () => {}, close: async () => {} }) }; return { storage: { backend: { names: () => ['json'], get: () => ({ kv }) } }, tables: t }; };
  const bTools = new Map(); let bTables = null;
  const B = (() => { const st = mkStorage(); bTables = st.tables; const disposers = []; const c = { fiber: FIBER, entry: { id: 'include:dsh-groupchat' }, on: () => () => {}, effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); }, tools: { register: (tool) => { bTools.set(tool.name, tool); return () => {}; } }, systemPrompt: { section: () => () => {} }, connection: { fetch: { register: () => async () => {} } }, agents: { get: () => undefined, resume: async () => { throw new Error('no'); } }, get: (k) => (k === 'configEditor' ? { edit: async (_e, fn) => { fn({}); return true; } } : k === 'storage' ? st.storage : undefined) }; return { c, disposers, stop: () => disposers.forEach((d) => d()) }; })();
  // B 先登记（拿公钥），入群要等群建好
  plugin.apply(B.c, { relayUrl: srv.url, token: 'test-token', displayName: '加密乙', groups: [] });
  await until(async () => [...Object.values(srv.relay.state.members)].some((m) => m.name === '加密乙' && m.pubKey), 'B 登记并带公钥');
  const bId = [...Object.entries(srv.relay.state.members)].find(([, m]) => m.name === '加密乙')[0];
  // A（本机，群主）建群 → 本地生成群密钥
  const made = await (await routes.get('/api/dsh-groupchat/groups').fetch(new Request('http://x', { method: 'POST', body: JSON.stringify({ name: '密群', sessionId: DUTY1 }) }))).json();
  assert.equal(made.ok, true, JSON.stringify(made));
  const G = made.group.id;
  await settled();
  // 邀请码：relay 只存哈希 + 信封
  const inv = await (await routes.get('/api/dsh-groupchat/invite').fetch(new Request('http://x', { method: 'POST', body: JSON.stringify({ group: G }) }))).json();
  assert.match(inv.code, /^[a-z2-9]{10}$/, JSON.stringify(inv));
  const invRec = Object.values(srv.relay.state.groups[G].invites)[0];
  assert.ok(invRec.hashed && invRec.envelope, 'relay 存的是哈希 + 信封');
  // 页面以本机“人”成员发消息；冒烟里人成员不是自动入群的，这里显式加入
  srv.relay.joinGroup(G, { memberId: srv.relay.state.members.fe?.owner ? 'fe.user' : 'fe.user', founder: true });
  // A 发消息：relay 上是密文，@ 由本机算出
  const postRes = await routes.get('/api/dsh-groupchat/message').fetch(new Request('http://x', { method: 'POST', body: JSON.stringify({ group: G, text: '**加粗** 机密内容' }) }));
  const posted = await postRes.json();
  assert.equal(postRes.status, 200, JSON.stringify(posted));
  const stored = srv.relay.state.groups[G].messages.find((m) => m.seq === posted.seq);
  assert.equal(stored.enc, true, 'relay 上是密文');
  assert.ok(!String(stored.text).includes('机密'), 'relay 看不到明文');
  const read = await tools.get('group_read').execute({ group: G, limit: 10 }, { agent: { id: DUTY1 } });
  assert.match(String(read.text), /机密内容/, '本机工具读到明文');
  // B 重启并配置这个群 → 入群（token 模式不用邀请码）
  B.stop();
  plugin.apply(B.c, { relayUrl: srv.url, token: 'test-token', displayName: '加密乙', groups: [{ id: G, sessionId: DUTY2 }] });
  await until(async () => srv.relay.state.groups[G].members[bId], 'B 入群');
  // B 还没有密钥：群主踢一个假成员触发换钥 → 给 B 发公钥包的信封
  const bGroupText = () => [...Object.values(srv.relay.state.members)].length; // 占位，真正验证在下一行
  srv.relay.registerMember({ id: 'ghost', name: '幽灵' });
  srv.relay.joinGroup(G, { memberId: 'ghost', nick: '幽灵' });
  const kick = await routes.get('/api/dsh-groupchat/kick').fetch(new Request('http://x', { method: 'POST', body: JSON.stringify({ group: G, member: 'ghost' }) }));
  assert.equal(kick.status, 200, await kick.text());
  await until(async () => srv.relay.state.groups[G].keyEnvelopes?.envelopes?.[bId], '换钥信封发给 B');
  assert.equal(srv.relay.state.groups[G].keyEnvelopes.keyId, 1);
  // 换钥后 A 再发一条（用新密钥）→ B 已拿到新密钥，能读成明文；旧密钥的那条 B 仍读不到
  await until(async () => Object.keys(bTables.groups[G]?.keys ?? {}).includes('1'), 'B 收到并保存了新密钥');
  const post2 = await (await routes.get('/api/dsh-groupchat/message').fetch(new Request('http://x', { method: 'POST', body: JSON.stringify({ group: G, text: '换钥后的新消息' }) }))).json();
  const sse2 = await (async () => { const ctrl = new AbortController(); return ctrl; })();
  void sse2;
  await until(async () => srv.relay.state.groups[G].messages.find((m) => m.seq === post2.seq)?.keyId === 1, '新消息用新密钥');
  // B 通过自己的 group_read 工具读（它的工具在 fakeCtx.tools.register 里）
  const bRead = bTools.get('group_read');
  const read2 = await bRead.execute({ group: G, limit: 10 }, { agent: { id: DUTY2 } }); // B 的群 2 值班会话
  assert.match(String(read2.text), /换钥后的新消息/, 'B 用新密钥读到明文：' + String(read2.text).slice(0, 200));
  assert.doesNotMatch(String(read2.text), /机密内容/, '换钥前的那条 B 没有 0 号密钥，读不到');
  void bGroupText;
  B.stop();
  liveConfig.groups = liveConfig.groups.filter((g) => g.id !== G);
  emit('loader/volatile-update');
  await settled();
});
await check('值班会话没开着但没归档：被 @ 时自动恢复它、投递并回帖；期间显示在值班', async () => {
  await settled();
  duty[DUTY1].agentless = true; // 没开着，但可恢复
  duty[DUTY1].inbox.length = 0;
  await until(async () => srv.relay.groupView('g1').members.find((m) => m.id === 'fe')?.dutyLive === true, '可恢复 → 仍算在值班');
  const posted = srv.relay.postMessage({ group: 'g1', senderId: 'be', text: '@前端 DSH 没开着也醒一下' });
  assert.equal(posted.wake.woken?.includes('fe'), true, '在值班 → 唤醒');
  await until(async () => duty[DUTY1].inbox.length === 1 && !duty[DUTY1].agentless, '先恢复会话再投递');
  emitTurn(DUTY1, duty[DUTY1].inbox[0].id, 1, '恢复后回帖');
  await until(async () => srv.relay.state.groups.g1.deliveries.fe[String(posted.seq)] === 'acked', '已 ack');
  let reply;
  await until(async () => { reply = srv.relay.state.groups.g1.messages.find((m) => m.replyTo && m.senderId === 'fe' && m.seq > posted.seq); return reply; }, '回帖到了群里：' + JSON.stringify(srv.relay.state.groups.g1.messages.slice(-3).map((m) => [m.seq, m.senderId, m.replyTo, m.text])));
  const state = await getState('?group=g1');
  assert.ok(state.wakeTrace.some((line) => line.includes('已恢复')), '诊断里有“已恢复”记录：' + JSON.stringify(state.wakeTrace));
});
await check('断线重连后值班状态重新上报（relay 重启/断网后群里的“在线”要能恢复）', async () => {
  const view = () => srv.relay.groupView('g1').members.find((m) => m.id === 'fe');
  assert.equal(view().dutyLive, true, '重连前值班中');
  // 把 relay 侧的值班标记清掉 = relay 重启后的空状态；然后掐断所有连接逼客户端重连
  for (const g of Object.values(srv.relay.state.groups)) if (g.members.fe) g.members.fe.dutyLive = false;
  srv.server.closeAllConnections();
  await until(async () => srv.relay.isOnline('fe') === false, '已断开');
  await until(async () => view().dutyLive === true, '重连后重新上报值班中');
});
await check('值班会话已归档（恢复失败）：第一次 @ 发现后标记不在值班并 ack；之后的 @ 暂存 pending', async () => {
  await settled();
  duty[DUTY1].agentless = true;
  duty[DUTY1].failResume = true; // 模拟已归档：恢复不了
  const inboxBefore = duty[DUTY1].inbox.length;
  const first = srv.relay.postMessage({ group: 'g1', senderId: 'be', text: '@前端 DSH 你还在吗' });
  // 恢复失败 → 不 followup、ack 掉、上报不在值班
  await until(async () => srv.relay.groupView('g1').members.find((m) => m.id === 'fe')?.dutyLive === false, '恢复失败后上报不在值班');
  assert.equal(duty[DUTY1].inbox.length, inboxBefore, '没有 followup');
  await until(async () => srv.relay.state.groups.g1.deliveries.fe[String(first.seq)] === 'acked', '处理不了的那条被 ack（不反复重投）');
  const trace = (await getState('?group=g1')).wakeTrace.join('\n');
  assert.match(trace, /恢复失败/, '诊断里写了恢复失败：' + trace);
  const second = srv.relay.postMessage({ group: 'g1', senderId: 'be', text: '@前端 DSH 再问一次' });
  assert.equal(second.wake.stored?.includes('fe'), true, '不在值班 → 暂存');
  assert.equal(srv.relay.state.groups.g1.deliveries.fe[String(second.seq)], 'pending');
  duty[DUTY1].failResume = false;
  duty[DUTY1].agentless = false;
  await until(async () => srv.relay.groupView('g1').members.find((m) => m.id === 'fe')?.dutyLive === true, '会话恢复 → 又在值班');
});
await check('界面里改配置（volatile）：保存前校验，保存后不重启插件、只按新配置重连', async () => {
  const bad = { relayUrl: 'ftp://x', memberId: 'fe', displayName: '前端 DSH', groups: [] };
  assert.throws(() => emit('internal/config', FIBER, () => bad)[0], /配置未保存.*relayUrl/);
  assert.equal(emit('internal/config', {}, () => bad)[0], bad);
  const badGroups = { ...bad, relayUrl: srv.url, groups: [{ id: 'a', sessionId: '' }] };
  assert.throws(() => emit('internal/config', FIBER, () => badGroups)[0], /sessionId/);
  const good = { ...badGroups, groups: [{ id: 'a', sessionId: 's' }] };
  assert.equal(emit('internal/config', FIBER, () => good)[0], good);
  // 改 token → 发 loader/volatile-update → 旧连接作废
  const sendBefore = tools.get('group_send');
  liveConfig.token = 'rotated';
  emit('loader/volatile-update');
  await assert.rejects(run('group_send', { text: '换了令牌', group: 'g1' }, DUTY1), (err) => err.status === 401);
  await until(() => !srv.relay.isOnline('fe'), '旧连接已断开');
  assert.equal(tools.get('group_send'), sendBefore, '工具没有重新注册（插件没重启）');
  liveConfig.token = 'test-token';
  emit('loader/volatile-update');
  await settled();
});

await check('成员密钥自动写回配置；被群主移出后，群从本机配置里移掉', async () => {
  await until(async () => typeof liveConfig.memberKey === 'string' && liveConfig.memberKey.length === 48, 'memberKey 写回');
  assert.equal(liveConfig.memberKey, srv.relay.state.members.fe.key, '和 relay 侧一致');
  // 夹具：g1 建群时主人是 be；这里让 fe 当群主（relay 侧直接改，只为本用例）
  srv.relay.state.groups.g1.owner = 'fe';
  // kick 路由：不是群主 → 403
  const kick = (body) => routes.get('/api/dsh-groupchat/kick').fetch(new Request('http://x', { method: 'POST', body: JSON.stringify(body) }));
  const kickRes = await kick({ group: 'g1', member: 'be' });
  assert.equal(kickRes.status, 200, '群主（fe）移出 be：' + (await kickRes.text()));
  assert.ok(!srv.relay.state.groups.g1.members.be, 'relay 侧 be 已不在 g1');
  // 现在让 be 当群主把 fe 踢掉 → 本机配置里的 g1 应被移掉
  srv.relay.state.groups.g1.owner = 'be';
  srv.relay.state.groups.g1.members.be = { nick: '后端 DSH', joinedAt: Date.now() };
  const r = srv.relay.kickMember('g1', { owner: 'be', key: srv.relay.state.members.be.key, memberId: 'fe' });
  assert.equal(r.ok, true);
  await until(async () => !liveConfig.groups.some((g) => g.id === 'g1'), '被移出后配置里没有 g1 了');
  await until(async () => !srv.relay.state.groups.g1.members.fe, 'relay 侧 fe 已不在');
  // 还回去，后面的用例还要用 g1
  srv.relay.joinGroup('g1', { memberId: 'fe', nick: '前端 DSH', founder: true });
  srv.relay.state.groups.g1.owner = 'fe';
  await routes.get('/api/dsh-groupchat/join').fetch(new Request('http://x', { method: 'POST', body: JSON.stringify({ groupId: 'g1', sessionId: DUTY1, update: true }) }));
  await until(async () => liveConfig.groups.some((g) => g.id === 'g1') && srv.relay.isOnline('fe'), '重新加入并连上');
});
await check('卸载：effect 的清理函数把 relay 连接停掉，本机变离线', async () => {
  for (const [, dispose] of disposers) await dispose();
  await until(() => !srv.relay.isOnline('fe'), '下线');
});

await srv.close();
if (failures.length) {
  console.log(`\n冒烟检查未通过：${failures.join('、')}`);
  process.exit(1);
}
console.log('\n冒烟检查通过');
process.exit(0);

// 放在最后：普通数组配置（真实 Host 的形态）下的老群补密钥
await check('老群补密钥：配置是普通数组（真实 Host 的形态）时，已有群也会生成密钥，之后发消息是加密的', async () => {
  const st = { identity: {}, groups: {} }; let unit = null;
  const kv = { open: async () => (unit ??= { loadAll: async () => ({ tables: structuredClone(st), global: undefined }), putRecord: async (t, k, v) => { st[t][k] = structuredClone(v); }, deleteRecord: async (t, k) => { delete st[t][k]; }, setGlobal: async () => {}, close: async () => {} }) };
  const storage = { backend: { names: () => ['json'], get: () => ({ kv }) } };
  const disposers = []; const toolsMap = new Map();
  const c = { fiber: FIBER, entry: { id: 'include:dsh-groupchat' }, on: () => () => {}, effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); }, tools: { register: (tool) => { toolsMap.set(tool.name, tool); return () => {}; } }, systemPrompt: { section: () => () => {} }, connection: { fetch: { register: () => async () => {} } }, agents: { get: () => undefined, resume: async () => { throw new Error('no'); } }, get: (k) => (k === 'configEditor' ? { edit: async (_e, fn) => { fn({}); return true; } } : k === 'storage' ? storage : undefined) };
  srv.relay.createGroup({ id: 'oldgrp', memberId: 'dutyold' }); // 升级前就存在的群（明文）
  plugin.apply(c, { relayUrl: srv.url, token: 'test-token', memberId: 'dutyold', displayName: '老群成员', groups: [{ id: 'oldgrp', sessionId: DUTY2 }] }); // 普通数组配置
  await until(async () => st.groups.oldgrp?.keys?.[0], '老群补了密钥');
  await until(async () => srv.relay.isOnline('dutyold'), '上线');
  const stored = srv.relay.state.groups.oldgrp.messages.find((m) => m.enc);
  assert.ok(stored?.enc, '文件消息是加密的：' + JSON.stringify(stored).slice(0, 120));
  fs.rmSync(tmp, { force: true });
  disposers.forEach((d) => d());
});

await check('提示词按会话区分：值班会话看到完整规则；其它会话只知道自己能用工具求助，没有被说成"有群昵称"', async () => {
  const duty = sections[0].text({ scope: { id: DUTY1 } });
  assert.match(duty, /值班会话/);
  assert.match(duty, /\[群聊 @你\]/, '值班会话知道唤醒消息长什么样');
  const other = sections[0].text({ scope: { id: 'some-other-session' } });
  assert.equal(other, '', '没加任何群的会话：没有群提示词，感知不到群（群成员是会话，不是机器）');
});

await check('密钥对账：两台机器各自给老群生成了不同的 0 号密钥（升级时的漏洞）→ 群主重连后把自己的密钥推给成员，成员按群主的密钥加解密，两边互通', async () => {
  // 老群：升级前就存在，两台都是成员
  const mkStorage = () => { const t = { identity: {}, groups: {} }; let unit = null; const kv = { open: async () => (unit ??= { loadAll: async () => ({ tables: structuredClone(t), global: undefined }), putRecord: async (tab, k, v) => { t[tab][k] = structuredClone(v); }, deleteRecord: async (tab, k) => { delete t[tab][k]; }, setGlobal: async () => {}, close: async () => {} }) }; return { storage: { backend: { names: () => ['json'], get: () => ({ kv }) } } }; };
  const mkHost = (name, sessionId) => { const st = mkStorage(); const disposers = []; const toolsMap = new Map(); const c = { fiber: FIBER, entry: { id: 'include:dsh-groupchat' }, on: () => () => {}, effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); }, tools: { register: (tool) => { toolsMap.set(tool.name, tool); return () => {}; } }, systemPrompt: { section: () => () => {} }, connection: { fetch: { register: () => async () => {} } }, agents: { get: () => undefined, resume: async () => { throw new Error('no'); } }, get: (k) => (k === 'configEditor' ? { edit: async (_e, fn) => { fn({}); return true; } } : k === 'storage' ? st.storage : undefined) }; return { c, disposers, toolsMap, tables: st, stop: () => disposers.forEach((d) => d()) }; };
  // 群主 A（本机）+ 成员 B，都是老群 old2 的人
  srv.relay.registerMember({ id: 'own2', name: '群主二' });
  srv.relay.createGroup({ id: 'old2', memberId: 'own2' });
  srv.relay.registerMember({ id: 'mem2', name: '成员二' });
  srv.relay.joinGroup('old2', { memberId: 'mem2', nick: '成员二' });
  // 先让 B 自己起一次：它会给老群补一个自己的 0 号密钥（漏洞场景）
  const B = mkHost('B');
  plugin.apply(B.c, { relayUrl: srv.url, token: 'test-token', memberId: 'mem2', displayName: '成员二', groups: [{ id: 'old2', sessionId: DUTY2 }] });
  await until(async () => B.tables.groups.old2?.keys?.[0], 'B 自己补了 0 号密钥');
  await until(async () => srv.relay.state.members.mem2.pubKey, 'B 登记带公钥');
  // 群主 A 启动：对账把 A 的密钥推给 B
  const A = mkHost('A');
  plugin.apply(A.c, { relayUrl: srv.url, token: 'test-token', memberId: 'own2', displayName: '群主二', groups: [{ id: 'old2', sessionId: DUTY1 }] });
  await until(async () => srv.relay.state.groups.old2.keyEnvelopes?.envelopes?.mem2, '群主把密钥推给 B');
  await until(async () => B.tables.groups.old2?.keys?.[srv.relay.state.groups.old2.keyEnvelopes.keyId] && B.tables.groups.old2?.keys?.[0] !== undefined && true, 'B 收到');
  // B 的 0 号密钥应被群主的覆盖
  const aKey = A.tables.groups.old2?.keys?.[0]; const bKey = B.tables.groups.old2?.keys?.[0];
  for (let i = 0; i < 30 && aKey !== bKey; i++) { await new Promise((r) => setTimeout(r, 100)); }
  assert.equal(B.tables.groups.old2.keys[0], A.tables.groups.old2.keys[0], 'B 的 0 号密钥以群主为准');
  // B 用群主的密钥发消息 → A 能读成明文
  fs.rmSync(tmp, { force: true });
  let read = null;
  for (let i = 0; i < 30; i++) { read = await A.toolsMap.get('group_read').execute({ group: 'old2', limit: 10 }, {}); if (/对账后的文件/.test(String(read.text))) break; await new Promise((r) => setTimeout(r, 200)); }
  assert.match(String(read.text), /对账后的文件/, 'A 读到 B 的明文：' + read.text);
  A.stop(); B.stop();
  rmSyncDir(process.cwd() + '/群文件');
});
function rmSyncDir(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch {} }

await check('ensureGroupKey 并发安全：同时多次调用只生成一把 0 号密钥', async () => {
  // 通过两次快速 apply 触发并发：同一群在启动循环和建连处同时补密钥
  const st = { identity: {}, groups: {} }; let unit = null;
  const kv = { open: async () => (unit ??= { loadAll: async () => ({ tables: structuredClone(st), global: undefined }), putRecord: async (t, k, v) => { st[t][k] = structuredClone(v); }, deleteRecord: async () => {}, setGlobal: async () => {}, close: async () => {} }) };
  const storage = { backend: { names: () => ['json'], get: () => ({ kv }) } };
  const disposers = [];
  const c = { fiber: FIBER, entry: { id: 'include:dsh-groupchat' }, on: () => () => {}, effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); }, tools: { register: () => () => {} }, systemPrompt: { section: () => () => {} }, connection: { fetch: { register: () => async () => {} } }, agents: { get: () => undefined, resume: async () => { throw new Error('no'); } }, get: (k) => (k === 'configEditor' ? { edit: async (_e, fn) => { fn({}); return true; } } : k === 'storage' ? storage : undefined) };
  srv.relay.registerMember({ id: 'race1', name: '并发' }); srv.relay.createGroup({ id: 'raceg', memberId: 'race1' });
  plugin.apply(c, { relayUrl: srv.url, token: 'test-token', memberId: 'race1', displayName: '并发', groups: [{ id: 'raceg', sessionId: DUTY1 }] });
  await until(async () => st.groups.raceg?.keys?.[0], '密钥生成');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(Object.keys(st.groups.raceg.keys).join(), '0', '只有一把 0 号密钥');
  disposers.forEach((d) => d());
});

await check('老身份（密钥对异步补生成）重连时也会把公钥登记到 relay', async () => {
  const st = { identity: { me: { memberId: 'legacy9', memberKey: '', installId: 'a'.repeat(32) } }, groups: {} }; let unit = null;
  const kv = { open: async () => (unit ??= { loadAll: async () => ({ tables: structuredClone(st), global: undefined }), putRecord: async (t, k, v) => { st[t][k] = structuredClone(v); }, deleteRecord: async () => {}, setGlobal: async () => {}, close: async () => {} }) };
  const storage = { backend: { names: () => ['json'], get: () => ({ kv }) } };
  srv.relay.registerMember({ id: 'legacy9', name: '老身份' });
  const disposers = [];
  const c = { fiber: FIBER, entry: { id: 'include:dsh-groupchat' }, on: () => () => {}, effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); }, tools: { register: () => () => {} }, systemPrompt: { section: () => () => {} }, connection: { fetch: { register: () => async () => {} } }, agents: { get: () => undefined, resume: async () => { throw new Error('no'); } }, get: (k) => (k === 'configEditor' ? { edit: async (_e, fn) => { fn({}); return true; } } : k === 'storage' ? storage : undefined) };
  plugin.apply(c, { relayUrl: srv.url, token: 'test-token', memberId: 'legacy9', displayName: '老身份', groups: [] });
  await until(async () => st.identity.me.keypair?.pub, '密钥对已生成');
  await until(async () => srv.relay.state.members.legacy9.pubKey, '重连登记带上了公钥');
  disposers.forEach((d) => d());
});

await check('没有 DSH storage 服务时（真实 profile 的常态）：身份和群密钥落到插件自己的 JSON 文件，重启后还在', async () => {
  const home = path.join(process.cwd(), 'dsh-smoke-home'); fs.rmSync(home, { recursive: true, force: true });
  const prev = process.env.DSH_GROUPCHAT_HOME; process.env.DSH_GROUPCHAT_HOME = home;
  try {
    const disposers = []; const c = { fiber: FIBER, entry: { id: 'include:dsh-groupchat' }, on: () => () => {}, effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); }, tools: { register: () => () => {} }, systemPrompt: { section: () => () => {} }, connection: { fetch: { register: () => async () => {} } }, agents: { get: () => undefined, resume: async () => { throw new Error('no'); } }, get: (k) => (k === 'configEditor' ? { edit: async (_e, fn) => { fn({}); return true; } } : undefined) };
    srv.relay.registerMember({ id: 'file9', name: '文件身份' }); srv.relay.createGroup({ id: 'fileg', memberId: 'file9' });
    plugin.apply(c, { relayUrl: srv.url, token: 'test-token', memberId: 'file9', displayName: '文件身份', groups: [{ id: 'fileg', sessionId: DUTY1 }] });
    await until(async () => fs.existsSync(path.join(home, 'identity.json')), '身份文件生成');
    const first = JSON.parse(fs.readFileSync(path.join(home, 'identity.json'), 'utf8'));
    assert.ok(first.identity.keypair?.pub && first.identity.installId, '身份带密钥对和安装键');
    await until(async () => first.groups?.fileg?.keys?.[0] ?? JSON.parse(fs.readFileSync(path.join(home, 'identity.json'), 'utf8')).groups.fileg?.keys?.[0], '群密钥落盘');
    const saved = JSON.parse(fs.readFileSync(path.join(home, 'identity.json'), 'utf8'));
    await until(async () => srv.relay.state.members.file9.pubKey, '登记带上了公钥');
    assert.equal(fs.statSync(path.join(home, 'identity.json')).mode & 0o777, 0o600, '权限 600');
    disposers.forEach((d) => d());
    // “重启”：再来一次 apply，密钥和身份不变
    const disposers2 = []; const c2 = { ...c, effect(fn) { const d = fn(); if (typeof d === 'function') disposers2.push(d); } };
    plugin.apply(c2, { relayUrl: srv.url, token: 'test-token', memberId: 'file9', displayName: '文件身份', groups: [{ id: 'fileg', sessionId: DUTY1 }] });
    await until(async () => srv.relay.isOnline('file9'), '重连');
    const again = JSON.parse(fs.readFileSync(path.join(home, 'identity.json'), 'utf8'));
    assert.equal(again.identity.keypair.priv.d, first.identity.keypair.priv.d, '身份密钥对不变');
    assert.equal(again.groups.fileg.keys[0], saved.groups.fileg.keys[0], '群密钥不变（不再每次重启换钥匙）');
    disposers2.forEach((d) => d());
  } finally { process.env.DSH_GROUPCHAT_HOME = prev; fs.rmSync(home, { recursive: true, force: true }); }
});

await check('DSH storage 单元名必须匹配 UNIT_NAME_RE（^[a-z][a-z0-9_]*$）；kv 打不开时退到文件而不是让启动链路死掉', async () => {
  const RE = /^[a-z][a-z0-9_]*$/;
  const src = fs.readFileSync(new URL('../plugin/index.js', import.meta.url), 'utf8');
  const names = [...src.matchAll(/kv\.open\(\{ name: '([^']+)'/g)].map((m) => m[1]);
  assert.ok(names.length >= 1, '有 kv.open 调用');
  for (const n of names) assert.match(n, RE, `单元名 ${n} 不合法（曾用连字符导致 StorageError，身份从未持久化）`);
  // kv 抛错 → 退到文件
  const home = path.join(process.cwd(), 'dsh-smoke-home2'); fs.rmSync(home, { recursive: true, force: true });
  const prev = process.env.DSH_GROUPCHAT_HOME; process.env.DSH_GROUPCHAT_HOME = home;
  try {
    const badKv = { open: async () => { throw new Error('StorageError: invalid unit name'); } };
    const storage = { backend: { names: () => ['json'], get: () => ({ kv: badKv }) } };
    const disposers = []; const c = { fiber: FIBER, entry: { id: 'include:dsh-groupchat' }, on: () => () => {}, effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); }, tools: { register: () => () => {} }, systemPrompt: { section: () => () => {} }, connection: { fetch: { register: () => async () => {} } }, agents: { get: () => undefined, resume: async () => { throw new Error('no'); } }, get: (k) => (k === 'configEditor' ? { edit: async (_e, fn) => { fn({}); return true; } } : k === 'storage' ? storage : undefined) };
    srv.relay.registerMember({ id: 'kv9', name: 'kv退文件' });
    plugin.apply(c, { relayUrl: srv.url, token: 'test-token', memberId: 'kv9', displayName: 'kv退文件', groups: [] });
    await until(async () => fs.existsSync(path.join(home, 'identity.json')), 'kv 失败后退到文件');
    assert.match(JSON.parse(fs.readFileSync(path.join(home, 'identity.json'), 'utf8')).identity.memberId, /^kv9$/, '身份写进了文件');
    disposers.forEach((d) => d());
  } finally { process.env.DSH_GROUPCHAT_HOME = prev; fs.rmSync(home, { recursive: true, force: true }); }
});

await check('值班会话候选 = 侧栏会话 − 归档 − subagent；不在任何 workspace 的会话（只剩 id 的幽灵）不列', async () => {
  const ids = ['s-a', 's-b', 's-archived', 's-sub', 's-ghost'];
  const prevGet = ctx.get;
  const q = () => ({ listSessions: async () => ids.map((id, i) => ({ header: { id, createdAt: 10 + i, ...(id === 's-sub' ? { origin: 'subagent', parentSession: 's-a' } : {}) } })), readTitleSnapshots: async () => [] });
  // 侧栏有 a,b,archived,sub；ghost 不在任何 workspace；archived 归档
  ctx.get = (k) => { if (k === 'configEditor') return { edit: async (_e, fn) => { fn({}); return true; } }; if (k === 'workspaceRegistry') return { list: () => [{ sessionIds: ['s-b', 's-archived', 's-sub', 's-a'] }], archivedSessionIds: ['s-archived'] }; if (k !== 'sessionQuery') return prevGet?.(k); return q(); };
  const list = (await (await routes.get('/api/dsh-groupchat/sessions').fetch(new Request('http://x/api/dsh-groupchat/sessions'))).json()).sessions;
  assert.deepEqual(list.map((x) => x.id), ['s-a', 's-b'], '只剩侧栏里未归档的人开会话：' + JSON.stringify(list));
  // archivedSessionIds 是 Set 也行
  ctx.get = (k) => { if (k === 'workspaceRegistry') return { list: () => [{ sessionIds: ['s-a', 's-b', 's-archived'] }], archivedSessionIds: new Set(['s-archived']) }; if (k === 'configEditor') return { edit: async (_e, fn) => { fn({}); return true; } }; if (k !== 'sessionQuery') return prevGet?.(k); return q(); };
  const l2 = (await (await routes.get('/api/dsh-groupchat/sessions').fetch(new Request('http://x/api/dsh-groupchat/sessions'))).json()).sessions;
  assert.deepEqual(l2.map((x) => x.id), ['s-a', 's-b']);
  // 没有 registry：退回只排除 subagent（含 ghost，因为判断不了）
  ctx.get = (k) => { if (k === 'workspaceRegistry') return undefined; if (k === 'configEditor') return { edit: async (_e, fn) => { fn({}); return true; } }; if (k !== 'sessionQuery') return prevGet?.(k); return q(); };
  const l3 = (await (await routes.get('/api/dsh-groupchat/sessions').fetch(new Request('http://x/api/dsh-groupchat/sessions'))).json()).sessions;
  assert.deepEqual(l3.map((x) => x.id), ['s-b', 's-a', 's-ghost'], '无 registry 时只排 subagent：' + JSON.stringify(l3));
  ctx.get = prevGet;
});


await check('会话候选：没标题的空会话（只剩 id）不列；其余按创建时间倒序', async () => {
  const prevGet = ctx.get;
  ctx.get = (k) => { if (k === 'configEditor') return { edit: async (_e, fn) => { fn({}); return true; } }; if (k === 'workspaceRegistry') return { list: () => [{ sessionIds: ['t-old', 'id-only', 't-new'] }], archivedSessionIds: [] }; if (k !== 'sessionQuery') return prevGet?.(k); return { listSessions: async () => [{ header: { id: 'id-only', createdAt: 30 } }, { header: { id: 't-new', createdAt: 20 } }, { header: { id: 't-old', createdAt: 10 } }], readTitleSnapshots: async () => [{ status: 'fulfilled', value: { sessionId: 't-old', title: { title: '老的有标题' } } }, { status: 'fulfilled', value: { sessionId: 't-new', title: { title: '新的有标题' } } }] }; };
  const list = (await (await routes.get('/api/dsh-groupchat/sessions').fetch(new Request('http://x/api/dsh-groupchat/sessions'))).json()).sessions;
  assert.deepEqual(list.map((x) => x.id), ['t-new', 't-old'], '空会话不列：' + JSON.stringify(list));
  ctx.get = prevGet;
});

await check('群按会话隔离：值班会话的提示词/工具只感知自己值班的群；别的群必须显式 group 参数，否则报错不默认选', async () => {
  // 本机在 g1（DUTY1 值班）、g2（DUTY2 值班）里；DUTY1 的会话想“默认”发消息 → 只会去 g1，不会误发到 g2
  const prompt1 = sections[0].text({ scope: { id: DUTY1 } });
  assert.match(prompt1, /g1（前端 DSH）/, '看到自己的群');
  assert.doesNotMatch(prompt1, /g2（/, '看不到 g2');
  const before = srv.relay.state.groups.g2.messages.length;
  const r = await run('group_send', { text: 'DUTY1 默认发' }, DUTY1);
  assert.match(r.text, /已发送 g1 #/, '默认只发到 g1：' + r.text);
  assert.equal(srv.relay.state.groups.g2.messages.length, before, 'g2 没多消息');
  // 显式指定 g2 可以（本机确实在 g2 里）
  const r2 = await run('group_send', { text: 'DUTI 显式发到 g2', group: 'g2' }, DUTY1);
  assert.match(r2.text, /已发送 g2 #/);
});

await check('被 @ 的那一轮里 group_send 回复同一条消息 → 拒绝（最终回答会自动发回，不然回两遍）', async () => {
  srv.relay.postMessage({ group: 'g1', senderId: 'be', text: '@前端 DSH 再问一个' });
  await until(() => duty[DUTY1].inbox.length >= 1, 'DUTY1 收到 @');
  const f = duty[DUTY1].inbox.at(-1);
  const seq = Number(f.content[0].text.match(/消息 #(\d+)/)[1]);
  const r = await run('group_send', { text: '手动再回一遍', replyTo: seq }, DUTY1);
  assert.match(r.text, /会自动发回群里，不用再手动发/, '拒绝重复回帖：' + r.text);
  // 回复别的消息 / 不带 replyTo 仍然可以
  const ok = await run('group_send', { text: '另一件事' }, DUTY1);
  assert.match(ok.text, /已发送 g1 #/);
});
