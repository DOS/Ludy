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

export function isRecordingHotkeysPhase(phase: CapturePhase): boolean {
  return phase === 'recording' || phase === 'paused';
}

export function formatRecordingHotkeysError(
  failures: readonly RecordingHotkeyFailure[],
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (failures.length === 0) return null;
  const details = failures
    .map((item) => `${ACTION_LABELS_VI[item.action]} (${formatAcceleratorLabel(item.accelerator, platform)})`)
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
  const log = options.log ?? (() => undefined);
  const entries = new Map<RecordingHotkeyAction, { accelerator: string; registered: boolean; blockedByConflict: boolean }>();
  let active = false;
  let pauseInFlight = false;
  let pauseGeneration = 0;

  const logActionFailure = (action: RecordingHotkeyAction, error: unknown): void => {
    log(`recording hotkey (${action}) failed: ${error instanceof Error ? error.message : String(error)}`);
  };

  const safeUnregister = (accelerator: string): void => {
    try {
      options.shortcut.unregister(accelerator);
    } catch (error: unknown) {
      log(`recording hotkey unregister failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const safeRegister = (accelerator: string, cb: () => void): boolean => {
    try {
      return options.shortcut.register(accelerator, cb);
    } catch (error: unknown) {
      log(`recording hotkey register failed: ${error instanceof Error ? error.message : String(error)}`);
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
    active = false;
    pauseGeneration += 1;
    pauseInFlight = false;
    for (const action of RECORDING_HOTKEY_ACTIONS) {
      const entry = entries.get(action);
      if (entry?.registered) {
        safeUnregister(entry.accelerator);
      }
    }
    entries.clear();
  };

  const resolveDesired = (raw: string): { valid: boolean; accelerator: string } => {
    const checked = validateAccelerator(raw);
    return checked.ok ? { valid: true, accelerator: checked.accelerator } : { valid: false, accelerator: raw.trim() };
  };

  const sync = (input: RecordingHotkeysSyncInput): RecordingHotkeysStatus => {
    if (!input.signedIn || !isRecordingHotkeysPhase(input.phase) || !input.config.enabled) {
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
        if (existing.registered) safeUnregister(existing.accelerator);
        entries.delete(action);
      }
    }

    const usedKeys = new Set<string>();
    if (quickAddKey !== null) usedKeys.add(quickAddKey);
    for (const action of RECORDING_HOTKEY_ACTIONS) {
      const kept = entries.get(action);
      if (kept?.registered) {
        const key = acceleratorConflictKey(kept.accelerator, platform);
        if (usedKeys.has(key)) {
          safeUnregister(kept.accelerator);
          entries.delete(action);
        } else {
          usedKeys.add(key);
        }
      }
    }

    // Step 2: register any missing entries without re-probing unchanged failed bindings on periodic timer ticks.
    active = true;
    for (const action of RECORDING_HOTKEY_ACTIONS) {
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
        if (action === 'pause') {
          if (pauseInFlight) return;
          pauseInFlight = true;
          pauseGeneration += 1;
          const generation = pauseGeneration;
          try {
            void Promise.resolve(dispatchAction(action))
              .catch((error: unknown) => {
                logActionFailure(action, error);
              })
              .finally(() => {
                if (pauseGeneration === generation) {
                  pauseInFlight = false;
                }
              });
          } catch (error: unknown) {
            if (pauseGeneration === generation) {
              pauseInFlight = false;
            }
            logActionFailure(action, error);
          }
          return;
        }
        try {
          void Promise.resolve(dispatchAction(action)).catch((error: unknown) => {
            logActionFailure(action, error);
          });
        } catch (error: unknown) {
          logActionFailure(action, error);
        }
      });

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
