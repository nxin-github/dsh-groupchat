/**
 * dsh-groupchat Host 半用的 relay 客户端（relay v3，多群）。
 *
 * 这里不 import 任何 DSH 的包，所以可以在 DSH 之外用 node --test 直接对着真实 relay 测。
 * （index.js 负责把它接到 DSH 的工具、提示词和页面路由上。）
 *
 * 职责：
 *   - 登记 agent 成员 + "人"成员（<成员 id>.user，归属到 agent），并加入本机配置的每个群（按群昵称）
 *   - SSE 事件流：自动重连、指数退避；连接时 relay 按每群各自的游标重放；本地按群缓存最近消息
 *   - 收到 ping 立刻回 pong（应用层心跳，中间有隧道时 relay 靠它感知断线）
 *   - 按群发消息 / 读消息 / ack；建群、入群、退群
 *
 * relay 接口见 docs/dsh-groupchat/多群方案.md 第 3 节。
 */

import { randomUUID } from 'node:crypto';

export const MAX_CACHED_MESSAGES = 200; // 每个群最多缓存这么多条
export const MAX_TEXT_LENGTH = 4000;
export const MAX_READ_LIMIT = 100;
export const DEFAULT_READ_LIMIT = 30;
/** SSE 空闲多久算断了（relay 每 3 秒 ping 一次） */
export const IDLE_TIMEOUT_MS = 60_000;
/** 普通 HTTP 请求的超时 */
export const FILE_TIMEOUT_MS = 120_000; // 文件上传/下载给 2 分钟
const REQUEST_TIMEOUT_MS = 10_000;
const BASE_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 30_000;

/** 与 relay 交互失败的统一错误：status 是 relay 的 HTTP 状态码，0 表示网络层失败。 */
export class RelayError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = 'RelayError';
    this.status = status;
  }
}

/** 把 relay 的错误响应翻成一句中文；不含令牌。 */
export function describeRelayError(status, data) {
  const detail = data && typeof data.error === 'string' ? data.error : '';
  if (status === 401) return 'relay 拒绝了群令牌（401）：请核对插件配置里的 token 和 relay 启动时的 TOKEN';
  if (status === 404) return `relay 说找不到（404）：${detail}`;
  if (status === 410) return `relay 版本不匹配（410）：${detail}`;
  if (status === 400) return `relay 拒绝了请求（400）：${detail}`;
  if (status === 0) return detail;
  return `relay 返回 ${status}：${detail}`;
}

function failureReason(err) {
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return '超时';
  return err?.cause?.code ?? err?.message ?? String(err);
}

/** 可被 signal 提前结束的 sleep。 */
export function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    timer.unref?.();
    function done() {
      signal?.removeEventListener('abort', done);
      resolve();
    }
    if (signal) signal.addEventListener('abort', done, { once: true });
  });
}

const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}…（共 ${text.length} 字，已截断）` : text);

/**
 * 本机“人”成员的 id：每台 DSH 实例一个（`<成员 id>.user`），这样两台机器上的人不会共用同一个 id、
 * 页面才能分清“我发的”和“对方的人发的”。
 */

/**
 * 本机“人”成员的 id：每台 DSH 实例一个（`<成员 id>.user`），这样两台机器上的人不会共用同一个 id、
 * 页面才能分清“我发的”和“对方的人发的”。
 */
export function humanMemberId(memberId) {
  return `${memberId}.user`;
}

/**
 * 建 relay 客户端。
 * @param {object} options
 * @param {string} options.relayUrl 如 http://127.0.0.1:4321
 * @param {string} options.token 群令牌
 * @param {string} options.memberId 本机 agent 成员 id
 * @param {string} options.displayName 默认昵称
 * @param {string} [options.humanName] 页面里“我”的显示名
 * @param {{id: string, nick?: string}[]} [options.groups] 本机加入的群（id + 可选昵称）；入群在每次连接时做（幂等）
 * @param {(level: string, ...args: unknown[]) => void} [options.log]
 * @param {(wake: object) => void} [options.onWake] 收到 wake 事件时的回调
 * @param {typeof fetch} [options.fetchImpl] 默认 globalThis.fetch
 * @param {number} [options.baseBackoffMs] 重连退避的起始毫秒数（测试用）
 * @param {number} [options.idleTimeoutMs] SSE 空闲超时（测试用）
 */
export function createRelayClient(options) {
  const { relayUrl, token, memberId, displayName, humanName, groups = [] } = options;
  const installKey = typeof options.installKey === 'string' ? options.installKey : '';
  // 端到端加密钩子（由 Host 提供；没有就按明文工作，兼容老版本）
  /** 连上/重连上 relay 时回调：Host 借此把值班状态重新对账一次 */
  const onConnected = typeof options.onConnected === 'function' ? options.onConnected : () => {};
  const enc = {
    /** 加密正文 → { text, keyId }；没有群密钥返回 null（发明文） */
    encryptFor: options.encryptFor ?? (() => null),
    /** 解密一条消息正文；解不开返回 null（显示占位） */
    decryptFrom: options.decryptFrom ?? (() => null),
    /** 收到群密钥信封（入群 / 换钥）→ Host 解开并保存 */
    onKeyEnvelope: options.onKeyEnvelope ?? (() => {}),
    /** 用邀请码包群密钥 → 信封；没有密钥返回 null */
    wrapForInvite: options.wrapForInvite ?? (() => null),
    /** 每次登记现取身份公钥（老身份的密钥对是异步生成的，建连时可能还没有） */
    readPubKey: () => { const v = options.pubKey; return typeof v === 'function' ? v() : (v ?? null); },
    /** 把消息里的文件下载解密到本地，返回本地路径（没有就 null） */
    ensureFile: options.ensureFile ?? null,
  };
  const INVITE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
  const randomInvite = () => Array.from({ length: 10 }, () => INVITE_ALPHABET[Math.floor(Math.random() * INVITE_ALPHABET.length)]).join('');
  /** 在群里按昵称找 @ 了谁（和 relay 的明文规则一致：最长优先、排除自己、只认 agent） */
  function localMentions(group, text) {
    const b = bucket(group);
    const cands = [...b.members.values()].filter((m) => m.id !== memberId && m.kind !== 'human' && m.nick).sort((x, y) => y.nick.length - x.nick.length);
    const hits = [];
    for (const m of cands) if (text.includes(`@${m.nick}`) && !hits.includes(m.id)) hits.push(m.id);
    return hits;
  }
  const UNDECIPHERED = '[加密消息：还没有这个群的密钥]';
  /** 解一条密文 → 明文消息；解不开返回 null（WebCrypto 是异步的） */
  async function decipher(group, message) {
    if (!message?.enc) return message;
    try {
      const plain = await enc.decryptFrom(group, message);
      return typeof plain === 'string' ? { ...message, enc: false, text: plain } : null;
    } catch (err) {
      log?.('warn', `dsh-groupchat: 解密失败（${group} #${message.seq}）：${err?.message ?? err}`);
      return null;
    }
  }
  /** 拿到密钥后把缓存里的占位消息重新解一遍 */
  async function redecipher(group) {
    const b = bucket(group);
    const raw = b.rawMessages ?? [];
    let changed = false;
    for (let i = 0; i < b.messages.length; i++) {
      const m = b.messages[i];
      if (!m.undeciphered) continue;
      const src = raw.find((r) => r.seq === m.seq);
      const plain = src ? await decipher(group, src) : null;
      if (plain) { b.messages[i] = plain; changed = true; }
    }
    if (changed) emitChange();
  }
  /** 向 relay 取自己的群密钥信封（入群后 / 换钥后 / 遇到解不开的消息） */
  async function fetchKeyEnvelope(group, signal) {
    try {
      const view = await request('GET', `/api/groups/${encodeURIComponent(group)}/key?memberId=${encodeURIComponent(memberId)}`, undefined, signal);
      if (view?.envelope) { await enc.onKeyEnvelope(group, view); await redecipher(group); return true; }
    } catch (err) {
      log?.('warn', `dsh-groupchat: 取群密钥失败（${group}）：${err?.message ?? err}`);
    }
    return false;
  }
  const log = options.log ?? (() => {});
  const onMemberKey = options.onMemberKey ?? null;
  const onKicked = options.onKicked ?? null;
  const onWake = options.onWake ?? ((wake) => log('info', `dsh-groupchat: 收到 wake #${wake?.group}/${wake?.seq}，未处理，不 ack`));
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const baseBackoffMs = options.baseBackoffMs ?? BASE_BACKOFF_MS;
  const idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
  const base = String(relayUrl).replace(/\/+$/, '');
  const headers = token ? { authorization: `Bearer ${token}` } : {}; // 开放模式（无令牌）不带

  /** 一个群的本地缓存 */
  const emptyBucket = () => ({ name: null, wakeLimit: 6, members: new Map(), messages: [], cacheSeq: 0, budgets: new Map() });
  const state = {
    /** 'connecting'（首次）| 'connected' | 'reconnecting' */
    status: 'connecting',
    error: null,
    /** groupId -> bucket */
    groups: new Map(),
    /** relay 报告的（hello 里的）本机所在群 */
    joined: new Set(),
    pendingWakes: 0,
  };
  const changeListeners = new Set();
  /** 每个 fetch 完成后变一下，让快照能区分 */
  let generation = 0;

  const emitChange = () => {
    generation += 1;
    for (const listener of changeListeners) {
      try {
        listener();
      } catch {
        // 监听器出错不影响客户端
      }
    }
  };
  const bucket = (groupId) => {
    let b = state.groups.get(groupId);
    if (!b) {
      b = emptyBucket();
      state.groups.set(groupId, b);
    }
    return b;
  };
  const setStatus = (status, error = null) => {
    state.status = status;
    state.error = error;
    emitChange();
  };

  // ---------- HTTP ----------

  async function request(method, path, body, signal) {
    let response;
    try {
      response = await fetchImpl(base + path, {
        method,
        headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new RelayError(`relay 不可达（${base}）：${failureReason(err)}`, 0);
    }
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!response.ok) throw new RelayError(describeRelayError(response.status, data), response.status);
    return data;
  }

  /** 二进制请求：上传（body 为 Uint8Array，JSON 响应）或下载（返回 Uint8Array）。 */
  async function requestBytes(method, path, { body, signal, expectJson = false } = {}) {
    let response;
    try {
      response = await fetchImpl(base + path, {
        method,
        headers: { ...headers, ...(body ? { 'content-type': 'application/octet-stream' } : {}) },
        body,
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(FILE_TIMEOUT_MS)]) : AbortSignal.timeout(FILE_TIMEOUT_MS),
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new RelayError(`relay 不可达（${base}）：${failureReason(err)}`, 0);
    }
    if (!response.ok) {
      let data = null;
      try { data = await response.json(); } catch {}
      throw new RelayError(describeRelayError(response.status, data), response.status);
    }
    if (expectJson) return response.json();
    return new Uint8Array(await response.arrayBuffer());
  }

  /**
   * 登记 agent 成员 + 人成员（人归属到 agent，会自动跟着入群）。
   * agent 成员登记失败会抛出（连接循环据此退避重试）；人成员登记失败只记日志，不拖垮连接——
   * 这种情况下页面发消息会报“发送者未登记”，直到问题解决。
   */
  let key = options.memberKey ?? ''; // 成员密钥（特权操作用）

  async function registerMembers(signal) {
    const reg = await request('POST', '/api/members', { id: memberId, name: displayName, kind: 'agent', ...(installKey ? { installKey } : {}), ...(key ? { key } : {}), ...(() => { const pk = enc.readPubKey(); return pk ? { pubKey: pk } : {}; })() }, signal);
    if (typeof reg?.key === 'string' && reg.key) {
      key = reg.key; // 只在首次登记时发一次，交给 Host 存进配置
      onMemberKey?.(reg.key);
    }
    try {
      await request('POST', '/api/members', { id: humanMemberId(memberId), name: humanName, kind: 'human', owner: memberId }, signal);
    } catch (err) {
      log('warn', `dsh-groupchat: 登记人成员失败（${err?.message ?? err}）；页面发消息会失败，agent 侧不受影响`);
    }
  }

  /**
   * 加入本机配置里的每个群（幂等：已在群里就是更新昵称）。不认识的群 id 只记日志。
   * @returns {Promise<string[]>} 加入成功的群 id
   */
  async function joinConfiguredGroups(signal) {
    const ok = [];
    for (const g of groups) {
      try {
        // 昵称是按群设的：有就同步给 relay，没有就让 relay 沿用这个群原来的名字
        await request('POST', `/api/groups/${encodeURIComponent(g.id)}/members`, { memberId, ...(g.nick ? { nick: g.nick } : {}), ...(g.about ? { about: g.about } : {}), ...(installKey ? { installKey } : {}) }, signal);
        state.joined.add(g.id);
        ok.push(g.id);
      } catch (err) {
        log('warn', `dsh-groupchat: 加入群 ${g.id} 失败（${err?.message ?? err}）${err?.status === 404 ? '：relay 上没有这个群，请先建群或核对群 id' : ''}`);
      }
    }
    return ok;
  }

  function applyGroupView(view) {
    if (!view || typeof view.id !== 'string') return;
    const b = bucket(view.id);
    b.name = view.name ?? b.name;
    b.wakeLimit = view.wakeLimit ?? b.wakeLimit;
    b.owner = view.owner ?? b.owner ?? null;
    const next = new Map();
    for (const member of Array.isArray(view.members) ? view.members : []) if (member && typeof member.id === 'string') next.set(member.id, { ...member });
    b.members = next;
    emitChange();
  }

  /** 拉全部群的视图（成员表、昵称、在线），更新本地缓存。 */
  async function refreshGroups(signal) {
    const view = await request('GET', `/api/groups?memberId=${encodeURIComponent(memberId)}`, undefined, signal); // 只列自己加入的群
    for (const g of Array.isArray(view?.groups) ? view.groups : []) applyGroupView(g);
    return view?.groups ?? [];
  }

  /** 拉一个群的视图。 */
  async function refreshGroup(groupId, signal) {
    const view = await request('GET', `/api/groups/${encodeURIComponent(groupId)}`, undefined, signal);
    applyGroupView(view);
    return view;
  }

  function applyMember(patch) {
    if (!patch || typeof patch.id !== 'string' || typeof patch.group !== 'string') return;
    const b = state.groups.get(patch.group);
    if (!b || !b.members.has(patch.id)) {
      // 别的成员刚入群（relay 入群不广播成员表），重新拉一次
      void refreshGroups().catch(() => {});
      return;
    }
    const current = b.members.get(patch.id);
    b.members.set(patch.id, {
      ...current,
      ...(typeof patch.online === 'boolean' ? { online: patch.online } : {}),
      ...(Number.isSafeInteger(patch.cursor) ? { cursor: patch.cursor } : {}),
    });
    emitChange();
  }

  // ---------- 消息 ----------

  /**
   * 往某个群发一条消息（agent 和人共用这一条路径，只是 senderId 不同）。
   */
  async function postMessage({ group, senderId, text, replyTo = null, clientId = null, signal, file = null }) {
    if (!group) throw new RelayError('发消息要指定群');
    const clean = typeof text === 'string' ? text.trim() : '';
    if (!clean && !file) throw new RelayError('消息内容不能为空');
    if (clean.length > MAX_TEXT_LENGTH) throw new RelayError(`消息最多 ${MAX_TEXT_LENGTH} 个字符（现在 ${clean.length} 个）`);
    const sealed = await enc.encryptFor(group, clean);
    return request('POST', '/api/messages', sealed
      ? { group, senderId, text: sealed.text, enc: true, keyId: sealed.keyId, mentions: localMentions(group, clean), replyTo: replyTo || null, clientId: clientId || randomUUID(), ...(file ? { file } : {}) }
      : { group, senderId, text: clean, replyTo: replyTo || null, clientId: clientId || randomUUID(), ...(file ? { file } : {}) }, signal);
  }

  /** 向 relay 确认：这条 wake 已交给值班会话。 */
  async function ack(group, seq, signal) {
    return request('POST', `/api/groups/${encodeURIComponent(group)}/members/${encodeURIComponent(memberId)}/ack`, { seq }, signal);
  }

  /** 凭邀请码入群（不用群 id）。 */
  async function joinByInvite({ invite, nick } = {}, signal) {
    const view = await request('POST', '/api/invites/join', { memberId, ...(nick ? { nick } : {}), invite, ...(installKey ? { installKey } : {}) }, signal);
    state.joined.add(view.groupId);
    applyGroupView(view.group ?? view);
    if (view.keyEnvelope) await enc.onKeyEnvelope(view.groupId, view.keyEnvelope, invite);
    return { groupId: view.groupId, group: view.group ?? view };
  }

  /** 生成一次性邀请码（只有群里的人能生成；默认 24 小时过期）。 */
  async function createInvite(groupId, { ttlMs } = {}, signal) {
    const code = randomInvite();
    const { hashInvite } = await import('./crypto.js');
    const envelope = await enc.wrapForInvite(groupId, code);
    const view = await request('POST', `/api/groups/${encodeURIComponent(groupId)}/invites`, { memberId, ...(ttlMs ? { ttlMs } : {}), codeHash: await hashInvite(code), ...(envelope ? { envelope } : {}) }, signal);
    return { code, expiresAt: view.expiresAt };
  }
  /** 列出这个群还没用掉的邀请码。 */
  async function listInvites(groupId, signal) {
    const view = await request('GET', `/api/groups/${encodeURIComponent(groupId)}/invites?memberId=${encodeURIComponent(memberId)}`, undefined, signal);
    return Array.isArray(view?.invites) ? view.invites : [];
  }
  /** 作废一个邀请码。 */
  async function revokeInvite(groupId, code, signal) {
    return request('DELETE', `/api/groups/${encodeURIComponent(groupId)}/invites/${encodeURIComponent(code)}`, { memberId }, signal);
  }

  /** 上报“这个群的值班会话开着/没开”（群里看到的在线 = 连着且在值班）。 */
  async function setDutyLive(group, live, signal) {
    return request('POST', `/api/groups/${encodeURIComponent(group)}/members/${encodeURIComponent(memberId)}/duty`, { live: !!live }, signal);
  }

  /** 上传已加密的文件密文，返回 { id, size }。 */
  async function uploadFile(group, bytes, signal) {
    return requestBytes('POST', `/api/groups/${encodeURIComponent(group)}/files?memberId=${encodeURIComponent(memberId)}`, { body: bytes, signal, expectJson: true });
  }

  /** 下载文件密文（只有群成员能下）。 */
  async function downloadFile(id, signal) {
    return requestBytes('GET', `/api/files/${encodeURIComponent(id)}?memberId=${encodeURIComponent(memberId)}`, { signal });
  }

  /** 发一条“文件消息”：正文是文件名（有群密钥时加密），file 指向刚上传的密文。 */
  async function sendFile({ group, senderId, name, fileId, size, keyId, replyTo = null, signal }) {
    return postMessage({ group, senderId, text: name ?? 'file', replyTo, file: { id: fileId, ...(Number.isSafeInteger(size) ? { size } : {}), ...(Number.isSafeInteger(keyId) ? { keyId } : {}) }, signal });
  }

  /** 群主看 relay 上当前的密钥信封状态（对账用）。 */
  async function keyEnvelopeState(group, signal) {
    const view = await request('GET', `/api/groups/${encodeURIComponent(group)}/keys?memberId=${encodeURIComponent(memberId)}`, undefined, signal);
    return view?.state ?? null;
  }

  /** 群主换钥后分发：给每个留下的成员发用它公钥包好的新密钥信封。 */
  async function setKeyEnvelopes(group, { keyId, envelopes } = {}, signal) {
    return request('POST', `/api/groups/${encodeURIComponent(group)}/keys`, { owner: memberId, key, keyId, envelopes }, signal); // 密钥由 relay-client 自己带上，Host 不碰
  }

  /** 群主移出别人（relay 校验群主 + 密钥）。 */
  async function kick(group, target, signal) {
    return request('DELETE', `/api/groups/${encodeURIComponent(group)}/members/${encodeURIComponent(target)}`, { owner: memberId, key }, signal);
  }
  /** 把某个线程的 AI 互 @ 计数清零（人点的“重置”）。 */
  async function resetWakeCount(group, threadId, signal) {
    if (!group || !threadId) throw new RelayError('重置要指定群和话题');
    return request('POST', `/api/groups/${encodeURIComponent(group)}/threads/${encodeURIComponent(threadId)}/reset`, {}, signal);
  }

  /** 建群。不传 id 由 relay 自动生成；建群者（本机 agent 成员）自动入群。 */
  async function createGroup({ name, id, nick } = {}, signal) {
    const view = await request('POST', '/api/groups', { ...(name !== undefined ? { name } : {}), ...(id ? { id } : {}), memberId, ...(nick ? { nick } : {}) }, signal);
    applyGroupView(view.group ?? view);
    return view.group ?? view;
  }

  /** 入群（已在群里就是改昵称）。 */
  async function joinGroup(groupId, { nick, invite } = {}, signal) {
    const view = await request('POST', `/api/groups/${encodeURIComponent(groupId)}/members`, { memberId, ...(nick ? { nick } : {}), ...(invite ? { invite } : {}), ...(installKey ? { installKey } : {}) }, signal);
    state.joined.add(groupId);
    applyGroupView(view.group ?? view);
    return view.group ?? view;
  }

  async function leaveGroup(groupId, signal) {
    return request('DELETE', `/api/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(memberId)}`, undefined, signal);
  }

  function cacheMessage(message) {
    if (!message || !Number.isSafeInteger(message.seq) || message.seq < 1 || typeof message.group !== 'string') return;
    const b = bucket(message.group);
    b.rawMessages ??= [];
    const rindex = b.rawMessages.findIndex((m) => m.seq === message.seq);
    if (rindex >= 0) b.rawMessages[rindex] = message; else b.rawMessages.push(message);
    if (b.rawMessages.length > MAX_CACHED_MESSAGES) b.rawMessages.splice(0, b.rawMessages.length - MAX_CACHED_MESSAGES);
    const put = (m) => { const index = b.messages.findIndex((x) => x.seq === m.seq); if (index >= 0) b.messages[index] = m; else b.messages.push(m); };
    if (!message.enc) put(message);
    else {
      if (!b.messages.some((m) => m.seq === message.seq && !m.undeciphered)) put({ ...message, undeciphered: true, text: UNDECIPHERED });
      const job = decipher(message.group, message).then(async (plain) => {
        if (plain) {
          if (plain.file && enc.ensureFile) { try { plain.localPath = await enc.ensureFile(message.group, plain); } catch (err) { log?.('warn', `dsh-groupchat: 文件落地失败（${message.group} #${plain.seq}）：${err?.message ?? err}`); } }
          put(plain);
        } else void fetchKeyEnvelope(message.group);
      });
      (b.pending ??= []).push(job);
    }
    b.messages.sort((x, y) => x.seq - y.seq);
    if (b.messages.length > MAX_CACHED_MESSAGES) b.messages.splice(0, b.messages.length - MAX_CACHED_MESSAGES);
    b.cacheSeq = Math.max(b.cacheSeq, message.seq);
    // 发送者不在本地成员表里（新成员）→ 重新拉一次，让工具和页面能看到它的名字
    if (!message.system && typeof message.senderId === 'string' && !b.members.has(message.senderId)) {
      void refreshGroups().catch(() => {});
    }
    emitChange();
  }

  /**
   * 读某个群的一段消息：seq 大于 after 的，最多 limit 条。after 省略时取最近的一段。
   */
  /** 等这个群正在进行的解密完成（工具读消息前调用，避免读到占位）。 */
  async function whenDeciphered(group) {
    const b = bucket(group);
    while (b.pending?.length) await Promise.all(b.pending.splice(0));
  }
  async function readMessages(group, { after, limit, includeSystem = false, signal } = {}) {
    if (!group) throw new RelayError('读消息要指定群');
    const count = limit ?? DEFAULT_READ_LIMIT;
    if (!Number.isSafeInteger(count) || count < 1 || count > MAX_READ_LIMIT) throw new RelayError(`limit 必须是 1–${MAX_READ_LIMIT} 的整数`);
    if (after !== undefined && (!Number.isSafeInteger(after) || after < 0)) throw new RelayError('after 必须是非负整数（消息的 seq）');
    let from = after;
    if (from === undefined) {
      const b = bucket(group);
      from = Math.max(0, (b.messages.at(-1)?.seq ?? 0) - 500);
      if (!b.messages.length) {
        await refreshGroups(signal);
        from = 0;
      }
    }
    const result = await request('GET', `/api/groups/${encodeURIComponent(group)}/messages?after=${from}&limit=500`, undefined, signal);
    while (bucket(group).pending?.length) await Promise.all(bucket(group).pending.splice(0));
    const all = Array.isArray(result?.messages) ? result.messages : [];
    for (const message of all) cacheMessage(message);
    // 解密是异步的：等本批都解完再从缓存里取（缓存里是明文）
    await whenDeciphered(group);
    const decrypted = bucket(group).messages.filter((m) => m.seq > (from ?? 0));
    const picked = (includeSystem ? decrypted : decrypted.filter((m) => !m.system)).slice(-count);
    return { messages: picked, lastSeq: Number(result?.lastSeq) || 0 };
  }

  // ---------- SSE ----------

  function dispatch(name, data) {
    switch (name) {
      case 'hello':
        for (const g of Array.isArray(data?.groups) ? data.groups : []) {
          state.joined.add(g.id);
          bucket(g.id).name = g.name ?? bucket(g.id).name;
        }
        emitChange();
        onConnected(); // relay 侧的在线/值班状态在重连后是空的，让 Host 重新上报
        break;
      case 'ping':
        // 应用层心跳：立刻回 pong，证明这条连接还活着
        void request('POST', `/api/members/${encodeURIComponent(memberId)}/pong`, {}).catch(() => {});
        break;
      case 'message':
        cacheMessage(data);
        break;
      case 'rekey':
        if (typeof data?.group === 'string') void fetchKeyEnvelope(data.group);
        break;
      case 'member':
        if (data?.kicked && data.id === memberId) onKicked?.(data.group);
        if (data?.removed && data.id !== memberId) {
          bucket(data.group).members.delete(data.id);
          emitChange();
          break;
        }
        applyMember(data);
        break;
      case 'budget':
        if (data && typeof data.group === 'string' && typeof data.threadId === 'string') {
          bucket(data.group).budgets.set(data.threadId, { wakeCount: Number(data.wakeCount) || 0, wakeLimit: Number(data.wakeLimit) || 0 });
          emitChange();
        }
        break;
      case 'wake':
        state.pendingWakes += 1;
        void decipher(data.group, data).then(async (plain) => {
          if (plain?.file && enc.ensureFile) { try { plain.localPath = await enc.ensureFile(data.group, plain); } catch (err) { log?.('warn', `dsh-groupchat: 文件落地失败（${data.group} #${plain.seq}）：${err?.message ?? err}`); } }
          onWake(plain ?? data);
        });
        break;
      default:
        break;
    }
  }

  async function openStream(signal, onOpen) {
    const controller = new AbortController();
    const stop = () => controller.abort();
    signal.addEventListener('abort', stop, { once: true });
    let opened = false;
    let watchdog;
    try {
      const response = await fetchImpl(`${base}/api/stream?memberId=${encodeURIComponent(memberId)}`, {
        headers: { ...headers, accept: 'text/event-stream' },
        signal: controller.signal,
      });
      if (!response.ok) {
        let data = null;
        try {
          data = await response.json();
        } catch {
          data = null;
        }
        throw new RelayError(describeRelayError(response.status, data), response.status);
      }
      if (!response.body) throw new RelayError('relay 的 SSE 响应没有正文');

      let lastByteAt = Date.now();
      watchdog = setInterval(() => {
        if (Date.now() - lastByteAt > idleTimeoutMs) controller.abort();
      }, Math.max(1000, Math.floor(idleTimeoutMs / 6)));
      watchdog.unref?.();

      let buffer = '';
      let event = { name: 'message', data: [] };
      const decoder = new TextDecoder();
      for await (const chunk of response.body) {
        lastByteAt = Date.now();
        buffer += decoder.decode(chunk, { stream: true });
        let newline;
        while ((newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/, '');
          buffer = buffer.slice(newline + 1);
          if (line === '') {
            if (event.data.length > 0) handle(event.name, safeParse(event.data.join('\n')));
            event = { name: 'message', data: [] };
          } else if (line.startsWith(':')) {
            // 心跳注释，忽略
          } else if (line.startsWith('event:')) {
            event.name = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            event.data.push(line.slice(5).replace(/^ /, ''));
          }
        }
      }
      throw new RelayError('relay 的 SSE 连接被关闭', 0);
    } catch (err) {
      if (signal.aborted) throw err;
      if (err instanceof RelayError) throw err;
      if (controller.signal.aborted) throw new RelayError(`relay 的 SSE 连接空闲超过 ${Math.round(idleTimeoutMs / 1000)} 秒，已断开`, 0);
      throw new RelayError(`relay 的 SSE 连接失败：${failureReason(err)}`, 0);
    } finally {
      clearInterval(watchdog);
      signal.removeEventListener('abort', stop);
    }

    /** 收到 hello 才算连上（拿到 200 只说明 HTTP 层通了）。 */
    function handle(name, data) {
      if (name === 'hello' && !opened) {
        opened = true;
        onOpen();
      }
      dispatch(name, data);
    }
  }

  /**
   * 启动：登记成员 → 入群 → 拉群表 → 建 SSE；断了就退避重连，直到 signal 被 abort。
   */
  async function start(signal) {
    let attempt = 0;
    while (!signal.aborted) {
      try {
        await registerMembers(signal);
        await joinConfiguredGroups(signal);
        await refreshGroups(signal);
        await openStream(signal, () => {
          attempt = 0;
          setStatus('connected');
          log('info', `dsh-groupchat: 已连上 relay（成员 ${memberId}，群：${[...state.joined].join('、') || '无'}）`);
        });
      } catch (err) {
        if (signal.aborted) break;
        setStatus('reconnecting', err instanceof RelayError ? err.message : String(err?.message ?? err));
        log('warn', `dsh-groupchat: relay 连接断开，准备重连：${err?.message ?? err}`);
      }
      if (signal.aborted) break;
      await sleep(Math.min(MAX_BACKOFF_MS, baseBackoffMs * 2 ** Math.min(attempt, 10)), signal);
      attempt += 1;
    }
  }

  // ---------- 对外视图 ----------

  /** 某个群给页面/诊断看的只读快照。 */
  function groupSnapshot(groupId) {
    const b = bucket(groupId);
    return {
      id: groupId,
      name: b.name,
      wakeLimit: b.wakeLimit,
      owner: b.owner ?? null,
      members: [...b.members.values()],
      messages: b.messages.slice(),
      budgets: Object.fromEntries(b.budgets),
      cacheSeq: b.cacheSeq,
    };
  }

  function snapshot() {
    return {
      ok: state.status === 'connected',
      status: state.status,
      error: state.error,
      generation,
      groups: [...state.joined].map(groupSnapshot),
    };
  }

  /** 某个群里成员的昵称；工具的结果文案用。 */
  function nameOf(group, id) {
    return state.groups.get(group)?.members.get(id)?.nick ?? id;
  }

  return {
    base,
    memberId,
    humanId: humanMemberId(memberId),
    displayName,
    state,
    start,
    refreshGroups,
    refreshGroup,
    postMessage,
    uploadFile,
    downloadFile,
    sendFile,
    ack,
    resetWakeCount,
    createGroup,
    joinGroup,
    leaveGroup,
    createInvite,
    listInvites,
    revokeInvite,
    joinByInvite,
    kick,
    setKeyEnvelopes,
    keyEnvelopeState,
    whenDeciphered,
    setDutyLive,
    readMessages,
    snapshot,
    groupSnapshot,
    nameOf,
    onChange(listener) {
      changeListeners.add(listener);
      return () => changeListeners.delete(listener);
    },
    get status() {
      return state.status;
    },
  };
}

function safeParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * 把 POST /api/messages 的结果写成一句给模型看的话。
 * @param {object} result relay 返回
 * @param {string} group 群 id
 * @param {(group: string, id: string) => string} nameOf
 */
export function summarizePost(result, group, nameOf) {
  const lines = [`已发送 ${group} #${result.seq}${result.duplicate ? '（与之前同一条消息，relay 没有重复发送）' : ''}`];
  const mentions = Array.isArray(result.mentions) ? result.mentions : [];
  const wake = result.wake ?? {};
  const names = (ids) => (ids ?? []).map((id) => nameOf(group, id)).join('、');
  if (mentions.length) lines.push(`@了：${mentions.map((id) => `@${nameOf(group, id)}`).join('、')}`);
  if (wake.woken?.length) lines.push(`唤醒了：${names(wake.woken)}`);
  if (wake.stored?.length) lines.push(`对方离线，已暂存，上线后补投：${names(wake.stored)}`);
  if (wake.suppressed?.length) lines.push(`被自动唤醒预算抑制，要等人来处理：${names(wake.suppressed)}`);
  if (!mentions.length) lines.push('没有 @ 任何人');
  return lines.join('；');
}

/** 把一条消息渲染成 group_read 里的一行。 */
export function formatMessageLine(message) {
  const head = `#${message.seq} ${timeOf(message.createdAt)} ${message.senderName ?? message.senderId ?? '?'}`;
  const reply = message.replyTo ? ` [回复 #${String(message.replyTo).replace(/^m/, '')}]` : '';
  const text = clip(String(message.text ?? '').replace(/\s*\n\s*/g, ' '), 300);
  if (message.file) return `${head}:${reply} [文件] ${message.text ?? ''}（${Math.max(1, Math.round((message.file.size ?? 0) / 1024))} KB）${message.localPath ? ` 本地：${message.localPath}` : '（尚未下载）'}`;
  return `${head}:${reply} ${text}`;
}

function timeOf(ms) {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '';
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}
