// SPDX-License-Identifier: AGPL-3.0-only
// Shared browser attachment helpers (clipboard file extraction + blob download).
const EXT_BY_MIME: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

export interface ClipboardLike {
  items?: ArrayLike<{ kind: string; type: string; getAsFile: () => File | null }> | null;
  files?: ArrayLike<File> | null;
}

export function extractClipboardFiles(clipboardData: ClipboardLike | null | undefined, now = Date.now()): File[] {
  if (!clipboardData) return [];
  const raw: File[] = [];
  if (clipboardData.items && clipboardData.items.length > 0) {
    for (let i = 0; i < clipboardData.items.length; i++) {
      const item = clipboardData.items[i];
      if (!item || item.kind !== 'file') continue;
      const file = item.getAsFile();
      if (file) raw.push(file);
    }
  }
  if (raw.length === 0 && clipboardData.files && clipboardData.files.length > 0) {
    for (let i = 0; i < clipboardData.files.length; i++) {
      const file = clipboardData.files[i];
      if (file) raw.push(file);
    }
  }
  return raw.map((file, idx) => {
    const trimmed = file.name.trim();
    const genericImage = trimmed === '' || trimmed === 'image.png' || trimmed === 'blob';
    if (!genericImage) return file;
    const ext = EXT_BY_MIME[file.type.toLowerCase()] ?? 'png';
    const stamp = idx === 0 ? `${now}` : `${now}-${idx + 1}`;
    return new File([file], `anh-chup-${stamp}.${ext}`, {
      type: file.type || 'image/png',
      lastModified: file.lastModified || now,
    });
  });
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
