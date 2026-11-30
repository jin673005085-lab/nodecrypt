const extensions = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp',
  'video/mp4': '.mp4', 'video/webm': '.webm', 'application/pdf': '.pdf',
};

function safeName(file) {
  let name = file.name.replace(/[\\/:*?"<>|\p{C}]/gu, '_').replace(/[. ]+$/u, '');
  if (!name.trim()) name = `pasted-file${extensions[file.type] ?? ''}`;
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(name)) name = `_${name}`;
  if (name.length > 255) {
    const extension = /\.[^.]{1,20}$/u.exec(name)?.[0] ?? '';
    name = name.slice(0, 255 - extension.length) + extension;
  }
  return name;
}

export function clipboardFiles(clipboardData) {
  const files = Array.from(clipboardData?.files ?? []);
  if (!files.length) {
    for (const item of Array.from(clipboardData?.items ?? [])) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
  }
  return [...new Set(files)].map((file) => {
    const name = safeName(file);
    return name === file.name ? file : new File([file], name, { type: file.type, lastModified: file.lastModified });
  });
}
