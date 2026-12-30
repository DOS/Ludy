// SPDX-License-Identifier: AGPL-3.0-only
// Pure audio-health, pre-recording probe constraints, live silence/muted watchdog state machine,
// and IndexedDB interrupted-recording metadata helpers for /$slug/meetings/record (#12632).
// Works 100% with AI off; nothing here calls a model or writes to tenant storage.
import type { RecordingKind, RecordingMeta } from '@ludy/meeting-recorder';
import { FORMAT_LOCALE } from '../i18n/locale.ts';

export type RecordingHealthLocale = 'vi' | 'en';

export function resolveRecordingHealthLocale(locale: string | null | undefined): RecordingHealthLocale {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('en') ? 'en' : 'vi';
}

export const DEFAULT_AUDIO_CONSTRAINTS = {
  echoCancellation: true,
  noiseSuppression: true,
} as const;

export const SILENCE_WARNING_THRESHOLD_MS = 15_000;
export const SILENCE_RMS_THRESHOLD = 0.008;

// Sidecar in-memory bridge for the active recording's audio MediaStream (mirrors recording-indicator.ts).
// Recording controller publishes live.stream here during 'recording'/'paused' while keeping RecorderSnapshot.stream video-only.
let activeRecordingAudioStream: MediaStream | null = null;
const activeAudioStreamListeners = new Set<() => void>();

export function setActiveRecordingAudioStream(stream: MediaStream | null): void {
  if (activeRecordingAudioStream === stream) return;
  activeRecordingAudioStream = stream;
  const snapshot = Array.from(activeAudioStreamListeners);
  for (const listener of snapshot) {
    if (!activeAudioStreamListeners.has(listener)) continue;
    try {
      listener();
    } catch {
      // One failing subscriber must never break controller side-effect synchronization.
    }
  }
}

export function readActiveRecordingAudioStream(): MediaStream | null {
  return activeRecordingAudioStream;
}

export function subscribeActiveRecordingAudioStream(listener: () => void): () => void {
  if (typeof listener !== 'function') return () => undefined;
  activeAudioStreamListeners.add(listener);
  return () => {
    activeAudioStreamListeners.delete(listener);
  };
}

export function normalizeSelectedAudioDeviceId(audioDeviceId: string | null | undefined): string | undefined {
  if (typeof audioDeviceId !== 'string') return undefined;
  const trimmed = audioDeviceId.trim();
  if (trimmed === '' || trimmed === 'default') return undefined;
  return trimmed;
}

export function buildAudioTrackConstraints(audioDeviceId?: string | null): MediaTrackConstraints {
  const normalized = normalizeSelectedAudioDeviceId(audioDeviceId);
  if (normalized !== undefined) {
    return {
      ...DEFAULT_AUDIO_CONSTRAINTS,
      deviceId: { exact: normalized },
    };
  }
  return { ...DEFAULT_AUDIO_CONSTRAINTS };
}

export function isFallbackableDeviceError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const name = (error as { name?: unknown }).name;
  return name === 'OverconstrainedError' || name === 'NotFoundError';
}

export async function requestUserMediaWithAudioFallback(
  getUserMedia: (constraints: MediaStreamConstraints) => Promise<MediaStream>,
  options: { withVideo: boolean; audioDeviceId?: string | null | undefined },
): Promise<MediaStream> {
  const video: boolean | MediaTrackConstraints = options.withVideo
    ? { width: { ideal: 1280 }, height: { ideal: 720 } }
    : false;
  const requestedDeviceId = normalizeSelectedAudioDeviceId(options.audioDeviceId);
  if (requestedDeviceId === undefined) {
    return getUserMedia({
      audio: { ...DEFAULT_AUDIO_CONSTRAINTS },
      video,
    });
  }
  try {
    return await getUserMedia({
      audio: buildAudioTrackConstraints(requestedDeviceId),
      video,
    });
  } catch (error) {
    if (!isFallbackableDeviceError(error)) throw error;
    return getUserMedia({
      audio: { ...DEFAULT_AUDIO_CONSTRAINTS },
      video,
    });
  }
}

export interface AudioInputOption {
  deviceId: string;
  label: string;
}

export function normalizeAudioInputDevices(
  devices: ReadonlyArray<Pick<MediaDeviceInfo, 'kind' | 'deviceId' | 'label'>>,
): AudioInputOption[] {
  const seen = new Set<string>();
  const result: AudioInputOption[] = [];
  for (const device of devices) {
    if (!device || device.kind !== 'audioinput') continue;
    const deviceId = typeof device.deviceId === 'string' ? device.deviceId.trim() : '';
    const label = typeof device.label === 'string' ? device.label.trim() : '';
    if (deviceId === '' || deviceId === 'default' || label === '' || seen.has(deviceId)) continue;
    seen.add(deviceId);
    result.push({ deviceId, label });
  }
  return result;
}

export function stopMediaStreamTracks(stream: MediaStream | null | undefined): void {
  if (!stream) return;
  let tracks: MediaStreamTrack[];
  try {
    const raw = stream.getTracks();
    tracks = Array.isArray(raw) ? raw : [];
  } catch {
    return;
  }
  for (const track of tracks) {
    try {
      track.stop();
    } catch {
      // Ignore individual track stop errors so all remaining tracks are still stopped.
    }
  }
}

export function computeRmsFromTimeDomain(samples: ArrayLike<number>): number {
  const length = typeof samples.length === 'number' && samples.length > 0 ? samples.length : 0;
  if (length === 0) return 0;
  let sumSq = 0;
  let count = 0;
  for (let i = 0; i < length; i += 1) {
    const sample = samples[i];
    if (typeof sample !== 'number' || !Number.isFinite(sample)) continue;
    const clamped = Math.max(-1, Math.min(1, sample));
    sumSq += clamped * clamped;
    count += 1;
  }
  if (count === 0) return 0;
  return Math.min(1, Math.sqrt(sumSq / count));
}

export function computeRmsFromByteTimeDomain(samples: ArrayLike<number>): number {
  const length = typeof samples.length === 'number' && samples.length > 0 ? samples.length : 0;
  if (length === 0) return 0;
  let sumSq = 0;
  let count = 0;
  for (let i = 0; i < length; i += 1) {
    const sample = samples[i];
    if (typeof sample !== 'number' || !Number.isFinite(sample)) continue;
    const normalized = Math.max(-1, Math.min(1, (sample - 128) / 128));
    sumSq += normalized * normalized;
    count += 1;
  }
  if (count === 0) return 0;
  return Math.min(1, Math.sqrt(sumSq / count));
}

export function rmsToMeterPercent(rms: number): number {
  if (typeof rms !== 'number' || !Number.isFinite(rms) || rms <= 0.001) return 0;
  const normalized = Math.min(1, rms / 0.28);
  return Math.max(0, Math.min(100, Math.round(Math.pow(normalized, 0.55) * 100)));
}

export function smoothMeterPercent(previous: number, next: number, attack = 0.55, release = 0.25): number {
  const safePrev = typeof previous === 'number' && Number.isFinite(previous) ? Math.max(0, Math.min(100, previous)) : 0;
  const safeNext = typeof next === 'number' && Number.isFinite(next) ? Math.max(0, Math.min(100, next)) : 0;
  const factor = safeNext >= safePrev ? attack : release;
  const blended = safePrev + (safeNext - safePrev) * factor;
  if (blended < 1 && safeNext === 0) return 0;
  return Math.max(0, Math.min(100, Math.round(blended)));
}

type AudioContextConstructor = new () => AudioContext;

function getAudioContextConstructor(): AudioContextConstructor | null {
  const scope = globalThis as typeof globalThis & {
    AudioContext?: AudioContextConstructor;
    webkitAudioContext?: AudioContextConstructor;
  };
  const fromGlobal = typeof scope.AudioContext === 'function' ? scope.AudioContext : scope.webkitAudioContext;
  if (typeof fromGlobal === 'function') return fromGlobal;
  if (typeof window === 'undefined') return null;
  const win = window as Window & {
    AudioContext?: AudioContextConstructor;
    webkitAudioContext?: AudioContextConstructor;
  };
  const fromWindow = typeof win.AudioContext === 'function' ? win.AudioContext : win.webkitAudioContext;
  return typeof fromWindow === 'function' ? fromWindow : null;
}

export interface AnalyserHandle {
  readRms: (autoResume?: boolean) => number | null;
  close: () => void;
}

// Reuses an already-opened MediaStream via Web Audio AnalyserNode (zero extra getUserMedia calls).
// Gracefully returns null if AudioContext is unavailable or fails, and guarantees idempotent teardown.
export function attachStreamAnalyser(stream: MediaStream): AnalyserHandle | null {
  const AudioCtx = getAudioContextConstructor();
  if (!AudioCtx) return null;
  let context: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let analyser: AnalyserNode | null = null;
  try {
    context = new AudioCtx();
    if (typeof context.createMediaStreamSource !== 'function' || typeof context.createAnalyser !== 'function') {
      void Promise.resolve(context.close?.()).catch(() => undefined);
      return null;
    }
    source = context.createMediaStreamSource(stream);
    analyser = context.createAnalyser();
    analyser.fftSize = 256;
    source.connect(analyser);
    if (typeof context.resume === 'function' && context.state === 'suspended') {
      void Promise.resolve(context.resume()).catch(() => undefined);
    }
  } catch {
    try {
      source?.disconnect();
    } catch {
      // Ignore disconnect errors during fallback cleanup.
    }
    try {
      analyser?.disconnect();
    } catch {
      // Ignore analyser disconnect errors during fallback cleanup.
    }
    try {
      void Promise.resolve(context?.close?.()).catch(() => undefined);
    } catch {
      // Ignore AudioContext close errors during fallback cleanup.
    }
    return null;
  }

  const binCount = typeof analyser.fftSize === 'number' && analyser.fftSize > 0 ? analyser.fftSize : 256;
  const floatBuffer = typeof analyser.getFloatTimeDomainData === 'function' ? new Float32Array(binCount) : null;
  const byteBuffer = typeof analyser.getByteTimeDomainData === 'function' ? new Uint8Array(binCount) : null;
  let closed = false;

  return {
    readRms: (autoResume = true) => {
      if (closed || !analyser) return null;
      // Ignore zero-filled samples while AudioContext is suspended/closed so autoplay restrictions never trigger false silence warnings.
      if (context && typeof context.state === 'string' && context.state !== 'running') {
        if (autoResume && context.state === 'suspended' && typeof context.resume === 'function') {
          void Promise.resolve(context.resume()).catch(() => undefined);
        }
        return null;
      }
      try {
        if (floatBuffer && typeof analyser.getFloatTimeDomainData === 'function') {
          analyser.getFloatTimeDomainData(floatBuffer);
          return computeRmsFromTimeDomain(floatBuffer);
        }
        if (byteBuffer && typeof analyser.getByteTimeDomainData === 'function') {
          analyser.getByteTimeDomainData(byteBuffer);
          return computeRmsFromByteTimeDomain(byteBuffer);
        }
      } catch {
        return null;
      }
      return null;
    },
    close: () => {
      if (closed) return;
      closed = true;
      try {
        source?.disconnect();
      } catch {
        // Ignore disconnect errors during cleanup.
      }
      try {
        analyser?.disconnect();
      } catch {
        // Ignore analyser disconnect errors during cleanup.
      }
      try {
        void Promise.resolve(context?.close?.()).catch(() => undefined);
      } catch {
        // Ignore AudioContext close errors during cleanup.
      }
      source = null;
      analyser = null;
      context = null;
    },
  };
}

export function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches === true;
  } catch {
    return false;
  }
}

export type LiveAudioWarningKind = 'muted' | 'ended' | 'silent';

export interface LiveAudioHealthState {
  silentMs: number;
  warning: LiveAudioWarningKind | null;
  dismissedWarning: LiveAudioWarningKind | null;
}

export interface LiveAudioHealthSample {
  phase: 'idle' | 'starting' | 'recording' | 'paused' | 'uploading';
  deltaMs: number;
  trackMuted: boolean;
  trackEnabled: boolean;
  trackEnded: boolean;
  rms: number | null;
  thresholdMs?: number | undefined;
  silenceRmsThreshold?: number | undefined;
}

export interface LiveAudioHealthEvaluation {
  state: LiveAudioHealthState;
  activeWarning: LiveAudioWarningKind | null;
  meterPercent: number | null;
}

export function createInitialLiveAudioHealthState(): LiveAudioHealthState {
  return {
    silentMs: 0,
    warning: null,
    dismissedWarning: null,
  };
}

export function dismissLiveAudioWarning(state: LiveAudioHealthState): LiveAudioHealthState {
  if (state.warning === null) return state;
  return {
    ...state,
    dismissedWarning: state.warning,
  };
}

export function evaluateLiveAudioHealth(
  prev: LiveAudioHealthState,
  sample: LiveAudioHealthSample,
): LiveAudioHealthEvaluation {
  if (sample.phase !== 'recording') {
    const reset = createInitialLiveAudioHealthState();
    return {
      state: reset,
      activeWarning: null,
      meterPercent: sample.phase === 'paused' ? 0 : null,
    };
  }

  const safeDelta =
    typeof sample.deltaMs === 'number' && Number.isFinite(sample.deltaMs) && sample.deltaMs > 0
      ? sample.deltaMs
      : 0;
  const thresholdMs =
    typeof sample.thresholdMs === 'number' && Number.isFinite(sample.thresholdMs) && sample.thresholdMs > 0
      ? sample.thresholdMs
      : SILENCE_WARNING_THRESHOLD_MS;
  const silenceThreshold =
    typeof sample.silenceRmsThreshold === 'number' &&
    Number.isFinite(sample.silenceRmsThreshold) &&
    sample.silenceRmsThreshold >= 0
      ? sample.silenceRmsThreshold
      : SILENCE_RMS_THRESHOLD;

  let nextSilentMs = prev.silentMs;
  let nextWarning: LiveAudioWarningKind | null = null;
  let meterPercent: number | null = sample.rms === null ? null : rmsToMeterPercent(sample.rms);

  if (sample.trackEnded) {
    nextSilentMs = prev.silentMs + safeDelta;
    nextWarning = 'ended';
    meterPercent = 0;
  } else if (sample.trackMuted || !sample.trackEnabled) {
    nextSilentMs = 0;
    nextWarning = 'muted';
    meterPercent = 0;
  } else if (sample.rms === null) {
    nextSilentMs = 0;
    nextWarning = null;
    meterPercent = null;
  } else if (sample.rms >= silenceThreshold) {
    nextSilentMs = 0;
    nextWarning = null;
  } else {
    nextSilentMs = prev.silentMs + safeDelta;
    nextWarning = nextSilentMs >= thresholdMs ? 'silent' : null;
  }

  const nextDismissed =
    nextWarning === null
      ? null
      : prev.dismissedWarning === nextWarning
        ? prev.dismissedWarning
        : null;
  const activeWarning = nextWarning !== null && nextWarning !== nextDismissed ? nextWarning : null;

  return {
    state: {
      silentMs: nextSilentMs,
      warning: nextWarning,
      dismissedWarning: nextDismissed,
    },
    activeWarning,
    meterPercent,
  };
}

export interface StreamAudioTrackStatus {
  hasAudioTrack: boolean;
  trackMuted: boolean;
  trackEnabled: boolean;
  trackEnded: boolean;
}

export function inspectStreamAudioTrack(stream: MediaStream | null | undefined): StreamAudioTrackStatus {
  if (!stream) {
    return { hasAudioTrack: false, trackMuted: false, trackEnabled: true, trackEnded: false };
  }
  let tracks: MediaStreamTrack[];
  try {
    const raw =
      typeof stream.getAudioTracks === 'function'
        ? stream.getAudioTracks()
        : typeof stream.getTracks === 'function'
          ? stream.getTracks().filter((track) => track.kind === 'audio')
          : [];
    tracks = Array.isArray(raw) ? raw : [];
  } catch {
    return { hasAudioTrack: false, trackMuted: false, trackEnabled: true, trackEnded: false };
  }
  if (tracks.length === 0) {
    return { hasAudioTrack: false, trackMuted: false, trackEnabled: true, trackEnded: false };
  }
  const liveTracks = tracks.filter((track) => track.readyState !== 'ended');
  if (liveTracks.length === 0) {
    return { hasAudioTrack: true, trackMuted: true, trackEnabled: false, trackEnded: true };
  }
  const trackEnabled = liveTracks.some((track) => track.enabled !== false);
  const trackMuted = liveTracks.every((track) => track.muted === true);
  return {
    hasAudioTrack: true,
    trackMuted,
    trackEnabled,
    trackEnded: false,
  };
}

export type RecoverableReasonCode =
  | 'mic_lost'
  | 'permission_lost'
  | 'storage_full'
  | 'tab_closed'
  | 'left_screen'
  | 'not_uploaded'
  | 'unknown';

export type RecoverableBadgeTone = 'warning' | 'destructive' | 'secondary';

export interface RecoverableRecordingDescription {
  reasonCode: RecoverableReasonCode;
  reasonLabel: string;
  reasonTone: RecoverableBadgeTone;
  kind: RecordingKind;
  kindLabel: string;
  startedAtText: string | null;
  elapsedMs: number;
}

function classifyRecoverableReason(stopped: RecordingMeta['stopped'] | undefined): {
  code: RecoverableReasonCode;
  tone: RecoverableBadgeTone;
} {
  if (stopped === 'mic_lost') return { code: 'mic_lost', tone: 'warning' };
  if (stopped === 'permission_lost') return { code: 'permission_lost', tone: 'warning' };
  if (stopped === 'storage_full') return { code: 'storage_full', tone: 'destructive' };
  if (stopped === 'user') return { code: 'not_uploaded', tone: 'secondary' };
  if (stopped === 'left_screen') return { code: 'left_screen', tone: 'secondary' };
  if (stopped === 'tab_closed' || stopped === undefined) return { code: 'tab_closed', tone: 'secondary' };
  return { code: 'unknown', tone: 'secondary' };
}

function formatStartedAt(startedAt: unknown, locale: RecordingHealthLocale): string | null {
  if (typeof startedAt !== 'number' || !Number.isFinite(startedAt) || startedAt <= 0) return null;
  const date = new Date(startedAt);
  if (Number.isNaN(date.getTime())) return null;
  try {
    return date.toLocaleString(FORMAT_LOCALE[locale], { dateStyle: 'short', timeStyle: 'short' });
  } catch {
    return null;
  }
}

export interface RecoverableRecordingMetaInput {
  id?: string | undefined;
  stopped?: RecordingMeta['stopped'] | undefined;
  startedAt?: number | undefined;
  elapsedMs?: number | undefined;
  kind?: RecordingKind | undefined;
}

export function describeRecoverableRecording(
  meta: RecoverableRecordingMetaInput,
  locale: string | null | undefined,
): RecoverableRecordingDescription {
  const resolved = resolveRecordingHealthLocale(locale);
  const copy = RECORDING_HEALTH_COPY[resolved];
  const { code, tone } = classifyRecoverableReason(meta.stopped);
  const kind: RecordingKind = meta.kind === 'video' ? 'video' : 'audio';
  const elapsedMs =
    typeof meta.elapsedMs === 'number' && Number.isFinite(meta.elapsedMs) && meta.elapsedMs > 0
      ? meta.elapsedMs
      : 0;
  return {
    reasonCode: code,
    reasonLabel: copy.reasons[code],
    reasonTone: tone,
    kind,
    kindLabel: kind === 'video' ? copy.kindVideo : copy.kindAudio,
    startedAtText: formatStartedAt(meta.startedAt, resolved),
    elapsedMs,
  };
}

export interface RecordingHealthCopy {
  micCheckTitle: string;
  micCheckSubtitle: string;
  micCheckStart: string;
  micCheckStop: string;
  micCheckStarting: string;
  micCheckMeterLabel: string;
  micCheckMeterValue: (percent: number) => string;
  micCheckListening: string;
  micCheckSignalDetected: string;
  micCheckDegraded: string;
  micCheckDeviceLabel: string;
  micCheckDefaultDevice: string;
  micCheckDeniedError: string;
  micCheckUnavailableError: string;
  tabHelperTitle: string;
  tabHelperSummary: string;
  tabHelperIntro: string;
  tabHelperExtensionGuide: string;
  tabHelperSecurityLink: string;
  tabHelperChecklistTitle: string;
  tabHelperChecklist: readonly [string, string, string];
  liveMeterLabel: string;
  liveMeterPaused: string;
  liveMeterActive: string;
  liveMeterValue: (percent: number) => string;
  warningDismiss: string;
  warnings: Record<LiveAudioWarningKind, { title: string; body: string }>;
  reasons: Record<RecoverableReasonCode, string>;
  kindAudio: string;
  kindVideo: string;
  recordedAtPrefix: string;
  recoverableCount: (count: number) => string;
  uploadAll: string;
  uploadingAll: string;
  batchUploadingProgress: (current: number, total: number) => string;
  batchUploadedAll: (total: number) => string;
  batchUploadedPartial: (uploaded: number, total: number, failed: number) => string;
}

export const RECORDING_HEALTH_COPY: Record<RecordingHealthLocale, RecordingHealthCopy> = {
  vi: {
    micCheckTitle: 'Kiểm tra micro trước khi ghi',
    micCheckSubtitle: 'Thử nhanh mức âm thanh và chọn đúng micro trước khi bắt đầu cuộc họp.',
    micCheckStart: 'Kiểm tra micro',
    micCheckStop: 'Dừng kiểm tra',
    micCheckStarting: 'Đang mở micro...',
    micCheckMeterLabel: 'Mức âm thanh micro kiểm tra',
    micCheckMeterValue: (percent) => `Mức âm thanh ${percent}%`,
    micCheckListening: 'Hãy nói thử vài từ để kiểm tra vạch âm thanh.',
    micCheckSignalDetected: 'Micro đang nhận tín hiệu rõ ràng.',
    micCheckDegraded: 'Micro đang mở (trình duyệt này không hỗ trợ hiển thị sóng âm trực tiếp).',
    micCheckDeviceLabel: 'Chọn micro',
    micCheckDefaultDevice: 'Micro mặc định của hệ thống',
    micCheckDeniedError: 'Chưa truy cập được micro. Hãy kiểm tra quyền micro của trình duyệt rồi thử lại.',
    micCheckUnavailableError: 'Trình duyệt này không hỗ trợ kiểm tra micro trực tiếp.',
    tabHelperTitle: 'Ghi cuộc họp Google Meet / Zoom / Teams hay bị mất tiếng?',
    tabHelperSummary: 'Hướng dẫn ghi âm cuộc gọi trực tuyến và kiểm tra nhanh micro',
    tabHelperIntro:
      'Ghi trực tiếp trên trình duyệt chỉ thu âm từ micro của bạn. Nếu bạn đeo tai nghe, giọng người ở đầu dây bên kia trong Google Meet, Zoom hoặc Microsoft Teams sẽ không vào micro.',
    tabHelperExtensionGuide:
      'Để ghi đầy đủ hai chiều rõ tiếng, hãy dùng Ludy Chrome Extension hoặc ứng dụng Ludy Desktop trong phần Thiết bị đã kết nối.',
    tabHelperSecurityLink: 'Mở Thiết bị đã kết nối (Extension / Desktop)',
    tabHelperChecklistTitle: 'Kiểm tra nhanh 3 bước nếu không có tiếng:',
    tabHelperChecklist: [
      'Nhấn biểu tượng ổ khóa hoặc cài đặt trên thanh địa chỉ trình duyệt và cho phép quyền Micro.',
      'Kiểm tra nút tắt tiếng trên tai nghe hoặc cài đặt âm thanh đầu vào (Input) của máy tính.',
      'Với cuộc gọi trực tuyến qua tai nghe, ưu tiên dùng Ludy Chrome Extension hoặc Ludy Desktop.',
    ],
    liveMeterLabel: 'Mức âm thanh micro đang ghi',
    liveMeterPaused: 'Tạm dừng',
    liveMeterActive: 'Micro đang thu',
    liveMeterValue: (percent) => `Mức micro ${percent}%`,
    warningDismiss: 'Đã hiểu',
    warnings: {
      muted: {
        title: 'Micro đang bị tắt tiếng',
        body: 'Bản ghi vẫn đang chạy nhưng không nhận được âm thanh. Hãy bật lại micro hoặc công tắc trên tai nghe.',
      },
      ended: {
        title: 'Tín hiệu micro bị ngắt',
        body: 'Thiết bị micro vừa bị rút hoặc mất kết nối. Hãy kiểm tra lại micro ngay.',
      },
      silent: {
        title: 'Không nghe thấy tín hiệu âm thanh trong 15 giây qua',
        body: 'Bản ghi vẫn tiếp tục. Hãy kiểm tra xem bạn có chọn đúng micro hoặc đang tắt tiếng không.',
      },
    },
    reasons: {
      mic_lost: 'Mất micro',
      permission_lost: 'Mất quyền micro',
      storage_full: 'Bộ nhớ đầy',
      tab_closed: 'Tab bị đóng đột ngột',
      left_screen: 'Rời màn hình ghi',
      not_uploaded: 'Chưa tải lên',
      unknown: 'Dừng ngoài ý muốn',
    },
    kindAudio: 'Âm thanh',
    kindVideo: 'Video',
    recordedAtPrefix: 'Ghi lúc',
    recoverableCount: (count) => `${count} bản ghi`,
    uploadAll: 'Tải lên tất cả',
    uploadingAll: 'Đang tải lên...',
    batchUploadingProgress: (current, total) => `Đang tải lên bản ghi ${current}/${total}...`,
    batchUploadedAll: (total) => `Đã tải lên xong ${total}/${total} bản ghi.`,
    batchUploadedPartial: (uploaded, total, failed) =>
      `Đã tải lên ${uploaded}/${total} bản ghi (${failed} bản ghi chưa tải được).`,
  },
  en: {
    micCheckTitle: 'Test microphone before recording',
    micCheckSubtitle: 'Check your input level and pick the right microphone before the meeting starts.',
    micCheckStart: 'Test microphone',
    micCheckStop: 'Stop test',
    micCheckStarting: 'Opening microphone...',
    micCheckMeterLabel: 'Test microphone input level',
    micCheckMeterValue: (percent) => `Audio level ${percent}%`,
    micCheckListening: 'Say a few words to verify the level meter moves.',
    micCheckSignalDetected: 'Microphone signal detected clearly.',
    micCheckDegraded: 'Microphone is open (live level metering is unavailable in this browser).',
    micCheckDeviceLabel: 'Microphone',
    micCheckDefaultDevice: 'System default microphone',
    micCheckDeniedError: 'Could not access the microphone. Check browser mic permission and try again.',
    micCheckUnavailableError: 'This browser does not support live microphone testing.',
    tabHelperTitle: 'Recording Google Meet / Zoom / Teams or missing audio?',
    tabHelperSummary: 'Guide for online-call audio capture and quick mic troubleshooting',
    tabHelperIntro:
      'Browser recording captures your microphone only. When wearing headphones, remote voices in Google Meet, Zoom, or Microsoft Teams are not captured by the browser microphone.',
    tabHelperExtensionGuide:
      'To capture both sides of online calls cleanly, connect Ludy Chrome Extension or Ludy Desktop in Connected Devices.',
    tabHelperSecurityLink: 'Open Connected Devices (Extension / Desktop)',
    tabHelperChecklistTitle: '3-step microphone and headset checklist:',
    tabHelperChecklist: [
      'Click the site settings icon in the browser address bar and allow Microphone access.',
      'Check your headset hardware mute switch and operating system audio input device.',
      'For online calls with headphones, use Ludy Chrome Extension or Ludy Desktop.',
    ],
    liveMeterLabel: 'Live recording microphone level',
    liveMeterPaused: 'Paused',
    liveMeterActive: 'Mic active',
    liveMeterValue: (percent) => `Mic level ${percent}%`,
    warningDismiss: 'Dismiss',
    warnings: {
      muted: {
        title: 'Microphone is muted',
        body: 'Recording is still running, but no audio is coming through. Unmute your mic or headset switch.',
      },
      ended: {
        title: 'Microphone disconnected',
        body: 'Your microphone track ended unexpectedly. Check your headset or input connection.',
      },
      silent: {
        title: 'No audio detected for the last 15 seconds',
        body: 'Recording is still running. Check that the right microphone is selected and unmuted.',
      },
    },
    reasons: {
      mic_lost: 'Mic lost',
      permission_lost: 'Mic permission lost',
      storage_full: 'Storage full',
      tab_closed: 'Tab closed unexpectedly',
      left_screen: 'Left recording screen',
      not_uploaded: 'Not uploaded yet',
      unknown: 'Stopped unexpectedly',
    },
    kindAudio: 'Audio',
    kindVideo: 'Video',
    recordedAtPrefix: 'Recorded',
    recoverableCount: (count) => (count === 1 ? '1 recording' : `${count} recordings`),
    uploadAll: 'Upload all',
    uploadingAll: 'Uploading...',
    batchUploadingProgress: (current, total) => `Uploading recording ${current}/${total}...`,
    batchUploadedAll: (total) => `Uploaded all ${total}/${total} recordings.`,
    batchUploadedPartial: (uploaded, total, failed) =>
      `Uploaded ${uploaded}/${total} recordings (${failed} still pending).`,
  },
};
