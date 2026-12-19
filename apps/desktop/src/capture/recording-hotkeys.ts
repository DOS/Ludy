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
const CONTROL_AND_BIDI_RE = /[\p{Cc}\p{Cs}\u00AD\u061C\u200B\u200C\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]+/gu;

function sanitizeAcceleratorLabelInput(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(CONTROL_WHITESPACE_RE, ' ')
    .replace(CONTROL_AND_BIDI_RE, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function describeError(error: unknown): string {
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
  if (failures.length === 0) return null;
  const details = failures
    .map((item) => {
      const actionLabel = ACTION_LABELS_VI[item.action];
      const cleaned = sanitizeAcceleratorLabelInput(item.accelerator);
      const formatted = cleaned.length > 0 ? formatAcceleratorLabel(cleaned, platform).trim() : '';
      return formatted.length > 0 ? `${actionLabel} (${formatted})` : actionLabel;
    })
    .join(', ');
  return `Không đăng ký được phím tắt ghi âm ${details} vì đang bị ứng dụng khác dùng.`;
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
      rawLog(message);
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
    const checked = validateAccelerator(raw);
    return checked.ok ? { valid: true, accelerator: checked.accelerator } : { valid: false, accelerator: raw.trim() };
  };

  const sync = (input: RecordingHotkeysSyncInput): RecordingHotkeysStatus => {
    const mySyncGen = ++syncGeneration;
    const rawInput: unknown = input;
    if (rawInput === null || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      unregisterAll();
      return buildStatus();
    }
    const rawConfig: unknown = input.config;
    if (
      input.signedIn !== true ||
      !isRecordingHotkeysPhase(input.phase) ||
      rawConfig === null ||
      typeof rawConfig !== 'object' ||
      Array.isArray(rawConfig) ||
      input.config.enabled !== true
    ) {
      unregisterAll();
      return buildStatus();
    }

    const desiredByAction: Record<RecordingHotkeyAction, { valid: boolean; accelerator: string }> = {
      bookmark: resolveDesired(input.config.bookmark),
      note: resolveDesired(input.config.note),
      pause: resolveDesired(input.config.pause),
    };

    const quickAddChecked =
      typeof input.quickAddAccelerator === 'string' && input.quickAddAccelerator.trim().length > 0
        ? validateAccelerator(input.quickAddAccelerator)
        : null;
    const quickAddKey = quickAddChecked?.ok ? acceleratorConflictKey(quickAddChecked.accelerator, platform) : null;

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
        existing.accelerator !== target.accelerator ||
        existing.blockedByConflict ||
        (input.retryFailed === true && !existing.registered);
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
