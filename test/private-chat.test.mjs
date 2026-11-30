import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { ready, checkRoom, makeIdentity, makeChange, encryptMessage, openMessage, openAttachment, pairId, wrapRecovery, unwrapRecovery } from '../client/js/private-crypto.js';
import { digest, encode, identityProof, loginProof, random, roomProof } from '../client/js/private-protocol.js';

const fresh = () => encode(random());
const origin = 'https://local.melody.test';
const prefix = '/api/private/';
const setupCode = fresh();

await ready;

test('invite-only enrollment and encrypted history survive reconnect, device recovery and membership changes', { timeout: 20_000 }, async (t) => {
  const bundle = await build({
    bundle: true, write: false, format: 'esm', external: ['node:*', 'cloudflare:workers'],
    stdin: { resolveDir: process.cwd(), contents: `
      import { DurableObject } from 'cloudflare:workers';
      import { ChatRoom } from './worker/index.js';
      export { default, PrivateChat } from './worker/index.js';
      export class LegacyFixture extends DurableObject {
        constructor(ctx, env) { super(ctx, env); this.room = new ChatRoom(ctx, env); }
        fetch(request) { return this.room.fetch(request); }
        seedProfile(hash) { return this.room.tagForHash(hash); }
      }
    ` },
  });
  const local = new Miniflare({
    modules: true, script: bundle.outputFiles[0].text,
    compatibilityDate: '2024-09-23', compatibilityFlags: ['nodejs_compat'],
    durableObjects: { CHAT_ROOM: { className: 'LegacyFixture', useSQLite: true }, PRIVATE_CHAT: { className: 'PrivateChat', useSQLite: true } },
    bindings: { MELODY_SETUP_HASH: await digest(new TextEncoder().encode(setupCode)) },
  });
  t.after(() => local.dispose());

  async function request(path, data, account, status = 200, isBytes = false) {
    const headers = { Origin: origin };
    if (account?.cookie) headers.Cookie = account.cookie;
    const file = data instanceof FormData;
    if (data !== undefined && !file) headers['Content-Type'] = 'application/json';
    const body = data === undefined || file || typeof data === 'string' ? data : JSON.stringify(data);
    const response = await local.dispatchFetch(`${origin}${prefix}${path}`, { method: data === undefined ? 'GET' : 'POST', body, headers });
    const value = isBytes && response.ok ? await response.arrayBuffer() : await response.json();
    assert.equal(response.status, status, `${path}: ${value.error || ''}`);
    if (account && response.headers.has('Set-Cookie')) account.cookie = response.headers.get('Set-Cookie').split(';')[0];
    return value;
  }

  function person(name, seed = fresh()) {
    const keys = makeIdentity(seed);
    const info = { id: keys.id, name, box: keys.box };
    return { ...info, seed, keys, proof: keys.sign(identityProof(info)) };
  }
  function register(user, code, setup, status, legacy) {
    const { id, name, box, proof } = user;
    return request('register', { id, name, box, proof, code, setup, legacy }, user, status);
  }
  const admin = person('Melody');
  assert.deepEqual(await request('status'), { setup: true });
  assert.equal((await local.dispatchFetch(`${origin}/legacy`, { redirect: 'manual' })).status, 302);
  assert.equal((await local.dispatchFetch(`${origin}/internal/private-profile`, { method: 'POST' })).status, 404);
  await request('rooms', undefined, null, 401);
  await register(admin, fresh(), true, 403);

  // Seed one real v1 profile in the legacy namespace, using its unchanged allocator.
  const legacy = 'ab'.repeat(32);
  const old = await local.getDurableObjectNamespace('CHAT_ROOM');
  const legacyRow = await old.get(old.idFromName('chat-room')).seedProfile(createHash('sha256').update(legacy).digest('hex'));
  const profile = await register(admin, setupCode, true, 200, legacy);
  assert.equal(profile.tag, legacyRow);
  assert.equal(profile.admin, 1);
  assert.deepEqual(await request('status'), { setup: false });
  await register(person('Another admin'), setupCode, true, 409);

  const { code: shared } = await request('invites', { label: 'One use' }, admin);
  const candidates = [person('First'), person('Second')];
  const attempts = await Promise.all(candidates.map(async (user) => {
    const { id, name, box, proof } = user;
    const result = await local.dispatchFetch(`${origin}${prefix}register`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ id, name, box, proof, code: shared, setup: false }),
    });
    if (result.ok) user.cookie = result.headers.get('Set-Cookie').split(';')[0];
    await result.json();
    return result.status;
  }));
  assert.deepEqual(attempts.sort(), [200, 403]);
  const member = candidates.find(user => user.cookie);
  const outsider = person('Other person');
  const { code } = await request('invites', { label: 'Outsider' }, admin);
  await register(outsider, code, false, 200);
  await request('invites', { label: 'Denied' }, member, 403);

  const room = { id: `${admin.id}.${crypto.randomUUID()}`, owner: admin.id, name: 'Persistent', kind: 'group' };
  room.signature = admin.keys.sign(roomProof(room));
  await request('rooms', room, admin);
  const path = `rooms/${room.id}`;
  async function snapshot(user = admin) {
    const value = await request(path, undefined, user);
    checkRoom(value, user.id);
    return value;
  }
  async function send(value, message, file = null) {
    const payload = await encryptMessage(value, admin.keys, message, file);
    await request(`${path}/messages`, payload, admin);
    return payload;
  }
  await send(await snapshot(), 'Before joining');
  await request(`${path}/members`, makeChange(await snapshot(), admin.keys, 'add', member), admin);
  const joined = await snapshot(member);
  assert.equal(joined.members.length, 2);
  const socketUpgrade = await local.dispatchFetch(`${origin}${prefix}stream`, { headers: { Upgrade: 'websocket', Cookie: member.cookie, Origin: origin } });
  assert.equal(socketUpgrade.status, 101);
  socketUpgrade.webSocket.accept();
  const notification = new Promise(resolve => socketUpgrade.webSocket.addEventListener('message', event => resolve(JSON.parse(event.data)), { once: true }));
  const bytes = new Uint8Array(600 * 1024).fill(77);
  const file = new File([bytes], 'private-name.bin');
  const payload = await send(joined, 'While in the group', file);
  assert.equal((await notification).room, room.id);
  socketUpgrade.webSocket.close(1000, 'Offline');
  const history = async (user, cursor = '') => (await request(`${path}/messages${cursor}`, undefined, user)).messages;
  const received = await history(member);
  assert.equal(received.length, 1);
  const [message] = received;
  assert.ok(!JSON.stringify(received).includes(file.name));
  assert.equal(openMessage(room.id, member.keys, message).text, 'While in the group');
  const attachmentPath = `${path}/file/${message.id}`;
  await request(attachmentPath, undefined, outsider, 404);
  const saved = await request(attachmentPath, undefined, member, 200, true);
  assert.deepEqual(await openAttachment(room.id, member.keys, message, saved), bytes);
  const retry = await request(`${path}/messages`, payload, admin);
  assert.equal(retry.seq, message.seq);

  await send(await snapshot(), 'While offline');
  const later = await history(member, `?after=${message.seq}`);
  assert.equal(openMessage(room.id, member.keys, later[0]).text, 'While offline');
  await request(`${path}/members`, makeChange(await snapshot(member), member.keys, 'remove', member), member);
  const current = await snapshot();
  assert.throws(() => checkRoom({ ...current, members: joined.members }, admin.id), /名单/);
  assert.throws(() => checkRoom({ ...current, changes: joined.changes }, admin.id), /名单/);
  const stale = await encryptMessage(joined, admin.keys, 'Do not send to old roster', null);
  await request(`${path}/messages`, stale, admin, 409);
  await send(current, 'While outside the group');
  assert.equal((await history(member)).length, 2);
  await request(attachmentPath, undefined, member, 200, true);
  await request(`${path}/members`, makeChange(await snapshot(), admin.keys, 'add', member), admin);
  await send(await snapshot(), 'After rejoining');
  assert.deepEqual((await history(member)).map(msg => openMessage(room.id, member.keys, msg).text), ['While in the group', 'While offline', 'After rejoining']);

  const deviceCode = fresh();
  const pair = await pairId(deviceCode);
  await request('pair', { id: pair, payload: wrapRecovery(deviceCode, pair, member.seed) }, member);
  const { payload: transfer } = await request('pair/take', { id: pair });
  await request('pair/take', { id: pair }, null, 404);
  assert.ok(!transfer.includes(member.seed));
  const otherDevice = person(member.name, unwrapRecovery(deviceCode, pair, transfer));
  const { challenge } = await request('challenge', { id: otherDevice.id });
  const login = { id: otherDevice.id, challenge, proof: otherDevice.keys.sign(loginProof(origin, challenge)) };
  const recovered = await request('login', login, otherDevice);
  assert.equal(recovered.tag, (await request('me', undefined, member)).tag);
  await request('login', login, null, 401);
  assert.deepEqual(await openAttachment(room.id, otherDevice.keys, message, await request(attachmentPath, undefined, otherDevice, 200, true)), bytes);
  const keyBefore = openMessage(room.id, otherDevice.keys, (await history(otherDevice))[0]);
  assert.deepEqual(keyBefore, { text: 'While in the group', attachment: { name: file.name, type: '' } });
});
