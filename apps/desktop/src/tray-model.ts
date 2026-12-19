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

const MAX_CLOCK_SECONDS = Number.MAX_SAFE_INTEGER;
const MAX_TOOLTIP_UTF16 = 127;
const MAX_MEETING_TITLE_CP = 40;
const MAX_DETECTED_APP_CP = 40;
const MAX_ORG_SLUG_CP = 48;
const MAX_UPDATE_VERSION_CP = 32;
const MAX_ERROR_TEXT_CP = 120;
const MAX_NOTICE_TEXT_CP = 160;
const CONTROL_WHITESPACE_RE = /[\t\n\r\v\f\u0085\u2028\u2029]+/g;
const CONTROL_AND_BIDI_RE = /[\p{Cc}\p{Cs}\u00AD\u061C\u200B\u200C\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]+/gu;
const EDGE_ZWJ_RE = /(?:^|\s)\u200D+|\u200D+(?=\s|$)/gu;

export function sanitizeTrayText(raw: string | null | undefined, maxCodePoints?: number | undefined): string {
  if (typeof raw !== 'string') return '';
  const clean = raw
    .replace(CONTROL_WHITESPACE_RE, ' ')
    .replace(CONTROL_AND_BIDI_RE, '')
    .replace(EDGE_ZWJ_RE, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (clean.length === 0 || maxCodePoints === undefined) return clean;
  if (typeof maxCodePoints !== 'number' || !Number.isFinite(maxCodePoints)) return '';
  const limit = Math.floor(maxCodePoints);
  if (limit <= 0) return '';
  const codePoints = Array.from(clean);
  if (codePoints.length <= limit) return clean;
  if (limit <= 3) return codePoints.slice(0, limit).join('');
  const budget = limit - 3;
  const prefix = codePoints.slice(0, budget);
  const lastSpace = prefix.lastIndexOf(' ');
  const cut = (lastSpace > Math.floor(budget * 0.5) ? prefix.slice(0, lastSpace) : prefix).join('');
  return `${cut.replace(/[.\s,;:-]+$/, '')}...`;
}

function nonEmptyTrayText(raw: string | null | undefined, maxCodePoints?: number | undefined): string | null {
  const clean = sanitizeTrayText(raw, maxCodePoints);
  return clean.length > 0 ? clean : null;
}

function firstSanitizedText(values: readonly string[], maxCodePoints: number): string | null {
  for (const value of values) {
    const clean = nonEmptyTrayText(value, maxCodePoints);
    if (clean !== null) return clean;
  }
  return null;
}

function normalizePendingCount(raw: number | undefined): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(raw)) : 0;
}

function takeUtf16Prefix(text: string, maxUnits: number): string {
  let out = '';
  let units = 0;
  for (const cp of Array.from(text)) {
    if (units + cp.length > maxUnits) break;
    out += cp;
    units += cp.length;
  }
  return out;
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

function statusLine(model: ShellModel, firstConfigProblem: string | null): string {
  if (!model.configured) return firstConfigProblem ?? 'Chưa cấu hình địa chỉ Ludy (LUDY_URL)';
  if (model.auth.kind === 'signed-in' && model.capture?.phase === 'consent') {
    return 'Đang chờ xác nhận ghi âm...';
  }
  if (model.auth.kind === 'signed-in' && model.capture?.phase === 'preparing') {
    return 'Đang chuẩn bị ghi âm...';
  }
  if (model.auth.kind === 'signed-in' && model.capture?.phase === 'recording') {
    const meetingTitle = nonEmptyTrayText(model.capture.meetingTitle, MAX_MEETING_TITLE_CP);
    const title = meetingTitle ? ` ${meetingTitle}` : '';
    return `Đang ghi âm${title} (${formatDurationClock(model.capture.elapsedMs)})`;
  }
  if (model.auth.kind === 'signed-in' && model.capture?.phase === 'paused') {
    const meetingTitle = nonEmptyTrayText(model.capture.meetingTitle, MAX_MEETING_TITLE_CP);
    const title = meetingTitle ? ` ${meetingTitle}` : '';
    return `Đang tạm dừng${title} (${formatDurationClock(model.capture.elapsedMs)})`;
  }
  if (model.auth.kind === 'signed-in' && model.capture?.phase === 'uploading') {
    return 'Đang tải bản ghi lên máy chủ';
  }
  switch (model.auth.kind) {
    case 'signed-out':
      return 'Chưa đăng nhập';
    case 'signing-in':
      return 'Đang chờ bạn đăng nhập trên trình duyệt';
    case 'signed-in': {
      const orgSlug = nonEmptyTrayText(model.auth.orgSlug, MAX_ORG_SLUG_CP);
      const orgPart = orgSlug ? ` (${orgSlug})` : '';
      return `Đã đăng nhập${orgPart}${model.auth.online ? '' : ', chưa kết nối được máy chủ'}${model.auth.persisted ? '' : ', chỉ lưu trong phiên này'}`;
    }
  }
}

function updateLine(update: UpdateState): string | null {
  switch (update.kind) {
    case 'off':
      return update.reason === 'no-feed' ? 'Tự cập nhật: tắt (chưa có địa chỉ cập nhật)' : 'Tự cập nhật: tắt (bản chạy này không cài bằng trình cài đặt)';
    case 'checking':
      return 'Đang kiểm tra bản cập nhật';
    case 'downloading':
      return 'Đang tải bản cập nhật';
    case 'ready': {
      const version = nonEmptyTrayText(update.version, MAX_UPDATE_VERSION_CP);
      return `Có bản cập nhật${version ? ` ${version}` : ''}, sẵn sàng khởi động lại`;
    }
    case 'failed':
      return 'Cập nhật lỗi, bản đang chạy không đổi';
    case 'idle':
      return null;
  }
}

export function truncateTooltip(text: string, maxLen = MAX_TOOLTIP_UTF16): string {
  if (typeof maxLen !== 'number' || !Number.isFinite(maxLen)) return '';
  const limit = Math.floor(maxLen);
  if (limit <= 0) return '';
  const clean = sanitizeTrayText(text);
  if (clean.length <= limit) return clean;
  const budget = limit - 3;
  if (budget <= 0) return takeUtf16Prefix(clean, limit);
  const slice = takeUtf16Prefix(clean, budget);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace > Math.floor(budget * 0.5) ? slice.slice(0, lastSpace) : slice;
  return `${cut.replace(/[.\s,;:-]+$/, '')}...`;
}

export function describeTray(model: ShellModel): TraySpec {
  const signedIn = model.auth.kind === 'signed-in';
  const signingIn = model.auth.kind === 'signing-in';
  const capture = model.capture;
  const desktop = model.desktop;
  const recording = signedIn && capture?.phase === 'recording';
  const paused = signedIn && capture?.phase === 'paused';
  const busy =
    signedIn &&
    (capture?.phase === 'consent' ||
      capture?.phase === 'preparing' ||
      capture?.phase === 'recording' ||
      capture?.phase === 'paused' ||
      capture?.phase === 'uploading');
  const updateReady = model.update.kind === 'ready';
  const firstConfigProblem = firstSanitizedText(model.configProblems, MAX_ERROR_TEXT_CP);
  const notice = nonEmptyTrayText(model.notice, MAX_NOTICE_TEXT_CP);
  const shortcutError = signedIn ? nonEmptyTrayText(desktop?.shortcutError, MAX_ERROR_TEXT_CP) : null;
  const hasError = !model.configured || firstConfigProblem !== null || model.update.kind === 'failed' || notice !== null || shortcutError !== null;
  const icon: TrayIcon = recording ? 'recording' : paused ? 'paused' : hasError ? 'error' : updateReady ? 'update' : signedIn ? 'signed-in' : 'signed-out';

  const status = statusLine(model, firstConfigProblem);
  const warning = recording || paused ? nonEmptyTrayText(capture?.warning, MAX_ERROR_TEXT_CP) : null;
  const update = updateLine(model.update);
  const tooltipUpdate = model.update.kind === 'off' && model.update.reason === 'no-feed' ? null : update;
  const pending = normalizePendingCount(capture?.pendingRecordings);
  const retryingRecordings = Boolean(capture?.retryingRecordings);
  const pendingLine = pending > 0 ? `${pending} bản ghi chưa tải lên` : null;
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
  if (signedIn && capture?.reconnectNeeded && capture.phase === 'idle') {
    items.push({ kind: 'status', label: 'Máy chủ đã bật ghi âm, cần kết nối lại để cấp quyền' });
  } else if (signedIn && desktop?.reconnectNeeded) {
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
    items.push({ kind: 'action', id: 'record', label, enabled: capture.phase === 'idle' });
  } else if (signedIn && capture?.reconnectNeeded) {
    items.push({ kind: 'action', id: 'reconnect-capture', label: 'Kết nối lại để bật ghi âm', enabled: true });
  }

  if (pending > 0) {
    // Retry needs the account that recorded; the member may delete whenever nothing is being recorded or sent.
    items.push({
      kind: 'action',
      id: 'retry-recordings',
      label: retryingRecordings ? 'Đang tải lại bản ghi...' : 'Tải lại bản ghi chưa tải lên',
      enabled: signedIn && !busy && !retryingRecordings,
    });
    items.push({
      kind: 'action',
      id: 'delete-recordings',
      label: 'Xóa bản ghi chưa tải lên...',
      enabled: !busy && !retryingRecordings,
    });
  }

  if (signedIn && desktop) {
    if (desktop.quickAddAvailable) {
      items.push({ kind: 'action', id: 'quick-add', label: 'Lưu nhanh...', enabled: true });
    }
    if (desktop.reconnectNeeded && !capture?.reconnectNeeded) {
      items.push({ kind: 'action', id: 'reconnect-d3', label: 'Kết nối lại để bật thông báo & Lưu nhanh', enabled: true });
    }
    items.push({ kind: 'action', id: 'settings', label: 'Cài đặt...', enabled: true });
  }

  items.push({ kind: 'action', id: 'open', label: 'Mở Ludy', enabled: model.configured });
  if (signingIn) items.push({ kind: 'action', id: 'cancel-sign-in', label: 'Hủy đăng nhập', enabled: true });
  else if (signedIn) items.push({ kind: 'action', id: 'sign-out', label: 'Đăng xuất', enabled: !busy });
  else items.push({ kind: 'action', id: 'sign-in', label: 'Đăng nhập', enabled: model.configured });
  if (updateReady) items.push({ kind: 'action', id: 'restart', label: 'Khởi động lại để cập nhật', enabled: !busy });
  items.push({ kind: 'separator' });
  items.push({ kind: 'action', id: 'quit', label: 'Thoát', enabled: true });
  // The tooltip is the always-visible state; Windows keeps it to 127 characters.
  return { icon, tooltip: truncateTooltip(`Ludy Desktop: ${lines.join('. ')}`), items };
}
