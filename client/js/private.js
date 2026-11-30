import fallbackAvatar from '../assets/favicon.svg';
import { displayUsername, getProfile } from './profile.js';
import { MAX_AVATAR, MAX_AVATAR_EDGE, AVATAR_TYPES, MAX_FILE, encode, isId, loginProof, identityProof, random, roomProof } from './private-protocol.js';
import { ready, makeIdentity, verifiedPerson, makeChange, checkRoom, encryptMessage, openMessage, openAttachment, pairId, wrapRecovery, unwrapRecovery } from './private-crypto.js';
import { THEMES } from './util.theme.js';

const $ = (id) => document.getElementById(id);
const seedKey = 'melody:recovery:1';
const pendingKey = 'melody:pending:1';
const wallpaperKey = 'melody:wallpaper:1';
const wallpapers = [{ id: 'default' }, ...THEMES.map(({ id, background }) => ({ id, src: background.slice(4, -1) }))];
const authForms = ['register', 'backup', 'login', 'pair'];
const nameOf = ({ name, tag }) => displayUsername(name, tag);
const roomLabel = (room) => room.peer_name ? displayUsername(room.peer_name, room.peer_tag) : room.name;
const date = (stamp) => new Date(stamp).toLocaleString('zh-CN', { hour12: false, dateStyle: 'medium', timeStyle: 'short' });
const roomPath = (id) => `rooms/${id}`;
let account, identity, active, enrollment, legacy, ws;
let refreshWork, refreshAgain, avatarsPending, retryTimer, retryDelay = 1000;
let avatars = new Map();
let rooms = [];
let composing = false;
const editor = $('message');
const menu = $('account-menu');
const desktop = typeof window.melodyDesktopPortrait === 'string' && window.chrome?.webview;
const desktopShown = desktop && new Promise(resolve => {
  const splash = $('desktop-splash');
  splash.querySelector('img').src = window.melodyDesktopPortrait;
  splash.hidden = false;
  document.querySelector('main').inert = true;
  $('auth-proxy').hidden = $('proxy-settings').hidden = false;
  const onShow = (event) => {
    if (event.data !== 'melody:show') return;
    desktop.removeEventListener('message', onShow);
    resolve();
  };
  desktop.addEventListener('message', onShow);
});

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function paintAvatar(image) {
  const id = image.dataset.avatar;
  const revision = avatars.get(id);
  const src = revision ? `/api/private/avatars/${id}?v=${revision}` : fallbackAvatar;
  if (image.getAttribute('src') !== src) image.src = src;
}

function avatar(id) {
  const image = el('img', '', 'avatar');
  image.alt = '';
  image.dataset.avatar = id;
  image.addEventListener('error', () => {
    if (image.getAttribute('src') !== fallbackAvatar) image.src = fallbackAvatar;
  });
  paintAvatar(image);
  return image;
}

function button(text, action, className = 'plain') {
  const node = el('button', text, className);
  node.type = 'button';
  node.addEventListener('click', () => run(node, action));
  return node;
}

function tell(message = '', error = false, id = $('panel').open ? 'panel-notice' : 'notice') {
  const node = $(id);
  node.textContent = message;
  node.hidden = !message;
  node.toggleAttribute('data-error', error);
}

async function run(control, action) {
  if (!control || control.disabled) return;
  control.disabled = true;
  tell();
  try { await action(); }
  catch (error) { tell(error.message || '操作失败，请重试', true); }
  finally { control.disabled = false; }
}

function onForm(form, action) {
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void run(form.querySelector('button[type="submit"]'), action);
  });
}

async function api(path, body, bytes = false) {
  const options = { cache: 'no-store' };
  if (body !== undefined) {
    options.method = 'POST';
    if (body instanceof FormData) options.body = body;
    else if (body instanceof Blob) {
      options.headers = { 'Content-Type': body.type };
      options.body = body;
    } else {
      options.headers = { 'Content-Type': 'application/json' };
      options.body = typeof body === 'string' ? body : JSON.stringify(body);
    }
  }
  const response = await fetch(`/api/private/${path}`, options);
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw Object.assign(new Error(data?.error || `请求失败 (${response.status})`), { status: response.status });
  }
  return bytes ? response.arrayBuffer() : response.json();
}

function showAuth(tab) {
  for (const form of authForms) $(form).hidden = form !== tab;
  for (const button of document.querySelectorAll('[data-auth]')) button.setAttribute('aria-pressed', String(button.dataset.auth === tab));
  if (tab !== 'backup') {
    enrollment = null;
    $('new-seed').value = '';
  }
  if (tab === 'pair' && !$('pair-code').value) $('pair-code').value = encode(random());
}

function enrollmentMode(setup) {
  $('register').dataset.setup = String(setup);
  $('register-title').textContent = setup ? '开通 Melody 管理员' : '邀请注册';
  $('enrollment-label').textContent = setup ? '管理员开通码' : '邀请码';
  if (!$('register').elements.nickname.value) $('register').elements.nickname.value = legacy?.name ?? (setup ? 'Melody' : '');
}

function pin(key, value) {
  const previous = localStorage.getItem(key);
  if (previous && previous !== value) throw new Error('身份密钥已变化，请向对方核对身份公钥');
  if (!previous) localStorage.setItem(key, value);
}

function checkPerson(person) {
  if (!verifiedPerson(person)) throw new Error('身份签名验证失败');
  pin(`melody:identity:${person.tag}`, person.id);
  return person;
}

function enter(profile, keys, seed) {
  if (profile.id !== keys.id || profile.box !== keys.box) throw new Error('恢复密钥和账户不匹配');
  checkPerson(profile);
  account = profile;
  identity = keys;
  localStorage.setItem(seedKey, seed);
  if (localStorage.getItem(pendingKey) === seed) localStorage.removeItem(pendingKey);
  $('auth').hidden = true;
  for (const form of authForms) $(form).reset();
  enrollment = null;
  applyWallpaper(currentWallpaper());
  $('workspace').hidden = false;
  $('account-button').replaceChildren(avatar(account.id));
  $('account-button').setAttribute('aria-label', `打开账户菜单：${nameOf(account)}`);
  $('account-button').title = nameOf(account);
  $('menu-avatar').replaceChildren(avatar(account.id));
  $('menu-name').textContent = nameOf(account);
  renderRooms();
  $('invites-button').hidden = !account.admin;
  tell();
  connect();
  void refresh(true);
}

async function loginWith(seed) {
  const keys = makeIdentity(seed);
  const { challenge } = await api('challenge', { id: keys.id });
  const profile = await api('login', { id: keys.id, challenge, proof: keys.sign(loginProof(location.origin, challenge)) });
  enter(profile, keys, seed);
}

for (const node of document.querySelectorAll('[data-auth]')) {
  node.addEventListener('click', () => { tell(); showAuth(node.dataset.auth); });
}
for (const node of document.querySelectorAll('[data-copy]')) {
  node.addEventListener('click', () => run(node, () => copy($(node.dataset.copy))));
}
onForm($('register'), () => {
  const { nickname, code, legacy: useLegacy } = $('register').elements;
  const name = nickname.value.trim();
  const credential = code.value.trim();
  if (!name || /[\p{C}]/u.test(name) || !isId(credential)) throw new Error('请填写昵称和完整的邀请码或管理员开通码');
  const seed = localStorage.getItem(pendingKey) || encode(random());
  enrollment = { name, code: credential, setup: $('register').dataset.setup === 'true', legacy: useLegacy.checked ? legacy?.token : undefined, seed };
  $('backup').reset();
  $('new-seed').value = seed;
  showAuth('backup');
});
$('edit-register').addEventListener('click', () => showAuth('register'));
onForm($('backup'), async () => {
  const { name, code, setup, legacy, seed } = enrollment;
  const keys = makeIdentity(seed);
  const profile = { id: keys.id, box: keys.box, name };
  localStorage.setItem(pendingKey, seed);
  const enrolled = await api('register', { ...profile, code, setup, legacy, proof: keys.sign(identityProof(profile)) });
  enter(enrolled, keys, seed);
});
onForm($('login'), () => loginWith($('login').elements.seed.value.trim()));
onForm($('pair'), async () => {
  const code = $('pair-code').value;
  const id = await pairId(code);
  const { payload } = await api('pair/take', { id });
  const seed = unwrapRecovery(code, id, payload);
  localStorage.setItem(pendingKey, seed);
  await loginWith(seed);
});

async function copy(input) {
  input.focus();
  input.select();
  try {
    await navigator.clipboard.writeText(input.value);
    tell('已复制');
  } catch { tell('请复制已选中的内容'); }
}

function panel(title, ...content) {
  delete $('panel').dataset.room;
  $('panel-title').textContent = title;
  $('panel-body').replaceChildren(...content);
  tell('', false, 'panel-notice');
  if (!$('panel').open) $('panel').showModal();
}
$('panel').addEventListener('close', () => {
  if (!$('panel').open) $('panel-body').replaceChildren();
});

function field(label, attrs = {}) {
  const input = Object.assign(el('input'), attrs);
  const wrapper = el('label', label);
  wrapper.append(input);
  return [wrapper, input];
}

function formFor(controls, label, onSubmit) {
  const form = el('form');
  const submit = el('button', label);
  submit.type = 'submit';
  form.append(...controls, submit);
  onForm(form, onSubmit);
  return form;
}

function showAccount() {
  const [label, fingerprint] = field('身份公钥', { value: account.id, readOnly: true });
  panel('我的账户', avatar(account.id), el('p', nameOf(account)), button('更换头像', showAvatar),
    label, button('复制身份公钥', () => copy(fingerprint)),
    button('查看恢复密钥', () => {
      const [label, seed] = field('恢复密钥', { value: localStorage.getItem(seedKey), readOnly: true });
      panel('恢复密钥', el('p', '它能解密你的历史消息和附件，请保存到安全的地方。'), label, button('复制恢复密钥', () => copy(seed)));
    }), button('批准新设备', showApproval),
    button('退出此设备', async () => {
      if (!confirm('请先确认已保存恢复密钥。退出会清除本设备保存的恢复密钥。')) return;
      await api('logout', {});
      localStorage.removeItem(seedKey);
      location.reload();
    }, 'plain danger'));
}

function showAvatar() {
  const preview = avatar(account.id);
  preview.classList.add('avatar-preview');
  const [label, input] = field('头像文件', { type: 'file', accept: AVATAR_TYPES.join(','), required: true });
  const upload = formFor([label], '保存头像', async () => {
    const file = input.files[0];
    if (!file || !AVATAR_TYPES.includes(file.type)) throw new Error('请选择 JPG、PNG 或 GIF 图片');
    if (file.size > MAX_AVATAR) throw new Error('头像文件最大 1 MiB');
    const url = URL.createObjectURL(file);
    const image = new Image();
    try {
      image.src = url;
      await image.decode();
    } catch {
      throw new Error('无法读取这张图片');
    } finally { URL.revokeObjectURL(url); }
    if (Math.max(image.naturalWidth, image.naturalHeight) > MAX_AVATAR_EDGE) throw new Error('头像最长边为 1024 像素');
    await api('avatars', file);
    await refresh(true);
    if (input.isConnected && $('panel').open) {
      showAccount();
      tell('头像已更新');
    }
  });
  panel('更换头像', preview, el('p', '支持 JPG、PNG 和 GIF，最大 1 MiB，最长边 1024 像素。头像对已登录用户可见。'), upload, button('返回我的账户', showAccount));
}

function currentWallpaper() {
  const saved = localStorage.getItem(wallpaperKey);
  return wallpapers.find(({ id }) => id === saved) ?? wallpapers[0];
}

function applyWallpaper({ src }) {
  const image = $('conversation-wallpaper');
  image.hidden = !src;
  if (src) image.src = src;
  else image.removeAttribute('src');
}

function showWallpapers() {
  const current = currentWallpaper();
  const list = el('div', '', 'wallpaper-options');
  for (const [index, wallpaper] of wallpapers.entries()) {
    const label = index ? `壁纸 ${index}` : '默认壁纸';
    const tile = button(index ? '' : '默认', () => {
      localStorage.setItem(wallpaperKey, wallpaper.id);
      applyWallpaper(wallpaper);
      list.querySelector('[aria-pressed="true"]').setAttribute('aria-pressed', 'false');
      tile.setAttribute('aria-pressed', 'true');
    }, 'wallpaper-option');
    tile.title = label;
    tile.setAttribute('aria-label', label);
    tile.setAttribute('aria-pressed', String(wallpaper === current));
    if (wallpaper.src) tile.append(Object.assign(el('img'), { alt: '', src: wallpaper.src }));
    list.append(tile);
  }
  panel('聊天壁纸', list);
}

function showApproval() {
  const [label, input] = field('新设备上的配对码', { required: true, spellcheck: false, autocomplete: 'off', type: 'password' });
  panel('批准新设备', el('p', '只批准你正在使用的设备。确认后，请在新设备上于 5 分钟内完成登录。'), formFor([label], '批准', async () => {
    const code = input.value.trim();
    const id = await pairId(code);
    const payload = wrapRecovery(code, id, localStorage.getItem(seedKey));
    await api('pair', { id, payload });
    input.value = '';
    tell('已批准，请在新设备上完成登录');
  }));
}

async function showInvites(newCode) {
  const invites = await api('invites');
  const [label, note] = field('给谁的邀请码', { required: true, maxLength: 40, placeholder: '备注' });
  const controls = [formFor([label], '生成一次性邀请', async () => {
    const { code } = await api('invites', { label: note.value.trim() });
    await showInvites(code);
  })];
  if (newCode) {
    const link = new URL('/', location.origin);
    link.hash = new URLSearchParams({ invite: newCode }).toString();
    const [share, input] = field('邀请链接', { value: link.href, readOnly: true });
    controls.unshift(share, button('复制邀请链接', () => copy(input)));
  }
  const list = el('ul', '', 'panel-list');
  for (const item of invites) {
    const valid = !item.revoked && !item.used_name && item.expires * 1000 > Date.now();
    const status = item.used_name ? `已使用 · ${displayUsername(item.used_name, item.used_tag)}` : item.revoked ? '已撤销' : valid ? `有效至 ${date(item.expires * 1000)}` : '已过期';
    const row = el('li');
    row.append(el('span', `${item.label} · ${status}`));
    if (valid) row.append(button('撤销', async () => { await api('invites/revoke', { id: item.id }); await showInvites(); }));
    list.append(row);
  }
  panel('邀请码', el('p', '每个邀请限一个账户，7 天内有效。'), ...controls, list);
}

async function getRoom(id) {
  const room = await api(roomPath(id));
  const head = checkRoom(room, account.id);
  if (head) {
    const key = `melody:room:${account.id}:${id}`;
    const old = JSON.parse(localStorage.getItem(key) || 'null');
    if (old && (head.version < old.version || (old.version === 1 ? room.signature : room.changes[old.version - 2]?.signature) !== old.signature)) {
      throw new Error('成员名单与本设备记录不符，已暂停发送');
    }
    for (const person of room.members) checkPerson(person);
    if (!old || head.version > old.version) localStorage.setItem(key, JSON.stringify(head));
  }
  return room;
}

async function peopleInput(except) {
  const select = el('select');
  const people = (await api('people')).map(checkPerson).filter(person => !except.includes(person.id));
  select.required = true;
  select.append(new Option('请选择联系人', ''));
  for (const person of people) select.append(new Option(nameOf(person), person.id));
  const label = el('label', '联系人');
  label.append(select);
  return [label, () => people.find(person => person.id === select.value)];
}

async function createRoom(name, person) {
  if (!name) throw new Error('请输入群名称');
  const room = { id: `${account.id}.${crypto.randomUUID()}`, owner: account.id, name, kind: person ? 'direct' : 'group', version: 1, changes: [] };
  room.signature = identity.sign(roomProof(room));
  if (person) room.change = makeChange(room, identity, 'add', person);
  return (await api('rooms', room)).id;
}

function newGroup() {
  const [label, input] = field('群名称', { required: true, maxLength: 40 });
  const form = formFor([label], '创建群聊', async () => {
    const id = await createRoom(input.value.trim());
    if (form.isConnected && $('panel').open) {
      $('panel').close();
      openRoom(id);
    }
    void refresh();
  });
  panel('创建群聊', form);
  input.focus();
}

async function showContacts() {
  const loading = el('p', '正在加载联系人…');
  panel('联系人', loading);
  const people = (await api('people')).filter(person => person.id !== account.id).map(checkPerson);
  if (!loading.isConnected || !$('panel').open) return;
  if (!people.length) {
    loading.textContent = '还没有其他联系人。';
    return;
  }
  const list = el('ul', '', 'panel-list contacts');
  for (const person of people) {
    const row = el('li');
    const contact = button('', async () => {
      const existing = rooms.find(room => room.kind === 'direct' && room.peer_id === person.id);
      const id = existing?.id ?? await createRoom(person.name, person);
      if (contact.isConnected && $('panel').open) {
        $('panel').close();
        openRoom(id);
      }
      void refresh();
    });
    contact.append(avatar(person.id), el('strong', nameOf(person)));
    row.append(contact);
    list.append(row);
  }
  loading.replaceWith(list);
}

async function showMembers() {
  const view = active;
  if (!view) return;
  const room = await getRoom(view.id);
  if (active !== view) return;
  const list = el('ul', '', 'panel-list');
  const update = async (action, target) => {
    if (action === 'remove' && !confirm(target.id === account.id ? '退出后仍可查看已收到的历史。确定退出？' : `从群聊移除 ${nameOf(target)}？`)) return;
    await api(`${roomPath(room.id)}/members`, makeChange(room, identity, action, target));
    if ($('panel').dataset.room === room.id) $('panel').close();
    void refresh();
  };
  for (const person of room.members) {
    const row = el('li');
    const label = el('span', nameOf(person) + (person.id === room.owner ? ' · 群主' : ''));
    label.title = person.id;
    row.append(avatar(person.id), label);
    if (person.id !== room.owner && room.owner === account.id) row.append(button('移除', () => update('remove', person), 'plain danger'));
    list.append(row);
  }
  const controls = [list];
  if (room.active && room.owner === account.id) {
    const [label, selected] = await peopleInput(room.members.map(person => person.id));
    controls.push(formFor([label], '添加成员', () => {
      const person = selected();
      if (person) return update('add', person);
    }));
    controls.push(button('删除群聊…', () => confirmDeleteGroup(room, view), 'plain danger'));
  } else if (room.active) {
    controls.push(button('退出群聊', () => update('remove', account), 'plain danger'));
  }
  if (active === view) {
    panel('群聊操作', ...controls);
    $('panel').dataset.room = room.id;
  }
}

function confirmDeleteGroup(room, view) {
  panel('删除群聊', el('p', `确定删除「${room.name}」？所有成员都会失去此群聊及服务端保存的历史消息和附件。此操作无法撤销。`),
    button('永久删除群聊', async () => {
      try { await api(`${roomPath(room.id)}/delete`, {}); }
      catch (error) { if (error.status !== 404) throw error; }
      closeDeletedRoom(view);
      void refresh();
    }, 'destructive'), button('取消', showMembers));
  $('panel').dataset.room = room.id;
  $('panel-body').lastElementChild.focus();
}

function closeDeletedRoom(view) {
  if (active !== view) return;
  rooms = rooms.filter(room => room.id !== view.id);
  if ($('panel').dataset.room === view.id) $('panel').close();
  openRoom(null);
  $('rooms-search').focus();
  tell('此群聊已删除', false, 'notice');
}

function renderRooms() {
  const listNode = $('room-list');
  const query = $('rooms-search').value.trim().toLocaleLowerCase();
  const visibleRooms = rooms.filter(room => roomLabel(room).toLocaleLowerCase().includes(query));
  const key = JSON.stringify([query, visibleRooms.map(room => [room.id, roomLabel(room), room.active, room.peer_id]), active?.id]);
  if (listNode.dataset.key === key) return;
  const list = visibleRooms.map(room => {
    const item = el('li');
    const node = button('', () => openRoom(room.id), 'room-item');
    const picture = room.peer_id ? avatar(room.peer_id) : el('span', Array.from(room.name)[0], 'avatar room-avatar');
    picture.setAttribute('aria-hidden', 'true');
    const text = el('span', '', 'room-item-text');
    const kind = room.kind === 'direct' ? '私聊' : '群聊';
    text.append(el('strong', roomLabel(room)), el('small', room.active ? kind : '已退出 · 可查看历史'));
    node.append(picture, text);
    if (active?.id === room.id) node.setAttribute('aria-current', 'true');
    item.append(node);
    return item;
  });
  listNode.dataset.key = key;
  listNode.replaceChildren(...list);
  $('room-list-empty').hidden = visibleRooms.length > 0;
  $('room-list-empty').textContent = query ? '没有匹配的会话' : '还没有会话';
}

function setMembers(open) {
  $('room-members').hidden = !open;
  $('members-button').setAttribute('aria-expanded', String(open));
}

function openRoom(id) {
  if (active?.id === id) return;
  active = id ? { id, first: 0, last: 0, loaded: false } : null;
  $('workspace').classList.toggle('has-room', Boolean(id));
  $('room-view').hidden = !id;
  $('empty-room').hidden = Boolean(id);
  $('messages').replaceChildren();
  $('older').hidden = true;
  $('compose').reset();
  setEmojiMenu(false);
  $('compose').hidden = true;
  $('members-button').hidden = true;
  setMembers(false);
  $('room-paused').hidden = true;
  $('room-info').textContent = '';
  $('room-name').textContent = id ? roomLabel(rooms.find(room => room.id === id) || { name: '会话' }) : '';
  renderRooms();
  if (id) {
    $('room-name').focus();
    void refresh();
  }
}

async function saveAttachment(room, message, name) {
  const bytes = await api(`${roomPath(room)}/file/${message.id}`, undefined, true);
  const plain = await openAttachment(room, identity, message, bytes);
  const url = URL.createObjectURL(new Blob([plain], { type: 'application/octet-stream' }));
  const link = el('a');
  link.href = url;
  link.download = name.replace(/[\\/:*?"<>|\p{C}]/gu, '_') || 'attachment';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function bubble(room, message) {
  const item = el('li', '', message.sender === account.id ? 'bubble self' : 'bubble');
  try {
    checkPerson({ ...message, id: message.sender });
    const contents = openMessage(room, identity, message);
    const meta = el('header');
    meta.append(avatar(message.sender), el('strong', displayUsername(message.name, message.tag)), el('time', date(message.created)));
    item.append(meta);
    if (contents.text) item.append(el('p', contents.text));
    if (message.file) item.append(button(`下载 ${contents.attachment.name}`, () => saveAttachment(room, message, contents.attachment.name)));
  } catch (error) { item.append(el('p', `消息无法验证或解密 · ${error.message}`)); }
  return item;
}

async function getHistory(view, before = false) {
  const cursor = before ? `?before=${view.first}` : view.loaded ? `?after=${view.last}` : '';
  const page = await api(`${roomPath(view.id)}/messages${cursor}`);
  if (active !== view) return false;
  const scroll = $('timeline');
  const oldHeight = scroll.scrollHeight;
  const atBottom = oldHeight - scroll.scrollTop - scroll.clientHeight < 80;
  const messages = page.messages;
  const nodes = messages.map(message => bubble(view.id, message));
  if (before) {
    $('messages').prepend(...nodes);
    scroll.scrollTop += scroll.scrollHeight - oldHeight;
  } else {
    $('messages').append(...nodes);
    if (!view.loaded || atBottom) scroll.scrollTop = scroll.scrollHeight;
    view.last = messages.at(-1)?.seq ?? view.last;
  }
  if (before || !view.loaded || !view.first) view.first = messages[0]?.seq ?? view.first;
  if (before || !view.loaded) $('older').hidden = !page.more;
  const catchUp = !before && view.loaded && page.more;
  view.loaded = true;
  return catchUp;
}

function refresh(syncAvatars = false) {
  if (!account) return;
  refreshAgain = true;
  avatarsPending ||= syncAvatars;
  if (refreshWork) return refreshWork;
  refreshWork = (async () => {
    while (refreshAgain) {
      refreshAgain = false;
      const view = active;
      const loadingAvatars = avatarsPending ? api('avatars').catch(() => null) : null;
      avatarsPending = false;
      rooms = await api('rooms');
      const directory = await loadingAvatars;
      if (Array.isArray(directory)) {
        avatars = new Map(directory.filter(({ account, revision }) => isId(account) && isId(revision)).map(({ account, revision }) => [account, revision]));
        document.querySelectorAll('img[data-avatar]').forEach(paintAvatar);
      }
      renderRooms();
      if (!view || view !== active) continue;
      if (!rooms.some(room => room.id === view.id)) {
        closeDeletedRoom(view);
        continue;
      }
      try {
        const room = await getRoom(view.id);
        if (view !== active) continue;
        const peer = room.kind === 'direct' && room.members.find(person => person.id !== account.id);
        $('room-name').textContent = peer ? nameOf(peer) : room.name;
        $('room-info').textContent = room.active ? room.kind === 'group' ? `${room.members.length} 位成员` : '私聊' : '已退出';
        const hideMembers = !room.active || room.kind !== 'group';
        $('members-button').hidden = hideMembers;
        if (hideMembers) setMembers(false);
        else if (view.rosterVersion !== room.version) {
          $('member-list').replaceChildren(...room.members.map(person => {
            const item = el('li');
            item.append(avatar(person.id), el('span', nameOf(person)));
            return item;
          }));
            view.rosterVersion = room.version;
        }
        const writable = room.active && (room.kind !== 'direct' || room.members.length === 2);
        $('compose').hidden = !writable;
        $('room-paused').hidden = writable;
        while (await getHistory(view)) { /* Read up to the current message cursor. */ }
      } catch (error) {
        if (error.status !== 404) throw error;
        closeDeletedRoom(view);
      }
    }
  })().catch(async (error) => {
    if (error.status === 401 && localStorage.getItem(seedKey)) {
      location.reload();
      return;
    }
    tell(error.message || '连接失败，正在重试', true, 'notice');
  }).finally(() => { refreshWork = null; });
  return refreshWork;
}

function connect() {
  if (!account || (ws && ws.readyState <= WebSocket.OPEN)) return;
  clearTimeout(retryTimer);
  const url = new URL('/api/private/stream', location.origin);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(url);
  ws.addEventListener('open', () => { retryDelay = 1000; void refresh(true); });
  ws.addEventListener('message', (event) => { void refresh(JSON.parse(event.data).avatar === true); });
  ws.addEventListener('close', () => {
    retryTimer = setTimeout(connect, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 30_000);
  });
}

const composer = $('compose');
const attachmentInput = composer.elements.attachment;
const emojiButton = $('emoji-button');
const emojiMenu = $('emoji-menu');

function setEmojiMenu(open, focus) {
  emojiMenu.hidden = !open;
  emojiButton.setAttribute('aria-expanded', String(open));
  if (open) emojiMenu.querySelector('button').focus();
  else if (focus) focus.focus();
}

// shortcut: a local set of commonly used emoji; add a bundled Unicode library if full search is needed.
for (const [label, choices] of [
  ['表情', '😀 😃 😄 😁 😆 😅 😂 🤣 🙂 🙃 😉 😊 🥰 😍 🤩 😘 😋 😜 🤔 🫢 🤭 😶 😏 😒 🙄 😬 😴 😎 🤓 😮 🥺 😢 😭 😤 😡 🤯 😱 🤗 🫠'],
  ['手势和爱心', '👍 👎 👌 ✌️ 🤞 🤟 🤝 👋 🙌 👏 🙏 💪 🤘 🫶 ❤️ 🧡 💛 💚 💙 💜 🖤 🤍 💔 💕'],
  ['庆祝和日常', '🎉 🎊 🎂 🎁 🎈 🎆 ✨ ⭐ 🔥 💯 ✅ 💡 📌 🚀 🎵 🎮 ☕ 🍵 🍺 🍕 🍜 🍰 🍓 🍉'],
  ['动物和天气', '🐱 🐶 🐻 🐼 🐰 🦊 🐹 🐸 🐣 🐈 🐾 🌻 🌸 🌷 🍀 🌈 ☀️ ☁️ 🌙 ✨ ❄️ ☔'],
]) {
  const group = el('section', '', 'emoji-section');
  const grid = el('div', '', 'emoji-grid');
  for (const symbol of choices.split(' ')) {
    grid.append(button(symbol, () => {
      const { value, selectionStart, selectionEnd, maxLength } = editor;
      if (value.length - (selectionEnd - selectionStart) + symbol.length > maxLength) return;
      editor.setRangeText(symbol, selectionStart, selectionEnd, 'end');
      setEmojiMenu(false, editor);
    }, 'plain'));
  }
  group.append(el('h3', label), grid);
  emojiMenu.append(group);
}
emojiButton.addEventListener('click', () => setEmojiMenu(emojiMenu.hidden));
emojiMenu.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    event.preventDefault();
    setEmojiMenu(false, emojiButton);
  } else if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key) && event.target.matches('button')) {
    event.preventDefault();
    const buttons = Array.from(event.target.parentElement.children);
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -8, ArrowDown: 8 }[event.key];
    buttons[buttons.indexOf(event.target) + step]?.focus();
  }
});
document.addEventListener('pointerdown', event => {
  if (!emojiMenu.hidden && !emojiMenu.contains(event.target) && !emojiButton.contains(event.target)) setEmojiMenu(false);
});
editor.addEventListener('compositionstart', () => { composing = true; });
editor.addEventListener('compositionend', () => { composing = false; });
editor.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.key !== 'Enter' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey ||
      composing || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (!event.repeat) composer.requestSubmit();
});

function showAttachment() {
  const file = attachmentInput.files[0];
  $('attachment-name').textContent = file?.name ?? '';
  $('attachment-meta').hidden = !file;
}
attachmentInput.addEventListener('change', showAttachment);
composer.addEventListener('reset', () => queueMicrotask(showAttachment));
$('clear-attachment').addEventListener('click', () => {
  attachmentInput.value = '';
  showAttachment();
  editor.focus();
});

onForm(composer, async () => {
  const view = active;
  if (!view) return;
  const { message, attachment } = $('compose').elements;
  const messageText = message.value.trim();
  const file = attachment.files[0] ?? null;
  if (!messageText && !file) return;
  if (file && file.size > MAX_FILE) throw new Error('单个附件最大 8 MiB');
  let pending = view.pending;
  if (!pending || pending.messageText !== messageText || pending.file !== file) {
    const room = await getRoom(view.id);
    if (!room.active) throw new Error('你已退出群聊');
    pending = { messageText, file, body: await encryptMessage(room, identity, messageText, file) };
    view.pending = pending;
  }
  try { await api(`${roomPath(view.id)}/messages`, pending.body); }
  catch (error) {
    if (error.status >= 400 && error.status < 500) view.pending = null;
    throw error;
  }
  view.pending = null;
  if (active === view && message.value.trim() === messageText && (attachment.files[0] ?? null) === file) $('compose').reset();
  void refresh();
});
$('older').addEventListener('click', () => run($('older'), () => active && getHistory(active, true)));
$('rooms-search').addEventListener('input', renderRooms);
$('account-button').addEventListener('click', () => {
  menu.showModal();
  $('account-button').setAttribute('aria-expanded', 'true');
});
menu.addEventListener('close', () => $('account-button').setAttribute('aria-expanded', 'false'));
menu.addEventListener('click', event => {
  if (event.target === menu && event.clientX >= menu.getBoundingClientRect().right) menu.close();
});
for (const [id, action] of Object.entries({
  'menu-profile': showAccount, 'profile-settings': showAccount, 'wallpaper-settings': showWallpapers,
  'new-group': newGroup, 'new-dm': showContacts, 'invites-button': () => showInvites(),
})) {
  $(id).addEventListener('click', () => {
    menu.close();
    void run($(id), action);
  });
}
$('members-button').addEventListener('click', () => {
  const opening = $('room-members').hidden;
  setMembers(opening);
  if (opening) $('members-close').focus();
});
$('members-close').addEventListener('click', () => {
  setMembers(false);
  $('members-button').focus();
});
$('manage-members').addEventListener('click', () => run($('manage-members'), showMembers));
$('back').addEventListener('click', () => {
  openRoom(null);
  $('rooms-search').focus();
});
window.addEventListener('online', () => { connect(); void refresh(true); });
window.addEventListener('storage', (event) => { if (event.key === seedKey && account) location.reload(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) { connect(); void refresh(true); } });
setInterval(() => { if (!document.hidden) void refresh(); }, 30_000);

function takeInvite() {
  const code = new URLSearchParams(location.hash.slice(1)).get('invite');
  if (code) history.replaceState(null, '', location.pathname + location.search);
  return isId(code) ? code : null;
}

let invite = takeInvite();
window.addEventListener('hashchange', () => {
  const code = takeInvite();
  if (!code || account) return;
  invite = code;
  enrollmentMode(false);
  $('register').elements.code.value = code;
  showAuth('register');
});

async function start() {
  try { legacy = getProfile(); } catch { /* Leave the legacy profile in place. */ }
  if (legacy) {
    $('legacy-profile').hidden = false;
    $('legacy-profile').querySelector('span').textContent = `沿用已保存的旧版编号 ${nameOf(legacy)}`;
  }
  await ready;
  const status = await api('status');
  enrollmentMode(status.setup && !invite);
  if (invite) $('register').elements.code.value = invite;
  const seed = localStorage.getItem(seedKey) || localStorage.getItem(pendingKey);
  if (seed) {
    let profile;
    try { profile = await api('me'); }
    catch (error) { if (error.status !== 401) throw error; }
    if (profile) enter(profile, makeIdentity(seed), seed);
    else {
      try { await loginWith(seed); }
      catch (error) { if (error.status !== 404) throw error; }
    }
    if (account) return;
  }
  showAuth('register');
  $('auth').querySelector('nav').hidden = false;
}

start().catch(error => {
  tell(error.message || '无法加载聊天服务', true, 'notice');
  showAuth(invite ? 'register' : 'login');
  $('auth').querySelector('nav').hidden = false;
}).finally(async () => {
  if (!desktopShown) return;
  await desktopShown;
  requestAnimationFrame(() => {
    $('desktop-splash').classList.add('leaving');
    document.querySelector('main').inert = false;
  });
});
