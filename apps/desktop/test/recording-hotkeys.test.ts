// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for global recording hotkeys (#9122): prefs validation/conflict rejection, dynamic OS registration lifecycle,
// active-only dispatch (bookmark [mm:ss], pill quick-note focus, pause/resume), Settings UI DOM, preload & main wiring.
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  createCaptureController,
  type CaptureDraft,
  type CaptureSessionInfo,
  type PillViewState,
} from '../src/capture/controller.ts';
import { createDiskRecordingStore } from '../src/capture/live-sender.ts';
import {
  createRecordingHotkeysManager,
  formatRecordingHotkeysError,
  type GlobalShortcutAdapter,
} from '../src/capture/recording-hotkeys.ts';
import { bootPillUi, type PillViewPayload } from '../src/capture/ui/pill-ui.ts';
import { bootSettingsUi, type SettingsViewState } from '../src/capture/ui/settings-ui.ts';
import type { FetchLike } from '../src/exchange.ts';
import {
  acceleratorsConflict,
  createDesktopPrefsController,
  createPrefsStore,
  DEFAULT_DESKTOP_PREFS,
  DEFAULT_QUICK_ADD_ACCELERATOR,
  DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
  DEFAULT_RECORDING_NOTE_ACCELERATOR,
  DEFAULT_RECORDING_PAUSE_ACCELERATOR,
  prefsKeyFor,
  resolveRecordingHotkeysPrefs,
  type DesktopPrefs,
  type DesktopPrefsController,
  type DesktopPrefsSessionInfo,
} from '../src/prefs.ts';
import type { FileIO } from '../src/token-store.ts';
import { testBox } from './support/recording-box.ts';

function memoryIo() {
  const files = new Map<string, Uint8Array>();
  const io: FileIO = {
    read: async (path) => files.get(path) ?? null,
    write: async (path, data) => void files.set(path, data),
    remove: async (path) => void files.delete(path),
  };
  return { io, files };
}

function fakeShortcutRegistry(options?: { failOn?: Set<string>; throwOn?: Set<string> }) {
  const registered = new Map<string, () => void>();
  const registerCalls: string[] = [];
  const unregisterCalls: string[] = [];
  const adapter: GlobalShortcutAdapter = {
    register(accelerator, cb) {
      registerCalls.push(accelerator);
      if (options?.throwOn?.has(accelerator)) {
        throw new Error(`OS rejected ${accelerator}`);
      }
      if (options?.failOn?.has(accelerator)) {
        return false;
      }
      registered.set(accelerator, cb);
      return true;
    },
    unregister(accelerator) {
      unregisterCalls.push(accelerator);
      registered.delete(accelerator);
    },
  };
  return {
    adapter,
    registered,
    registerCalls,
    unregisterCalls,
    trigger(accelerator: string) {
      const cb = registered.get(accelerator);
      if (!cb) throw new Error(`Shortcut ${accelerator} is not registered`);
      cb();
    },
  };
}

describe('recording hotkeys prefs validation and conflict guards (#9122)', () => {
  const session: DesktopPrefsSessionInfo = {
    ludyUrl: 'https://ludy.example.vn',
    orgId: 'org-1',
    orgSlug: 'acme',
    userId: 'user-1',
    notesEnabled: true,
  };

  it('keeps DEFAULT_DESKTOP_PREFS backward-compatible with non-conflicting default recording hotkeys', () => {
    expect(DEFAULT_DESKTOP_PREFS).toEqual({
      notificationsEnabled: false,
      quickAddEnabled: false,
      quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR,
    });
    const resolved = resolveRecordingHotkeysPrefs(DEFAULT_DESKTOP_PREFS);
    expect(resolved).toEqual({
      enabled: false,
      accelerators: {
        bookmark: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
        note: DEFAULT_RECORDING_NOTE_ACCELERATOR,
        pause: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
      },
    });
    const keys = [
      DEFAULT_QUICK_ADD_ACCELERATOR,
      resolved.accelerators.bookmark,
      resolved.accelerators.note,
      resolved.accelerators.pause,
    ];
    for (let i = 0; i < keys.length; i += 1) {
      for (let j = i + 1; j < keys.length; j += 1) {
        expect(acceleratorsConflict(keys[i]!, keys[j]!, 'win32')).toBe(false);
        expect(acceleratorsConflict(keys[i]!, keys[j]!, 'darwin')).toBe(false);
      }
    }
  });

  it('falls back safely when stored prefs.json contains invalid or colliding recording hotkeys', async () => {
    const { io, files } = memoryIo();
    const key = prefsKeyFor({ ludyUrl: session.ludyUrl, orgId: session.orgId ?? null, userId: session.userId ?? null });
    files.set(
      'prefs.json',
      Buffer.from(
        JSON.stringify({
          v: 1,
          profiles: {
            [key]: {
              notificationsEnabled: false,
              quickAddEnabled: true,
              quickAddAccelerator: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
              recordingHotkeysEnabled: true,
              recordingBookmarkAccelerator: 'not-a-valid-key',
              recordingNoteAccelerator: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
              recordingPauseAccelerator: 'CommandOrControl+Alt+N',
              summaryTemplate: 'customer',
            },
          },
        }),
        'utf8',
      ),
    );

    const store = createPrefsStore({ file: 'prefs.json', io });
    const loaded = await store.get(key);
    const resolved = resolveRecordingHotkeysPrefs(loaded);
    expect(resolved.enabled).toBe(true);
    expect(loaded.quickAddAccelerator).toBe(DEFAULT_RECORDING_BOOKMARK_ACCELERATOR);
    expect(loaded.summaryTemplate).toBe('customer');

    const uniqueKeys = new Set([
      loaded.quickAddAccelerator,
      resolved.accelerators.bookmark,
      resolved.accelerators.note,
      resolved.accelerators.pause,
    ]);
    expect(uniqueKeys.size).toBe(4);
  });

  it('rejects invalid accelerators, duplicate recording hotkeys, and Quick Add conflicts across OS aliases', async () => {
    const { io } = memoryIo();
    const store = createPrefsStore({ file: 'prefs.json', io });
    const winController: DesktopPrefsController<DesktopPrefs> = createDesktopPrefsController({
      store,
      platform: 'win32',
      applyCapabilities: () => ({ shortcutError: null }),
      buildState: () => winController.current(),
    });
    await winController.syncSession(session);

    // Invalid accelerator rejected
    const badAcc = await winController.saveSettings(
      {
        notificationsEnabled: false,
        quickAddEnabled: false,
        quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR,
        recordingHotkeysEnabled: true,
        recordingBookmarkAccelerator: 'M',
        recordingNoteAccelerator: DEFAULT_RECORDING_NOTE_ACCELERATOR,
        recordingPauseAccelerator: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
      },
      session,
    );
    expect(badAcc.ok).toBe(false);
    expect(badAcc.ok ? '' : badAcc.error).toContain('Đánh dấu');

    // Duplicate between recording hotkeys (modifier order variant) rejected
    const dupRecording = await winController.saveSettings(
      {
        notificationsEnabled: false,
        quickAddEnabled: false,
        quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR,
        recordingHotkeysEnabled: true,
        recordingBookmarkAccelerator: 'CommandOrControl+Alt+M',
        recordingNoteAccelerator: 'Alt+CommandOrControl+m',
        recordingPauseAccelerator: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
      },
      session,
    );
    expect(dupRecording.ok).toBe(false);
    expect(dupRecording.ok ? '' : dupRecording.error).toContain('Ghi chú nhanh');

    // Windows Control+Alt+M conflicts with CommandOrControl+Alt+M
    const quickAddConflictWin = await winController.saveSettings(
      {
        notificationsEnabled: false,
        quickAddEnabled: true,
        quickAddAccelerator: 'Control+Alt+M',
        recordingHotkeysEnabled: true,
        recordingBookmarkAccelerator: 'CommandOrControl+Alt+M',
        recordingNoteAccelerator: DEFAULT_RECORDING_NOTE_ACCELERATOR,
        recordingPauseAccelerator: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
      },
      session,
    );
    expect(quickAddConflictWin.ok).toBe(false);
    expect(quickAddConflictWin.ok ? '' : quickAddConflictWin.error).toContain('Lưu nhanh');

    // Valid custom hotkeys persist and survive saveSummaryTemplate
    const validSave = await winController.saveSettings(
      {
        notificationsEnabled: false,
        quickAddEnabled: false,
        quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR,
        recordingHotkeysEnabled: true,
        recordingBookmarkAccelerator: 'CommandOrControl+Alt+1',
        recordingNoteAccelerator: 'CommandOrControl+Alt+2',
        recordingPauseAccelerator: 'CommandOrControl+Alt+3',
      },
      session,
    );
    expect(validSave.ok).toBe(true);
    await winController.saveSummaryTemplate('supplier', session);
    expect(resolveRecordingHotkeysPrefs(winController.current())).toEqual({
      enabled: true,
      accelerators: {
        bookmark: 'CommandOrControl+Alt+1',
        note: 'CommandOrControl+Alt+2',
        pause: 'CommandOrControl+Alt+3',
      },
    });
    expect(winController.current().summaryTemplate).toBe('supplier');

    // macOS Command+Alt+P conflicts with CommandOrControl+Alt+P, while Control+Alt+M stays distinct on darwin
    const macStore = createPrefsStore({ file: 'prefs-mac.json', io, platform: 'darwin' });
    const macController: DesktopPrefsController<DesktopPrefs> = createDesktopPrefsController({
      store: macStore,
      platform: 'darwin',
      applyCapabilities: () => ({ shortcutError: null }),
      buildState: () => macController.current(),
    });
    await macController.syncSession(session);
    const quickAddConflictMac = await macController.saveSettings(
      {
        notificationsEnabled: false,
        quickAddEnabled: true,
        quickAddAccelerator: 'Command+Alt+P',
        recordingHotkeysEnabled: true,
        recordingBookmarkAccelerator: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
        recordingNoteAccelerator: DEFAULT_RECORDING_NOTE_ACCELERATOR,
        recordingPauseAccelerator: 'CommandOrControl+Alt+P',
      },
      session,
    );
    expect(quickAddConflictMac.ok).toBe(false);
    expect(quickAddConflictMac.ok ? '' : quickAddConflictMac.error).toContain('Tạm dừng/Tiếp tục');

    const macDistinctSave = await macController.saveSettings(
      {
        notificationsEnabled: false,
        quickAddEnabled: true,
        quickAddAccelerator: 'Control+Alt+M',
        recordingHotkeysEnabled: true,
        recordingBookmarkAccelerator: 'CommandOrControl+Alt+M',
        recordingNoteAccelerator: DEFAULT_RECORDING_NOTE_ACCELERATOR,
        recordingPauseAccelerator: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
      },
      session,
    );
    expect(macDistinctSave.ok).toBe(true);
    expect(macController.current().quickAddAccelerator).toBe('Control+Alt+M');
    expect(resolveRecordingHotkeysPrefs(macController.current()).accelerators.bookmark).toBe('CommandOrControl+Alt+M');
  });
});

describe('recording hotkeys lifecycle manager (#9122)', () => {
  const baseConfig = {
    enabled: true,
    bookmark: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
    note: DEFAULT_RECORDING_NOTE_ACCELERATOR,
    pause: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
  };

  it('registers ONLY while signedIn + active recording/paused + enabled, and unregisters on stop/disable/signOut/quit', () => {
    const reg = fakeShortcutRegistry();
    const events: string[] = [];
    const manager = createRecordingHotkeysManager({
      shortcut: reg.adapter,
      platform: 'win32',
      handlers: {
        onBookmark: () => {
          events.push('bookmark');
        },
        onQuickNoteFocus: () => {
          events.push('note');
        },
        onTogglePause: () => {
          events.push('pause');
        },
      },
    });

    // Idle / consent / preparing / uploading never register
    for (const phase of ['idle', 'consent', 'preparing', 'uploading'] as const) {
      const status = manager.sync({ signedIn: true, phase, config: baseConfig, quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR });
      expect(status.active).toBe(false);
      expect(reg.registered.size).toBe(0);
    }

    // Recording + enabled + signedIn registers all 3
    const activeStatus = manager.sync({
      signedIn: true,
      phase: 'recording',
      config: baseConfig,
      quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR,
    });
    expect(activeStatus).toEqual({
      active: true,
      registered: {
        bookmark: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
        note: DEFAULT_RECORDING_NOTE_ACCELERATOR,
        pause: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
      },
      failures: [],
    });
    expect(reg.registered.size).toBe(3);

    // Repeating sync on 1s timer tick does not re-register
    const beforeTicks = reg.registerCalls.length;
    manager.sync({ signedIn: true, phase: 'paused', config: baseConfig, quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR });
    expect(reg.registerCalls.length).toBe(beforeTicks);

    // Triggering hotkeys dispatches cleanly
    reg.trigger(DEFAULT_RECORDING_BOOKMARK_ACCELERATOR);
    reg.trigger(DEFAULT_RECORDING_NOTE_ACCELERATOR);
    reg.trigger(DEFAULT_RECORDING_PAUSE_ACCELERATOR);
    expect(events).toEqual(['bookmark', 'note', 'pause']);

    // Stopping (uploading / idle) immediately unregisters all 3
    manager.sync({ signedIn: true, phase: 'uploading', config: baseConfig, quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR });
    expect(reg.registered.size).toBe(0);

    // Re-start recording -> toggle off in Settings unregisters all 3
    manager.sync({ signedIn: true, phase: 'recording', config: baseConfig, quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR });
    expect(reg.registered.size).toBe(3);
    manager.sync({
      signedIn: true,
      phase: 'recording',
      config: { ...baseConfig, enabled: false },
      quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR,
    });
    expect(reg.registered.size).toBe(0);

    // Re-enable -> sign-out unregisters all 3
    manager.sync({ signedIn: true, phase: 'recording', config: baseConfig, quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR });
    expect(reg.registered.size).toBe(3);
    manager.sync({ signedIn: false, phase: 'recording', config: baseConfig, quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR });
    expect(reg.registered.size).toBe(0);

    // Quit unregisters all 3
    manager.sync({ signedIn: true, phase: 'paused', config: baseConfig, quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR });
    expect(reg.registered.size).toBe(3);
    manager.unregisterAll();
    expect(reg.registered.size).toBe(0);
    expect(manager.status().active).toBe(false);
  });

  it('unregisters old bindings before swapping shortcuts and reports OS registration failures without breaking others', () => {
    const reg = fakeShortcutRegistry({
      failOn: new Set([DEFAULT_RECORDING_BOOKMARK_ACCELERATOR]),
      throwOn: new Set(['CommandOrControl+Alt+Z']),
    });
    const events: string[] = [];
    const manager = createRecordingHotkeysManager({
      shortcut: reg.adapter,
      platform: 'darwin',
      handlers: {
        onBookmark: () => {
          events.push('bookmark');
        },
        onQuickNoteFocus: () => {
          events.push('note');
        },
        onTogglePause: () => {
          events.push('pause');
        },
      },
    });

    const partial = manager.sync({
      signedIn: true,
      phase: 'recording',
      config: baseConfig,
      quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR,
    });
    expect(partial.registered).toEqual({
      note: DEFAULT_RECORDING_NOTE_ACCELERATOR,
      pause: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
    });
    expect(partial.failures).toEqual([{ action: 'bookmark', accelerator: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR }]);
    expect(formatRecordingHotkeysError(partial.failures, 'darwin')).toContain('Đánh dấu (Cmd+Option+M)');

    // Remaining two still work
    reg.trigger(DEFAULT_RECORDING_NOTE_ACCELERATOR);
    reg.trigger(DEFAULT_RECORDING_PAUSE_ACCELERATOR);
    expect(events).toEqual(['note', 'pause']);

    // Swapping note and pause unregisters previous bindings first, and throwing shortcut is caught safely
    const swapped = manager.sync({
      signedIn: true,
      phase: 'recording',
      config: {
        enabled: true,
        bookmark: 'CommandOrControl+Alt+Z',
        note: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
        pause: DEFAULT_RECORDING_NOTE_ACCELERATOR,
      },
      quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR,
    });
    expect(swapped.registered).toEqual({
      note: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
      pause: DEFAULT_RECORDING_NOTE_ACCELERATOR,
    });
    expect(swapped.failures).toEqual([{ action: 'bookmark', accelerator: 'CommandOrControl+Alt+Z' }]);
  });

  it('ignores re-entrant pause/resume hotkey presses while an async toggle is still in flight', async () => {
    const reg = fakeShortcutRegistry();
    let releasePause!: () => void;
    let calls = 0;
    const manager = createRecordingHotkeysManager({
      shortcut: reg.adapter,
      handlers: {
        onBookmark: () => undefined,
        onQuickNoteFocus: () => undefined,
        onTogglePause: () => {
          calls += 1;
          return new Promise<void>((resolve) => {
            releasePause = resolve;
          });
        },
      },
    });

    manager.sync({ signedIn: true, phase: 'recording', config: baseConfig });
    reg.trigger(DEFAULT_RECORDING_PAUSE_ACCELERATOR);
    reg.trigger(DEFAULT_RECORDING_PAUSE_ACCELERATOR);
    expect(calls).toBe(1);
    releasePause();
    await new Promise((resolve) => setTimeout(resolve, 10));
    reg.trigger(DEFAULT_RECORDING_PAUSE_ACCELERATOR);
    expect(calls).toBe(2);
  });

  it('automatically recovers a conflict-blocked binding once the conflicting shortcut changes without retryFailed', () => {
    const reg = fakeShortcutRegistry();
    const manager = createRecordingHotkeysManager({
      shortcut: reg.adapter,
      platform: 'win32',
      handlers: {
        onBookmark: () => undefined,
        onQuickNoteFocus: () => undefined,
        onTogglePause: () => undefined,
      },
    });

    const dup = manager.sync({
      signedIn: true,
      phase: 'recording',
      config: {
        enabled: true,
        bookmark: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
        note: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
        pause: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
      },
    });
    expect(dup.registered).toEqual({
      bookmark: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
      pause: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
    });
    expect(dup.failures).toEqual([{ action: 'note', accelerator: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR }]);

    // Now bookmark moves away -> note claims DEFAULT_RECORDING_BOOKMARK_ACCELERATOR cleanly even with retryFailed omitted
    const recovered = manager.sync({
      signedIn: true,
      phase: 'recording',
      config: {
        enabled: true,
        bookmark: 'CommandOrControl+Alt+K',
        note: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
        pause: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
      },
    });
    expect(recovered).toEqual({
      active: true,
      registered: {
        bookmark: 'CommandOrControl+Alt+K',
        note: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
        pause: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
      },
      failures: [],
    });
  });

  it('catches sync throws and async rejections for bookmark, note, and pause without deadlocking pause (#10029)', async () => {
    const reg = fakeShortcutRegistry();
    const logs: string[] = [];
    const succeeded: string[] = [];
    let bookmarkCalls = 0;
    let noteCalls = 0;
    let pauseCalls = 0;

    const manager = createRecordingHotkeysManager({
      shortcut: reg.adapter,
      log: (message) => logs.push(message),
      handlers: {
        onBookmark: () => {
          bookmarkCalls += 1;
          if (bookmarkCalls === 1) throw new Error('bookmark sync boom');
          if (bookmarkCalls === 2) return Promise.reject(new Error('bookmark async boom'));
          succeeded.push('bookmark');
        },
        onQuickNoteFocus: () => {
          noteCalls += 1;
          if (noteCalls === 1) throw new Error('note sync boom');
          if (noteCalls === 2) return Promise.reject(new Error('note async boom'));
          succeeded.push('note');
        },
        onTogglePause: () => {
          pauseCalls += 1;
          if (pauseCalls === 1) throw new Error('pause sync boom');
          if (pauseCalls === 2) return Promise.reject(new Error('pause async boom'));
          succeeded.push('pause');
        },
      },
    });

    manager.sync({ signedIn: true, phase: 'recording', config: baseConfig });

    // 1. Synchronous throws do not escape shortcut callbacks and do not wedge pauseInFlight
    expect(() => reg.trigger(DEFAULT_RECORDING_BOOKMARK_ACCELERATOR)).not.toThrow();
    expect(() => reg.trigger(DEFAULT_RECORDING_NOTE_ACCELERATOR)).not.toThrow();
    expect(() => reg.trigger(DEFAULT_RECORDING_PAUSE_ACCELERATOR)).not.toThrow();
    expect(logs).toEqual([
      'recording hotkey (bookmark) failed: bookmark sync boom',
      'recording hotkey (note) failed: note sync boom',
      'recording hotkey (pause) failed: pause sync boom',
    ]);

    // 2. Subsequent presses immediately work (including pause), and async rejections are logged cleanly
    expect(() => reg.trigger(DEFAULT_RECORDING_BOOKMARK_ACCELERATOR)).not.toThrow();
    expect(() => reg.trigger(DEFAULT_RECORDING_NOTE_ACCELERATOR)).not.toThrow();
    expect(() => reg.trigger(DEFAULT_RECORDING_PAUSE_ACCELERATOR)).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(logs).toEqual([
      'recording hotkey (bookmark) failed: bookmark sync boom',
      'recording hotkey (note) failed: note sync boom',
      'recording hotkey (pause) failed: pause sync boom',
      'recording hotkey (bookmark) failed: bookmark async boom',
      'recording hotkey (note) failed: note async boom',
      'recording hotkey (pause) failed: pause async boom',
    ]);

    // 3. All three hotkeys remain operational after both sync throws and async rejections
    reg.trigger(DEFAULT_RECORDING_BOOKMARK_ACCELERATOR);
    reg.trigger(DEFAULT_RECORDING_NOTE_ACCELERATOR);
    reg.trigger(DEFAULT_RECORDING_PAUSE_ACCELERATOR);
    expect(succeeded).toEqual(['bookmark', 'note', 'pause']);
    expect(bookmarkCalls).toBe(3);
    expect(noteCalls).toBe(3);
    expect(pauseCalls).toBe(3);
  });

  it('isolates pauseInFlight across unregisterAll() so a late Recording 1 settlement cannot block or clear Recording 2 (#10029)', async () => {
    const reg = fakeShortcutRegistry();
    const deferred: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
    const logs: string[] = [];

    const manager = createRecordingHotkeysManager({
      shortcut: reg.adapter,
      log: (message) => logs.push(message),
      handlers: {
        onBookmark: () => undefined,
        onQuickNoteFocus: () => undefined,
        onTogglePause: () =>
          new Promise<void>((resolve, reject) => {
            deferred.push({ resolve, reject });
          }),
      },
    });

    // Recording 1 starts and triggers a slow pause
    manager.sync({ signedIn: true, phase: 'recording', config: baseConfig });
    reg.trigger(DEFAULT_RECORDING_PAUSE_ACCELERATOR);
    reg.trigger(DEFAULT_RECORDING_PAUSE_ACCELERATOR);
    expect(deferred).toHaveLength(1);

    // unregisterAll() invalidates Recording 1's pause lock immediately
    manager.unregisterAll();

    // Recording 2 starts while Recording 1's pause promise is still pending
    manager.sync({ signedIn: true, phase: 'recording', config: baseConfig });
    reg.trigger(DEFAULT_RECORDING_PAUSE_ACCELERATOR);
    expect(deferred).toHaveLength(2);

    // Recording 1's slow pause finally resolves: must NOT clear Recording 2's active pause lock
    deferred[0]!.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    reg.trigger(DEFAULT_RECORDING_PAUSE_ACCELERATOR);
    expect(deferred).toHaveLength(2);

    // Recording 2's pause finishes: subsequent pause press now runs cleanly
    deferred[1]!.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    reg.trigger(DEFAULT_RECORDING_PAUSE_ACCELERATOR);
    expect(deferred).toHaveLength(3);

    // Transitioning to idle via sync() also resets pause generation, and a late rejection cannot clear Recording 3's lock
    manager.sync({ signedIn: true, phase: 'idle', config: baseConfig });
    manager.sync({ signedIn: true, phase: 'recording', config: baseConfig });
    reg.trigger(DEFAULT_RECORDING_PAUSE_ACCELERATOR);
    expect(deferred).toHaveLength(4);

    deferred[2]!.reject(new Error('stale session pause failed'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(logs).toEqual(['recording hotkey (pause) failed: stale session pause failed']);

    // Recording 3's pause is still in flight, so duplicate trigger must remain blocked
    reg.trigger(DEFAULT_RECORDING_PAUSE_ACCELERATOR);
    expect(deferred).toHaveLength(4);

    deferred[3]!.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    reg.trigger(DEFAULT_RECORDING_PAUSE_ACCELERATOR);
    expect(deferred).toHaveLength(5);
  });

  it('locks bookmark and note while async handlers are in flight and isolates generations across unregisterAll and rebinding (#10261)', async () => {
    const reg = fakeShortcutRegistry();
    const bookmarkDeferred: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
    const noteDeferred: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
    let syncPauseCalls = 0;

    const manager = createRecordingHotkeysManager({
      shortcut: reg.adapter,
      handlers: {
        onBookmark: () =>
          new Promise<void>((resolve, reject) => {
            bookmarkDeferred.push({ resolve, reject });
          }),
        onQuickNoteFocus: () =>
          new Promise<void>((resolve, reject) => {
            noteDeferred.push({ resolve, reject });
          }),
        onTogglePause: () => {
          syncPauseCalls += 1;
        },
      },
    });

    manager.sync({ signedIn: true, phase: 'recording', config: baseConfig });

    // Holding down bookmark/note ignores overlapping async calls, while actions remain independent
    reg.trigger(DEFAULT_RECORDING_BOOKMARK_ACCELERATOR);
    reg.trigger(DEFAULT_RECORDING_BOOKMARK_ACCELERATOR);
    reg.trigger(DEFAULT_RECORDING_NOTE_ACCELERATOR);
    reg.trigger(DEFAULT_RECORDING_NOTE_ACCELERATOR);
    expect(bookmarkDeferred).toHaveLength(1);
    expect(noteDeferred).toHaveLength(1);

    // Synchronous handler releases immediately so consecutive sync triggers both run without microtask wait
    reg.trigger(DEFAULT_RECORDING_PAUSE_ACCELERATOR);
    reg.trigger(DEFAULT_RECORDING_PAUSE_ACCELERATOR);
    expect(syncPauseCalls).toBe(2);

    // Rebinding bookmark in sync() bumps bookmark generation & clears its lock without touching note's lock
    const reboundConfig = {
      ...baseConfig,
      bookmark: 'CommandOrControl+Alt+B',
    };
    manager.sync({ signedIn: true, phase: 'recording', config: reboundConfig });
    reg.trigger('CommandOrControl+Alt+B');
    reg.trigger(DEFAULT_RECORDING_NOTE_ACCELERATOR);
    expect(bookmarkDeferred).toHaveLength(2);
    expect(noteDeferred).toHaveLength(1);

    // Late settlement from old bookmark binding must NOT unlock the new bookmark binding
    bookmarkDeferred[0]!.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    reg.trigger('CommandOrControl+Alt+B');
    expect(bookmarkDeferred).toHaveLength(2);

    // New bookmark settles -> next trigger works
    bookmarkDeferred[1]!.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    reg.trigger('CommandOrControl+Alt+B');
    expect(bookmarkDeferred).toHaveLength(3);

    // unregisterAll() invalidates note generation so late rejection from Session 1 cannot clear Session 2's note lock
    manager.unregisterAll();
    manager.sync({ signedIn: true, phase: 'recording', config: baseConfig });
    reg.trigger(DEFAULT_RECORDING_NOTE_ACCELERATOR);
    expect(noteDeferred).toHaveLength(2);

    noteDeferred[0]!.reject(new Error('stale note failure'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    reg.trigger(DEFAULT_RECORDING_NOTE_ACCELERATOR);
    expect(noteDeferred).toHaveLength(2);

    noteDeferred[1]!.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    reg.trigger(DEFAULT_RECORDING_NOTE_ACCELERATOR);
    expect(noteDeferred).toHaveLength(3);
  });

  it('swallows throwing log() callbacks so unregisterAll(), sync(), and action failures never abort or leak shortcuts (#10261)', async () => {
    const registered = new Map<string, () => void>();
    const unregisterCalls: string[] = [];
    let throwOnRegister = false;
    let throwOnUnregisterFor: string | null = null;
    let bookmarkCalls = 0;

    const adapter: GlobalShortcutAdapter = {
      register(accelerator, cb) {
        if (throwOnRegister && accelerator === DEFAULT_RECORDING_BOOKMARK_ACCELERATOR) {
          throw new Error('register boom');
        }
        registered.set(accelerator, cb);
        return true;
      },
      unregister(accelerator) {
        unregisterCalls.push(accelerator);
        registered.delete(accelerator);
        if (accelerator === throwOnUnregisterFor) {
          throw new Error('unregister boom');
        }
      },
    };

    const manager = createRecordingHotkeysManager({
      shortcut: adapter,
      log: () => {
        throw new Error('closed log stream');
      },
      handlers: {
        onBookmark: () => {
          bookmarkCalls += 1;
          if (bookmarkCalls === 1) throw new Error('sync handler boom');
          if (bookmarkCalls === 2) return Promise.reject(new Error('async handler boom'));
          return undefined;
        },
        onQuickNoteFocus: () => undefined,
        onTogglePause: () => undefined,
      },
    });

    // Throwing register + throwing log still registers remaining shortcuts
    throwOnRegister = true;
    const partial = manager.sync({ signedIn: true, phase: 'recording', config: baseConfig });
    expect(partial.registered).toEqual({
      note: DEFAULT_RECORDING_NOTE_ACCELERATOR,
      pause: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
    });
    expect(partial.failures).toEqual([{ action: 'bookmark', accelerator: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR }]);

    // Register all 3 cleanly
    throwOnRegister = false;
    const full = manager.sync({ signedIn: true, phase: 'recording', config: baseConfig, retryFailed: true });
    expect(full.registered).toEqual({
      bookmark: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
      note: DEFAULT_RECORDING_NOTE_ACCELERATOR,
      pause: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
    });

    // Sync throw + async rejection with throwing log do not escape or wedge the lock
    const bookmarkCb = registered.get(DEFAULT_RECORDING_BOOKMARK_ACCELERATOR)!;
    expect(() => bookmarkCb()).not.toThrow();
    expect(() => bookmarkCb()).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(() => bookmarkCb()).not.toThrow();
    expect(bookmarkCalls).toBe(3);

    // Throwing unregister on bookmark + throwing log still unregisters note and pause and clears entries
    throwOnUnregisterFor = DEFAULT_RECORDING_BOOKMARK_ACCELERATOR;
    expect(() => manager.unregisterAll()).not.toThrow();
    expect(unregisterCalls).toEqual([
      DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
      DEFAULT_RECORDING_NOTE_ACCELERATOR,
      DEFAULT_RECORDING_PAUSE_ACCELERATOR,
    ]);
    expect(registered.size).toBe(0);
    expect(manager.status()).toEqual({ active: false, registered: {}, failures: [] });
  });

  it('guards re-entrant unregisterAll() and nested sync() during shortcut.register() without leaking OS bindings (#10261)', () => {
    const registered = new Map<string, () => void>();
    const unregisterCalls: string[] = [];
    let reentrantHook: ((accelerator: string) => void) | null = null;

    const adapter: GlobalShortcutAdapter = {
      register(accelerator, cb) {
        registered.set(accelerator, cb);
        const hook = reentrantHook;
        reentrantHook = null;
        if (hook) hook(accelerator);
        return true;
      },
      unregister(accelerator) {
        unregisterCalls.push(accelerator);
        registered.delete(accelerator);
      },
    };

    const manager = createRecordingHotkeysManager({
      shortcut: adapter,
      handlers: {
        onBookmark: () => undefined,
        onQuickNoteFocus: () => undefined,
        onTogglePause: () => undefined,
      },
    });

    // 1. Re-entrant unregisterAll() during register(bookmark) immediately unregisters bookmark and leaves active: false
    reentrantHook = () => {
      manager.unregisterAll();
    };
    const afterUnreg = manager.sync({ signedIn: true, phase: 'recording', config: baseConfig });
    expect(afterUnreg).toEqual({ active: false, registered: {}, failures: [] });
    expect(manager.status()).toEqual({ active: false, registered: {}, failures: [] });
    expect(registered.size).toBe(0);
    expect(unregisterCalls).toContain(DEFAULT_RECORDING_BOOKMARK_ACCELERATOR);

    // 2. Re-entrant sync() switching bookmark to a new key during register(oldKey) cleans up oldKey and preserves newer state
    unregisterCalls.length = 0;
    const newerConfig = {
      ...baseConfig,
      bookmark: 'CommandOrControl+Alt+K',
    };
    reentrantHook = () => {
      manager.sync({ signedIn: true, phase: 'recording', config: newerConfig });
    };
    const afterNestedSync = manager.sync({ signedIn: true, phase: 'recording', config: baseConfig });
    expect(afterNestedSync).toEqual({
      active: true,
      registered: {
        bookmark: 'CommandOrControl+Alt+K',
        note: DEFAULT_RECORDING_NOTE_ACCELERATOR,
        pause: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
      },
      failures: [],
    });
    expect(registered.has(DEFAULT_RECORDING_BOOKMARK_ACCELERATOR)).toBe(false);
    expect(registered.has('CommandOrControl+Alt+K')).toBe(true);
    expect(unregisterCalls).toContain(DEFAULT_RECORDING_BOOKMARK_ACCELERATOR);

    // 3. Re-entrant sync() with the same accelerator does not unregister the live shortcut owned by the newer sync
    manager.unregisterAll();
    unregisterCalls.length = 0;
    reentrantHook = () => {
      manager.sync({ signedIn: true, phase: 'recording', config: baseConfig });
    };
    const afterSameSync = manager.sync({ signedIn: true, phase: 'recording', config: baseConfig });
    expect(afterSameSync).toEqual({
      active: true,
      registered: {
        bookmark: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
        note: DEFAULT_RECORDING_NOTE_ACCELERATOR,
        pause: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
      },
      failures: [],
    });
    expect(registered.has(DEFAULT_RECORDING_BOOKMARK_ACCELERATOR)).toBe(true);
    expect(registered.size).toBe(3);

    // 4. Re-entrant sync() reassigning bookmark's key (or platform alias) to note preserves note's live OS binding
    manager.unregisterAll();
    unregisterCalls.length = 0;
    reentrantHook = () => {
      manager.sync({
        signedIn: true,
        phase: 'recording',
        config: {
          enabled: true,
          bookmark: 'CommandOrControl+Alt+K',
          note: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
          pause: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
        },
      });
    };
    const afterReassignSync = manager.sync({ signedIn: true, phase: 'recording', config: baseConfig });
    expect(afterReassignSync).toEqual({
      active: true,
      registered: {
        bookmark: 'CommandOrControl+Alt+K',
        note: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
        pause: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
      },
      failures: [],
    });
    expect(registered.has(DEFAULT_RECORDING_BOOKMARK_ACCELERATOR)).toBe(true);
    expect(registered.has('CommandOrControl+Alt+K')).toBe(true);
    expect(unregisterCalls).not.toContain(DEFAULT_RECORDING_BOOKMARK_ACCELERATOR);
  });

  it('fails closed on nullish/malformed config and non-string accelerator values without throwing TypeError (#10261)', () => {
    const reg = fakeShortcutRegistry();
    const manager = createRecordingHotkeysManager({
      shortcut: reg.adapter,
      handlers: {
        onBookmark: () => undefined,
        onQuickNoteFocus: () => undefined,
        onTogglePause: () => undefined,
      },
    });

    manager.sync({ signedIn: true, phase: 'recording', config: baseConfig });
    expect(reg.registered.size).toBe(3);

    // Nullish/non-object config fails closed and unregisters active bindings
    const malformedInputs = [
      { signedIn: true, phase: 'recording', config: null },
      { signedIn: true, phase: 'recording', config: undefined },
      { signedIn: true, phase: 'recording', config: [] },
      null,
    ] as unknown as Array<Parameters<typeof manager.sync>[0]>;

    for (const badInput of malformedInputs) {
      manager.sync({ signedIn: true, phase: 'recording', config: baseConfig });
      expect(reg.registered.size).toBe(3);
      const status = manager.sync(badInput);
      expect(status).toEqual({ active: false, registered: {}, failures: [] });
      expect(reg.registered.size).toBe(0);
    }

    // Non-string accelerator fields never throw and still register valid sibling actions
    const partialStatus = manager.sync({
      signedIn: true,
      phase: 'recording',
      config: {
        enabled: true,
        bookmark: null as unknown as string,
        note: 123 as unknown as string,
        pause: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
      },
    });
    expect(partialStatus).toEqual({
      active: true,
      registered: {
        pause: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
      },
      failures: [
        { action: 'bookmark', accelerator: '' },
        { action: 'note', accelerator: '' },
      ],
    });
    expect(formatRecordingHotkeysError(partialStatus.failures, 'darwin')).toBe(
      'Không đăng ký được phím tắt ghi âm Đánh dấu, Ghi chú nhanh vì đang bị ứng dụng khác dùng.',
    );
  });

  it('sanitizes control/bidi characters and omits empty parentheses in formatRecordingHotkeysError (#10261)', () => {
    // Valid binding preserves exact formatting
    expect(
      formatRecordingHotkeysError(
        [{ action: 'bookmark', accelerator: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR }],
        'darwin',
      ),
    ).toBe('Không đăng ký được phím tắt ghi âm Đánh dấu (Cmd+Option+M) vì đang bị ứng dụng khác dùng.');

    // Empty and control/bidi-only values omit empty ()
    expect(
      formatRecordingHotkeysError(
        [
          { action: 'bookmark', accelerator: '' },
          { action: 'note', accelerator: ' \x00\x1f\x7f\u202A\u202E\u2066\u2069\u200E\u200F\u061C\t\r\n ' },
        ],
        'darwin',
      ),
    ).toBe('Không đăng ký được phím tắt ghi âm Đánh dấu, Ghi chú nhanh vì đang bị ứng dụng khác dùng.');

    // Mixed control/bidi characters are stripped and whitespace is collapsed
    expect(
      formatRecordingHotkeysError(
        [
          { action: 'bookmark', accelerator: '\u202ECommandOrControl+Alt+M\x07' },
          { action: 'pause', accelerator: '  bad\x00\u2066\n\t  key\x7f\u061C  ' },
        ],
        'darwin',
      ),
    ).toBe(
      'Không đăng ký được phím tắt ghi âm Đánh dấu (Cmd+Option+M), Tạm dừng/Tiếp tục (bad key) vì đang bị ứng dụng khác dùng.',
    );
  });
});

describe('recording hotkeys end-to-end capture controller + pill focus dispatch (#9122)', () => {
  const TOKEN = `crx_${'b'.repeat(43)}`;
  const BASE_URL = 'https://api.ludy.example.vn';
  const MEETING_ID = '22222222-2222-4222-8222-222222222222';
  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  it('dispatches bookmark [mm:ss], pause/resume with frozen clock, and pill quick-note expand+focus', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-hotkeys-ctrl-'));
    try {
      let currentNow = 5_000_000;
      let releasePieces: (() => void) | null = null;
      let captureStopped = false;
      const savedNotes: Array<{ elapsedSeconds: number; text?: string }> = [];
      const pillStates: PillViewState[] = [];
      let capturePauseCalls = 0;
      let captureResumeCalls = 0;

      const fetchImpl: FetchLike = async (url, init) => {
        const u = String(url);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (u.endsWith('/api/rpc/meetings/create')) return json(200, { json: { meetingId: MEETING_ID } });
        if (u.endsWith('/api/rpc/meetings/notesAppend')) {
          savedNotes.push((body as { json: { elapsedSeconds: number; text?: string } }).json);
          return json(200, { json: { meetingId: MEETING_ID, saved: true, updatedAt: '2026-12-15T16:40:00.000Z' } });
        }
        return json(200, { json: { open: true } });
      };

      const session: CaptureSessionInfo = {
        ludyUrl: BASE_URL,
        token: TOKEN,
        orgId: 'org-1',
        userId: 'user-1',
        uploads: 'direct',
        meetingsEnabled: true,
        agendaEnabled: false,
      };
      const draft: CaptureDraft = {
        title: 'Họp tuần',
        consentMethod: 'in_call_chat',
        consentAgreed: true,
        noticeLanguage: 'vi',
        liveNotes: false,
        source: 'microphone',
      };

      const reg = fakeShortcutRegistry();
      let pillShowFocusCalls = 0;
      let pillFocusIpcCalls = 0;

      const controller = createCaptureController({
        capture: {
          async start() {},
          pause() {
            capturePauseCalls += 1;
          },
          resume() {
            captureResumeCalls += 1;
          },
          async stop() {
            captureStopped = true;
            releasePieces?.();
            releasePieces = null;
          },
          pieces: (async function* () {
            yield { sequence: 0, data: new Uint8Array([1, 2, 3]), mimeType: 'audio/webm', offsetMs: 0, durationMs: 1000 };
            if (!captureStopped) {
              await new Promise<void>((resolve) => {
                releasePieces = resolve;
              });
            }
          })(),
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: fetchImpl,
        listWindows: async () => [],
        getSession: () => session,
        onTrayState: (patch) => {
          if (patch.phase !== undefined) {
            hotkeys.sync({
              signedIn: true,
              phase: patch.phase,
              config: {
                enabled: true,
                bookmark: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
                note: DEFAULT_RECORDING_NOTE_ACCELERATOR,
                pause: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
              },
            });
          }
        },
        now: () => currentNow,
        noteSleep: async () => undefined,
        setInterval: () => 1,
        clearInterval: () => undefined,
        ui: {
          updateConsentState: () => undefined,
          showPill: (s) => pillStates.push(s),
          updatePill: (s) => pillStates.push(s),
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      const hotkeys = createRecordingHotkeysManager({
        shortcut: reg.adapter,
        handlers: {
          onBookmark: () => controller.appendBookmark(),
          onQuickNoteFocus: () => {
            const expanded = controller.setPillNotesExpanded(true);
            if (expanded.ok) {
              pillShowFocusCalls += 1;
              pillFocusIpcCalls += 1;
            }
          },
          onTogglePause: () => (controller.phase() === 'recording' ? controller.pauseCapture() : controller.resumeCapture()),
        },
      });

      expect(reg.registered.size).toBe(0);
      await controller.startCapture(draft);
      expect(controller.phase()).toBe('recording');
      expect(reg.registered.size).toBe(3);

      // Advance 75s -> press Bookmark -> saves [01:15]
      currentNow += 75_000;
      reg.trigger(DEFAULT_RECORDING_BOOKMARK_ACCELERATOR);
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(savedNotes).toEqual([{ meetingId: MEETING_ID, elapsedSeconds: 75 }]);
      expect(pillStates.at(-1)).toMatchObject({ notesCount: 1, noteStatus: 'Đã đánh dấu 01:15' });

      // Press Pause -> freezes clock at 75s, advance 300s while paused -> Bookmark still records 75s
      reg.trigger(DEFAULT_RECORDING_PAUSE_ACCELERATOR);
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(controller.phase()).toBe('paused');
      expect(capturePauseCalls).toBe(1);
      expect(reg.registered.size).toBe(3);

      currentNow += 300_000;
      reg.trigger(DEFAULT_RECORDING_BOOKMARK_ACCELERATOR);
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(savedNotes).toEqual([
        { meetingId: MEETING_ID, elapsedSeconds: 75 },
        { meetingId: MEETING_ID, elapsedSeconds: 75 },
      ]);

      // Press Quick Note hotkey while paused -> expands Quick Note bar and triggers window focus + IPC
      reg.trigger(DEFAULT_RECORDING_NOTE_ACCELERATOR);
      expect(pillStates.at(-1)?.notesExpanded).toBe(true);
      expect(pillShowFocusCalls).toBe(1);
      expect(pillFocusIpcCalls).toBe(1);

      // Press Pause/Resume hotkey again -> resumes recording
      reg.trigger(DEFAULT_RECORDING_PAUSE_ACCELERATOR);
      await new Promise((resolve) => setTimeout(resolve, 15));
      expect(controller.phase()).toBe('recording');
      expect(captureResumeCalls).toBe(1);

      // Stop recording -> hotkeys unregistered immediately
      await controller.stopCapture('user');
      expect(controller.phase()).toBe('idle');
      expect(reg.registered.size).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('expands pill note bar and focuses #pill-note-input when pill-ui receives onPillFocusNote', async () => {
    const focusState = { active: null as string | null };
    const makeEl = (id: string) => {
      const listeners = new Map<string, Array<(ev: { preventDefault(): void; key?: string }) => void>>();
      const classes = new Set<string>();
      const attrs = new Map<string, string>();
      return {
        id,
        textContent: '',
        value: '',
        disabled: false,
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
          contains: (c: string) => classes.has(c),
        },
        setAttribute: (k: string, v: string) => attrs.set(k, v),
        getAttribute: (k: string) => attrs.get(k) ?? null,
        focus: () => {
          focusState.active = id;
        },
        addEventListener(type: string, cb: (ev: { preventDefault(): void; key?: string }) => void) {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
      };
    };

    const ids = [
      'pill-title',
      'pill-clock',
      'pill-warning',
      'pill-stop',
      'pill-event',
      'pill-event-title',
      'pill-detach',
      'pill-detach-status',
      'pill-note-toggle',
      'pill-note-bar',
      'pill-note-input',
    ];
    const byId = new Map(ids.map((id) => [id, makeEl(id)]));
    byId.get('pill-note-bar')!.classList.add('hidden');

    let triggerFocusNote: () => void = () => {};
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = { getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          pillInit: async (): Promise<PillViewPayload> => ({
            meetingId: MEETING_ID,
            title: 'Sync',
            elapsedMs: 10_000,
            warning: null,
          }),
          pillStop: async () => undefined,
          pillDetachEvent: async () => ({ ok: true }),
          onPillUpdate: () => () => undefined,
          onPillFocusNote: (cb: () => void) => {
            triggerFocusNote = cb;
            return () => undefined;
          },
        },
      };

      bootPillUi();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(byId.get('pill-note-bar')!.classList.contains('hidden')).toBe(true);

      triggerFocusNote();
      expect(byId.get('pill-note-bar')!.classList.contains('hidden')).toBe(false);
      expect(byId.get('pill-note-toggle')!.getAttribute('aria-expanded')).toBe('true');
      expect(focusState.active).toBe('pill-note-input');
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });
});

describe('Settings UI DOM, accessibility, preload, and main.ts wiring (#9122)', () => {
  function makeSettingsEl(id: string) {
    const listeners = new Map<string, Array<(ev: Record<string, unknown>) => void>>();
    const classes = new Set<string>();
    const attrs = new Map<string, string>();
    let focused = false;
    return {
      id,
      value: '',
      textContent: '',
      checked: false,
      disabled: false,
      get focused() {
        return focused;
      },
      setAttribute(name: string, val: string) {
        attrs.set(name, val);
      },
      removeAttribute(name: string) {
        attrs.delete(name);
      },
      getAttribute(name: string) {
        return attrs.get(name) ?? null;
      },
      focus() {
        focused = true;
      },
      classList: {
        add: (c: string) => classes.add(c),
        remove: (c: string) => classes.delete(c),
        contains: (c: string) => classes.has(c),
      },
      addEventListener(type: string, cb: (ev: Record<string, unknown>) => void) {
        const list = listeners.get(type) ?? [];
        list.push(cb);
        listeners.set(type, list);
      },
      dispatch(type: string, ev: Record<string, unknown> = {}) {
        let prevented = false;
        const full = {
          preventDefault: () => {
            prevented = true;
          },
          ...ev,
        };
        for (const cb of listeners.get(type) ?? []) cb(full);
        return prevented;
      },
    };
  }

  it('captures recording hotkeys, blocks Quick Add/duplicate conflicts, saves valid config, and shows non-blocking OS conflict notice', async () => {
    const ids = [
      'settings-heading',
      'settings-account',
      'settings-signed-out',
      'settings-reconnect-box',
      'settings-reconnect-btn',
      'settings-form',
      'notify-toggle',
      'open-web-notify-btn',
      'quick-add-toggle',
      'quick-add-shortcut',
      'shortcut-reset-btn',
      'shortcut-error',
      'recording-hotkeys-toggle',
      'recording-bookmark-shortcut',
      'recording-bookmark-reset-btn',
      'recording-note-shortcut',
      'recording-note-reset-btn',
      'recording-pause-shortcut',
      'recording-pause-reset-btn',
      'recording-hotkeys-status',
      'recording-hotkeys-error',
      'settings-error',
      'settings-status',
      'settings-close',
      'settings-save',
    ];
    const byId = new Map(ids.map((id) => [id, makeSettingsEl(id)]));
    const savedPatches: Array<Record<string, unknown>> = [];

    const initial: SettingsViewState = {
      orgSlug: 'acme',
      serverHost: 'app.ludy.vn',
      notificationsAvailable: true,
      notesAvailable: true,
      reconnectNeeded: false,
      notificationsEnabled: false,
      quickAddEnabled: false,
      quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR,
      defaultAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR,
      recordingHotkeysEnabled: false,
      recordingBookmarkAccelerator: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
      recordingNoteAccelerator: DEFAULT_RECORDING_NOTE_ACCELERATOR,
      recordingPauseAccelerator: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
      defaultRecordingBookmarkAccelerator: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
      defaultRecordingNoteAccelerator: DEFAULT_RECORDING_NOTE_ACCELERATOR,
      defaultRecordingPauseAccelerator: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
      recordingHotkeyError: 'Không đăng ký được phím tắt ghi âm Đánh dấu (Cmd+Option+M) vì đang bị ứng dụng khác dùng.',
      recordingCaptureActive: true,
      platform: 'darwin',
      shortcutError: null,
    };

    let onPushState: (state: SettingsViewState) => void = () => {};
    let forceBackendDuplicateError = false;
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = { getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          settingsInit: async () => initial,
          settingsSave: async (patch: Record<string, unknown>) => {
            if (forceBackendDuplicateError) {
              return {
                ok: false,
                error: 'Phím tắt Ghi chú nhanh không được trùng với phím tắt Đánh dấu.',
                state: initial,
              };
            }
            savedPatches.push(patch);
            return { ok: true, state: { ...initial, ...patch, recordingHotkeyError: null } };
          },
          settingsOpenWebNotifications: async () => undefined,
          settingsReconnect: async () => undefined,
          settingsClose: async () => undefined,
          onSettingsState: (cb: (state: SettingsViewState) => void) => {
            onPushState = cb;
            return () => undefined;
          },
        },
        addEventListener: () => undefined,
      };

      bootSettingsUi();
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(byId.get('recording-bookmark-shortcut')!.value).toBe('Cmd+Option+M');
      expect(byId.get('recording-note-shortcut')!.value).toBe('Cmd+Option+N');
      expect(byId.get('recording-pause-shortcut')!.value).toBe('Cmd+Option+P');
      expect(byId.get('recording-hotkeys-error')!.classList.contains('hidden')).toBe(false);
      expect(byId.get('recording-hotkeys-error')!.textContent).toContain('Cmd+Option+M');

      // Duplicate with Quick Add (Cmd+Shift+L) is blocked before IPC
      byId.get('recording-hotkeys-toggle')!.checked = true;
      byId.get('recording-hotkeys-toggle')!.dispatch('change');
      byId.get('recording-bookmark-shortcut')!.dispatch('keydown', { key: 'l', code: 'KeyL', metaKey: true, shiftKey: true });
      expect(byId.get('recording-bookmark-shortcut')!.value).toBe('Cmd+Shift+L');

      // Incoming onSettingsState updates while form is dirty must NOT clobber unsaved edits
      onPushState({
        ...initial,
        recordingHotkeyError: 'Không đăng ký được phím tắt ghi âm Tạm dừng/Tiếp tục (Cmd+Option+P) vì đang bị ứng dụng khác dùng.',
      });
      expect(byId.get('recording-hotkeys-toggle')!.checked).toBe(true);
      expect(byId.get('recording-bookmark-shortcut')!.value).toBe('Cmd+Shift+L');
      expect(byId.get('recording-hotkeys-error')!.textContent).toContain('Cmd+Option+P');

      byId.get('settings-form')!.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(savedPatches).toHaveLength(0);
      expect(byId.get('recording-bookmark-shortcut')!.getAttribute('aria-invalid')).toBe('true');
      expect(byId.get('settings-error')!.textContent).toContain('Lưu nhanh');

      // Server-side error anchored to Phím tắt Ghi chú nhanh highlights note input (not bookmark)
      byId.get('recording-bookmark-reset-btn')!.dispatch('click');
      forceBackendDuplicateError = true;
      byId.get('settings-form')!.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(byId.get('recording-note-shortcut')!.getAttribute('aria-invalid')).toBe('true');
      expect(byId.get('recording-bookmark-shortcut')!.getAttribute('aria-invalid')).toBeNull();
      forceBackendDuplicateError = false;

      // Reset bookmark shortcut and customize to Cmd+Option+B -> saves cleanly
      byId.get('recording-bookmark-reset-btn')!.dispatch('click');
      expect(byId.get('recording-bookmark-shortcut')!.value).toBe('Cmd+Option+M');
      byId.get('recording-bookmark-shortcut')!.dispatch('keydown', { key: 'b', code: 'KeyB', metaKey: true, altKey: true });
      byId.get('settings-form')!.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(savedPatches).toHaveLength(1);
      expect(savedPatches[0]).toMatchObject({
        quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR,
        recordingHotkeysEnabled: true,
        recordingBookmarkAccelerator: 'CommandOrControl+Alt+B',
        recordingNoteAccelerator: DEFAULT_RECORDING_NOTE_ACCELERATOR,
        recordingPauseAccelerator: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
      });
      expect(byId.get('recording-hotkeys-status')!.classList.contains('hidden')).toBe(false);
      expect(byId.get('recording-hotkeys-error')!.classList.contains('hidden')).toBe(true);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });

  it('verifies settings.html accessibility/44px CSS targets, zero-payload preload listener, and main.ts lifecycle/swap wiring', () => {
    const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
    const html = read('../src/capture/ui/settings.html');
    const css = read('../src/capture/ui/styles.css');
    const preload = read('../src/capture/preload.cjs');
    const mainSrc = read('../src/main.ts');

    expect(html).toContain('Phím tắt ghi âm toàn cục');
    expect(html).toContain('for="recording-hotkeys-toggle"');
    expect(html).toContain('for="recording-bookmark-shortcut"');
    expect(html).toContain('for="recording-note-shortcut"');
    expect(html).toContain('for="recording-pause-shortcut"');
    expect(html).not.toMatch(/\sstyle=/);
    expect(html).not.toMatch(/role="alert"[^>]*aria-live="polite"/);

    expect(css).toMatch(/\.setting-card\s+\.check-row[\s\S]*?min-height:\s*44px/);

    expect(preload).toContain("ipcRenderer.on('desktop-capture:pill-focus-note', listener)");
    expect(preload).toContain('const listener = () => cb();');

    expect(mainSrc).toContain('createRecordingHotkeysManager(');
    expect(mainSrc).toContain("pillWindow.webContents.send('desktop-capture:pill-focus-note')");
    expect(mainSrc).toContain('recordingHotkeys.unregisterAll()');
    expect(mainSrc).toContain('lastSettingsStateJson');
    expect(mainSrc).toContain('lastQuickAddStateJson');

    // Quick Add unregister precedes syncRecordingHotkeys, which precedes Quick Add register
    const syncBodyStart = mainSrc.indexOf('const syncDesktopCapabilities =');
    const syncBodyEnd = mainSrc.indexOf('const syncAuthPrefs =', syncBodyStart);
    const syncBody = mainSrc.slice(syncBodyStart, syncBodyEnd);
    const unregIdx = syncBody.indexOf('unregisterQuickAddShortcut();');
    const recSyncIdx = syncBody.indexOf('syncRecordingHotkeys(shouldRetryHotkeys);');
    const regIdx = syncBody.indexOf('globalShortcut.register(prefs.quickAddAccelerator');
    expect(unregIdx).toBeGreaterThan(-1);
    expect(recSyncIdx).toBeGreaterThan(unregIdx);
    expect(regIdx).toBeGreaterThan(recSyncIdx);
  });
});
