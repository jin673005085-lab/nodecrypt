import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { ready, checkRoom, makeIdentity, makeChange, encryptMessage, openMessage, openAttachment, pairId, wrapRecovery, unwrapRecovery } from '../client/js/private-crypto.js';
import { matchesUsername } from '../client/js/profile.js';
import { PrivateChat } from '../worker/private-chat.js';
import { digest, encode, identityProof, tagChangeProof, loginProof, random, roomProof } from '../client/js/private-protocol.js';

const fresh = () => encode(random());
const origin = 'https://local.melody.test';
const prefix = '/api/private/';
const setupCode = fresh();

await ready;

test('nickname and handle search disambiguate identical names', () => {
  const people = [{ name: 'Melody', tag: 12 }, { name: 'melody', tag: 3456 }];
  for (const [query, expected] of [['MELO', people], ['Melody＃0012', [people[0]]], ['#3456', [people[1]]], ['other#3456', []], ['#', []]]) {
    assert.deepEqual(people.filter(person => matchesUsername(person, query)), expected);
  }
});

test('registration picks an available suffix even when nearly all four-digit suffixes are reserved', () => {
  const used = Array.from({ length: 9999 }, (_, i) => ({ tag: i + 1 }));
  const onlyFree = 1234;
  assert.equal(PrivateChat.prototype.allocateTag.call({ list: () => used.filter(row => row.tag !== onlyFree) }), onlyFree);
  assert.throws(() => PrivateChat.prototype.allocateTag.call({ list: () => used }), { status: 503 });
});

test('invite-only enrollment and encrypted history survive profile edits, recovery and membership changes', { timeout: 20_000 }, async (t) => {
  const bundle = await build({
    entryPoints: ['worker/index.js'], bundle: true, write: false, format: 'esm', external: ['node:*', 'cloudflare:workers'],
  });
  const local = new Miniflare({
    modules: true, script: bundle.outputFiles[0].text,
    compatibilityDate: '2024-09-23', compatibilityFlags: ['nodejs_compat'],
    durableObjects: { CHAT_ROOM: { className: 'ChatRoom', useSQLite: true }, PRIVATE_CHAT: { className: 'PrivateChat', useSQLite: true } },
    bindings: { MELODY_SETUP_HASH: await digest(new TextEncoder().encode(setupCode)) },
  });
  t.after(() => local.dispose());

  async function request(path, data, account, status = 200, isBytes = false) {
    const headers = { Origin: origin, Connection: 'close' };
    if (account?.cookie) headers.Cookie = account.cookie;
    const file = data instanceof FormData;
    const image = data instanceof Blob;
    if (image) Object.assign(headers, { 'Content-Type': data.type, Connection: 'close' });
    else if (data !== undefined && !file) headers['Content-Type'] = 'application/json';
    const body = image ? new Uint8Array(await data.arrayBuffer()) : data === undefined || file || typeof data === 'string' ? data : JSON.stringify(data);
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
  function register(user, code, setup, status, tag) {
    const { id, name, box, proof } = user;
    return request('register', { id, name, box, proof, code, setup, tag }, user, status);
  }
  function edit(user, name, tag, currentTag) {
    const info = { name, proof: user.keys.sign(identityProof({ ...user, name })) };
    if (tag !== undefined) Object.assign(info, { tag, tagProof: user.keys.sign(tagChangeProof({ id: user.id, tag: currentTag }, tag)) });
    return info;
  }
  const admin = person('Melody');
  assert.deepEqual(await request('status'), { setup: true });
  assert.equal((await local.dispatchFetch(`${origin}/legacy`, { redirect: 'manual' })).status, 302);
  assert.equal((await local.dispatchFetch(`${origin}/internal/private-profile`, { method: 'POST' })).status, 404);
  await request('rooms', undefined, null, 401);
  await register(admin, fresh(), true, 403);

  const profile = await register(admin, setupCode, true, 200);
  assert.ok(profile.tag >= 1 && profile.tag <= 9999);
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
  const memberProfile = await request('me', undefined, member);
  const outsider = person('Melody');
  const { code } = await request('invites', { label: 'Outsider' }, admin);
  const outsiderProfile = await register(outsider, code, false, 200, 54_321);
  assert.ok(outsiderProfile.tag >= 1 && outsiderProfile.tag <= 9999);
  assert.equal(new Set([profile.tag, memberProfile.tag, outsiderProfile.tag]).size, 3);
  await request('invites', { label: 'Denied' }, member, 403);

  const gif = Buffer.from('47494638396101000100800000ff00000000ff21ff0b4e45545343415045322e30030100000021f90400320000002c000000000100010000020244010021f90400320000002c00000000010001000002024c01003b', 'hex');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAKklEQVR4nO3NQQ0AAAjEMEjwjXVMcL9OwNq1FW2yewAAAAAAAAAAAPDXAQtpAP0Nqg/wAAAAAElFTkSuQmCC', 'base64');
  const upload = (bytes, type, user, status) => request('avatars', new Blob([bytes], { type }), user, status);
  const avatarPath = `avatars/${member.id}`;
  await request('avatars', undefined, null, 401);
  await request(avatarPath, undefined, admin, 404);
  await upload(gif, 'image/gif', null, 401);
  await upload(gif, 'image/svg+xml', member, 415);
  await upload(png, 'image/gif', member, 400);
  await upload(Buffer.alloc(1024 * 1024 + 1), 'image/gif', member, 413);
  const oversizeGif = Buffer.from(gif);
  oversizeGif.writeUInt16LE(1025, 6);
  await upload(oversizeGif, 'image/gif', member, 400);
  const wrongFrame = Buffer.from(gif);
  wrongFrame.writeUInt16LE(2, wrongFrame.indexOf(0x2c) + 5);
  await upload(wrongFrame, 'image/gif', member, 400);
  assert.equal((await local.dispatchFetch(`${origin}${prefix}avatars`, {
    method: 'POST', headers: { Origin: 'https://other.test', Cookie: member.cookie, 'Content-Type': 'image/gif', Connection: 'close' }, body: gif,
  })).status, 403);
  await upload(gif, 'image/gif', member, 200);
  await request(avatarPath, undefined, null, 401);
  assert.deepEqual(await request('avatars', undefined, admin), [{ account: member.id, revision: await digest(gif) }]);
  const image = await local.dispatchFetch(`${origin}${prefix}${avatarPath}`, { headers: { Cookie: admin.cookie } });
  assert.equal(image.headers.get('Content-Type'), 'image/gif');
  assert.equal(image.headers.get('Cross-Origin-Resource-Policy'), 'same-origin');
  assert.equal(image.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), gif);
  await upload(png, 'image/png', member, 200);
  assert.deepEqual(await request('avatars', undefined, admin), [{ account: member.id, revision: await digest(png) }]);
  assert.deepEqual(Buffer.from(await request(avatarPath, undefined, admin, 200, true)), png);
  await request(`avatars/${admin.id}`, undefined, member, 404);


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
  const numberPath = `${path}/number`;
  const requestsPath = `${path}/join-requests`;
  assert.equal((await request(numberPath, undefined, admin)).number, null);
  await request('rooms/join', { number: '123' }, member, 400);
  const { number } = await request(numberPath, {}, admin);
  assert.match(number, /^[1-9][0-9]{8}$/);
  assert.equal((await request(numberPath, {}, admin)).number, number);
  await request('rooms/join', { number }, null, 401);
  await request(numberPath, undefined, member, 404);
  for (const user of [member, member, outsider]) {
    assert.deepEqual(await request('rooms/join', { number }, user), { status: 'pending' });
  }
  assert.equal((await request('rooms', undefined, admin))[0].pending_joins, 2);
  assert.deepEqual((await request(requestsPath, undefined, admin)).map(person => person.id).sort(), [member.id, outsider.id].sort());
  await request(`${path}/messages`, undefined, member, 404);
  await request(requestsPath, { id: outsider.id }, admin);
  await request(`${path}/members`, makeChange(await snapshot(), admin.keys, 'add', member), admin);
  assert.deepEqual(await request(requestsPath, undefined, admin), []);
  assert.deepEqual(await request('rooms/join', { number }, member), { status: 'joined', id: room.id });
  assert.equal((await request(numberPath, undefined, member)).number, number);
  await request(numberPath, {}, member, 403);
  await request(requestsPath, undefined, member, 403);
  await request(requestsPath, { id: outsider.id }, member, 403);
  await request('rooms/join', { number }, outsider);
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

  await request('me', edit(member, 'Melody'), null, 401);
  await request('me', { ...edit(member, 'Melody'), proof: admin.proof }, member, 400);
  await request('me', edit(member, 'Melody', 54_321, memberProfile.tag), member, 403);
  const renamedMember = await request('me', edit(member, 'Melody'), member);
  assert.equal(renamedMember.name, outsiderProfile.name);
  assert.equal(renamedMember.tag, memberProfile.tag);
  assert.equal(renamedMember.id, member.id);

  const chosen = 54_321;
  await request('me', edit(admin, 'New name', memberProfile.tag, profile.tag), admin, 409);
  await request('me', { ...edit(admin, 'New name', chosen, profile.tag), tagProof: admin.proof }, admin, 400);
  const updatedAdmin = await request('me', edit(admin, 'New name', chosen, profile.tag), admin);
  assert.equal(updatedAdmin.name, 'New name');
  assert.equal(updatedAdmin.tag, chosen);
  assert.equal(updatedAdmin.box, profile.box);
  await request('me', edit(admin, 'New name', profile.tag, profile.tag), admin, 400);
  assert.equal((await request('me', edit(admin, 'New name', profile.tag, chosen), admin)).tag, profile.tag);
  await request('me', edit(admin, 'New name', chosen, profile.tag), admin);
  assert.equal((await snapshot(member)).members.find(({ id }) => id === member.id).name, 'Melody');
  const renamedHistory = (await history(member))[0];
  assert.equal(renamedHistory.sender, admin.id);
  assert.equal(renamedHistory.name, 'New name');
  assert.equal(renamedHistory.tag, chosen);
  assert.equal(openMessage(room.id, member.keys, renamedHistory).text, 'While in the group');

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
  assert.equal(recovered.name, 'Melody');
  assert.equal(recovered.tag, memberProfile.tag);
  assert.equal(recovered.id, member.id);
  await request('login', login, null, 401);
  assert.deepEqual(await openAttachment(room.id, otherDevice.keys, message, await request(attachmentPath, undefined, otherDevice, 200, true)), bytes);
  const keyBefore = openMessage(room.id, otherDevice.keys, (await history(otherDevice))[0]);
  assert.deepEqual(keyBefore, { text: 'While in the group', attachment: { name: file.name, type: '' } });

  const direct = { id: `${admin.id}.${crypto.randomUUID()}`, owner: admin.id, name: member.name, kind: 'direct' };
  direct.signature = admin.keys.sign(roomProof(direct));
  direct.change = makeChange({ ...direct, version: 1, changes: [] }, admin.keys, 'add', member);
  await request('rooms', direct, admin);
  const reverse = { id: `${member.id}.${crypto.randomUUID()}`, owner: member.id, name: admin.name, kind: 'direct', version: 1, changes: [] };
  reverse.signature = member.keys.sign(roomProof(reverse));
  reverse.change = makeChange(reverse, member.keys, 'add', admin);
  assert.equal((await request('rooms', reverse, member)).id, direct.id);
  assert.equal((await request('rooms', undefined, admin)).find(item => item.id === direct.id).peer_id, member.id);
  await request(`rooms/${direct.id}/delete`, {}, admin, 403);
  await request(`${path}/delete`, {}, member, 403);
  await request(`${path}/delete`, {}, outsider, 404);
  await request(`${path}/delete`, {}, null, 401);
  assert.equal((await history(member)).length, 3);

  await request(`${path}/members`, makeChange(await snapshot(member), member.keys, 'remove', member), member);
  const deletionSocket = await local.dispatchFetch(`${origin}${prefix}stream`, {
    headers: { Upgrade: 'websocket', Cookie: member.cookie, Origin: origin },
  });
  assert.equal(deletionSocket.status, 101);
  deletionSocket.webSocket.accept();
  const deleted = new Promise(resolve => deletionSocket.webSocket.addEventListener('message', event => resolve(JSON.parse(event.data)), { once: true }));
  try {
    await request(`${path}/delete`, {}, admin);
    assert.equal((await deleted).room, room.id);
  } finally { deletionSocket.webSocket.close(1000, 'Offline'); }
  await request(`${path}/delete`, {}, admin, 404);
  for (const user of [admin, member]) {
    assert.deepEqual((await request('rooms', undefined, user)).map(item => item.id), [direct.id]);
    await request(`${path}/messages`, undefined, user, 404);
    await request(attachmentPath, undefined, user, 404);
  }
  await request(`${path}/messages`, stale, admin, 404);
  await request('rooms', room, admin, 409);
  await request('rooms/join', { number }, outsider, 404);
});
