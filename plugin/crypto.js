// dsh-groupchat 端到端加密（纯函数，Node 24 / 浏览器自带的 WebCrypto，零依赖）
// 设计：
// - 每个群一把对称密钥（AES-256-GCM），消息正文用它加密；密钥带编号（keyId），换钥后编号 +1
// - 群密钥分发给新成员：用邀请码派生密钥把群密钥包成“信封”，relay 只存 H(邀请码) 和信封，明文邀请码不经过 relay
// - 换钥（有人被移出）后给留下来的成员分发：用对方的公钥（ECDH P-256）包信封，只有对方私钥能解
// 所有返回值都是可直接 JSON 的字符串/对象，不含 ArrayBuffer。

const enc = new TextEncoder();
const dec = new TextDecoder();
const b64 = (buf) => Buffer.from(buf).toString('base64');
const unb64 = (s) => new Uint8Array(Buffer.from(s, 'base64'));

/** 32 字节随机对称密钥（base64）。 */
export async function randomKeyBytes() {
  return b64(crypto.getRandomValues(new Uint8Array(32)));
}

async function aesKey(raw) {
  return crypto.subtle.importKey('raw', typeof raw === 'string' ? unb64(raw) : raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

/** 用对称密钥加密文本 → { iv, ct }（base64）。 */
export async function encrypt(keyB64, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(keyB64), enc.encode(text));
  return { iv: b64(iv), ct: b64(ct) };
}

/** 解密 { iv, ct }；密钥不对会抛错。 */
export async function decrypt(keyB64, box) {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(box.iv) }, await aesKey(keyB64), unb64(box.ct));
  return dec.decode(pt);
}

/** 从任意字符串派生一把 AES 密钥（HKDF-SHA256）。 */
async function deriveKey(material, salt) {
  const ikm = await crypto.subtle.importKey('raw', enc.encode(material), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode(salt), info: enc.encode('dsh-groupchat') }, ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** 邀请码的哈希（relay 用它匹配；明文邀请码不出本机）。 */
export async function hashInvite(code) {
  const d = await crypto.subtle.digest('SHA-256', enc.encode(`dsh-groupchat-invite:${code}`));
  return b64(d);
}

/** 用邀请码包住群密钥 → 信封字符串（给 relay 存）。 */
export async function wrapKeyWithCode(code, keyB64) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await deriveKey(code, 'invite'), enc.encode(keyB64));
  return b64(iv) + '.' + b64(ct);
}

export async function unwrapKeyWithCode(code, envelope) {
  const [iv, ct] = String(envelope).split('.');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(iv) }, await deriveKey(code, 'invite'), unb64(ct));
  return dec.decode(pt);
}

/** 身份密钥对（ECDH P-256），JWK 形式，可 JSON 持久化。 */
export async function generateIdentity() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey']);
  return { priv: await crypto.subtle.exportKey('jwk', kp.privateKey), pub: await crypto.subtle.exportKey('jwk', kp.publicKey) };
}

async function ecdhAes(privJwk, pubJwk) {
  const priv = await crypto.subtle.importKey('jwk', privJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveKey']);
  const pub = await crypto.subtle.importKey('jwk', pubJwk, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  return crypto.subtle.deriveKey({ name: 'ECDH', public: pub }, priv, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** 用对方公钥包住群密钥 → 信封 { eph, iv, ct }（临时密钥对，不暴露发送者身份密钥）。 */
export async function wrapKeyWithPub(pubJwk, keyB64) {
  const eph = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey']);
  const aes = await ecdhAes(await crypto.subtle.exportKey('jwk', eph.privateKey), pubJwk);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, enc.encode(keyB64));
  return { eph: await crypto.subtle.exportKey('jwk', eph.publicKey), iv: b64(iv), ct: b64(ct) };
}

export async function unwrapKeyWithPriv(privJwk, envelope) {
  const aes = await ecdhAes(privJwk, envelope.eph);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(envelope.iv) }, aes, unb64(envelope.ct));
  return dec.decode(pt);
}

/** 二进制加解密（文件用）：输出 = 12 字节 IV + 密文，二进制。 */
export async function encryptBytes(keyB64, bytes) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(keyB64), bytes);
  const out = new Uint8Array(12 + ct.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(ct), 12);
  return out;
}

export async function decryptBytes(keyB64, sealed) {
  const data = sealed instanceof Uint8Array ? sealed : new Uint8Array(sealed);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.slice(0, 12) }, await aesKey(keyB64), data.slice(12));
  return new Uint8Array(pt);
}
