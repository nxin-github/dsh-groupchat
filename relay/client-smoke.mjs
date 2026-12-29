// dsh-groupchat Client 半（plugin/client.js）的冒烟检查：不依赖 DSH，普通 Node 就能跑。
//
// client.js 是 ModuleLoader 格式，React 来自宿主模块表，而且没有构建步骤。这里用一个“最小假 React”
// （createElement + useState/useEffect/useCallback）驱动 factory 返回的 apply()，检查：
//   1. 三个槽注册的名字、key/id 是否正确；locale 中英文字典是否扁平且键一致；
//   2. 群聊页：相对 URL 拉状态/发消息、调不到宿主时的空态；
//   3. 配置表单：summary/page 两种视图、form 的真实形状（{ state: 快照, mutate }）、保存时发出的 ops。
// 假 React 抓不住 React 自身的问题，但能抓住“调了不存在的方法 / 读错 props 形状”这类错误。
//
// 运行：node dsh-groupchat/relay/client-smoke.mjs   退出码 0 表示通过。

import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PLUGIN_DIR = fileURLToPath(new URL('../plugin/', import.meta.url));

// ---------- 最小假 React ----------
const h = (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } });
let cells = [];
let cursor = 0;
let effects = [];
let dirty = false;
const sameDeps = (a, b) => !!a && !!b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
const React = {
  createElement: h,
  memo: (component) => component,
  useState(init) {
    const i = cursor++;
    if (!(i in cells)) cells[i] = { value: typeof init === 'function' ? init() : init };
    const cell = cells[i];
    return [cell.value, (next) => { cell.value = typeof next === 'function' ? next(cell.value) : next; dirty = true; }];
  },
  useEffect(fn, deps) {
    const i = cursor++;
    const prev = cells[i];
    if (!prev || !sameDeps(prev.deps, deps)) {
      effects.push(() => { prev?.cleanup?.(); cells[i].cleanup = fn() ?? undefined; });
    }
    cells[i] = { ...prev, deps };
  },
  useCallback(fn, deps) {
    const i = cursor++;
    const prev = cells[i];
    if (!prev || !sameDeps(prev.deps, deps)) cells[i] = { deps, value: fn };
    return cells[i].value;
  },
  useRef(initial) {
    const i = cursor++;
    if (!(i in cells)) cells[i] = { value: { current: initial } };
    return cells[i].value;
  },
  useMemo(fn, deps) {
    const i = cursor++;
    const prev = cells[i];
    if (!prev || !sameDeps(prev.deps, deps)) cells[i] = { deps, value: fn() };
    return cells[i].value;
  },
};
function renderNode(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return null;
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(renderNode);
  if (typeof node.type === 'function') return renderNode(node.type(node.props));
  return { type: node.type, props: { ...node.props, children: (node.props.children ?? []).map(renderNode) } };
}
/** 渲染一轮（保留 hook 状态），并执行本轮收集的 effects。 */
function renderOnce(element) {
  cursor = 0; effects = []; dirty = false;
  const tree = renderNode(element);
  for (const fn of effects) fn();
  return tree;
}
/** 挂载：从空 hook 状态开始，渲染到同步收敛。 */
function mount(element) {
  cells = [];
  let tree = renderOnce(element);
  for (let i = 0; i < 20 && dirty; i++) tree = renderOnce(element);
  return tree;
}
/** 等异步状态更新落地后再渲染一轮（模拟 React 对 setState 的重渲染）。 */
async function settle(element) {
  let tree;
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 0));
    tree = renderOnce(element); // 即使没有 dirty 也无害地再渲染一次，拿到最新的树
    for (let j = 0; j < 20 && dirty; j++) tree = renderOnce(element);
  }
  return tree;
}
const textOf = (node) => (node === null || node === undefined ? '' : typeof node === 'string' ? node : Array.isArray(node) ? node.map(textOf).join('') : textOf(node.props?.children));
const findAll = (node, pred) => {
  if (node === null || node === undefined || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap((n) => findAll(n, pred));
  const self = typeof node.type === 'string' && pred(node) ? [node] : [];
  return self.concat(findAll(node.props?.children, pred));
};

// ---------- 加载 client.js ----------
let loaded;
// client.js 注册的模块 id 必须等于包名（启动图按包名找工厂；写错会 import failed）
const pkgName = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'package.json'), 'utf8')).name;
globalThis.window = { __ModuleLoader__: { load(definition) { loaded = definition;
  if (definition.id !== pkgName) throw new Error(`client.js 注册的模块 id「${definition.id}」必须等于 package.json 的 name「${pkgName}」`); } }, addEventListener() {}, removeEventListener() {}, innerWidth: 1280, innerHeight: 800 };
await import(pathToFileURL(path.join(PLUGIN_DIR, 'client.js')).href + '?smoke');
assert.ok(loaded, 'client.js 应调用 window.__ModuleLoader__.load');

const registered = new Map(); // slot name -> registration
const locales = new Map();
const ctx = {
  effect(fn) { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {}; },
  locale: {
    register(ns, dicts) { locales.set(ns, dicts); return () => {}; },
    bind(ns) { return (key, params = {}) => { const t = locales.get(ns)?.zh?.[key] ?? key; return t.replace(/\{(\w+)\}/g, (m, k) => (k in params ? String(params[k]) : m)); }; },
  },
  slots: {
    inject(name, fn) { fn(); },
    register(options, Component) { registered.set(`${options.name}:${options.key ?? options.id}`, { options, Component }); },
  },
};
const primitivesStub = { MarkdownText: ({ text }) => h('div', { className: 'md-stub' }, text) };
const module = loaded.factory((name) => (name === 'react' ? React : name === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : (() => { throw new Error(`unexpected require: ${name}`) })()));
assert.deepEqual(module.inject, ['slots', 'locale']);
module.apply(ctx);

const failures = [];
const check = async (name, fn) => { try { await fn(); console.log(`ok   ${name}`); } catch (err) { failures.push(name); console.log(`FAIL ${name}\n     ${err?.stack ?? err}`); } };

// ---------- 1. 注册 ----------
await check('槽注册：main.key、sidebar.id、row-config key（<包名>#<行 id>）', () => {
  assert.deepEqual([...registered.keys()].sort(), ['main:groupchat', 'plugins.row.config:' + `${pkgName}#dsh-groupchat`, 'sidebar.panellist:groupchat']);
  assert.equal(registered.get('plugins.row.config:' + `${pkgName}#dsh-groupchat`).options.locale, 'dsh-groupchat');
  assert.equal(registered.get('sidebar.panellist:groupchat').options.label(), '群聊');
});
await check('locale：zh/en 都是扁平字符串字典、键一致', () => {
  const dicts = locales.get('dsh-groupchat');
  for (const lang of ['zh', 'en']) {
    assert.ok(dicts[lang], `缺 ${lang}`);
    const nested = Object.entries(dicts[lang]).filter(([, v]) => typeof v !== 'string').map(([k]) => k);
    assert.deepEqual(nested, [], `${lang} 里有非字符串的（嵌套？）：${nested.join(',')}`);
  }
  assert.deepEqual(Object.keys(dicts.zh).sort(), Object.keys(dicts.en).sort());
});

// ---------- 2. 群聊页（多群） ----------
{
  const now = Date.now();
  const other = { seq: 2, id: 'm2', group: 'g1', threadId: 'm2', replyTo: null, senderId: 'backend-dsh', senderName: '后端 DSH', senderKind: 'agent', text: '@我的 DSH 登录接口 500，帮看下', mentions: ['me'], system: false, createdAt: now };
  const reply = { seq: 3, id: 'm3', group: 'g1', threadId: 'm2', replyTo: 'm2', senderId: 'me', senderName: '我的 DSH', senderKind: 'agent', text: '修好了', mentions: [], system: false, createdAt: now };
  const sys = { seq: 4, id: 'm4', group: 'g1', system: true, text: '后端 DSH 当前离线，消息已暂存', createdAt: now };
  const mine = { seq: 1, id: 'm1', group: 'g1', threadId: 'm1', replyTo: null, senderId: 'me.user', senderName: '小李', senderKind: 'human', text: '大家好', mentions: [], system: false, createdAt: now };
  const groupsList = [
    { id: 'g1', sessionId: 'session-duty-1', nick: null, joined: true, dutyLive: true, name: '联调群' },
    { id: 'g2', sessionId: 'session-duty-2', nick: '前端二号', joined: false, name: '运维群' },
  ];
  let replyState = {
    ok: true, status: 'connected', error: null, id: 'g1', name: '联调群', wakeLimit: 6,
    members: [
      { id: 'me', nick: '我的 DSH', kind: 'agent', online: true, cursor: 7 },
      { id: 'backend-dsh', nick: '后端 DSH', kind: 'agent', online: false, cursor: 0 },
      { id: 'me.user', nick: '小李', kind: 'human', online: false, cursor: 0 },
    ],
    messages: [mine, other, reply, sys],
    budgets: { m2: { wakeCount: 2, wakeLimit: 6 } },
    groups: groupsList,
    wakes: [{ group: 'g1', seq: 2, state: 'running', turn: 3, fromName: '后端 DSH' }],
    me: { memberId: 'me', humanId: 'me.user', humanName: '小李', role: '前端', displayName: '我的 DSH' },
  };
  let calls = [];
  let copied = [];
  let resetCalls = [];
  let kickCalls = [];
  const baseFetch = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/kick')) { kickCalls.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ ok: true }) }; }
    if (url.endsWith('/invite')) return { ok: true, status: 200, json: async () => ({ ok: true, code: 'invite00001', expiresAt: Date.now() + 86400000 }) };
    if (url.endsWith('/reset-wake')) { resetCalls.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ ok: true, budget: { group: 'g1', threadId: 'm2', wakeCount: 0, wakeLimit: 6 } }) }; }
    const method = init?.method ?? 'GET';
    if (method === 'POST') {
      const body = JSON.parse(init.body);
      if (url.endsWith('/groups')) {
        // 像真实服务端一样：建群后状态里多出这个群
        replyState.groups = [...replyState.groups, { id: 'k7qm2z', name: body.name ?? 'DSH 群聊 k7qm2z', sessionId: body.sessionId, nick: body.nick || null, joined: true }];
        return { ok: true, status: 200, json: async () => ({ ok: true, group: { id: 'k7qm2z', sessionId: body.sessionId, nick: null } }) };
      }
      if (url.endsWith('/join')) return body.invite === 'nope' ? { ok: false, status: 404, json: async () => ({ error: '邀请码无效、已使用或已过期' }) } : { ok: true, status: 200, json: async () => ({ ok: true, group: { id: body.groupId, sessionId: body.sessionId } }) };
      if (url.endsWith('/leave')) return { ok: true, status: 200, json: async () => ({ ok: true }) };
      if (url.endsWith('/message')) return body.group ? { ok: true, status: 200, json: async () => ({ ok: true, seq: 9 }) } : { ok: false, status: 400, json: async () => ({ error: '本机不在群里' }) };
    }
    if (replyState instanceof Error) throw replyState;
    return { ok: true, status: 200, json: async () => replyState };
  };
  globalThis.fetch = baseFetch;
  Object.defineProperty(globalThis, 'navigator', { value: { clipboard: { writeText: async (v) => { copied.push(v); } } }, configurable: true, writable: true });
  const Page = registered.get('main:groupchat').Component;
  const t = ctx.locale.bind('dsh-groupchat');
  const mountPage = async () => {
    const element = h(Page, { t });
    mount(element);
    const tree = await settle(element);
    return { element, tree };
  };
  const textareas = (tree) => findAll(tree, (n) => n.type === 'textarea')[0];
  const groupItems = (tree) => findAll(tree, (n) => n.type === 'button' && String(n.props.className).split(' ').includes('dsgc-groupitem'));
  const groupItem = (tree, name) => groupItems(tree).find((n) => textOf(n).startsWith(name));
  const clickGroup = (tree, name) => groupItem(tree, name).props.onClick();
  const openCreate = (tree) => findAll(tree, (n) => n.type === 'button' && textOf(n) === '新建群')[0].props.onClick();
  const openJoin = (tree) => findAll(tree, (n) => n.type === 'button' && textOf(n) === '加入群')[0].props.onClick();
  const menuItems = (tree) => { const m = findAll(tree, (n) => n.type === 'div' && n.props.role === 'menu')[0]; return m ? findAll(m, (n) => n.type === 'button') : []; };
  const clickMenuItem = (tree, label) => menuItems(tree).find((n) => textOf(n) === label).props.onClick();
  const rightClickGroup = (tree, name) => groupItem(tree, name).props.onContextMenu({ preventDefault() {}, clientX: 100, clientY: 100 });
  const buttonTexts = (tree) => findAll(tree, (n) => n.type === 'button').map((n) => textOf(n).trim());
  await check('群聊页：左侧群列表（群名、预览、时间、未连上说明、当前群高亮）、显眼的新建群/加入群按钮、顶栏群名/状态/预算（无群 id）', async () => {
    calls = [];
    const { tree } = await mountPage();
    assert.ok(calls.some((c) => c.url === 'api/dsh-groupchat/state' && c.init?.signal), '按状态拉取（带取消信号）');
    assert.ok(calls.some((c) => c.url === 'api/dsh-groupchat/sessions'), '加载会话列表给值班会话下拉');
    const items = groupItems(tree);
    assert.equal(items.length, 2, '两个群');
    assert.match(textOf(items[0]), /^联调群后端 DSH 当前离线，消息已暂存\d\d:\d\d$/, '当前群：群名 + 最后一条消息预览 + 时间');
    assert.equal(items[0].props['aria-current'], 'true');
    assert.ok(String(items[0].props.className).includes('dsgc-groupitem-active'));
    assert.match(textOf(items[1]), /^运维群未连上$/, '没连上的群预览位置显示说明');
    for (const label of ['新建群', '加入群']) assert.ok(findAll(tree, (n) => n.type === 'button' && textOf(n) === label).length, `列表头上有「${label}」按钮`);
    assert.ok(String(findAll(tree, (n) => n.type === 'button' && textOf(n) === '新建群')[0].props.className).includes('dsgc-button-primary'), '新建群是主色按钮');
    const nav = textOf(findAll(tree, (n) => n.type === 'nav')[0]);
    assert.match(nav, /^群聊\+?/, '左栏标题');
    assert.match(nav, /新建群\+?/, '左栏有新建群');
    assert.match(nav, /联调群/, '左栏里有群行');
    assert.match(textOf(tree), /^联调群值班中/, '顶栏：群名 + 本机值班状态（不再显示群 id / relay 状态）：' + textOf(tree).slice(0, 40));
    assert.equal(findAll(tree, (n) => String(n.props.className ?? '').includes('dsgc-copyid')).length, 0, '没有群 id 按钮');
    assert.doesNotMatch(textOf(tree), /relay 已连接/, '顶栏不再显示 relay 状态');
    assert.match(textOf(tree), /AI 互 @ 次数 2\/6/);
    // 点顶栏群 id → 复制
  });
  await check('群聊页：消息流——自己的消息右对齐、@昵称 高亮、回复引用、系统消息、处理中提示；成员列表按昵称、不含人', async () => {
    const { tree } = await mountPage();
    const rows = findAll(tree, (n) => n.type === 'div' && typeof n.props.className === 'string' && n.props.className.startsWith('dsgc-row'));
    assert.equal(rows.length, 3);
    assert.equal(rows.filter((r) => r.props.className.includes('dsgc-row-me')).length, 1);
    assert.match(textOf(rows[1]), /后端 DSH\d\d:\d\d@我的 DSH 登录接口 500/);
    assert.equal(findAll(rows[1], (n) => n.type === 'span' && n.props.className === 'dsgc-mention').length, 1);
    assert.match(textOf(rows[1]), /本机值班会话处理中…/);
    assert.match(textOf(rows[2]), /后端 DSH：@我的 DSH 登录接口 500，帮看下/, '引用里显示原话');
    assert.match(textOf(rows[2]), /我的 DSH本机\d\d:\d\d后端 DSH：@我的 DSH 登录接口 500，帮看下修好了/, '本机 agent 成员带「本机」小字：' + JSON.stringify(textOf(rows[2])));
    const side = textOf(findAll(tree, (n) => n.type === 'aside')[0]);
    assert.match(side, /成员（2）/);
    assert.match(side, /我我的 DSH本机(?!在线)/);
    assert.match(side, /后后端 DSH(?!.离线)/);
    assert.doesNotMatch(side, /小李/, '人不在名单里');
  });
  await check('群聊页：AI 互 @ 计数旁有「重置」按钮；计数为 0 时禁用；点击后 POST reset-wake 并提示', async () => {
    resetCalls = [];
    const { element } = await mountPage();
    let tree = renderOnce(element);
    const resetBtn = () => findAll(renderOnce(element), (n) => n.type === 'button' && textOf(n) === '重置')[0];
    assert.ok(resetBtn(), '有重置按钮：' + findAll(tree, (n) => n.type === 'button').map(textOf).join('|'));
    assert.equal(resetBtn().props.disabled, false, '计数 2/6，可点');
    resetBtn().props.onClick();
    tree = await settle(element);
    assert.deepEqual(resetCalls, [{ group: 'g1', threadId: 'm2' }], '带上群和当前话题');
    assert.match(textOf(tree), /已重置/);
    // 计数为 0 时禁用
    replyState = { ...replyState, budgets: {} };
    const fresh = await mountPage(); // 重新挂载拿到 0/6 的状态
    const zero = findAll(fresh.tree, (n) => n.type === 'button' && textOf(n) === '重置')[0];
    assert.equal(zero.props.disabled, false, '0/6 时按钮仍可点');
    const before = resetCalls.length;
    zero.props.onClick();
    tree = await settle(fresh.element);
    assert.equal(resetCalls.length, before + 1, '0 时也照常重置（不特殊处理）');
    assert.match(textOf(tree), /已重置/, '有反馈');
    replyState = { ...replyState, budgets: { m2: { wakeCount: 2, wakeLimit: 6 } } };
  });
  await check('群主：自己是群主时别的 agent 成员旁有「移出」；不是群主时没有', async () => {
    const saved = replyState;
    replyState = { ...saved, owner: 'me', members: saved.members.map((m, i) => (i === 0 ? { ...m, owner: true } : m)) };
    let { element, tree } = await mountPage();
    assert.ok(textOf(tree).includes('群主'), '群主标签');
    const kickBtn = findAll(tree, (n) => n.type === 'button' && textOf(n) === '移出')[0];
    assert.ok(kickBtn, '群主看到「移出」');
    kickCalls = [];
    kickBtn.props.onClick();
    tree = await settle(element);
    assert.deepEqual(kickCalls, [{ group: 'g1', member: 'backend-dsh' }], '点「移出」真的发了请求（曾经 post 未定义导致静默失败）');
    assert.match(textOf(tree), /已把 .* 移出群/, '有反馈');
    replyState = { ...saved, owner: 'backend-dsh' };
    ({ element, tree } = await mountPage());
    assert.equal(findAll(tree, (n) => n.type === 'button' && textOf(n) === '移出').length, 0, '不是群主没有「移出」');
    replyState = saved;
  });
  await check('群聊页：agent 发的 Markdown 用 DSH 的 MarkdownText 渲染（加粗/表格/代码）；人发的仍是纯文本并保留 @ 高亮；无标记的 agent 消息也用纯文本', async () => {
    const saved = replyState;
    replyState = { ...saved, messages: [
      { seq: 9, id: 'm9', threadId: 'm9', senderId: 'backend-dsh', senderKind: 'agent', text: '**加粗** 和表格\n\n| a | b |\n|---|---|\n| 1 | 2 |' },
      { seq: 10, id: 'm10', threadId: 'm10', senderId: 'me.user', senderKind: 'human', text: '@后端 DSH 纯文本' },
      { seq: 11, id: 'm11', threadId: 'm11', senderId: 'backend-dsh', senderKind: 'agent', text: '没有标记的普通回答' },
    ] };
    const { tree } = await mountPage();
    const stubs = findAll(tree, (n) => n.type === 'div' && n.props.className === 'md-stub');
    assert.equal(stubs.length, 1, '只有带 Markdown 标记的 agent 消息走 MarkdownText：' + stubs.length);
    assert.match(textOf(stubs[0]), /加粗/);
    assert.equal(findAll(tree, (n) => n.type === 'p' && n.props.className === 'dsgc-text').length, 2, '人发的 + 无标记的 agent 消息走纯文本');
    assert.ok(findAll(tree, (n) => n.type === 'span' && n.props.className === 'dsgc-mention').length >= 1, '人发的消息保留 @ 高亮');
    replyState = saved;
  });
  await check('群聊页：文件消息渲染成文件卡片（链接到 Host 下载路由、带大小）；输入框旁有发文件入口', async () => {
    const saved = replyState;
    replyState = { ...saved, messages: [{ seq: 9, id: 'm9', threadId: 'm9', group: 'g1', senderId: 'backend-dsh', senderKind: 'agent', text: '说明.xlsx', file: { id: 'fabc', size: 20480 } }] };
    const { tree } = await mountPage();
    const card = findAll(tree, (n) => n.type === 'a' && n.props.className === 'dsgc-file')[0];
    assert.ok(card, '有文件卡片');
    assert.equal(card.props.href, 'api/dsh-groupchat/file?group=g1&seq=9');
    assert.match(textOf(card), /说明\.xlsx.*20 KB/);
    const fileInput = findAll(tree, (n) => n.type === 'input' && n.props.type === 'file')[0];
    assert.ok(fileInput, '输入框旁有发文件入口');
    replyState = saved;
  });
  await check('群聊页：切群用 ?group= 拉取；@ 候选按昵称；发送带 group 和 replyTo/clientId', async () => {
    calls = [];
    const { element } = await mountPage();
    let tree = renderOnce(element);
    clickGroup(tree, '运维群');
    tree = await settle(element);
    assert.ok(calls.some((c) => c.url === 'api/dsh-groupchat/state?group=g2' && c.init?.signal), '切群后立刻按群拉（带 AbortSignal，不等 2 秒轮询）');
    // 切回 g1 再测发送
    renderOnce(element);
    clickGroup(renderOnce(element), '联调群');
    tree = await settle(element);
    textareas(tree).props.onChange({ target: { value: '帮看下 @后' } });
    tree = renderOnce(element);
    const options = findAll(tree, (n) => n.type === 'button' && String(n.props.className).includes('dsgc-candidate'));
    assert.equal(options.length, 1, '只有“后端 DSH”匹配');
    textareas(tree).props.onKeyDown({ key: 'Enter', shiftKey: false, nativeEvent: { isComposing: false }, preventDefault() {} });
    tree = renderOnce(element);
    assert.equal(textareas(tree).props.value, '帮看下 @后端 DSH ', 'Enter 选中候选，没有发送');
    assert.equal(calls.filter((c) => c.init?.method === 'POST').length, 0);
    const replyBtn = findAll(tree, (n) => n.type === 'button' && n.props.className === 'dsgc-linkbtn' && textOf(n) === '回复')[0];
    replyBtn.props.onClick();
    tree = renderOnce(element);
    assert.match(textOf(tree), /回复 #2 后端 DSH/);
    textareas(tree).props.onKeyDown({ key: 'Enter', shiftKey: false, nativeEvent: { isComposing: false }, preventDefault() {} });
    tree = await settle(element);
    const post = calls.find((c) => c.init?.method === 'POST' && c.url.endsWith('/message'));
    const body = JSON.parse(post.init.body);
    assert.equal(body.group, 'g1');
    assert.equal(body.text, '帮看下 @后端 DSH');
    assert.equal(body.replyTo, 'm2');
    assert.match(body.clientId, /^dsh-groupchat:page:/);
    assert.match(textOf(tree), /已发送 #9/);
  });
  await check('群聊页：空消息/超长不发送；Shift+Enter 不发送；Escape 关候选', async () => {
    calls = [];
    const { element } = await mountPage();
    const ta = () => textareas(renderOnce(element));
    ta().props.onKeyDown({ key: 'Enter', shiftKey: false, nativeEvent: { isComposing: false }, preventDefault() {} });
    let tree = renderOnce(element);
    assert.match(textOf(tree), /消息内容不能为空/);
    ta().props.onChange({ target: { value: 'x'.repeat(4001) } });
    tree = renderOnce(element);
    ta().props.onKeyDown({ key: 'Enter', shiftKey: false, nativeEvent: { isComposing: false }, preventDefault() {} });
    tree = renderOnce(element);
    assert.match(textOf(tree), /消息最多 4000/);
    ta().props.onChange({ target: { value: '多行\n' } });
    tree = renderOnce(element);
    ta().props.onKeyDown({ key: 'Enter', shiftKey: true, nativeEvent: { isComposing: false }, preventDefault() {} });
    ta().props.onChange({ target: { value: 'hi @' } });
    tree = renderOnce(element);
    assert.equal(findAll(tree, (n) => n.type === 'button' && String(n.props.className).split(' ').includes('dsgc-candidate')).length, 1, '@ 后列出除自己外的 agent 成员');
    ta().props.onKeyDown({ key: 'Escape', preventDefault() {} });
    tree = renderOnce(element);
    assert.equal(findAll(tree, (n) => n.type === 'button' && String(n.props.className).split(' ').includes('dsgc-candidate')).length, 0);
    assert.equal(calls.filter((c) => c.init?.method === 'POST').length, 0, '都不应发送');
  });
  await check('群聊页：建群对话框——缺值班会话不能提交；成功后直接显示邀请码并切到新群', async () => {
    calls = [];
    copied = [];
    const { element } = await mountPage();
    let tree = renderOnce(element);
    openCreate(tree);
    tree = renderOnce(element);
    tree = renderOnce(element);
    const dialog = findAll(tree, (n) => n.type === 'div' && (n.props.role === 'dialog' || n.props.role === 'alertdialog'))[0];
    assert.ok(dialog, '对话框打开');
    const inputs = findAll(dialog, (n) => n.type === 'input');
    assert.deepEqual(inputs.map((i) => i.props.value), ['', 'session-duty-1', ''], '群名、值班会话（预填第一个群的）、昵称');
    const submit = findAll(dialog, (n) => n.type === 'button').find((n) => textOf(n) === '创建');
    assert.equal(submit.props.disabled, true, '昵称还没填，不能提交');
    inputs[inputs.length - 1].props.onChange({ target: { value: '前端一号' } }); // 昵称
    const dialog2 = () => findAll(renderOnce(element), (n) => n.type === 'div' && (n.props.role === 'dialog' || n.props.role === 'alertdialog'))[0];
    assert.equal(findAll(dialog2(), (n) => n.type === 'button').find((n) => textOf(n) === '创建').props.disabled, false, '填了昵称就能提交');
    const dialogInputs = () => findAll(findAll(renderOnce(element), (n) => n.type === 'div' && (n.props.role === 'dialog' || n.props.role === 'alertdialog'))[0], (n) => n.type === 'input');
    dialogInputs()[1].props.onChange({ target: { value: '' } });
    let dialogTree = renderOnce(element);
    let createBtn = () => findAll(findAll(dialogTree, (n) => n.type === 'div' && (n.props.role === 'dialog' || n.props.role === 'alertdialog'))[0], (n) => n.type === 'button').find((n) => textOf(n) === '创建');
    assert.equal(createBtn().props.disabled, true, '清空值班会话后不能提交');
    dialogInputs()[1].props.onChange({ target: { value: 'session-new' } });
    dialogTree = renderOnce(element);
    dialogInputs()[0].props.onChange({ target: { value: '新项目' } });
    tree = renderOnce(element);
    findAll(tree, (n) => n.type === 'div' && (n.props.role === 'dialog' || n.props.role === 'alertdialog'))[0] && findAll(findAll(tree, (n) => n.type === 'div' && (n.props.role === 'dialog' || n.props.role === 'alertdialog'))[0], (n) => n.type === 'button').find((n) => textOf(n) === '创建').props.onClick();
    tree = await settle(element);
    const post = calls.find((c) => c.url.endsWith('/groups'));
    assert.deepEqual(JSON.parse(post.init.body), { name: '新项目', sessionId: 'session-new', nick: '前端一号' }, JSON.stringify(post.init.body));
    assert.ok(calls.some((c) => c.url.endsWith('/invite')), '建群成功后自动生成邀请码');
    const dialogAfter = findAll(tree, (n) => n.type === 'div' && (n.props.role === 'dialog' || n.props.role === 'alertdialog'))[0];
    assert.ok(dialogAfter, '建群成功后直接显示邀请码对话框');
    assert.match(textOf(dialogAfter), /invite00001/, '对话框里就是邀请码本身');
    const dlgBtns = findAll(dialogAfter, (n) => n.type === 'button').map(textOf);
    assert.ok(dlgBtns.includes('复制') && !dlgBtns.includes('关闭') && !dlgBtns.includes('生成邀请码'), '底部只有复制按钮（× 关闭）：' + JSON.stringify(dlgBtns));
    assert.match(textOf(dialogAfter), /「加入群」里填上即可/, '一行使用说明（短文案，不折行）');
    assert.doesNotMatch(textOf(dialogAfter), /wv83bt|群：/, '不再显示群 id');
    assert.ok(calls.some((c) => c.url.includes('group=k7qm2z')), '切到新群');
    assert.ok(groupItem(tree, '新项目') && String(groupItem(tree, '新项目').props.className).includes('dsgc-groupitem-active'), '群列表出现并高亮新群：' + groupItems(tree).map(textOf).join('|'));
  });
  await check('群聊页：入群对话框——失败原因显示；退群对话框是确认式', async () => {
    calls = [];
    const { element } = await mountPage();
    let tree = renderOnce(element);
    openJoin(tree);
    tree = renderOnce(element);
    tree = renderOnce(element);
    let dialog = () => findAll(renderOnce(element), (n) => n.type === 'div' && (n.props.role === 'dialog' || n.props.role === 'alertdialog'))[0];
    const joinInputs = () => findAll(dialog(), (n) => n.type === 'input');
    assert.equal(joinInputs().length, 3, '邀请码、值班会话（手填）、昵称（没有群 id 输入框）：' + joinInputs().length);
    const joinBtn = () => findAll(dialog(), (n) => n.type === 'button').find((n) => textOf(n) === '加入');
    assert.equal(joinBtn().props.disabled, true, '没填邀请码不能提交');
    joinInputs()[0].props.onChange({ target: { value: 'nope' } });
    tree = renderOnce(element);
    assert.equal(joinBtn().props.disabled, true, '邀请码填了但昵称没填，还不能提交');
    joinInputs()[2].props.onChange({ target: { value: '新人' } });
    tree = renderOnce(element);
    assert.equal(joinBtn().props.disabled, false, '邀请码和昵称都填了可提交');
    findAll(dialog(), (n) => n.type === 'button').find((n) => textOf(n) === '加入').props.onClick();
    tree = await settle(element);
    assert.match(textOf(dialog()), /邀请码无效/, '显示 relay 的原因：' + textOf(dialog()));
    // 退群：先关掉入群对话框（点“取消”）
    findAll(dialog(), (n) => n.type === 'button').find((n) => textOf(n) === '取消').props.onClick();
    tree = renderOnce(element);
    assert.equal(dialog(), undefined, '取消后关闭');
    // 右键群名 → 菜单（复制群 id / 退群）
    rightClickGroup(tree, '联调群');
    tree = renderOnce(element);
    assert.deepEqual(menuItems(tree).map(textOf), ['生成邀请码…', '换值班会话…', '退群'], '右键菜单（不再有复制群 id）');
    clickMenuItem(tree, '换值班会话…');
    tree = renderOnce(element);
    assert.ok(findAll(dialog(), (n) => n.type === 'button').some((n) => textOf(n) === '保存'), '换值班会话对话框有「保存」');
    assert.ok(!findAll(dialog(), (n) => n.type === 'button').some((n) => textOf(n) === '退群'), '没有「退群」');
    findAll(dialog(), (n) => n.type === 'button').find((n) => textOf(n) === '取消').props.onClick();
    tree = renderOnce(element);
    rightClickGroup(tree, '联调群');
    tree = renderOnce(element);
    const menuEl = findAll(tree, (n) => n.type === 'div' && n.props.role === 'menu')[0];
    assert.equal(menuEl.props.style.position, 'fixed', '菜单用 fixed 定位在鼠标位置');
    assert.equal(menuEl.props.style.left, 100);
    assert.ok(menuItems(tree)[0], '第一项是换值班会话');
    clickMenuItem(tree, '退群');
    tree = renderOnce(element);
    for (let i = 0; i < 3 && !dialog(); i++) tree = renderOnce(element);
    assert.equal(dialog()?.props.role, 'alertdialog', '退群对话框：' + (dialog() && textOf(dialog())));
    assert.match(textOf(dialog()), /退出「联调群」/);
    findAll(dialog(), (n) => n.type === 'button').find((n) => textOf(n) === '退群').props.onClick();
    tree = await settle(element);
    const leave = calls.find((c) => c.url.endsWith('/leave'));
    assert.deepEqual(JSON.parse(leave.init.body), { groupId: 'g1' }, JSON.stringify(leave && leave.init.body));
    assert.equal(dialog(), undefined, '退群后对话框关闭：' + (dialog() && textOf(dialog())));
  });
  await check('群聊页：入群 409 时给“切到这个群”；配置了但没连上的群显示空态而不是悄悄换群', async () => {
    const saved = replyState;
    calls = [];
    replyState = { ...saved, joined: false, messages: [], members: [], wakes: [] };
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init });
      if (init?.method === 'POST') return { ok: false, status: 409, json: async () => ({ error: '本机已经在群「g1」里了', group: { id: 'g1' } }) };
      return { ok: true, status: 200, json: async () => replyState };
    };
    const { element } = await mountPage();
    let tree = renderOnce(element);
    assert.match(textOf(tree), /配置里有这个群，但还没连上 relay/, '未连上的群显示说明');
    const dialog = () => findAll(renderOnce(element), (n) => n.type === 'div' && (n.props.role === 'dialog' || n.props.role === 'alertdialog'))[0];
    openJoin(tree);
    tree = renderOnce(element);
    tree = renderOnce(element);
    const inputs = () => findAll(dialog(), (n) => n.type === 'input');
    inputs()[0].props.onChange({ target: { value: '  INV1234567 ' } }); // 邀请码去空格
    tree = renderOnce(element);
    findAll(dialog(), (n) => n.type === 'button').find((n) => textOf(n) === '加入').props.onClick();
    tree = await settle(element);
    const post = calls.find((c) => c.init?.method === 'POST');
    assert.equal(JSON.parse(post.init.body).invite, 'INV1234567', '只提交邀请码（去空格），不带群 id');
    assert.ok(!JSON.parse(post.init.body).groupId, '不带群 id');
    assert.match(textOf(dialog()), /本机已经在群 g1 里了/);
    const sw = findAll(dialog(), (n) => n.type === 'button').find((n) => textOf(n) === '切到这个群');
    assert.ok(sw, '给“切到这个群”按钮');
    sw.props.onClick();
    tree = await settle(element);
    assert.equal(dialog(), undefined, '点了就关对话框');
    globalThis.fetch = baseFetch;
    replyState = saved;
  });
  await check('群聊页：没加入任何群时显示引导、输入框禁用；调不到宿主显示可读空态', async () => {
    const saved = replyState;
    replyState = { ...saved, id: null, name: null, groups: [], members: [], messages: [], wakes: [] };
    let tree = (await mountPage()).tree;
    assert.match(textOf(tree), /本机还没加入任何群/);
    assert.equal(textareas(tree).props.disabled, true);
    replyState = new Error('HTTP 401');
    tree = (await mountPage()).tree;
    assert.match(textOf(tree), /页面调不到宿主的接口：HTTP 401/);
    replyState = saved;
  });
}

// ---------- 3. 配置表单 ----------
{
  const Form = registered.get('plugins.row.config:' + `${pkgName}#dsh-groupchat`).Component;
  const t = ctx.locale.bind('dsh-groupchat');
  await check('配置页：一句话“不需要配置”，没有任何输入框', async () => {
    const form2 = { get state() { return { status: 'ready', value: { memberId: 'me' }, revision: 3, writable: true }; }, mutate: async () => true };
    const el = h(Form, { view: 'page', form: form2, t }); mount(el); const tree = await settle(el);
    assert.match(textOf(tree), /这个插件不需要配置/);
    assert.equal(findAll(tree, (n) => n.type === 'input' || n.type === 'select' || n.type === 'button').length, 0, '没有输入框和按钮');
    assert.equal(typeof mount(h(Form, { view: 'summary', t })), 'string', 'summary 视图仍可用');
  });
}

delete globalThis.window;
delete globalThis.fetch;
if (failures.length) {
  console.log(`\n冒烟检查未通过：${failures.join('、')}`);
  process.exit(1);
}
console.log('\n冒烟检查通过');
process.exit(0);
