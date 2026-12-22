// SPDX-License-Identifier: AGPL-3.0-only
// Dynamic global hotkey lifecycle for active desktop recordings (bookmark, quick note focus, pause/resume).
// Registers shortcuts strictly while signed in and actively recording or paused, and unregisters immediately otherwise.
import { acceleratorConflictKey, formatAcceleratorLabel, validateAccelerator } from '../prefs.ts';
import type { CapturePhase } from '../tray-model.ts';

export const RECORDING_HOTKEY_ACTIONS = ['bookmark', 'note', 'pause'] as const;
export type RecordingHotkeyAction = (typeof RECORDING_HOTKEY_ACTIONS)[number];

export interface RecordingHotkeyConfig {
  enabled: boolean;
  bookmark: string;
  note: string;
  pause: string;
}

export interface GlobalShortcutAdapter {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
}

export interface RecordingHotkeyHandlers {
  onBookmark(): void | Promise<unknown>;
  onQuickNoteFocus(): void | Promise<unknown>;
  onTogglePause(): void | Promise<unknown>;
}

export interface RecordingHotkeyFailure {
  action: RecordingHotkeyAction;
  accelerator: string;
}

export interface RecordingHotkeysStatus {
  active: boolean;
  registered: Partial<Record<RecordingHotkeyAction, string>>;
  failures: readonly RecordingHotkeyFailure[];
}

export interface RecordingHotkeysSyncInput {
  signedIn: boolean;
  phase: CapturePhase;
  config: RecordingHotkeyConfig;
  quickAddAccelerator?: string;
  retryFailed?: boolean;
}

export interface RecordingHotkeysManager {
  sync(input: RecordingHotkeysSyncInput): RecordingHotkeysStatus;
  unregisterAll(): void;
  status(): RecordingHotkeysStatus;
}

const ACTION_LABELS_VI: Readonly<Record<RecordingHotkeyAction, string>> = {
  bookmark: 'Đánh dấu',
  note: 'Ghi chú nhanh',
  pause: 'Tạm dừng/Tiếp tục',
};

const CONTROL_WHITESPACE_RE = /[\t\n\r\v\f\u0085\u2028\u2029]+/g;
// Strips C0/C1 controls, lone surrogates, every format char (BiDi overrides/isolates, zero-width, soft hyphen, BOM,
// Unicode Tags), the U+E0000 tag block start, and invisible blank fillers that render as nothing (#11302).
const CONTROL_AND_BIDI_RE =
  /[\p{Cc}\p{Cs}\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;

/** Upper bound on raw UTF-16 units scanned before sanitizing, so hostile megabyte strings stay cheap. */
const MAX_RAW_SCAN_UNITS = 4096;
/** Accelerators are at most 64 chars after validation, so a longer label is never meaningful. */
const MAX_ACCELERATOR_LABEL_CODE_POINTS = 64;
/** Diagnostic error detail kept in a log line. */
const MAX_ERROR_DETAIL_CODE_POINTS = 300;
/** Whole log line cap, applied after composing the message. */
const MAX_LOG_LINE_CODE_POINTS = 512;
/** Failure items scanned by formatRecordingHotkeysError; status() never yields more than one per action. */
const MAX_FAILURE_ITEMS_SCANNED = 32;
/** Distinct failure details rendered in the banner. */
const MAX_FAILURE_DETAILS = 8;

function capCodePoints(value: string, max: number): string {
  if (value.length <= max) return value;
  const points = Array.from(value);
  return points.length <= max ? value : points.slice(0, max).join('').trimEnd();
}

/** NFC-normalizes, strips control/BiDi/format/tag/invisible-filler characters, collapses whitespace, and caps length. */
function sanitizeDisplayText(raw: unknown, maxCodePoints: number): string {
  if (typeof raw !== 'string') return '';
  let text = raw.length > MAX_RAW_SCAN_UNITS ? raw.slice(0, MAX_RAW_SCAN_UNITS) : raw;
  // Drop lone surrogates (including one split by the scan cap) before normalizing.
  text = text.replace(/\p{Cs}/gu, '');
  try {
    text = text.normalize('NFC');
  } catch {
    // normalize() only throws on a bad form argument; keep the un-normalized text.
  }
  text = text
    .replace(CONTROL_WHITESPACE_RE, ' ')
    .replace(CONTROL_AND_BIDI_RE, '')
    .replace(/\s+/gu, ' ')
    .trim();
  return capCodePoints(text, maxCodePoints);
}

function sanitizeAcceleratorLabelInput(raw: unknown): string {
  return sanitizeDisplayText(raw, MAX_ACCELERATOR_LABEL_CODE_POINTS);
}

/** Reads an own data or accessor property without letting a throwing getter escape. */
function readOwn(target: object, key: string): { ok: true; value: unknown } | { ok: false } {
  try {
    if (!Object.hasOwn(target, key)) return { ok: true, value: undefined };
    return { ok: true, value: (target as Record<string, unknown>)[key] };
  } catch {
    return { ok: false };
  }
}

function isPlainRecord(value: unknown): value is object {
  if (value === null || typeof value !== 'object') return false;
  try {
    return !Array.isArray(value);
  } catch {
    // A revoked Proxy throws from Array.isArray; treat it as malformed.
    return false;
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function describeError(error: unknown): string {
  return sanitizeDisplayText(describeErrorRaw(error), MAX_ERROR_DETAIL_CODE_POINTS);
}

function describeErrorRaw(error: unknown): string {
  if (error instanceof Error) {
    try {
      return typeof error.message === 'string' ? error.message : String(error.message);
    } catch {
      return 'Error';
    }
  }
  try {
    return String(error);
  } catch {
    return 'Unknown error';
  }
}

export function isRecordingHotkeysPhase(phase: CapturePhase): boolean {
  return phase === 'recording' || phase === 'paused';
}

export function formatRecordingHotkeysError(
  failures: readonly RecordingHotkeyFailure[],
  platform: NodeJS.Platform = process.platform,
): string | null {
  const raw: unknown = failures;
  let length: number;
  try {
    if (!Array.isArray(raw)) return null;
    length = raw.length;
  } catch {
    return null;
  }
  const list = raw as readonly unknown[];
  const seen = new Set<string>();
  const details: string[] = [];
  const scanLimit = Math.min(length, MAX_FAILURE_ITEMS_SCANNED);
  for (let index = 0; index < scanLimit && details.length < MAX_FAILURE_DETAILS; index += 1) {
    let item: unknown;
    try {
      item = list[index];
    } catch {
      continue;
    }
    if (!isPlainRecord(item)) continue;
    const actionRead = readOwn(item, 'action');
    if (!actionRead.ok || typeof actionRead.value !== 'string' || !Object.hasOwn(ACTION_LABELS_VI, actionRead.value)) {
      continue;
    }
    const action = actionRead.value as RecordingHotkeyAction;
    const acceleratorRead = readOwn(item, 'accelerator');
    const cleaned = acceleratorRead.ok ? sanitizeAcceleratorLabelInput(acceleratorRead.value) : '';
    let formatted = '';
    if (cleaned.length > 0) {
      try {
        formatted = sanitizeAcceleratorLabelInput(formatAcceleratorLabel(cleaned, platform));
      } catch {
        formatted = '';
      }
    }
    const dedupeKey = `${action}\u0000${formatted}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const actionLabel = ACTION_LABELS_VI[action];
    details.push(formatted.length > 0 ? `${actionLabel} (${formatted})` : actionLabel);
  }
  if (details.length === 0) return null;
  return `Không đăng ký được phím tắt ghi âm ${details.join(', ')} vì đang bị ứng dụng khác dùng.`;
}

export function createRecordingHotkeysManager(options: {
  shortcut: GlobalShortcutAdapter;
  handlers: RecordingHotkeyHandlers;
  platform?: NodeJS.Platform;
  log?: (message: string) => void;
}): RecordingHotkeysManager {
  const platform = options.platform ?? process.platform;
  const rawLog = options.log;
  const entries = new Map<RecordingHotkeyAction, { accelerator: string; registered: boolean; blockedByConflict: boolean }>();
  let active = false;
  let syncGeneration = 0;
  const actionInFlight: Record<RecordingHotkeyAction, boolean> = {
    bookmark: false,
    note: false,
    pause: false,
  };
  const actionGeneration: Record<RecordingHotkeyAction, number> = {
    bookmark: 0,
    note: 0,
    pause: 0,
  };

  const resetActionLock = (action: RecordingHotkeyAction): void => {
    actionGeneration[action] += 1;
    actionInFlight[action] = false;
  };

  const resetAllActionLocks = (): void => {
    for (const action of RECORDING_HOTKEY_ACTIONS) {
      resetActionLock(action);
    }
  };

  const safeLog = (message: string): void => {
    if (typeof rawLog !== 'function') return;
    try {
      rawLog(sanitizeDisplayText(message, MAX_LOG_LINE_CODE_POINTS));
    } catch {
      // Never let a throwing logger abort shortcut cleanup or action error handling.
    }
  };

  const logActionFailure = (action: RecordingHotkeyAction, error: unknown): void => {
    safeLog(`recording hotkey (${action}) failed: ${describeError(error)}`);
  };

  const safeUnregister = (accelerator: string): void => {
    try {
      options.shortcut.unregister(accelerator);
    } catch (error: unknown) {
      safeLog(`recording hotkey unregister failed: ${describeError(error)}`);
    }
  };

  const safeRegister = (accelerator: string, cb: () => void): boolean => {
    try {
      return Boolean(options.shortcut.register(accelerator, cb));
    } catch (error: unknown) {
      safeLog(`recording hotkey register failed: ${describeError(error)}`);
      return false;
    }
  };

  const dispatchAction = (action: RecordingHotkeyAction): void | Promise<unknown> => {
    switch (action) {
      case 'bookmark':
        return options.handlers.onBookmark();
      case 'note':
        return options.handlers.onQuickNoteFocus();
      case 'pause':
        return options.handlers.onTogglePause();
    }
  };

  const buildStatus = (): RecordingHotkeysStatus => {
    const registered: Partial<Record<RecordingHotkeyAction, string>> = {};
    const failures: RecordingHotkeyFailure[] = [];
    for (const action of RECORDING_HOTKEY_ACTIONS) {
      const entry = entries.get(action);
      if (!entry) continue;
      if (entry.registered) registered[action] = entry.accelerator;
      else failures.push({ action, accelerator: entry.accelerator });
    }
    return { active, registered, failures };
  };

  const unregisterAll = (): void => {
    const myGen = ++syncGeneration;
    active = false;
    resetAllActionLocks();
    for (const action of RECORDING_HOTKEY_ACTIONS) {
      const entry = entries.get(action);
      if (!entry) continue;
      entries.delete(action);
      if (entry.registered) {
        safeUnregister(entry.accelerator);
        if (syncGeneration !== myGen) {
          return;
        }
      }
    }
    entries.clear();
  };

  const resolveDesired = (raw: unknown): { valid: boolean; accelerator: string } => {
    if (typeof raw !== 'string') {
      return { valid: false, accelerator: '' };
    }
    let checked: ReturnType<typeof validateAccelerator>;
    try {
      checked = validateAccelerator(raw);
    } catch {
      return { valid: false, accelerator: sanitizeAcceleratorLabelInput(raw) };
    }
    return checked.ok
      ? { valid: true, accelerator: checked.accelerator }
      : { valid: false, accelerator: sanitizeAcceleratorLabelInput(raw) };
  };

  /** Snapshots every sync field getter-safely; null means the payload is malformed and hotkeys must fail closed. */
  const readSyncInput = (
    rawInput: unknown,
  ): {
    signedIn: unknown;
    phase: unknown;
    enabled: unknown;
    bookmark: unknown;
    note: unknown;
    pause: unknown;
    quickAddAccelerator: unknown;
    retryFailed: unknown;
  } | null => {
    if (!isPlainRecord(rawInput)) return null;
    const signedIn = readOwn(rawInput, 'signedIn');
    const phase = readOwn(rawInput, 'phase');
    const config = readOwn(rawInput, 'config');
    const quickAdd = readOwn(rawInput, 'quickAddAccelerator');
    const retryFailed = readOwn(rawInput, 'retryFailed');
    if (!signedIn.ok || !phase.ok || !config.ok || !quickAdd.ok || !retryFailed.ok) return null;
    if (!isPlainRecord(config.value)) return null;
    const enabled = readOwn(config.value, 'enabled');
    const bookmark = readOwn(config.value, 'bookmark');
    const note = readOwn(config.value, 'note');
    const pause = readOwn(config.value, 'pause');
    if (!enabled.ok || !bookmark.ok || !note.ok || !pause.ok) return null;
    return {
      signedIn: signedIn.value,
      phase: phase.value,
      enabled: enabled.value,
      bookmark: bookmark.value,
      note: note.value,
      pause: pause.value,
      quickAddAccelerator: quickAdd.value,
      retryFailed: retryFailed.value,
    };
  };

  const sync = (input: RecordingHotkeysSyncInput): RecordingHotkeysStatus => {
    const mySyncGen = ++syncGeneration;
    const snapshot = readSyncInput(input);
    if (
      snapshot === null ||
      snapshot.signedIn !== true ||
      typeof snapshot.phase !== 'string' ||
      !isRecordingHotkeysPhase(snapshot.phase as CapturePhase) ||
      snapshot.enabled !== true
    ) {
      unregisterAll();
      return buildStatus();
    }

    const desiredByAction: Record<RecordingHotkeyAction, { valid: boolean; accelerator: string }> = {
      bookmark: resolveDesired(snapshot.bookmark),
      note: resolveDesired(snapshot.note),
      pause: resolveDesired(snapshot.pause),
    };

    const quickAddRaw = snapshot.quickAddAccelerator;
    let quickAddChecked: ReturnType<typeof validateAccelerator> | null = null;
    if (typeof quickAddRaw === 'string' && quickAddRaw.trim().length > 0) {
      try {
        quickAddChecked = validateAccelerator(quickAddRaw);
      } catch {
        quickAddChecked = null;
      }
    }
    const quickAddKey = quickAddChecked?.ok ? acceleratorConflictKey(quickAddChecked.accelerator, platform) : null;
    const retryFailed = snapshot.retryFailed === true;

    // Step 1: unregister any changed, invalid, retried, or conflicting entries before registering new shortcuts.
    for (const action of RECORDING_HOTKEY_ACTIONS) {
      const existing = entries.get(action);
      if (!existing) continue;
      const target = desiredByAction[action];
      const conflictWithQuickAdd =
        quickAddKey !== null && target.valid && acceleratorConflictKey(target.accelerator, platform) === quickAddKey;
      const shouldDrop =
        !target.valid ||
        conflictWithQuickAdd ||
        // Aliases that map to the same physical shortcut on this OS (e.g. Command vs CommandOrControl on macOS)
        // keep the live registration instead of churning unregister/register during a recording.
        (existing.accelerator !== target.accelerator &&
          (!existing.registered ||
            !target.valid ||
            acceleratorConflictKey(existing.accelerator, platform) !==
              acceleratorConflictKey(target.accelerator, platform))) ||
        existing.blockedByConflict ||
        (retryFailed && !existing.registered);
      if (shouldDrop) {
        resetActionLock(action);
        entries.delete(action);
        if (existing.registered) {
          safeUnregister(existing.accelerator);
          if (syncGeneration !== mySyncGen) {
            return buildStatus();
          }
        }
      }
    }

    const usedKeys = new Set<string>();
    if (quickAddKey !== null) usedKeys.add(quickAddKey);
    for (const action of RECORDING_HOTKEY_ACTIONS) {
      const kept = entries.get(action);
      if (kept?.registered) {
        const key = acceleratorConflictKey(kept.accelerator, platform);
        if (usedKeys.has(key)) {
          resetActionLock(action);
          entries.delete(action);
          safeUnregister(kept.accelerator);
          if (syncGeneration !== mySyncGen) {
            return buildStatus();
          }
        } else {
          usedKeys.add(key);
        }
      }
    }

    // Step 2: register any missing entries without re-probing unchanged failed bindings on periodic timer ticks.
    active = true;
    for (const action of RECORDING_HOTKEY_ACTIONS) {
      if (syncGeneration !== mySyncGen || !active) {
        return buildStatus();
      }
      const existing = entries.get(action);
      if (existing) {
        if (!existing.registered) {
          const existingCheck = validateAccelerator(existing.accelerator);
          if (existingCheck.ok) {
            usedKeys.add(acceleratorConflictKey(existingCheck.accelerator, platform));
          }
        }
        continue;
      }

      const target = desiredByAction[action];
      if (!target.valid) {
        entries.set(action, { accelerator: target.accelerator, registered: false, blockedByConflict: false });
        continue;
      }

      const key = acceleratorConflictKey(target.accelerator, platform);
      if (usedKeys.has(key)) {
        entries.set(action, { accelerator: target.accelerator, registered: false, blockedByConflict: true });
        continue;
      }
      usedKeys.add(key);

      const canonical = target.accelerator;
      const ok = safeRegister(canonical, () => {
        const current = entries.get(action);
        if (!active || !current || !current.registered || current.accelerator !== canonical) return;
        if (actionInFlight[action]) return;
        actionInFlight[action] = true;
        actionGeneration[action] += 1;
        const generation = actionGeneration[action];
        try {
          const result = dispatchAction(action);
          if (isPromiseLike(result)) {
            void Promise.resolve(result)
              .catch((error: unknown) => {
                logActionFailure(action, error);
              })
              .finally(() => {
                if (actionGeneration[action] === generation) {
                  actionInFlight[action] = false;
                }
              });
          } else if (actionGeneration[action] === generation) {
            actionInFlight[action] = false;
          }
        } catch (error: unknown) {
          if (actionGeneration[action] === generation) {
            actionInFlight[action] = false;
          }
          logActionFailure(action, error);
        }
      });

      if (syncGeneration !== mySyncGen || !active) {
        const ownedByCurrentState =
          active &&
          RECORDING_HOTKEY_ACTIONS.some((otherAction) => {
            const currentEntry = entries.get(otherAction);
            return (
              currentEntry?.registered === true &&
              (currentEntry.accelerator === canonical ||
                acceleratorConflictKey(currentEntry.accelerator, platform) === key)
            );
          });
        if (ok && !ownedByCurrentState) {
          safeUnregister(canonical);
        }
        return buildStatus();
      }

      entries.set(action, { accelerator: canonical, registered: ok, blockedByConflict: false });
    }

    return buildStatus();
  };

  return {
    sync,
    unregisterAll,
    status: buildStatus,
  };
}
