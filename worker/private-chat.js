import { timingSafeEqual } from 'node:crypto';
import {
  MAX_FILE, MAX_MEMBERS, SESSION_SECONDS, isId, isUuid, encode, random, digest, text,
  identityProof, roomProof, memberProof, messageProof, loginProof, verify,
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
      CREATE TABLE IF NOT EXISTS invites (id TEXT PRIMARY KEY, secret TEXT UNIQUE NOT NULL, label TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL, used_by TEXT, revoked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(id), expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS challenges (id TEXT PRIMARY KEY, account TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS challenges_account ON challenges(account, expires);
      CREATE TABLE IF NOT EXISTS pairings (id TEXT PRIMARY KEY, payload TEXT NOT NULL, owner TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES accounts(id), name TEXT NOT NULL, kind TEXT NOT NULL, signature TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1);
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
    const uploading = /^rooms\/[^/]+\/messages$/.test(path);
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
      SELECT r.*, m.active, p.name AS peer_name, p.tag AS peer_tag,
        (SELECT MAX(k.seq) FROM recipients k JOIN messages msg ON msg.seq = k.seq WHERE k.account = m.account AND msg.room = r.id) AS last
      FROM members m JOIN rooms r ON r.id = m.room
      LEFT JOIN members peer ON r.kind = 'direct' AND peer.room = r.id AND peer.account != m.account
      LEFT JOIN accounts p ON p.id = peer.account WHERE m.account = ? ORDER BY last DESC, r.name`, session.account.id));
    if (method === 'POST' && path === 'rooms') return this.createRoom(session.account, data);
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
    if (method === 'POST' && action === 'members' && !part) return this.updateMembers(session.account, room, data);
    if (method === 'POST' && action === 'messages' && !part) return this.send(session.account, room, request);
    fail(404, '未找到请求');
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
    if (this.one('SELECT 1 FROM accounts WHERE id = ?', data.id)) fail(409, '账户已存在，请登录');
    const legacy = typeof data.legacy === 'string' && /^[a-f0-9]{64}$/.test(data.legacy) ? data.legacy : null;
    const tag = await this.allocateTag(data.id, legacy);
    const token = encode(random());
    const hashed = await hash(token);
    return this.transaction(() => {
      this.checkEnrollment(secret, data.setup);
      if (this.one('SELECT 1 FROM accounts WHERE id = ? OR tag = ?', data.id, tag)) fail(409, '该身份已绑定，请使用恢复密钥登录');
      const account = { id: data.id, name: data.name, tag, box: data.box, proof: data.proof, admin: Number(data.setup) };
      this.sql.exec('INSERT INTO accounts VALUES (?, ?, ?, ?, ?, ?)', account.id, account.name, account.tag, account.box, account.proof, account.admin);
      if (!data.setup) this.sql.exec('UPDATE invites SET used_by = ? WHERE secret = ?', account.id, secret);
      return this.newSession(account, token, hashed);
    });
  }

  async allocateTag(id, legacy) {
    const namespace = this.env.CHAT_ROOM;
    const response = await namespace.get(namespace.idFromName('chat-room')).fetch('https://melody.internal/internal/private-profile', {
      method: 'POST', body: JSON.stringify({ id, legacy }),
    });
    if (!response.ok) fail(503, '无法分配昵称编号，请重试');
    const { tag } = await response.json();
    if (!Number.isSafeInteger(tag) || tag < 1) fail(503, '无法分配昵称编号，请重试');
    return tag;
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
    for (const user of users) for (const socket of this.state.getWebSockets(user)) {
      try {
        if (socket.deserializeAttachment() <= now()) socket.close(1000, 'Session expired');
        else socket.send(payload);
      } catch { socket.close(1011, 'Reconnect'); }
    }
  }

  webSocketMessage(socket) { socket.close(1008, 'Read-only socket'); }
}
