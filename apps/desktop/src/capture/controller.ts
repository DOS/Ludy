// SPDX-License-Identifier: AGPL-3.0-only
// Orchestrates desktop meeting capture (ADR-0055 slice 3, #4516): pre-checks devices/WASAPI process loopback, confirms
// consent + creates the server meeting (POST /api/rpc/meetings/create) BEFORE recording or storing any audio piece,
// drives 30 s captureHeartbeat, 15 s live-notes chunks, silent-track warnings within seconds, final media upload, and recovery cleanup.
import { randomUUID } from 'node:crypto';
import type { FetchLike } from '../exchange.ts';
import type { CaptureTrayState } from '../tray-model.ts';
import {
  createDesktopMeeting,
  CAPTURE_EVENT_NOT_NEAR,
  DesktopApiError,
  detachCaptureEvent,
  fetchCaptureSuggest,
  parseCaptureHeld,
  sendCaptureHeartbeat,
  sendDesktopLiveChunk,
  sendDesktopRecordingStopped,
  uploadDesktopMedia,
  type AgendaEvent,
  type ConsentMethod,
} from '../server-api.ts';
import {
  consentBlocker,
  formatCaptureAlreadyRunning,
  RECORDING_NOTICE,
  type RecordingNoticeLanguage,
} from './consent.ts';
import {
  CAPTURE_CANCELLED,
  CaptureCancelledError,
  PROCESS_LOOPBACK_UNSUPPORTED,
  ProcessLoopbackUnsupportedError,
  type CaptureModule,
  type CapturePiece,
  type CaptureSource,
} from './interface.ts';
import { createDesktopLiveSender, type LocalRecordingStore, type RecordingMeta } from './live-sender.ts';
import { sanitizePastedJoinUrl, type OfferedWindow } from './windows.ts';

export const DESKTOP_HEARTBEAT_INTERVAL_MS = 30_000;

export interface CaptureDraft {
  title: string;
  consentMethod: string;
  consentAgreed: boolean;
  noticeLanguage: RecordingNoticeLanguage;
  liveNotes: boolean;
  targetPid?: number;
  source: CaptureSource;
  agendaId?: string;
  joinUrl?: string;
  allowSystemFallback?: boolean;
}

export interface CaptureSessionInfo {
  ludyUrl: string;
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

export interface ConsentWindowViewState {
  busy: boolean;
  error: string | null;
  systemFallbackRequired: boolean;
  windows: readonly OfferedWindow[];
  agendaEnabled: boolean;
  agendaEvents: readonly AgendaEvent[];
  /** The one event the window may ASK about (never attached without the person's answer), else null. */
  suggestedEventId: string | null;
  /** True once: the window drops its drop-down choice (the server refused the event). */
  clearEventSelection: boolean;
  noticeVersion: string;
  noticeText: { vi: string; en: string };
}

export interface PillViewState {
  meetingId: string;
  title: string;
  elapsedMs: number;
  warning: string | null;
  /** Title of the calendar event attached at start (the person chose or confirmed it), else null. */
  eventTitle: string | null;
  /** True after the person took the event off this capture; the capture keeps recording. */
  eventDetached: boolean;
}

export interface AgendaSuggestionView {
  events: AgendaEvent[];
  suggestedId: string | null;
}

/** Pill window height: base bar, plus the calendar event row, plus the warning line. */
export function pillWindowHeight(state: Pick<PillViewState, 'warning' | 'eventTitle'>): number {
  return 68 + (state.eventTitle ? 56 : 0) + (state.warning ? 44 : 0);
}

export interface CaptureControllerDeps {
  capture: CaptureModule;
  recordingStore: LocalRecordingStore;
  fetch: FetchLike;
  listWindows(): Promise<OfferedWindow[]>;
  getSession(): CaptureSessionInfo | null;
  onTrayState(patch: Partial<CaptureTrayState>): void;
  ui: CaptureUIHost;
  now?: () => number;
  setInterval?: (cb: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  log?: (message: string) => void;
}

const SILENT_WARNING_TEXT: Record<'silent-loopback' | 'silent-mic', string> = {
  'silent-loopback': 'Không nghe thấy âm thanh từ ứng dụng họp (kiểm tra loa/ứng dụng hoặc quyền ghi âm hệ thống).',
  'silent-mic': 'Micro đang im lặng hoặc chưa bật; bản ghi chỉ có âm thanh cuộc họp.',
};

export const EVENT_NOT_NEAR_MESSAGE = 'Sự kiện lịch này không còn gần giờ họp. Hãy chọn lại hoặc bỏ chọn sự kiện.';
const DEFAULT_EVENT_TITLE = 'Sự kiện lịch';
const META_WRITE_TRIES = 3;
const META_WRITE_RETRY_MS = 100;
const RECOVERY_WARNING_TEXT = 'Không lưu được thông tin khôi phục: nếu ứng dụng bị ngắt, bản ghi này có thể không tải lên lại được.';

const BLOCKER_MESSAGES: Record<'title' | 'consentMethod' | 'consentAgreed', string> = {
  title: 'Vui lòng nhập tên cuộc họp trước khi ghi.',
  consentMethod: 'Vui lòng chọn cách bạn đã báo cho người tham gia.',
  consentAgreed: 'Bạn cần xác nhận đã thông báo và người tham gia đồng ý ghi âm.',
};

export interface CaptureStartOutcome {
  ok: boolean;
  error?: string;
  systemFallbackRequired?: boolean;
  meetingId?: string;
}

export function createCaptureController(deps: CaptureControllerDeps) {
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setInterval ?? ((cb: () => void, ms: number) => setInterval(cb, ms));
  const clearTimer = deps.clearInterval ?? ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>));
  const log = deps.log ?? (() => undefined);

  let phase: CaptureTrayState['phase'] = 'idle';
  let pendingStart: { controller: AbortController; cancelled: boolean } | null = null;
  let activeStartCleanup: Promise<void> | null = null;
  let windows: OfferedWindow[] = [];
  let agendaEvents: AgendaEvent[] = [];
  let suggestedEventId: string | null = null;
  let active: {
    recordingId: string;
    meetingId: string;
    title: string;
    session: CaptureSessionInfo;
    startedAt: number;
    mimeType: string;
    hasChunks: boolean;
    liveSender: ReturnType<typeof createDesktopLiveSender> | null;
    heartbeatTimer: unknown;
    elapsedTimer: unknown;
    warning: string | null;
    eventTitle: string | null;
    eventDetached: boolean;
    stopPromise: Promise<void> | null;
    pumpPromise: Promise<void> | null;
    stopReason: 'user' | 'mic_lost' | 'storage_full' | 'unknown';
  } | null = null;

  const currentView = (overrides: Partial<ConsentWindowViewState> = {}): ConsentWindowViewState => {
    const sess = deps.getSession();
    return {
      busy: phase === 'preparing',
      error: null,
      systemFallbackRequired: false,
      windows,
      agendaEnabled: Boolean(sess?.agendaEnabled),
      agendaEvents,
      suggestedEventId,
      clearEventSelection: false,
      noticeVersion: RECORDING_NOTICE.version,
      noticeText: RECORDING_NOTICE.text,
      ...overrides,
    };
  };

  async function refreshWindows(): Promise<OfferedWindow[]> {
    windows = await deps.listWindows().catch(() => []);
    const primary = windows[0] ?? null;
    deps.onTrayState({ detectedApp: primary?.appName ?? null });
    return windows;
  }

  async function refreshAgenda(): Promise<AgendaSuggestionView> {
    const sess = deps.getSession();
    if (!sess || !sess.agendaEnabled) {
      agendaEvents = [];
      suggestedEventId = null;
      return { events: [], suggestedId: null };
    }
    const res = await fetchCaptureSuggest(deps.fetch, sess.ludyUrl, sess.token).catch(() => null);
    agendaEvents = res?.enabled ? res.events : [];
    suggestedEventId = res?.enabled ? res.suggestedId : null;
    return { events: agendaEvents, suggestedId: suggestedEventId };
  }

  const pillView = (run: NonNullable<typeof active>, elapsedMs: number): PillViewState => ({
    meetingId: run.meetingId,
    title: run.title,
    elapsedMs,
    warning: run.warning,
    eventTitle: run.eventTitle,
    eventDetached: run.eventDetached,
  });

  async function openConsent(): Promise<ConsentWindowViewState> {
    if (phase === 'idle') phase = 'consent';
    await Promise.all([refreshWindows(), refreshAgenda()]);
    const view = currentView();
    deps.ui.updateConsentState(view);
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
    const stopReason = run.stopReason !== 'user' ? run.stopReason : null;
    await saveMeta(run.recordingId, recordingMeta({ meetingId: run.meetingId, session: run.session, startedAtMs: run.startedAt, mimeType: run.mimeType, pending: { lengthSeconds, stopReason } }));
    // The tray says how many recordings wait on this computer.
    const waiting = await deps.recordingStore.list().catch(() => []);
    deps.onTrayState({ pendingRecordings: waiting.length });
  }

  async function startCapture(draft: CaptureDraft): Promise<CaptureStartOutcome> {
    if (phase === 'recording' || phase === 'preparing' || phase === 'uploading') {
      return { ok: false, error: 'Đang có một cuộc họp khác đang ghi hoặc đang tải lên.' };
    }
    const session = deps.getSession();
    if (!session || !session.meetingsEnabled) {
      return { ok: false, error: 'Tài khoản hoặc máy chủ chưa bật ghi âm từ Ludy Desktop.' };
    }
    const blocker = consentBlocker({ title: draft.title, consentMethod: draft.consentMethod, consentAgreed: draft.consentAgreed });
    if (blocker) {
      const error = BLOCKER_MESSAGES[blocker];
      deps.ui.updateConsentState(currentView({ error }));
      return { ok: false, error };
    }

    phase = 'preparing';
    const startAttempt = { controller: new AbortController(), cancelled: false };
    pendingStart = startAttempt;
    deps.onTrayState({ phase: 'preparing', warning: null });
    deps.ui.updateConsentState(currentView({ busy: true }));

    const prevCleanup = activeStartCleanup;
    let releaseStartDone!: () => void;
    const startDone = new Promise<void>((resolve) => {
      releaseStartDone = resolve;
    });
    activeStartCleanup = startDone;

    const recordingId = randomUUID();
    const joinUrl = sanitizePastedJoinUrl(draft.joinUrl);
    const liveQueue = createDesktopLiveSender({
      send: async (piece) => {
        // Server enforces meeting existence & consent record before storing any chunk.
        if (!active) return;
        await sendDesktopLiveChunk(deps.fetch, session.ludyUrl, session.token, {
          meetingId: active.meetingId,
          seq: piece.seq,
          lengthSeconds: piece.lengthSeconds,
          bytes: piece.bytes,
          mimeType: piece.mimeType,
        });
      },
    });

    const startedCapture = { open: false };
    let initialWarning: string | null = null;
    const pendingLiveChunks: Array<{ bytes: Uint8Array; mimeType: string; durationMs: number }> = [];
    try {
      if (prevCleanup) {
        await prevCleanup;
      }
      if (startAttempt.cancelled || startAttempt.controller.signal.aborted) {
        throw new CaptureCancelledError();
      }
      await deps.recordingStore.prepareDir(recordingId);
      if (startAttempt.cancelled || startAttempt.controller.signal.aborted) {
        throw new CaptureCancelledError();
      }
      // Step 1: Probe / open capture device FIRST (without writing or sending any audio). If Win10 < build 20348 does not
      // support per-app loopback and allowSystemFallback is not explicitly ticked, fail here cleanly before creating a meeting.
      await deps.capture.start(draft.source, joinUrl ?? draft.agendaId ?? '', {
        ...(draft.targetPid !== undefined ? { targetPid: draft.targetPid } : {}),
        ...(draft.allowSystemFallback ? { allowSystemFallback: true } : {}),
        signal: startAttempt.controller.signal,
        onLiveChunk(piece) {
          if (!draft.liveNotes) return;
          if (active) liveQueue.push(piece.bytes, piece.mimeType, piece.durationMs);
          else if (pendingLiveChunks.length < 4) pendingLiveChunks.push(piece);
        },
        onSilentAlert(kind) {
          if (!active) return;
          const warning = SILENT_WARNING_TEXT[kind];
          active.warning = warning;
          deps.onTrayState({ warning });
          deps.ui.updatePill(pillView(active, now() - active.startedAt));
        },
        onMicMissing() {
          const warning = SILENT_WARNING_TEXT['silent-mic'];
          if (!active) {
            initialWarning = warning;
            return;
          }
          active.warning = warning;
          deps.onTrayState({ warning });
          deps.ui.updatePill(pillView(active, now() - active.startedAt));
        },
        onUnexpectedEnd(reason) {
          if (active && phase === 'recording') {
            active.stopReason = reason === 'device_lost' ? 'mic_lost' : 'unknown';
            void stopCapture(active.stopReason);
          }
        },
      });
      startedCapture.open = true;
      if (startAttempt.cancelled || startAttempt.controller.signal.aborted) {
        throw new CaptureCancelledError();
      }

      // Step 2: Create the server meeting with the confirmed consent record BEFORE recording/storing/sending any audio.
      const created = await createDesktopMeeting(
        deps.fetch,
        session.ludyUrl,
        session.token,
        {
          title: draft.title.trim(),
          consentMethod: draft.consentMethod as ConsentMethod,
          consentNoticeVersion: RECORDING_NOTICE.version,
          liveNotes: draft.liveNotes,
          ...(draft.agendaId ? { agendaId: draft.agendaId } : {}),
          ...(joinUrl ? { joinUrl } : {}),
        },
        { signal: startAttempt.controller.signal },
      );
      if (startAttempt.cancelled || startAttempt.controller.signal.aborted) {
        throw new CaptureCancelledError();
      }
      if (pendingStart === startAttempt) pendingStart = null;

      const startedAt = now();
      const title = draft.title.trim();
      const heartbeatTimer = setTimer(() => {
        if (!active) return;
        void sendCaptureHeartbeat(deps.fetch, active.session.ludyUrl, active.session.token, { meetingId: active.meetingId }).catch(() => undefined);
      }, DESKTOP_HEARTBEAT_INTERVAL_MS);
      const elapsedTimer = setTimer(() => {
        if (!active) return;
        const elapsedMs = now() - active.startedAt;
        deps.onTrayState({ elapsedMs });
        deps.ui.updatePill(pillView(active, elapsedMs));
      }, 1000);

      // Beside the pieces: what a later sweep needs to send them to the same meeting as the same account, or to delete them (#5860).
      const metaSaved = await saveMeta(recordingId, recordingMeta({ meetingId: created.meetingId, session, startedAtMs: startedAt, mimeType: 'audio/webm' }));
      // Not saved: the recording goes on, and the member is told it could not be recovered if the app is cut short (the warning of the pill and the tray).
      if (!metaSaved && deps.recordingStore.keepsOnDisk(recordingId)) initialWarning ??= RECOVERY_WARNING_TEXT;

      active = {
        recordingId,
        meetingId: created.meetingId,
        title,
        session,
        startedAt,
        mimeType: 'audio/webm',
        hasChunks: false,
        liveSender: draft.liveNotes ? liveQueue : null,
        heartbeatTimer,
        elapsedTimer,
        warning: initialWarning,
        // Only an event the person chose or confirmed was sent as agendaId; the window never sends a bare suggestion.
        eventTitle: draft.agendaId ? (agendaEvents.find((e) => e.id === draft.agendaId)?.title ?? DEFAULT_EVENT_TITLE) : null,
        eventDetached: false,
        stopPromise: null,
        pumpPromise: null,
        stopReason: 'user',
      };

      active.pumpPromise = pumpPieces(active);
      for (const buffered of pendingLiveChunks.splice(0)) {
        liveQueue.push(buffered.bytes, buffered.mimeType, buffered.durationMs);
      }
      phase = 'recording';
      deps.onTrayState({ phase: 'recording', meetingTitle: title, elapsedMs: 0, warning: initialWarning });
      deps.ui.closeConsent();
      deps.ui.showPill(pillView(active, 0));
      return { ok: true, meetingId: created.meetingId };
    } catch (error) {
      if (startedCapture.open) {
        await deps.capture.stop().catch(() => undefined);
      }
      await deps.recordingStore.remove(recordingId).catch(() => undefined);
      if (pendingStart === startAttempt) pendingStart = null;
      if (
        startAttempt.cancelled ||
        (error as { code?: unknown })?.code === CAPTURE_CANCELLED ||
        activeStartCleanup !== startDone
      ) {
        return { ok: false, error: 'Đã hủy ghi cuộc họp.' };
      }
      phase = 'consent';
      deps.onTrayState({ phase: 'consent', meetingTitle: null, elapsedMs: 0, warning: null });

      if ((error as { code?: unknown })?.code === PROCESS_LOOPBACK_UNSUPPORTED) {
        const custom = error instanceof ProcessLoopbackUnsupportedError ? error.messages : undefined;
        const canFallback = error instanceof ProcessLoopbackUnsupportedError ? error.systemFallbackAvailable : true;
        const msg = custom
          ? custom[draft.noticeLanguage]
          : draft.noticeLanguage === 'en'
            ? 'This Windows version does not support per-app audio loopback (requires Windows 10 build 20348+ or Windows 11). Tick confirmation below only if you agree to capture whole-system audio instead.'
            : 'Phiên bản Windows này chưa hỗ trợ tách âm thanh riêng từng ứng dụng (cần Windows 10 build 20348+ hoặc Windows 11). Chỉ đánh dấu xác nhận bên dưới nếu bạn đồng ý ghi toàn bộ âm thanh máy.';
        deps.ui.updateConsentState(currentView({ busy: false, error: msg, systemFallbackRequired: canFallback }));
        return { ok: false, error: msg, systemFallbackRequired: canFallback };
      }

      if (error instanceof DesktopApiError && error.code === CAPTURE_EVENT_NOT_NEAR) {
        // The server created no meeting. Reload the events and make the person choose again (never retry by itself).
        await refreshAgenda();
        deps.ui.updateConsentState(currentView({ busy: false, error: EVENT_NOT_NEAR_MESSAGE, clearEventSelection: true }));
        return { ok: false, error: EVENT_NOT_NEAR_MESSAGE };
      }

      if (error instanceof DesktopApiError && error.code === 'CAPTURE_ALREADY_RUNNING') {
        const msg = formatCaptureAlreadyRunning(parseCaptureHeld(error.details), draft.noticeLanguage);
        deps.ui.updateConsentState(currentView({ busy: false, error: msg }));
        return { ok: false, error: msg };
      }

      const msg = error instanceof Error ? error.message : 'Không thể bắt đầu ghi cuộc họp';
      deps.ui.updateConsentState(currentView({ busy: false, error: msg }));
      return { ok: false, error: msg };
    } finally {
      if (pendingStart === startAttempt) pendingStart = null;
      if (activeStartCleanup === startDone) activeStartCleanup = null;
      releaseStartDone();
    }
  }

  async function detachEvent(): Promise<{ ok: boolean }> {
    const run = active;
    if (!run || run.eventTitle === null || phase !== 'recording') return { ok: false };
    if (run.eventDetached) return { ok: true };
    const detached = await detachCaptureEvent(deps.fetch, run.session.ludyUrl, run.session.token, { meetingId: run.meetingId }).catch(() => false);
    if (!detached) return { ok: false };
    run.eventDetached = true;
    if (active === run) deps.ui.updatePill(pillView(run, now() - run.startedAt));
    return { ok: true };
  }

  async function pumpPieces(run: NonNullable<typeof active>): Promise<void> {
    try {
      for await (const piece of deps.capture.pieces as AsyncIterable<CapturePiece>) {
        if (piece.data.byteLength === 0) continue;
        run.mimeType = piece.mimeType || run.mimeType;
        try {
          await deps.recordingStore.appendChunk(run.recordingId, piece.sequence, piece.data);
          run.hasChunks = true;
        } catch {
          run.stopReason = 'storage_full';
          log('local recording store write failed (storage full)');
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
    run.stopReason = reason;
    run.stopPromise = (async () => {
      clearTimer(run.heartbeatTimer);
      clearTimer(run.elapsedTimer);
      phase = 'uploading';
      deps.onTrayState({ phase: 'uploading', warning: null });
      deps.ui.hidePill();

      // Free the call capture lock at once; do not wait for upload.
      void sendCaptureHeartbeat(deps.fetch, run.session.ludyUrl, run.session.token, { meetingId: run.meetingId, end: true }).catch(() => undefined);

      await deps.capture.stop().catch(() => undefined);
      await run.pumpPromise?.catch(() => undefined);
      if (run.liveSender) await run.liveSender.finish().catch(() => undefined);

      const elapsedSeconds = Math.min(24 * 3600, Math.max(1, Math.round((now() - run.startedAt) / 1000)));
      // A copy that cannot be read (a piece that does not open, a key store that no longer unwraps the key) is not an empty one: it is kept, never deleted as if nothing had been recorded (#5861).
      let unreadable = false;
      const assembled = await deps.recordingStore.assemble(run.recordingId).catch(() => {
        unreadable = true;
        return new Uint8Array(0);
      });

      if (unreadable) {
        log('local recording could not be read, kept');
        await keepPending(run, elapsedSeconds);
        await sendDesktopRecordingStopped(deps.fetch, run.session.ludyUrl, run.session.token, {
          meetingId: run.meetingId,
          ...(run.stopReason !== 'user' ? { reason: run.stopReason } : {}),
          lengthSeconds: elapsedSeconds,
        }).catch(() => undefined);
      } else if (assembled.byteLength === 0) {
        await deps.recordingStore.remove(run.recordingId).catch(() => undefined);
        await sendDesktopRecordingStopped(deps.fetch, run.session.ludyUrl, run.session.token, {
          meetingId: run.meetingId,
          ...(run.stopReason !== 'user' ? { reason: run.stopReason } : {}),
          lengthSeconds: 0,
        }).catch(() => undefined);
      } else {
        try {
          await uploadDesktopMedia(deps.fetch, run.session.ludyUrl, run.session.token, {
            meetingId: run.meetingId,
            bytes: assembled,
            mimeType: run.mimeType,
            lengthSeconds: elapsedSeconds,
            uploads: run.session.uploads,
            ...(run.stopReason !== 'user' ? { stopReason: run.stopReason } : {}),
          });
          await deps.recordingStore.remove(run.recordingId).catch(() => undefined);
        } catch (error) {
          if (deps.recordingStore.keepsOnDisk(run.recordingId)) {
            log(`upload failed, local recording kept for retry: ${error instanceof Error ? error.message : 'unknown'}`);
            await keepPending(run, elapsedSeconds);
          } else {
            // Held in memory only (no OS key store): nothing could send it again later, and it must not sit in memory until the app quits. It is wiped and released.
            log(`upload failed, recording held in memory only was released: ${error instanceof Error ? error.message : 'unknown'}`);
            await deps.recordingStore.remove(run.recordingId).catch(() => undefined);
          }
          await sendDesktopRecordingStopped(deps.fetch, run.session.ludyUrl, run.session.token, {
            meetingId: run.meetingId,
            ...(run.stopReason !== 'user' ? { reason: run.stopReason } : {}),
            lengthSeconds: elapsedSeconds,
          }).catch(() => undefined);
        }
      }

      // The decrypted copy made to upload is wiped, where the runtime lets it be (a Buffer; the upload keeps its own copy for the request).
      assembled.fill(0);
      active = null;
      phase = 'idle';
      deps.onTrayState({ phase: 'idle', meetingTitle: null, elapsedMs: 0, warning: null });
    })();
    return run.stopPromise;
  }

  return {
    phase: () => phase,
    activeMeetingId: () => active?.meetingId ?? null,
    refreshWindows,
    refreshAgenda,
    openConsent,
    startCapture,
    stopCapture,
    detachEvent,
    cancelConsent() {
      if (phase === 'preparing' && pendingStart) {
        pendingStart.cancelled = true;
        pendingStart.controller.abort();
        pendingStart = null;
      }
      if (phase === 'consent' || phase === 'preparing') {
        phase = 'idle';
        deps.onTrayState({ phase: 'idle', meetingTitle: null, elapsedMs: 0, warning: null });
      }
      deps.ui.closeConsent();
    },
  };
}
