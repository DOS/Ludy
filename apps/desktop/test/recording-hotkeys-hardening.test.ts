// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for recording hotkeys (#11302): prototype-key and malformed failure lists, Unicode/log hygiene,
// getter-safe sync payloads that fail closed, sanitized invalid accelerators, and alias-equivalent keeps.
import { describe, expect, it } from 'vitest';
import {
  createRecordingHotkeysManager,
  formatRecordingHotkeysError,
  type GlobalShortcutAdapter,
  type RecordingHotkeyFailure,
  type RecordingHotkeysSyncInput,
} from '../src/capture/recording-hotkeys.ts';
import {
  DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
  DEFAULT_RECORDING_NOTE_ACCELERATOR,
  DEFAULT_RECORDING_PAUSE_ACCELERATOR,
} from '../src/prefs.ts';

const PREFIX = 'Không đăng ký được phím tắt ghi âm ';
const SUFFIX = ' vì đang bị ứng dụng khác dùng.';

const baseConfig = {
  enabled: true,
  bookmark: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
  note: DEFAULT_RECORDING_NOTE_ACCELERATOR,
  pause: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
};

function fakeRegistry(options?: { throwOn?: Set<string>; throwMessage?: string }) {
  const registered = new Map<string, () => void>();
  const registerCalls: string[] = [];
  const unregisterCalls: string[] = [];
  const adapter: GlobalShortcutAdapter = {
    register(accelerator, cb) {
      registerCalls.push(accelerator);
      if (options?.throwOn?.has(accelerator)) throw new Error(options.throwMessage ?? 'boom');
      registered.set(accelerator, cb);
      return true;
    },
    unregister(accelerator) {
      unregisterCalls.push(accelerator);
      registered.delete(accelerator);
    },
  };
  return { adapter, registered, registerCalls, unregisterCalls };
}

const noopHandlers = { onBookmark: () => {}, onQuickNoteFocus: () => {}, onTogglePause: () => {} };

describe('formatRecordingHotkeysError hardening (#11302)', () => {
  it('returns null for non-array inputs and for lists with no valid action', () => {
    for (const bad of [null, undefined, 'bookmark', 42, {}, { length: 1, 0: { action: 'bookmark' } }]) {
      expect(formatRecordingHotkeysError(bad as unknown as RecordingHotkeyFailure[], 'darwin')).toBeNull();
    }
    const malformed = [
      null,
      'bookmark',
      { action: 'toString', accelerator: 'CommandOrControl+Alt+M' },
      { action: '__proto__', accelerator: 'x' },
      { action: 'constructor' },
      { action: 'hasOwnProperty' },
      { action: 42 },
    ] as unknown as RecordingHotkeyFailure[];
    expect(formatRecordingHotkeysError(malformed, 'darwin')).toBeNull();
  });

  it('skips prototype keys and malformed items, keeps valid ones, and never leaks JS internals', () => {
    const items = [
      { action: 'toString', accelerator: 'CommandOrControl+Alt+M' },
      { action: 'bookmark', accelerator: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR },
      undefined,
    ] as unknown as RecordingHotkeyFailure[];
    const text = formatRecordingHotkeysError(items, 'darwin');
    expect(text).toBe(`${PREFIX}Đánh dấu (Cmd+Option+M)${SUFFIX}`);
    expect(text).not.toContain('function');
    expect(text).not.toContain('undefined');
  });

  it('deduplicates identical action/accelerator pairs, including alias-equal cleaned labels', () => {
    const items: RecordingHotkeyFailure[] = [
      { action: 'bookmark', accelerator: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR },
      { action: 'bookmark', accelerator: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR },
      { action: 'bookmark', accelerator: `\u200B${DEFAULT_RECORDING_BOOKMARK_ACCELERATOR}\u202E` },
      { action: 'note', accelerator: '' },
      { action: 'note', accelerator: '\u2066\u2069' },
    ];
    expect(formatRecordingHotkeysError(items, 'darwin')).toBe(`${PREFIX}Đánh dấu (Cmd+Option+M), Ghi chú nhanh${SUFFIX}`);
  });

  it('survives throwing getters on items and caps processed entries', () => {
    const hostile = {
      get action(): string {
        throw new Error('getter boom');
      },
      accelerator: 'x',
    };
    const throwingAccelerator = {
      action: 'pause',
      get accelerator(): string {
        throw new Error('getter boom');
      },
    };
    expect(
      formatRecordingHotkeysError([hostile, throwingAccelerator] as unknown as RecordingHotkeyFailure[], 'win32'),
    ).toBe(`${PREFIX}Tạm dừng/Tiếp tục${SUFFIX}`);

    const many: RecordingHotkeyFailure[] = Array.from({ length: 10_000 }, (_, index) => ({
      action: 'note',
      accelerator: `CommandOrControl+Alt+K${index}`,
    }));
    const text = formatRecordingHotkeysError(many, 'win32')!;
    expect(text.split('Ghi chú nhanh').length - 1).toBeLessThanOrEqual(8);
    expect(text.length).toBeLessThan(1000);
  });

  it('strips Unicode Tags, invisible fillers, lone surrogates, C1 controls and caps oversized accelerators', () => {
    const tags = '\u{E0001}\u{E0041}\u{E007F}';
    const fillers = '\u034F\u115F\u1160\u17B4\u17B5\u180E\u2800\u3164\uFFA0';
    const noisy = `${tags}Ctrl${fillers}+Alt\u0085\u009B+\uD800M\uDC00`;
    expect(formatRecordingHotkeysError([{ action: 'bookmark', accelerator: noisy }], 'win32')).toBe(
      `${PREFIX}Đánh dấu (Ctrl+Alt +M)${SUFFIX}`,
    );

    const huge = `Ctrl+${'X'.repeat(50_000)}`;
    const text = formatRecordingHotkeysError([{ action: 'pause', accelerator: huge }], 'win32')!;
    const label = text.slice(text.indexOf('(') + 1, text.lastIndexOf(')'));
    expect(Array.from(label).length).toBeLessThanOrEqual(64);
  });

  it('NFC-normalizes decomposed text', () => {
    const decomposed = 'Ctrl+Alt+e\u0301';
    const text = formatRecordingHotkeysError([{ action: 'note', accelerator: decomposed }], 'win32')!;
    expect(text).toContain('Ctrl+Alt+\u00E9');
    expect(text).not.toContain('e\u0301');
  });
});

describe('recording hotkeys manager hardening (#11302)', () => {
  it('scrubs control/BiDi/newlines from logged errors and caps their length', () => {
    const reg = fakeRegistry({
      throwOn: new Set([DEFAULT_RECORDING_BOOKMARK_ACCELERATOR]),
      throwMessage: `line1\r\nFAKE: injected\u202E\u2066${'z'.repeat(5000)}`,
    });
    const logs: string[] = [];
    const manager = createRecordingHotkeysManager({
      shortcut: reg.adapter,
      handlers: noopHandlers,
      platform: 'win32',
      log: (message) => logs.push(message),
    });
    manager.sync({ signedIn: true, phase: 'recording', config: baseConfig });
    expect(logs).toHaveLength(1);
    const line = logs[0]!;
    expect(line.startsWith('recording hotkey register failed: line1 FAKE: injected')).toBe(true);
    expect(line).not.toMatch(/[\r\n\u202E\u2066]/u);
    expect(Array.from(line).length).toBeLessThanOrEqual(512);
  });

  it('logs null-prototype and throwing-message errors without throwing', () => {
    const nullProto = Object.create(null) as object;
    const throwingMessage = new Error('x');
    Object.defineProperty(throwingMessage, 'message', {
      get() {
        throw new Error('nope');
      },
    });
    const logs: string[] = [];
    let calls = 0;
    const reg = fakeRegistry();
    const manager = createRecordingHotkeysManager({
      shortcut: reg.adapter,
      platform: 'win32',
      log: (message) => logs.push(message),
      handlers: {
        ...noopHandlers,
        onBookmark: () => {
          calls += 1;
          throw calls === 1 ? nullProto : throwingMessage;
        },
      },
    });
    manager.sync({ signedIn: true, phase: 'recording', config: baseConfig });
    const cb = reg.registered.get(DEFAULT_RECORDING_BOOKMARK_ACCELERATOR)!;
    expect(() => cb()).not.toThrow();
    expect(() => cb()).not.toThrow();
    expect(logs).toEqual(['recording hotkey (bookmark) failed: Unknown error', 'recording hotkey (bookmark) failed: Error']);
  });

  it('fails closed by unregistering active shortcuts when sync payload getters throw', () => {
    const reg = fakeRegistry();
    const manager = createRecordingHotkeysManager({ shortcut: reg.adapter, handlers: noopHandlers, platform: 'win32' });
    expect(Object.keys(manager.sync({ signedIn: true, phase: 'recording', config: baseConfig }).registered)).toHaveLength(3);

    const hostileInput = {
      signedIn: true,
      phase: 'recording',
      get config(): never {
        throw new Error('config getter boom');
      },
    } as unknown as RecordingHotkeysSyncInput;
    let status!: ReturnType<typeof manager.sync>;
    expect(() => {
      status = manager.sync(hostileInput);
    }).not.toThrow();
    expect(status).toEqual({ active: false, registered: {}, failures: [] });
    expect(reg.registered.size).toBe(0);

    manager.sync({ signedIn: true, phase: 'recording', config: baseConfig });
    expect(reg.registered.size).toBe(3);
    const hostileConfig = {
      signedIn: true,
      phase: 'recording',
      config: {
        enabled: true,
        bookmark: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
        note: DEFAULT_RECORDING_NOTE_ACCELERATOR,
        get pause(): never {
          throw new Error('pause getter boom');
        },
      },
    } as unknown as RecordingHotkeysSyncInput;
    expect(manager.sync(hostileConfig).active).toBe(false);
    expect(reg.registered.size).toBe(0);

    manager.sync({ signedIn: true, phase: 'recording', config: baseConfig });
    const hostileRetry = {
      signedIn: true,
      phase: 'recording',
      config: baseConfig,
      get retryFailed(): never {
        throw new Error('retry getter boom');
      },
    } as unknown as RecordingHotkeysSyncInput;
    expect(manager.sync(hostileRetry).active).toBe(false);
    expect(reg.registered.size).toBe(0);
  });

  it('fails closed on malformed payloads (array config, non-string phase, inherited enabled)', () => {
    const reg = fakeRegistry();
    const manager = createRecordingHotkeysManager({ shortcut: reg.adapter, handlers: noopHandlers, platform: 'win32' });
    const inheritedEnabled = Object.create({ enabled: true }) as Record<string, unknown>;
    inheritedEnabled.bookmark = DEFAULT_RECORDING_BOOKMARK_ACCELERATOR;
    inheritedEnabled.note = DEFAULT_RECORDING_NOTE_ACCELERATOR;
    inheritedEnabled.pause = DEFAULT_RECORDING_PAUSE_ACCELERATOR;
    const bad: unknown[] = [
      { signedIn: true, phase: 'recording', config: [] },
      { signedIn: true, phase: { toString: () => 'recording' }, config: baseConfig },
      { signedIn: true, phase: 'recording', config: inheritedEnabled },
    ];
    for (const input of bad) {
      manager.sync({ signedIn: true, phase: 'recording', config: baseConfig });
      expect(reg.registered.size).toBe(3);
      expect(manager.sync(input as RecordingHotkeysSyncInput).active).toBe(false);
      expect(reg.registered.size).toBe(0);
    }
  });

  it('sanitizes and bounds invalid stored accelerators exposed in status().failures', () => {
    const reg = fakeRegistry();
    const manager = createRecordingHotkeysManager({ shortcut: reg.adapter, handlers: noopHandlers, platform: 'win32' });
    const status = manager.sync({
      signedIn: true,
      phase: 'recording',
      config: { ...baseConfig, bookmark: `\u202Ebad\r\nkey\u{E0041}${'q'.repeat(10_000)}` },
    });
    expect(status.failures).toHaveLength(1);
    const failure = status.failures[0]!;
    expect(failure.action).toBe('bookmark');
    expect(failure.accelerator.startsWith('bad key')).toBe(true);
    expect(failure.accelerator).not.toMatch(/[\r\n\u202E]/u);
    expect(Array.from(failure.accelerator).length).toBeLessThanOrEqual(64);
    expect(manager.status().failures).toEqual(status.failures);
  });

  it('registers a shortcut once an invalid accelerator with stripped invisible chars is fixed without retryFailed', () => {
    const reg = fakeRegistry();
    const manager = createRecordingHotkeysManager({ shortcut: reg.adapter, handlers: noopHandlers, platform: 'win32' });
    const invalid = manager.sync({
      signedIn: true,
      phase: 'recording',
      config: { ...baseConfig, bookmark: '\u200BControl+Alt+M' },
    });
    expect(invalid.failures).toEqual([{ action: 'bookmark', accelerator: 'Control+Alt+M' }]);
    expect(reg.registered.has('Control+Alt+M')).toBe(false);

    const fixed = manager.sync({
      signedIn: true,
      phase: 'recording',
      config: { ...baseConfig, bookmark: 'Control+Alt+M' },
    });
    expect(fixed.failures).toEqual([]);
    expect(fixed.registered.bookmark).toBe('Control+Alt+M');
    expect(reg.registered.has('Control+Alt+M')).toBe(true);
  });

  it('keeps a live registration when the config switches to an alias of the same physical shortcut', () => {
    const reg = fakeRegistry();
    const manager = createRecordingHotkeysManager({ shortcut: reg.adapter, handlers: noopHandlers, platform: 'darwin' });
    manager.sync({ signedIn: true, phase: 'recording', config: baseConfig });
    expect(reg.registerCalls).toHaveLength(3);

    const aliased = manager.sync({
      signedIn: true,
      phase: 'recording',
      config: { ...baseConfig, bookmark: 'Cmd+Option+M' },
    });
    expect(reg.unregisterCalls).toEqual([]);
    expect(reg.registerCalls).toHaveLength(3);
    expect(aliased.registered.bookmark).toBe(DEFAULT_RECORDING_BOOKMARK_ACCELERATOR);
    expect(aliased.failures).toEqual([]);

    // A real change still re-registers.
    manager.sync({ signedIn: true, phase: 'recording', config: { ...baseConfig, bookmark: 'Cmd+Option+J' } });
    expect(reg.unregisterCalls).toEqual([DEFAULT_RECORDING_BOOKMARK_ACCELERATOR]);
    expect(reg.registered.has('Command+Alt+J')).toBe(true);
  });

  it('re-registers on Windows when Command replaces CommandOrControl (different physical key)', () => {
    const reg = fakeRegistry();
    const manager = createRecordingHotkeysManager({ shortcut: reg.adapter, handlers: noopHandlers, platform: 'win32' });
    manager.sync({ signedIn: true, phase: 'recording', config: baseConfig });
    manager.sync({ signedIn: true, phase: 'recording', config: { ...baseConfig, bookmark: 'Command+Alt+M' } });
    expect(reg.unregisterCalls).toEqual([DEFAULT_RECORDING_BOOKMARK_ACCELERATOR]);
    expect(reg.registered.has('Command+Alt+M')).toBe(true);
  });
});
