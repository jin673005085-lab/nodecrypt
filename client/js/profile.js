const profileKey = 'nodecrypt:profile';
const roomPrefix = 'nodecrypt:room:';

export function getProfile() {
	const value = localStorage.getItem(profileKey);
	if (value === null) return null;
	const profile = JSON.parse(value);
	if (!isNickname(profile?.name) || typeof profile.token !== 'string' || !/^[0-9a-f]{64}$/.test(profile.token)) {
		throw new Error('Invalid saved profile');
	}
	return profile;
}

export function isNickname(name) {
	return typeof name === 'string' && name.length > 0 && name.length <= 15 &&
		!/[\s\p{P}\p{S}\p{C}]/u.test(name.replaceAll("'", '')) && /[\p{L}\p{N}]/u.test(name);
}

export function getOrCreateProfile(name) {
	const loadOrCreate = () => {
		const profile = getProfile();
		if (profile) return profile;
		if (!isNickname(name)) throw new Error('Invalid nickname');
		const bytes = crypto.getRandomValues(new Uint8Array(32));
		const token = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
		const newProfile = { name, token };
		localStorage.setItem(profileKey, JSON.stringify(newProfile));
		return newProfile;
	};
	// shortcut: simultaneous first use can race without Web Locks, switch to IndexedDB if supporting older browsers.
	return navigator.locks ? navigator.locks.request(profileKey, loadOrCreate) : loadOrCreate();
}

export function isProfileTag(tag) {
	return Number.isSafeInteger(tag) && tag > 0;
}

export function displayUsername(name, tag) {
	return isProfileTag(tag) ? `${name}#${String(tag).padStart(4, '0')}` : name;
}

export function rememberTag(token, tag) {
	if (!isProfileTag(tag)) return;
	const profile = getProfile();
	if (profile?.token === token && profile.tag !== tag) {
		localStorage.setItem(profileKey, JSON.stringify({ ...profile, tag }));
	}
}

export function rememberRoom(name, hasPassword) {
	localStorage.setItem(roomPrefix + name, hasPassword ? 'locked' : 'open');
}

export function getSavedRooms() {
	return Object.keys(localStorage)
		.filter(key => key.startsWith(roomPrefix))
		.map(key => ({ name: key.slice(roomPrefix.length), hasPassword: localStorage.getItem(key) === 'locked' }))
		.sort((a, b) => a.name.localeCompare(b.name));
}

export function matchesUsername(person, query) {
	const normalize = value => value.normalize('NFKC').trim().toLocaleLowerCase('zh-CN');
	const search = normalize(query);
	const name = normalize(person.name);
	if (!search.includes('#')) return name.includes(search);
	const match = /^([^#]*)#([0-9]+)$/.exec(search);
	return Boolean(match && Number(match[2]) === person.tag && (!match[1] || match[1] === name));
}
