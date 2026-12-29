// 端到端加解密模块的测试。运行：node --test relay/crypto.test.mjs
import assert from 'node:assert/strict';
import test from 'node:test';
import { encryptBytes, decryptBytes, randomKeyBytes, encrypt, decrypt, hashInvite, wrapKeyWithCode, unwrapKeyWithCode, generateIdentity, wrapKeyWithPub, unwrapKeyWithPriv } from '../plugin/crypto.js';

test('对称加解密：同一把钥匙能解开，换钥匙解不开；同一明文两次密文不同', async () => {
  const key = await randomKeyBytes();
  const a = await encrypt(key, '**加粗** 和表格\n| a | b |');
  const b = await encrypt(key, '**加粗** 和表格\n| a | b |');
  assert.notEqual(a.ct, b.ct, '随机 IV');
  assert.equal(await decrypt(key, a), '**加粗** 和表格\n| a | b |');
  const other = await randomKeyBytes();
  await assert.rejects(decrypt(other, a));
});

test('邀请码包钥匙：relay 只见哈希和信封；拿明文邀请码能解开，拿错码解不开', async () => {
  const key = await randomKeyBytes();
  const code = 'egy3yk8vey';
  const h = await hashInvite(code);
  assert.equal(h.length, 44);
  assert.equal(await hashInvite(code), h, '哈希稳定');
  const envelope = await wrapKeyWithCode(code, key);
  assert.equal(await unwrapKeyWithCode(code, envelope), key);
  await assert.rejects(unwrapKeyWithCode('egy3yk8veX', envelope));
  assert.ok(!envelope.includes(key) && !h.includes(code), '信封/哈希里没有明文');
});

test('公钥包钥匙（换钥用）：只有对应私钥能解开', async () => {
  const alice = await generateIdentity();
  const bob = await generateIdentity();
  const key = await randomKeyBytes();
  const env = await wrapKeyWithPub(bob.pub, key);
  assert.equal(await unwrapKeyWithPriv(bob.priv, env), key);
  await assert.rejects(unwrapKeyWithPriv(alice.priv, env));
  assert.ok(JSON.stringify(env).length < 400, '信封够小');
});

test('二进制加解密（文件）：任意字节往返；密钥不对解不开', async () => {
  const key = await randomKeyBytes();
  const bytes = Uint8Array.from({ length: 70_000 }, (_, i) => (i * 7 + 3) & 255);
  const sealed = await encryptBytes(key, bytes);
  assert.equal(sealed.length, bytes.length + 28, 'IV 12 + GCM tag 16');
  assert.deepEqual([...await decryptBytes(key, sealed)], [...bytes]);
  await assert.rejects(decryptBytes(await randomKeyBytes(), sealed));
});
