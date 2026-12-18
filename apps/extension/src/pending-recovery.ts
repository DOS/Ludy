// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for the popup's "recordings still on this device" list (#9856): the metadata line, the safe backup file name and the sequential
// retry-all loop. No DOM, no chrome.* and no network here, so every rule is unit tested.
import { formatClock, type RecordingMeta } from '@ludy/meeting-recorder';

const BACKUP_TITLE_MAX = 60;

function two(n: number): string {
  return String(n).padStart(2, '0');
}

// `dd/mm HH:mm` in the device's own time zone.
export function formatPendingTimestamp(startedAt: number): string {
  const d = new Date(startedAt);
  if (Number.isNaN(d.getTime())) return '';
  return `${two(d.getDate())}/${two(d.getMonth() + 1)} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

export interface PendingMetaParts {
  kind: 'audio' | 'video';
  duration: string;
  recordedAt: string;
}

export function pendingMetaParts(meta: Pick<RecordingMeta, 'kind' | 'elapsedMs' | 'startedAt'>): PendingMetaParts {
  return { kind: meta.kind === 'video' ? 'video' : 'audio', duration: formatClock(meta.elapsedMs), recordedAt: formatPendingTimestamp(meta.startedAt) };
}

// `<safe-title>-YYYYMMDD-HHMM.webm`: no path separators, no control or reserved characters, no leading dots, a clamped length.
export function backupFileName(title: string, startedAt: number): string {
  const safe = title
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, BACKUP_TITLE_MAX)
    .trim();
  const d = new Date(startedAt);
  const stamp = Number.isNaN(d.getTime()) ? '00000000-0000' : `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}`;
  return `${safe || 'meeting'}-${stamp}.webm`;
}

export interface RetryAllResult {
  uploaded: number;
  total: number;
  // True when the loop was cut short: cancelled (org switch, sign-out) or an upload failed.
  stopped: boolean;
  cancelled: boolean;
  failureMessage: string | null;
}

// Uploads the items one after the other, oldest first (the caller sorts). It stops at the first failure and as soon as `isCancelled()` is true,
// so a sign-out, a 401 or an org switch never leaves a second upload running under another account.
export async function retryAllSequentially<T>(
  items: readonly T[],
  upload: (item: T) => Promise<{ ok: true } | { ok: false; message: string }>,
  isCancelled: () => boolean,
  onProgress: (current: number, total: number) => void,
): Promise<RetryAllResult> {
  const total = items.length;
  let uploaded = 0;
  for (const item of items) {
    if (isCancelled()) return { uploaded, total, stopped: true, cancelled: true, failureMessage: null };
    onProgress(uploaded + 1, total);
    const done = await upload(item);
    if (isCancelled()) return { uploaded: done.ok ? uploaded + 1 : uploaded, total, stopped: true, cancelled: true, failureMessage: null };
    if (!done.ok) return { uploaded, total, stopped: true, cancelled: false, failureMessage: done.message };
    uploaded += 1;
  }
  return { uploaded, total, stopped: false, cancelled: false, failureMessage: null };
}
