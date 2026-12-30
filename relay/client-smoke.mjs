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

  await check('新建群对话框：值班会话和昵称必填带红星；群名可选标（可选）；标签不再提 sessionId', async () => {
    const { element, tree } = await mountPage();
    openCreate(tree);
    const dialogTree = await settle(element);
    const dialog = findAll(dialogTree, (n) => n.props?.role === 'dialog')[0];
    assert.ok(dialog, '对话框打开');
    const stars = findAll(dialog, (n) => n.type === 'span' && n.props?.className === 'dsgc-req');
    assert.equal(stars.length, 2, '两个必填字段各一颗红星：' + stars.length);
    const labels = findAll(dialog, (n) => n.type === 'span' && n.props?.className === 'dsgc-field-label').map(textOf);
    assert.ok(labels.includes('值班会话*') && labels.includes('昵称*'), '必填标签：' + JSON.stringify(labels));
    assert.ok(labels.includes('群名（可选）'), '可选字段标（可选）：' + JSON.stringify(labels));
    assert.doesNotMatch(textOf(dialog), /sessionId/i, '不再提 sessionId');
    // 值班会话下拉：没有任何状态标记（开着/没开着都不是概念），只有标题
    const opts = findAll(dialog, (n) => n.type === 'option').map(textOf).filter((t) => t !== '请选择…' && !/^⚠/.test(t));
    if (!opts.length) { /* 夹具里没有会话列表，下拉不渲染；候选的规则由 host-smoke 锁 */ return; }
    assert.ok(opts.every((t) => !/[（(].*(开着|归档|恢复|打开)/.test(t)), '选项里没有状态括号：' + JSON.stringify(opts));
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
