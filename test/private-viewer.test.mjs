import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAttachmentViewer } from '../client/js/private-viewer.js';

class Element {
  constructor(tag = '') { this.tagName = tag; this.listeners = {}; this.children = []; this.open = false; }
  addEventListener(name, callback) { this.listeners[name] = callback; }
  setAttribute(name, value) { this[name] = value; }
  replaceChildren(...children) { this.children = children; }
  querySelector(tag) { return this.children.find(child => child.tagName === tag); }
  showModal() { this.open = true; }
  close() { this.open = false; this.listeners.close(); }
  pause() { this.paused = true; }
  focus() { this.focused = true; }
}

test('viewer renders only allowed media, cancels stale loads and downloads every file type', async (t) => {
  const originalDocument = globalThis.document;
  const originalCreate = URL.createObjectURL, originalRevoke = URL.revokeObjectURL;
  t.after(() => { globalThis.document = originalDocument; URL.createObjectURL = originalCreate; URL.revokeObjectURL = originalRevoke; });
  globalThis.document = { createElement: tag => new Element(tag) };
  const blobs = [], revoked = [];
  URL.createObjectURL = blob => { blobs.push(blob); return `blob:${blobs.length}`; };
  URL.revokeObjectURL = url => revoked.push(url);
  const dialog = new Element(), title = new Element(), content = new Element(), notice = new Element(), menu = new Element(), download = new Element();
  const elements = { '[data-viewer-title]': title, '[data-viewer-content]': content, '[data-viewer-notice]': notice, details: menu, '[data-viewer-download]': download };
  dialog.querySelector = selector => elements[selector];
  menu.children.push(new Element('summary'));
  const open = createAttachmentViewer(dialog);
  let resolve, downloaded = 0;
  open({ name: 'late.png', type: 'image/png' }, () => new Promise(done => { resolve = done; }), () => {});
  await Promise.resolve();
  open({ name: 'unsafe.svg', type: 'image/svg+xml' }, () => { throw new Error('must not load'); }, async () => { downloaded++; });
  resolve(new Uint8Array([1]));
  await new Promise(done => setImmediate(done));
  assert.equal(blobs.length, 0);
  assert.match(content.textContent, /无法预览/);
  assert.equal(downloaded, 0);
  menu.open = true;
  await download.listeners.click();
  assert.equal(downloaded, 1);
  assert.equal(menu.open, false);
  assert.equal(menu.children[0].focused, true);

  open({ name: 'clip.mp4', type: '' }, async () => new Uint8Array([2]), async () => {});
  await new Promise(done => setImmediate(done));
  assert.equal(blobs[0].type, 'video/mp4');
  const video = content.children[0];
  assert.equal(video.controls, true);
  assert.equal(video.controlslist, 'nodownload');
  dialog.close();
  assert.equal(video.paused, true);
  assert.deepEqual(revoked, ['blob:1']);
});
