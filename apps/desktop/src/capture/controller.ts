// SPDX-License-Identifier: AGPL-3.0-only
// Orchestrates desktop meeting capture (ADR-0055 slice 3, #4516): pre-checks devices/WASAPI process loopback, confirms
// consent + creates the server meeting (POST /api/rpc/meetings/create) BEFORE recording or storing any audio piece,
// drives 30 s captureHeartbeat, 15 s live-notes chunks, silent-track warnings within seconds, final media upload, and recovery cleanup.
import { randomUUID } from 'node:crypto';
import type { FetchLike } from '../exchange.ts';
import type { CaptureTrayState } from '../tray-model.ts';
import {
  appendMeetingNote,
  createDesktopMeeting,
  CAPTURE_EVENT_NOT_NEAR,
  DesktopApiError,
  detachCaptureEvent,
  fetchCaptureSuggest,
  fetchLinkTargets,
  LINK_TARGET_NOT_FOUND,
  parseCaptureHeld,
  PROJECT_LINK_UNAVAILABLE,
  sendCaptureHeartbeat,
  sendDesktopLiveChunk,
  sendDesktopRecordingStopped,
  uploadDesktopMedia,
  type AgendaEvent,
  type ConsentMethod,
  type DesktopLinkTargets,
} from '../server-api.ts';
import {
  consentBlocker,
  DEFAULT_SUMMARY_TEMPLATE,
  formatCaptureAlreadyRunning,
  normalizeMeetingLanguage,
  normalizeMeetingVisibility,
  normalizeSummaryTemplate,
  RECORDING_NOTICE,
  type BuiltInSummaryTemplate,
  type MeetingLanguage,
  type MeetingVisibility,
  type RecordingNoticeLanguage,
} from './consent.ts';
import {
  AUDIO_CAPTURE_PERMISSION_DENIED,
  AudioCapturePermissionDeniedError,
  CAPTURE_CANCELLED,
  CaptureCancelledError,
  PROCESS_LOOPBACK_UNSUPPORTED,
  ProcessLoopbackUnsupportedError,
  type CaptureAudioHealth,
  type CaptureModule,
  type CapturePiece,
  type CaptureSource,
} from './interface.ts';
import { createLiveNoteQueue, type LiveNoteQueue } from './live-note-queue.ts';
import { createDesktopLiveSender, type LocalRecordingStore, type RecordingMeta } from './live-sender.ts';
import { rankMeetingWindows } from './meeting-detector.ts';
import { sanitizePastedJoinUrl, type OfferedWindow } from './windows.ts';

export const DESKTOP_HEARTBEAT_INTERVAL_MS = 30_000;

export interface CaptureDraft {
  title: string;
  language?: MeetingLanguage;
  visibility?: MeetingVisibility;
  consentMethod: string;
  consentAgreed: boolean;
  noticeLanguage: RecordingNoticeLanguage;
  liveNotes: boolean;
  summaryTemplate?: BuiltInSummaryTemplate;
  targetPid?: number;
  source: CaptureSource;
  agendaId?: string;
  joinUrl?: string;
  projectId?: string;
  partyId?: string;
  allowSystemFallback?: boolean;
}

export interface CaptureSessionInfo {
  ludyUrl: string;
  apiUrl?: string | undefined;
  token: string;
  // Who recorded: written beside the pieces so a kept recording is only ever sent back to the same org and user (#5860).
  orgId?: string | null;
  userId?: string | null;
  uploads: 'presigned' | 'direct';
  meetingsEnabled: boolean;
  agendaEnabled: boolean;
}

export interface CaptureUIHost {
  updateConsentState(state: ConsentWindowViewState): void;
  showPill(state: PillViewState): void;
  updatePill(state: PillViewState): void;
  hidePill(): void;
  closeConsent(): void;
}

export const PILL_WINDOW_WIDTH = 360;
export const PILL_SCREEN_MARGIN = 16;

export interface ConsentWindowViewState {
  busy: boolean;
  error: string | null;
  systemFallbackRequired: boolean;
  windows: readonly OfferedWindow[];
  agendaEnabled: boolean;
  agendaEvents: readonly AgendaEvent[];
  /** The one event the window may ASK about (never attached without the person's answer), else null. */
  suggestedEventId: string | null;
  /** Optional event preselected when launched from Home's upcoming list (still requires explicit consent). */
  preselectedEventId?: string | null;
  /** Optional detected active-call PID preselected when launched from a detected-meeting quick-start action (#12818). */
  preselectedPid?: number | null;
  /** Optional sanitized label for the detected active call shown in Consent (#12818). */
  detectedMeetingLabel?: string | null;
  /** True once: the window drops its drop-down choice (the server refused the event). */
  clearEventSelection: boolean;
  /** Optional active projects and recently linked customers the member may pre-tag this meeting with (#8723). */
  linkTargets?: DesktopLinkTargets;
  /** True once: the window clears its project/customer pickers (the server refused the selected target). */
  clearLinkSelection?: boolean;
  strictConsentPolicy?: boolean;
  macAudioSettingsAvailable?: boolean;
  summaryTemplate?: BuiltInSummaryTemplate;
  noticeVersion: string;
  noticeText: { vi: string; en: string };
}

export type PillMarkerTagId = 'decision' | 'pricing' | 'action' | 'risk' | 'question' | 'note' | 'bookmark';

export interface PillRecentMarker {
  id: string;
  elapsedSeconds: number;
  tagId: PillMarkerTagId;
  label: string;
  preview: string;
  status: 'saved' | 'queued';
}

export const MAX_PILL_RECENT_MARKERS = 5;

export interface PillViewState {
  meetingId: string;
  title: string;
  elapsedMs: number;
  paused?: boolean;
  warning: string | null;
  /** Title of the calendar event attached at start (the person chose or confirmed it), else null. */
  eventTitle: string | null;
  /** True after the person took the event off this capture; the capture keeps recording. */
  eventDetached: boolean;
  /** True on macOS when a silent-loopback warning can be resolved in System Settings -> System Audio Recording Only. */
  macAudioSettingsAvailable?: boolean;
  /** Live quantized App + Mic audio health badges shown on the recording pill (#9839). */
  audioHealth?: CaptureAudioHealth;
  /** Number of timestamped bookmarks and quick notes saved during this recording session. */
  notesCount?: number;
  /** True while the collapsible Quick Note bar is expanded below the pill bar. */
  notesExpanded?: boolean;
  /** Short transient status feedback for the latest bookmark or quick note action. */
  noteStatus?: string | null;
  /** True when noteStatus describes a permanent error rather than a saved confirmation or queued retry. */
  noteStatusError?: boolean;
  /** In-memory-only recent live markers for this recording session (wiped on stop/meeting switch, never persisted or logged, #12818). */
  recentMarkers?: readonly PillRecentMarker[];
  /** Number of queued live markers/notes awaiting retry sync in memory. */
  pendingNotesCount?: number;
}

export interface PillNoteResult {
  ok: boolean;
  elapsedSeconds?: number;
  notesCount?: number;
  statusText?: string;
  code?: string;
  queued?: boolean;
  recentMarkers?: readonly PillRecentMarker[];
  pendingNotesCount?: number;
}

export interface AgendaSuggestionView {
  events: AgendaEvent[];
  suggestedId: string | null;
}

/** Pill window height: base bar, plus optional live audio health row, expanded Quick Note bar, recent markers strip, status line, calendar event row, warning allowance, and optional macOS settings button. */
export function pillWindowHeight(
  state: Pick<
    PillViewState,
    | 'warning'
    | 'eventTitle'
    | 'macAudioSettingsAvailable'
    | 'notesExpanded'
    | 'noteStatus'
    | 'audioHealth'
    | 'recentMarkers'
    | 'pendingNotesCount'
  >,
): number {
  const recentCount = state.notesExpanded && Array.isArray(state.recentMarkers) ? state.recentMarkers.length : 0;
  const recentStripHeight = recentCount > 0 ? 22 + Math.min(3, recentCount) * 20 : 0;
  const syncBadgeHeight =
    state.notesExpanded && recentCount === 0 && typeof state.pendingNotesCount === 'number' && state.pendingNotesCount > 0
      ? 20
      : 0;
  return (
    68 +
    (state.audioHealth ? 28 : 0) +
    (state.notesExpanded ? 64 : 0) +
    recentStripHeight +
    syncBadgeHeight +
    (state.noteStatus ? 24 : 0) +
    (state.eventTitle ? 56 : 0) +
    (state.warning ? 64 : 0) +
    (state.warning && state.macAudioSettingsAvailable ? 64 : 0)
  );
}

const MAX_INT32_BOUND = 0x7fffffff;

/** Top-right workArea position for the pill window with 16 px margin, clamped inside workArea bounds. */
export function pillWindowBounds(
  workArea: { x: number; y: number; width: number; height: number },
  state: Pick<
    PillViewState,
    | 'warning'
    | 'eventTitle'
    | 'macAudioSettingsAvailable'
    | 'notesExpanded'
    | 'noteStatus'
    | 'audioHealth'
    | 'recentMarkers'
    | 'pendingNotesCount'
  >,
): { x: number; y: number; width: number; height: number } {
  const desiredWidth = PILL_WINDOW_WIDTH;
  const desiredHeight = pillWindowHeight(state);
  const rawX = workArea?.x;
  const rawY = workArea?.y;
  const rawWidth = workArea?.width;
  const rawHeight = workArea?.height;

  const hasValidX = Number.isFinite(rawX) && Math.abs(rawX) <= MAX_INT32_BOUND;
  const hasValidY = Number.isFinite(rawY) && Math.abs(rawY) <= MAX_INT32_BOUND;
  const areaX = hasValidX ? Math.ceil(rawX) || 0 : 0;
  const areaY = hasValidY ? Math.ceil(rawY) || 0 : 0;

  const hasValidWidth = Number.isFinite(rawWidth) && rawWidth >= 1 && rawWidth <= MAX_INT32_BOUND;
  const hasValidHeight = Number.isFinite(rawHeight) && rawHeight >= 1 && rawHeight <= MAX_INT32_BOUND;
  const availWidth = hasValidWidth
    ? Math.max(
        1,
        hasValidX && Number.isFinite(rawX + rawWidth) ? Math.floor(rawX + rawWidth) - areaX : Math.floor(rawWidth),
      )
    : desiredWidth;
  const availHeight = hasValidHeight
    ? Math.max(
        1,
        hasValidY && Number.isFinite(rawY + rawHeight) ? Math.floor(rawY + rawHeight) - areaY : Math.floor(rawHeight),
      )
    : desiredHeight;

  const width = Math.min(desiredWidth, availWidth);
  const height = Math.min(desiredHeight, availHeight);
  const spanX = Math.max(0, availWidth - width);
  const spanY = Math.max(0, availHeight - height);
  const maxX = Math.min(MAX_INT32_BOUND, areaX + spanX);
  const maxY = Math.min(MAX_INT32_BOUND, areaY + spanY);
  const x = Math.min(maxX, Math.max(areaX, maxX - PILL_SCREEN_MARGIN)) || 0;
  const y = Math.min(maxY, Math.max(areaY, areaY + PILL_SCREEN_MARGIN)) || 0;
  return { x, y, width, height };
}

export interface CaptureControllerDeps {
  capture: CaptureModule;
  recordingStore: LocalRecordingStore;
  fetch: FetchLike;
  listWindows(): Promise<OfferedWindow[]>;
  getSession(): CaptureSessionInfo | null;
  getSummaryTemplate?: (session: CaptureSessionInfo | null) => BuiltInSummaryTemplate | Promise<BuiltInSummaryTemplate>;
  onSummaryTemplateUsed?: (template: BuiltInSummaryTemplate, session: CaptureSessionInfo) => void | Promise<void>;
  onTrayState(patch: Partial<CaptureTrayState>): void;
  onUploadComplete?: (info: {
    meetingId: string;
    title: string;
    recordedAtMs: number;
    lengthSeconds: number;
    session: CaptureSessionInfo;
  }) => void;
  onUploadFailed?: (info: { meetingId: string; keptOnDisk: boolean }) => void;
  ui: CaptureUIHost;
  platform?: NodeJS.Platform;
  now?: () => number;
  noteSleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  setInterval?: (cb: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  quitCleanupTimeoutMs?: number;
  endHeartbeatTimeoutMs?: number;
  log?: (message: string) => void;
}

const SILENT_WARNING_TEXT: Record<'silent-loopback' | 'silent-mic', string> = {
  'silent-loopback': 'Không nghe thấy âm thanh từ ứng dụng họp (kiểm tra loa/ứng dụng hoặc quyền ghi âm hệ thống).',
  'silent-mic': 'Micro đang im lặng hoặc chưa bật; bản ghi chỉ có âm thanh cuộc họp.',
};

export const MAC_SILENT_LOOPBACK_WARNING_TEXT =
  'Không nghe thấy âm thanh từ ứng dụng họp. Trên macOS, hãy mở Cài đặt hệ thống -> Quyền riêng tư & Bảo mật -> Chỉ ghi âm thanh hệ thống và kiểm tra Ludy Desktop đã được bật.';

export const EVENT_NOT_NEAR_MESSAGE = 'Sự kiện lịch này không còn gần giờ họp. Hãy chọn lại hoặc bỏ chọn sự kiện.';
export const LINK_TARGET_NOT_FOUND_MESSAGE = 'Dự án hoặc khách hàng đã chọn không còn khả dụng. Hãy chọn lại hoặc bỏ chọn.';
export const STRICT_CONSENT_POLICY_MESSAGE =
  'Tổ chức này chỉ nhận thông báo bằng văn bản: hãy chọn dán thông báo vào khung chat, ghi trong thư mời hoặc thông báo bằng văn bản.';
const PADDED_LINK_TARGET_UUID_RE =
  /^(?:[\s\u0085\p{Cf}]|\u034f)*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[\s\u0085\p{Cf}]|\u034f)*$/iu;
export function optionalUuid(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const match = PADDED_LINK_TARGET_UUID_RE.exec(raw);
  return match?.[1] ? match[1].toLowerCase() : undefined;
}
const MAX_TIMER_TIMEOUT_MS = 2_147_483_647;
const INLINE_BREAK_WS_RE = /[\t\n\v\f\r\u0085\u2028\u2029]+/g;
const UNSAFE_NOTE_CHAR_RE = /(?:[\p{Cc}\p{Cf}\p{Cs}\u{e0000}-\u{e007f}]|\u034f)+/gu;

function normalizeTimeoutMs(value: unknown, fallbackMs: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return fallbackMs;
  }
  return Math.min(MAX_TIMER_TIMEOUT_MS, Math.floor(value));
}

function truncateUtf16Safe(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  let end = maxLength;
  if (end > 0) {
    const code = value.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return value.slice(0, end);
}

const MAX_MARKER_PREVIEW_CHARS = 64;
const CANONICAL_MARKER_TAGS: ReadonlyArray<{ readonly tagId: PillMarkerTagId; readonly label: string }> = [
  { tagId: 'decision', label: 'Quyết định' },
  { tagId: 'pricing', label: 'Giá/Chốt' },
  { tagId: 'action', label: 'Việc cần làm' },
  { tagId: 'risk', label: 'Rủi ro' },
  { tagId: 'question', label: 'Câu hỏi' },
];
const CANONICAL_MARKER_PREFIX_RE = /^\[(Quyết định|Giá\/Chốt|Việc cần làm|Rủi ro|Câu hỏi)\](?:\s+(.*))?$/;

export function parsePillMarkerEntry(
  text: string | undefined,
  isBookmark: boolean,
): { tagId: PillMarkerTagId; label: string; preview: string } {
  if (isBookmark) {
    return { tagId: 'bookmark', label: 'Đánh dấu', preview: '' };
  }
  const clean = typeof text === 'string' ? sanitizeQuickNoteText(text) : '';
  const match = CANONICAL_MARKER_PREFIX_RE.exec(clean);
  if (match?.[1]) {
    const found = CANONICAL_MARKER_TAGS.find((item) => item.label === match[1]);
    if (found) {
      const rest = (match[2] ?? '').trim();
      return {
        tagId: found.tagId,
        label: found.label,
        preview: rest ? truncateUtf16Safe(rest, MAX_MARKER_PREVIEW_CHARS).trimEnd() : '',
      };
    }
  }
  return {
    tagId: 'note',
    label: 'Ghi chú',
    preview: clean ? truncateUtf16Safe(clean, MAX_MARKER_PREVIEW_CHARS).trimEnd() : '',
  };
}

export function sanitizeQuickNoteText(rawText: string): string {
  const cleaned = rawText
    .replace(INLINE_BREAK_WS_RE, ' ')
    .replace(UNSAFE_NOTE_CHAR_RE, '')
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
  if (cleaned === '') return '';
  return truncateUtf16Safe(cleaned, NOTE_TEXT_MAX).trimEnd();
}
const DEFAULT_EVENT_TITLE = 'Sự kiện lịch';
const META_WRITE_TRIES = 3;
const META_WRITE_RETRY_MS = 100;
const RECOVERY_WARNING_TEXT = 'Không lưu được thông tin khôi phục: nếu ứng dụng bị ngắt, bản ghi này có thể không tải lên lại được.';
const NOTE_STATUS_TTL_MS = 4_000;
const NOTE_FLUSH_TIMEOUT_MS = 5_000;
const NOTE_TEXT_MAX = 500;
export const QUIT_START_CLEANUP_TIMEOUT_MS = 2_000;
export const END_HEARTBEAT_TIMEOUT_MS = 1_500;
const CAPTURE_SOURCES: ReadonlySet<string> = new Set<CaptureSource>([
  'system-audio',
  'microphone',
  'system-audio-and-microphone',
]);

function isCaptureSource(value: unknown): value is CaptureSource {
  return typeof value === 'string' && CAPTURE_SOURCES.has(value);
}

async function waitBounded(promise: Promise<unknown>, timeoutMs: number, fallbackMs = 0): Promise<void> {
  const boundMs = normalizeTimeoutMs(timeoutMs, fallbackMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, boundMs);
  });
  try {
    await Promise.race([promise.catch(() => undefined), timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function formatNoteClock(elapsedSeconds: number): string {
  const total = Number.isFinite(elapsedSeconds) ? Math.max(0, Math.floor(elapsedSeconds)) : 0;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${two(m)}:${two(s)}`;
}

function mapLiveNoteErrorVi(code: string, transient: boolean): string {
  if (code === 'NOTES_TOO_LONG') return 'Ghi chú cuộc họp đã đạt giới hạn độ dài.';
  if (code === 'MEETING_CAPTURE_ENDED') return 'Bản ghi đã kết thúc, không thể thêm ghi chú.';
  if (transient) return 'Đang chờ mạng để gửi lại ghi chú.';
  return 'Chưa lưu được ghi chú, thử lại sau.';
}

const BLOCKER_MESSAGES: Record<'title' | 'consentMethod' | 'consentAgreed', string> = {
  title: 'Vui lòng nhập tên cuộc họp trước khi ghi.',
  consentMethod: 'Vui lòng chọn cách bạn đã báo cho người tham gia.',
  consentAgreed: 'Bạn cần xác nhận đã thông báo và người tham gia đồng ý ghi âm.',
};

/** Maps internal capture, WASAPI, HTTP, and network errors to plain Vietnamese UI copy (always 'vi'). */
function mapCaptureStartErrorVi(error: unknown): string {
  if (error instanceof DesktopApiError) {
    if (error.status === 401) {
      return 'Phiên đăng nhập đã hết hạn. Hãy đăng nhập lại trên khay hệ thống rồi thử lại.';
    }
    if (error.status === 403) {
      return 'Bạn không có quyền ghi âm hoặc tính năng ghi âm chưa được bật cho tổ chức này.';
    }
    if (error.status === 404) {
      return 'Máy chủ chưa hỗ trợ hoặc không tìm thấy dịch vụ ghi âm cuộc họp.';
    }
    if (error.status === 429) {
      return 'Bạn thao tác quá nhanh. Hãy chờ một chút rồi thử lại.';
    }
    if (error.status >= 500) {
      return 'Máy chủ Ludy đang gặp sự cố tạm thời. Hãy thử lại sau ít phút.';
    }
    return 'Không thể bắt đầu ghi cuộc họp. Hãy kiểm tra lại thông tin rồi thử lại.';
  }

  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : '';
  const name = error instanceof Error ? error.name : '';

  if (code === 'CAPTURE_NOT_AVAILABLE') {
    return 'Ludy Desktop chưa có tính năng ghi âm cuộc họp.';
  }
  if (message === 'MICROPHONE_UNAVAILABLE' || /MICROPHONE_UNAVAILABLE|NotAllowedError|PermissionDeniedError|Permission denied/i.test(message)) {
    return 'Không thể truy cập micro. Hãy kiểm tra quyền truy cập micro của Ludy Desktop và thử lại.';
  }
  if (/NotFoundError|DevicesNotFoundError/i.test(message)) {
    return 'Không tìm thấy thiết bị âm thanh hoặc micro đang kết nối.';
  }
  if (message === 'SYSTEM_LOOPBACK_NO_AUDIO' || /SYSTEM_LOOPBACK_NO_AUDIO/.test(message)) {
    return 'Không thu được âm thanh hệ thống. Hãy chọn lại nguồn âm thanh hoặc kiểm tra quyền ghi âm.';
  }
  if (message === 'CAPTURE_WORKER_FAILED' || /CAPTURE_WORKER_FAILED|\bworker\b/i.test(message)) {
    return 'Không thể khởi tạo trình ghi âm nội bộ. Hãy thử lại hoặc khởi động lại Ludy Desktop.';
  }
  if (message === 'TARGET_PID_NOT_FOUND' || /TARGET_PID_NOT_FOUND/.test(message)) {
    return 'Ứng dụng cuộc họp đã đóng. Vui lòng bấm Làm mới và chọn lại.';
  }
  if (/Core Audio|COREAUDIO/i.test(message)) {
    return 'Không thể kết nối âm thanh từ ứng dụng họp qua Core Audio. Hãy kiểm tra quyền ghi âm thanh hệ thống hoặc chọn Ghi âm trực tiếp (Micro).';
  }
  if (/WASAPI|loopback/i.test(message)) {
    return 'Không thể kết nối âm thanh từ ứng dụng họp. Hãy kiểm tra ứng dụng họp đang mở hoặc chọn Ghi âm trực tiếp (Micro).';
  }
  if (
    error instanceof TypeError ||
    name === 'AbortError' ||
    name === 'TimeoutError' ||
    /fetch|network|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN|timed out|timeout/i.test(message)
  ) {
    return 'Không kết nối được tới máy chủ Ludy. Hãy kiểm tra mạng và thử lại.';
  }
  return 'Không thể bắt đầu ghi cuộc họp. Hãy thử lại sau.';
}

/** Races an async start step against AbortSignal so cancelConsent/prepareForQuit never hangs on a stalled probe or network call. */
async function raceStartAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    throw new CaptureCancelledError();
  }
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => undefined);
      reject(new CaptureCancelledError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

export interface CaptureStartOutcome {
  ok: boolean;
  error?: string;
  systemFallbackRequired?: boolean;
  macAudioSettingsAvailable?: boolean;
  meetingId?: string;
}

export function createCaptureController(deps: CaptureControllerDeps) {
  const platform = deps.platform ?? process.platform;
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setInterval ?? ((cb: () => void, ms: number) => setInterval(cb, ms));
  const clearTimer = deps.clearInterval ?? ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>));
  const quitCleanupTimeoutMs = normalizeTimeoutMs(deps.quitCleanupTimeoutMs, QUIT_START_CLEANUP_TIMEOUT_MS);
  const endHeartbeatTimeoutMs = normalizeTimeoutMs(deps.endHeartbeatTimeoutMs, END_HEARTBEAT_TIMEOUT_MS);
  const log = deps.log ?? (() => undefined);

  const notifyTrayState = (patch: Partial<CaptureTrayState>): void => {
    try {
      deps.onTrayState(patch);
    } catch (error) {
      const label = patch.phase ? `onTrayState(${patch.phase})` : 'onTrayState';
      log(`${label} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const safeUpdateConsentState = (view: ConsentWindowViewState): void => {
    try {
      deps.ui.updateConsentState(view);
    } catch (error) {
      log(`updateConsentState failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const safeShowPill = (view: PillViewState): void => {
    try {
      deps.ui.showPill(view);
    } catch (error) {
      log(`showPill failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const safeUpdatePill = (view: PillViewState): void => {
    try {
      deps.ui.updatePill(view);
    } catch (error) {
      log(`updatePill failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const safeHidePill = (): void => {
    try {
      deps.ui.hidePill();
    } catch (error) {
      log(`hidePill failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const safeCloseConsent = (): void => {
    try {
      deps.ui.closeConsent();
    } catch (error) {
      log(`closeConsent failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  let phase: CaptureTrayState['phase'] = 'idle';
  let shuttingDown = false;
  let consentOpenSeq = 0;
  let consentSessionEpoch = 0;
  let windowsRefreshSeq = 0;
  let agendaRefreshSeq = 0;
  let linkTargetsRefreshSeq = 0;
  let startSeq = 0;
  let captureOwnerToken: number | null = null;
  let pendingCaptureStop: Promise<void> | null = null;
  let pendingStart: { controller: AbortController; cancelled: boolean } | null = null;
  let activeStartCleanup: Promise<void> | null = null;
  const pendingStartCleanups = new Set<Promise<void>>();
  let windows: OfferedWindow[] = [];
  let agendaEvents: AgendaEvent[] = [];
  let suggestedEventId: string | null = null;
  let agendaSessionKey: string | null = null;
  let latestAgendaRefresh: { seq: number; promise: Promise<AgendaSuggestionView> } | null = null;
  let linkTargets: DesktopLinkTargets = { projects: [], parties: [] };
  let linkTargetsSessionKey: string | null = null;
  let latestLinkTargetsRefresh: { seq: number; promise: Promise<DesktopLinkTargets> } | null = null;
  let strictConsentKey: string | null = null;
  let rememberedSummaryTemplate: BuiltInSummaryTemplate = DEFAULT_SUMMARY_TEMPLATE;
  let active: {
    startToken: number;
    recordingId: string;
    meetingId: string;
    title: string;
    source: CaptureSource;
    session: CaptureSessionInfo;
    startedAt: number;
    paused: boolean;
    bankedMs: number;
    activeSince: number | null;
    mimeType: string;
    hasChunks: boolean;
    liveSender: ReturnType<typeof createDesktopLiveSender> | null;
    heartbeatTimer: unknown;
    elapsedTimer: unknown;
    warning: string | null;
    macAudioSettingsAvailable: boolean;
    silentLoopback: boolean;
    silentMic: boolean;
    micMissing: boolean;
    recoveryWarning: string | null;
    audioHealth: CaptureAudioHealth;
    eventTitle: string | null;
    eventDetached: boolean;
    detachPromise: Promise<{ ok: boolean }> | null;
    noteQueue: LiveNoteQueue;
    notesCount: number;
    notesExpanded: boolean;
    noteStatus: string | null;
    noteStatusError: boolean;
    noteStatusUntil: number | null;
    recentMarkers: PillRecentMarker[];
    markerSeq: number;
    pauseTransition: Promise<void> | null;
    stopPromise: Promise<void> | null;
    pumpPromise: Promise<void> | null;
    stopReason: 'user' | 'mic_lost' | 'storage_full' | 'unknown' | null;
  } | null = null;

  const apiUrlOf = (sess: CaptureSessionInfo): string => sess.apiUrl ?? sess.ludyUrl;

  const trackStartCleanup = (promise: Promise<void>): void => {
    const tracked = promise
      .catch(() => undefined)
      .finally(() => {
        pendingStartCleanups.delete(tracked);
      });
    pendingStartCleanups.add(tracked);
  };

  async function waitForStartCleanups(timeoutMs: number): Promise<void> {
    if (pendingStartCleanups.size === 0) return;
    const boundMs = normalizeTimeoutMs(timeoutMs, QUIT_START_CLEANUP_TIMEOUT_MS);
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, boundMs);
    });
    try {
      while (!timedOut && pendingStartCleanups.size > 0) {
        await Promise.race([Promise.allSettled(pendingStartCleanups), timeoutPromise]);
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  const sessionKeyOf = (sess: CaptureSessionInfo | null): string | null =>
    sess ? `${sess.ludyUrl}|${apiUrlOf(sess)}|${sess.orgId ?? ''}|${sess.userId ?? ''}` : null;

  const isStrictConsentPolicy = (sess: CaptureSessionInfo | null): boolean => {
    const key = sessionKeyOf(sess);
    return key !== null && strictConsentKey === key;
  };

  const currentView = (overrides: Partial<ConsentWindowViewState> = {}): ConsentWindowViewState => {
    const sess = deps.getSession();
    const sessKey = sessionKeyOf(sess);
    return {
      busy: phase === 'preparing',
      error: null,
      systemFallbackRequired: false,
      windows,
      agendaEnabled: Boolean(sess?.agendaEnabled),
      agendaEvents: sessKey !== null && agendaSessionKey === sessKey ? agendaEvents : [],
      suggestedEventId: sessKey !== null && agendaSessionKey === sessKey ? suggestedEventId : null,
      preselectedEventId: null,
      clearEventSelection: false,
      linkTargets: sessKey !== null && linkTargetsSessionKey === sessKey ? linkTargets : { projects: [], parties: [] },
      clearLinkSelection: false,
      strictConsentPolicy: isStrictConsentPolicy(sess),
      macAudioSettingsAvailable: false,
      summaryTemplate: rememberedSummaryTemplate,
      noticeVersion: RECORDING_NOTICE.version,
      noticeText: RECORDING_NOTICE.text,
      ...overrides,
    };
  };

  async function refreshWindows(): Promise<OfferedWindow[]> {
    const seq = ++windowsRefreshSeq;
    const nextWindows = await deps.listWindows().catch(() => []);
    if (shuttingDown || seq !== windowsRefreshSeq) return windows;
    windows = rankMeetingWindows(nextWindows);
    const primary = windows[0] ?? null;
    notifyTrayState({ detectedApp: primary?.appName ?? null });
    return windows;
  }

  async function refreshAgenda(): Promise<AgendaSuggestionView> {
    const seq = ++agendaRefreshSeq;
    const sess = deps.getSession();
    const key = sessionKeyOf(sess);
    if (!sess || !sess.agendaEnabled || key === null) {
      agendaEvents = [];
      suggestedEventId = null;
      agendaSessionKey = null;
      latestAgendaRefresh = null;
      return { events: [], suggestedId: null };
    }
    if (key !== agendaSessionKey) {
      agendaEvents = [];
      suggestedEventId = null;
      agendaSessionKey = null;
    }
    const promise: Promise<AgendaSuggestionView> = (async () => {
      const res = await fetchCaptureSuggest(deps.fetch, apiUrlOf(sess), sess.token).catch(() => null);
      if (sessionKeyOf(deps.getSession()) !== key) {
        return { events: [], suggestedId: null };
      }
      if (seq !== agendaRefreshSeq) {
        if (latestAgendaRefresh && latestAgendaRefresh.seq !== seq) {
          return await latestAgendaRefresh.promise;
        }
        return agendaSessionKey === key
          ? { events: agendaEvents, suggestedId: suggestedEventId }
          : { events: [], suggestedId: null };
      }
      agendaEvents = res?.enabled ? res.events : [];
      suggestedEventId = res?.enabled ? res.suggestedId : null;
      agendaSessionKey = key;
      return { events: agendaEvents, suggestedId: suggestedEventId };
    })().finally(() => {
      if (latestAgendaRefresh?.seq === seq) {
        latestAgendaRefresh = null;
      }
    });
    latestAgendaRefresh = { seq, promise };
    return await promise;
  }

  async function refreshLinkTargets(): Promise<DesktopLinkTargets> {
    const seq = ++linkTargetsRefreshSeq;
    const sess = deps.getSession();
    const key = sessionKeyOf(sess);
    if (!sess || !sess.meetingsEnabled || key === null) {
      linkTargets = { projects: [], parties: [] };
      linkTargetsSessionKey = null;
      latestLinkTargetsRefresh = null;
      return linkTargets;
    }
    if (key !== linkTargetsSessionKey) {
      linkTargets = { projects: [], parties: [] };
      linkTargetsSessionKey = null;
    }
    const promise: Promise<DesktopLinkTargets> = (async () => {
      const res = await fetchLinkTargets(deps.fetch, apiUrlOf(sess), sess.token).catch(() => ({ projects: [], parties: [] }));
      if (sessionKeyOf(deps.getSession()) !== key) {
        return { projects: [], parties: [] };
      }
      if (seq !== linkTargetsRefreshSeq) {
        if (latestLinkTargetsRefresh && latestLinkTargetsRefresh.seq !== seq) {
          return await latestLinkTargetsRefresh.promise;
        }
        return linkTargetsSessionKey === key ? linkTargets : { projects: [], parties: [] };
      }
      linkTargets = res;
      linkTargetsSessionKey = key;
      return linkTargets;
    })().finally(() => {
      if (latestLinkTargetsRefresh?.seq === seq) {
        latestLinkTargetsRefresh = null;
      }
    });
    latestLinkTargetsRefresh = { seq, promise };
    return await promise;
  }

  const elapsedMsOf = (run: NonNullable<typeof active>, atMs = now()): number => {
    const banked = Number.isFinite(run.bankedMs) ? Math.max(0, run.bankedMs) : 0;
    if (run.activeSince === null || !Number.isFinite(run.activeSince) || !Number.isFinite(atMs)) {
      return banked;
    }
    const delta = atMs - run.activeSince;
    if (!Number.isFinite(delta) || delta <= 0) return banked;
    const total = banked + delta;
    return Number.isFinite(total) ? total : banked;
  };

  const computeActiveWarning = (run: {
    silentLoopback: boolean;
    silentMic: boolean;
    micMissing: boolean;
    recoveryWarning: string | null;
  }): { warning: string | null; macAudioSettingsAvailable: boolean } => {
    if (run.silentLoopback) {
      const isMac = platform === 'darwin';
      return {
        warning: isMac ? MAC_SILENT_LOOPBACK_WARNING_TEXT : SILENT_WARNING_TEXT['silent-loopback'],
        macAudioSettingsAvailable: isMac,
      };
    }
    if (run.silentMic || run.micMissing) {
      return {
        warning: SILENT_WARNING_TEXT['silent-mic'],
        macAudioSettingsAvailable: false,
      };
    }
    if (run.recoveryWarning) {
      return {
        warning: run.recoveryWarning,
        macAudioSettingsAvailable: false,
      };
    }
    return { warning: null, macAudioSettingsAvailable: false };
  };

  const reconcileActiveWarning = (run: NonNullable<typeof active>, healthChanged = false): void => {
    const next = computeActiveWarning(run);
    const warningChanged = run.warning !== next.warning;
    const settingsChanged = run.macAudioSettingsAvailable !== next.macAudioSettingsAvailable;
    run.warning = next.warning;
    run.macAudioSettingsAvailable = next.macAudioSettingsAvailable;
    if (warningChanged) {
      notifyTrayState({ warning: next.warning });
    }
    if (warningChanged || settingsChanged || healthChanged) {
      safeUpdatePill(pillView(run, elapsedMsOf(run)));
    }
  };

  const recordRecentMarker = (
    run: NonNullable<typeof active>,
    entry: { elapsedSeconds: number; text?: string; isBookmark: boolean },
    status: 'saved' | 'queued',
  ): void => {
    const parsed = parsePillMarkerEntry(entry.text, entry.isBookmark);
    if (status === 'saved') {
      const existingQueued = run.recentMarkers.find(
        (item) =>
          item.status === 'queued' &&
          item.elapsedSeconds === entry.elapsedSeconds &&
          item.tagId === parsed.tagId &&
          item.preview === parsed.preview,
      );
      if (existingQueued) {
        existingQueued.status = 'saved';
        return;
      }
    }
    run.markerSeq += 1;
    run.recentMarkers.push({
      id: `m-${run.markerSeq}`,
      elapsedSeconds: entry.elapsedSeconds,
      tagId: parsed.tagId,
      label: parsed.label,
      preview: parsed.preview,
      status,
    });
    if (run.recentMarkers.length > MAX_PILL_RECENT_MARKERS) {
      run.recentMarkers.splice(0, run.recentMarkers.length - MAX_PILL_RECENT_MARKERS);
    }
  };

  const pillView = (run: NonNullable<typeof active>, elapsedMs: number, pendingOverride?: number): PillViewState => {
    const pendingNotesCount =
      typeof pendingOverride === 'number' && Number.isFinite(pendingOverride)
        ? Math.max(0, Math.floor(pendingOverride))
        : run.noteQueue.pendingCount();
    return {
      meetingId: run.meetingId,
      title: run.title,
      elapsedMs,
      ...(run.paused ? { paused: true } : {}),
      warning: run.warning,
      eventTitle: run.eventTitle,
      eventDetached: run.eventDetached,
      ...(run.macAudioSettingsAvailable ? { macAudioSettingsAvailable: true } : {}),
      audioHealth: { ...run.audioHealth },
      ...(run.notesCount > 0 ? { notesCount: run.notesCount } : {}),
      ...(run.notesExpanded ? { notesExpanded: true } : {}),
      ...(run.noteStatus ? { noteStatus: run.noteStatus } : {}),
      ...(run.noteStatus && run.noteStatusError ? { noteStatusError: true } : {}),
      ...(run.recentMarkers.length > 0 ? { recentMarkers: run.recentMarkers.map((item) => ({ ...item })) } : {}),
      ...(pendingNotesCount > 0 ? { pendingNotesCount } : {}),
    };
  };

  async function openConsent(options?: {
    preselectedEventId?: string | null;
    preselectedPid?: number | null;
    detectedMeetingLabel?: string | null;
  }): Promise<ConsentWindowViewState> {
    if (shuttingDown || (phase !== 'idle' && phase !== 'consent')) {
      return currentView();
    }
    if (phase === 'idle') {
      phase = 'consent';
      consentSessionEpoch += 1;
    }
    const seq = ++consentOpenSeq;
    const sess = deps.getSession();
    const key = sessionKeyOf(sess);
    if (key !== agendaSessionKey) {
      agendaEvents = [];
      suggestedEventId = null;
      agendaSessionKey = null;
    }
    if (key !== linkTargetsSessionKey) {
      linkTargets = { projects: [], parties: [] };
      linkTargetsSessionKey = null;
    }
    const [, , , loadedTemplate] = await Promise.all([
      refreshWindows(),
      refreshAgenda(),
      refreshLinkTargets(),
      deps.getSummaryTemplate
        ? new Promise<BuiltInSummaryTemplate>((resolve) => {
            resolve(deps.getSummaryTemplate!(sess));
          })
            .then((tpl) => normalizeSummaryTemplate(tpl))
            .catch(() => DEFAULT_SUMMARY_TEMPLATE)
        : Promise.resolve(DEFAULT_SUMMARY_TEMPLATE),
    ]);
    if (shuttingDown || phase !== 'consent' || seq !== consentOpenSeq) {
      return currentView();
    }
    const currentKey = sessionKeyOf(deps.getSession());
    rememberedSummaryTemplate = currentKey === key ? loadedTemplate : DEFAULT_SUMMARY_TEMPLATE;
    const requestedId = typeof options?.preselectedEventId === 'string' && options.preselectedEventId.length > 0 ? options.preselectedEventId : null;
    const preselectedEventId =
      requestedId !== null &&
      currentKey !== null &&
      agendaSessionKey === currentKey &&
      agendaEvents.some((e) => e.id === requestedId)
        ? requestedId
        : null;
    const requestedPid =
      typeof options?.preselectedPid === 'number' &&
      Number.isInteger(options.preselectedPid) &&
      options.preselectedPid >= 1 &&
      options.preselectedPid <= 0x7fffffff
        ? options.preselectedPid
        : null;
    const preselectedPid = requestedPid !== null && windows.some((w) => w.pid === requestedPid) ? requestedPid : null;
    const cleanedDetectedLabel =
      typeof options?.detectedMeetingLabel === 'string'
        ? truncateUtf16Safe(sanitizeQuickNoteText(options.detectedMeetingLabel), 120).trim()
        : '';
    const detectedMeetingLabel = preselectedPid !== null && cleanedDetectedLabel.length > 0 ? cleanedDetectedLabel : null;
    const view = currentView({
      preselectedEventId,
      ...(preselectedPid !== null ? { preselectedPid } : {}),
      ...(detectedMeetingLabel !== null ? { detectedMeetingLabel } : {}),
      summaryTemplate: rememberedSummaryTemplate,
    });
    safeUpdateConsentState(view);
    return view;
  }

  function recordingMeta(input: {
    meetingId: string;
    session: CaptureSessionInfo;
    startedAtMs: number;
    mimeType: string;
    pending?: { lengthSeconds: number; stopReason: string | null };
  }): RecordingMeta {
    return {
      v: 1,
      meetingId: input.meetingId,
      ludyUrl: input.session.ludyUrl,
      ludyApiUrl: apiUrlOf(input.session),
      // An empty id is not an id: it is written as unknown, and the recording is kept (never sent to anyone) rather than judged invalid.
      orgId: input.session.orgId || null,
      userId: input.session.userId || null,
      startedAtMs: input.startedAtMs,
      mimeType: input.mimeType,
      uploads: input.session.uploads,
      state: input.pending ? 'pending' : 'recording',
      lengthSeconds: input.pending?.lengthSeconds ?? null,
      stopReason: input.pending?.stopReason ?? null,
    };
  }

  // The meta is written again a few times when the disk refuses it, and a failure that remains is said, never swallowed: without it the sweep cannot send the recording again.
  async function saveMeta(recordingId: string, meta: RecordingMeta): Promise<boolean> {
    for (let attempt = 0; attempt < META_WRITE_TRIES; attempt += 1) {
      try {
        await deps.recordingStore.writeMeta(recordingId, meta);
        return true;
      } catch {
        if (attempt < META_WRITE_TRIES - 1) await new Promise<void>((resolve) => setTimeout(resolve, META_WRITE_RETRY_MS * 2 ** attempt));
      }
    }
    log('recording meta could not be saved');
    return false;
  }

  // The recording stays on the disk for the sweep to send again or delete: the meta now says it was stopped, how long it ran and why.
  async function keepPending(run: NonNullable<typeof active>, lengthSeconds: number): Promise<void> {
    const resolvedReason = run.stopReason ?? 'user';
    const stopReason = resolvedReason !== 'user' ? resolvedReason : null;
    await saveMeta(run.recordingId, recordingMeta({ meetingId: run.meetingId, session: run.session, startedAtMs: run.startedAt, mimeType: run.mimeType, pending: { lengthSeconds, stopReason } }));
    // The tray says how many recordings wait on this computer.
    const waiting = await deps.recordingStore.list().catch(() => []);
    notifyTrayState({ pendingRecordings: waiting.length });
  }

  async function startCapture(draft: CaptureDraft): Promise<CaptureStartOutcome> {
    if (shuttingDown) {
      return { ok: false, error: 'Đã hủy ghi cuộc họp.' };
    }
    if (phase === 'recording' || phase === 'paused' || phase === 'preparing' || phase === 'uploading') {
      const error = 'Đang có một cuộc họp khác đang ghi hoặc đang tải lên.';
      safeUpdateConsentState(currentView({ busy: false, error }));
      return { ok: false, error };
    }
    if (typeof draft !== 'object' || draft === null || Array.isArray(draft) || typeof draft.title !== 'string') {
      const error = BLOCKER_MESSAGES.title;
      safeUpdateConsentState(currentView({ busy: false, error }));
      return { ok: false, error };
    }
    if (!isCaptureSource(draft.source)) {
      const error = 'Nguồn âm thanh không hợp lệ.';
      safeUpdateConsentState(currentView({ busy: false, error }));
      return { ok: false, error };
    }
    const session = deps.getSession();
    if (!session || !session.meetingsEnabled) {
      const error = 'Tài khoản hoặc máy chủ chưa bật ghi âm từ Ludy Desktop.';
      safeUpdateConsentState(currentView({ busy: false, error }));
      return { ok: false, error };
    }
    const startSessionKey = sessionKeyOf(session);
    const strictPolicy = isStrictConsentPolicy(session);
    const blocker = consentBlocker({
      title: draft.title,
      consentMethod: draft.consentMethod,
      consentAgreed: draft.consentAgreed,
      strictConsentPolicy: strictPolicy,
    });
    if (blocker) {
      const error =
        blocker === 'consentMethod' && strictPolicy && draft.consentMethod === 'told_at_start'
          ? STRICT_CONSENT_POLICY_MESSAGE
          : BLOCKER_MESSAGES[blocker];
      safeUpdateConsentState(currentView({ busy: false, error }));
      return { ok: false, error };
    }

    phase = 'preparing';
    consentOpenSeq += 1;
    const startConsentEpoch = ++consentSessionEpoch;
    const startToken = ++startSeq;
    const startAttempt = { controller: new AbortController(), cancelled: false };
    pendingStart = startAttempt;
    notifyTrayState({ phase: 'preparing', warning: null });
    safeUpdateConsentState(currentView({ busy: true }));

    const prevCleanup = activeStartCleanup;
    let releaseStartDone!: () => void;
    const startDone = new Promise<void>((resolve) => {
      releaseStartDone = resolve;
    });
    activeStartCleanup = startDone;
    trackStartCleanup(startDone);

    const recordingId = randomUUID();
    const apiUrl = apiUrlOf(session);
    const source = draft.source;
    const liveNotes = draft.liveNotes === true;
    const allowSystemFallback = draft.allowSystemFallback === true;
    const targetPid =
      typeof draft.targetPid === 'number' && Number.isInteger(draft.targetPid) && draft.targetPid >= 1 && draft.targetPid <= 0x7fffffff
        ? draft.targetPid
        : undefined;
    const agendaId = typeof draft.agendaId === 'string' && draft.agendaId.length > 0 ? draft.agendaId : undefined;
    const joinUrl = typeof draft.joinUrl === 'string' ? sanitizePastedJoinUrl(draft.joinUrl) : undefined;
    const liveQueue = createDesktopLiveSender({
      send: async (piece) => {
        // Server enforces meeting existence & consent record before storing any chunk.
        if (!active || active.startToken !== startToken) return;
        await sendDesktopLiveChunk(deps.fetch, apiUrl, session.token, {
          meetingId: active.meetingId,
          seq: piece.seq,
          lengthSeconds: piece.lengthSeconds,
          bytes: piece.bytes,
          mimeType: piece.mimeType,
        });
      },
    });

    const startedCapture = { open: false };
    let sessionChanged = false;
    const checkStartValid = (): void => {
      if (shuttingDown || startAttempt.cancelled || startAttempt.controller.signal.aborted) {
        throw new CaptureCancelledError();
      }
      if (sessionKeyOf(deps.getSession()) !== startSessionKey) {
        sessionChanged = true;
        startAttempt.controller.abort();
        throw new CaptureCancelledError();
      }
    };
    const clearStaleSessionCache = (): void => {
      if (agendaSessionKey === startSessionKey) {
        agendaEvents = [];
        suggestedEventId = null;
        agendaSessionKey = null;
      }
      if (linkTargetsSessionKey === startSessionKey) {
        linkTargets = { projects: [], parties: [] };
        linkTargetsSessionKey = null;
      }
    };
    const abortForSessionChange = (): CaptureStartOutcome => {
      clearStaleSessionCache();
      phase = 'idle';
      notifyTrayState({ phase: 'idle', meetingTitle: null, elapsedMs: 0, warning: null });
      safeCloseConsent();
      return { ok: false, error: 'Phiên đăng nhập đã thay đổi. Đã hủy ghi cuộc họp.' };
    };
    let captureStopPromise: Promise<void> | null = null;
    const stopOwnedCapture = (): Promise<void> => {
      if (captureStopPromise) return captureStopPromise;
      if (captureOwnerToken !== null && captureOwnerToken !== startToken) return Promise.resolve();
      if (captureOwnerToken === startToken) captureOwnerToken = null;
      const stop = deps.capture
        .stop()
        .catch(() => undefined)
        .finally(() => {
          if (pendingCaptureStop === stop) pendingCaptureStop = null;
        });
      pendingCaptureStop = stop;
      captureStopPromise = stop;
      trackStartCleanup(stop);
      return stop;
    };
    let createdMeetingId: string | null = null;
    let orphanCleanupPromise: Promise<void> | null = null;
    const cleanupOrphanMeeting = (meetingId: string): Promise<void> => {
      if (orphanCleanupPromise) return orphanCleanupPromise;
      orphanCleanupPromise = Promise.all([
        sendCaptureHeartbeat(deps.fetch, apiUrl, session.token, { meetingId, end: true }).catch(() => undefined),
        sendDesktopRecordingStopped(deps.fetch, apiUrl, session.token, {
          meetingId,
          reason: 'unknown',
          lengthSeconds: 0,
        }).catch(() => undefined),
      ]).then(() => undefined);
      trackStartCleanup(orphanCleanupPromise);
      return orphanCleanupPromise;
    };
    let earlyUnexpectedEnd: 'device_lost' | 'unknown' | null = null;
    const initialCaptureState: { micMissing: boolean; audioHealth: CaptureAudioHealth | null } = {
      micMissing: false,
      audioHealth: null,
    };
    try {
      if (prevCleanup) {
        await raceStartAbort(prevCleanup, startAttempt.controller.signal);
      }
      checkStartValid();
      // Step 1: Probe / pre-check capture device FIRST (zero mic/loopback/AudioWorklet/PCM captured).
      if (deps.capture.probe) {
        await raceStartAbort(
          deps.capture.probe(source, joinUrl ?? agendaId ?? '', {
            ...(targetPid !== undefined ? { targetPid } : {}),
            ...(allowSystemFallback ? { allowSystemFallback: true } : {}),
            signal: startAttempt.controller.signal,
          }),
          startAttempt.controller.signal,
        );
      }
      checkStartValid();

      // Step 2: Create the server meeting with the confirmed consent record BEFORE capturing or storing any audio.
      const projectId = optionalUuid(draft.projectId);
      const partyId = optionalUuid(draft.partyId);
      const language = normalizeMeetingLanguage(draft.language);
      const visibility = normalizeMeetingVisibility(draft.visibility);
      const summaryTemplate = normalizeSummaryTemplate(draft.summaryTemplate);
      const createPromise = createDesktopMeeting(
        deps.fetch,
        apiUrl,
        session.token,
        {
          title: draft.title.trim(),
          language,
          visibility,
          consentMethod: draft.consentMethod as ConsentMethod,
          consentNoticeVersion: RECORDING_NOTICE.version,
          liveNotes,
          summaryTemplate,
          ...(agendaId ? { agendaId } : {}),
          ...(joinUrl ? { joinUrl } : {}),
          ...(projectId ? { projectId } : {}),
          ...(partyId ? { partyId } : {}),
        },
        { signal: startAttempt.controller.signal },
      ).then((res) => {
        createdMeetingId = res.meetingId;
        return res;
      });
      const createCleanup = createPromise.then(
        async (res) => {
          if (
            shuttingDown ||
            startAttempt.cancelled ||
            sessionChanged ||
            startAttempt.controller.signal.aborted ||
            sessionKeyOf(deps.getSession()) !== startSessionKey
          ) {
            await cleanupOrphanMeeting(res.meetingId);
          }
        },
        () => undefined,
      );
      trackStartCleanup(createCleanup);
      const created = await raceStartAbort(createPromise, startAttempt.controller.signal);
      checkStartValid();

      // Step 3: Prepare sealed store and start capture strictly after server consent confirmation.
      await raceStartAbort(deps.recordingStore.prepareDir(recordingId), startAttempt.controller.signal);
      checkStartValid();
      if (pendingCaptureStop) {
        await raceStartAbort(pendingCaptureStop, startAttempt.controller.signal);
      }
      checkStartValid();
      captureOwnerToken = startToken;
      const captureStartPromise = deps.capture
        .start(source, joinUrl ?? agendaId ?? '', {
          ...(targetPid !== undefined ? { targetPid } : {}),
          ...(allowSystemFallback ? { allowSystemFallback: true } : {}),
          signal: startAttempt.controller.signal,
          onLiveChunk(piece) {
            if (!liveNotes || !active || active.startToken !== startToken || active.paused) return;
            liveQueue.push(piece.bytes, piece.mimeType, piece.durationMs);
          },
          onSilentAlert(kind) {
            if (!active || active.startToken !== startToken || active.paused) return;
            let healthChanged = false;
            if (kind === 'silent-loopback') {
              active.silentLoopback = true;
              if (active.source !== 'microphone' && active.audioHealth.app !== 'silent') {
                active.audioHealth = { ...active.audioHealth, app: 'silent' };
                healthChanged = true;
              }
            } else {
              if (active.source === 'system-audio') return;
              active.silentMic = true;
              if (!active.micMissing && active.audioHealth.mic !== 'silent') {
                active.audioHealth = { ...active.audioHealth, mic: 'silent' };
                healthChanged = true;
              }
            }
            reconcileActiveWarning(active, healthChanged);
          },
          onSilentRecovered(kind) {
            if (!active || active.startToken !== startToken || active.paused) return;
            let healthChanged = false;
            if (kind === 'silent-loopback') {
              const wasSilent = active.silentLoopback;
              active.silentLoopback = false;
              if (active.source !== 'microphone' && active.audioHealth.app === 'silent') {
                active.audioHealth = { ...active.audioHealth, app: 'active' };
                healthChanged = true;
              }
              if (!wasSilent && !healthChanged) return;
            } else {
              if (active.source === 'system-audio') return;
              const wasSilent = active.silentMic;
              active.silentMic = false;
              if (!active.micMissing && active.audioHealth.mic === 'silent') {
                active.audioHealth = { ...active.audioHealth, mic: 'active' };
                healthChanged = true;
              }
              if (!wasSilent && !healthChanged) return;
            }
            reconcileActiveWarning(active, healthChanged);
          },
          onAudioHealth(health) {
            if (!active) {
              if (captureOwnerToken === startToken && phase === 'preparing') {
                initialCaptureState.audioHealth = health;
              }
              return;
            }
            if (active.startToken !== startToken || active.paused) return;
            const nextHealth: CaptureAudioHealth = {
              app: active.source === 'microphone' ? 'off' : health.app === 'silent' ? 'silent' : 'active',
              mic:
                active.source === 'system-audio'
                  ? 'off'
                  : active.micMissing
                    ? 'missing'
                    : health.mic === 'missing'
                      ? 'missing'
                      : health.mic === 'silent'
                        ? 'silent'
                        : 'active',
            };
            if (nextHealth.app === active.audioHealth.app && nextHealth.mic === active.audioHealth.mic) return;
            active.audioHealth = nextHealth;
            safeUpdatePill(pillView(active, elapsedMsOf(active)));
          },
          onMicMissing() {
            if (source === 'system-audio') return;
            if (!active) {
              if (captureOwnerToken === startToken && phase === 'preparing') {
                initialCaptureState.micMissing = true;
              }
              return;
            }
            if (active.startToken !== startToken) return;
            const healthChanged = active.audioHealth.mic !== 'missing';
            active.micMissing = true;
            if (healthChanged) {
              active.audioHealth = { ...active.audioHealth, mic: 'missing' };
            }
            reconcileActiveWarning(active, healthChanged);
          },
          onUnexpectedEnd(reason) {
            if (active && active.startToken === startToken && (phase === 'recording' || phase === 'paused') && !active.stopPromise) {
              void stopCapture(reason === 'device_lost' ? 'mic_lost' : 'unknown').catch(() => undefined);
              return;
            }
            if (!active && phase === 'preparing' && captureOwnerToken === startToken) {
              if (earlyUnexpectedEnd === null || (reason === 'device_lost' && earlyUnexpectedEnd === 'unknown')) {
                earlyUnexpectedEnd = reason;
              }
            }
          },
        })
        .then((res) => {
          startedCapture.open = true;
          return res;
        });
      const captureCleanup = captureStartPromise.then(
        async () => {
          if (
            shuttingDown ||
            startAttempt.cancelled ||
            sessionChanged ||
            startAttempt.controller.signal.aborted ||
            sessionKeyOf(deps.getSession()) !== startSessionKey
          ) {
            await stopOwnedCapture();
          }
        },
        () => {
          if (captureOwnerToken === startToken) {
            captureOwnerToken = null;
          }
        },
      );
      trackStartCleanup(captureCleanup);
      await raceStartAbort(captureStartPromise, startAttempt.controller.signal);
      checkStartValid();

      const rawStartedAt = now();
      const startedAt = Number.isFinite(rawStartedAt) ? rawStartedAt : Date.now();
      const title = draft.title.trim();

      // Beside the pieces: what a later sweep needs to send them to the same meeting as the same account, or to delete them (#5860).
      const metaSaved = await raceStartAbort(
        saveMeta(recordingId, recordingMeta({ meetingId: created.meetingId, session, startedAtMs: startedAt, mimeType: 'audio/webm' })),
        startAttempt.controller.signal,
      );
      checkStartValid();
      if (pendingStart === startAttempt) pendingStart = null;
      // Not saved: the recording goes on, and the member is told it could not be recovered if the app is cut short (the warning of the pill and the tray).
      const recoveryWarning = !metaSaved && deps.recordingStore.keepsOnDisk(recordingId) ? RECOVERY_WARNING_TEXT : null;
      const resolvedAudioHealth: CaptureAudioHealth = {
        app: source === 'microphone' ? 'off' : initialCaptureState.audioHealth?.app === 'silent' ? 'silent' : 'active',
        mic:
          source === 'system-audio'
            ? 'off'
            : initialCaptureState.micMissing
              ? 'missing'
              : initialCaptureState.audioHealth?.mic === 'missing'
                ? 'missing'
                : initialCaptureState.audioHealth?.mic === 'silent'
                  ? 'silent'
                  : 'active',
      };
      const initialComputedWarning = computeActiveWarning({
        silentLoopback: false,
        silentMic: false,
        micMissing: initialCaptureState.micMissing,
        recoveryWarning,
      });

      const heartbeatTimer = setTimer(() => {
        if (!active || active.startToken !== startToken) return;
        void sendCaptureHeartbeat(deps.fetch, apiUrlOf(active.session), active.session.token, { meetingId: active.meetingId }).catch(() => undefined);
      }, DESKTOP_HEARTBEAT_INTERVAL_MS);
      const elapsedTimer = setTimer(() => {
        if (!active || active.startToken !== startToken) return;
        const currentNow = now();
        if (!active.paused && active.activeSince === null && Number.isFinite(currentNow)) {
          active.activeSince = currentNow;
        }
        const hadNoteStatus = active.noteStatus !== null;
        if (active.noteStatus !== null && Number.isFinite(currentNow)) {
          if (active.noteStatusUntil === null) {
            active.noteStatusUntil = currentNow + NOTE_STATUS_TTL_MS;
          } else if (currentNow >= active.noteStatusUntil) {
            active.noteStatus = null;
            active.noteStatusError = false;
            active.noteStatusUntil = null;
          }
        }
        const elapsedMs = elapsedMsOf(active, currentNow);
        if (!active.paused) {
          notifyTrayState({ elapsedMs });
          safeUpdatePill(pillView(active, elapsedMs));
        } else if (hadNoteStatus && active.noteStatus === null) {
          safeUpdatePill(pillView(active, elapsedMs));
        }
      }, 1000);

      const noteQueue = createLiveNoteQueue({
        send: async (entry, signal) => {
          const res = await appendMeetingNote(
            deps.fetch,
            apiUrl,
            session.token,
            {
              meetingId: created.meetingId,
              elapsedSeconds: entry.elapsedSeconds,
              ...(entry.text !== undefined ? { text: entry.text } : {}),
            },
            signal ? { signal } : undefined,
          );
          return { updatedAt: res.updatedAt };
        },
        ...(deps.noteSleep ? { sleep: deps.noteSleep } : {}),
        onSaved: (entry) => {
          if (!active || active.meetingId !== created.meetingId) return;
          active.notesCount += 1;
          recordRecentMarker(active, entry, 'saved');
          if (active.stopPromise !== null) return;
          const parsed = parsePillMarkerEntry(entry.text, entry.isBookmark);
          active.noteStatus = entry.isBookmark
            ? `Đã đánh dấu ${formatNoteClock(entry.elapsedSeconds)}`
            : parsed.tagId !== 'note' && parsed.preview === ''
              ? `Đã gắn mốc ${parsed.label} ${formatNoteClock(entry.elapsedSeconds)}`
              : `Đã lưu ghi chú ${formatNoteClock(entry.elapsedSeconds)}`;
          active.noteStatusError = false;
          const savedAt = now();
          active.noteStatusUntil = Number.isFinite(savedAt) ? savedAt + NOTE_STATUS_TTL_MS : null;
          // onSaved fires before live-note-queue decrements inFlightCount for this entry, so subtract 1 to avoid a false pending badge flash.
          safeUpdatePill(pillView(active, elapsedMsOf(active), Math.max(0, active.noteQueue.pendingCount() - 1)));
        },
        onError: (code, status) => {
          // Never log note text; log only error code and HTTP status.
          log(`live note append failed (${code}${status !== null ? ` HTTP ${status}` : ''})`);
        },
      });

      active = {
        startToken,
        recordingId,
        meetingId: created.meetingId,
        title,
        source,
        session,
        startedAt,
        paused: false,
        bankedMs: 0,
        activeSince: startedAt,
        mimeType: 'audio/webm',
        hasChunks: false,
        liveSender: liveNotes ? liveQueue : null,
        heartbeatTimer,
        elapsedTimer,
        warning: initialComputedWarning.warning,
        macAudioSettingsAvailable: initialComputedWarning.macAudioSettingsAvailable,
        silentLoopback: false,
        silentMic: false,
        micMissing: initialCaptureState.micMissing,
        recoveryWarning,
        audioHealth: resolvedAudioHealth,
        // Only an event the person chose or confirmed was sent as agendaId; the window never sends a bare suggestion.
        eventTitle: agendaId
          ? ((agendaSessionKey === startSessionKey ? agendaEvents.find((e) => e.id === agendaId)?.title : undefined) ?? DEFAULT_EVENT_TITLE)
          : null,
        eventDetached: false,
        detachPromise: null,
        noteQueue,
        notesCount: 0,
        notesExpanded: false,
        noteStatus: null,
        noteStatusError: false,
        noteStatusUntil: null,
        recentMarkers: [],
        markerSeq: 0,
        pauseTransition: null,
        stopPromise: null,
        pumpPromise: null,
        stopReason: null,
      };

      active.pumpPromise = pumpPieces(active);
      phase = 'recording';
      if (earlyUnexpectedEnd !== null) {
        const stopReason = earlyUnexpectedEnd === 'device_lost' ? 'mic_lost' : 'unknown';
        const earlyError =
          stopReason === 'mic_lost'
            ? 'Thiết bị âm thanh hoặc micro đã bị ngắt kết nối khi bắt đầu ghi. Hãy kiểm tra thiết bị và thử lại.'
            : 'Trình ghi âm đã dừng đột ngột khi bắt đầu ghi. Hãy thử lại.';
        startedCapture.open = false;
        createdMeetingId = null;
        await stopCapture(stopReason).catch(() => undefined);
        if (shuttingDown || consentSessionEpoch !== startConsentEpoch || activeStartCleanup !== startDone) {
          if (shuttingDown) {
            safeCloseConsent();
          }
          return { ok: false, error: 'Đã hủy ghi cuộc họp.' };
        }
        if (sessionKeyOf(deps.getSession()) !== startSessionKey) {
          return abortForSessionChange();
        }
        phase = 'consent';
        notifyTrayState({ phase: 'consent', meetingTitle: null, elapsedMs: 0, warning: null });
        safeUpdateConsentState(currentView({ busy: false, error: earlyError }));
        return { ok: false, error: earlyError };
      }
      rememberedSummaryTemplate = summaryTemplate;
      try {
        void Promise.resolve(deps.onSummaryTemplateUsed?.(summaryTemplate, session)).catch((templateError) => {
          log(`onSummaryTemplateUsed failed: ${templateError instanceof Error ? templateError.message : String(templateError)}`);
        });
      } catch (templateError) {
        log(`onSummaryTemplateUsed failed: ${templateError instanceof Error ? templateError.message : String(templateError)}`);
      }
      notifyTrayState({ phase: 'recording', meetingTitle: title, elapsedMs: 0, warning: active.warning });
      safeCloseConsent();
      safeShowPill(pillView(active, 0));
      return { ok: true, meetingId: created.meetingId };
    } catch (error) {
      let failedRun: NonNullable<typeof active> | null = null;
      if (active && active.startToken === startToken) {
        failedRun = active;
        active = null;
        try {
          clearTimer(failedRun.heartbeatTimer);
          clearTimer(failedRun.elapsedTimer);
          failedRun.noteQueue.clear();
          failedRun.recentMarkers.length = 0;
        } catch {
          // ignore timer/note cleanup error on start failure
        }
      }
      try {
        liveQueue.abort();
      } catch {
        // ignore liveQueue cleanup error on start failure
      }
      if (startedCapture.open) {
        await stopOwnedCapture();
      }
      if (failedRun?.pumpPromise) {
        await waitBounded(failedRun.pumpPromise, quitCleanupTimeoutMs, QUIT_START_CLEANUP_TIMEOUT_MS);
      }
      await deps.recordingStore.remove(recordingId).catch(() => undefined);
      if (createdMeetingId !== null) {
        // End server capture session immediately so aborted/failed starts never leave orphan meetings or 90s lockouts.
        await cleanupOrphanMeeting(createdMeetingId);
      }
      if (pendingStart === startAttempt) pendingStart = null;
      if (shuttingDown || startAttempt.cancelled || activeStartCleanup !== startDone) {
        return { ok: false, error: 'Đã hủy ghi cuộc họp.' };
      }
      if (sessionChanged || sessionKeyOf(deps.getSession()) !== startSessionKey) {
        return abortForSessionChange();
      }
      if ((error as { code?: unknown })?.code === CAPTURE_CANCELLED) {
        if (phase === 'preparing') {
          phase = 'idle';
          notifyTrayState({ phase: 'idle', meetingTitle: null, elapsedMs: 0, warning: null });
        }
        return { ok: false, error: 'Đã hủy ghi cuộc họp.' };
      }
      log(`startCapture failed: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
      phase = 'consent';
      notifyTrayState({ phase: 'consent', meetingTitle: null, elapsedMs: 0, warning: null });

      if ((error as { code?: unknown })?.code === AUDIO_CAPTURE_PERMISSION_DENIED) {
        const custom = error instanceof AudioCapturePermissionDeniedError ? error.messages : undefined;
        const msg = custom
          ? custom.vi
          : 'Chưa được cấp quyền ghi âm thanh hệ thống trên macOS. Mở Cài đặt hệ thống -> Quyền riêng tư & Bảo mật -> Chỉ ghi âm thanh hệ thống (System Audio Recording Only), bật Ludy Desktop rồi thử lại.';
        const canOpenSettings =
          platform === 'darwin' && (error instanceof AudioCapturePermissionDeniedError ? error.canOpenSettings : true);
        safeUpdateConsentState(
          currentView({ busy: false, error: msg, systemFallbackRequired: false, macAudioSettingsAvailable: canOpenSettings }),
        );
        return { ok: false, error: msg, macAudioSettingsAvailable: canOpenSettings };
      }

      if ((error as { code?: unknown })?.code === PROCESS_LOOPBACK_UNSUPPORTED) {
        const custom = error instanceof ProcessLoopbackUnsupportedError ? error.messages : undefined;
        const canFallback = error instanceof ProcessLoopbackUnsupportedError ? error.systemFallbackAvailable : true;
        const msg = custom
          ? custom.vi
          : 'Phiên bản Windows này chưa hỗ trợ tách âm thanh riêng từng ứng dụng (cần Windows 10 build 20348+ hoặc Windows 11). Chỉ đánh dấu xác nhận bên dưới nếu bạn đồng ý ghi toàn bộ âm thanh máy.';
        safeUpdateConsentState(currentView({ busy: false, error: msg, systemFallbackRequired: canFallback }));
        return { ok: false, error: msg, systemFallbackRequired: canFallback };
      }

      if (error instanceof DesktopApiError && error.code === CAPTURE_EVENT_NOT_NEAR) {
        // The server created no meeting. Reload the events and make the person choose again (never retry by itself).
        await refreshAgenda();
        if (shuttingDown || phase !== 'consent' || consentSessionEpoch !== startConsentEpoch || activeStartCleanup !== startDone) {
          return { ok: false, error: 'Đã hủy ghi cuộc họp.' };
        }
        if (sessionKeyOf(deps.getSession()) !== startSessionKey) {
          return abortForSessionChange();
        }
        safeUpdateConsentState(currentView({ busy: false, error: EVENT_NOT_NEAR_MESSAGE, clearEventSelection: true }));
        return { ok: false, error: EVENT_NOT_NEAR_MESSAGE };
      }

      if (error instanceof DesktopApiError && (error.code === LINK_TARGET_NOT_FOUND || error.code === PROJECT_LINK_UNAVAILABLE)) {
        // The server created no meeting. Reload link targets and clear the stale selection.
        await refreshLinkTargets();
        if (shuttingDown || phase !== 'consent' || consentSessionEpoch !== startConsentEpoch || activeStartCleanup !== startDone) {
          return { ok: false, error: 'Đã hủy ghi cuộc họp.' };
        }
        if (sessionKeyOf(deps.getSession()) !== startSessionKey) {
          return abortForSessionChange();
        }
        safeUpdateConsentState(currentView({ busy: false, error: LINK_TARGET_NOT_FOUND_MESSAGE, clearLinkSelection: true }));
        return { ok: false, error: LINK_TARGET_NOT_FOUND_MESSAGE };
      }

      if (error instanceof DesktopApiError && error.code === 'CONSENT_METHOD_NOT_ALLOWED') {
        strictConsentKey = sessionKeyOf(session);
        safeUpdateConsentState(currentView({ busy: false, error: STRICT_CONSENT_POLICY_MESSAGE, strictConsentPolicy: true }));
        return { ok: false, error: STRICT_CONSENT_POLICY_MESSAGE };
      }

      if (error instanceof DesktopApiError && error.code === 'CAPTURE_ALREADY_RUNNING') {
        const msg = formatCaptureAlreadyRunning(parseCaptureHeld(error.details), 'vi');
        safeUpdateConsentState(currentView({ busy: false, error: msg }));
        return { ok: false, error: msg };
      }

      const msg = mapCaptureStartErrorVi(error);
      safeUpdateConsentState(currentView({ busy: false, error: msg }));
      return { ok: false, error: msg };
    } finally {
      if (pendingStart === startAttempt) pendingStart = null;
      if (activeStartCleanup === startDone) activeStartCleanup = null;
      releaseStartDone();
    }
  }

  async function serializePauseTransition<T>(
    run: NonNullable<typeof active>,
    task: () => Promise<T>,
  ): Promise<T> {
    const prev = run.pauseTransition;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextChain = prev ? prev.then(() => gate) : gate;
    run.pauseTransition = nextChain;
    if (prev) {
      await prev;
    }
    try {
      return await task();
    } finally {
      release();
      if (run.pauseTransition === nextChain) {
        run.pauseTransition = null;
      }
    }
  }

  async function pauseCapture(): Promise<{ ok: boolean }> {
    const run = active;
    if (!run || run.stopPromise) {
      return { ok: false };
    }
    return serializePauseTransition(run, async () => {
      if (active !== run || run.stopPromise || phase !== 'recording' || run.paused) {
        return { ok: Boolean(active === run && !run.stopPromise && phase === 'paused' && run.paused) };
      }
      const atMs = now();
      const prevBankedMs = Number.isFinite(run.bankedMs) ? Math.max(0, run.bankedMs) : 0;
      const prevActiveSince = run.activeSince;
      if (run.activeSince !== null) {
        run.bankedMs = elapsedMsOf(run, atMs);
        run.activeSince = null;
      } else {
        run.bankedMs = prevBankedMs;
      }
      run.paused = true;
      phase = 'paused';
      try {
        await deps.capture.pause?.();
      } catch (error) {
        log(`pauseCapture failed: ${error instanceof Error ? error.message : 'unknown'}`);
        if (active === run && !run.stopPromise) {
          run.paused = false;
          run.bankedMs = prevBankedMs;
          const rollbackNow = now();
          run.activeSince =
            prevActiveSince !== null && Number.isFinite(prevActiveSince)
              ? prevActiveSince
              : Number.isFinite(rollbackNow)
                ? rollbackNow
                : null;
          phase = 'recording';
        }
        return { ok: false };
      }
      if (active !== run || run.stopPromise || !run.paused || phase !== 'paused') {
        return { ok: false };
      }
      const prevWarning = run.warning;
      run.silentLoopback = false;
      run.silentMic = false;
      run.audioHealth = {
        app: run.source === 'microphone' ? 'off' : 'active',
        mic: run.source === 'system-audio' ? 'off' : run.micMissing ? 'missing' : 'active',
      };
      const nextWarning = computeActiveWarning(run);
      run.warning = nextWarning.warning;
      run.macAudioSettingsAvailable = nextWarning.macAudioSettingsAvailable;
      const elapsedMs = elapsedMsOf(run, atMs);
      notifyTrayState({
        phase: 'paused',
        elapsedMs,
        ...(run.warning !== prevWarning ? { warning: run.warning } : {}),
      });
      safeUpdatePill(pillView(run, elapsedMs));
      return { ok: true };
    });
  }

  async function resumeCapture(): Promise<{ ok: boolean }> {
    const run = active;
    if (!run || run.stopPromise) {
      return { ok: false };
    }
    return serializePauseTransition(run, async () => {
      if (active !== run || run.stopPromise || phase !== 'paused' || !run.paused) {
        return { ok: Boolean(active === run && !run.stopPromise && phase === 'recording' && !run.paused) };
      }
      try {
        await deps.capture.resume?.();
      } catch (error) {
        log(`resumeCapture failed: ${error instanceof Error ? error.message : 'unknown'}`);
        return { ok: false };
      }
      if (active !== run || run.stopPromise || !run.paused || phase !== 'paused') {
        return { ok: false };
      }
      const resumeAt = now();
      run.paused = false;
      run.activeSince = Number.isFinite(resumeAt) ? resumeAt : null;
      phase = 'recording';
      const elapsedMs = elapsedMsOf(run, resumeAt);
      notifyTrayState({ phase: 'recording', elapsedMs });
      safeUpdatePill(pillView(run, elapsedMs));
      return { ok: true };
    });
  }

  async function detachEvent(): Promise<{ ok: boolean }> {
    const run = active;
    if (!run || run.stopPromise !== null || run.eventTitle === null || (phase !== 'recording' && phase !== 'paused')) {
      return { ok: false };
    }
    if (run.eventDetached) return { ok: true };
    if (run.detachPromise) return run.detachPromise;
    const inflight: Promise<{ ok: boolean }> = (async (): Promise<{ ok: boolean }> => {
      const detached = await detachCaptureEvent(deps.fetch, apiUrlOf(run.session), run.session.token, { meetingId: run.meetingId }).catch(() => false);
      if (!detached) return { ok: false };
      run.eventDetached = true;
      if (active === run && run.stopPromise === null && (phase === 'recording' || phase === 'paused')) {
        safeUpdatePill(pillView(run, elapsedMsOf(run)));
      }
      return { ok: true };
    })().finally(() => {
      if (run.detachPromise === inflight) {
        run.detachPromise = null;
      }
    });
    run.detachPromise = inflight;
    return inflight;
  }

  function setPillNotesExpanded(expanded: boolean): { ok: boolean; expanded: boolean } {
    const run = active;
    if (!run || run.stopPromise !== null || (phase !== 'recording' && phase !== 'paused')) {
      return { ok: false, expanded: false };
    }
    run.notesExpanded = expanded;
    safeUpdatePill(pillView(run, elapsedMsOf(run)));
    return { ok: true, expanded: run.notesExpanded };
  }

  async function appendBookmark(): Promise<PillNoteResult> {
    const run = active;
    if (!run || run.stopPromise !== null || (phase !== 'recording' && phase !== 'paused')) {
      return { ok: false, code: 'NOT_RECORDING' };
    }
    const elapsedSeconds = Math.min(86_400, Math.max(0, Math.floor(elapsedMsOf(run) / 1000)));
    const entry = { elapsedSeconds, isBookmark: true } as const;
    const outcome = await run.noteQueue.enqueue(entry);
    const pendingNotesCount = run.noteQueue.pendingCount();
    if (outcome.ok) {
      return {
        ok: true,
        elapsedSeconds,
        notesCount: run.notesCount,
        statusText: `Đã đánh dấu ${formatNoteClock(elapsedSeconds)}`,
        ...(run.recentMarkers.length > 0 ? { recentMarkers: run.recentMarkers.map((item) => ({ ...item })) } : {}),
        ...(pendingNotesCount > 0 ? { pendingNotesCount } : {}),
      };
    }
    const statusText = mapLiveNoteErrorVi(outcome.code, outcome.transient);
    if (active === run && run.stopPromise === null) {
      if (outcome.transient) {
        recordRecentMarker(run, entry, 'queued');
      } else if (pendingNotesCount === 0) {
        // Terminal error (e.g. 401/403/404) halts and drops deferred notes; remove stale 'queued' markers so the UI never promises sync.
        run.recentMarkers = run.recentMarkers.filter((item) => item.status !== 'queued');
      }
      run.noteStatus = statusText;
      run.noteStatusError = !outcome.transient;
      const statusAt = now();
      run.noteStatusUntil = Number.isFinite(statusAt) ? statusAt + NOTE_STATUS_TTL_MS : null;
      safeUpdatePill(pillView(run, elapsedMsOf(run)));
    }
    return {
      ok: false,
      elapsedSeconds,
      notesCount: run.notesCount,
      statusText,
      code: outcome.code,
      ...(outcome.transient ? { queued: true } : {}),
      ...(run.recentMarkers.length > 0 ? { recentMarkers: run.recentMarkers.map((item) => ({ ...item })) } : {}),
      ...(pendingNotesCount > 0 ? { pendingNotesCount } : {}),
    };
  }

  async function appendQuickNote(rawText: string, capturedElapsedSeconds?: number): Promise<PillNoteResult> {
    const run = active;
    if (!run || run.stopPromise !== null || (phase !== 'recording' && phase !== 'paused')) {
      return { ok: false, code: 'NOT_RECORDING' };
    }
    if (typeof rawText !== 'string') return { ok: false, code: 'EMPTY_NOTE' };
    const text = sanitizeQuickNoteText(rawText);
    if (text === '') return { ok: false, code: 'EMPTY_NOTE' };
    const currentElapsed = Math.min(86_400, Math.max(0, Math.floor(elapsedMsOf(run) / 1000)));
    const elapsedSeconds =
      typeof capturedElapsedSeconds === 'number' && Number.isFinite(capturedElapsedSeconds)
        ? Math.min(86_400, Math.max(0, Math.floor(capturedElapsedSeconds)))
        : currentElapsed;
    const entry = { elapsedSeconds, text, isBookmark: false } as const;
    const outcome = await run.noteQueue.enqueue(entry);
    const pendingNotesCount = run.noteQueue.pendingCount();
    const parsed = parsePillMarkerEntry(text, false);
    if (outcome.ok) {
      return {
        ok: true,
        elapsedSeconds,
        notesCount: run.notesCount,
        statusText:
          parsed.tagId !== 'note' && parsed.preview === ''
            ? `Đã gắn mốc ${parsed.label} ${formatNoteClock(elapsedSeconds)}`
            : `Đã lưu ghi chú ${formatNoteClock(elapsedSeconds)}`,
        ...(run.recentMarkers.length > 0 ? { recentMarkers: run.recentMarkers.map((item) => ({ ...item })) } : {}),
        ...(pendingNotesCount > 0 ? { pendingNotesCount } : {}),
      };
    }
    const statusText = mapLiveNoteErrorVi(outcome.code, outcome.transient);
    if (active === run && run.stopPromise === null) {
      if (outcome.transient) {
        recordRecentMarker(run, entry, 'queued');
      } else if (pendingNotesCount === 0) {
        // Terminal error (e.g. 401/403/404) halts and drops deferred notes; remove stale 'queued' markers so the UI never promises sync.
        run.recentMarkers = run.recentMarkers.filter((item) => item.status !== 'queued');
      }
      run.noteStatus = statusText;
      run.noteStatusError = !outcome.transient;
      const statusAt = now();
      run.noteStatusUntil = Number.isFinite(statusAt) ? statusAt + NOTE_STATUS_TTL_MS : null;
      safeUpdatePill(pillView(run, elapsedMsOf(run)));
    }
    return {
      ok: false,
      elapsedSeconds,
      notesCount: run.notesCount,
      statusText,
      code: outcome.code,
      ...(outcome.transient ? { queued: true } : {}),
      ...(run.recentMarkers.length > 0 ? { recentMarkers: run.recentMarkers.map((item) => ({ ...item })) } : {}),
      ...(pendingNotesCount > 0 ? { pendingNotesCount } : {}),
    };
  }

  async function pumpPieces(run: NonNullable<typeof active>): Promise<void> {
    try {
      for await (const piece of deps.capture.pieces as AsyncIterable<CapturePiece>) {
        if (active !== run) break;
        if (piece.data.byteLength === 0) continue;
        run.mimeType = piece.mimeType || run.mimeType;
        try {
          await deps.recordingStore.appendChunk(run.recordingId, piece.sequence, piece.data);
          run.hasChunks = true;
        } catch {
          if (run.stopReason === null || run.stopReason === 'user' || run.stopReason === 'unknown') {
            run.stopReason = 'storage_full';
          }
          log('local recording store write failed (storage full)');
          if (active === run && (phase === 'recording' || phase === 'paused') && !run.stopPromise) {
            void stopCapture('storage_full').catch(() => undefined);
          }
          break;
        }
      }
    } catch (error) {
      log(`piece stream ended: ${error instanceof Error ? error.message : 'unknown'}`);
    }
  }

  async function stopCapture(reason: 'user' | 'mic_lost' | 'storage_full' | 'unknown' = 'user'): Promise<void> {
    if (!active) return;
    if (active.stopPromise) return active.stopPromise;
    const run = active;
    if (run.stopReason === null || (reason !== 'user' && run.stopReason === 'unknown')) {
      run.stopReason = reason;
    }
    const apiUrl = apiUrlOf(run.session);
    run.stopPromise = (async () => {
      let assembled: Uint8Array | null = null;
      let captureStopAttempted = false;
      let endHeartbeatPromise: Promise<void> | null = null;
      let endHeartbeatSettled = false;
      try {
        const stopAt = now();
        if (run.activeSince !== null) {
          run.bankedMs = elapsedMsOf(run, stopAt);
          run.activeSince = null;
        } else if (!Number.isFinite(run.bankedMs) || run.bankedMs < 0) {
          run.bankedMs = 0;
        }
        run.paused = false;
        clearTimer(run.heartbeatTimer);
        clearTimer(run.elapsedTimer);
        phase = 'uploading';
        notifyTrayState({ phase: 'uploading', warning: null });
        safeHidePill();

        // Free the call capture lock at once; bounded-awaited before stopCapture settles so quit never strands a 90s lock.
        endHeartbeatPromise = sendCaptureHeartbeat(deps.fetch, apiUrl, run.session.token, { meetingId: run.meetingId, end: true })
          .then(() => undefined)
          .catch(() => undefined)
          .finally(() => {
            endHeartbeatSettled = true;
          });

        // Serialize stop behind any in-flight pause/resume IPC transition before stopping capture.
        await run.pauseTransition?.catch(() => undefined);
        captureStopAttempted = true;
        await deps.capture.stop().catch(() => undefined);
        await run.pumpPromise?.catch(() => undefined);
        if (run.liveSender) await run.liveSender.finish().catch(() => undefined);
        // Flush pending or transiently deferred quick notes/bookmarks BEFORE uploadDesktopMedia or recordingStopped sets ended_at.
        await run.noteQueue.flush(AbortSignal.timeout(NOTE_FLUSH_TIMEOUT_MS)).catch(() => undefined);
        run.noteQueue.clear();
        run.recentMarkers.length = 0;

        // Re-read stopReason after capture.stop() and pumpPromise finish so storage_full during final flush is preserved.
        const finalStopReason = run.stopReason ?? 'user';
        const safeBankedMs = Number.isFinite(run.bankedMs) ? Math.max(0, run.bankedMs) : 0;
        const elapsedSeconds = Math.min(24 * 3600, Math.max(1, Math.round(safeBankedMs / 1000)));
        // A copy that cannot be read (a piece that does not open, a key store that no longer unwraps the key) is not an empty one: it is kept, never deleted as if nothing had been recorded (#5861).
        let unreadable = false;
        assembled = await deps.recordingStore.assemble(run.recordingId).catch(() => {
          unreadable = true;
          return new Uint8Array(0);
        });

        if (unreadable) {
          log('local recording could not be read, kept');
          await keepPending(run, elapsedSeconds);
          await sendDesktopRecordingStopped(deps.fetch, apiUrl, run.session.token, {
            meetingId: run.meetingId,
            ...(finalStopReason !== 'user' ? { reason: finalStopReason } : {}),
            lengthSeconds: elapsedSeconds,
          }).catch(() => undefined);
          try {
            deps.onUploadFailed?.({ meetingId: run.meetingId, keptOnDisk: deps.recordingStore.keepsOnDisk(run.recordingId) });
          } catch (callbackError) {
            log(`onUploadFailed callback failed: ${callbackError instanceof Error ? callbackError.message : String(callbackError)}`);
          }
        } else if (assembled.byteLength === 0) {
          await deps.recordingStore.remove(run.recordingId).catch(() => undefined);
          await sendDesktopRecordingStopped(deps.fetch, apiUrl, run.session.token, {
            meetingId: run.meetingId,
            ...(finalStopReason !== 'user' ? { reason: finalStopReason } : {}),
            lengthSeconds: 0,
          }).catch(() => undefined);
        } else {
          try {
            await uploadDesktopMedia(deps.fetch, apiUrl, run.session.token, {
              meetingId: run.meetingId,
              bytes: assembled,
              mimeType: run.mimeType,
              lengthSeconds: elapsedSeconds,
              uploads: run.session.uploads,
              ...(finalStopReason !== 'user' ? { stopReason: finalStopReason } : {}),
            });
            await deps.recordingStore.remove(run.recordingId).catch(() => undefined);
            try {
              deps.onUploadComplete?.({
                meetingId: run.meetingId,
                title: run.title,
                recordedAtMs: run.startedAt,
                lengthSeconds: elapsedSeconds,
                session: run.session,
              });
            } catch (callbackError) {
              log(`onUploadComplete callback failed: ${callbackError instanceof Error ? callbackError.message : String(callbackError)}`);
            }
          } catch (error) {
            const kept = deps.recordingStore.keepsOnDisk(run.recordingId);
            if (kept) {
              log(`upload failed, local recording kept for retry: ${error instanceof Error ? error.message : 'unknown'}`);
              await keepPending(run, elapsedSeconds);
            } else {
              // Held in memory only (no OS key store): nothing could send it again later, and it must not sit in memory until the app quits. It is wiped and released.
              log(`upload failed, recording held in memory only was released: ${error instanceof Error ? error.message : 'unknown'}`);
              await deps.recordingStore.remove(run.recordingId).catch(() => undefined);
            }
            await sendDesktopRecordingStopped(deps.fetch, apiUrl, run.session.token, {
              meetingId: run.meetingId,
              ...(finalStopReason !== 'user' ? { reason: finalStopReason } : {}),
              lengthSeconds: elapsedSeconds,
            }).catch(() => undefined);
            try {
              deps.onUploadFailed?.({ meetingId: run.meetingId, keptOnDisk: kept });
            } catch (callbackError) {
              log(`onUploadFailed callback failed: ${callbackError instanceof Error ? callbackError.message : String(callbackError)}`);
            }
          }
        }
      } finally {
        try {
          clearTimer(run.heartbeatTimer);
          clearTimer(run.elapsedTimer);
          run.noteQueue.clear();
          run.recentMarkers.length = 0;
        } catch {
          // ignore defensive timer/note cleanup error
        }
        if (!captureStopAttempted) {
          await run.pauseTransition?.catch(() => undefined);
          await deps.capture.stop().catch(() => undefined);
        }
        // The decrypted copy made to upload is wiped, where the runtime lets it be (a Buffer; the upload keeps its own copy for the request).
        if (assembled) {
          assembled.fill(0);
        }
        if (endHeartbeatPromise && !endHeartbeatSettled) {
          await waitBounded(endHeartbeatPromise, endHeartbeatTimeoutMs, END_HEARTBEAT_TIMEOUT_MS);
        }
        if (captureOwnerToken === run.startToken) {
          captureOwnerToken = null;
        }
        if (active === run) {
          active = null;
        }
        phase = 'idle';
        notifyTrayState({ phase: 'idle', meetingTitle: null, elapsedMs: 0, warning: null });
      }
    })();
    return run.stopPromise;
  }

  function cancelConsent(): void {
    consentOpenSeq += 1;
    consentSessionEpoch += 1;
    if (phase === 'preparing' && pendingStart) {
      pendingStart.cancelled = true;
      pendingStart.controller.abort();
      pendingStart = null;
    }
    if (phase === 'consent' || phase === 'preparing') {
      phase = 'idle';
      notifyTrayState({ phase: 'idle', meetingTitle: null, elapsedMs: 0, warning: null });
    }
    safeCloseConsent();
  }

  return {
    phase: () => phase,
    activeMeetingId: () => active?.meetingId ?? null,
    refreshWindows,
    refreshAgenda,
    refreshLinkTargets,
    openConsent,
    startCapture,
    pauseCapture,
    resumeCapture,
    stopCapture,
    detachEvent,
    appendBookmark,
    appendQuickNote,
    setPillNotesExpanded,
    reportConsentError(error: string): CaptureStartOutcome {
      safeUpdateConsentState(currentView({ busy: false, error }));
      return { ok: false, error };
    },
    cancelConsent,
    async prepareForQuit(): Promise<void> {
      shuttingDown = true;
      consentOpenSeq += 1;
      consentSessionEpoch += 1;
      if (phase === 'consent' || phase === 'preparing') {
        cancelConsent();
      }
      if (phase === 'recording' || phase === 'paused' || phase === 'uploading' || active) {
        await stopCapture('user').catch(() => undefined);
      }
      await waitForStartCleanups(quitCleanupTimeoutMs);
    },
  };
}
