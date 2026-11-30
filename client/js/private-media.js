const types = {
  'image/jpeg': 'image', 'image/png': 'image', 'image/gif': 'image', 'image/webp': 'image',
  'image/avif': 'image', 'image/bmp': 'image',
  'video/mp4': 'video', 'video/webm': 'video', 'video/ogg': 'video', 'video/quicktime': 'video',
};
const extensions = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', bmp: 'image/bmp', mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm',
  ogv: 'video/ogg', mov: 'video/quicktime',
};

const queue = [];
let loading = 0;

function drain() {
  while (loading < 3 && queue.length) {
    const job = queue.shift();
    job.queued = false;
    if (job.disposed || !job.visible) continue;
    job.started = true;
    job.observer.disconnect();
    loading++;
    Promise.resolve().then(job.load).finally(() => { loading--; drain(); });
  }
}

export function createMediaPreview(meta, loadBytes) {
  const name = typeof meta?.name === 'string' ? meta.name : '';
  let type = typeof meta?.type === 'string' ? meta.type.trim().toLowerCase() : '';
  if (!type || type === 'application/octet-stream') type = extensions[name.split('.').pop().toLowerCase()] || '';
  const kind = Object.hasOwn(types, type) && types[type];
  if (!kind || typeof loadBytes !== 'function' || typeof IntersectionObserver === 'undefined') return null;

  const node = document.createElement('div');
  node.className = 'private-media';
  node.textContent = '媒体预览加载中…';
  node.setAttribute('role', 'status');
  let url;
  const job = {
    visible: false, queued: false, disposed: false,
    async load() {
      try {
        if (job.disposed) return;
        const bytes = await loadBytes();
        if (job.disposed) return;
        url = URL.createObjectURL(new Blob([bytes], { type }));
        const media = document.createElement(kind === 'image' ? 'img' : 'video');
        if (kind === 'image') media.alt = name || '图片附件';
        else {
          media.controls = true;
          media.preload = 'metadata';
          media.setAttribute('aria-label', name || '视频附件');
        }
        media.addEventListener('error', () => {
          if (!job.disposed) node.textContent = '预览失败，请下载附件查看';
        }, { once: true });
        media.src = url;
        node.removeAttribute('role');
        node.replaceChildren(media);
      } catch {
        if (!job.disposed) node.textContent = '预览失败，请下载附件查看';
      }
    },
  };
  job.observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.target !== node || job.disposed || job.started) continue;
      job.visible = entry.isIntersecting;
      if (job.visible && !job.queued) {
        job.queued = true;
        queue.push(job);
        drain();
      }
    }
  });
  job.observer.observe(node);
  return {
    node,
    dispose() {
      if (job.disposed) return;
      job.disposed = true;
      job.observer.disconnect();
      const index = queue.indexOf(job);
      if (index !== -1) queue.splice(index, 1);
      const media = node.firstElementChild;
      if (kind === 'video' && media) media.pause();
      if (media) media.removeAttribute('src');
      if (url) URL.revokeObjectURL(url);
      node.replaceChildren();
    },
  };
}
