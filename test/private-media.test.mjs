import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMediaPreview } from '../client/js/private-media.js';
import worker from '../worker/index.js';

class Element {
  constructor(tag) { this.tagName = tag; this.children = []; this.attributes = {}; this.listeners = {}; }
  setAttribute(name, value) { this.attributes[name] = value; }
  removeAttribute(name) { delete this.attributes[name]; if (name === 'src') this.src = ''; }
  addEventListener(name, callback) { this.listeners[name] = callback; }
  replaceChildren(...children) { this.children = children; }
  get firstElementChild() { return this.children[0]; }
  pause() { this.paused = true; }
}
class Observer {
  constructor(callback) { this.callback = callback; }
  observe(node) { this.node = node; }
  disconnect() { this.disconnected = true; }
  show(visible = true) { this.callback([{ target: this.node, isIntersecting: visible }]); }
}
globalThis.document = { createElement: tag => new Element(tag) };
globalThis.IntersectionObserver = Observer;
const originalCreate = URL.createObjectURL;
const originalRevoke = URL.revokeObjectURL;
const blobs = [];
const revoked = [];
URL.createObjectURL = blob => { blobs.push(blob); return `blob:test-${blobs.length}`; };
URL.revokeObjectURL = url => revoked.push(url);
const tick = () => new Promise(resolve => setImmediate(resolve));
const observe = [];
globalThis.IntersectionObserver = class extends Observer { constructor(callback) { super(callback); observe.push(this); } };

test('media previews are lazy, safe, bounded and released', async (t) => {
  t.after(() => { URL.createObjectURL = originalCreate; URL.revokeObjectURL = originalRevoke; });
  assert.equal(createMediaPreview({ name: 'bad.svg', type: 'image/svg+xml' }, () => {}), null);
  assert.equal(createMediaPreview({ name: 'bad.png', type: 'text/html' }, () => {}), null);
  assert.equal(createMediaPreview({ name: 'unknown.xyz', type: '' }, () => {}), null);

  let calls = 0;
  let opened = 0;
  const image = createMediaPreview({ name: 'old.GIF', type: '' }, async () => { calls++; return new Uint8Array([1]); }, () => { opened++; });
  assert.equal(calls, 0);
  observe.at(-1).show();
  await tick();
  assert.equal(calls, 1);
  assert.equal(blobs.at(-1).type, 'image/gif');
  assert.equal(image.node.firstElementChild.tagName, 'img');
  assert.equal(image.node.firstElementChild.alt, 'old.GIF');
  image.node.firstElementChild.listeners.click();
  image.node.firstElementChild.listeners.keydown({ key: ' ', preventDefault() {} });
  assert.equal(opened, 2);
  image.dispose();
  image.dispose();
  assert.deepEqual(revoked, ['blob:test-1']);

  const cancelled = createMediaPreview({ name: 'cancel.png', type: 'image/png' }, () => { calls++; });
  observe.at(-1).show();
  cancelled.dispose();
  await tick();
  assert.equal(calls, 1);

  const releases = [];
  const previews = Array.from({ length: 5 }, (_, i) => createMediaPreview({ name: `${i}.mp4`, type: 'video/mp4' }, () => {
    calls++;
    return new Promise(resolve => releases.push(resolve));
  }));
  const observers = observe.slice(-5);
  observers.forEach(observer => observer.show());
  await tick();
  assert.equal(releases.length, 3);
  observers[3].show(false);
  previews[4].dispose();
  releases[0](new Uint8Array([2]));
  await tick();
  assert.equal(releases.length, 3);
  observers[3].show();
  await tick();
  assert.equal(releases.length, 4);
  const video = previews[0].node.firstElementChild;
  assert.equal(video.tagName, 'video');
  assert.equal(video.controls, true);
  assert.equal(video.autoplay, undefined);
  previews[0].dispose();
  assert.equal(video.paused, true);
  previews[1].dispose();
  releases[1](new Uint8Array([3]));
  releases[2](new Uint8Array([4]));
  releases[3](new Uint8Array([5]));
  await tick();
  assert.equal(previews[1].node.firstElementChild, undefined);
  previews.forEach(preview => preview.dispose());
  assert.equal(blobs.length, 4);
  assert.equal(revoked.length, 4);

  const failure = createMediaPreview({ name: 'fail.png', type: 'image/png' }, async () => { throw new Error('decrypt'); });
  observe.at(-1).show();
  await tick();
  assert.match(failure.node.textContent, /预览失败/);
  failure.dispose();
});

test('only the private page CSP gains blob media access', async () => {
  const env = {
    PRIVATE_CHAT: { idFromName: () => '', get: () => ({ fetch: async () => new Response('ok') }) },
    ASSETS: { fetch: async () => new Response('page') },
  };
  const privatePage = await worker.fetch(new Request('https://example.test/private.html'), env);
  const legacyPage = await worker.fetch(new Request('https://example.test/legacy'), env);
  assert.match(privatePage.headers.get('content-security-policy'), /(?:^|; )media-src 'self' blob:(?:;|$)/);
  assert.doesNotMatch(legacyPage.headers.get('content-security-policy'), /media-src/);
});
