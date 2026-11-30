import sodium from 'libsodium-wrappers';
import { decode, digest, encode, identityProof, isId, memberProof, messageContext, messageProof, random, roomProof, tuple } from './private-protocol.js';

export const ready = sodium.ready;
const utf8 = new TextDecoder('utf-8', { fatal: true });

export function makeIdentity(seed) {
  if (!isId(seed)) throw new Error('恢复密钥格式不正确');
  const master = decode(seed);
  try {
    const signing = sodium.crypto_sign_seed_keypair(sodium.crypto_kdf_derive_from_key(32, 1, 'Melody01', master));
    const box = sodium.crypto_box_seed_keypair(sodium.crypto_kdf_derive_from_key(32, 2, 'Melody01', master));
    return {
      id: encode(signing.publicKey), box: encode(box.publicKey),
      sign: (fields) => encode(sodium.crypto_sign_detached(tuple(fields), signing.privateKey)),
      open: (value) => sodium.crypto_box_seal_open(decode(value), box.publicKey, box.privateKey),
    };
  } finally { sodium.memzero(master); }
}

function verified(id, fields, signature) {
  try {
    return isId(id) && sodium.crypto_sign_verify_detached(decode(signature), tuple(fields), decode(id));
  } catch { return false; }
}

export function verifiedPerson(person) {
  return isId(person?.box) && Number.isSafeInteger(person.tag) && person.tag > 0 && verified(person.id, identityProof(person), person.proof);
}

export function makeChange(room, identity, action, target) {
  const change = {
    version: room.version + 1, previous: room.changes.at(-1)?.signature ?? room.signature,
    actor: identity.id, action, target: target.id, box: action === 'add' ? target.box : null,
  };
  return { ...change, signature: identity.sign(memberProof(room.id, change)) };
}

export function checkRoom(room, account) {
  if (typeof room.id !== 'string' || !room.id.startsWith(`${room.owner}.`) || !verified(room.owner, roomProof(room), room.signature)) throw new Error('会话签名验证失败');
  if (!room.active) return;
  const keys = new Map([[room.owner, null]]);
  let previous = room.signature;
  let version = 1;
  // The signed chain includes removals, so an old grant cannot be replayed at a newer version.
  for (const change of room.changes) {
    const authorized = change.target !== room.owner && (change.action === 'add'
      ? change.actor === room.owner && !keys.has(change.target) && isId(change.box)
      : change.action === 'remove' && change.box === null && keys.has(change.target) && (change.actor === room.owner || change.actor === change.target));
    if (!authorized || !isId(change.target) || change.version !== ++version || change.previous !== previous || !verified(change.actor, memberProof(room.id, change), change.signature)) {
      throw new Error('成员变更签名验证失败');
    }
    if (change.action === 'add') keys.set(change.target, change.box);
    else keys.delete(change.target);
    previous = change.signature;
  }
  if (version !== room.version || !keys.has(account) || keys.size !== room.members.length || new Set(room.members.map(person => person.id)).size !== keys.size || room.members.some(person => {
    return !verifiedPerson(person) || !keys.has(person.id) || (person.id !== room.owner && keys.get(person.id) !== person.box);
  })) throw new Error('成员名单验证失败');
  return { version, signature: previous };
}

function encrypt(bytes, key, context) {
  const nonce = crypto.getRandomValues(new Uint8Array(24));
  const cipher = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(bytes, tuple(context), null, nonce, key);
  const result = new Uint8Array(nonce.length + cipher.length);
  result.set(nonce);
  result.set(cipher, nonce.length);
  return result;
}

function decrypt(bytes, key, context) {
  return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, bytes.subarray(24), tuple(context), bytes.subarray(0, 24), key);
}

export async function encryptMessage(room, identity, messageText, file) {
  const id = crypto.randomUUID();
  const key = random();
  try {
    const context = (role) => messageContext(room.id, identity.id, id, role);
    const contents = { text: messageText, attachment: file && { name: file.name.slice(0, 255), type: file.type.slice(0, 120) } };
    const bytes = file && encrypt(new Uint8Array(await file.arrayBuffer()), key, context('attachment'));
    const message = {
      id, version: room.version, body: encode(encrypt(tuple(contents), key, context('message'))),
      file: bytes ? await digest(bytes) : null,
      keys: [...room.members].sort((a, b) => a.id < b.id ? -1 : 1).map(({ id, box }) => ({ id, sealed: encode(sodium.crypto_box_seal(key, decode(box))) })),
    };
    message.signature = identity.sign(messageProof(room.id, identity.id, message));
    if (!bytes) return JSON.stringify(message);
    const form = new FormData();
    form.set('message', JSON.stringify(message));
    form.set('attachment', new Blob([bytes], { type: 'application/octet-stream' }), 'encrypted.bin');
    return form;
  } finally { sodium.memzero(key); }
}

export function openMessage(room, identity, message) {
  if (!verifiedPerson({ ...message, id: message.sender }) || !verified(message.sender, messageProof(room, message.sender, message), message.signature)) throw new Error('消息签名验证失败');
  const key = identity.open(message.sealed);
  try {
    const contents = JSON.parse(utf8.decode(decrypt(decode(message.body), key, messageContext(room, message.sender, message.id, 'message'))));
    if (typeof contents.text !== 'string' || (message.file && typeof contents.attachment?.name !== 'string')) throw new Error('消息格式不正确');
    return contents;
  } finally { sodium.memzero(key); }
}

export async function openAttachment(room, identity, message, bytes) {
  if (await digest(bytes) !== message.file) throw new Error('附件校验失败');
  const key = identity.open(message.sealed);
  try {
    return decrypt(new Uint8Array(bytes), key, messageContext(room, message.sender, message.id, 'attachment'));
  } finally { sodium.memzero(key); }
}

export function pairId(code) {
  if (!isId(code)) throw new Error('设备配对码无效');
  return digest(tuple(['melody-pair-1', code]));
}

export function wrapRecovery(code, id, seed) {
  return encode(encrypt(decode(seed), decode(code), ['melody-pair-1', id]));
}

export function unwrapRecovery(code, id, payload) {
  return encode(decrypt(decode(payload), decode(code), ['melody-pair-1', id]));
}
