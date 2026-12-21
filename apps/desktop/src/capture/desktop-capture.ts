// SPDX-License-Identifier: AGPL-3.0-only
// Electron desktop capture backend (ADR-0055 slices 3, 3c, 3d, #4516/#4701/#8094):
// - Windows: runs ludy-wasapi-loopback.exe --pid <pid> for per-app WASAPI loopback (exit 42 -> explicit fallback consent).
// - macOS 14.2+: runs ludy-coreaudio-tap --pid <pid> for per-app Core Audio Process Tap (exit 43 -> permission settings, exit 42 -> explicit fallback consent).
// Routes 48 kHz Int16 stereo PCM frames into a hidden sandboxed capture worker BrowserWindow for AudioWorklet mixing + mic capture + MediaRecorder.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { release as osRelease } from 'node:os';
import { isArrayBuffer } from 'node:util/types';
import type { CaptureAudioHealth, CaptureModule, CapturePiece, CaptureSource, CaptureStartOptions } from './interface.ts';
import { AudioCapturePermissionDeniedError, CaptureCancelledError, ProcessLoopbackUnsupportedError } from './interface.ts';
import { createSilenceMonitor } from './levels.ts';
import { isMacOsCoreAudioSupported, resolveMacHelperPath } from './macos.ts';
import { resolveHelperExePath } from './windows.ts';
import { PCM_WORKLET_NAME } from './ui/pcm-worklet.ts';
import { AUDIO_MIME_CANDIDATES } from './ui/worker.ts';
import { CONSENT_UI_ORIGIN } from './ui/consent-ui.ts';
import { formatPillClock } from './ui/pill-ui.ts';

export const CAPTURE_UI_SPECS = {
  origin: CONSENT_UI_ORIGIN,
  worklet: PCM_WORKLET_NAME,
  mimeCandidates: AUDIO_MIME_CANDIDATES,
  formatClock: formatPillClock,
} as const;

export interface ElectronWorkerBridge {
  openWorkerWindow(): Promise<{
    webContentsId: number;
    sendStart(cfg: { source: CaptureSource; mode: 'wasapi' | 'coreaudio' | 'system-fallback' | 'mic-only'; liveNotes: boolean }): void;
    sendStop(): void;
    sendPause?(): void;
    sendResume?(): void;
    sendPcm(buf: ArrayBuffer): void;
    close(): void;
  }>;
  armSystemFallback(): void;
  disarmSystemFallback(): void;
  onWorkerReady(cb: (res: { ok: boolean; error?: string; micMissing?: boolean }) => void): () => void;
  onWorkerStopped(cb: () => void): () => void;
  onWorkerChunk(cb: (chunk: { kind: 'main' | 'live'; seq: number; bytes: ArrayBuffer; mimeType: string; offsetMs: number; durationMs: number }) => void): () => void;
  onWorkerLevels(cb: (levels: { loopbackRms: number; micRms: number }) => void): () => void;
  onWorkerEnded(cb: (reason: 'device_lost' | 'unknown') => void): () => void;
}

export const MAX_QUEUED_PIECES = 256;
export const MAX_WORKER_CHUNK_BYTES = 16 * 1024 * 1024;
const MAX_MIME_TYPE_LENGTH = 256;
const MAX_DIAGNOSTIC_TEXT_LENGTH = 512;
const MAX_RAW_DIAGNOSTIC_SCAN_LENGTH = 16_384;
const MAX_TIMER_MS = 2_147_483_647;
const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;
const DEFAULT_WORKER_READY_TIMEOUT_MS = 60_000;
const CONTROL_WHITESPACE_RE = /[\t\n\r\v\f\u0085\u2028\u2029]+/g;
const CONTROL_AND_FORMAT_RE = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]+/gu;
const DISALLOWED_MIME_CHARS_RE = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;
const CAPTURE_SOURCES: ReadonlySet<string> = new Set<CaptureSource>([
  'system-audio',
  'microphone',
  'system-audio-and-microphone',
]);

function isCaptureSource(value: unknown): value is CaptureSource {
  return typeof value === 'string' && CAPTURE_SOURCES.has(value);
}

function sanitizeDiagnosticText(value: string, maxCodePoints: number, keep: 'head' | 'tail' = 'head'): string {
  const bounded =
    value.length > MAX_RAW_DIAGNOSTIC_SCAN_LENGTH
      ? keep === 'tail'
        ? value.slice(-MAX_RAW_DIAGNOSTIC_SCAN_LENGTH)
        : value.slice(0, MAX_RAW_DIAGNOSTIC_SCAN_LENGTH)
      : value;
  const collapsed = bounded
    .replace(CONTROL_WHITESPACE_RE, ' ')
    .replace(CONTROL_AND_FORMAT_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed) return '';
  const wellFormed = collapsed.toWellFormed();
  const codePoints = Array.from(wellFormed);
  if (codePoints.length <= maxCodePoints) {
    return wellFormed;
  }
  const sliced = keep === 'tail' ? codePoints.slice(-maxCodePoints) : codePoints.slice(0, maxCodePoints);
  return sliced.join('').trim();
}

function formatExitStatus(code: number | null, signal?: NodeJS.Signals | null): string {
  if (code !== null && code !== undefined) return String(code);
  if (signal) return signal;
  return 'null';
}

function isValidTargetPid(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0;
}

function normalizePositiveTimeoutMs(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.min(MAX_TIMER_MS, Math.max(1, Math.floor(value)));
}

function normalizeMaxQueuedPieces(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return MAX_QUEUED_PIECES;
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(1, Math.floor(value)));
}

function terminateHelperProcess(proc: ChildProcessWithoutNullStreams): void {
  try {
    proc.stdin?.end();
  } catch {
    // ignore stdin end error so kill() always runs
  }
  try {
    proc.kill();
  } catch {
    // ignore kill error
  }
}

interface ValidatedWorkerChunk {
  kind: 'main' | 'live';
  seq: number;
  bytes: Uint8Array;
  mimeType: string;
  offsetMs: number;
  durationMs: number;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function extractChunkBytes(value: unknown): Uint8Array | null {
  try {
    if (isArrayBuffer(value)) {
      const byteLength = value.byteLength;
      if (byteLength === 0 || byteLength > MAX_WORKER_CHUNK_BYTES) {
        return null;
      }
      return new Uint8Array(value.slice(0));
    }
    if (ArrayBuffer.isView(value)) {
      const byteLength = value.byteLength;
      if (byteLength === 0 || byteLength > MAX_WORKER_CHUNK_BYTES) {
        return null;
      }
      const copy = new Uint8Array(byteLength);
      copy.set(new Uint8Array(value.buffer, value.byteOffset, byteLength));
      return copy;
    }
  } catch {
    return null;
  }
  return null;
}

function parseWorkerChunk(raw: unknown): ValidatedWorkerChunk | null {
  try {
    if (raw === null || typeof raw !== 'object') return null;
    const rec = raw as Record<string, unknown>;
    const kind = rec.kind;
    if (kind !== 'main' && kind !== 'live') return null;
    const seq = rec.seq;
    if (!isNonNegativeFinite(seq) || !Number.isSafeInteger(seq)) return null;
    const offsetMs = rec.offsetMs;
    const durationMs = rec.durationMs;
    if (!isNonNegativeFinite(offsetMs) || !isNonNegativeFinite(durationMs)) return null;
    const rawMime = rec.mimeType;
    if (
      typeof rawMime !== 'string' ||
      rawMime.length === 0 ||
      rawMime.length > MAX_MIME_TYPE_LENGTH * 2 ||
      !rawMime.isWellFormed() ||
      DISALLOWED_MIME_CHARS_RE.test(rawMime)
    ) {
      return null;
    }
    const mimeType = rawMime.trim();
    if (mimeType.length === 0 || mimeType.length > MAX_MIME_TYPE_LENGTH) return null;
    const bytes = extractChunkBytes(rec.bytes);
    if (bytes === null) return null;
    return {
      kind,
      seq,
      bytes,
      mimeType,
      offsetMs,
      durationMs,
    };
  } catch {
    return null;
  }
}

function parseLevelsPayload(value: unknown): { loopbackRms: number; micRms: number } | null {
  try {
    if (value === null || typeof value !== 'object') return null;
    const rec = value as Record<string, unknown>;
    const loopbackRms = rec.loopbackRms;
    const micRms = rec.micRms;
    if (!isNonNegativeFinite(loopbackRms) || !isNonNegativeFinite(micRms)) {
      return null;
    }
    return { loopbackRms, micRms };
  } catch {
    return null;
  }
}

function parseWorkerReady(value: unknown): { ok: boolean; error?: string; micMissing?: boolean } | null {
  try {
    if (value === null || typeof value !== 'object') return null;
    const rec = value as Record<string, unknown>;
    const rawErrorInput = rec.error;
    const rawError =
      typeof rawErrorInput === 'string' ? sanitizeDiagnosticText(rawErrorInput, MAX_DIAGNOSTIC_TEXT_LENGTH, 'head') : '';
    return {
      ok: rec.ok === true,
      ...(rawError.length > 0 ? { error: rawError } : {}),
      ...(rec.micMissing === true ? { micMissing: true } : {}),
    };
  } catch {
    return null;
  }
}

interface QueueWaiter {
  resolve: (result: IteratorResult<CapturePiece>) => void;
  reject: (error: unknown) => void;
}

class AsyncPieceQueue implements AsyncIterable<CapturePiece> {
  private readonly items: Array<CapturePiece | undefined> = [];
  private itemsHead = 0;
  private readonly waiters: Array<QueueWaiter | undefined> = [];
  private waitersHead = 0;
  private closed = false;
  private failure: Error | null = null;
  private readonly maxBuffered: number;

  constructor(maxBuffered = MAX_QUEUED_PIECES) {
    this.maxBuffered = normalizeMaxQueuedPieces(maxBuffered);
  }

  private get queuedCount(): number {
    return this.items.length - this.itemsHead;
  }

  private shiftWaiter(): QueueWaiter | undefined {
    if (this.waitersHead >= this.waiters.length) return undefined;
    const waiter = this.waiters[this.waitersHead];
    this.waiters[this.waitersHead] = undefined;
    this.waitersHead += 1;
    if (this.waitersHead >= this.waiters.length) {
      this.waiters.length = 0;
      this.waitersHead = 0;
    } else if (this.waitersHead >= 64 && this.waitersHead * 2 >= this.waiters.length) {
      this.waiters.splice(0, this.waitersHead);
      this.waitersHead = 0;
    }
    return waiter;
  }

  private shiftItem(): CapturePiece | undefined {
    if (this.itemsHead >= this.items.length) return undefined;
    const item = this.items[this.itemsHead];
    this.items[this.itemsHead] = undefined;
    this.itemsHead += 1;
    if (this.itemsHead >= this.items.length) {
      this.items.length = 0;
      this.itemsHead = 0;
    } else if (this.itemsHead >= 64 && this.itemsHead * 2 >= this.items.length) {
      this.items.splice(0, this.itemsHead);
      this.itemsHead = 0;
    }
    return item;
  }

  push(piece: CapturePiece): 'ok' | 'overflow' | 'closed' {
    if (this.closed) return 'closed';
    const waiter = this.shiftWaiter();
    if (waiter) {
      waiter.resolve({ value: piece, done: false });
      return 'ok';
    }
    if (this.queuedCount >= this.maxBuffered) {
      this.fail(new Error('CAPTURE_PIECE_QUEUE_OVERFLOW'));
      return 'overflow';
    }
    this.items.push(piece);
    return 'ok';
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waitersHead < this.waiters.length) {
      this.shiftWaiter()?.resolve({ value: undefined, done: true });
    }
  }

  fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.failure = error;
    this.items.length = 0;
    this.itemsHead = 0;
    while (this.waitersHead < this.waiters.length) {
      this.shiftWaiter()?.reject(error);
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<CapturePiece> {
    return {
      next: () => {
        if (this.itemsHead < this.items.length) {
          const item = this.shiftItem();
          if (item !== undefined) {
            return Promise.resolve({ value: item, done: false });
          }
        }
        if (this.failure) {
          return Promise.reject(this.failure);
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise<IteratorResult<CapturePiece>>((resolve, reject) => this.waiters.push({ resolve, reject }));
      },
      return: () => {
        this.items.length = 0;
        this.itemsHead = 0;
        this.close();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

export interface DesktopCaptureDeps {
  isPackaged: boolean;
  resourcesPath: string;
  bridge: ElectronWorkerBridge;
  log?: (line: string) => void;
  spawnHelper?: (exePath: string, args: readonly string[]) => ChildProcessWithoutNullStreams;
  resolveHelperPath?: (options: { isPackaged: boolean; resourcesPath: string }) => string | null;
  resolveMacHelperPath?: (options: { isPackaged: boolean; resourcesPath: string }) => string | null;
  requestMicPermission?: () => Promise<boolean>;
  startupTimeoutMs?: number;
  workerReadyTimeoutMs?: number;
  maxQueuedPieces?: number;
  platform?: NodeJS.Platform;
  darwinRelease?: string;
}

export function createPcmFrameChunker(onFrame: (buf: ArrayBuffer) => void) {
  let remainder = new Uint8Array(0);
  return {
    push(chunk: Uint8Array): void {
      if (chunk.byteLength === 0) return;
      let combined: Uint8Array;
      if (remainder.byteLength > 0) {
        combined = new Uint8Array(remainder.byteLength + chunk.byteLength);
        combined.set(remainder, 0);
        combined.set(chunk, remainder.byteLength);
      } else {
        combined = chunk;
      }
      const aligned = combined.byteLength - (combined.byteLength % 4);
      remainder = aligned < combined.byteLength ? Uint8Array.from(combined.subarray(aligned)) : new Uint8Array(0);
      if (aligned > 0) {
        const frameBuf = new Uint8Array(aligned);
        frameBuf.set(combined.subarray(0, aligned));
        onFrame(frameBuf.buffer);
      }
    },
    reset(): void {
      remainder = new Uint8Array(0);
    },
  };
}

async function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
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

async function raceAbortWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  makeTimeoutError: () => Error,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    promise.catch(() => undefined);
    throw new CaptureCancelledError();
  }
  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      promise.catch(() => undefined);
      reject(new CaptureCancelledError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      promise.catch(() => undefined);
      reject(makeTimeoutError());
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

export function createDesktopCaptureModule(deps: DesktopCaptureDeps): CaptureModule {
  const log = (line: string): void => {
    try {
      deps.log?.(line);
    } catch {
      // ignore logger error
    }
  };
  const invokeCallback = (name: string, fn: () => void): void => {
    try {
      fn();
    } catch (err) {
      log(`desktop-capture ${name} callback failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const platform = deps.platform ?? process.platform;
  const getDarwinRelease = () => deps.darwinRelease ?? osRelease();
  const spawnHelper = deps.spawnHelper ?? ((exePath, args) => spawn(exePath, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }));
  const findHelper = deps.resolveHelperPath ?? resolveHelperExePath;
  const findMacHelper =
    deps.resolveMacHelperPath ??
    ((opts: { isPackaged: boolean; resourcesPath: string }) => resolveMacHelperPath({ ...opts, platform }));
  const hasValidStartupTimeout =
    typeof deps.startupTimeoutMs === 'number' && Number.isFinite(deps.startupTimeoutMs) && deps.startupTimeoutMs > 0;
  const startupTimeoutMs = normalizePositiveTimeoutMs(deps.startupTimeoutMs, DEFAULT_STARTUP_TIMEOUT_MS);
  // Separate longer default for workerReadyPromise so first-run OS mic/screen permission prompts (>10 s) do not spuriously time out;
  // callers passing startupTimeoutMs explicitly (e.g. fast tests) still bound both stages unless workerReadyTimeoutMs is overridden.
  const workerReadyFallback = hasValidStartupTimeout ? startupTimeoutMs : DEFAULT_WORKER_READY_TIMEOUT_MS;
  const workerReadyTimeoutMs = normalizePositiveTimeoutMs(deps.workerReadyTimeoutMs, workerReadyFallback);
  const maxQueuedPieces = normalizeMaxQueuedPieces(deps.maxQueuedPieces);
  let helper: ChildProcessWithoutNullStreams | null = null;
  let queue: AsyncPieceQueue | null = null;
  let activeCleanup: Array<() => void> = [];
  let stopFn: (() => Promise<void>) | null = null;
  let starting = false;
  let startAbortController: AbortController | null = null;
  let startSettled: Promise<void> | null = null;
  let paused = false;
  let pauseHooks: { setPaused(next: boolean): void } | null = null;

  const hasProcessExited = (proc: ChildProcessWithoutNullStreams): boolean =>
    (proc.exitCode !== null && proc.exitCode !== undefined) ||
    (proc.signalCode !== null && proc.signalCode !== undefined) ||
    proc.killed === true;

  const makeMacHelperMissingError = () =>
    new ProcessLoopbackUnsupportedError({
      systemFallbackAvailable: true,
      messages: {
        vi: 'Không tìm thấy bộ thu âm riêng ứng dụng Core Audio trên máy Mac này. Chỉ đánh dấu xác nhận bên dưới nếu bạn đồng ý ghi toàn bộ âm thanh hệ thống qua Core Audio.',
        en: 'The macOS Core Audio per-app helper is unavailable. Tick confirmation below only if you agree to capture whole-system audio via Core Audio instead.',
      },
    });

  const makeMacTapUnsupportedError = () =>
    new ProcessLoopbackUnsupportedError({
      systemFallbackAvailable: true,
      messages: {
        vi: 'Không thể tách riêng âm thanh ứng dụng này bằng Core Audio Process Tap. Chỉ đánh dấu xác nhận bên dưới nếu bạn đồng ý ghi toàn bộ âm thanh hệ thống qua Core Audio.',
        en: 'Could not isolate this app via Core Audio Process Tap. Tick confirmation below only if you agree to capture whole-system audio via Core Audio instead.',
      },
    });

  const makeMacPermissionDeniedError = () =>
    new AudioCapturePermissionDeniedError({
      canOpenSettings: true,
      messages: {
        vi: 'macOS chưa cấp quyền Chỉ ghi âm thanh hệ thống (System Audio Recording Only) cho Ludy Desktop. Hãy mở Cài đặt hệ thống -> Quyền riêng tư & Bảo mật, bật Ludy Desktop rồi thử lại.',
        en: 'macOS denied System Audio Recording Only permission for Ludy Desktop. Open System Settings -> Privacy & Security, allow Ludy Desktop, and try again.',
      },
    });

  const checkDarwinVersionAndSystemFallback = (
    source: CaptureSource,
    options?: CaptureStartOptions,
  ): { useCoreAudioTap: boolean; macHelperPath: string | null; targetPid: number | null } => {
    if (source === 'microphone') return { useCoreAudioTap: false, macHelperPath: null, targetPid: null };
    if (!isMacOsCoreAudioSupported(getDarwinRelease())) {
      throw new ProcessLoopbackUnsupportedError({
        systemFallbackAvailable: false,
        messages: {
          vi: 'Máy Mac này cần macOS 14.2 trở lên để ghi âm thanh hệ thống qua Core Audio. Bạn vẫn có thể chọn Ghi âm trực tiếp (Micro).',
          en: 'This Mac requires macOS 14.2 or newer for Core Audio system loopback. You can still select Microphone-only capture.',
        },
      });
    }
    if (options?.targetPid !== undefined && !options.allowSystemFallback) {
      if (!isValidTargetPid(options.targetPid)) {
        throw makeMacTapUnsupportedError();
      }
      const macHelperPath = findMacHelper({ isPackaged: deps.isPackaged, resourcesPath: deps.resourcesPath });
      if (!macHelperPath) {
        throw makeMacHelperMissingError();
      }
      return { useCoreAudioTap: true, macHelperPath, targetPid: options.targetPid };
    }
    if (!options?.allowSystemFallback) {
      throw new ProcessLoopbackUnsupportedError({
        systemFallbackAvailable: true,
        messages: {
          vi: 'Ghi âm thanh hệ thống trên macOS sẽ thu toàn bộ âm thanh máy qua Core Audio (không tách riêng từng ứng dụng). Chỉ đánh dấu xác nhận bên dưới nếu bạn đồng ý.',
          en: 'System audio capture on macOS records whole-machine audio via Core Audio. Tick confirmation below only if you agree to continue.',
        },
      });
    }
    return { useCoreAudioTap: false, macHelperPath: null, targetPid: null };
  };

  const cleanupAll = () => {
    paused = false;
    pauseHooks = null;
    for (const fn of activeCleanup.splice(0)) {
      try {
        fn();
      } catch {
        // ignore cleanup error
      }
    }
    if (helper) {
      const activeHelper = helper;
      helper = null;
      terminateHelperProcess(activeHelper);
    }
    try {
      deps.bridge.disarmSystemFallback();
    } catch {
      // ignore disarm error
    }
  };

  return {
    async probe(source: CaptureSource, _meetingKey: string, options?: CaptureStartOptions): Promise<void> {
      if (!isCaptureSource(source)) {
        throw new Error('INVALID_CAPTURE_SOURCE');
      }
      const signal = options?.signal;
      if (signal?.aborted) {
        throw new CaptureCancelledError();
      }
      const isDarwin = platform === 'darwin';
      let probeKind: 'wasapi' | 'coreaudio' | null = null;
      let helperPath: string | null = null;
      let targetPid: number | null = null;
      if (isDarwin) {
        const checked = checkDarwinVersionAndSystemFallback(source, options);
        if (!checked.useCoreAudioTap || !checked.macHelperPath || checked.targetPid === null) return;
        probeKind = 'coreaudio';
        helperPath = checked.macHelperPath;
        targetPid = checked.targetPid;
      } else {
        if (source === 'microphone') return;
        if (options?.allowSystemFallback) return;
        const rawTargetPid = options?.targetPid;
        if (!isValidTargetPid(rawTargetPid)) {
          throw new ProcessLoopbackUnsupportedError();
        }
        helperPath = findHelper({ isPackaged: deps.isPackaged, resourcesPath: deps.resourcesPath });
        if (!helperPath) {
          throw new ProcessLoopbackUnsupportedError();
        }
        probeKind = 'wasapi';
        targetPid = rawTargetPid;
      }

      const makeProbeUnsupported = () =>
        probeKind === 'coreaudio' ? makeMacTapUnsupportedError() : new ProcessLoopbackUnsupportedError();

      let probeProc: ChildProcessWithoutNullStreams;
      try {
        probeProc = spawnHelper(helperPath, ['--probe-pid', String(targetPid)]);
      } catch {
        throw makeProbeUnsupported();
      }
      let stderrTail = '';
      let settled = false;
      let probeExited = false;
      let probeExitCode: number | null = null;
      let probeExitSignal: NodeJS.Signals | null = null;
      let probeStderrEnded = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onStdout = () => {
        // Drain stdout so a verbose helper writing >64 KB never stalls on a full OS pipe.
      };
      probeProc.stdout?.on('data', onStdout);
      let detach = () => {
        probeProc.stdout?.off('data', onStdout);
      };
      const killProbe = () => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        detach();
        terminateHelperProcess(probeProc);
      };

      const probePromise = new Promise<void>((resolve, reject) => {
        const finishOk = () => {
          if (settled) return;
          settled = true;
          killProbe();
          resolve();
        };
        const finishErr = (err: Error) => {
          if (settled) return;
          settled = true;
          killProbe();
          reject(err);
        };
        const classifyAndFinishExit = (code: number | null, exitSignal: NodeJS.Signals | null) => {
          if (probeKind === 'coreaudio' && (code === 43 || stderrTail.includes('AUDIO_CAPTURE_PERMISSION_DENIED'))) {
            finishErr(makeMacPermissionDeniedError());
          } else if (code === 42 || stderrTail.includes('PROCESS_LOOPBACK_UNSUPPORTED')) {
            finishErr(makeProbeUnsupported());
          } else if (probeKind === 'coreaudio' && (code === 44 || stderrTail.includes('TARGET_PID_NOT_FOUND'))) {
            finishErr(new Error('TARGET_PID_NOT_FOUND'));
          } else if (code === 0 && !exitSignal) {
            finishOk();
          } else {
            const label = probeKind === 'coreaudio' ? 'Core Audio probe' : 'WASAPI probe';
            const detail = sanitizeDiagnosticText(stderrTail, MAX_DIAGNOSTIC_TEXT_LENGTH, 'tail') || 'unknown';
            finishErr(new Error(`${label} exited (${formatExitStatus(code, exitSignal)}): ${detail}`));
          }
        };
        const onStderr = (chunk: Buffer) => {
          stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4096);
          if (probeKind === 'coreaudio' && stderrTail.includes('AUDIO_CAPTURE_PERMISSION_DENIED')) {
            finishErr(makeMacPermissionDeniedError());
            return;
          }
          if (stderrTail.includes('PROCESS_LOOPBACK_UNSUPPORTED')) {
            finishErr(makeProbeUnsupported());
            return;
          }
          if (probeKind === 'coreaudio' && stderrTail.includes('TARGET_PID_NOT_FOUND')) {
            finishErr(new Error('TARGET_PID_NOT_FOUND'));
            return;
          }
        };
        const onStderrEnd = () => {
          probeStderrEnded = true;
          if (probeExited) {
            classifyAndFinishExit(probeExitCode, probeExitSignal);
          }
        };
        const onError = () => finishErr(makeProbeUnsupported());
        const onExit = (code: number | null, exitSignal: NodeJS.Signals | null) => {
          probeExited = true;
          if (probeExitCode === null && code !== null && code !== undefined) probeExitCode = code;
          if (probeExitSignal === null && exitSignal) probeExitSignal = exitSignal;
          if (probeStderrEnded || !probeProc.stderr || probeProc.stderr.readableEnded) {
            classifyAndFinishExit(probeExitCode, probeExitSignal);
          }
        };
        const onClose = (code: number | null, exitSignal: NodeJS.Signals | null) => {
          probeExited = true;
          if (probeExitCode === null && code !== null && code !== undefined) probeExitCode = code;
          if (probeExitSignal === null && exitSignal) probeExitSignal = exitSignal;
          classifyAndFinishExit(probeExitCode, probeExitSignal);
        };
        detach = () => {
          probeProc.stdout?.off('data', onStdout);
          probeProc.stderr?.off('data', onStderr);
          probeProc.stderr?.off('end', onStderrEnd);
          probeProc.off('error', onError);
          probeProc.off('exit', onExit);
          probeProc.off('close', onClose);
        };
        probeProc.stderr?.on('data', onStderr);
        probeProc.stderr?.once('end', onStderrEnd);
        probeProc.once('error', onError);
        probeProc.once('exit', onExit);
        probeProc.once('close', onClose);
        timer = setTimeout(() => {
          const label = probeKind === 'coreaudio' ? 'Core Audio probe' : 'WASAPI probe';
          finishErr(new Error(`${label} timed out (${startupTimeoutMs} ms)`));
        }, startupTimeoutMs);
      });

      try {
        await raceAbort(probePromise, signal);
      } catch (error) {
        if (!settled) {
          settled = true;
          killProbe();
        }
        throw error;
      }
    },

    async start(source: CaptureSource, _meetingKey: string, options?: CaptureStartOptions): Promise<void> {
      if (!isCaptureSource(source)) {
        throw new Error('INVALID_CAPTURE_SOURCE');
      }
      if (starting || stopFn) throw new Error('capture already running');
      const callerSignal = options?.signal;
      if (callerSignal?.aborted) {
        throw new CaptureCancelledError();
      }
      const attemptAbort = new AbortController();
      const onCallerAbort = () => {
        attemptAbort.abort();
      };
      callerSignal?.addEventListener('abort', onCallerAbort, { once: true });
      const signal = attemptAbort.signal;
      starting = true;
      startAbortController = attemptAbort;
      let resolveStartSettled!: () => void;
      const currentStartSettled = new Promise<void>((resolve) => {
        resolveStartSettled = resolve;
      });
      startSettled = currentStartSettled;
      try {
      const isDarwin = platform === 'darwin';
      const rawTargetPid = options?.targetPid;
      const validTargetPid = isValidTargetPid(rawTargetPid) ? rawTargetPid : null;
      const useCoreAudioTap = isDarwin && source !== 'microphone' && validTargetPid !== null && !options?.allowSystemFallback;
      const useWasapi = !isDarwin && source !== 'microphone' && validTargetPid !== null && !options?.allowSystemFallback;
      const mode: 'wasapi' | 'coreaudio' | 'system-fallback' | 'mic-only' =
        source === 'microphone' ? 'mic-only' : useCoreAudioTap ? 'coreaudio' : useWasapi ? 'wasapi' : 'system-fallback';

      let stoppingCapture = false;
      let unexpectedEndTriggered = false;
      let teardownStarted = false;
      let triggerUnexpectedEndTeardownRef: ((logLine: string, reason?: 'device_lost' | 'unknown') => void) | null = null;

      const notifyUnexpectedEnd = (reason: 'device_lost' | 'unknown', logLine: string): boolean => {
        if (stoppingCapture || unexpectedEndTriggered) return false;
        unexpectedEndTriggered = true;
        log(logLine);
        const onUnexpectedEnd = options?.onUnexpectedEnd;
        if (onUnexpectedEnd) {
          invokeCallback('onUnexpectedEnd', () => onUnexpectedEnd(reason));
        }
        return true;
      };

      let helperContext: {
        proc: ChildProcessWithoutNullStreams;
        label: string;
        isExited: () => boolean;
        waitForEarlyExit: () => Promise<never>;
        markIntentionalStop: () => void;
        setPcmForwarder: (fn: ((chunk: Buffer) => void) | null) => void;
      } | null = null;

      try {
        let nativeHelperSpec: {
          kind: 'wasapi' | 'coreaudio';
          exePath: string;
          targetPid: number;
          readyPattern: RegExp;
          readyName: string;
          logPrefix: string;
        } | null = null;
        if (isDarwin && source !== 'microphone') {
          const checked = checkDarwinVersionAndSystemFallback(source, options);
          if (checked.useCoreAudioTap && checked.macHelperPath && checked.targetPid !== null) {
            nativeHelperSpec = {
              kind: 'coreaudio',
              exePath: checked.macHelperPath,
              targetPid: checked.targetPid,
              readyPattern: /\bCOREAUDIO_READY\b/,
              readyName: 'COREAUDIO_READY',
              logPrefix: 'coreaudio',
            };
          } else {
            deps.bridge.armSystemFallback();
          }
        } else if (useWasapi && validTargetPid !== null) {
          const exePath = findHelper({ isPackaged: deps.isPackaged, resourcesPath: deps.resourcesPath });
          if (!exePath) {
            throw new ProcessLoopbackUnsupportedError();
          }
          nativeHelperSpec = {
            kind: 'wasapi',
            exePath,
            targetPid: validTargetPid,
            readyPattern: /\bWASAPI_READY\b/,
            readyName: 'WASAPI_READY',
            logPrefix: 'wasapi',
          };
        } else if (mode === 'system-fallback') {
          if (!options?.allowSystemFallback) {
            throw new ProcessLoopbackUnsupportedError();
          }
          deps.bridge.armSystemFallback();
        }

        if (nativeHelperSpec) {
          const spec = nativeHelperSpec;
          const makeUnsupported = () =>
            spec.kind === 'coreaudio' ? makeMacTapUnsupportedError() : new ProcessLoopbackUnsupportedError();
          const label = spec.kind === 'coreaudio' ? 'Core Audio tap' : 'WASAPI loopback';
          let proc: ChildProcessWithoutNullStreams;
          try {
            proc = spawnHelper(spec.exePath, ['--pid', String(spec.targetPid)]);
          } catch {
            throw makeUnsupported();
          }
          helper = proc;

          // Drain proc.stdout immediately after spawn so the OS pipe buffer (~64 KB) never fills and stalls
          // the native helper while awaiting startup, OS mic permission modals, or worker window boot.
          // Pre-ready PCM bytes are discarded until workerReady settles and capture is armed.
          let pcmForwarder: ((chunk: Buffer) => void) | null = null;
          const onStdout = (chunk: Buffer) => {
            pcmForwarder?.(chunk);
          };
          proc.stdout?.on('data', onStdout);

          let startupSettled = false;
          let stderrTail = '';
          let stderrEnded = false;
          let deviceInvalidated = false;
          let helperExited = false;
          let helperExitCode: number | null = null;
          let helperExitSignal: NodeJS.Signals | null = null;
          let helperIntentionalStop = false;
          let exitMicrotaskScheduled = false;
          let earlyExitReject: ((err: Error) => void) | null = null;
          let startupTimer: ReturnType<typeof setTimeout> | undefined;

          const earlyExitPromise = new Promise<never>((_resolve, reject) => {
            earlyExitReject = reject;
          });
          earlyExitPromise.catch(() => undefined);

          const reportUnexpectedEnd = () => {
            if (helperIntentionalStop || stoppingCapture || !stopFn) return;
            const reason: 'device_lost' | 'unknown' = deviceInvalidated ? 'device_lost' : 'unknown';
            const exitDesc =
              helperExitCode !== null
                ? `code ${String(helperExitCode)}`
                : helperExitSignal
                  ? `signal ${helperExitSignal}`
                  : 'code null';
            const logLine = `${spec.logPrefix} helper exited mid-capture (${exitDesc})`;
            if (triggerUnexpectedEndTeardownRef) {
              triggerUnexpectedEndTeardownRef(logLine, reason);
            } else {
              notifyUnexpectedEnd(reason, logLine);
            }
          };

          const triggerEarlyExit = (err: Error) => {
            if (helperIntentionalStop || stopFn) return;
            earlyExitReject?.(err);
            earlyExitReject = null;
          };

          let finishStartupOk = () => {};
          let finishStartupErr = (_err: Error) => {};

          const classifyStartupFailure = (code: number | null, exitSignal: NodeJS.Signals | null) => {
            if (startupSettled) return;
            if (spec.kind === 'coreaudio' && (code === 43 || stderrTail.includes('AUDIO_CAPTURE_PERMISSION_DENIED'))) {
              finishStartupErr(makeMacPermissionDeniedError());
            } else if (code === 42 || stderrTail.includes('PROCESS_LOOPBACK_UNSUPPORTED')) {
              finishStartupErr(makeUnsupported());
            } else if (spec.kind === 'coreaudio' && (code === 44 || stderrTail.includes('TARGET_PID_NOT_FOUND'))) {
              finishStartupErr(new Error('TARGET_PID_NOT_FOUND'));
            } else {
              const detail = sanitizeDiagnosticText(stderrTail, MAX_DIAGNOSTIC_TEXT_LENGTH, 'tail') || 'unknown';
              finishStartupErr(new Error(`${label} exited (${formatExitStatus(code, exitSignal)}): ${detail}`));
            }
          };

          const onStderr = (chunk: Buffer) => {
            const text = chunk.toString('utf8');
            stderrTail = (stderrTail + text).slice(-4096);
            if (/\bDEVICE_INVALIDATED\b/.test(stderrTail)) {
              deviceInvalidated = true;
            }
            if (!startupSettled) {
              if (spec.kind === 'coreaudio' && stderrTail.includes('AUDIO_CAPTURE_PERMISSION_DENIED')) {
                finishStartupErr(makeMacPermissionDeniedError());
                return;
              }
              if (stderrTail.includes('PROCESS_LOOPBACK_UNSUPPORTED')) {
                finishStartupErr(makeUnsupported());
                return;
              }
              if (spec.kind === 'coreaudio' && stderrTail.includes('TARGET_PID_NOT_FOUND')) {
                finishStartupErr(new Error('TARGET_PID_NOT_FOUND'));
                return;
              }
              if (spec.readyPattern.test(stderrTail)) {
                finishStartupOk();
              }
            } else {
              const cleanedLine = sanitizeDiagnosticText(text, MAX_DIAGNOSTIC_TEXT_LENGTH, 'tail');
              if (cleanedLine) {
                log(`${spec.logPrefix}: ${cleanedLine}`);
              }
            }
          };

          const onStderrEnd = () => {
            stderrEnded = true;
            if (!startupSettled && helperExited) {
              classifyStartupFailure(helperExitCode, helperExitSignal);
            }
          };

          const onError = () => {
            helperExited = true;
            if (!startupSettled) {
              finishStartupErr(makeUnsupported());
            } else if (!stopFn) {
              triggerEarlyExit(makeUnsupported());
            } else {
              reportUnexpectedEnd();
            }
          };

          const handleProcessEnd = (
            code: number | null,
            exitSignal: NodeJS.Signals | null,
            fromClose: boolean,
          ) => {
            helperExited = true;
            if (helperExitCode === null && code !== null && code !== undefined) helperExitCode = code;
            if (helperExitSignal === null && exitSignal) helperExitSignal = exitSignal;
            if (!startupSettled) {
              if (fromClose || stderrEnded || !proc.stderr || proc.stderr.readableEnded) {
                classifyStartupFailure(helperExitCode, helperExitSignal);
              }
              return;
            }
            if (!stopFn) {
              triggerEarlyExit(
                new Error(`${label} exited before capture started (${formatExitStatus(helperExitCode, helperExitSignal)})`),
              );
              return;
            }
            if (!fromClose) {
              if (!exitMicrotaskScheduled) {
                exitMicrotaskScheduled = true;
                queueMicrotask(reportUnexpectedEnd);
              }
            } else {
              reportUnexpectedEnd();
            }
          };

          const onExit = (code: number | null, exitSignal: NodeJS.Signals | null) =>
            handleProcessEnd(code, exitSignal, false);
          const onClose = (code: number | null, exitSignal: NodeJS.Signals | null) =>
            handleProcessEnd(code, exitSignal, true);

          const detachAllHelperListeners = () => {
            helperIntentionalStop = true;
            pcmForwarder = null;
            if (startupTimer !== undefined) {
              clearTimeout(startupTimer);
              startupTimer = undefined;
            }
            proc.stdout?.off('data', onStdout);
            proc.stderr?.off('data', onStderr);
            proc.stderr?.off('end', onStderrEnd);
            proc.off('error', onError);
            proc.off('exit', onExit);
            proc.off('close', onClose);
          };

          proc.stderr?.on('data', onStderr);
          proc.stderr?.once('end', onStderrEnd);
          proc.once('error', onError);
          proc.once('exit', onExit);
          proc.once('close', onClose);
          activeCleanup.push(detachAllHelperListeners);

          const startupPromise = new Promise<void>((resolve, reject) => {
            finishStartupOk = () => {
              if (startupSettled) return;
              startupSettled = true;
              if (startupTimer !== undefined) {
                clearTimeout(startupTimer);
                startupTimer = undefined;
              }
              resolve();
            };
            finishStartupErr = (err: Error) => {
              if (startupSettled) return;
              startupSettled = true;
              detachAllHelperListeners();
              cleanupAll();
              reject(err);
            };
            startupTimer = setTimeout(() => {
              finishStartupErr(new Error(`${label} helper timed out waiting for ${spec.readyName} (${startupTimeoutMs} ms)`));
            }, startupTimeoutMs);
          });

          await raceAbort(startupPromise, signal);
          if (signal.aborted) {
            throw new CaptureCancelledError();
          }

          if (helperExited || hasProcessExited(proc)) {
            throw new Error(
              `${label} exited before worker started (${formatExitStatus(proc.exitCode ?? helperExitCode, proc.signalCode ?? helperExitSignal)})`,
            );
          }

          helperContext = {
            proc,
            label,
            isExited: () => helperExited || hasProcessExited(proc),
            waitForEarlyExit: () => earlyExitPromise,
            markIntentionalStop: () => {
              helperIntentionalStop = true;
            },
            setPcmForwarder: (fn) => {
              pcmForwarder = fn;
            },
          };
        }

        if (isDarwin && source !== 'system-audio' && deps.requestMicPermission) {
          const micAllowed = await raceAbort(deps.requestMicPermission().catch(() => true), signal);
          if (signal.aborted) {
            throw new CaptureCancelledError();
          }
          if (!micAllowed && source === 'microphone') {
            throw new Error('MICROPHONE_UNAVAILABLE');
          }
        }
        if (signal.aborted) {
          throw new CaptureCancelledError();
        }
      } catch (error) {
        cleanupAll();
        throw error;
      }

      const pieceQueue = new AsyncPieceQueue(maxQueuedPieces);
      queue = pieceQueue;

      const monitor = createSilenceMonitor({
        checkLoopback: source !== 'microphone',
        checkMic: source !== 'system-audio',
        ticksBeforeAlert: 7,
      });

      try {
        if (helperContext?.isExited()) {
          throw new Error(`${helperContext.label} helper exited before worker window opened`);
        }

        let openTimedOut = false;
        let openSettled = false;
        let workerRegistered = false;
        let closedLateWorker = false;
        const closeLateWorker = (opened: Awaited<ReturnType<ElectronWorkerBridge['openWorkerWindow']>>) => {
          if (workerRegistered || closedLateWorker) return;
          closedLateWorker = true;
          try {
            opened.close();
          } catch {
            // ignore late worker close error
          }
        };
        const workerPromise = deps.bridge.openWorkerWindow();
        void workerPromise
          .then((opened) => {
            if (openTimedOut || openSettled || signal.aborted || helperContext?.isExited()) {
              closeLateWorker(opened);
            }
          })
          .catch(() => undefined);
        let worker: Awaited<ReturnType<ElectronWorkerBridge['openWorkerWindow']>>;
        try {
          worker = await raceAbortWithTimeout(
            helperContext ? Promise.race([workerPromise, helperContext.waitForEarlyExit()]) : workerPromise,
            startupTimeoutMs,
            () => {
              openTimedOut = true;
              return new Error(`Capture worker window open timed out (${startupTimeoutMs} ms)`);
            },
            signal,
          );
        } catch (error) {
          openSettled = true;
          void workerPromise.then((opened) => closeLateWorker(opened), () => undefined);
          throw error;
        }
        workerRegistered = true;
        activeCleanup.push(() => {
          if (!closedLateWorker) worker.close();
        });

        if (signal.aborted) {
          throw new CaptureCancelledError();
        }
        if (helperContext?.isExited()) {
          throw new Error(`${helperContext.label} helper exited before capture started`);
        }

        let pcmSendFailed = false;
        let chunker: ReturnType<typeof createPcmFrameChunker> | null = null;

        const triggerUnexpectedEndTeardown = (logLine: string, reason: 'device_lost' | 'unknown' = 'unknown') => {
          if (stoppingCapture || teardownStarted) return;
          teardownStarted = true;
          const notified = notifyUnexpectedEnd(reason, logLine);
          if (!notified) {
            log(logLine);
          }
          if (stopFn) {
            void stopFn();
          } else {
            stoppingCapture = true;
            cleanupAll();
            pieceQueue.close();
            queue = null;
          }
        };
        triggerUnexpectedEndTeardownRef = triggerUnexpectedEndTeardown;

        let micMissing = false;
        let lastEmittedHealth: CaptureAudioHealth | null = null;
        paused = false;
        pauseHooks = {
          setPaused(next: boolean) {
            if (stoppingCapture || unexpectedEndTriggered || paused === next) return;
            try {
              if (next) worker.sendPause?.();
              else worker.sendResume?.();
            } catch (err) {
              triggerUnexpectedEndTeardown(
                `capture worker ${next ? 'sendPause' : 'sendResume'} failed: ${err instanceof Error ? err.message : String(err)}`,
              );
              return;
            }
            paused = next;
            if (next) lastEmittedHealth = null;
            chunker?.reset();
            monitor.setPaused(next);
          },
        };

        let overflowReported = false;
        let earlyOverflow = false;
        let rejectEarlyOverflow: ((err: Error) => void) | null = null;
        const earlyOverflowPromise = new Promise<never>((_resolve, reject) => {
          rejectEarlyOverflow = reject;
        });
        earlyOverflowPromise.catch(() => undefined);

        const earlyWorkerEndState: { reason: 'device_lost' | 'unknown' | null } = { reason: null };
        let rejectEarlyWorkerEnded: ((err: Error) => void) | null = null;
        const earlyWorkerEndedPromise = new Promise<never>((_resolve, reject) => {
          rejectEarlyWorkerEnded = reject;
        });
        earlyWorkerEndedPromise.catch(() => undefined);

        const offChunk = deps.bridge.onWorkerChunk((rawChunk) => {
          const chunk = parseWorkerChunk(rawChunk);
          if (!chunk) {
            log('desktop-capture ignored malformed worker chunk payload');
            return;
          }
          if (chunk.kind === 'main') {
            const pushResult = pieceQueue.push({
              sequence: chunk.seq,
              offsetMs: chunk.offsetMs,
              mimeType: chunk.mimeType,
              data: chunk.bytes,
            });
            if (pushResult === 'overflow' && !stoppingCapture && !overflowReported) {
              overflowReported = true;
              if (stopFn) {
                triggerUnexpectedEndTeardown('capture piece queue overflowed; ending capture');
              } else {
                earlyOverflow = true;
                log('capture piece queue overflowed; ending capture');
                rejectEarlyOverflow?.(new Error('CAPTURE_PIECE_QUEUE_OVERFLOW'));
                rejectEarlyOverflow = null;
              }
            }
          } else if (Boolean(stopFn) && (!paused || stoppingCapture)) {
            const onLiveChunk = options?.onLiveChunk;
            if (onLiveChunk) {
              invokeCallback('onLiveChunk', () =>
                onLiveChunk({ bytes: chunk.bytes, mimeType: chunk.mimeType, durationMs: chunk.durationMs }),
              );
            }
          }
        });
        const offLevels = deps.bridge.onWorkerLevels((rawLevels) => {
          if (paused || stoppingCapture) return;
          const levels = parseLevelsPayload(rawLevels as unknown);
          if (!levels) {
            log('desktop-capture ignored malformed worker levels payload');
            return;
          }
          const snap = monitor.recordTick(levels.loopbackRms, levels.micRms);
          const onSilentAlert = options?.onSilentAlert;
          for (const alert of snap.newlyTriggered) {
            if (alert === 'silent-mic' && micMissing) continue;
            if (onSilentAlert) {
              invokeCallback('onSilentAlert', () => onSilentAlert(alert));
            }
          }
          const onSilentRecovered = options?.onSilentRecovered;
          for (const recovered of snap.newlyRecovered) {
            if (recovered === 'silent-mic' && micMissing) continue;
            if (onSilentRecovered) {
              invokeCallback('onSilentRecovered', () => onSilentRecovered(recovered));
            }
          }
          const nextHealth: CaptureAudioHealth = {
            app: source === 'microphone' ? 'off' : snap.loopbackActivity,
            mic: source === 'system-audio' ? 'off' : micMissing ? 'missing' : snap.micActivity,
          };
          if (
            !lastEmittedHealth ||
            lastEmittedHealth.app !== nextHealth.app ||
            lastEmittedHealth.mic !== nextHealth.mic
          ) {
            lastEmittedHealth = nextHealth;
            const onAudioHealth = options?.onAudioHealth;
            if (onAudioHealth) {
              invokeCallback('onAudioHealth', () => onAudioHealth(nextHealth));
            }
          }
        });
        const offEnded = deps.bridge.onWorkerEnded((reason) => {
          if (stoppingCapture) return;
          const normalizedReason: 'device_lost' | 'unknown' = reason === 'device_lost' ? 'device_lost' : 'unknown';
          if (stopFn) {
            triggerUnexpectedEndTeardown(`capture worker ended unexpectedly (${normalizedReason})`, normalizedReason);
          } else {
            earlyWorkerEndState.reason = normalizedReason;
            log(`capture worker ended before capture armed (${normalizedReason})`);
            rejectEarlyWorkerEnded?.(new Error(`CAPTURE_WORKER_ENDED_${normalizedReason.toUpperCase()}`));
            rejectEarlyWorkerEnded = null;
          }
        });
        let levelsDetached = false;
        const detachLevels = () => {
          if (levelsDetached) return;
          levelsDetached = true;
          try {
            offLevels();
          } catch {
            // ignore levels unsubscribe error
          }
        };
        let endedDetached = false;
        const detachEnded = () => {
          if (endedDetached) return;
          endedDetached = true;
          try {
            offEnded();
          } catch {
            // ignore ended unsubscribe error
          }
        };
        activeCleanup.push(offChunk, detachLevels, detachEnded);

        if (signal.aborted) {
          throw new CaptureCancelledError();
        }
        const readyRef: { off: (() => void) | null } = { off: null };
        try {
          const workerReadyPromise = new Promise<void>((resolve, reject) => {
            let settled = false;
            const unsubscribe = deps.bridge.onWorkerReady((rawRes) => {
              if (settled) return;
              settled = true;
              readyRef.off?.();
              readyRef.off = null;
              const res = parseWorkerReady(rawRes);
              if (!res || !res.ok) {
                reject(new Error(res?.error || 'CAPTURE_WORKER_FAILED'));
                return;
              }
              if (res.micMissing) {
                micMissing = true;
                const onMicMissing = options?.onMicMissing;
                if (onMicMissing) {
                  invokeCallback('onMicMissing', () => onMicMissing());
                }
              }
              resolve();
            });
            if (settled) {
              unsubscribe();
            } else {
              readyRef.off = unsubscribe;
            }
            worker.sendStart({ source, mode, liveNotes: Boolean(options?.onLiveChunk) });
          });
          const readyRace: Array<Promise<unknown>> = [workerReadyPromise, earlyOverflowPromise, earlyWorkerEndedPromise];
          if (helperContext) {
            readyRace.push(helperContext.waitForEarlyExit());
          }
          await raceAbortWithTimeout(
            Promise.race(readyRace),
            workerReadyTimeoutMs,
            () => new Error(`Capture worker ready timed out (${workerReadyTimeoutMs} ms)`),
            signal,
          );
        } finally {
          readyRef.off?.();
          readyRef.off = null;
        }

        if (signal.aborted) {
          throw new CaptureCancelledError();
        }
        if (helperContext?.isExited()) {
          throw new Error(`${helperContext.label} helper exited before capture armed`);
        }
        if (earlyOverflow) {
          throw new Error('CAPTURE_PIECE_QUEUE_OVERFLOW');
        }
        if (earlyWorkerEndState.reason !== null) {
          throw new Error(`CAPTURE_WORKER_ENDED_${earlyWorkerEndState.reason.toUpperCase()}`);
        }

        let stopping: Promise<void> | null = null;
        stopFn = () => {
          if (stopping) return stopping;
          stoppingCapture = true;
          helperContext?.markIntentionalStop();
          helperContext?.setPcmForwarder(null);
          chunker?.reset();
          detachLevels();
          detachEnded();
          stopping = (async () => {
            try {
              await new Promise<void>((resolve) => {
                let settled = false;
                let offStopped: () => void = () => {};
                const finish = () => {
                  if (settled) return;
                  settled = true;
                  clearTimeout(timeout);
                  try {
                    offStopped();
                  } catch {
                    // ignore unsubscribe error
                  }
                  resolve();
                };
                const timeout = setTimeout(finish, 4000);
                try {
                  offStopped = deps.bridge.onWorkerStopped(finish);
                  if (settled) {
                    try {
                      offStopped();
                    } catch {
                      // ignore unsubscribe error
                    }
                  } else {
                    worker.sendStop();
                  }
                } catch (err) {
                  finish();
                  log(`capture worker sendStop failed: ${err instanceof Error ? err.message : String(err)}`);
                }
              });
            } finally {
              try {
                cleanupAll();
              } finally {
                pieceQueue.close();
                queue = null;
                stopFn = null;
              }
            }
          })();
          return stopping;
        };

        if (helperContext) {
          const activeHelper = helperContext;
          const activeChunker: ReturnType<typeof createPcmFrameChunker> = createPcmFrameChunker((buf) => {
            if (stoppingCapture || pcmSendFailed) return;
            try {
              worker.sendPcm(buf);
            } catch (err) {
              pcmSendFailed = true;
              activeHelper.setPcmForwarder(null);
              activeChunker.reset();
              triggerUnexpectedEndTeardown(
                `capture worker sendPcm failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          });
          chunker = activeChunker;
          activeHelper.setPcmForwarder((chunk) => {
            if (paused || stoppingCapture || pcmSendFailed) return;
            activeChunker.push(chunk);
          });
          activeCleanup.push(() => {
            activeHelper.setPcmForwarder(null);
            activeChunker.reset();
          });
        }
      } catch (error) {
        cleanupAll();
        pieceQueue.fail(error instanceof Error ? error : new Error(String(error)));
        queue = null;
        stopFn = null;
        throw error;
      }
      } finally {
        callerSignal?.removeEventListener('abort', onCallerAbort);
        if (startAbortController === attemptAbort) {
          startAbortController = null;
        }
        if (startSettled === currentStartSettled) {
          startSettled = null;
        }
        starting = false;
        resolveStartSettled();
      }
    },
    get pieces(): AsyncIterable<CapturePiece> {
      if (!queue) throw new Error('capture is not running');
      return queue;
    },
    pause(): void {
      if (!stopFn || paused) return;
      pauseHooks?.setPaused(true);
    },
    resume(): void {
      if (!stopFn || !paused) return;
      pauseHooks?.setPaused(false);
    },
    async stop(): Promise<void> {
      if (stopFn) {
        await stopFn();
        return;
      }
      if (startAbortController) {
        const pendingStart = startSettled;
        startAbortController.abort();
        if (pendingStart) {
          await pendingStart;
        }
        return;
      }
      cleanupAll();
    },
  };
}
