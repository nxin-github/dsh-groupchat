// DSH 群聊 relay v3 —— 零依赖 Node 服务，支持多个群。
//
// 规格：docs/dsh-groupchat/多群方案.md（v1 的单群语义见 实现方案与步骤.md 第 2 节，这里全部按群再算一遍）。
// 职责：全局成员身份、多个群（自主建群、凭群 id 入群、按群昵称）、按群的 @ 解析 / 唤醒判定（在线、
//       离线暂存、预算）、未读游标与 ack（按群）、幂等、一条 SSE 推送该成员所在的全部群、
//       应用层心跳（ping/pong）、持久化（data/state.json，带 v2 → v3 迁移）。
//
// 启动：TOKEN=<群令牌> node server.mjs   （可用 PORT / HOST / RELAY_DATA_DIR / WAKE_LIMIT / PING_MS / PONG_TIMEOUT_MS 覆盖）
// 没有 token 时拒绝启动。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const RELAY_VERSION = 3;
/** state.json 的结构版本 */
export const STATE_VERSION = 3;

export const DEFAULTS = Object.freeze({
  wakeLimit: 6,
  maxFileBytes: 10 * 1024 * 1024, // 单个文件上限（密文）
  fileRetentionDays: 30, // 文件保留天数
  maxFileBytesPerGroupDay: 100 * 1024 * 1024, // 每群每天上传上限
  groupName: 'DSH 群聊',
  maxTextLength: 8000,
  /** 公网加固：配额 */
  maxGroupsPerMember: 20,
  maxMessagesPerDay: 2000,
  maxMembersPerGroup: 100,
  maxPendingInvites: 20,
  /** 公网加固：保留期 */
  retentionDays: 90,
  emptyGroupDays: 30,
  defaultLimit: 100,
  maxLimit: 500,
  offlineGraceMs: 3000,
  clientIdTtlMs: 5 * 60 * 1000,
  heartbeatMs: 15000,
  /** 应用层心跳：每多久推一个 ping 事件（插件要回 pong） */
  pingMs: 10000,
  /** 多久没收到 pong 就把连接当死的 */
  pongTimeoutMs:  30000,
  maxBodyBytes: 256 * 1024,
});

export const DELIVERY = Object.freeze({
  PENDING: 'pending', // 目标离线，等上线补投
  WOWON: 'woken', // 已发出 wake，等插件 ack（拼错的键名沿用 v2，别改）
  ACKED: 'acked', // 插件已交给值班会话
  SUPPRESSED: 'suppressed', // 预算用尽，未唤醒
});

const MEMBER_KINDS = new Set(['agent', 'human']);
const ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
/** 自动生成的群 id：6 位，去掉 0/o/1/l/i 等易混字符 */
const GROUP_ID_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
export const GENERATED_GROUP_ID = /^[a-z0-9]{6}$/;
/** 邀请码字母表：去掉 0/o/1/l/i，10 位约 6×10¹³ 种 */
function randomKey() {
  // 注意：JS 里 1 << 32 等于 1（位移按 32 取模），必须用 2 ** 32；之前因此生成过全 0 的密钥
  return Array.from({ length: 6 }, () => randomInt(0, 2 ** 32).toString(16).padStart(8, '0')).join('');
}
const b64 = (buf) => Buffer.from(buf).toString('base64');
function isLoopback(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}
const INVITE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

export class RelayError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'RelayError';
    this.status = status;
  }
}

function intOption(value, name, min, max, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} 必须是 ${min}–${max} 的整数`);
  return n;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function emptyState(options) {
  return {
    version: STATE_VERSION,
    seq: 0,
    members: {},
    groups: {},
    clientIds: {},
    ...options,
  };
}

/**
 * 读 v2（单群）的 state.json，迁成 v3：原来的群变成 `default` 群，成员、消息、线程、投递、游标整体归入。
 * v2 的结构：{ group{id,name,wakeLimit}, seq, members{id:{id,name,role,kind,cursor}}, messages, threads, deliveries, clientIds }
 */
function migrateFromV2(raw, defaults) {
  const state = emptyState();
  const g = raw.group && typeof raw.group === 'object' ? raw.group : {};
  const groupId = 'default';
  const group = {
    id: groupId,
    name: typeof g.name === 'string' && g.name ? g.name : defaults.groupName,
    wakeLimit: intOption(g.wakeLimit, 'group.wakeLimit', 1, 1000, defaults.wakeLimit),
    createdAt: Date.now(),
    members: {},
    messages: Array.isArray(raw.messages) ? raw.messages : [],
    threads: raw.threads && typeof raw.threads === 'object' ? raw.threads : {},
    deliveries: raw.deliveries && typeof raw.deliveries === 'object' ? raw.deliveries : {},
    cursor: {},
  };
  for (const [id, m] of Object.entries(raw.members && typeof raw.members === 'object' ? raw.members : {})) {
    if (!m || !ID_PATTERN.test(id)) continue;
    const kind = MEMBER_KINDS.has(m.kind) ? m.kind : 'agent';
    const owner = kind === 'human' && id.endsWith('.user') ? id.slice(0, -5) : undefined;
    state.members[id] = { id, name: String(m.name ?? id), kind, ...(owner ? { owner } : {}) };
    group.members[id] = { nick: String(m.name ?? id), role: typeof m.role === 'string' ? m.role : '', joinedAt: Date.now() };
    if (Number.isSafeInteger(m.cursor) && m.cursor > 0) group.cursor[id] = m.cursor;
  }
  // v2 的 delivery/游标以成员 id 为键；原样搬进群
  state.seq = Number.isSafeInteger(raw.seq) && raw.seq >= 0 ? raw.seq : 0;
  state.clientIds = {};
  for (const [key, entry] of Object.entries(raw.clientIds && typeof raw.clientIds === 'object' ? raw.clientIds : {})) {
    if (entry && Number.isSafeInteger(entry.seq)) state.clientIds[key] = { group: groupId, seq: entry.seq, at: Number(entry.at) || 0 };
  }
  // 给每条旧消息补上 group 字段
  group.messages = group.messages.filter((m) => m && Number.isSafeInteger(m.seq)).map((m) => ({ ...m, group: groupId }));
  state.groups[groupId] = group;
  return state;
}

/** 读盘后补齐缺失字段，保证旧文件/残缺文件也能安全打开。 */
function normalizeState(raw, defaults) {
  if (raw && typeof raw === 'object' && !('groups' in raw) && ('group' in raw || 'messages' in raw)) return migrateFromV2(raw, defaults);
  const state = emptyState();
  if (!raw || typeof raw !== 'object') return state;
  state.seq = Number.isSafeInteger(raw.seq) && raw.seq >= 0 ? raw.seq : 0;
  state.members = raw.members && typeof raw.members === 'object' ? raw.members : {};
  state.clientIds = raw.clientIds && typeof raw.clientIds === 'object' ? raw.clientIds : {};
  state.groups = {};
  for (const [id, g] of Object.entries(raw.groups && typeof raw.groups === 'object' ? raw.groups : {})) {
    if (!g || typeof g !== 'object' || !ID_PATTERN.test(id)) continue;
    state.groups[id] = {
      id,
      name: typeof g.name === 'string' && g.name ? g.name : defaults.groupName,
      wakeLimit: intOption(g.wakeLimit, 'group.wakeLimit', 1, 1000, defaults.wakeLimit),
      createdAt: Number(g.createdAt) || Date.now(),
      members: g.members && typeof g.members === 'object' ? g.members : {},
      messages: Array.isArray(g.messages) ? g.messages : [],
      threads: g.threads && typeof g.threads === 'object' ? g.threads : {},
      deliveries: g.deliveries && typeof g.deliveries === 'object' ? g.deliveries : {},
      cursor: g.cursor && typeof g.cursor === 'object' ? g.cursor : {},
    };
  }
  return state;
}

export class Relay {
  /**
   * @param {object} [options]
   * @param {string|null} [options.dataDir] 持久化目录；null 表示只在内存里
   * @param {number} [options.wakeLimit] 新建的群每个线程的 agent 自动唤醒上限
   * @param {string} [options.groupName] 新建的群没有名字时的默认名
   * @param {number} [options.offlineGraceMs] 最后一个连接断开后多久算离线
   * @param {number} [options.maxTextLength]
   * @param {number} [options.clientIdTtlMs]
   */
  constructor(options = {}) {
    const o = { ...DEFAULTS, ...options };
    this.wakeLimit = intOption(o.wakeLimit, 'wakeLimit', 1, 1000, DEFAULTS.wakeLimit);
    this.groupName = String(o.groupName ?? DEFAULTS.groupName);
    this.maxTextLength = intOption(o.maxTextLength, 'maxTextLength', 1, 100000, DEFAULTS.maxTextLength);
    this.maxGroupsPerMember = intOption(o.maxGroupsPerMember, 'maxGroupsPerMember', 1, 10000, DEFAULTS.maxGroupsPerMember);
    this.maxMessagesPerDay = intOption(o.maxMessagesPerDay, 'maxMessagesPerDay', 1, 1_000_000, DEFAULTS.maxMessagesPerDay);
    this.maxMembersPerGroup = intOption(o.maxMembersPerGroup, 'maxMembersPerGroup', 2, 100000, DEFAULTS.maxMembersPerGroup);
    this.maxPendingInvites = intOption(o.maxPendingInvites, 'maxPendingInvites', 1, 1000, DEFAULTS.maxPendingInvites);
    this.retentionDays = intOption(o.retentionDays, 'retentionDays', 1, 3650, DEFAULTS.retentionDays);
    this.emptyGroupDays = intOption(o.emptyGroupDays, 'emptyGroupDays', 1, 3650, DEFAULTS.emptyGroupDays);
    /** memberId -> { day, count } 当日发消息数（内存即可，重启清零） */
    this.dailyMessages = new Map();
    this.startedAt = Date.now();
    this.defaultLimit = intOption(o.defaultLimit, 'defaultLimit', 1, this.maxLimitOf(o), DEFAULTS.defaultLimit);
    this.maxLimit = this.maxLimitOf(o);
    this.offlineGraceMs = intOption(o.offlineGraceMs, 'offlineGraceMs', 0, 3600000, DEFAULTS.offlineGraceMs);
    this.clientIdTtlMs = intOption(o.clientIdTtlMs, 'clientIdTtlMs', 0, 86400000, DEFAULTS.clientIdTtlMs);

    this.dataDir = o.dataDir ? path.resolve(String(o.dataDir)) : null;
    this.stateFile = this.dataDir ? path.join(this.dataDir, 'state.json') : null;
    this.maxFileBytes = intOption(o.maxFileBytes, 'maxFileBytes', 1024, 256 * 1024 * 1024, DEFAULTS.maxFileBytes);
    this.fileRetentionMs = intOption(o.fileRetentionDays, 'fileRetentionDays', 1, 3650, DEFAULTS.fileRetentionDays) * 86_400_000;
    this.maxFileBytesPerGroupDay = intOption(o.maxFileBytesPerGroupDay, 'maxFileBytesPerGroupDay', 1024, 1024 ** 4, DEFAULTS.maxFileBytesPerGroupDay);
    this.filesDir = this.dataDir ? path.join(this.dataDir, 'files') : null;
    if (this.filesDir) fs.mkdirSync(this.filesDir, { recursive: true });
    this.fileBytes = new Map(); // 没有数据目录时放内存（测试/一次性）
    this.fileBytesToday = new Map(); // group -> { day, bytes }
    this.inviteOnly = options.inviteOnly !== false; // 开放模式默认必须凭邀请码入群
    this.state = this.#load();
    this.state.files ??= {}; // 文件元数据
    // 老成员补密钥；老群补群主（最早的 agent 成员）
    let migrated = false;
    for (const m of Object.values(this.state.members)) if (!m.key || m.key === '0'.repeat(48)) { m.key = randomKey(); migrated = true; } // 全 0 的是旧 bug 生成的，作废重发
    for (const g of Object.values(this.state.groups)) {
      if (!g.owner) {
        const first = Object.entries(g.members).filter(([mid]) => this.state.members[mid]?.kind !== 'human').sort((a, b) => a[1].joinedAt - b[1].joinedAt)[0];
        if (first) { g.owner = first[0]; migrated = true; }
      }
    }
    if (migrated) this.#commit();
    /** memberId -> connId -> conn */
    this.connections = new Map();
    this.offlineTimers = new Map();
    this.closed = false;
  }

  maxLimitOf(o) {
    return intOption(o.maxLimit, 'maxLimit', 1, 5000, DEFAULTS.maxLimit);
  }

  // ---------- 持久化 ----------

  #load() {
    if (!this.stateFile || !fs.existsSync(this.stateFile)) return emptyState();
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
    } catch (err) {
      throw new Error(`state.json 无法解析：${err.message}`);
    }
    return normalizeState(raw, this);
  }

  #commit() {
    if (this.stateFile) {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const tmp = `${this.stateFile}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ ...this.state, version: STATE_VERSION }));
      fs.renameSync(tmp, this.stateFile);
    }
  }

  /** 供测试与调试查看的内部状态副本。 */
  inspect() {
    return structuredClone(this.state);
  }

  // ---------- 成员（全局身份） ----------

  #member(id) {
    const m = this.state.members[id];
    if (!m) throw new RelayError(404, `unknown member: ${id}`);
    return m;
  }

  hasMember(id) {
    return Object.hasOwn(this.state.members, id);
  }

  /**
   * 登记全局成员（幂等：只更新名字/归属）。
   * @param {{id: string, name: string, kind?: 'agent'|'human', owner?: string}} params  owner：人成员所属的 agent 成员 id
   */
  /** 清理：过期的消息、空群、邀请码。返回清理了多少。 */
  /** 存一个加密文件（插件已用群密钥加密，relay 只看到密文）。返回 { id, size }。 */
  putFile(groupId, { senderId, bytes } = {}) {
    const g = this.#group(groupId);
    if (!g.members[senderId]) throw new RelayError(403, `只有群「${groupId}」的成员才能传文件`);
    if (!(bytes instanceof Uint8Array) || !bytes.length) throw new RelayError(400, '文件内容为空');
    if (bytes.length > this.maxFileBytes) throw new RelayError(413, `文件超过上限 ${Math.round(this.maxFileBytes / 1024 / 1024)} MB`);
    const day = Math.floor(Date.now() / 86_400_000);
    const used = this.fileBytesToday.get(groupId);
    if (!used || used.day !== day) this.fileBytesToday.set(groupId, { day, bytes: 0 });
    const u = this.fileBytesToday.get(groupId);
    if (u.bytes + bytes.length > this.maxFileBytesPerGroupDay) throw new RelayError(429, '这个群今天传的文件太多了，明天再来');
    const id = `f${randomKey().slice(0, 16)}`;
    this.state.files[id] = { group: groupId, senderId, size: bytes.length, createdAt: Date.now() };
    if (this.filesDir) fs.writeFileSync(path.join(this.filesDir, id), bytes); else this.fileBytes.set(id, bytes);
    u.bytes += bytes.length;
    this.#commit();
    return { id, size: bytes.length };
  }

  /** 取文件（只有同群成员）。 */
  readFile(id, memberId) {
    const meta = this.state.files[id];
    if (!meta) throw new RelayError(404, '文件不存在或已过期');
    const g = this.state.groups[meta.group];
    if (!g?.members[memberId]) throw new RelayError(403, '只有群成员才能取文件');
    const bytes = this.filesDir ? fs.readFileSync(path.join(this.filesDir, id)) : this.fileBytes.get(id);
    if (!bytes) throw new RelayError(404, '文件内容丢失');
    return { meta, bytes };
  }

  sweep(now = Date.now()) {
    for (const [id, meta] of Object.entries(this.state.files)) {
      if (now - meta.createdAt > this.fileRetentionMs) {
        delete this.state.files[id];
        if (this.filesDir) try { fs.unlinkSync(path.join(this.filesDir, id)); } catch {}
        this.fileBytes.delete(id);
      }
    }
    const oldMsg = now - this.retentionDays * 86_400_000;
    const oldEmpty = now - this.emptyGroupDays * 86_400_000;
    let messages = 0;
    let groups = 0;
    let invites = 0;
    for (const g of Object.values(this.state.groups)) {
      const before = g.messages.length;
      g.messages = g.messages.filter((m) => (m.at ?? m.createdAt ?? now) >= oldMsg);
      messages += before - g.messages.length;
      for (const [code, v] of Object.entries(g.invites ?? {})) if (v.usedBy || v.expiresAt <= now) { delete g.invites[code]; invites += 1; }
      if (Object.keys(g.members).length === 0 && (g.emptySince ?? (g.emptySince = now)) < oldEmpty) {
        delete this.state.groups[g.id];
        groups += 1;
      } else if (Object.keys(g.members).length > 0) g.emptySince = undefined;
    }
    if (messages || groups || invites) this.#commit();
    return { messages, groups, invites };
  }

  /** 上一次 registerMember 新发的密钥（只给本次响应用）；取走即清。 */
  #lastIssuedKey;
  takeIssuedKey() {
    const k = this.#lastIssuedKey;
    this.#lastIssuedKey = undefined;
    return k;
  }

  /** 校验成员密钥（特权操作用）。 */
  assertMemberKey(memberId, key) {
    const m = this.state.members[memberId];
    if (!m) throw new RelayError(404, `unknown member: ${memberId}`);
    if (!key || key !== m.key) throw new RelayError(403, '需要成员密钥（这个操作只有本人能做）');
  }

  registerMember({ id, name, kind = 'agent', owner = undefined, installKey = undefined, key = undefined, pubKey = undefined } = {}) {
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) throw new RelayError(400, 'member id 只能是 1–64 位的字母、数字、. _ -');
    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (!cleanName || cleanName.length > 64) throw new RelayError(400, '成员名必填，最多 64 个字符');
    if (!MEMBER_KINDS.has(kind)) throw new RelayError(400, 'member kind 必须是 "agent" 或 "human"');
    const existing = this.state.members[id];
    if (existing && existing.kind !== kind) throw new RelayError(400, `成员 ${id} 已按 kind=${existing.kind} 登记`);
    const cleanInstall = typeof installKey === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(installKey) ? installKey : undefined;
    // 安装键一旦登记就不被别的请求改掉（否则冒充者能把它换掉来骗密钥重发）。
    // 老成员（还没安装键）只有出示当前密钥才能绑定——否则谁都能先绑自己的键、再登记一次把密钥领走。
    const provesKey = typeof key === 'string' && key && existing?.key === key;
    const effectiveInstall = existing?.installKey ?? (existing ? (provesKey ? cleanInstall : undefined) : cleanInstall);
    const member = { id, name: cleanName, kind, ...(kind === 'human' && owner ? { owner } : {}), ...(effectiveInstall ? { installKey: effectiveInstall } : {}) };
    if (pubKey && typeof pubKey === 'object' && pubKey.kty === 'EC' && pubKey.crv === 'P-256') member.pubKey = pubKey; // 换钥/对账时给它包信封用（老成员重新登记时补上）
    // 密钥：新成员首次登记时生成并只在这时返回一次（特权操作要带它，防止冒充 id）。
    // 例外：带同一安装键再登记 = 同一台机器丢了密钥（重装/清配置），重发给它
    let storedKey = existing?.key;
    if (!storedKey) storedKey = randomKey();
    const reissue = existing && cleanInstall && (existing.installKey === cleanInstall || provesKey); // 同一安装键，或刚用密钥证明了本人
    this.state.members[id] = { ...existing, ...member, key: storedKey };
    this.#commit();
    this.#lastIssuedKey = !existing || reissue ? storedKey : undefined;
    // 人成员：跟着所属 agent 成员已经加入的每一个群
    if (kind === 'human' && owner && this.hasMember(owner)) {
      for (const g of Object.values(this.state.groups)) {
        if (g.members[owner] && !g.members[id]) this.joinGroup(g.id, { memberId: id, nick: cleanName });
      }
    }
    return this.memberView(id);
  }

  isOnline(id) {
    const conns = this.connections.get(id);
    return !!conns && conns.size > 0;
  }

  /** 在某个群里是否“在值班”：值班会话开着（插件上报；没上报过按开着算）。 */
  isOnDuty(groupId, memberId) {
    return this.state.groups[groupId]?.members[memberId]?.dutyLive !== false;
  }

  /** 消息里引用的文件：必须是本群、本人刚上传的。 */
  #fileMetaFor(g, senderId, file) {
    if (!file || typeof file !== 'object') return null;
    const meta = this.state.files[String(file.id)];
    if (!meta || meta.group !== g.id || meta.senderId !== senderId) throw new RelayError(400, '文件不存在或不属于你');
    return { id: String(file.id), size: meta.size, ...(Number.isSafeInteger(file.keyId) ? { keyId: file.keyId } : {}) };
  }

  /** 群里看到的在线：agent 成员 = 连着 relay 且值班会话开着；人 = 连着 relay。 */
  isPresent(groupId, memberId) {
    if (!this.isOnline(memberId)) return false;
    const kind = this.state.members[memberId]?.kind ?? 'agent';
    return kind === 'human' ? true : this.isOnDuty(groupId, memberId);
  }

  /** 插件上报：这个群的值班会话开着/没开。 */
  setDutyLive(groupId, memberId, live) {
    const g = this.#group(groupId);
    if (!g.members[memberId]) throw new RelayError(404, `成员 ${memberId} 不在群 ${g.id} 里`);
    g.members[memberId].dutyLive = live !== false;
    this.#commit();
    this.#broadcastToGroup(g, 'member', { group: g.id, id: memberId, online: this.isPresent(g.id, memberId), dutyLive: g.members[memberId].dutyLive, cursor: g.cursor[memberId] ?? 0 });
    return { ok: true, online: this.isPresent(g.id, memberId) };
  }

  memberView(id) {
    const m = this.#member(id);
    return { id: m.id, name: m.name, kind: m.kind, ...(m.owner ? { owner: m.owner } : {}), online: this.isOnline(m.id), groups: this.groupsOf(id) };
  }

  groupsOf(id) {
    return Object.values(this.state.groups).filter((g) => g.members[id]).map((g) => g.id);
  }

  // ---------- 群 ----------

  #group(id) {
    const g = this.state.groups[id];
    if (!g) throw new RelayError(404, `unknown group: ${id}`);
    return g;
  }

  hasGroup(id) {
    return Object.hasOwn(this.state.groups, id);
  }

  /** 自动生成一个没被占用的 6 位群 id。 */
  generateGroupId() {
    for (;;) {
      let id = '';
      for (let i = 0; i < 6; i += 1) id += GROUP_ID_ALPHABET[randomInt(GROUP_ID_ALPHABET.length)];
      if (!this.hasGroup(id)) return id;
    }
  }

  /** 建群。不传 id 则自动生成；建群的人自动成为成员（可选传 nick）。 */
  createGroup({ name, id, memberId, nick } = {}) {
    const groupId = id === undefined || id === null || id === '' ? this.generateGroupId() : String(id);
    if (!ID_PATTERN.test(groupId)) throw new RelayError(400, '群 id 只能是 1–64 位的字母、数字、. _ -');
    if (this.hasGroup(groupId)) throw new RelayError(400, `群 id 已存在：${groupId}`);
    if (memberId !== undefined && Object.values(this.state.groups).filter((x) => x.owner === memberId).length >= this.maxGroupsPerMember) throw new RelayError(429, `每个人最多建 ${this.maxGroupsPerMember} 个群`);
    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (cleanName.length > 64) throw new RelayError(400, '群名最多 64 个字符');
    this.state.groups[groupId] = {
      id: groupId,
      name: cleanName || `${this.groupName} ${groupId}`,
      wakeLimit: this.wakeLimit,
      createdAt: Date.now(),
      members: {},
      messages: [],
      threads: {},
      deliveries: {},
      cursor: {},
      owner: memberId ?? null,
    };
    this.#commit();
    if (memberId !== undefined) this.joinGroup(groupId, { memberId, nick, founder: true });
    return this.groupView(groupId);
  }

  /**
   * 入群（已在群里则更新昵称）。agent 成员入群时，它名下的人成员自动跟着入群。
   * @returns 群视图
   */
  /**
   * 生成一个一次性邀请码（只有群里的人能生成）。默认 24 小时过期。
   * @returns {{code:string, expiresAt:number}}
   */
  createInvite(groupId, { memberId, ttlMs, codeHash, envelope } = {}) {
    const g = this.#group(groupId);
    this.#member(memberId);
    if (!g.members[memberId]) throw new RelayError(403, `只有群「${groupId}」的成员才能生成邀请码`);
    const now0 = Date.now();
    if (Object.values(g.invites ?? {}).filter((v) => !v.usedBy && v.expiresAt > now0).length >= this.maxPendingInvites) throw new RelayError(429, `这个群未用的邀请码已有 ${this.maxPendingInvites} 个，先用掉或作废再生成`);
    // 新客户端自己生成邀请码，只把哈希交来（relay 见不到明文）；并可附上用邀请码包好的群密钥信封
    const hash = typeof codeHash === 'string' && /^[A-Za-z0-9+/=]{32,64}$/.test(codeHash) ? codeHash : null;
    const code = hash ?? Array.from({ length: 10 }, () => INVITE_ALPHABET[randomInt(INVITE_ALPHABET.length)]).join('');
    g.invites ??= {};
    const expiresAt = Date.now() + (Number.isFinite(ttlMs) ? Math.max(60_000, Math.min(ttlMs, 7 * 86_400_000)) : 86_400_000);
    g.invites[code] = { createdBy: memberId, createdAt: Date.now(), expiresAt, usedBy: null, hashed: !!hash, ...(typeof envelope === 'string' && envelope.length < 4096 ? { envelope } : {}) };
    this.#commit();
    return { ...(hash ? {} : { code }), expiresAt };
  }

  /** 按明文邀请码找到存储键（新客户端存的是哈希；老客户端存明文）。 */
  async #inviteKey(g, code) {
    if (typeof code !== 'string' || !code) return undefined;
    const h = b64(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`dsh-groupchat-invite:${code}`)));
    if (g.invites?.[h]) return h;
    return g.invites?.[code] ? code : undefined;
  }

  async inviteKeyFor(groupId, code) { return this.state.groups[groupId] ? this.#inviteKey(this.state.groups[groupId], code) : undefined; }

  /** 列出这个群还没用掉的邀请码（只有成员能看）。 */
  listInvites(groupId, memberId) {
    const g = this.#group(groupId);
    if (!g.members[memberId]) throw new RelayError(403, '只有群成员才能查看邀请码');
    const now = Date.now();
    return Object.entries(g.invites ?? {})
      .filter(([, v]) => !v.usedBy && v.expiresAt > now)
      .map(([code, v]) => ({ code: v.hashed ? '(加密)' : code, createdAt: v.createdAt, expiresAt: v.expiresAt, createdBy: v.createdBy }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /** 作废一个邀请码（成员都能作废）。 */
  async revokeInvite(groupId, memberId, code) {
    const g = this.#group(groupId);
    if (!g.members[memberId]) throw new RelayError(403, '只有群成员才能作废邀请码');
    const key = (await this.#inviteKey(g, code)) ?? code;
    if (!g.invites?.[key]) throw new RelayError(404, '邀请码不存在或已失效');
    delete g.invites[key];
    this.#commit();
    return { ok: true };
  }

  /** 凭邀请码找到群并加入（不用群 id）。邀请码无效 → 404，调用方计入失败限速。 */
  async joinByInvite({ memberId, nick, invite, about, installKey } = {}) {
    const code = typeof invite === 'string' ? invite.trim() : '';
    this.#member(memberId);
    for (const g of Object.values(this.state.groups)) {
      const key = await this.#inviteKey(g, code);
      const inv = key ? g.invites[key] : undefined;
      if (inv && !inv.usedBy && inv.expiresAt > Date.now()) {
        const group = this.joinGroup(g.id, { memberId, nick, invite: key, about, installKey });
        return { group, groupId: g.id, ...(inv.envelope ? { keyEnvelope: { keyId: g.keyEnvelopes?.keyId ?? 0, envelope: inv.envelope } } : {}) };
      }
    }
    throw new RelayError(404, '邀请码无效、已使用或已过期');
  }

  /** 校验并消耗一个邀请码；无效就抛 403（调用方按失败计入限速）。 */
  #consumeInvite(g, code) {
    const inv = typeof code === 'string' ? g.invites?.[code.trim()] : undefined;
    if (!inv || inv.usedBy || inv.expiresAt <= Date.now()) throw new RelayError(403, '需要有效的邀请码（向群里的人要一个）');
    inv.usedBy = null; // 下面由 joinGroup 填
    return inv;
  }

  joinGroup(groupId, { memberId, nick, invite, founder, about, installKey } = {}) {
    const g = this.#group(groupId);
    const m = this.#member(memberId);
    // 同一台机器换了成员 id（重装/重配）：旧身份是过期身份，拿掉；群主的话转给新身份
    const key = installKey ?? m.installKey;
    if (key) {
      for (const [mid, mem] of Object.entries(g.members)) {
        if (mid === memberId || this.state.members[mid]?.kind === 'human') continue;
        if ((mem.installKey ?? this.state.members[mid]?.installKey) === key) {
          delete g.members[mid];
          if (g.owner === mid) g.owner = memberId;
          // 它名下的人成员（<id>.user）一起拿掉，别留孤儿
          for (const hid of Object.keys(g.members)) if (this.state.members[hid]?.owner === mid) delete g.members[hid];
          this.#broadcastToGroup(g, 'member', { group: g.id, id: mid, online: false, removed: true, owner: g.owner });
          this.#systemMessage(g, `${mem.nick} 的旧身份已被同一台机器的新身份取代`);
        }
      }
      m.installKey = key;
      g.members[memberId] && (g.members[memberId].installKey = key);
    }
    const cleanNick = typeof nick === 'string' && nick.trim() ? nick.trim() : (g.members[memberId]?.nick ?? m.name);
    if (cleanNick.length > 64) throw new RelayError(400, '昵称最多 64 个字符');
    const existing = g.members[memberId];
    // 邀请制：不是成员、也不是建群者，就必须带有效邀请码
    let usedInvite = null;
    if (!existing && Object.keys(g.members).length >= this.maxMembersPerGroup) throw new RelayError(429, `群「${g.name}」成员已满（${this.maxMembersPerGroup} 人）`);
    if (!existing && this.inviteOnly && !founder) usedInvite = this.#consumeInvite(g, invite);
    const cleanAbout = typeof about === 'string' ? about.trim().slice(0, 200) : undefined;
    if (existing) {
      existing.nick = cleanNick;
      if (cleanAbout !== undefined) existing.about = cleanAbout;
      this.#commit();
    } else {
      g.members[memberId] = { nick: cleanNick, joinedAt: Date.now(), ...(cleanAbout ? { about: cleanAbout } : {}) };
      if (usedInvite) usedInvite.usedBy = memberId;
      this.#commit();
      // 它名下的人成员跟着入群（不用再要邀请码）
      for (const [hid, hm] of Object.entries(this.state.members)) {
        if (hm.kind === 'human' && hm.owner === memberId && !g.members[hid]) this.joinGroup(groupId, { memberId: hid, nick: hm.name, founder: true });
      }
    }
    return this.groupView(groupId);
  }

  leaveGroup(groupId, memberId) {
    const g = this.#group(groupId);
    if (!g.members[memberId]) throw new RelayError(404, `成员 ${memberId} 不在群 ${groupId} 里`);
    delete g.members[memberId];
    // 群主走了：转给最早进群的 agent 成员
    if (g.owner === memberId) {
      const next = Object.entries(g.members).filter(([mid]) => this.state.members[mid]?.kind !== 'human').sort((a, b) => a[1].joinedAt - b[1].joinedAt)[0];
      g.owner = next ? next[0] : null;
    }
    this.#commit();
    this.#broadcastToGroup(g, 'member', { group: g.id, id: memberId, online: false, left: true, owner: g.owner });
    return { ok: true, owner: g.owner };
  }

  /** 群主换钥后分发：给每个留下的 agent 成员一个用它公钥包好的信封。 */
  setKeyEnvelopes(groupId, { owner, key, keyId, envelopes } = {}) {
    const g = this.#group(groupId);
    this.assertMemberKey(owner, key);
    if (g.owner !== owner) throw new RelayError(403, '只有群主能分发群密钥');
    if (!Number.isSafeInteger(keyId) || !envelopes || typeof envelopes !== 'object') throw new RelayError(400, 'keyId / envelopes 不合法');
    const clean = {};
    for (const [mid, env] of Object.entries(envelopes)) if (g.members[mid] && typeof env === 'string' && env.length < 4096) clean[mid] = env;
    g.keyEnvelopes = { keyId, envelopes: clean };
    this.#commit();
    this.#broadcastToGroup(g, 'rekey', { group: g.id, keyId });
    return { ok: true, keyId, members: Object.keys(clean) };
  }

  /** 成员取自己那个信封（没有就 null）。 */
  keyEnvelopeFor(groupId, memberId) {
    const g = this.#group(groupId);
    if (!g.members[memberId]) throw new RelayError(403, '只有群成员能取群密钥');
    const env = g.keyEnvelopes?.envelopes?.[memberId];
    return env ? { keyId: g.keyEnvelopes.keyId, envelope: env } : null;
  }

  /** 群主移出别人。要带群主的密钥；不能移出自己。 */
  kickMember(groupId, { owner, key, memberId } = {}) {
    const g = this.#group(groupId);
    this.assertMemberKey(owner, key);
    if (g.owner !== owner) throw new RelayError(403, '只有群主能移出成员');
    if (memberId === owner) throw new RelayError(400, '群主不能移出自己；要离开请直接退群');
    if (!g.members[memberId]) throw new RelayError(404, `成员 ${memberId} 不在群 ${g.name} 里`);
    // 连它名下的人成员一起移出
    const targets = [memberId, ...Object.entries(this.state.members).filter(([, m]) => m.kind === 'human' && m.owner === memberId).map(([hid]) => hid)];
    for (const t of targets) delete g.members[t];
    this.#commit();
    const payload = { group: g.id, id: memberId, online: false, kicked: true, removed: true, owner: g.owner };
    this.#broadcastToGroup(g, 'member', payload);
    for (const t of targets) this.#sendTo(t, 'member', payload); // 被移出的人也要收到，好把群从本机配置里拿掉
    return { ok: true, group: this.groupView(g.id) };
  }

  groupView(id) {
    const g = this.#group(id);
    return {
      id: g.id,
      name: g.name,
      wakeLimit: g.wakeLimit,
      createdAt: g.createdAt,
      lastSeq: this.lastSeq,
      owner: g.owner ?? null,
      members: Object.keys(g.members).map((mid) => {
        const m = this.state.members[mid];
        return { id: mid, nick: g.members[mid].nick, kind: m?.kind ?? 'agent', online: this.isPresent(g.id, mid), dutyLive: this.isOnDuty(g.id, mid), cursor: g.cursor[mid] ?? 0, owner: mid === g.owner, ...(m?.pubKey ? { pubKey: m.pubKey } : {}), ...(g.members[mid].about ? { about: g.members[mid].about } : {}) };
      }),
    };
  }

  groupsView(memberId) {
    const ids = Object.keys(this.state.groups).filter((id) => memberId === undefined || !!this.state.groups[id].members[memberId]);
    return { groups: ids.map((id) => this.groupView(id)) };
  }

  get lastSeq() {
    return this.state.seq;
  }

  #messageBySeq(g, seq) {
    return g.messages.find((m) => m.seq === seq) ?? null;
  }

  #messageById(g, id) {
    if (/^m\d+$/.test(String(id)) || /^\d+$/.test(String(id))) return this.#messageBySeq(g, Number(String(id).replace(/^m/, '')));
    return null;
  }

  listMessages(groupId, { after = 0, limit = this.defaultLimit } = {}) {
    const g = this.#group(groupId);
    if (!Number.isSafeInteger(after) || after < 0) throw new RelayError(400, 'after 必须是非负整数');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > this.maxLimit) throw new RelayError(400, `limit 必须是 1–${this.maxLimit} 的整数`);
    const messages = g.messages.filter((m) => m.seq > after).slice(0, limit);
    return { group: g.id, messages: structuredClone(messages), lastSeq: this.lastSeq };
  }

  /** 文本里的 @昵称 解析成成员 id；只算群里 kind=agent 的成员，不含发送者自己，重叠时取最长的名字。 */
  #parseMentions(g, text, senderId) {
    const candidates = Object.entries(g.members)
      .filter(([id, entry]) => id !== senderId && (this.state.members[id]?.kind ?? 'agent') === 'agent' && entry.nick)
      .sort((a, b) => b[1].nick.length - a[1].nick.length);
    const taken = [];
    const hits = [];
    for (const [id, entry] of candidates) {
      const needle = `@${entry.nick}`;
      let from = 0;
      let first = -1;
      for (;;) {
        const at = text.indexOf(needle, from);
        if (at < 0) break;
        const end = at + needle.length;
        const overlaps = taken.some(([s, e]) => at < e && s < end);
        if (!overlaps) {
          taken.push([at, end]);
          if (first < 0) first = at;
        }
        from = at + needle.length;
      }
      if (first >= 0) hits.push({ id, at: first });
    }
    return hits.sort((a, b) => a.at - b.at).map((h) => h.id);
  }

  #thread(g, threadId) {
    let t = g.threads[threadId];
    if (!t) {
      t = { wakeCount: 0 };
      g.threads[threadId] = t;
    }
    return t;
  }

  #delivery(g, memberId) {
    let map = g.deliveries[memberId];
    if (!map) {
      map = {};
      g.deliveries[memberId] = map;
    }
    return map;
  }

  #sweepClientIds() {
    if (!this.clientIdTtlMs) return;
    const now = Date.now();
    for (const [key, entry] of Object.entries(this.state.clientIds)) {
      if (now - entry.at > this.clientIdTtlMs) delete this.state.clientIds[key];
    }
  }

  #systemMessage(g, text) {
    const seq = ++this.state.seq;
    const msg = { seq, id: `m${seq}`, group: g.id, system: true, text, createdAt: Date.now() };
    g.messages.push(msg);
    this.#commit();
    this.#broadcastToGroup(g, 'message', msg);
    return msg;
  }

  /**
   * 往某个群发一条消息。
   * @returns {{ok:true, group, seq, id, threadId, replyTo, mentions, wake, duplicate?}}
   */
  /** 当日发消息数 +1；超过配额抛 429。 */
  #countMessage(senderId) {
    const day = new Date().toISOString().slice(0, 10);
    const rec = this.dailyMessages.get(senderId);
    if (!rec || rec.day !== day) this.dailyMessages.set(senderId, { day, count: 1 });
    else rec.count += 1;
    const cur = this.dailyMessages.get(senderId);
    if (cur.count > this.maxMessagesPerDay) throw new RelayError(429, `今日发消息已达上限（${this.maxMessagesPerDay} 条），明天再来`);
  }

  postMessage({ group, senderId, text, replyTo = null, clientId = null, enc = false, keyId = null, mentions: givenMentions = null, file = null } = {}) {
    const g = this.#group(group);
    const sender = this.#member(senderId);
    if (!g.members[senderId]) throw new RelayError(400, `成员 ${senderId} 不在群 ${g.id} 里`);
    this.#countMessage(senderId);

    const idemKey = clientId == null ? null : `${senderId}:${String(clientId)}`;
    if (idemKey) {
      const hit = this.state.clientIds[idemKey];
      const prev = hit ? this.#messageBySeq(g, hit.seq) : null;
      if (prev) {
        return { ok: true, duplicate: true, group: g.id, seq: prev.seq, id: prev.id, threadId: prev.threadId, mentions: [...prev.mentions], replyTo: prev.replyTo, wake: { woken: [], stored: [], suppressed: [] } };
      }
    }

    const clean = typeof text === 'string' ? text.trim() : '';
    const fileMeta = this.#fileMetaFor(g, senderId, file);
    if (!clean && !fileMeta) throw new RelayError(400, '消息内容不能为空');
    if (clean.length > this.maxTextLength) throw new RelayError(400, `消息太长（最多 ${this.maxTextLength} 个字符），请拆成几条发送`);

    let parent = null;
    if (replyTo != null && replyTo !== '') {
      parent = this.#messageById(g, replyTo);
      if (!parent) throw new RelayError(400, `replyTo 不存在：${replyTo}`);
      if (parent.system) throw new RelayError(400, '不能回复系统消息');
    }

    const seq = ++this.state.seq;
    const id = `m${seq}`;
    const threadId = parent ? parent.threadId : id;
    this.#thread(g, threadId);
    // 加密消息：relay 看不懂正文，@ 了谁由发送方给出（只认群里的 agent 成员）
    const mentions = enc && Array.isArray(givenMentions)
      ? [...new Set(givenMentions.filter((id) => id !== senderId && g.members[id] && (this.state.members[id]?.kind ?? 'agent') === 'agent'))]
      : this.#parseMentions(g, clean, senderId);
    // 回复一条消息 = 隐式 @ 它的作者：提问的 agent 能收到回答。只对 agent 作者生效，且和显式 @ 走同一套预算（防互刷）
    if (sender.kind === 'agent' && parent && parent.senderId !== senderId && !mentions.includes(parent.senderId) && g.members[parent.senderId] && (this.state.members[parent.senderId]?.kind ?? 'agent') === 'agent') mentions.push(parent.senderId);
    const msg = {
      seq,
      id,
      group: g.id,
      threadId,
      replyTo: parent ? parent.id : null,
      replyToSender: parent ? parent.senderId : null, // 被回复消息的作者（用于判断“这是对你的回复”）
      senderId: sender.id,
      senderName: g.members[senderId].nick,
      senderKind: sender.kind,
      text: clean,
      mentions,
      system: false,
      ...(enc ? { enc: true, keyId: Number.isSafeInteger(keyId) ? keyId : 0 } : {}),
      ...(fileMeta ? { file: fileMeta } : {}),
      createdAt: Date.now(),
    };
    g.messages.push(msg);
    if (idemKey) {
      this.#sweepClientIds();
      this.state.clientIds[idemKey] = { group: g.id, seq, at: Date.now() };
    }
    this.#commit();
    this.#broadcastToGroup(g, 'message', msg);

    const wake = { woken: [], stored: [], suppressed: [] };
    for (const memberId of mentions) this.#deliver(g, msg, this.#member(memberId), wake);
    return { ok: true, group: g.id, seq, id, threadId, replyTo: msg.replyTo, ...(msg.file ? { file: msg.file } : {}), mentions: [...mentions], senderKind: sender.kind, wake };
  }

  #deliver(g, msg, target, wake) {
    const map = this.#delivery(g, target.id);
    if (!this.isPresent(g.id, target.id)) {
      map[msg.seq] = DELIVERY.PENDING;
      wake.stored.push(target.id);
      this.#commit();
      this.#systemMessage(g, `${g.members[target.id].nick} 现在没在值班（值班会话没开或没连上），消息已暂存，等它上线补投`);
      return;
    }
    this.#decideWake(g, target, msg, wake);
  }

  /** 预算只算 agent 发起的 @；人发的 @ 不计数、不受限。调用前应已确认目标在线。 */
  #decideWake(g, target, msg, wake) {
    const map = this.#delivery(g, target.id);
    if (msg.senderKind === 'agent') {
      const thread = this.#thread(g, msg.threadId);
      if (thread.wakeCount >= g.wakeLimit) {
        map[msg.seq] = DELIVERY.SUPPRESSED;
        if (wake) wake.suppressed.push(target.id);
        this.#commit();
        this.#systemMessage(g, `自动唤醒已用尽（${thread.wakeCount}/${g.wakeLimit}），已抑制对 ${g.members[target.id].nick} 的唤醒，等待人工介入`);
        return;
      }
      thread.wakeCount += 1;
      map[msg.seq] = DELIVERY.WOWON;
      if (wake) wake.woken.push(target.id);
      this.#commit();
      this.#broadcastToGroup(g, 'budget', { group: g.id, threadId: msg.threadId, wakeCount: thread.wakeCount, wakeLimit: g.wakeLimit });
    } else {
      map[msg.seq] = DELIVERY.WOWON;
      if (wake) wake.woken.push(target.id);
      this.#commit();
    }
    this.#sendTo(target.id, 'wake', wakePayloadOf(g, target, msg));
  }

  /**
   * 把某个线程的自动唤醒计数清零（人点的“重置”，所以不受预算限制）。
   * @returns 重置后的计数
   */
  resetWakeCount(groupId, threadId) {
    const g = this.#group(groupId);
    if (typeof threadId !== 'string' || !threadId) throw new RelayError(400, 'threadId 必填');
    const thread = g.threads[threadId];
    if (!thread) throw new RelayError(404, `unknown thread: ${threadId}`);
    thread.wakeCount = 0;
    this.#commit();
    const payload = { group: g.id, threadId, wakeCount: 0, wakeLimit: g.wakeLimit };
    this.#broadcastToGroup(g, 'budget', payload);
    return payload;
  }

  /** 插件把消息交给值班会话后调用：该条不再重投，游标按群记。 */
  ack(groupId, memberId, seq) {
    const g = this.#group(groupId);
    this.#member(memberId);
    if (!Number.isSafeInteger(seq) || seq < 1) throw new RelayError(400, 'seq 必须是正整数');
    if (!this.#messageBySeq(g, seq)) throw new RelayError(400, `消息不存在：${seq}`);
    this.#delivery(g, memberId)[seq] = DELIVERY.ACKED;
    if (seq > (g.cursor[memberId] ?? 0)) g.cursor[memberId] = seq;
    this.#commit();
    this.#broadcastToGroup(g, 'member', { group: g.id, id: memberId, online: this.isPresent(g.id, memberId), dutyLive: this.isOnDuty(g.id, memberId), cursor: g.cursor[memberId] });
    return { ok: true };
  }

  // ---------- 连接 / 在线 / 心跳 ----------

  #sendTo(memberId, event, data) {
    const conns = this.connections.get(memberId);
    if (!conns) return;
    for (const conn of conns.values()) {
      try {
        conn.send(event, data);
      } catch {
        // 单个连接写失败不影响其它连接
      }
    }
  }

  #broadcastToGroup(g, event, data) {
    for (const memberId of Object.keys(g.members)) this.#sendTo(memberId, event, data);
  }

  /**
   * 插件收到 ping 事件后调这里：这条成员的所有连接都“还活着”。
   * 中间有隧道（如 natapp）时 TCP 不会及时断开，只能靠应用层心跳感知远端已死。
   */
  touch(memberId) {
    const m = this.#member(memberId);
    for (const conn of this.connections.get(m.id)?.values() ?? []) conn.lastSeen = Date.now();
  }

  /** 关掉太久没有心跳的连接（返回被关掉的连接，HTTP 层据此 end 响应）。 */
  closeDeadStreams(maxAgeMs) {
    const now = Date.now();
    const dead = [];
    for (const [memberId, conns] of this.connections) {
      for (const conn of [...conns.values()]) {
        if (now - conn.lastSeen <= maxAgeMs) continue;
        dead.push(conn);
        this.closeStream(memberId, conn);
      }
    }
    return dead;
  }

  /**
   * 成员建立一条事件连接：立即在线；对它所在的每个群，按各自游标补发消息、补投 pending、重发未 ack 的 woken。
   * @returns {{id, groups: {id, lastSeq, cursor}[], close}}
   */
  openStream(memberId, { send } = {}) {
    if (typeof send !== 'function') throw new RelayError(400, 'send 必须是函数');
    const m = this.#member(memberId);
    if (this.closed) throw new RelayError(503, 'relay 已关闭');

    const conn = { id: randomUUID(), send, lastSeen: Date.now() };
    let conns = this.connections.get(memberId);
    const wasOnline = this.isOnline(memberId);
    if (!conns) {
      conns = new Map();
      this.connections.set(memberId, conns);
    }
    conns.set(conn.id, conn);
    const timer = this.offlineTimers.get(memberId);
    if (timer) {
      clearTimeout(timer);
      this.offlineTimers.delete(memberId);
    }
    if (!wasOnline) {
      for (const g of Object.values(this.state.groups)) {
        if (g.members[memberId]) this.#broadcastToGroup(g, 'member', { group: g.id, id: m.id, online: true, cursor: g.cursor[memberId] ?? 0 });
      }
    }

    const hello = [];
    for (const g of Object.values(this.state.groups)) {
      if (!g.members[memberId]) continue;
      const cursor = g.cursor[memberId] ?? 0;
      hello.push({ id: g.id, name: g.name, lastSeq: this.lastSeq, cursor });
      for (const msg of g.messages) if (msg.seq > cursor) send('message', structuredClone(msg));
    }
    send('hello', { groups: hello, relayVersion: RELAY_VERSION }); // 插件据此判断 relay 版本
    // 上线补投：按 seq 升序；pending 现在判定，woken 原样重发（不重复计数）
    for (const g of Object.values(this.state.groups)) {
      if (!g.members[memberId]) continue;
      const map = g.deliveries[memberId] ?? {};
      for (const key of Object.keys(map).map(Number).sort((a, b) => a - b)) {
        const msg = this.#messageBySeq(g, key);
        if (!msg) continue;
        const status = map[key];
        if (status === DELIVERY.PENDING) this.#decideWake(g, m, msg, null);
        else if (status === DELIVERY.WOWON) send('wake', wakePayloadOf(g, m, msg));
      }
    }

    return { id: conn.id, close: () => this.closeStream(memberId, conn) };
  }

  closeStream(memberId, conn) {
    const conns = this.connections.get(memberId);
    if (!conns) return;
    conns.delete(conn.id);
    if (conns.size > 0) return;

    const goOffline = () => {
      this.offlineTimers.delete(memberId);
      if (this.isOnline(memberId)) return; // 宽限期内又连上了
      const m = this.state.members[memberId];
      if (!m) return;
      for (const g of Object.values(this.state.groups)) {
        if (g.members[memberId]) this.#broadcastToGroup(g, 'member', { group: g.id, id: memberId, online: false, cursor: g.cursor[memberId] ?? 0 });
      }
    };
    if (this.offlineGraceMs <= 0) {
      goOffline();
      return;
    }
    const timer = setTimeout(goOffline, this.offlineGraceMs);
    timer.unref?.();
    this.offlineTimers.set(memberId, timer);
  }

  /** 关闭：清定时器。不删数据。 */
  close() {
    this.closed = true;
    for (const timer of this.offlineTimers.values()) clearTimeout(timer);
    this.offlineTimers.clear();
    this.connections.clear();
  }
}

function wakePayloadOf(g, target, msg) {
  return {
    group: g.id,
    seq: msg.seq,
    id: msg.id,
    threadId: msg.threadId,
    replyTo: msg.replyTo,
    ...(msg.file ? { file: msg.file } : {}),
    enc: !!msg.enc,
    keyId: msg.enc ? msg.keyId : undefined,
    replyToOwn: msg.replyToSender != null && msg.replyToSender === target.id, // 这条是对被唤醒者自己消息的回复
    fromId: msg.senderId,
    fromName: msg.senderName,
    fromKind: msg.senderKind,
    text: msg.text,
    mentionOf: target.id,
  };
}

// ---------- HTTP ----------

function tokenMatches(presented, expected) {
  if (typeof presented !== 'string' || !presented) return false;
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function presentedToken(req, url) {
  const header = req.headers.authorization;
  if (typeof header === 'string' && header.startsWith('Bearer ')) return header.slice(7).trim();
  const query = url.searchParams.get('token');
  return query ? query.trim() : null;
}

/** 读二进制请求体（文件上传）。 */
function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => { if (done) return; size += chunk.length; if (size > limit) { done = true; reject(new RelayError(413, '请求体过大')); return; } chunks.push(chunk); });
    req.on('end', () => { if (done) return; done = true; resolve(new Uint8Array(Buffer.concat(chunks))); });
    req.on('error', (err) => { if (done) return; done = true; reject(err); });
  });
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        reject(new RelayError(413, '请求体过大'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

async function readJson(req, limit) {
  const raw = await readBody(req, limit);
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new TypeError('not an object');
    return parsed;
  } catch {
    throw new RelayError(400, '请求体必须是 JSON 对象');
  }
}

const GROUP_PATH = /^\/api\/groups\/([^/]+)$/;

/** 已知的路径（用于区分 404 和 405） */
function isKnownPath(p) {
  return ['/api/health', '/api/stats', '/api/groups', '/api/invites/join', '/api/members', '/api/messages', '/api/stream'].includes(p)
    || GROUP_PATH.test(p)
    || /^\/api\/groups\/[^/]+\/(members|messages|invites|keys?|files)(\/[^/]+)?$/.test(p)
    || /^\/api\/files\/[^/]+$/.test(p)
    || /^\/api\/members\/[^/]+\/(ack|pong)$/.test(p);
}

/**
 * 启动 relay 并监听。
 * @param {object} options
 * @param {string} [options.token] 访问令牌；留空 = 开放模式（不校验，靠群 id 入群 + 限速）
 * @param {string} [options.host='127.0.0.1']
 * @param {number} [options.port=4321] 0 表示由系统分配
 * @returns {Promise<{relay:Relay, server:http.Server, port:number, url:string, close:()=>Promise<void>}>}
 */
export async function startRelay(options = {}) {
  const expected = typeof options.token === 'string' ? options.token.trim() : ''; // 空 = 开放模式
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 4321;

  /** 入群失败计数：ip -> { since, count }（开放模式下防枚举群 id） */
  const joinFailures = new Map();
  /** 其它按 IP 的限速桶：name -> ip -> { since, count } */
  const buckets = new Map();
  // 新成员登记 30/小时/IP：重装或重配会换 id，10 太紧
  const LIMITS = { register: { max: 30, windowMs: 3_600_000 }, createGroup: { max: 5, windowMs: 3_600_000 }, post: { max: 60, windowMs: 60_000 } };
  /** 记一次并判断是否超限（超限返回 retry-after 秒数，否则 null）。 */
  function rateLimited(name, ip) {
    const { max, windowMs } = LIMITS[name];
    const key = `${name}|${ip}`;
    const now = Date.now();
    let rec = buckets.get(key);
    if (!rec || now - rec.since > windowMs) { rec = { since: now, count: 0 }; buckets.set(key, rec); }
    rec.count += 1;
    return rec.count > max ? Math.ceil((rec.since + windowMs - now) / 1000) : null;
  }
  /** 每个 IP 的 SSE 连接数 */
  const ssePerIp = new Map();
  const MAX_SSE_PER_IP = 20;
  const relayOpts = { inviteOnly: !expected };
  for (const key of ['maxFileBytes', 'fileRetentionDays', 'maxFileBytesPerGroupDay', 'dataDir', 'wakeLimit', 'groupName', 'offlineGraceMs', 'maxTextLength', 'clientIdTtlMs', 'maxGroupsPerMember', 'maxMessagesPerDay', 'maxMembersPerGroup', 'maxPendingInvites', 'retentionDays', 'emptyGroupDays']) {
    if (options[key] !== undefined) relayOpts[key] = options[key];
  }
  const relay = new Relay(relayOpts);
  const heartbeatMs = intOption(options.heartbeatMs, 'heartbeatMs', 1000, 120000, DEFAULTS.heartbeatMs);
  const pingMs = intOption(options.pingMs, 'pingMs', 500, 60000, DEFAULTS.pingMs);
  const pongTimeoutMs = intOption(options.pongTimeoutMs, 'pongTimeoutMs', 1000, 3600000, DEFAULTS.pongTimeoutMs);
  const maxBodyBytes = intOption(options.maxBodyBytes, 'maxBodyBytes', 1024, 16 * 1024 * 1024, DEFAULTS.maxBodyBytes);

  const streams = new Set(); // 打开中的 SSE 响应，close 时一并结束

  const server = http.createServer((req, res) => {
    handleRequest(req, res, { relay, expected, heartbeatMs, pingMs, pongTimeoutMs, maxBodyBytes, streams, joinFailures, rateLimited, ssePerIp, MAX_SSE_PER_IP }).catch((err) => {
      if (res.headersSent) { console.error("relay 内部错误（SSE 中）:", err?.message ?? err); res.destroy(); return; }
      respondJson(res, 500, { error: `relay 内部错误：${err.message}` });
    });
  });
  server.keepAliveTimeout = 65000; // 大于心跳间隔，避免空闲连接被服务端先关

  const sweeper = setInterval(() => { try { relay.sweep(); } catch (err) { console.error('清理失败：', err?.message ?? err); } }, 3_600_000);
  sweeper.unref?.();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;

  return {
    relay,
    server,
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    close: async () => {
      clearInterval(sweeper);
      relay.close();
      for (const res of streams) {
        try {
          res.end();
        } catch {
          // 连接已经断了
        }
      }
      await new Promise((resolve) => server.close(() => resolve()));
      server.closeAllConnections?.();
    },
  };
}

function respondJson(res, status, body, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders });
  res.end(JSON.stringify(body));
}

const sseWrite = (res, event, data) => {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
};

const needString = (body, key, what) => {
  const v = body[key];
  if (typeof v !== 'string' || !v.trim()) throw new RelayError(400, `${what || key} 必填`);
  return v.trim();
};

async function handleRequest(req, res, ctx) {
  const { relay, expected, heartbeatMs, pingMs, pongTimeoutMs, maxBodyBytes, streams, joinFailures, rateLimited, ssePerIp, MAX_SSE_PER_IP } = ctx;
  const url = new URL(req.url, 'http://relay');
  const p = url.pathname;

  // 插件市场索引（可选）：relay 目录旁若有 market-index.json 就原样提供，供 DSH「发现」页配置索引 URL
  if (req.method === 'GET' && (p === '/plugins/index.json' || p === '/plugins/icon.svg')) {
    const file = path.join(path.dirname(fileURLToPath(import.meta.url)), p === '/plugins/index.json' ? 'market-index.json' : 'icon.svg');
    if (!fs.existsSync(file)) { respondJson(res, 404, { error: 'not found' }); return; }
    res.writeHead(200, { 'content-type': p.endsWith('.svg') ? 'image/svg+xml' : 'application/json; charset=utf-8', 'cache-control': 'public, max-age=60' });
    res.end(fs.readFileSync(file));
    return;
  }
  if (req.method === 'GET' && p === '/api/health') {
    respondJson(res, 200, { ok: true, version: RELAY_VERSION, uptimeSeconds: Math.round((Date.now() - relay.startedAt) / 1000), members: Object.keys(relay.state.members).length, groups: Object.keys(relay.state.groups).length });
    return;
  }
  if (req.method === 'GET' && p === '/api/stats') {
    if (!isLoopback(req.socket.remoteAddress ?? '')) { respondJson(res, 403, { error: 'stats only on the relay host' }); return; }
    respondJson(res, 200, { members: Object.keys(relay.state.members).length, groups: Object.values(relay.state.groups).map((g) => ({ id: g.id, members: Object.keys(g.members).length, messages: g.messages.length })), stateBytes: relay.stateFile && fs.existsSync(relay.stateFile) ? fs.statSync(relay.stateFile).size : null, dailyMessages: Object.fromEntries(relay.dailyMessages) });
    return;
  }
  if (expected && !tokenMatches(presentedToken(req, url), expected)) {
    respondJson(res, 401, { error: 'unauthorized' });
    return;
  }

  try {
    // ---- SSE：一条连接，覆盖该成员所在的全部群 ----
    if (req.method === 'GET' && p === '/api/stream') {
      const memberId = url.searchParams.get('memberId');
      if (!memberId) return respondJson(res, 400, { error: 'memberId 必填' });
      if (!relay.hasMember(memberId)) return respondJson(res, 404, { error: `unknown member: ${memberId}` });
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      res.flushHeaders?.();
      res.write('retry: 2000\n\n');
      const ip = req.socket.remoteAddress ?? '?';
      if ((ssePerIp.get(ip) ?? 0) >= MAX_SSE_PER_IP) { respondJson(res, 429, { error: 'too many streams from this address' }); return; }
      ssePerIp.set(ip, (ssePerIp.get(ip) ?? 0) + 1);
      res.on('close', () => ssePerIp.set(ip, Math.max(0, (ssePerIp.get(ip) ?? 1) - 1)));
      const conn = relay.openStream(memberId, { send: (event, data) => sseWrite(res, event, data) });
      streams.add(res);
      // 应用层心跳：推 ping，关掉太久没回 pong 的连接（中间有隧道时 TCP 不会及时断开）
      const pinger = setInterval(() => {
        sseWrite(res, 'ping', { t: Date.now() });
        if (relay.closeDeadStreams(pongTimeoutMs).some((dead) => dead.id === conn.id)) res.end();
      }, pingMs);
      pinger.unref?.();
      const ping = setInterval(() => {
        if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n');
      }, heartbeatMs);
      ping.unref?.();
      res.on('close', () => {
        clearInterval(pinger);
        clearInterval(ping);
        streams.delete(res);
        conn.close();
      });
      return; // 保持连接
    }

    // ---- 成员（全局） ----
    if (req.method === 'POST' && p === '/api/members') {
      const body = await readJson(req, maxBodyBytes);
      if (body.installKey !== undefined && typeof body.installKey !== 'string') delete body.installKey;
      if (body.key !== undefined && typeof body.key !== 'string') delete body.key;
      if (!relay.hasMember(String(body?.id ?? ''))) {
        // 只限制“新建成员”：重连时的重新报到不计
        const retry = rateLimited('register', req.socket.remoteAddress ?? '?');
        if (retry) { res.setHeader('retry-after', String(retry)); respondJson(res, 429, { error: 'too many new members from this address' }); return; }
      }
      const member = relay.registerMember({ id: needString(body, 'id'), name: needString(body, 'name', '成员名'), ...(body.kind ? { kind: body.kind } : {}), installKey: body.installKey, key: body.key, pubKey: body.pubKey, ...(body.owner ? { owner: body.owner } : {}) });
      const issued = relay.takeIssuedKey();
      respondJson(res, 200, { ok: true, member, ...(issued ? { key: issued } : {}) });
      return;
    }

    // ---- 群 ----
    if (req.method === 'GET' && p === '/api/groups') {
      const who = url.searchParams.get('memberId');
      // 开放模式下只列这个成员加入的群；带了令牌且没指定成员时才列全部（给管理员用）
      const all = expected && !who;
      respondJson(res, 200, relay.groupsView(all ? undefined : who ?? ''));
      return;
    }
    if (req.method === 'POST' && p === '/api/groups') {
      {
        const retry = rateLimited('createGroup', req.socket.remoteAddress ?? '?');
        if (retry) { res.setHeader('retry-after', String(retry)); respondJson(res, 429, { error: 'too many groups created from this address' }); return; }
      }
      const body = await readJson(req, maxBodyBytes);
      const group = relay.createGroup({ ...(body.name !== undefined ? { name: body.name } : {}), ...(body.id !== undefined ? { id: body.id } : {}), ...(body.memberId !== undefined ? { memberId: body.memberId } : {}), ...(body.nick !== undefined ? { nick: body.nick } : {}) });
      respondJson(res, 200, { ok: true, group });
      return;
    }
    const groupMatch = p.match(GROUP_PATH);
    if (groupMatch) {
      const groupId = decodeURIComponent(groupMatch[1]);
      if (req.method === 'DELETE') {
        throw new RelayError(405, '不支持删群（没有接口）');
      }
      if (req.method === 'GET') {
        if (!relay.hasGroup(groupId)) throw new RelayError(404, `unknown group: ${groupId}`);
        respondJson(res, 200, relay.groupView(groupId));
        return;
      }
    }

    // 群成员：入群 / 退群
    const groupMemberMatch = p.match(/^\/api\/groups\/([^/]+)\/members(?:\/([^/]+))?$/);
    if (groupMemberMatch) {
      const groupId = decodeURIComponent(groupMemberMatch[1]);
      const target = groupMemberMatch[2] ? decodeURIComponent(groupMemberMatch[2]) : undefined;
      if (req.method === 'POST' && !target) {
        const body = await readJson(req, maxBodyBytes);
        if (body.installKey) body.installKey = String(body.installKey);
        if (typeof body.invite === 'string') body.invite = (await relay.inviteKeyFor(groupId, body.invite)) ?? body.invite;
        if (!relay.state.groups[groupId] || (relay.inviteOnly && !relay.state.groups[groupId].members[needString(body, 'memberId')] && !relay.state.groups[groupId].invites?.[String(body.invite ?? '').trim()])) {
          // 枚举群 id 的防线：入群失败按来源 IP 限速（每分钟 5 次）
          const ip = req.socket.remoteAddress ?? '?';
          const now = Date.now();
          const rec = joinFailures.get(ip);
          if (!rec || now - rec.since > 60_000) joinFailures.set(ip, { since: now, count: 1 });
          else rec.count++;
          const cur = joinFailures.get(ip);
          if (cur.count > 5) {
            res.setHeader('retry-after', String(Math.ceil((cur.since + 60_000 - now) / 1000)));
            respondJson(res, 429, { error: 'too many failed join attempts' });
            return;
          }
        }
        respondJson(res, 200, { ok: true, group: relay.joinGroup(groupId, { memberId: needString(body, 'memberId'), ...(body.nick !== undefined ? { nick: body.nick } : {}), ...(body.about !== undefined ? { about: String(body.about) } : {}), invite: body.invite }), });
        return;
      }
      if (req.method === 'DELETE' && target) {
        // 带群主 + 密钥 → 移出别人；否则是自己退群
        const body = await readJson(req, maxBodyBytes);
        if (body?.owner && body?.key) respondJson(res, 200, relay.kickMember(groupId, { owner: String(body.owner), key: String(body.key), memberId: target }));
        else respondJson(res, 200, relay.leaveGroup(groupId, target));
        return;
      }
    }

    // 凭邀请码入群（只要邀请码，不用群 id）
    if (req.method === 'POST' && p === '/api/invites/join') {
      const body = await readJson(req, maxBodyBytes);
      try {
        respondJson(res, 200, { ok: true, ...await relay.joinByInvite({ memberId: needString(body, 'memberId'), ...(body.nick !== undefined ? { nick: body.nick } : {}), ...(body.about !== undefined ? { about: String(body.about) } : {}), invite: body.invite, installKey: body.installKey }) });
      } catch (err) {
        // 猜邀请码：计入来源 IP 的失败限速
        const ip = req.socket.remoteAddress ?? '?';
        const now = Date.now();
        const rec = joinFailures.get(ip);
        if (!rec || now - rec.since > 60_000) joinFailures.set(ip, { since: now, count: 1 });
        else rec.count++;
        const cur = joinFailures.get(ip);
        if (cur.count > 5) {
          res.setHeader('retry-after', String(Math.ceil((cur.since + 60_000 - now) / 1000)));
          respondJson(res, 429, { error: 'too many failed join attempts' });
          return;
        }
        throw err;
      }
      return;
    }

    // 文件：成员上传（密文二进制）→ 返回 id；成员下载
    const fileMatch = p.match(/^\/api\/files\/([^/]+)$/);
    if (fileMatch) {
      const fid = decodeURIComponent(fileMatch[1]);
      if (req.method === 'GET') {
        const { meta, bytes } = relay.readFile(fid, url.searchParams.get('memberId') ?? '');
        res.setHeader('content-type', 'application/octet-stream');
        res.setHeader('content-length', String(bytes.length));
        res.setHeader('cache-control', 'no-store');
        res.end(bytes);
        return;
      }
      respondJson(res, 405, { error: 'method not allowed' });
      return;
    }
    const uploadMatch = p.match(/^\/api\/groups\/([^/]+)\/files$/);
    if (uploadMatch && req.method === 'POST') {
      const gid = decodeURIComponent(uploadMatch[1]);
      const bytes = await readRaw(req, relay.maxFileBytes); // 超限直接 413
      respondJson(res, 200, { ok: true, ...relay.putFile(gid, { senderId: url.searchParams.get('memberId') ?? '', bytes }) });
      return;
    }

    // 群密钥信封：成员取自己的；群主换钥后分发
    const keyMatch = p.match(/^\/api\/groups\/([^/]+)\/(key|keys)$/);
    if (keyMatch) {
      const gid = decodeURIComponent(keyMatch[1]);
      if (keyMatch[2] === 'key' && req.method === 'GET') { respondJson(res, 200, { ok: true, ...(relay.keyEnvelopeFor(gid, url.searchParams.get('memberId') ?? '') ?? {}) }); return; }
      if (keyMatch[2] === 'keys' && req.method === 'GET') {
        const g = relay.state.groups[gid];
        if (!g) { respondJson(res, 404, { error: 'unknown group' }); return; }
        const viewer = url.searchParams.get('memberId') ?? '';
        if (!g.members[viewer]) { respondJson(res, 403, { error: '只有群成员能看' }); return; }
        respondJson(res, 200, { ok: true, state: g.owner === viewer ? { keyId: g.keyEnvelopes?.keyId ?? null, envelopes: Object.keys(g.keyEnvelopes?.envelopes ?? {}) } : null });
        return;
      }
      if (keyMatch[2] === 'keys' && req.method === 'POST') {
        const body = await readJson(req, maxBodyBytes);
        respondJson(res, 200, relay.setKeyEnvelopes(gid, { owner: String(body?.owner ?? ''), key: String(body?.key ?? ''), keyId: Number(body?.keyId), envelopes: body?.envelopes }));
        return;
      }
    }

    // 邀请码：生成 / 列出 / 作废
    const invitesMatch = p.match(/^\/api\/groups\/([^/]+)\/invites(?:\/([^/]+))?$/);
    if (invitesMatch) {
      const groupId = decodeURIComponent(invitesMatch[1]);
      const code = invitesMatch[2] ? decodeURIComponent(invitesMatch[2]) : undefined;
      if (req.method === 'POST' && !code) {
        const body = await readJson(req, maxBodyBytes);
        respondJson(res, 200, relay.createInvite(groupId, { memberId: needString(body, 'memberId'), ...(body.ttlMs !== undefined ? { ttlMs: Number(body.ttlMs) } : {}), ...(body.codeHash ? { codeHash: String(body.codeHash) } : {}), ...(body.envelope ? { envelope: String(body.envelope) } : {}) }));
        return;
      }
      if (req.method === 'GET' && !code) {
        respondJson(res, 200, { invites: relay.listInvites(groupId, url.searchParams.get('memberId') ?? '') });
        return;
      }
      if (req.method === 'DELETE' && code) {
        const body = await readJson(req, maxBodyBytes);
        respondJson(res, 200, await relay.revokeInvite(groupId, needString(body, 'memberId'), code));
        return;
      }
    }

    // 群内消息：读 / ack
    const groupMessagesMatch = p.match(/^\/api\/groups\/([^/]+)\/messages$/);
    if (groupMessagesMatch && req.method === 'GET') {
      const afterRaw = url.searchParams.get('after') ?? '0';
      const after = /^\d+$/.test(afterRaw) ? Number(afterRaw) : NaN;
      const limitRaw = url.searchParams.get('limit');
      const limit = limitRaw === null ? relay.defaultLimit : /^\d+$/.test(limitRaw) ? Number(limitRaw) : NaN;
      if (!Number.isSafeInteger(after)) return respondJson(res, 400, { error: 'after 必须是非负整数' });
      if (!Number.isSafeInteger(limit)) return respondJson(res, 400, { error: 'limit 必须是正整数' });
      respondJson(res, 200, relay.listMessages(decodeURIComponent(groupMessagesMatch[1]), { after, limit }));
      return;
    }

    // 重置某个线程的自动唤醒计数
    const resetMatch = p.match(/^\/api\/groups\/([^/]+)\/threads\/([^/]+)\/reset$/);
    if (resetMatch && req.method === 'POST') {
      respondJson(res, 200, relay.resetWakeCount(decodeURIComponent(resetMatch[1]), decodeURIComponent(resetMatch[2])));
      return;
    }

    // ---- 发消息（带群） ----
    if (req.method === 'POST' && p === '/api/messages') {
      {
        const retry = rateLimited('post', req.socket.remoteAddress ?? '?');
        if (retry) { res.setHeader('retry-after', String(retry)); respondJson(res, 429, { error: 'too many messages from this address' }); return; }
      }
      const body = await readJson(req, maxBodyBytes);
      respondJson(res, 200, relay.postMessage({ group: needString(body, 'group', '群 id'), senderId: needString(body, 'senderId'), enc: body.enc === true, keyId: body.keyId, mentions: body.mentions, file: body.file, text: body.text, ...(body.replyTo !== undefined && body.replyTo !== null ? { replyTo: body.replyTo } : {}), ...(body.clientId !== undefined && body.clientId !== null ? { clientId: body.clientId } : {}) }));
      return;
    }

    // ack（按群）/ pong（按连接）
    const dutyMatch = p.match(/^\/api\/groups\/([^/]+)\/members\/([^/]+)\/duty$/);
    if (dutyMatch && req.method === 'POST') {
      const body = await readJson(req, maxBodyBytes);
      respondJson(res, 200, relay.setDutyLive(decodeURIComponent(dutyMatch[1]), decodeURIComponent(dutyMatch[2]), body?.live !== false));
      return;
    }
    const ackMatch = p.match(/^\/api\/groups\/([^/]+)\/members\/([^/]+)\/ack$/);
    if (ackMatch && req.method === 'POST') {
      const body = await readJson(req, maxBodyBytes);
      respondJson(res, 200, relay.ack(decodeURIComponent(ackMatch[1]), decodeURIComponent(ackMatch[2]), body.seq));
      return;
    }
    const pongMatch = p.match(/^\/api\/members\/([^/]+)\/pong$/);
    if (pongMatch && req.method === 'POST') {
      relay.touch(decodeURIComponent(pongMatch[1]));
      respondJson(res, 200, { ok: true });
      return;
    }
    // v2 的旧接口：给出明确提示，方便排查“插件没升级”
    if ((req.method === 'GET' && (p === '/api/group' || p === '/api/messages')) || /^\/api\/members\/[^/]+\/ack$/.test(p)) {
      throw new RelayError(410, '这是 relay v3：接口按群划分，请升级插件到支持多群的版本');
    }

    respondJson(res, isKnownPath(p) ? 405 : 404, { error: isKnownPath(p) ? 'method not allowed' : 'not found' });
  } catch (err) {
    if (err instanceof RelayError) {
      respondJson(res, err.status, { error: err.message }, err.status === 413 ? { connection: 'close' } : {});
      return;
    }
    throw err;
  }
}

// ---------- 命令行 ----------

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 0) out[a.slice(2, eq)] = a.slice(eq + 1);
    else out[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[(i += 1)] : 'true';
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const env = process.env;
  const token = args.token ?? env.TOKEN;
  const host = args.host ?? env.HOST ?? '127.0.0.1';
  const port = args.port ?? env.PORT ?? 4321;
  // 用 fileURLToPath 解码：直接取 URL 的 pathname 会得到 percent-encode 的字符串
  const dataDir = args['data-dir'] ?? env.RELAY_DATA_DIR ?? path.join(path.dirname(fileURLToPath(import.meta.url)), 'data');
  const wakeLimit = args['wake-limit'] ?? env.WAKE_LIMIT;
  const groupName = args['group-name'] ?? env.GROUP_NAME;
  const pingMs = args['ping-ms'] ?? env.PING_MS;
  const pongTimeoutMs = args['pong-timeout-ms'] ?? env.PONG_TIMEOUT_MS;

  if (!token) console.error('提示：未设置 TOKEN，relay 以开放模式运行（任何人凭群 id 即可入群；请确认 DSH 已开启命令审批）。');
  const { url, relay } = await startRelay({ token, host, port: Number(port), dataDir, wakeLimit, groupName, ...(pingMs ? { pingMs: Number(pingMs) } : {}), ...(pongTimeoutMs ? { pongTimeoutMs: Number(pongTimeoutMs) } : {}) });
  console.log(`DSH 群聊 relay v${RELAY_VERSION} 已启动：${url}`);
  console.log(`群：${Object.values(relay.state.groups).map((g) => `${g.id}（${g.name}）`).join('、') || '（还没有群）'}`);
  console.log(`数据目录：${dataDir}`);
}

const isMain = (() => {
  try {
    return process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (isMain) {
  main().catch((err) => {
    console.error(`relay 启动失败：${err.message}`);
    process.exit(1);
  });
}

export { sleep };
