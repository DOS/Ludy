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

const ACTION_LABELS_VI: Readonly<Record<RecordingHotkeyAction, string>> = Object.freeze({
  bookmark: 'Đánh dấu',
  note: 'Ghi chú nhanh',
  pause: 'Tạm dừng/Tiếp tục',
});

const MAX_ACCELERATOR_LABEL_SCAN = 1024;
const MAX_ACCELERATOR_LABEL_CP = 64;
const MAX_ERROR_LOG_SCAN = 2048;
const MAX_ERROR_LOG_CP = 200;
const MAX_LOG_LINE_CP = 512;
const MAX_FAILURES_SCAN = 32;

const CONTROL_WHITESPACE_RE = /[\t\n\r\v\f\u0085\u2028\u2029]+/g;
// Strip C0/C1 controls, format chars (\p{Cf}: includes U+00AD, U+061C, U+180E, U+200B-U+200F, U+202A-U+202E,
// U+2060-U+2069, U+FEFF, U+FFF9-U+FFFB, U+E0001-U+E007F), full Unicode Tags block (U+E0000-U+E007F),
// lone surrogates (\p{Cs}), invisible fillers (including Khmer U+17B4/U+17B5), and variation selectors.
const CONTROL_AND_BIDI_RE =
  /(?:[\p{Cc}\p{Cf}\p{Cs}\u115F\u1160\u17B4\u17B5\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]|\u034F|[\u180B-\u180D]|[\uFE00-\uFE0F]|[\u{E0100}-\u{E01EF}])+/gu;

function clampCodePoints(value: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0 || value.length === 0) return '';
  let count = 0;
  let i = 0;
  while (i < value.length) {
    const code = value.charCodeAt(i);
    const step =
      code >= 0xd800 &&
      code <= 0xdbff &&
      i + 1 < value.length &&
      value.charCodeAt(i + 1) >= 0xdc00 &&
      value.charCodeAt(i + 1) <= 0xdfff
        ? 2
        : 1;
    if (count + 1 > maxCodePoints) {
      return value.slice(0, i).trimEnd();
    }
    count += 1;
    i += step;
  }
  return value;
}

function sanitizeSingleLineText(raw: string, maxCodePoints: number, maxScan: number): string {
  const bounded = raw.length > maxScan ? raw.slice(0, maxScan) : raw;
  let cleaned = bounded.replace(CONTROL_WHITESPACE_RE, ' ').replace(CONTROL_AND_BIDI_RE, '');
  try {
    cleaned = cleaned.normalize('NFC');
  } catch {
    // normalize() only throws on an invalid form; keep cleaned text.
  }
  cleaned = cleaned.replace(/\s+/gu, ' ').trim();
  return clampCodePoints(cleaned, maxCodePoints);
}

function sanitizeAcceleratorLabelInput(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return sanitizeSingleLineText(raw, MAX_ACCELERATOR_LABEL_CP, MAX_ACCELERATOR_LABEL_SCAN);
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
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    return false;
  }
  try {
    return typeof (value as { then?: unknown }).then === 'function';
  } catch {
    return false;
  }
}

function describeError(error: unknown): string {
  let isErr = false;
  try {
    isErr = error instanceof Error;
  } catch {
    return 'Unknown error';
  }
  if (isErr) {
    try {
      const msg: unknown = (error as Error).message;
      const raw = typeof msg === 'string' ? msg : String(msg);
      const sanitized = sanitizeSingleLineText(raw, MAX_ERROR_LOG_CP, MAX_ERROR_LOG_SCAN);
      return sanitized.length > 0 ? sanitized : 'Error';
    } catch {
      return 'Error';
    }
  }
  try {
    const raw = String(error);
    const sanitized = sanitizeSingleLineText(raw, MAX_ERROR_LOG_CP, MAX_ERROR_LOG_SCAN);
    return sanitized.length > 0 ? sanitized : 'Unknown error';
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
  let rawLen: unknown;
  try {
    if (!Array.isArray(failures)) return null;
    rawLen = failures.length;
  } catch {
    return null;
  }
  if (typeof rawLen !== 'number' || !Number.isFinite(rawLen) || rawLen <= 0) return null;

  const safePlatform: NodeJS.Platform = typeof platform === 'string' ? platform : process.platform;
  const details: string[] = [];
  const seenActions = new Set<RecordingHotkeyAction>();
  const scanLimit = Math.min(Math.floor(rawLen), MAX_FAILURES_SCAN);

  for (let i = 0; i < scanLimit && seenActions.size < RECORDING_HOTKEY_ACTIONS.length; i += 1) {
    let item: unknown;
    try {
      item = failures[i];
    } catch {
      continue;
    }
    if (!isPlainRecord(item)) continue;

    const actionRead = readOwn(item, 'action');
    if (!actionRead.ok || typeof actionRead.value !== 'string' || !Object.hasOwn(ACTION_LABELS_VI, actionRead.value)) {
      continue;
    }
    const action = actionRead.value as RecordingHotkeyAction;
    if (seenActions.has(action)) continue;
    seenActions.add(action);

    const acceleratorRead = readOwn(item, 'accelerator');
    const cleaned = acceleratorRead.ok ? sanitizeAcceleratorLabelInput(acceleratorRead.value) : '';
    let formatted = '';
    if (cleaned.length > 0) {
      try {
        formatted = sanitizeAcceleratorLabelInput(formatAcceleratorLabel(cleaned, safePlatform));
      } catch {
        formatted = '';
      }
    }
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
  const shortcut = options.shortcut;
  const handlers = options.handlers;
  const platform = options.platform ?? process.platform;
  const rawLog = options.log;
  const entries = new Map<
    RecordingHotkeyAction,
    { accelerator: string; registered: boolean; blockedByConflict: boolean; invalid: boolean }
  >();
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
      rawLog(sanitizeSingleLineText(message, MAX_LOG_LINE_CP, MAX_ERROR_LOG_SCAN));
    } catch {
      // Never let a throwing logger abort shortcut cleanup or action error handling.
    }
  };

  const logActionFailure = (action: RecordingHotkeyAction, error: unknown): void => {
    safeLog(`recording hotkey (${action}) failed: ${describeError(error)}`);
  };

  const safeUnregister = (accelerator: string): void => {
    try {
      shortcut.unregister(accelerator);
    } catch (error: unknown) {
      safeLog(`recording hotkey unregister failed: ${describeError(error)}`);
    }
  };

  const safeRegister = (accelerator: string, cb: () => void): boolean => {
    try {
      return Boolean(shortcut.register(accelerator, cb));
    } catch (error: unknown) {
      safeLog(`recording hotkey register failed: ${describeError(error)}`);
      return false;
    }
  };

  const dispatchAction = (action: RecordingHotkeyAction): void | Promise<unknown> => {
    switch (action) {
      case 'bookmark':
        return handlers.onBookmark();
      case 'note':
        return handlers.onQuickNoteFocus();
      case 'pause':
        return handlers.onTogglePause();
    }
  };

  const isOwnedByCurrentState = (accelerator: string, key: string): boolean =>
    active &&
    RECORDING_HOTKEY_ACTIONS.some((otherAction) => {
      const currentEntry = entries.get(otherAction);
      return (
        currentEntry?.registered === true &&
        (currentEntry.accelerator === accelerator ||
          acceleratorConflictKey(currentEntry.accelerator, platform) === key)
      );
    });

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
    const toUnregister: string[] = [];
    for (const action of RECORDING_HOTKEY_ACTIONS) {
      const entry = entries.get(action);
      if (entry?.registered) {
        toUnregister.push(entry.accelerator);
      }
    }
    entries.clear();
    for (const accelerator of toUnregister) {
      if (syncGeneration !== myGen) {
        const key = acceleratorConflictKey(accelerator, platform);
        if (!isOwnedByCurrentState(accelerator, key)) {
          safeUnregister(accelerator);
        }
        continue;
      }
      safeUnregister(accelerator);
    }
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
    if (checked.ok) {
      return { valid: true, accelerator: checked.accelerator };
    }
    return { valid: false, accelerator: sanitizeAcceleratorLabelInput(raw) };
  };

  /** Snapshots sync fields getter-safely as own properties; null means malformed and hotkeys must fail closed. */
  const readSyncInput = (
    rawInput: unknown,
  ): {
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
    if (!signedIn.ok || !phase.ok || !config.ok) return null;
    if (
      signedIn.value !== true ||
      typeof phase.value !== 'string' ||
      !isRecordingHotkeysPhase(phase.value as CapturePhase) ||
      !isPlainRecord(config.value)
    ) {
      return null;
    }
    const enabled = readOwn(config.value, 'enabled');
    if (!enabled.ok || enabled.value !== true) return null;
    const bookmark = readOwn(config.value, 'bookmark');
    const note = readOwn(config.value, 'note');
    const pause = readOwn(config.value, 'pause');
    const quickAdd = readOwn(rawInput, 'quickAddAccelerator');
    const retryFailed = readOwn(rawInput, 'retryFailed');
    if (!bookmark.ok || !note.ok || !pause.ok || !quickAdd.ok || !retryFailed.ok) return null;
    return {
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
    if (snapshot === null) {
      unregisterAll();
      return buildStatus();
    }

    if (syncGeneration !== mySyncGen) {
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
      // Aliases that map to the same physical shortcut on this OS (e.g. Command vs CommandOrControl on macOS)
      // keep the live registration instead of churning unregister/register during a recording.
      const aliasEquivalentLive =
        existing.registered &&
        !existing.invalid &&
        target.valid &&
        acceleratorConflictKey(existing.accelerator, platform) === acceleratorConflictKey(target.accelerator, platform);
      const shouldDrop =
        !target.valid ||
        existing.invalid ||
        conflictWithQuickAdd ||
        (existing.accelerator !== target.accelerator && !aliasEquivalentLive) ||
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
        if (!existing.registered && !existing.invalid) {
          let existingCheck: ReturnType<typeof validateAccelerator> | null = null;
          try {
            existingCheck = validateAccelerator(existing.accelerator);
          } catch {
            existingCheck = null;
          }
          if (existingCheck?.ok) {
            usedKeys.add(acceleratorConflictKey(existingCheck.accelerator, platform));
          }
        }
        continue;
      }

      const target = desiredByAction[action];
      if (!target.valid) {
        entries.set(action, {
          accelerator: target.accelerator,
          registered: false,
          blockedByConflict: false,
          invalid: true,
        });
        continue;
      }

      const key = acceleratorConflictKey(target.accelerator, platform);
      if (usedKeys.has(key)) {
        entries.set(action, {
          accelerator: target.accelerator,
          registered: false,
          blockedByConflict: true,
          invalid: false,
        });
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
        if (ok && !isOwnedByCurrentState(canonical, key)) {
          safeUnregister(canonical);
        }
        return buildStatus();
      }

      entries.set(action, {
        accelerator: canonical,
        registered: ok,
        blockedByConflict: false,
        invalid: false,
      });
    }

    return buildStatus();
  };

  return {
    sync,
    unregisterAll,
    status: buildStatus,
  };
}
