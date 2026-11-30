import test from 'node:test';
import assert from 'node:assert/strict';
import { clipboardFiles } from '../client/js/private-clipboard.js';

test('extracts files without reading text and prefers files over items', () => {
  const image = new File(['image'], 'screen.png', { type: 'image/png' });
  const other = new File(['different'], 'screen.png', { type: 'image/png', lastModified: image.lastModified });
  const items = [{ kind: 'file', getAsFile() { throw new Error('must not read items'); } }];
  assert.deepEqual(clipboardFiles({ files: [image, image, other], items }), [image, other]);
  assert.deepEqual(clipboardFiles(null), []);
});

test('falls back to file items and makes unsafe or missing names usable', async () => {
  const image = new File(['image'], '', { type: 'image/png', lastModified: 123 });
  const executable = new File(['app'], 'CON.exe', { type: 'application/octet-stream', lastModified: 456 });
  const video = new File(['video'], 'bad/name?.mp4', { type: 'video/mp4' });
  const items = [
    { kind: 'string', getAsFile() { throw new Error('must not read text'); } },
    ...[image, image, executable, video, null].map((file) => ({ kind: 'file', getAsFile: () => file })),
  ];
  const files = clipboardFiles({ files: [], items });
  assert.deepEqual(files.map((file) => file.name), ['pasted-file.png', '_CON.exe', 'bad_name_.mp4']);
  assert.equal(files[0].type, 'image/png');
  assert.equal(files[0].lastModified, 123);
  assert.equal(await files[1].text(), 'app');
});

test('retains file extension within the protocol name limit', () => {
  const file = new File(['x'], `${'a'.repeat(260)}.mp4`, { type: 'video/mp4' });
  const [renamed] = clipboardFiles({ files: [file] });
  assert.equal(renamed.name.length, 255);
  assert.ok(renamed.name.endsWith('.mp4'));
});
