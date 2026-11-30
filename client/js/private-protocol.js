export const MAX_AVATAR = 1024 * 1024;
export const MAX_AVATAR_EDGE = 1024;
export const AVATAR_TYPES = ['image/jpeg', 'image/png', 'image/gif'];
export const MAX_FILE = 8 * 1024 * 1024;
export const MAX_MEMBERS = 48;
export const MAX_TAG = 99_999_999;
export const SESSION_SECONDS = 30 * 86400;
export const text = new TextEncoder();
export const isId = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);
export const isUuid = (value) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
export const encode = (bytes) => {
  let result = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) result += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(result).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
};
export const decode = (value) => Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0));
export const random = () => crypto.getRandomValues(new Uint8Array(32));
export const digest = async (bytes) => encode(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
export const identityProof = (account) => ['melody-identity-1', account.id, account.name, account.box];
export const tagChangeProof = (account, tag) => ['melody-tag-change-1', account.id, account.tag, tag];
export const roomProof = (room) => ['melody-room-1', room.id, room.owner, room.name, room.kind];
export const memberProof = (room, change) => ['melody-member-1', room, change.version, change.previous, change.actor, change.action, change.target, change.box];
export const messageProof = (room, sender, message) => ['melody-message-1', room, sender, message.id, message.version, message.body, message.file ?? null];
export const loginProof = (origin, challenge) => ['melody-login-1', origin, challenge];
export const messageContext = (room, sender, id, role) => ['melody-content-1', room, sender, id, role];
export const tuple = (fields) => text.encode(JSON.stringify(fields));
export async function verify(id, fields, signature) {
  if (!isId(id) || typeof signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
  try {
    const key = await crypto.subtle.importKey('raw', decode(id), { name: 'Ed25519' }, false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, decode(signature), tuple(fields));
  } catch {
    return false;
  }
}
