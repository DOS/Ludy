// SPDX-License-Identifier: AGPL-3.0-only
// Pure Pomodoro / Focus Timer state, wall-clock math, and per-org persistence for /o/$slug/my-work (Wave 17C Slice 1, #8349, #8339).

export type MyWorkFocusTargetKind = 'todo' | 'task';
export type MyWorkFocusMode = 'focus' | 'short_break' | 'long_break';

export interface MyWorkFocusSession {
  targetKind: MyWorkFocusTargetKind;
  targetId: string;
  projectId: string | null;
  title: string;
  mode: MyWorkFocusMode;
  durationSeconds: number;
  remainingSeconds: number;
  running: boolean;
  startedAtMs: number | null;
  completedPomodoros: number;
  syncProjectTime: boolean;
  activeTimeEntryId: string | null;
}

export interface CreateFocusSessionInput {
  targetKind: MyWorkFocusTargetKind;
  targetId: string;
  projectId?: string | null | undefined;
  title: string;
  durationSeconds?: number | undefined;
  nowMs?: number | undefined;
  autoStart?: boolean | undefined;
  syncProjectTime?: boolean | undefined;
  completedPomodoros?: number | undefined;
}

export interface AdvanceFocusPhaseOptions {
  completed?: boolean | undefined;
  nowMs?: number | undefined;
  autoStart?: boolean | undefined;
  nextMode?: MyWorkFocusMode | undefined;
  focusDurationSeconds?: number | undefined;
}

export const FOCUS_DURATION_PRESET_MINUTES = [25, 50] as const;
export const FOCUS_CUSTOM_MIN_MINUTES = 5;
export const FOCUS_CUSTOM_MAX_MINUTES = 120;
export const SHORT_BREAK_SECONDS = 300;
export const LONG_BREAK_SECONDS = 900;

const DEFAULT_FOCUS_SECONDS = 1500;
const MIN_FOCUS_SECONDS = FOCUS_CUSTOM_MIN_MINUTES * 60;
const MAX_FOCUS_SECONDS = FOCUS_CUSTOM_MAX_MINUTES * 60;
const LONG_BREAK_EVERY_POMODOROS = 4;
const STORAGE_KEY_PREFIX = 'ludy:my-work:focus-session:';
const VALID_TARGET_KINDS: ReadonlySet<string> = new Set(['todo', 'task']);
const VALID_MODES: ReadonlySet<string> = new Set(['focus', 'short_break', 'long_break']);

function storageKeyFor(slug: string): string {
  const clean = slug.trim() || 'default';
  return `${STORAGE_KEY_PREFIX}${clean}`;
}

function clampDurationSeconds(seconds: number): number {
  if (!Number.isFinite(seconds)) return DEFAULT_FOCUS_SECONDS;
  return Math.min(MAX_FOCUS_SECONDS, Math.max(MIN_FOCUS_SECONDS, Math.round(seconds)));
}

function resolveReadStorage(storage?: Pick<Storage, 'getItem'> | null): Pick<Storage, 'getItem'> | null {
  if (storage !== undefined) return storage;
  if (
    typeof window !== 'undefined' &&
    typeof window.localStorage !== 'undefined' &&
    typeof window.localStorage.getItem === 'function'
  ) {
    return window.localStorage;
  }
  return null;
}

function resolveWriteStorage(storage?: Pick<Storage, 'setItem'> | null): Pick<Storage, 'setItem'> | null {
  if (storage !== undefined) return storage;
  if (
    typeof window !== 'undefined' &&
    typeof window.localStorage !== 'undefined' &&
    typeof window.localStorage.setItem === 'function'
  ) {
    return window.localStorage;
  }
  return null;
}

function resolveRemoveStorage(storage?: Pick<Storage, 'removeItem'> | null): Pick<Storage, 'removeItem'> | null {
  if (storage !== undefined) return storage;
  if (
    typeof window !== 'undefined' &&
    typeof window.localStorage !== 'undefined' &&
    typeof window.localStorage.removeItem === 'function'
  ) {
    return window.localStorage;
  }
  return null;
}

export function computeRemainingSeconds(session: MyWorkFocusSession, nowMs: number = Date.now()): number {
  const safeDuration = Number.isFinite(session.durationSeconds) ? Math.max(0, Math.floor(session.durationSeconds)) : 0;
  const baseRemaining = Number.isFinite(session.remainingSeconds)
    ? Math.max(0, Math.min(safeDuration, Math.floor(session.remainingSeconds)))
    : 0;
  if (!session.running || session.startedAtMs === null || !Number.isFinite(session.startedAtMs)) {
    return baseRemaining;
  }
  const safeNow = Number.isFinite(nowMs) ? nowMs : session.startedAtMs;
  const elapsedSeconds = Math.max(0, Math.floor((safeNow - session.startedAtMs) / 1000));
  return Math.max(0, baseRemaining - elapsedSeconds);
}

export function formatFocusCountdown(totalSeconds: number): string {
  const clamped = Number.isFinite(totalSeconds) ? Math.max(0, Math.floor(totalSeconds)) : 0;
  const minutes = Math.floor(clamped / 60);
  const seconds = clamped % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function parseFocusSession(raw: string | null): MyWorkFocusSession | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<Record<string, unknown>> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.targetKind !== 'string' || !VALID_TARGET_KINDS.has(parsed.targetKind)) return null;
    if (typeof parsed.targetId !== 'string' || parsed.targetId.trim() === '') return null;
    if (typeof parsed.title !== 'string' || parsed.title.trim() === '') return null;
    if (typeof parsed.mode !== 'string' || !VALID_MODES.has(parsed.mode)) return null;
    if (typeof parsed.durationSeconds !== 'number' || !Number.isFinite(parsed.durationSeconds)) return null;
    if (typeof parsed.remainingSeconds !== 'number' || !Number.isFinite(parsed.remainingSeconds)) return null;
    if (typeof parsed.running !== 'boolean') return null;
    if (typeof parsed.completedPomodoros !== 'number' || !Number.isFinite(parsed.completedPomodoros)) return null;

    const targetKind = parsed.targetKind as MyWorkFocusTargetKind;
    const mode = parsed.mode as MyWorkFocusMode;
    const durationSeconds =
      mode === 'short_break'
        ? SHORT_BREAK_SECONDS
        : mode === 'long_break'
          ? LONG_BREAK_SECONDS
          : clampDurationSeconds(parsed.durationSeconds);
    const remainingSeconds = Math.max(0, Math.min(durationSeconds, Math.floor(parsed.remainingSeconds)));
    const projectId =
      targetKind === 'task' && typeof parsed.projectId === 'string' && parsed.projectId.trim() !== ''
        ? parsed.projectId
        : null;
    const startedAtMs =
      typeof parsed.startedAtMs === 'number' && Number.isFinite(parsed.startedAtMs)
        ? parsed.startedAtMs
        : null;
    const running = parsed.running && startedAtMs !== null;
    const syncProjectTime = projectId !== null && parsed.syncProjectTime === true;
    const activeTimeEntryId =
      projectId !== null && typeof parsed.activeTimeEntryId === 'string' && parsed.activeTimeEntryId.trim() !== ''
        ? parsed.activeTimeEntryId
        : null;

    return {
      targetKind,
      targetId: parsed.targetId,
      projectId,
      title: parsed.title,
      mode,
      durationSeconds,
      remainingSeconds,
      running,
      startedAtMs: running ? startedAtMs : null,
      completedPomodoros: Math.max(0, Math.floor(parsed.completedPomodoros)),
      syncProjectTime,
      activeTimeEntryId,
    };
  } catch {
    return null;
  }
}

export function readFocusSession(
  slug: string,
  storage?: Pick<Storage, 'getItem'> | null,
): MyWorkFocusSession | null {
  const store = resolveReadStorage(storage);
  if (!store) return null;
  try {
    return parseFocusSession(store.getItem(storageKeyFor(slug)));
  } catch {
    return null;
  }
}

export function writeFocusSession(
  slug: string,
  session: MyWorkFocusSession,
  storage?: Pick<Storage, 'setItem'> | null,
): void {
  const store = resolveWriteStorage(storage);
  if (!store) return;
  try {
    store.setItem(storageKeyFor(slug), JSON.stringify(session));
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

export function clearFocusSession(
  slug: string,
  storage?: Pick<Storage, 'removeItem'> | null,
): void {
  const store = resolveRemoveStorage(storage);
  if (!store) return;
  try {
    store.removeItem(storageKeyFor(slug));
  } catch {
    // Ignore storage access errors.
  }
}

export function createFocusSession(input: CreateFocusSessionInput): MyWorkFocusSession {
  const durationSeconds = clampDurationSeconds(input.durationSeconds ?? DEFAULT_FOCUS_SECONDS);
  const autoStart = input.autoStart ?? true;
  const nowMs = input.nowMs ?? Date.now();
  const projectId =
    input.targetKind === 'task' && typeof input.projectId === 'string' && input.projectId.trim() !== ''
      ? input.projectId
      : null;

  return {
    targetKind: input.targetKind,
    targetId: input.targetId,
    projectId,
    title: input.title,
    mode: 'focus',
    durationSeconds,
    remainingSeconds: durationSeconds,
    running: autoStart,
    startedAtMs: autoStart ? nowMs : null,
    completedPomodoros: Math.max(0, Math.floor(input.completedPomodoros ?? 0)),
    syncProjectTime: projectId !== null && input.syncProjectTime === true,
    activeTimeEntryId: null,
  };
}

export function pauseFocusSession(session: MyWorkFocusSession, nowMs: number = Date.now()): MyWorkFocusSession {
  const remainingSeconds = computeRemainingSeconds(session, nowMs);
  return {
    ...session,
    remainingSeconds,
    running: false,
    startedAtMs: null,
  };
}

export function resumeFocusSession(session: MyWorkFocusSession, nowMs: number = Date.now()): MyWorkFocusSession {
  if (session.running && session.startedAtMs !== null) {
    return session;
  }
  const safeRemaining =
    session.remainingSeconds > 0
      ? Math.min(session.durationSeconds, Math.floor(session.remainingSeconds))
      : session.durationSeconds;
  return {
    ...session,
    remainingSeconds: safeRemaining,
    running: true,
    startedAtMs: nowMs,
  };
}

export function advanceFocusPhase(
  session: MyWorkFocusSession,
  options: AdvanceFocusPhaseOptions = {},
): MyWorkFocusSession {
  const autoStart = options.autoStart ?? false;
  const nowMs = options.nowMs ?? Date.now();
  const countCompletion = session.mode === 'focus' && options.completed !== false;
  const completedPomodoros = countCompletion ? session.completedPomodoros + 1 : session.completedPomodoros;

  const nextMode: MyWorkFocusMode =
    options.nextMode ??
    (session.mode === 'focus'
      ? countCompletion && completedPomodoros > 0 && completedPomodoros % LONG_BREAK_EVERY_POMODOROS === 0
        ? 'long_break'
        : 'short_break'
      : 'focus');

  const nextDuration =
    nextMode === 'short_break'
      ? SHORT_BREAK_SECONDS
      : nextMode === 'long_break'
        ? LONG_BREAK_SECONDS
        : options.focusDurationSeconds !== undefined
          ? clampDurationSeconds(options.focusDurationSeconds)
          : session.mode === 'focus'
            ? clampDurationSeconds(session.durationSeconds)
            : DEFAULT_FOCUS_SECONDS;

  return {
    ...session,
    mode: nextMode,
    durationSeconds: nextDuration,
    remainingSeconds: nextDuration,
    running: autoStart,
    startedAtMs: autoStart ? nowMs : null,
    completedPomodoros,
  };
}
