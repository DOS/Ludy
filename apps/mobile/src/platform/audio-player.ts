// SPDX-License-Identifier: AGPL-3.0-only
// Platform port for mobile meeting audio playback over authenticated HTTP range streaming via Expo SDK 58 expo-audio (issue #4889, Slice 3g).
// Streams `GET /api/meetings/:id/audio` with Bearer + `x-ludy-org` headers (`cache-control: private, no-store`), never persists tokens or audio in shared caches,
// and disposes players / cleans up any optional temp sources on unmount, meeting switch, org switch, lock, and sign-out.

import {
  isMfaRequired,
  isOrgAccessRevoked,
  isStepUpRequired,
  isUnauthenticated,
  requestHeaders,
} from '@ludy/client';
import { normalizeServerUrl } from '../config.ts';

export const MEETING_PLAYBACK_RATES = [1, 1.25, 1.5, 2] as const;
export type MeetingPlaybackRate = (typeof MEETING_PLAYBACK_RATES)[number];
export const DEFAULT_PLAYBACK_RATE: MeetingPlaybackRate = 1;
export const AUDIO_SKIP_SECONDS = 15;
export const AUDIO_UPDATE_INTERVAL_MS = 250;

export type MeetingAudioStatus = 'idle' | 'loading' | 'ready' | 'playing' | 'paused' | 'error';

export type MeetingAudioErrorReason =
  | 'offline'
  | 'unavailable'
  | 'audio-expired'
  | 'meeting-not-found'
  | 'module-disabled'
  | 'auth'
  | 'kernel-step-up'
  | 'rate-limited'
  | 'playback-error';

export interface MeetingAudioSnapshot {
  status: MeetingAudioStatus;
  meetingId: string | null;
  currentSeconds: number;
  durationSeconds: number;
  rate: MeetingPlaybackRate;
  isBuffering: boolean;
  didJustFinish: boolean;
  errorReason: MeetingAudioErrorReason | null;
  retryAfterSeconds: number | null;
}

export interface MeetingAudioScope {
  serverUrl: string;
  orgSlug: string | null;
  meetingId: string;
}

export interface MeetingAudioLoadTarget extends MeetingAudioScope {
  durationHintSeconds?: number | null;
}

export interface MeetingAudioPlayOptions {
  target: MeetingAudioLoadTarget;
  startAtSeconds?: number;
  autoplay?: boolean;
}

export type MeetingAudioActionResult =
  | { ok: true }
  | { ok: false; reason: MeetingAudioErrorReason; retryAfterSeconds?: number | null };

export interface MeetingAudioPlayerPort {
  snapshot(): MeetingAudioSnapshot;
  subscribe(listener: () => void): () => void;
  load(target: MeetingAudioLoadTarget): Promise<MeetingAudioActionResult>;
  play(options?: MeetingAudioPlayOptions): Promise<MeetingAudioActionResult>;
  pause(): void;
  togglePlayPause(target?: MeetingAudioLoadTarget): Promise<MeetingAudioActionResult>;
  seekTo(seconds: number, target?: MeetingAudioLoadTarget): Promise<MeetingAudioActionResult>;
  seekAndPlay(seconds: number, target?: MeetingAudioLoadTarget): Promise<MeetingAudioActionResult>;
  skipBy(deltaSeconds: number, target?: MeetingAudioLoadTarget): Promise<MeetingAudioActionResult>;
  setRate(rate: MeetingPlaybackRate): void;
  cycleRate(): MeetingPlaybackRate;
  dispose(onlyIfScope?: MeetingAudioScope): Promise<void>;
}

export interface ExpoAudioPlayerStatusLike {
  currentTime?: number;
  duration?: number;
  playing?: boolean;
  didJustFinish?: boolean;
  isBuffering?: boolean;
  readonly isLoaded?: boolean;
  playbackRate?: number;
  error?: string | null;
}

export interface ExpoAudioPlayerSubscriptionLike {
  remove(): void;
}

export interface ExpoAudioPlayerInstance {
  currentTime?: number;
  duration?: number;
  playing?: boolean;
  readonly isLoaded?: boolean;
  isBuffering?: boolean;
  playbackRate?: number;
  play(): void;
  pause(): void;
  seekTo(seconds: number): Promise<void>;
  setPlaybackRate(rate: number, pitchCorrectionQuality?: 'low' | 'medium' | 'high'): void;
  addListener(
    eventName: 'playbackStatusUpdate',
    listener: (status: ExpoAudioPlayerStatusLike) => void,
  ): ExpoAudioPlayerSubscriptionLike;
  remove?(): void;
  release?(): void;
}

export interface ExpoAudioPlaybackSource {
  uri: string;
  headers?: Record<string, string>;
}

export interface ExpoAudioPlaybackModuleLike {
  createAudioPlayer?(
    source?: ExpoAudioPlaybackSource | string | null,
    options?: {
      updateInterval?: number;
      downloadFirst?: boolean;
      keepAudioSessionActive?: boolean;
    },
  ): ExpoAudioPlayerInstance;
  setAudioModeAsync?(mode: {
    allowsRecording?: boolean;
    playsInSilentMode?: boolean;
    shouldPlayInBackground?: boolean;
    interruptionMode?: string;
  }): Promise<void>;
}

export type ExpoAudioPlaybackLoader = () => Promise<ExpoAudioPlaybackModuleLike | null>;

export interface PreparedAudioSource {
  source: ExpoAudioPlaybackSource;
  isTempFile?: boolean;
}

export interface MeetingAudioPlayerDeps {
  loadModule?: ExpoAudioPlaybackLoader;
  fetchFn?: typeof fetch;
  getAccessToken: () => Promise<string | null>;
  isActive?: (scope: { serverUrl: string; orgSlug: string | null; meetingId: string }) => boolean;
  isOffline?: () => boolean;
  isRecordingActive?: () => boolean;
  onKernelError?: (error: unknown) => void;
  prepareSource?: (input: {
    url: string;
    headers: Record<string, string>;
    signal: AbortSignal;
  }) => Promise<PreparedAudioSource>;
  deleteTempFile?: (uri: string) => Promise<void>;
  updateIntervalMs?: number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidMeetingId(value: string | null | undefined): value is string {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

export function clampAudioSeconds(targetSeconds: number, durationSeconds?: number | null): number {
  if (!Number.isFinite(targetSeconds) || targetSeconds <= 0) return 0;
  if (
    durationSeconds !== undefined &&
    durationSeconds !== null &&
    Number.isFinite(durationSeconds) &&
    durationSeconds > 0
  ) {
    return Math.min(targetSeconds, durationSeconds);
  }
  return targetSeconds;
}

export function nextPlaybackRate(current: MeetingPlaybackRate): MeetingPlaybackRate {
  const idx = MEETING_PLAYBACK_RATES.indexOf(current);
  if (idx < 0 || idx === MEETING_PLAYBACK_RATES.length - 1) {
    return MEETING_PLAYBACK_RATES[0];
  }
  return MEETING_PLAYBACK_RATES[idx + 1] ?? DEFAULT_PLAYBACK_RATE;
}

export function formatPlaybackRateLabel(rate: MeetingPlaybackRate): string {
  return `${rate}x`;
}

/**
 * Builds and strictly validates the kernel audio streaming endpoint URL (`GET /api/meetings/:id/audio`).
 * Rejects malformed meeting IDs, non-HTTPS remote URLs, credentials, or URLs with unexpected paths.
 */
export function buildMeetingAudioUrl(
  serverUrl: string | null | undefined,
  meetingId: string | null | undefined,
): string | null {
  if (typeof serverUrl !== 'string' || !isValidMeetingId(meetingId)) return null;
  const origin = normalizeServerUrl(serverUrl);
  if (!origin) return null;
  return `${origin}/api/meetings/${encodeURIComponent(meetingId.trim())}/audio`;
}

function defaultExpoAudioPlaybackLoader(): Promise<ExpoAudioPlaybackModuleLike | null> {
  return import('expo-audio')
    .then((mod) => {
      if (!mod || typeof mod !== 'object') return null;
      const candidate = mod as unknown as Partial<ExpoAudioPlaybackModuleLike>;
      if (typeof candidate.createAudioPlayer !== 'function') return null;
      return candidate as ExpoAudioPlaybackModuleLike;
    })
    .catch(() => null);
}

interface ParsedProblem {
  code: string | null;
  message: string | null;
}

async function readProblemResponse(response: Response): Promise<ParsedProblem> {
  try {
    const raw: unknown = await response.json();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { code: null, message: null };
    const obj = raw as Record<string, unknown>;
    const code = typeof obj['code'] === 'string' && obj['code'].trim() ? obj['code'].trim() : null;
    const message =
      typeof obj['detail'] === 'string' && obj['detail'].trim()
        ? obj['detail'].trim()
        : typeof obj['message'] === 'string' && obj['message'].trim()
          ? obj['message'].trim()
          : null;
    return { code, message };
  } catch {
    return { code: null, message: null };
  }
}

function readRetryAfter(response: Response): number | null {
  const raw = response.headers.get('retry-after');
  if (!raw) return null;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.ceil(parsed);
}

function isNetworkFailure(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  if (!error || typeof error !== 'object') return false;
  const message =
    'message' in error && typeof (error as { message: unknown }).message === 'string'
      ? (error as { message: string }).message
      : '';
  return /network request failed|failed to fetch|networkerror|offline|timed out|timeout|econnrefused|enotfound|enetunreach/i.test(
    message,
  );
}

function isModuleDisabledProblem(status: number, problem: ParsedProblem): boolean {
  if (problem.code === 'MODULE_DISABLED' || problem.code === 'MODULE_OFF' || problem.code === 'APP_DISABLED') {
    return true;
  }
  return status === 404 && Boolean(problem.message && /mô-đun|module|chưa được bật|chưa bật|disabled/i.test(problem.message));
}

export function classifyAudioHttpFailure(
  status: number,
  problem: ParsedProblem,
  retryAfterSeconds: number | null,
  onKernelError?: (error: unknown) => void,
): { reason: MeetingAudioErrorReason; retryAfterSeconds: number | null } {
  const synthetic = {
    status,
    code: problem.code ?? undefined,
    message: problem.message ?? undefined,
  };
  if (isStepUpRequired(synthetic) || isMfaRequired(synthetic)) {
    onKernelError?.(synthetic);
    return { reason: 'kernel-step-up', retryAfterSeconds: null };
  }
  if (isUnauthenticated(synthetic) || isOrgAccessRevoked(synthetic)) {
    onKernelError?.(synthetic);
    return { reason: 'auth', retryAfterSeconds: null };
  }
  if (isModuleDisabledProblem(status, problem)) {
    return { reason: 'module-disabled', retryAfterSeconds: null };
  }
  if (problem.code === 'MEETING_NOT_FOUND') {
    return { reason: 'meeting-not-found', retryAfterSeconds: null };
  }
  if (problem.code === 'MEDIA_KEY_SHREDDED' || status === 404 || status === 416) {
    return { reason: 'audio-expired', retryAfterSeconds: null };
  }
  if (status === 403 || problem.code === 'FORBIDDEN') {
    return { reason: 'auth', retryAfterSeconds: null };
  }
  if (status === 429 || status === 503) {
    return { reason: 'rate-limited', retryAfterSeconds };
  }
  return { reason: 'playback-error', retryAfterSeconds: null };
}

function makeInitialSnapshot(rate: MeetingPlaybackRate = DEFAULT_PLAYBACK_RATE): MeetingAudioSnapshot {
  return {
    status: 'idle',
    meetingId: null,
    currentSeconds: 0,
    durationSeconds: 0,
    rate,
    isBuffering: false,
    didJustFinish: false,
    errorReason: null,
    retryAfterSeconds: null,
  };
}

function scopeKeyOf(target: MeetingAudioScope): string {
  return `${target.serverUrl}|${target.orgSlug ?? ''}|${target.meetingId}`;
}

function normalizePositiveSeconds(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

export function createMeetingAudioPlayerPort(deps: MeetingAudioPlayerDeps): MeetingAudioPlayerPort {
  const loadModule = deps.loadModule ?? defaultExpoAudioPlaybackLoader;
  const fetchFn: typeof fetch = deps.fetchFn ?? ((input, init) => fetch(input, init));
  const updateIntervalMs = deps.updateIntervalMs ?? AUDIO_UPDATE_INTERVAL_MS;

  let cachedModule: ExpoAudioPlaybackModuleLike | null | undefined;
  let state: MeetingAudioSnapshot = makeInitialSnapshot();
  const listeners = new Set<() => void>();

  let activePlayer: ExpoAudioPlayerInstance | null = null;
  let activeSub: ExpoAudioPlayerSubscriptionLike | null = null;
  let activeScopeKey: string | null = null;
  let activeTempUri: string | null = null;
  let activeTarget: MeetingAudioLoadTarget | null = null;
  let activeAbort: AbortController | null = null;
  let activeToken: string | null = null;
  let tokenRecoveryAttempted = false;

  let loadEpoch = 0;
  let inFlightLoad: {
    scopeKey: string;
    epoch: number;
    promise: Promise<MeetingAudioActionResult>;
  } | null = null;

  let pendingSeekSeconds: number | null = null;
  let pendingAutoPlay = false;
  let seekingTargetSeconds: number | null = null;
  let flushingPending = false;
  let playerLoaded = false;

  function emit(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  function updateState(patch: Partial<MeetingAudioSnapshot>): void {
    state = { ...state, ...patch };
    emit();
  }

  async function resolveModule(): Promise<ExpoAudioPlaybackModuleLike | null> {
    if (cachedModule !== undefined) return cachedModule;
    cachedModule = await loadModule().catch(() => null);
    return cachedModule;
  }

  async function cleanupTempFile(uri: string | null): Promise<void> {
    if (!uri || !deps.deleteTempFile) return;
    await deps.deleteTempFile(uri).catch(() => undefined);
  }

  function clearPendingCommands(): void {
    pendingSeekSeconds = null;
    pendingAutoPlay = false;
    seekingTargetSeconds = null;
  }

  function releaseNativePlayerSync(options?: { skipPause?: boolean }): string | null {
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
    const sub = activeSub;
    activeSub = null;
    try {
      sub?.remove();
    } catch {
      // Best-effort unsubscribe.
    }

    const player = activePlayer;
    activePlayer = null;
    if (player) {
      if (!options?.skipPause) {
        try {
          player.pause();
        } catch {
          // Best-effort pause before release.
        }
      }
      try {
        player.remove?.();
      } catch {
        // Best-effort release.
      }
      try {
        player.release?.();
      } catch {
        // Best-effort release.
      }
    }

    const tempUri = activeTempUri;
    activeTempUri = null;
    activeScopeKey = null;
    activeToken = null;
    seekingTargetSeconds = null;
    flushingPending = false;
    playerLoaded = false;
    return tempUri;
  }

  async function releaseNativePlayer(): Promise<void> {
    await cleanupTempFile(releaseNativePlayerSync());
  }

  async function flushPendingCommands(player: ExpoAudioPlayerInstance, myEpoch: number): Promise<boolean> {
    if (flushingPending || loadEpoch !== myEpoch || activePlayer !== player) return true;
    if (!playerLoaded && pendingSeekSeconds !== null) return true;

    flushingPending = true;
    try {
      while (loadEpoch === myEpoch && activePlayer === player) {
        if (pendingSeekSeconds !== null && playerLoaded) {
          const seekTarget = clampAudioSeconds(pendingSeekSeconds, state.durationSeconds);
          pendingSeekSeconds = null;
          seekingTargetSeconds = seekTarget;
          updateState({ currentSeconds: seekTarget, didJustFinish: false });
          try {
            await player.seekTo(seekTarget);
          } catch {
            if (loadEpoch === myEpoch && activePlayer === player) {
              loadEpoch += 1;
              inFlightLoad = null;
              clearPendingCommands();
              const tempUri = releaseNativePlayerSync();
              updateState({
                status: 'error',
                errorReason: 'playback-error',
                isBuffering: false,
                retryAfterSeconds: null,
              });
              await cleanupTempFile(tempUri);
            }
            return false;
          }
          if (loadEpoch !== myEpoch || activePlayer !== player) return true;
          seekingTargetSeconds = null;
        } else if (pendingAutoPlay) {
          pendingAutoPlay = false;
          try {
            player.setPlaybackRate(state.rate);
            player.play();
            updateState({ status: 'playing', didJustFinish: false, errorReason: null, retryAfterSeconds: null });
          } catch {
            if (loadEpoch === myEpoch && activePlayer === player) {
              loadEpoch += 1;
              inFlightLoad = null;
              clearPendingCommands();
              const tempUri = releaseNativePlayerSync();
              updateState({
                status: 'error',
                errorReason: 'playback-error',
                isBuffering: false,
                retryAfterSeconds: null,
              });
              await cleanupTempFile(tempUri);
            }
            return false;
          }
        } else {
          break;
        }
      }
      return true;
    } finally {
      if (loadEpoch === myEpoch) {
        flushingPending = false;
      }
    }
  }

  function handleStatusUpdate(player: ExpoAudioPlayerInstance, myEpoch: number, status: ExpoAudioPlayerStatusLike): void {
    if (loadEpoch !== myEpoch || activePlayer !== player) return;

    if (typeof status.error === 'string' && status.error.trim().length > 0) {
      if (
        /\b401\b|\bunauthorized\b|\bforbidden\b/i.test(status.error) &&
        activeTarget &&
        !tokenRecoveryAttempted
      ) {
        tokenRecoveryAttempted = true;
        const resumeTarget = activeTarget;
        const preservedDuration =
          normalizePositiveSeconds(status.duration ?? player.duration) || state.durationSeconds;
        pendingSeekSeconds = seekingTargetSeconds ?? pendingSeekSeconds ?? state.currentSeconds;
        pendingAutoPlay = state.status === 'playing' || pendingAutoPlay;
        seekingTargetSeconds = null;
        void loadInternal(resumeTarget, {
          forceReload: true,
          preserveDuration: preservedDuration,
        });
        return;
      }
      loadEpoch += 1;
      inFlightLoad = null;
      clearPendingCommands();
      const tempUri = releaseNativePlayerSync();
      updateState({
        status: 'error',
        isBuffering: false,
        errorReason: 'playback-error',
        retryAfterSeconds: null,
      });
      void cleanupTempFile(tempUri);
      return;
    }

    const reportedDuration = normalizePositiveSeconds(status.duration ?? player.duration);
    const durationSeconds = reportedDuration > 0 ? reportedDuration : state.durationSeconds;

    let currentSeconds = state.currentSeconds;
    const rawCurrent =
      typeof status.currentTime === 'number' && Number.isFinite(status.currentTime) && status.currentTime >= 0
        ? status.currentTime
        : typeof player.currentTime === 'number' && Number.isFinite(player.currentTime) && player.currentTime >= 0
          ? player.currentTime
          : null;

    if (seekingTargetSeconds !== null) {
      currentSeconds = seekingTargetSeconds;
    } else if (pendingSeekSeconds !== null) {
      currentSeconds = clampAudioSeconds(pendingSeekSeconds, durationSeconds);
    } else if (rawCurrent !== null) {
      currentSeconds = clampAudioSeconds(rawCurrent, durationSeconds);
    }

    const isLoaded = Boolean(status.isLoaded ?? player.isLoaded);
    playerLoaded = isLoaded;
    if (isLoaded && pendingSeekSeconds === null && seekingTargetSeconds === null && !pendingAutoPlay) {
      tokenRecoveryAttempted = false;
    }
    const didJustFinish = status.didJustFinish === true;
    const playing = didJustFinish ? false : Boolean(status.playing ?? player.playing);
    const isBuffering = Boolean(status.isBuffering ?? player.isBuffering);

    if (didJustFinish && durationSeconds > 0 && pendingSeekSeconds === null && seekingTargetSeconds === null) {
      currentSeconds = durationSeconds;
    }

    const nextStatus: MeetingAudioStatus = playing
      ? 'playing'
      : didJustFinish
        ? 'paused'
        : isBuffering && (state.status === 'playing' || pendingAutoPlay)
          ? state.status === 'playing'
            ? 'playing'
            : 'loading'
          : isLoaded
            ? state.status === 'paused' || currentSeconds > 0
              ? 'paused'
              : 'ready'
            : state.status;

    updateState({
      status: nextStatus,
      currentSeconds,
      durationSeconds,
      isBuffering,
      didJustFinish,
    });

    if (isLoaded && (pendingSeekSeconds !== null || pendingAutoPlay)) {
      void flushPendingCommands(player, myEpoch);
    }
  }

  async function preflightAudio(
    url: string,
    headers: Record<string, string>,
    signal: AbortSignal,
    canReportError: () => boolean,
  ): Promise<{ ok: true; source: ExpoAudioPlaybackSource; isTempFile: boolean } | { ok: false; reason: MeetingAudioErrorReason; retryAfterSeconds: number | null }> {
    if (deps.prepareSource) {
      try {
        const prepared = await deps.prepareSource({ url, headers, signal });
        return {
          ok: true,
          source: prepared.source,
          isTempFile: prepared.isTempFile === true,
        };
      } catch (error) {
        if (signal.aborted || !canReportError()) {
          return { ok: false, reason: 'unavailable', retryAfterSeconds: null };
        }
        return {
          ok: false,
          reason: isNetworkFailure(error) ? 'offline' : 'playback-error',
          retryAfterSeconds: null,
        };
      }
    }

    let response: Response;
    try {
      response = await fetchFn(url, {
        method: 'GET',
        headers: { ...headers, range: 'bytes=0-0' },
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        signal,
      });
    } catch (error) {
      if (signal.aborted || !canReportError()) {
        return { ok: false, reason: 'unavailable', retryAfterSeconds: null };
      }
      return {
        ok: false,
        reason: isNetworkFailure(error) ? 'offline' : 'playback-error',
        retryAfterSeconds: null,
      };
    }

    if (!response.ok) {
      if (!canReportError()) {
        return { ok: false, reason: 'unavailable', retryAfterSeconds: null };
      }
      const problem = await readProblemResponse(response);
      if (!canReportError()) {
        return { ok: false, reason: 'unavailable', retryAfterSeconds: null };
      }
      const retryAfterSeconds = readRetryAfter(response);
      const classified = classifyAudioHttpFailure(response.status, problem, retryAfterSeconds, deps.onKernelError);
      return { ok: false, reason: classified.reason, retryAfterSeconds: classified.retryAfterSeconds };
    }

    await response.body?.cancel?.().catch(() => undefined);
    return {
      ok: true,
      source: { uri: url, headers },
      isTempFile: false,
    };
  }

  function isTargetMountedAndCurrent(target: MeetingAudioLoadTarget, myEpoch: number): boolean {
    if (loadEpoch !== myEpoch) return false;
    if (deps.isActive && !deps.isActive({ serverUrl: target.serverUrl, orgSlug: target.orgSlug, meetingId: target.meetingId })) {
      return false;
    }
    return true;
  }

  function clearInFlightLoad(myEpoch: number): void {
    if (inFlightLoad?.epoch === myEpoch) {
      inFlightLoad = null;
    }
  }

  async function loadInternal(
    target: MeetingAudioLoadTarget,
    options?: { forceReload?: boolean; preserveDuration?: number },
  ): Promise<MeetingAudioActionResult> {
    const scopeKey = scopeKeyOf(target);
    if (
      !options?.forceReload &&
      activePlayer &&
      activeScopeKey === scopeKey &&
      state.status !== 'error' &&
      state.status !== 'idle'
    ) {
      return { ok: true };
    }
    if (!options?.forceReload && inFlightLoad && inFlightLoad.epoch === loadEpoch && inFlightLoad.scopeKey === scopeKey) {
      return inFlightLoad.promise;
    }

    inFlightLoad = null;
    loadEpoch += 1;
    const myEpoch = loadEpoch;
    activeTarget = target;
    const staleTempUri = releaseNativePlayerSync();
    const url = buildMeetingAudioUrl(target.serverUrl, target.meetingId);
    const hintDuration = Math.max(
      normalizePositiveSeconds(target.durationHintSeconds),
      options?.forceReload ? normalizePositiveSeconds(options.preserveDuration) : 0,
    );

    let settled = false;
    const loadPromise = (async (): Promise<MeetingAudioActionResult> => {
      let abortController: AbortController | null = null;
      const failMidLoad = async (
        reason: MeetingAudioErrorReason,
        retryAfterSeconds: number | null,
        tempUriToCleanup?: string | null,
        includeRetryAfterInResult = false,
      ): Promise<MeetingAudioActionResult> => {
        clearPendingCommands();
        clearInFlightLoad(myEpoch);
        if (abortController && activeAbort === abortController) {
          abortController.abort();
          activeAbort = null;
        }
        updateState({
          status: 'error',
          isBuffering: false,
          errorReason: reason,
          retryAfterSeconds,
        });
        if (tempUriToCleanup) {
          await cleanupTempFile(tempUriToCleanup);
        }
        return includeRetryAfterInResult ? { ok: false, reason, retryAfterSeconds } : { ok: false, reason };
      };

      try {
        if (staleTempUri) {
          await cleanupTempFile(staleTempUri);
        }
        if (!isTargetMountedAndCurrent(target, myEpoch)) {
          if (loadEpoch === myEpoch) {
            clearPendingCommands();
          }
          return { ok: false, reason: 'unavailable' };
        }

        if (deps.isOffline?.()) {
          clearPendingCommands();
          clearInFlightLoad(myEpoch);
          updateState({
            status: 'error',
            meetingId: target.meetingId,
            durationSeconds: hintDuration,
            currentSeconds: 0,
            isBuffering: false,
            errorReason: 'offline',
            retryAfterSeconds: null,
          });
          return { ok: false, reason: 'offline' };
        }

        if (!url || !target.orgSlug) {
          clearPendingCommands();
          clearInFlightLoad(myEpoch);
          updateState({
            status: 'error',
            meetingId: target.meetingId,
            durationSeconds: hintDuration,
            currentSeconds: 0,
            isBuffering: false,
            errorReason: 'unavailable',
            retryAfterSeconds: null,
          });
          return { ok: false, reason: 'unavailable' };
        }

        const currentAbort = new AbortController();
        abortController = currentAbort;
        activeAbort = currentAbort;
        updateState({
          status: 'loading',
          meetingId: target.meetingId,
          durationSeconds: hintDuration,
          currentSeconds: pendingSeekSeconds !== null ? clampAudioSeconds(pendingSeekSeconds, hintDuration) : 0,
          isBuffering: true,
          didJustFinish: false,
          errorReason: null,
          retryAfterSeconds: null,
        });

        const mod = await resolveModule();
        if (!isTargetMountedAndCurrent(target, myEpoch)) {
          if (loadEpoch === myEpoch) {
            clearPendingCommands();
          }
          return { ok: false, reason: 'unavailable' };
        }
        if (deps.isOffline?.()) {
          return failMidLoad('offline', null);
        }
        if (!mod || typeof mod.createAudioPlayer !== 'function') {
          return failMidLoad('unavailable', null);
        }

        let token: string | null = null;
        try {
          token = await deps.getAccessToken();
        } catch {
          token = null;
        }
        if (!isTargetMountedAndCurrent(target, myEpoch)) {
          if (loadEpoch === myEpoch) {
            clearPendingCommands();
          }
          return { ok: false, reason: 'unavailable' };
        }
        if (deps.isOffline?.()) {
          return failMidLoad('offline', null);
        }
        if (!token) {
          return failMidLoad('auth', null);
        }

        const headers = requestHeaders(token, target.orgSlug);
        const prepared = await preflightAudio(
          url,
          headers,
          currentAbort.signal,
          () => !currentAbort.signal.aborted && isTargetMountedAndCurrent(target, myEpoch) && !deps.isOffline?.(),
        );
        if (!isTargetMountedAndCurrent(target, myEpoch)) {
          if (loadEpoch === myEpoch) {
            clearPendingCommands();
          }
          if (prepared.ok && prepared.isTempFile) {
            await cleanupTempFile(prepared.source.uri);
          }
          return { ok: false, reason: 'unavailable' };
        }
        if (deps.isOffline?.()) {
          return failMidLoad('offline', null, prepared.ok && prepared.isTempFile ? prepared.source.uri : null);
        }
        if (!prepared.ok) {
          return failMidLoad(prepared.reason, prepared.retryAfterSeconds, null, true);
        }

        if (!deps.isRecordingActive?.() && typeof mod.setAudioModeAsync === 'function') {
          await mod
            .setAudioModeAsync({
              allowsRecording: false,
              playsInSilentMode: true,
              shouldPlayInBackground: false,
              interruptionMode: 'doNotMix',
            })
            .catch(() => undefined);
          if (!isTargetMountedAndCurrent(target, myEpoch)) {
            if (loadEpoch === myEpoch) {
              clearPendingCommands();
              await releaseNativePlayer();
            }
            if (prepared.isTempFile) {
              await cleanupTempFile(prepared.source.uri);
            }
            return { ok: false, reason: 'unavailable' };
          }
          if (deps.isOffline?.()) {
            return failMidLoad('offline', null, prepared.isTempFile ? prepared.source.uri : null);
          }
        }

        let player: ExpoAudioPlayerInstance;
        try {
          player = mod.createAudioPlayer(prepared.source, {
            updateInterval: updateIntervalMs,
            downloadFirst: false,
            keepAudioSessionActive: false,
          });
        } catch {
          if (isTargetMountedAndCurrent(target, myEpoch)) {
            return failMidLoad('unavailable', null, prepared.isTempFile ? prepared.source.uri : null);
          }
          if (loadEpoch === myEpoch) {
            clearPendingCommands();
            await releaseNativePlayer();
          }
          if (prepared.isTempFile) {
            await cleanupTempFile(prepared.source.uri);
          }
          return { ok: false, reason: 'unavailable' };
        }

        activePlayer = player;
        activeTempUri = prepared.isTempFile ? prepared.source.uri : null;
        activeScopeKey = scopeKey;
        activeToken = token;
        activeAbort = null;
        playerLoaded = Boolean(player.isLoaded);

        try {
          player.setPlaybackRate(state.rate);
        } catch {
          // Best-effort rate apply.
        }

        activeSub = player.addListener('playbackStatusUpdate', (status) => {
          handleStatusUpdate(player, myEpoch, status);
        });

        const initialDuration = normalizePositiveSeconds(player.duration) || hintDuration;
        updateState({
          status: 'ready',
          meetingId: target.meetingId,
          durationSeconds: initialDuration,
          isBuffering: !playerLoaded,
          errorReason: null,
          retryAfterSeconds: null,
        });

        if (playerLoaded || (pendingAutoPlay && pendingSeekSeconds === null)) {
          const flushed = await flushPendingCommands(player, myEpoch);
          if (!flushed) {
            return { ok: false, reason: 'playback-error' };
          }
        }

        return { ok: true };
      } finally {
        if (abortController && activeAbort === abortController) {
          abortController.abort();
          activeAbort = null;
        }
        settled = true;
        clearInFlightLoad(myEpoch);
      }
    })();

    if (!settled) {
      inFlightLoad = { scopeKey, epoch: myEpoch, promise: loadPromise };
    }
    return loadPromise;
  }

  function resolveTargetScope(target: MeetingAudioLoadTarget | null | undefined) {
    if (!target) {
      return {
        scopeKey: null,
        sameLoadedScope: false,
        sameInFlightScope: false,
        sameScope: false,
        clampDuration: undefined,
      };
    }
    const scopeKey = scopeKeyOf(target);
    const sameLoadedScope = Boolean(
      activePlayer && activeScopeKey === scopeKey && state.status !== 'error' && state.status !== 'idle',
    );
    const sameInFlightScope = inFlightLoad?.epoch === loadEpoch && inFlightLoad.scopeKey === scopeKey;
    const sameScope = sameLoadedScope || sameInFlightScope;
    const clampDuration = sameScope ? state.durationSeconds || target.durationHintSeconds : target.durationHintSeconds;
    return { scopeKey, sameLoadedScope, sameInFlightScope, sameScope, clampDuration };
  }

  async function ensureLoadedPlayerTokenOrReload(
    target: MeetingAudioLoadTarget,
    preEpoch: number,
    resolveResumeAtSeconds: () => number,
    resolveResumeAutoPlay: () => boolean,
  ): Promise<
    | { action: 'ready' }
    | { action: 'done'; result: MeetingAudioActionResult }
  > {
    if (activeTempUri !== null) {
      return { action: 'ready' };
    }
    let latestToken: string | null = null;
    try {
      latestToken = await deps.getAccessToken();
    } catch {
      latestToken = null;
    }
    if (!isTargetMountedAndCurrent(target, preEpoch)) {
      if (loadEpoch === preEpoch) {
        clearPendingCommands();
      }
      return { action: 'done', result: { ok: false, reason: 'unavailable' } };
    }
    if (deps.isOffline?.()) {
      loadEpoch += 1;
      inFlightLoad = null;
      clearPendingCommands();
      const tempUri = releaseNativePlayerSync();
      updateState({
        status: 'error',
        isBuffering: false,
        errorReason: 'offline',
        retryAfterSeconds: null,
      });
      await cleanupTempFile(tempUri);
      return { action: 'done', result: { ok: false, reason: 'offline' } };
    }
    if (!latestToken) {
      loadEpoch += 1;
      inFlightLoad = null;
      clearPendingCommands();
      const tempUri = releaseNativePlayerSync();
      updateState({ status: 'error', isBuffering: false, errorReason: 'auth', retryAfterSeconds: null });
      await cleanupTempFile(tempUri);
      return { action: 'done', result: { ok: false, reason: 'auth' } };
    }
    if (activeToken && latestToken !== activeToken) {
      pendingSeekSeconds = clampAudioSeconds(
        resolveResumeAtSeconds(),
        state.durationSeconds || target.durationHintSeconds,
      );
      pendingAutoPlay = resolveResumeAutoPlay();
      const result = await loadInternal(target, {
        forceReload: true,
        preserveDuration: state.durationSeconds,
      });
      return { action: 'done', result };
    }
    return { action: 'ready' };
  }

  return {
    snapshot: () => state,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    load(target) {
      tokenRecoveryAttempted = false;
      pendingSeekSeconds = null;
      pendingAutoPlay = false;
      return loadInternal(target);
    },

    async play(options) {
      const target = options?.target ?? activeTarget;
      const startAt = options?.startAtSeconds;
      const autoplay = options?.autoplay ?? true;

      if (!target) {
        return { ok: false, reason: 'unavailable' };
      }

      tokenRecoveryAttempted = false;
      const { scopeKey, sameLoadedScope, sameInFlightScope, sameScope, clampDuration } = resolveTargetScope(target);

      if (typeof startAt === 'number' && Number.isFinite(startAt)) {
        pendingSeekSeconds = clampAudioSeconds(startAt, clampDuration);
      } else if (
        state.status === 'error' &&
        activeTarget &&
        scopeKeyOf(activeTarget) === scopeKey &&
        state.currentSeconds > 0 &&
        !state.didJustFinish
      ) {
        pendingSeekSeconds = clampAudioSeconds(
          state.currentSeconds,
          state.durationSeconds || target.durationHintSeconds,
        );
      } else if (!sameScope) {
        pendingSeekSeconds = null;
      }
      pendingAutoPlay = autoplay;

      if (sameLoadedScope && activePlayer) {
        const myEpoch = loadEpoch;
        if (
          pendingSeekSeconds === null &&
          autoplay &&
          (state.didJustFinish || (state.durationSeconds > 0 && state.currentSeconds >= state.durationSeconds - 0.15))
        ) {
          pendingSeekSeconds = 0;
        }
        const tokenCheck = await ensureLoadedPlayerTokenOrReload(
          target,
          myEpoch,
          () => pendingSeekSeconds ?? state.currentSeconds,
          () => pendingAutoPlay,
        );
        if (tokenCheck.action === 'done') {
          return tokenCheck.result;
        }
        if (loadEpoch !== myEpoch || !activePlayer) {
          return { ok: false, reason: 'unavailable' };
        }
        const flushed = await flushPendingCommands(activePlayer, myEpoch);
        return flushed ? { ok: true } : { ok: false, reason: 'playback-error' };
      }

      if (sameInFlightScope && inFlightLoad) {
        const result = await inFlightLoad.promise;
        if (activePlayer && activeScopeKey === scopeKey && (pendingSeekSeconds !== null || pendingAutoPlay)) {
          const flushed = await flushPendingCommands(activePlayer, loadEpoch);
          if (!flushed) {
            return { ok: false, reason: 'playback-error' };
          }
        }
        return result;
      }

      return loadInternal(target);
    },

    pause() {
      pendingAutoPlay = false;
      if (!activePlayer) {
        if (state.status === 'playing') {
          updateState({ status: 'paused', isBuffering: false });
        }
        return;
      }
      try {
        activePlayer.pause();
        updateState({ status: 'paused', isBuffering: false });
      } catch {
        loadEpoch += 1;
        inFlightLoad = null;
        clearPendingCommands();
        const tempUri = releaseNativePlayerSync({ skipPause: true });
        updateState({
          status: 'error',
          isBuffering: false,
          errorReason: 'playback-error',
          retryAfterSeconds: null,
        });
        void cleanupTempFile(tempUri);
      }
    },

    async togglePlayPause(target) {
      if (state.status === 'playing') {
        pendingAutoPlay = false;
        if (!activePlayer) {
          updateState({ status: 'paused', isBuffering: false });
          return { ok: true };
        }
        try {
          activePlayer.pause();
          updateState({ status: 'paused', isBuffering: false });
          return { ok: true };
        } catch {
          loadEpoch += 1;
          inFlightLoad = null;
          clearPendingCommands();
          const tempUri = releaseNativePlayerSync({ skipPause: true });
          updateState({
            status: 'error',
            isBuffering: false,
            errorReason: 'playback-error',
            retryAfterSeconds: null,
          });
          await cleanupTempFile(tempUri);
          return { ok: false, reason: 'playback-error' };
        }
      }
      const resolvedTarget = target ?? activeTarget;
      if (!resolvedTarget) {
        return { ok: false, reason: 'unavailable' };
      }
      return this.play({ target: resolvedTarget, autoplay: true });
    },

    async seekTo(seconds, target) {
      tokenRecoveryAttempted = false;
      const resolvedTarget = target ?? activeTarget;
      const { scopeKey, sameLoadedScope, sameInFlightScope, clampDuration } = resolveTargetScope(resolvedTarget);
      const clamped = clampAudioSeconds(seconds, clampDuration);

      if (sameLoadedScope && activePlayer && resolvedTarget) {
        const myEpoch = loadEpoch;
        pendingSeekSeconds = clamped;
        updateState({ currentSeconds: clamped, didJustFinish: false });
        const tokenCheck = await ensureLoadedPlayerTokenOrReload(
          resolvedTarget,
          myEpoch,
          () => pendingSeekSeconds ?? clamped,
          () => state.status === 'playing' || pendingAutoPlay,
        );
        if (tokenCheck.action === 'done') {
          return tokenCheck.result;
        }
        if (loadEpoch !== myEpoch || !activePlayer) {
          return { ok: false, reason: 'unavailable' };
        }
        const flushed = await flushPendingCommands(activePlayer, myEpoch);
        return flushed ? { ok: true } : { ok: false, reason: 'playback-error' };
      }

      if (sameInFlightScope && inFlightLoad) {
        pendingSeekSeconds = clamped;
        updateState({ currentSeconds: clamped, didJustFinish: false });
        const result = await inFlightLoad.promise;
        if (activePlayer && scopeKey && activeScopeKey === scopeKey && pendingSeekSeconds !== null) {
          const flushed = await flushPendingCommands(activePlayer, loadEpoch);
          if (!flushed) {
            return { ok: false, reason: 'playback-error' };
          }
        }
        return result;
      }

      updateState({ currentSeconds: clamped, didJustFinish: false });
      if (resolvedTarget) {
        pendingSeekSeconds = clamped;
        pendingAutoPlay = false;
        return loadInternal(resolvedTarget);
      }
      return { ok: true };
    },

    async seekAndPlay(seconds, target) {
      const resolvedTarget = target ?? activeTarget;
      if (!resolvedTarget) {
        return { ok: false, reason: 'unavailable' };
      }
      const startAtSeconds = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
      return this.play({ target: resolvedTarget, startAtSeconds, autoplay: true });
    },

    async skipBy(deltaSeconds, target) {
      const resolvedTarget = target ?? activeTarget;
      const { sameScope, clampDuration } = resolveTargetScope(resolvedTarget);
      const base = sameScope ? state.currentSeconds : 0;
      const next = clampAudioSeconds(base + deltaSeconds, clampDuration);
      return this.seekTo(next, resolvedTarget ?? undefined);
    },

    setRate(rate) {
      const valid = MEETING_PLAYBACK_RATES.includes(rate) ? rate : DEFAULT_PLAYBACK_RATE;
      updateState({ rate: valid });
      if (activePlayer) {
        try {
          activePlayer.setPlaybackRate(valid);
        } catch {
          // Best-effort rate apply.
        }
      }
    },

    cycleRate() {
      const next = nextPlaybackRate(state.rate);
      this.setRate(next);
      return next;
    },

    async dispose(onlyIfScope) {
      if (onlyIfScope) {
        const expectedKey = scopeKeyOf(onlyIfScope);
        const matchesCurrent =
          activeScopeKey === expectedKey ||
          inFlightLoad?.scopeKey === expectedKey ||
          (activeTarget !== null && scopeKeyOf(activeTarget) === expectedKey);
        if (!matchesCurrent) {
          return;
        }
      }
      loadEpoch += 1;
      inFlightLoad = null;
      pendingSeekSeconds = null;
      pendingAutoPlay = false;
      activeTarget = null;
      activeToken = null;
      tokenRecoveryAttempted = false;
      playerLoaded = false;
      state = makeInitialSnapshot(DEFAULT_PLAYBACK_RATE);
      emit();
      await releaseNativePlayer();
    },
  };
}
