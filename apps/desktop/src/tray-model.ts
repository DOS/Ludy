// SPDX-License-Identifier: AGPL-3.0-only
// What the tray shows, as data: the icon state, an always-visible tooltip and the menu. No Electron here; main.ts draws it. Labels are
// Vietnamese. Supports sign-in, update, recording status/timer, silent-track warnings, and reconnect prompts for desktop capture (#4516).
import type { UpdateState } from './updater.ts';

export type AuthState =
  | { kind: 'signed-out' }
  | { kind: 'signing-in' }
  // `online`: the last check of the token reached the server. `persisted`: the token is in the OS key store (false: in memory only).
  | { kind: 'signed-in'; orgSlug: string; online: boolean; persisted: boolean };

export type CapturePhase = 'idle' | 'consent' | 'preparing' | 'recording' | 'paused' | 'uploading';

export interface CaptureTrayState {
  enabled: boolean;
  reconnectNeeded: boolean;
  agendaEnabled: boolean;
  phase: CapturePhase;
  meetingTitle: string | null;
  elapsedMs: number;
  detectedApp: string | null;
  warning: string | null;
  // Recordings kept on this computer that were not uploaded (#5860); absent or 0 when none.
  pendingRecordings?: number;
  // True while pending recordings are being retried or deleted (#6597).
  retryingRecordings?: boolean;
}

export interface DesktopTrayState {
  notificationsAvailable: boolean;
  notificationsEnabled: boolean;
  quickAddAvailable: boolean;
  quickAddEnabled: boolean;
  quickAddAccelerator: string;
  reconnectNeeded: boolean;
  shortcutError: string | null;
}

export interface ShellModel {
  auth: AuthState;
  update: UpdateState;
  // The configuration problems (Vietnamese), empty when fine.
  configProblems: readonly string[];
  // Whether a Ludy address is configured at all.
  configured: boolean;
  // The last thing worth telling the member, such as a refused sign-in; cleared by the next action.
  notice: string | null;
  capture?: CaptureTrayState;
  desktop?: DesktopTrayState;
}

export type TrayIcon = 'signed-out' | 'signed-in' | 'recording' | 'paused' | 'update' | 'error';
export type TrayItemId =
  | 'open'
  | 'sign-in'
  | 'cancel-sign-in'
  | 'sign-out'
  | 'record'
  | 'pause-record'
  | 'resume-record'
  | 'stop-record'
  | 'reconnect-capture'
  | 'retry-recordings'
  | 'delete-recordings'
  | 'quick-add'
  | 'settings'
  | 'reconnect-d3'
  | 'restart'
  | 'quit';

export type TrayItem = { kind: 'status'; label: string } | { kind: 'action'; id: TrayItemId; label: string; enabled: boolean } | { kind: 'separator' };

export interface TraySpec {
  icon: TrayIcon;
  tooltip: string;
  items: TrayItem[];
}

const MAX_CLOCK_SECONDS = 35_999_999; // 9999:59:59
const MAX_TOOLTIP_UTF16 = 127;
const MAX_MEETING_TITLE_CP = 40;
const MAX_DETECTED_APP_CP = 40;
const MAX_ORG_SLUG_CP = 48;
const MAX_UPDATE_VERSION_CP = 32;
const MAX_ERROR_TEXT_CP = 120;
const MAX_NOTICE_TEXT_CP = 160;
// Work bounds: a longer raw text is cut before any regex, NFC or segmenter pass, and only the first config problems are read.
const MAX_RAW_TEXT_UTF16 = 4_096;
const MAX_CONFIG_PROBLEM_SCAN = 32;
// No real emoji part or letter comes near this many code points; a longer one is stacked marks and may be cut inside.
const MAX_CLUSTER_CP = 16;
const CONTROL_WHITESPACE_RE = /[\t\n\r\v\f\u0085\u2028\u2029]+/g;
// Strip C0/C1 controls, lone surrogates, Unicode format chars (\p{Cf}) except emoji ZWJ (\u200D),
// and invisible filler/tag code points so spoofing strings cannot fake errors or reorder labels. Variation selectors go too
// (Mongolian, \uFE00-\uFE0E and the supplement); \uFE0F stays only right after an emoji, see STRAY_EMOJI_VS_RE.
const CONTROL_AND_BIDI_RE =
  /(?:(?!\u200D)[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u2800\u3164\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]|[\u180B-\u180F]|[\uFE00-\uFE0E]|[\u{E0100}-\u{E01EF}])+/gu;
const STRAY_EMOJI_VS_RE = /(?<!\p{Emoji})\uFE0F/gu;
// Keep ZWJ (\u200D) only inside valid emoji pictographic sequences; strip edge, repeated, and interior text ZWJ.
const NON_EMOJI_ZWJ_RE = /(?<!\p{Extended_Pictographic}[\p{Emoji_Modifier}\uFE0F]?)\u200D|\u200D(?!\p{Extended_Pictographic})/gu;

// Used only where Intl.Segmenter is missing: flag pairs, a base with its marks, skin tones and ZWJ emoji parts, or stray marks.
const FALLBACK_CLUSTER_RE = /\p{Regional_Indicator}{2}|[^\p{M}](?:[\p{M}\p{Emoji_Modifier}]|\u200D\p{Extended_Pictographic})*|\p{M}+/gu;

let segmenter: Intl.Segmenter | null | undefined;

function* graphemes(text: string): Generator<string> {
  if (segmenter === undefined) {
    try {
      segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    } catch {
      segmenter = null;
    }
  }
  if (segmenter === null) {
    for (const match of text.matchAll(FALLBACK_CLUSTER_RE)) yield match[0];
    return;
  }
  for (const part of segmenter.segment(text)) yield part.segment;
}

type Measure = (text: string) => number;
const codePointLength: Measure = (text) => Array.from(text).length;
const utf16Length: Measure = (text) => text.length;

// The longest prefix of whole graphemes within `max`. When a ZWJ emoji does not fit whole, its leading emoji that fit are kept
// (a cut 👩‍💻 becomes 👩), so what is left is still a complete emoji.
function takePrefix(text: string, max: number, measure: Measure): string {
  let out = '';
  let used = 0;
  for (const cluster of graphemes(text)) {
    const size = measure(cluster);
    if (used + size <= max) {
      out += cluster;
      used += size;
      continue;
    }
    const parts = cluster.split(/(?=\u200D)/u).flatMap((part) => (codePointLength(part) > MAX_CLUSTER_CP ? Array.from(part) : [part]));
    for (const part of parts) {
      const partSize = measure(part);
      if (used + partSize > max) break;
      out += part;
      used += partSize;
    }
    break;
  }
  return out.replace(/\u200D+$/u, '');
}

// `clean` cut to `limit` with '...', at a word boundary when one is near, and never down to a bare '...'.
function truncateClean(clean: string, limit: number, measure: Measure): string {
  if (measure(clean) <= limit) return clean;
  const budget = limit - 3;
  if (budget <= 0) return takePrefix(clean, limit, measure);
  const slice = takePrefix(clean, budget, measure);
  const beforeLastSpace = slice.slice(0, Math.max(0, slice.lastIndexOf(' ')));
  const rawCut = measure(beforeLastSpace) > Math.floor(budget * 0.5) ? beforeLastSpace : slice;
  const kept = rawCut.replace(/[.\s,;:-]+$/, '') || rawCut.trim() || slice.trim();
  return kept.length > 0 ? `${kept}...` : takePrefix(clean, limit, measure).trim();
}

// Drops the last grapheme, which the raw cut may have split, unless it is the only one.
function dropLastGrapheme(text: string): string {
  const clusters = Array.from(graphemes(text));
  return clusters.length > 1 ? clusters.slice(0, -1).join('') : text;
}

export function sanitizeTrayText(raw: string | null | undefined, maxCodePoints?: number | undefined): string {
  if (typeof raw !== 'string') return '';
  const cut = raw.length > MAX_RAW_TEXT_UTF16;
  const text = (cut ? raw.slice(0, MAX_RAW_TEXT_UTF16) : raw)
    .replace(CONTROL_WHITESPACE_RE, ' ')
    .replace(CONTROL_AND_BIDI_RE, '')
    .replace(STRAY_EMOJI_VS_RE, '')
    .replace(NON_EMOJI_ZWJ_RE, '')
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trimStart();
  const clean = (cut ? dropLastGrapheme(text) : text).trimEnd();
  if (clean.length === 0 || maxCodePoints === undefined) return clean;
  if (typeof maxCodePoints !== 'number' || !Number.isFinite(maxCodePoints)) return '';
  const limit = Math.floor(maxCodePoints);
  return limit <= 0 ? '' : truncateClean(clean, limit, codePointLength);
}

// An own property of an untrusted value; undefined when it is missing, the value is no object, or the read throws.
function readOwn(source: unknown, key: string | number): unknown {
  try {
    if (typeof source !== 'object' || source === null || !Object.hasOwn(source, key)) return undefined;
    return (source as Record<string | number, unknown>)[key];
  } catch {
    return undefined;
  }
}

function nonEmptyTrayText(raw: unknown, maxCodePoints: number): string | null {
  const clean = typeof raw === 'string' ? sanitizeTrayText(raw, maxCodePoints) : '';
  return clean.length > 0 ? clean : null;
}

function safeIsArray(value: unknown): boolean {
  try {
    return Array.isArray(value);
  } catch {
    return false; // a revoked Proxy
  }
}

function firstSanitizedText(values: unknown, maxCodePoints: number): string | null {
  if (!safeIsArray(values)) return null;
  const length = readOwn(values, 'length');
  const count = typeof length === 'number' ? Math.min(length, MAX_CONFIG_PROBLEM_SCAN) : 0;
  for (let i = 0; i < count; i += 1) {
    const clean = nonEmptyTrayText(readOwn(values, i), maxCodePoints);
    if (clean !== null) return clean;
  }
  return null;
}

function normalizePendingCount(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(raw)) : 0;
}

export function formatDurationClock(elapsedMs: number): string {
  const safeMs = typeof elapsedMs === 'number' && Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;
  const total = Math.min(MAX_CLOCK_SECONDS, Math.floor(safeMs / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
}

// The model as the tray uses it: each field read once, and anything missing, malformed or throwing replaced by a safe value.
interface AuthView {
  kind: AuthState['kind'];
  orgSlug: unknown;
  online: boolean;
  persisted: boolean;
}

interface CaptureView {
  enabled: boolean;
  reconnectNeeded: boolean;
  phase: CapturePhase | 'unknown';
  meetingTitle: unknown;
  elapsedMs: unknown;
  detectedApp: unknown;
  warning: unknown;
  pending: number;
  retrying: boolean;
}

function readAuth(raw: unknown): AuthView {
  const kind = readOwn(raw, 'kind');
  return {
    kind: kind === 'signed-in' || kind === 'signing-in' ? kind : 'signed-out',
    orgSlug: readOwn(raw, 'orgSlug'),
    online: readOwn(raw, 'online') === true,
    persisted: readOwn(raw, 'persisted') === true,
  };
}

function readPhase(raw: unknown): CapturePhase | 'unknown' {
  switch (raw) {
    case 'idle':
    case 'consent':
    case 'preparing':
    case 'recording':
    case 'paused':
    case 'uploading':
      return raw;
    default:
      return 'unknown';
  }
}

function readCapture(raw: unknown): CaptureView | null {
  if (typeof raw !== 'object' || raw === null) return null;
  return {
    enabled: readOwn(raw, 'enabled') === true,
    reconnectNeeded: readOwn(raw, 'reconnectNeeded') === true,
    phase: readPhase(readOwn(raw, 'phase')),
    meetingTitle: readOwn(raw, 'meetingTitle'),
    elapsedMs: readOwn(raw, 'elapsedMs'),
    detectedApp: readOwn(raw, 'detectedApp'),
    warning: readOwn(raw, 'warning'),
    pending: normalizePendingCount(readOwn(raw, 'pendingRecordings')),
    retrying: readOwn(raw, 'retryingRecordings') === true,
  };
}

function timedLine(prefix: string, capture: CaptureView): string {
  const title = nonEmptyTrayText(capture.meetingTitle, MAX_MEETING_TITLE_CP);
  const elapsedMs = typeof capture.elapsedMs === 'number' ? capture.elapsedMs : 0;
  return `${prefix}${title ? ` ${title}` : ''} (${formatDurationClock(elapsedMs)})`;
}

function statusLine(configured: boolean, auth: AuthView, capture: CaptureView | null, firstConfigProblem: string | null): string {
  if (!configured) return firstConfigProblem ?? 'Chưa cấu hình địa chỉ Ludy (LUDY_URL)';
  if (auth.kind === 'signed-out') return 'Chưa đăng nhập';
  if (auth.kind === 'signing-in') return 'Đang chờ bạn đăng nhập trên trình duyệt';
  if (capture !== null) {
    switch (capture.phase) {
      case 'consent':
        return 'Đang chờ xác nhận ghi âm...';
      case 'preparing':
        return 'Đang chuẩn bị ghi âm...';
      case 'recording':
        return timedLine('Đang ghi âm', capture);
      case 'paused':
        return timedLine('Đang tạm dừng', capture);
      case 'uploading':
        return 'Đang tải bản ghi lên máy chủ';
      case 'idle':
      case 'unknown':
        break;
    }
  }
  const orgSlug = nonEmptyTrayText(auth.orgSlug, MAX_ORG_SLUG_CP);
  const orgPart = orgSlug ? ` (${orgSlug})` : '';
  return `Đã đăng nhập${orgPart}${auth.online ? '' : ', chưa kết nối được máy chủ'}${auth.persisted ? '' : ', chỉ lưu trong phiên này'}`;
}

function updateLine(kind: unknown, noFeed: boolean, rawVersion: unknown): string | null {
  switch (kind) {
    case 'off':
      return noFeed ? 'Tự cập nhật: tắt (chưa có địa chỉ cập nhật)' : 'Tự cập nhật: tắt (bản chạy này không cài bằng trình cài đặt)';
    case 'checking':
      return 'Đang kiểm tra bản cập nhật';
    case 'downloading':
      return 'Đang tải bản cập nhật';
    case 'ready': {
      const version = nonEmptyTrayText(rawVersion, MAX_UPDATE_VERSION_CP);
      return `Có bản cập nhật${version ? ` ${version}` : ''}, sẵn sàng khởi động lại`;
    }
    case 'failed':
      return 'Cập nhật lỗi, bản đang chạy không đổi';
    default:
      return null; // idle, or a state this build does not know
  }
}

export function truncateTooltip(text: string, maxLen = MAX_TOOLTIP_UTF16): string {
  if (typeof maxLen !== 'number' || !Number.isFinite(maxLen)) return '';
  const limit = Math.floor(maxLen);
  if (limit <= 0) return '';
  return truncateClean(sanitizeTrayText(text), limit, utf16Length);
}

export function describeTray(model: ShellModel): TraySpec {
  const configured = readOwn(model, 'configured') === true;
  const auth = readAuth(readOwn(model, 'auth'));
  const capture = readCapture(readOwn(model, 'capture'));
  const rawUpdate = readOwn(model, 'update');
  const updateKind = readOwn(rawUpdate, 'kind');
  const updateOffNoFeed = updateKind === 'off' && readOwn(rawUpdate, 'reason') === 'no-feed';
  const rawDesktop = readOwn(model, 'desktop');
  const hasDesktop = typeof rawDesktop === 'object' && rawDesktop !== null;
  const signedIn = auth.kind === 'signed-in';
  const signingIn = auth.kind === 'signing-in';
  const recording = signedIn && capture?.phase === 'recording';
  const paused = signedIn && capture?.phase === 'paused';
  // An unknown phase counts as busy: a recording may be running, so nothing that would lose it is offered.
  const busy = signedIn && capture !== null && capture.phase !== 'idle';
  const updateReady = updateKind === 'ready';
  const firstConfigProblem = firstSanitizedText(readOwn(model, 'configProblems'), MAX_ERROR_TEXT_CP);
  const notice = nonEmptyTrayText(readOwn(model, 'notice'), MAX_NOTICE_TEXT_CP);
  const shortcutError = signedIn ? nonEmptyTrayText(readOwn(rawDesktop, 'shortcutError'), MAX_ERROR_TEXT_CP) : null;
  const hasError = !configured || firstConfigProblem !== null || updateKind === 'failed' || notice !== null || shortcutError !== null;
  const icon: TrayIcon = recording ? 'recording' : paused ? 'paused' : hasError ? 'error' : updateReady ? 'update' : signedIn ? 'signed-in' : 'signed-out';

  const status = statusLine(configured, auth, capture, firstConfigProblem);
  const warning = recording || paused ? nonEmptyTrayText(capture?.warning, MAX_ERROR_TEXT_CP) : null;
  const update = updateLine(updateKind, updateOffNoFeed, readOwn(rawUpdate, 'version'));
  const tooltipUpdate = updateOffNoFeed ? null : update;
  const pending = capture?.pending ?? 0;
  const retryingRecordings = capture?.retrying ?? false;
  const pendingLine = pending > 0 ? `${pending} bản ghi chưa tải lên` : null;
  const showCaptureReconnect = signedIn && capture !== null && !capture.enabled && capture.reconnectNeeded && capture.phase === 'idle';
  const showDesktopReconnect = signedIn && readOwn(rawDesktop, 'reconnectNeeded') === true && !capture?.reconnectNeeded;
  const lines = [
    status,
    ...(warning ? [warning] : []),
    ...(pendingLine ? [pendingLine] : []),
    ...(shortcutError ? [shortcutError] : []),
    ...(tooltipUpdate ? [tooltipUpdate] : []),
    ...(notice ? [notice] : []),
  ];
  const items: TrayItem[] = [{ kind: 'status', label: status }];
  if (warning) items.push({ kind: 'status', label: warning });
  if (pendingLine) items.push({ kind: 'status', label: pendingLine });
  if (shortcutError) items.push({ kind: 'status', label: shortcutError });
  if (showCaptureReconnect) {
    items.push({ kind: 'status', label: 'Máy chủ đã bật ghi âm, cần kết nối lại để cấp quyền' });
  } else if (showDesktopReconnect) {
    items.push({ kind: 'status', label: 'Phiên đăng nhập cũ chưa có quyền thông báo / Lưu nhanh' });
  }
  if (update) items.push({ kind: 'status', label: update });
  if (notice) items.push({ kind: 'status', label: notice });
  items.push({ kind: 'separator' });

  if (signedIn && recording) {
    items.push({ kind: 'action', id: 'pause-record', label: 'Tạm dừng ghi âm', enabled: true });
    items.push({ kind: 'action', id: 'stop-record', label: 'Dừng ghi âm và lưu', enabled: true });
  } else if (signedIn && paused) {
    items.push({ kind: 'action', id: 'resume-record', label: 'Tiếp tục ghi âm', enabled: true });
    items.push({ kind: 'action', id: 'stop-record', label: 'Dừng ghi âm và lưu', enabled: true });
  } else if (signedIn && capture?.enabled) {
    const detectedApp = nonEmptyTrayText(capture.detectedApp, MAX_DETECTED_APP_CP);
    const label = detectedApp ? `Ghi cuộc họp (${detectedApp})...` : 'Ghi cuộc họp...';
    items.push({ kind: 'action', id: 'record', label, enabled: configured && capture.phase === 'idle' });
  } else if (showCaptureReconnect) {
    items.push({ kind: 'action', id: 'reconnect-capture', label: 'Kết nối lại để bật ghi âm', enabled: configured });
  }

  if (pending > 0) {
    // Retry needs the account that recorded; the member may delete whenever nothing is being recorded or sent.
    items.push({
      kind: 'action',
      id: 'retry-recordings',
      label: retryingRecordings ? 'Đang tải lại bản ghi...' : 'Tải lại bản ghi chưa tải lên',
      enabled: configured && signedIn && !busy && !retryingRecordings,
    });
    items.push({
      kind: 'action',
      id: 'delete-recordings',
      label: 'Xóa bản ghi chưa tải lên...',
      enabled: !busy && !retryingRecordings,
    });
  }

  if (signedIn && hasDesktop) {
    if (readOwn(rawDesktop, 'quickAddAvailable') === true) {
      items.push({ kind: 'action', id: 'quick-add', label: 'Lưu nhanh...', enabled: configured });
    }
    if (showDesktopReconnect) {
      items.push({ kind: 'action', id: 'reconnect-d3', label: 'Kết nối lại để bật thông báo & Lưu nhanh', enabled: configured });
    }
    items.push({ kind: 'action', id: 'settings', label: 'Cài đặt...', enabled: configured });
  }

  items.push({ kind: 'action', id: 'open', label: 'Mở Ludy', enabled: configured });
  if (signingIn) items.push({ kind: 'action', id: 'cancel-sign-in', label: 'Hủy đăng nhập', enabled: true });
  else if (signedIn) items.push({ kind: 'action', id: 'sign-out', label: 'Đăng xuất', enabled: !busy });
  else items.push({ kind: 'action', id: 'sign-in', label: 'Đăng nhập', enabled: configured });
  if (updateReady) items.push({ kind: 'action', id: 'restart', label: 'Khởi động lại để cập nhật', enabled: !busy });
  items.push({ kind: 'separator' });
  items.push({ kind: 'action', id: 'quit', label: 'Thoát', enabled: true });
  // The tooltip is the always-visible state; Windows keeps it to 127 characters.
  return { icon, tooltip: truncateTooltip(`Ludy Desktop: ${lines.join('. ')}`), items };
}
