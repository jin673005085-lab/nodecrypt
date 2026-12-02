import { mediaType } from './private-media.js';

export function createAttachmentViewer(dialog) {
  const title = dialog.querySelector('[data-viewer-title]');
  const content = dialog.querySelector('[data-viewer-content]');
  const notice = dialog.querySelector('[data-viewer-notice]');
  const menu = dialog.querySelector('details');
  const download = dialog.querySelector('[data-viewer-download]');
  let generation = 0, url, save;

  function clear() {
    generation++;
    const media = content.querySelector('video');
    if (media) media.pause();
    content.replaceChildren();
    notice.textContent = '';
    if (url) URL.revokeObjectURL(url);
    url = undefined;
    menu.open = false;
  }

  dialog.addEventListener('close', () => { if (!dialog.open) clear(); });
  download.addEventListener('click', async () => {
    const current = generation;
    menu.open = false;
    menu.querySelector('summary').focus();
    download.disabled = true;
    try { await save(); }
    catch (error) { if (current === generation) notice.textContent = error.message || '下载失败，请重试'; }
    finally { download.disabled = false; }
  });

  return function open(meta, loadBytes, saveAttachment) {
    clear();
    const current = generation;
    save = saveAttachment;
    title.textContent = meta.name || '附件';
    const media = mediaType(meta);
    content.textContent = media ? '正在加载附件…' : '此文件无法预览，可通过右上角菜单下载。';
    if (!dialog.open) dialog.showModal();
    if (!media) return;
    Promise.resolve().then(loadBytes).then(bytes => {
      if (current !== generation || !dialog.open) return;
      url = URL.createObjectURL(new Blob([bytes], { type: media.type }));
      const node = document.createElement(media.kind === 'image' ? 'img' : 'video');
      if (media.kind === 'image') node.alt = meta.name || '图片附件';
      else {
        node.controls = true;
        node.preload = 'metadata';
        node.setAttribute('controlslist', 'nodownload');
        node.setAttribute('aria-label', meta.name || '视频附件');
      }
      node.addEventListener('error', () => { if (current === generation) content.textContent = '预览失败，可通过右上角菜单下载。'; }, { once: true });
      node.src = url;
      content.replaceChildren(node);
    }).catch(() => {
      if (current === generation) content.textContent = '附件加载失败，可通过右上角菜单重试下载。';
    });
  };
}
