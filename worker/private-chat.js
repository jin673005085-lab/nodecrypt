import { randomInt, timingSafeEqual } from 'node:crypto';
import {
  MAX_AVATAR, MAX_AVATAR_EDGE, AVATAR_TYPES, MAX_FILE, MAX_MEMBERS, MAX_TAG, SESSION_SECONDS, isId, isUuid, encode, random, digest, text,
  identityProof, tagChangeProof, roomProof, memberProof, messageProof, loginProof, verify,
} from '../client/js/private-protocol.js';

const mount = '/api/private/';
const cookie = '__Host-melody';
const fileChunk = 512 * 1024;
const maxPayload = MAX_FILE + 96 * 1024;
const maxName = 40;
const now = () => Math.floor(Date.now() / 1000);
const hash = (value) => digest(text.encode(value));
const json = (body, status = 200, headers) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const memberSQL = `SELECT a.id, a.name, a.tag, a.box, a.proof
  FROM members m JOIN accounts a ON a.id = m.account WHERE m.room = ? AND m.active = 1 ORDER BY a.id`;

async function readBody(request, limit) {
  if (!request.body || Number(request.headers.get('Content-Length')) > limit) fail(413, '请求内容过大');
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) { await reader.cancel(); fail(413, '请求内容过大'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return new Blob(chunks);
}

function avatarDimensions(bytes, type) {
  const data = new DataView(bytes);
  const end = data.byteLength;
  if (type === 'image/gif' && end >= 14 && data.getUint32(0) === 0x47494638 &&
      [0x3761, 0x3961].includes(data.getUint16(4)) && data.getUint8(end - 1) === 0x3b) {
    const width = data.getUint16(6, true);
    const height = data.getUint16(8, true);
    if (!width || !height || Math.max(width, height) > MAX_AVATAR_EDGE) return [];
    let offset = 13 + gifColorTable(data.getUint8(10));
    let canvasPixels = 0;
    while (offset < end - 1) {
      const block = data.getUint8(offset++);
      if (block === 0x2c && offset + 10 < end) {
        const x = data.getUint16(offset, true);
        const y = data.getUint16(offset + 2, true);
        const w = data.getUint16(offset + 4, true);
        const h = data.getUint16(offset + 6, true);
        if (!w || !h || x + w > width || y + h > height) return [];
        canvasPixels += width * height;
        if (canvasPixels > 64 * 1024 * 1024) return [];
        offset += 10 + gifColorTable(data.getUint8(offset + 8));
      } else if (block === 0x21 && offset < end - 1) {
        offset++;
      } else return [];
      while (offset < end && data.getUint8(offset)) offset += 1 + data.getUint8(offset);
      offset++;
    }
    if (offset === end - 1 && canvasPixels) return [width, height];
  }
  if (type === 'image/png' && end >= 45 && data.getUint32(0) === 0x89504e47 &&
      data.getUint32(4) === 0x0d0a1a0a && data.getUint32(8) === 13 && data.getUint32(12) === 0x49484452 &&
      data.getUint32(end - 8) === 0x49454e44) {
    return [data.getUint32(16), data.getUint32(20)];
  }
  if (type === 'image/jpeg' && end >= 12 && data.getUint16(0) === 0xffd8 && data.getUint16(end - 2) === 0xffd9) {
    for (let offset = 2; offset + 4 < end;) {
      if (data.getUint8(offset++) !== 0xff) break;
      while (offset < end && data.getUint8(offset) === 0xff) offset++;
      if (offset + 3 >= end) break;
      const marker = data.getUint8(offset++);
      const length = data.getUint16(offset);
      if (length < 2 || offset + length > end - 2 || marker === 0xda) break;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && length >= 8) {
        return [data.getUint16(offset + 5), data.getUint16(offset + 3)];
      }
      offset += length;
    }
  }
  return [];
}

function gifColorTable(packed) {
  return packed & 128 ? 3 * (2 << (packed & 7)) : 0;
}

function decodeJson(value) {
  let result;
  try { result = JSON.parse(value); } catch { fail(400, '请求格式不正确'); }
  if (!result || typeof result !== 'object' || Array.isArray(result)) fail(400, '请求格式不正确');
  return result;
}

function nameValid(name, limit) {
  return typeof name === 'string' && name.length > 0 && name.length <= limit && name.trim() === name && !/[\p{C}]/u.test(name);
}

function validRoom(id) {
  if (typeof id !== 'string') return false;
  const [owner, suffix, extra] = id.split('.');
  return !extra && id === `${owner}.${suffix}` && isId(owner) && isUuid(suffix);
}

export class PrivateChat {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.sql = state.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS accounts (id TEXT PRIMARY KEY, name TEXT NOT NULL, tag INTEGER UNIQUE NOT NULL, box TEXT NOT NULL, proof TEXT NOT NULL, admin INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS retired_tags (tag INTEGER PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(id));
      CREATE TABLE IF NOT EXISTS avatars (account TEXT PRIMARY KEY REFERENCES accounts(id), revision TEXT NOT NULL, type TEXT NOT NULL, bytes BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS invites (id TEXT PRIMARY KEY, secret TEXT UNIQUE NOT NULL, label TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL, used_by TEXT, revoked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(id), expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS challenges (id TEXT PRIMARY KEY, account TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS challenges_account ON challenges(account, expires);
      CREATE TABLE IF NOT EXISTS pairings (id TEXT PRIMARY KEY, payload TEXT NOT NULL, owner TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES accounts(id), name TEXT NOT NULL, kind TEXT NOT NULL, signature TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE IF NOT EXISTS deleted_rooms (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS group_numbers (room TEXT PRIMARY KEY REFERENCES rooms(id), number TEXT UNIQUE NOT NULL);
      CREATE TABLE IF NOT EXISTS join_requests (room TEXT NOT NULL REFERENCES rooms(id), account TEXT NOT NULL REFERENCES accounts(id), PRIMARY KEY(room, account));
      CREATE TABLE IF NOT EXISTS members (room TEXT NOT NULL REFERENCES rooms(id), account TEXT NOT NULL REFERENCES accounts(id), active INTEGER NOT NULL, PRIMARY KEY(room, account));
      CREATE TABLE IF NOT EXISTS member_changes (room TEXT NOT NULL REFERENCES rooms(id), version INTEGER NOT NULL, previous TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, box TEXT, signature TEXT NOT NULL, PRIMARY KEY(room, version));
      CREATE INDEX IF NOT EXISTS members_account ON members(account);
      CREATE TABLE IF NOT EXISTS messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL REFERENCES rooms(id), id TEXT NOT NULL, sender TEXT NOT NULL REFERENCES accounts(id), created INTEGER NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL, signature TEXT NOT NULL, file TEXT, size INTEGER NOT NULL, UNIQUE(room, id));
      CREATE INDEX IF NOT EXISTS messages_room ON messages(room, seq);
      CREATE TABLE IF NOT EXISTS recipients (seq INTEGER NOT NULL REFERENCES messages(seq), account TEXT NOT NULL REFERENCES accounts(id), sealed TEXT NOT NULL, PRIMARY KEY(seq, account));
      CREATE INDEX IF NOT EXISTS recipients_account ON recipients(account, seq);
      CREATE TABLE IF NOT EXISTS attachment_chunks (seq INTEGER NOT NULL REFERENCES messages(seq), part INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(seq, part));
    `);
  }

  one(query, ...args) { return this.sql.exec(query, ...args).toArray()[0]; }
  list(query, ...args) { return this.sql.exec(query, ...args).toArray(); }
  transaction(fn) { return this.state.storage.transactionSync(fn); }

  async fetch(request) {
    try {
      return await this.route(request);
    } catch (error) {
      if (error.status) return json({ error: error.message }, error.status);
      console.error('Private chat request failed', error.name, error.stack?.split('\n')[1]?.trim());
      return json({ error: '请求失败，请重试' }, 500);
    }
  }

  async route(request) {
    const url = new URL(request.url);
    const method = request.method;
    const path = url.pathname.slice(mount.length);
    if (method !== 'GET' || path === 'stream') {
      if (request.headers.get('Origin') !== url.origin) fail(403, '请求来源不正确');
    }
    const uploading = path === 'avatars' || /^rooms\/[^/]+\/messages$/.test(path);
    let data;
    if (method === 'POST' && !uploading) {
      if (!request.headers.get('Content-Type')?.startsWith('application/json')) fail(415, '请求格式不正确');
      data = decodeJson(await (await readBody(request, 16 * 1024)).text());
    }
    if (method === 'GET' && path === 'status') return json({ setup: isId(this.env.MELODY_SETUP_HASH) && !this.one('SELECT 1 FROM accounts WHERE admin = 1') });
    if (method === 'POST' && path === 'register') return this.register(data);
    if (method === 'POST' && path === 'challenge') return this.challenge(data);
    if (method === 'POST' && path === 'login') return this.login(data, url.origin);
    if (method === 'POST' && path === 'pair/take') return this.takePair(data);

    const session = await this.session(request);
    if (method === 'GET' && path === 'me') return json(session.account);
    if (method === 'POST' && path === 'me') return this.editProfile(session.account, data);
    if (method === 'GET' && path === 'avatars') return json(this.list('SELECT account, revision FROM avatars'));
    if (method === 'POST' && path === 'avatars') return this.saveAvatar(session.account, request);
    if (method === 'GET' && path.startsWith('avatars/')) return this.avatar(path.slice('avatars/'.length));
    if (method === 'POST' && path === 'logout') {
      this.sql.exec('DELETE FROM sessions WHERE token = ?', session.token);
      for (const socket of this.state.getWebSockets(session.token)) socket.close(1000, 'Signed out');
      return json({ ok: true }, 200, { 'Set-Cookie': this.cookie('', 0) });
    }
    if (method === 'GET' && path === 'stream') return this.connect(request, session);
    if (method === 'POST' && path === 'pair') return this.savePair(session.account, data);
    if (path === 'invites' || path === 'invites/revoke') {
      if (!session.account.admin) fail(403, '需要管理员权限');
      return this.invites(path, method, data);
    }
    if (method === 'GET' && path === 'people') return json(this.list('SELECT id, name, tag, box, proof FROM accounts ORDER BY tag'));
    if (method === 'GET' && path === 'rooms') return json(this.list(`
      SELECT r.*, m.active, p.id AS peer_id, p.name AS peer_name, p.tag AS peer_tag,
        CASE WHEN r.owner = m.account THEN (SELECT COUNT(*) FROM join_requests WHERE room = r.id) ELSE 0 END AS pending_joins,
        (SELECT MAX(k.seq) FROM recipients k JOIN messages msg ON msg.seq = k.seq WHERE k.account = m.account AND msg.room = r.id) AS last
      FROM members m JOIN rooms r ON r.id = m.room
      LEFT JOIN members peer ON r.kind = 'direct' AND peer.room = r.id AND peer.account != m.account
      LEFT JOIN accounts p ON p.id = peer.account WHERE m.account = ? ORDER BY last DESC, r.name`, session.account.id));
    if (method === 'POST' && path === 'rooms') return this.createRoom(session.account, data);
    if (method === 'POST' && path === 'rooms/join') return this.requestJoin(session.account, data);
    const [prefix, id, action, part, extra] = path.split('/');
    if (prefix !== 'rooms' || !validRoom(id) || extra !== undefined) fail(404, '未找到请求');
    const room = this.one('SELECT r.*, m.active FROM rooms r JOIN members m ON m.room = r.id WHERE r.id = ? AND m.account = ?', id, session.account.id);
    if (!room) fail(404, '未找到会话');
    if (method === 'GET' && !action) return json({
      ...room,
      members: room.active ? this.list(memberSQL, id) : [],
      changes: room.active ? this.list('SELECT * FROM member_changes WHERE room = ? ORDER BY version', id) : [],
    });
    if (method === 'GET' && action === 'messages' && !part) return this.history(session.account, room, url.searchParams);
    if (method === 'GET' && action === 'file' && part) return this.attachment(session.account, room, part);
    if (method === 'POST' && action === 'delete' && part === undefined) return this.deleteGroup(session.account, room);
    if (action === 'number' && !part && (method === 'GET' || method === 'POST')) return this.groupNumber(session.account, room, method);
    if (action === 'join-requests' && !part && (method === 'GET' || method === 'POST')) return this.joinRequests(session.account, room, method, data);
    if (method === 'POST' && action === 'members' && !part) return this.updateMembers(session.account, room, data);
    if (method === 'POST' && action === 'messages' && !part) return this.send(session.account, room, request);
    fail(404, '未找到请求');
  }

  async saveAvatar(account, request) {
    const type = request.headers.get('Content-Type');
    if (!AVATAR_TYPES.includes(type)) fail(415, '请选择 JPG、PNG 或 GIF 图片');
    const bytes = await (await readBody(request, MAX_AVATAR)).arrayBuffer();
    const [width, height] = avatarDimensions(bytes, type);
    if (!width || !height || Math.max(width, height) > MAX_AVATAR_EDGE) {
      fail(400, '图片无效、尺寸过大或 GIF 动画过长');
    }
    const revision = await digest(bytes);
    this.sql.exec(`INSERT INTO avatars VALUES (?, ?, ?, ?) ON CONFLICT(account) DO UPDATE SET
      revision = excluded.revision, type = excluded.type, bytes = excluded.bytes`, account.id, revision, type, bytes);
    this.notify(null, { avatar: true });
    return json({ ok: true });
  }

  avatar(account) {
    const image = isId(account) && this.one('SELECT type, bytes FROM avatars WHERE account = ?', account);
    if (!image) fail(404, '未找到头像');
    return new Response(image.bytes, { headers: {
      'Content-Type': image.type,
      'Cache-Control': 'no-store',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
    } });
  }

  cookie(value, seconds) {
    return `${cookie}=${value}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${seconds}`;
  }

  async session(request) {
    const token = request.headers.get('Cookie')?.match(/(?:^|;\s*)__Host-melody=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1];
    if (!token) fail(401, '请登录');
    const hashed = await hash(token);
    const row = this.one('SELECT a.*, s.expires FROM sessions s JOIN accounts a ON a.id = s.account WHERE s.token = ? AND s.expires > ?', hashed, now());
    if (!row) fail(401, '登录已过期');
    const { expires, ...account } = row;
    return { account, token: hashed, expires };
  }

  newSession(account, token, hashed) {
    this.sql.exec('DELETE FROM sessions WHERE expires <= ?', now());
    this.sql.exec('INSERT INTO sessions VALUES (?, ?, ?)', hashed, account.id, now() + SESSION_SECONDS);
    return json(account, 200, { 'Set-Cookie': this.cookie(token, SESSION_SECONDS) });
  }

  checkEnrollment(secret, setup) {
    if (setup) {
      if (this.one('SELECT 1 FROM accounts WHERE admin = 1')) fail(409, '管理员已经开通');
      const expected = this.env.MELODY_SETUP_HASH;
      if (!isId(expected) || !timingSafeEqual(text.encode(secret), text.encode(expected))) fail(403, '开通码无效');
      return;
    }
    if (!this.one('SELECT 1 FROM invites WHERE secret = ? AND used_by IS NULL AND revoked = 0 AND expires > ?', secret, now())) fail(403, '邀请码无效、已用或已过期');
  }

  async register(data) {
    if (!nameValid(data.name, 24) || !isId(data.code) || !isId(data.box) || typeof data.setup !== 'boolean') fail(400, '请填写有效的昵称和邀请码');
    const secret = await hash(data.code);
    this.checkEnrollment(secret, data.setup);
    if (!(await verify(data.id, identityProof(data), data.proof))) fail(400, '账户密钥验证失败');
    const token = encode(random());
    const hashed = await hash(token);
    return this.transaction(() => {
      this.checkEnrollment(secret, data.setup);
      if (this.one('SELECT 1 FROM accounts WHERE id = ?', data.id)) fail(409, '账户已存在，请登录');
      const tag = this.allocateTag();
      const account = { id: data.id, name: data.name, tag, box: data.box, proof: data.proof, admin: Number(data.setup) };
      this.sql.exec('INSERT INTO accounts VALUES (?, ?, ?, ?, ?, ?)', account.id, account.name, account.tag, account.box, account.proof, account.admin);
      if (!data.setup) this.sql.exec('UPDATE invites SET used_by = ? WHERE secret = ?', account.id, secret);
      return this.newSession(account, token, hashed);
    });
  }

  allocateTag() {
    const used = this.list('SELECT tag FROM accounts WHERE tag BETWEEN 1 AND 9999 UNION SELECT tag FROM retired_tags WHERE tag BETWEEN 1 AND 9999 ORDER BY tag');
    // shortcut: registrations use four digits, expand the range if all 9,999 suffixes are reserved.
    if (used.length === 9999) fail(503, '可分配的四位身份后缀已用完');
    let tag = randomInt(1, 10_000 - used.length);
    for (const row of used) {
      if (row.tag > tag) break;
      tag++;
    }
    return tag;
  }

  async editProfile(account, data) {
    if (!nameValid(data.name, 24)) fail(400, '请填写有效的昵称');
    const tag = data.tag === undefined ? account.tag : data.tag;
    if (data.tag !== undefined) {
      if (!account.admin) fail(403, '只有管理员可以更改自己的身份后缀');
      if (!Number.isSafeInteger(tag) || tag < 1 || tag > MAX_TAG) fail(400, '身份后缀须为 1 至 8 位正整数');
      if (!(await verify(account.id, tagChangeProof(account, tag), data.tagProof))) fail(400, '后缀签名验证失败');
    }
    const updated = { ...account, name: data.name, tag, proof: data.proof };
    if (!(await verify(account.id, identityProof(updated), updated.proof))) fail(400, '昵称签名验证失败');
    this.transaction(() => {
      const current = this.one('SELECT name, tag FROM accounts WHERE id = ?', account.id);
      if (current.name !== account.name || current.tag !== account.tag) fail(409, '账户资料已更新，请重新打开设置');
      if (tag !== account.tag) {
        const holder = this.one('SELECT id FROM accounts WHERE tag = ? UNION SELECT account AS id FROM retired_tags WHERE tag = ?', tag, tag);
        if (holder && holder.id !== account.id) fail(409, '这个后缀已被占用');
        this.sql.exec('INSERT OR IGNORE INTO retired_tags VALUES (?, ?)', account.tag, account.id);
      }
      this.sql.exec('UPDATE accounts SET name = ?, tag = ?, proof = ? WHERE id = ?', updated.name, tag, updated.proof, account.id);
    });
    this.notify(null, { profile: true });
    return json(updated);
  }

  challenge(data) {
    if (!isId(data.id) || !this.one('SELECT 1 FROM accounts WHERE id = ?', data.id)) fail(404, '未找到该恢复密钥对应的账户');
    this.sql.exec('DELETE FROM challenges WHERE expires <= ?', now());
    if (this.one('SELECT COUNT(*) AS count FROM challenges WHERE account = ?', data.id).count >= 16) fail(429, '登录请求过多，请稍后重试');
    const challenge = encode(random());
    this.sql.exec('INSERT INTO challenges VALUES (?, ?, ?)', challenge, data.id, now() + 120);
    return json({ challenge });
  }

  async login(data, origin) {
    if (!isId(data.id) || !isId(data.challenge) || !this.one('SELECT 1 FROM challenges WHERE id = ? AND account = ? AND expires > ?', data.challenge, data.id, now())) fail(401, '登录验证已过期');
    if (!(await verify(data.id, loginProof(origin, data.challenge), data.proof))) fail(401, '登录验证失败');
    const token = encode(random());
    const hashed = await hash(token);
    return this.transaction(() => {
      if (!this.one('SELECT 1 FROM challenges WHERE id = ? AND account = ? AND expires > ?', data.challenge, data.id, now())) fail(401, '登录验证已使用或过期');
      this.sql.exec('DELETE FROM challenges WHERE id = ?', data.challenge);
      return this.newSession(this.one('SELECT * FROM accounts WHERE id = ?', data.id), token, hashed);
    });
  }

  async invites(path, method, data) {
    if (path === 'invites' && method === 'GET') return json(this.list(`
      SELECT i.id, i.label, i.created, i.expires, i.revoked, a.name AS used_name, a.tag AS used_tag
      FROM invites i LEFT JOIN accounts a ON a.id = i.used_by ORDER BY i.created DESC, i.rowid DESC`));
    if (method !== 'POST') fail(405, '不支持此操作');
    if (path === 'invites/revoke') {
      if (!isUuid(data.id)) fail(400, '邀请码编号无效');
      this.sql.exec('UPDATE invites SET revoked = 1 WHERE id = ? AND used_by IS NULL', data.id);
      return json({ ok: true });
    }
    if (!nameValid(data.label, maxName)) fail(400, '请填写邀请码备注');
    const code = encode(random());
    const hashed = await hash(code);
    this.sql.exec('INSERT INTO invites (id, secret, label, created, expires) VALUES (?, ?, ?, ?, ?)', crypto.randomUUID(), hashed, data.label, now(), now() + 7 * 86400);
    return json({ code });
  }

  savePair(account, data) {
    if (!isId(data.id) || typeof data.payload !== 'string' || !/^[A-Za-z0-9_-]{96}$/.test(data.payload)) fail(400, '设备配对码无效');
    this.sql.exec('DELETE FROM pairings WHERE expires <= ?', now());
    if (this.one('SELECT COUNT(*) AS count FROM pairings WHERE owner = ?', account.id).count >= 10) fail(429, '配对请求过多');
    if (!this.sql.exec('INSERT INTO pairings VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING', data.id, data.payload, account.id, now() + 300).rowsWritten) fail(409, '配对码已经确认');
    return json({ ok: true });
  }

  takePair(data) {
    if (!isId(data.id)) fail(400, '设备配对码无效');
    return this.transaction(() => {
      const pair = this.one('SELECT payload FROM pairings WHERE id = ? AND expires > ?', data.id, now());
      if (!pair) fail(404, '配对尚未确认或已过期');
      this.sql.exec('DELETE FROM pairings WHERE id = ?', data.id);
      return json(pair);
    });
  }

  async validateChange(account, room, change) {
    if (!change || change.actor !== account.id || !isId(change.target) || change.target === room.owner) fail(400, '成员信息无效');
    if (change.action === 'add') {
      if (change.actor !== room.owner) fail(403, '只有群主可以添加成员');
      const target = this.one('SELECT box FROM accounts WHERE id = ?', change.target);
      if (!target || target.box !== change.box) fail(400, '成员信息无效');
    } else if (change.action === 'remove') {
      if (change.box !== null || (change.actor !== room.owner && change.target !== change.actor)) fail(403, '无法移除该成员');
    } else {
      fail(400, '成员操作无效');
    }
    if (!Number.isSafeInteger(change.version) || !(await verify(account.id, memberProof(room.id, change), change.signature))) fail(400, '成员授权验证失败');
  }

  writeChange(room, change) {
    const latest = this.one('SELECT version, signature FROM rooms WHERE id = ?', room.id);
    const previous = latest.version === 1 ? latest.signature : this.one('SELECT signature FROM member_changes WHERE room = ? AND version = ?', room.id, latest.version).signature;
    if (change.previous !== previous || change.version !== latest.version + 1) fail(409, '成员已变更，请重试');
    const adding = change.action === 'add';
    const target = this.one('SELECT active FROM members WHERE room = ? AND account = ?', room.id, change.target);
    if (Boolean(target?.active) === adding) fail(409, adding ? '成员已在群里' : '成员已退出');
    if (adding && this.one('SELECT COUNT(*) AS count FROM members WHERE room = ? AND active = 1', room.id).count >= MAX_MEMBERS) fail(409, `群成员上限为 ${MAX_MEMBERS} 人`);
    this.sql.exec('INSERT INTO members VALUES (?, ?, ?) ON CONFLICT(room, account) DO UPDATE SET active = excluded.active', room.id, change.target, Number(adding));
    if (adding) this.sql.exec('DELETE FROM join_requests WHERE room = ? AND account = ?', room.id, change.target);
    this.sql.exec('INSERT INTO member_changes VALUES (?, ?, ?, ?, ?, ?, ?, ?)', room.id, change.version, change.previous, change.actor, change.action, change.target, change.box, change.signature);
    this.sql.exec('UPDATE rooms SET version = ? WHERE id = ?', change.version, room.id);
  }

  async createRoom(account, data) {
    if (!validRoom(data.id) || !data.id.startsWith(`${account.id}.`) || data.owner !== account.id || !nameValid(data.name, maxName) || !['group', 'direct'].includes(data.kind)) fail(400, '会话信息无效');
    if (!(await verify(account.id, roomProof(data), data.signature))) fail(400, '会话验证失败');
    const change = data.change;
    if (data.kind === 'direct' && !change) fail(400, '请选择私聊联系人');
    if (change) {
      if (change.action !== 'add') fail(400, '成员操作无效');
      await this.validateChange(account, data, change);
    }
    const id = this.transaction(() => {
      if (this.one('SELECT 1 FROM deleted_rooms WHERE id = ?', data.id)) fail(409, '此群聊已删除');
      if (data.kind === 'direct') {
        const existing = this.one(`SELECT r.id FROM rooms r JOIN members a ON a.room = r.id AND a.account = ? AND a.active = 1
          JOIN members b ON b.room = r.id AND b.account = ? AND b.active = 1 WHERE r.kind = 'direct'`, account.id, change.target);
        if (existing) return existing.id;
      }
      const previous = this.one('SELECT signature FROM rooms WHERE id = ?', data.id);
      if (previous) {
        if (previous.signature !== data.signature) fail(409, '会话编号已经使用');
        return data.id;
      }
      this.sql.exec('INSERT INTO rooms (id, owner, name, kind, signature) VALUES (?, ?, ?, ?, ?)', data.id, account.id, data.name, data.kind, data.signature);
      this.sql.exec('INSERT INTO members VALUES (?, ?, 1)', data.id, account.id);
      if (change) this.writeChange(data, change);
      return data.id;
    });
    this.notify(change ? [account.id, change.target] : [account.id], { room: id });
    return json({ id });
  }

  groupNumber(account, room, method) {
    if (!room.active || room.kind !== 'group') fail(403, '无法查看此群号');
    if (method === 'POST' && room.owner !== account.id) fail(403, '只有群主可以生成群号');
    const current = this.one('SELECT number FROM group_numbers WHERE room = ?', room.id);
    if (current || method === 'GET') return json({ number: current?.number ?? null });
    for (let attempt = 0; attempt < 8; attempt++) {
      const number = String(100_000_000 + crypto.getRandomValues(new Uint32Array(1))[0] % 900_000_000);
      const saved = this.one('INSERT INTO group_numbers VALUES (?, ?) ON CONFLICT(number) DO NOTHING RETURNING number', room.id, number);
      if (saved) return json(saved);
    }
    fail(503, '暂时无法生成群号，请重试');
  }

  requestJoin(account, data) {
    if (typeof data?.number !== 'string' || !/^[1-9][0-9]{8}$/.test(data.number)) fail(400, '请输入九位群号');
    const room = this.one(`SELECT r.id, r.owner, m.active FROM group_numbers n JOIN rooms r ON r.id = n.room
      LEFT JOIN members m ON m.room = r.id AND m.account = ? WHERE n.number = ?`, account.id, data.number);
    if (!room) fail(404, '群号不存在');
    if (room.active) return json({ status: 'joined', id: room.id });
    const added = this.one('INSERT INTO join_requests VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING account', room.id, account.id);
    if (added) this.notify([room.owner], { room: room.id });
    return json({ status: 'pending' });
  }

  joinRequests(account, room, method, data) {
    if (!room.active || room.kind !== 'group' || room.owner !== account.id) fail(403, '只有群主可以查看和处理入群申请');
    if (method === 'GET') return json(this.list(`SELECT a.id, a.name, a.tag, a.box, a.proof FROM join_requests j
      JOIN accounts a ON a.id = j.account WHERE j.room = ? ORDER BY a.tag`, room.id));
    if (!isId(data?.id)) fail(400, '申请人无效');
    this.sql.exec('DELETE FROM join_requests WHERE room = ? AND account = ?', room.id, data.id);
    this.notify([account.id], { room: room.id });
    return json({ ok: true });
  }

  deleteGroup(account, room) {
    if (room.kind !== 'group' || room.owner !== account.id || !room.active) fail(403, '只有群主可以删除群聊');
    const users = this.transaction(() => {
      const members = this.list('SELECT account FROM members WHERE room = ?', room.id);
      this.sql.exec('INSERT INTO deleted_rooms VALUES (?)', room.id);
      this.sql.exec('DELETE FROM attachment_chunks WHERE seq IN (SELECT seq FROM messages WHERE room = ?)', room.id);
      this.sql.exec('DELETE FROM recipients WHERE seq IN (SELECT seq FROM messages WHERE room = ?)', room.id);
      this.sql.exec('DELETE FROM messages WHERE room = ?', room.id);
      this.sql.exec('DELETE FROM member_changes WHERE room = ?', room.id);
      this.sql.exec('DELETE FROM join_requests WHERE room = ?', room.id);
      this.sql.exec('DELETE FROM group_numbers WHERE room = ?', room.id);
      this.sql.exec('DELETE FROM members WHERE room = ?', room.id);
      this.sql.exec('DELETE FROM rooms WHERE id = ?', room.id);
      return members.map(({ account }) => account);
    });
    this.notify(users, { room: room.id });
    return json({ ok: true });
  }

  async updateMembers(account, room, change) {
    if (!room.active || room.kind !== 'group') fail(403, '无法修改此会话成员');
    await this.validateChange(account, room, change);
    const recipients = this.transaction(() => {
      const active = this.list('SELECT account FROM members WHERE room = ? AND active = 1', room.id).map((person) => person.account);
      if (!active.includes(account.id)) fail(403, '会话已退出');
      this.writeChange(room, change);
      return [...new Set([...active, change.target])];
    });
    this.notify(recipients, { room: room.id });
    return json({ ok: true });
  }

  history(account, room, query) {
    const after = query.get('after');
    const cursor = Number(after ?? query.get('before') ?? Number.MAX_SAFE_INTEGER);
    if (!Number.isSafeInteger(cursor) || cursor < 0) fail(400, '消息位置无效');
    const compare = after === null ? '<' : '>';
    const order = after === null ? 'DESC' : 'ASC';
    const messages = this.list(`SELECT m.*, r.sealed, a.name, a.tag, a.box, a.proof FROM messages m
      JOIN recipients r ON r.seq = m.seq AND r.account = ? JOIN accounts a ON a.id = m.sender
      WHERE m.room = ? AND m.seq ${compare} ? ORDER BY m.seq ${order} LIMIT 41`, account.id, room.id, cursor);
    const page = messages.slice(0, 40);
    return json({ messages: after === null ? page.reverse() : page, more: messages.length > 40 });
  }

  async send(account, room, request) {
    if (!room.active) fail(403, '会话已退出');
    const content = request.headers.get('Content-Type') || '';
    const blob = await readBody(request, maxPayload);
    let data;
    let file = null;
    if (content.startsWith('application/json')) {
      data = decodeJson(await blob.text());
    } else if (content.startsWith('multipart/form-data;')) {
      let form;
      try { form = await new Response(blob, { headers: { 'Content-Type': content } }).formData(); } catch { fail(400, '附件格式不正确'); }
      const bytes = form.get('attachment');
      if (!(bytes instanceof Blob) || bytes.size < 40 || bytes.size > MAX_FILE + 40) fail(413, '附件大小超限');
      data = decodeJson(form.get('message'));
      file = await bytes.arrayBuffer();
    } else {
      fail(415, '请求格式不正确');
    }
    const fileHash = file ? await digest(file) : null;
    if (!isUuid(data.id) || !Number.isSafeInteger(data.version) || data.file !== fileHash || typeof data.body !== 'string' || !/^[A-Za-z0-9_-]{54,20000}$/.test(data.body) || !Array.isArray(data.keys) || data.keys.length > MAX_MEMBERS) fail(400, '消息格式不正确');
    if (!(await verify(account.id, messageProof(room.id, account.id, data), data.signature))) fail(400, '消息签名验证失败');
    const nowMs = Date.now();
    const result = this.transaction(() => {
      const previous = this.one('SELECT seq, sender, signature FROM messages WHERE room = ? AND id = ?', room.id, data.id);
      if (previous) {
        if (previous.sender !== account.id || previous.signature !== data.signature) fail(409, '消息编号已使用');
        return { seq: previous.seq, users: [] };
      }
      const latest = this.one('SELECT version FROM rooms WHERE id = ?', room.id);
      if (!latest) fail(404, '未找到会话');
      const users = this.list('SELECT account FROM members WHERE room = ? AND active = 1 ORDER BY account', room.id).map((person) => person.account);
      if (latest.version !== data.version || !users.includes(account.id) || (room.kind === 'direct' && users.length !== 2)) fail(409, '成员已变更，请重新发送');
      if (data.keys.length !== users.length || data.keys.some((item, index) => item?.id !== users[index] || typeof item.sealed !== 'string' || !/^[A-Za-z0-9_-]{107}$/.test(item.sealed))) fail(400, '收件人密钥不完整');
      const { seq } = this.one('INSERT INTO messages (room, id, sender, created, version, body, signature, file, size) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq', room.id, data.id, account.id, nowMs, data.version, data.body, data.signature, fileHash, file?.byteLength ?? 0);
      for (const item of data.keys) this.sql.exec('INSERT INTO recipients VALUES (?, ?, ?)', seq, item.id, item.sealed);
      // shortcut: encrypted files share SQLite's capacity, move chunks to a private R2 bucket when R2 is enabled.
      if (file) {
        for (let offset = 0; offset < file.byteLength; offset += fileChunk) {
          this.sql.exec('INSERT INTO attachment_chunks VALUES (?, ?, ?)', seq, offset / fileChunk, file.slice(offset, offset + fileChunk));
        }
      }
      return { seq, users };
    });
    this.notify(result.users, { room: room.id, seq: result.seq });
    return json({ seq: result.seq });
  }

  attachment(account, room, id) {
    if (!isUuid(id)) fail(404, '未找到附件');
    const message = this.one('SELECT m.seq, m.size FROM messages m JOIN recipients r ON r.seq = m.seq WHERE m.room = ? AND m.id = ? AND r.account = ? AND m.file IS NOT NULL', room.id, id, account.id);
    if (!message) fail(404, '未找到附件');
    const parts = this.list('SELECT bytes FROM attachment_chunks WHERE seq = ? ORDER BY part', message.seq).map((row) => row.bytes);
    const body = new Blob(parts);
    if (body.size !== message.size) fail(500, '附件数据不完整');
    return new Response(body, { headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
  }

  connect(request, session) {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') fail(426, '需要 WebSocket');
    if (this.state.getWebSockets(session.account.id).length >= 10) fail(429, '打开的聊天窗口过多');
    const [client, server] = Object.values(new WebSocketPair());
    this.state.acceptWebSocket(server, [session.account.id, session.token]);
    server.serializeAttachment(session.expires);
    return new Response(null, { status: 101, webSocket: client });
  }

  notify(users, event) {
    const payload = JSON.stringify(event);
    const sockets = users ? users.flatMap(user => this.state.getWebSockets(user)) : this.state.getWebSockets();
    for (const socket of sockets) {
      try {
        if (socket.deserializeAttachment() <= now()) socket.close(1000, 'Session expired');
        else socket.send(payload);
      } catch { socket.close(1011, 'Reconnect'); }
    }
  }

  webSocketMessage(socket) { socket.close(1008, 'Read-only socket'); }
}
