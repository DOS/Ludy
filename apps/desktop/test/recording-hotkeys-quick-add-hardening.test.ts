// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for recording-hotkeys.ts and quick-add.ts (#11674):
// getter/Proxy snapshots, invisible/filler/NFC Unicode hygiene, sanitized error logs,
// re-entrant unregisterAll cleanup, bounded tag scans, and submit guards.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  createRecordingHotkeysManager,
  formatRecordingHotkeysError,
  type GlobalShortcutAdapter,
  type RecordingHotkeyFailure,
  type RecordingHotkeysSyncInput,
} from '../src/capture/recording-hotkeys.ts';
import type { FetchLike } from '../src/exchange.ts';
import {
  DEFAULT_QUICK_ADD_ACCELERATOR,
  DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
  DEFAULT_RECORDING_NOTE_ACCELERATOR,
  DEFAULT_RECORDING_PAUSE_ACCELERATOR,
} from '../src/prefs.ts';
import {
  parseQuickAddTags,
  QUICK_ADD_DETAILS_MAX,
  QUICK_ADD_TAGS_MAX,
  QUICK_ADD_TITLE_MAX,
  submitQuickAdd,
  validateQuickAddDraft,
  type QuickAddInput,
  type QuickAddSession,
} from '../src/quick-add.ts';

const LUDY = 'https://ludy.example.vn';
const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const BASE_CONFIG = {
  enabled: true,
  bookmark: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
  note: DEFAULT_RECORDING_NOTE_ACCELERATOR,
  pause: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
};

function makeShortcutRegistry(opts?: {
  onRegister?: (accelerator: string, cb: () => void) => boolean | undefined;
  onUnregister?: (accelerator: string) => void;
}) {
  const registered = new Map<string, () => void>();
  const registerCalls: string[] = [];
  const unregisterCalls: string[] = [];
  const adapter: GlobalShortcutAdapter = {
    register(accelerator, cb) {
      registerCalls.push(accelerator);
      if (opts?.onRegister) {
        const result = opts.onRegister(accelerator, cb);
        if (result === false) return false;
      }
      registered.set(accelerator, cb);
      return true;
    },
    unregister(accelerator) {
      unregisterCalls.push(accelerator);
      registered.delete(accelerator);
      opts?.onUnregister?.(accelerator);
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

describe('recording-hotkeys.ts hardening (#11674)', () => {
  it('strips invisible fillers, variation selectors, Unicode tags, and lone surrogates, normalizes NFC, and bounds label length', () => {
    const invisibleOnly =
      '\u00AD\u034F\u115F\u1160\u180B\u180C\u180D\u180E\u200B\u200C\u200D\u2060\u2061\u2066\u2069' +
      '\u2800\u3164\uFE00\uFE0F\uFEFF\uFFA0\uFFF9\uFFFA\uFFFB\u{E0001}\u{E007F}\u{E0100}\u{E01EF}\uD800 \uDC00';

    // Invisible/filler/lone-surrogate-only label omits empty parentheses.
    expect(
      formatRecordingHotkeysError([{ action: 'bookmark', accelerator: invisibleOnly }], 'darwin'),
    ).toBe('Không đăng ký được phím tắt ghi âm Đánh dấu vì đang bị ứng dụng khác dùng.');

    // Invisible chars injected inside a real accelerator are stripped cleanly; NFD normalizes to NFC.
    expect(
      formatRecordingHotkeysError(
        [
          {
            action: 'bookmark',
            accelerator: `\u200D\u034F\u3164CommandOrControl+Alt+M\uFE0F\u{E0020}\u{E0100}\uD800`,
          },
          {
            action: 'note',
            accelerator: 'Phi\u0301m\u2800\u115F\uFFA0\uFFF9\u{E007F}\uDC00',
          },
        ],
        'darwin',
      ),
    ).toBe(
      'Không đăng ký được phím tắt ghi âm Đánh dấu (Cmd+Option+M), Ghi chú nhanh (Phím) vì đang bị ứng dụng khác dùng.',
    );

    // Overlong accelerator label is bounded (<= 64 code points) without splitting astral emoji.
    const longErr = formatRecordingHotkeysError(
      [{ action: 'pause', accelerator: '🚀'.repeat(2000) }],
      'win32',
    );
    expect(longErr).not.toBeNull();
    const match = /\(([^)]+)\)/.exec(longErr ?? '');
    expect(match).not.toBeNull();
    expect(Array.from(match![1]!).length).toBeLessThanOrEqual(64);
    expect(/\p{Cs}/u.test(match![1]!)).toBe(false);
  });

  it('sanitizes OS and action errors in safeLog against CR/LF log injection, BiDi/invisible chars, and unbounded length', async () => {
    const logs: string[] = [];
    const reg = makeShortcutRegistry({
      onRegister(accelerator) {
        if (accelerator === DEFAULT_RECORDING_BOOKMARK_ACCELERATOR) {
          throw new Error('OS fail\r\nFAKE_LOG: ok\u202E\u200D\u3164\u{E0001}\uD800');
        }
        if (accelerator === DEFAULT_RECORDING_NOTE_ACCELERATOR) {
          throw new Error('x'.repeat(500));
        }
        return true;
      },
      onUnregister() {
        const hostile = new Error('ignored');
        Object.defineProperty(hostile, 'message', {
          get() {
            throw new Error('message getter boom');
          },
        });
        throw hostile;
      },
    });

    let pauseCall = 0;
    const manager = createRecordingHotkeysManager({
      shortcut: reg.adapter,
      log: (msg) => logs.push(msg),
      handlers: {
        onBookmark: () => undefined,
        onQuickNoteFocus: () => undefined,
        onTogglePause: () => {
          pauseCall += 1;
          if (pauseCall === 1) {
            throw 'Lo\u0302\u0303i\u2028do\u0300ng\u2029moi\u200B\uFE0F';
          }
          if (pauseCall === 2) {
            return Promise.reject(Object.create(null));
          }
          throw new Error('\r\n\u200B\u3164');
        },
      },
    });

    manager.sync({ signedIn: true, phase: 'recording', config: BASE_CONFIG });
    reg.trigger(DEFAULT_RECORDING_PAUSE_ACCELERATOR);
    reg.trigger(DEFAULT_RECORDING_PAUSE_ACCELERATOR);
    await new Promise((resolve) => setTimeout(resolve, 10));
    reg.trigger(DEFAULT_RECORDING_PAUSE_ACCELERATOR);
    manager.unregisterAll();

    // Every logged line is single-line, free of control/BiDi/invisible/lone-surrogate chars, and capped.
    expect(logs.length).toBeGreaterThanOrEqual(5);
    for (const line of logs) {
      expect(line).not.toMatch(/[\r\n\u2028\u2029\u202E\u200B\u3164]|\u200D|\uFE0F/);
    }
    expect(logs[0]).toBe('recording hotkey register failed: OS fail FAKE_LOG: ok');
    const longBody = logs[1]!.replace(/^recording hotkey register failed: /, '');
    expect(Array.from(longBody).length).toBe(200);
    expect(logs[2]).toBe('recording hotkey (pause) failed: Lỗi dòng moi');
    expect(logs[3]).toBe('recording hotkey (pause) failed: Unknown error');
    expect(logs[4]).toBe('recording hotkey (pause) failed: Error');
    expect(logs[5]).toBe('recording hotkey unregister failed: Error');
  });

  it('guards isPromiseLike against throwing .then getters without wedging action locks', () => {
    const reg = makeShortcutRegistry();
    const logs: string[] = [];
    let calls = 0;

    const manager = createRecordingHotkeysManager({
      shortcut: reg.adapter,
      log: (msg) => logs.push(msg),
      handlers: {
        onBookmark: () => {
          calls += 1;
          const throwingThenable = {};
          Object.defineProperty(throwingThenable, `${'th'}en`, {
            get() {
              throw new Error('then getter boom');
            },
          });
          return throwingThenable as unknown as Promise<unknown>;
        },
        onQuickNoteFocus: () => undefined,
        onTogglePause: () => undefined,
      },
    });

    manager.sync({ signedIn: true, phase: 'recording', config: BASE_CONFIG });
    expect(() => reg.trigger(DEFAULT_RECORDING_BOOKMARK_ACCELERATOR)).not.toThrow();
    expect(() => reg.trigger(DEFAULT_RECORDING_BOOKMARK_ACCELERATOR)).not.toThrow();
    expect(calls).toBe(2);
    expect(logs).toEqual([]);
  });

  it('guards formatRecordingHotkeysError against non-arrays, prototype keys, throwing getters, duplicates, and huge arrays', () => {
    // Non-arrays and throwing Proxy arrays return null.
    expect(formatRecordingHotkeysError(null as unknown as RecordingHotkeyFailure[])).toBeNull();
    expect(formatRecordingHotkeysError(undefined as unknown as RecordingHotkeyFailure[])).toBeNull();
    expect(formatRecordingHotkeysError({} as unknown as RecordingHotkeyFailure[])).toBeNull();
    const throwingArrayProxy = new Proxy([] as RecordingHotkeyFailure[], {
      get(_target, prop) {
        if (prop === 'length') throw new Error('length boom');
        return undefined;
      },
    });
    expect(formatRecordingHotkeysError(throwingArrayProxy)).toBeNull();
    const symbolLengthProxy = new Proxy([] as RecordingHotkeyFailure[], {
      get(_target, prop) {
        if (prop === 'length') return Symbol('bad-length');
        return undefined;
      },
    });
    expect(formatRecordingHotkeysError(symbolLengthProxy)).toBeNull();

    // Prototype keys, null/malformed entries, and throwing action getters are skipped safely.
    const badEntries = [
      null,
      undefined,
      42,
      [],
      { action: 'toString', accelerator: 'CommandOrControl+Alt+M' },
      { action: 'constructor', accelerator: 'CommandOrControl+Alt+M' },
      { action: '__proto__', accelerator: 'CommandOrControl+Alt+M' },
      { action: 'valueOf', accelerator: 'CommandOrControl+Alt+M' },
      {
        get action() {
          throw new Error('action getter boom');
        },
        accelerator: 'CommandOrControl+Alt+M',
      },
    ] as unknown as RecordingHotkeyFailure[];
    expect(formatRecordingHotkeysError(badEntries, 'darwin')).toBeNull();

    // Throwing accelerator getter omits parentheses, and duplicate actions are deduplicated.
    const mixed = [
      {
        action: 'bookmark',
        get accelerator() {
          throw new Error('accelerator getter boom');
        },
      },
      { action: 'bookmark', accelerator: 'CommandOrControl+Alt+B' },
      { action: 'note', accelerator: DEFAULT_RECORDING_NOTE_ACCELERATOR },
      { action: 'note', accelerator: 'CommandOrControl+Alt+K' },
    ] as unknown as RecordingHotkeyFailure[];
    expect(formatRecordingHotkeysError(mixed, 'darwin')).toBe(
      'Không đăng ký được phím tắt ghi âm Đánh dấu, Ghi chú nhanh (Cmd+Option+N) vì đang bị ứng dụng khác dùng.',
    );

    // Unbounded huge array with valid entries at the start stays fast and bounded.
    const huge = Array.from({ length: 50_000 }, (_, i) =>
      i === 0 ? { action: 'pause', accelerator: DEFAULT_RECORDING_PAUSE_ACCELERATOR } : null,
    ) as unknown as RecordingHotkeyFailure[];
    expect(formatRecordingHotkeysError(huge, 'win32')).toBe(
      'Không đăng ký được phím tắt ghi âm Tạm dừng/Tiếp tục (Ctrl+Alt+P) vì đang bị ứng dụng khác dùng.',
    );
  });

  it('snapshots manager options once at creation and snapshots sync input/config inside try/catch (failing closed on throw)', () => {
    const reg = makeShortcutRegistry();
    const events: string[] = [];
    const logs: string[] = [];
    let shortcutReads = 0;
    let handlersReads = 0;
    let platformReads = 0;
    let logReads = 0;

    const options = {
      get shortcut() {
        shortcutReads += 1;
        if (shortcutReads > 1) throw new Error('options.shortcut re-read');
        return reg.adapter;
      },
      get handlers() {
        handlersReads += 1;
        if (handlersReads > 1) throw new Error('options.handlers re-read');
        return {
          onBookmark: () => {
            events.push('bookmark');
          },
          onQuickNoteFocus: () => {
            events.push('note');
          },
          onTogglePause: () => {
            events.push('pause');
          },
        };
      },
      get platform(): NodeJS.Platform {
        platformReads += 1;
        if (platformReads > 1) throw new Error('options.platform re-read');
        return 'win32';
      },
      get log() {
        logReads += 1;
        if (logReads > 1) throw new Error('options.log re-read');
        return (msg: string) => logs.push(msg);
      },
    };

    const manager = createRecordingHotkeysManager(options);
    expect(shortcutReads).toBe(1);
    expect(handlersReads).toBe(1);
    expect(platformReads).toBe(1);
    expect(logReads).toBe(1);

    // TOCTOU input/config getters: every field is read at most once.
    const reads: Record<string, number> = {};
    const countRead = <T,>(key: string, value: T): T => {
      reads[key] = (reads[key] ?? 0) + 1;
      if (reads[key]! > 1) throw new Error(`TOCTOU re-read of ${key}`);
      return value;
    };

    const toctouInput: RecordingHotkeysSyncInput = {
      get signedIn() {
        return countRead('signedIn', true);
      },
      get phase() {
        return countRead('phase', 'recording' as const);
      },
      get quickAddAccelerator() {
        return countRead('quickAddAccelerator', DEFAULT_QUICK_ADD_ACCELERATOR);
      },
      get retryFailed() {
        return countRead('retryFailed', false);
      },
      get config() {
        return countRead('config', {
          get enabled() {
            return countRead('config.enabled', true);
          },
          get bookmark() {
            return countRead('config.bookmark', DEFAULT_RECORDING_BOOKMARK_ACCELERATOR);
          },
          get note() {
            return countRead('config.note', DEFAULT_RECORDING_NOTE_ACCELERATOR);
          },
          get pause() {
            return countRead('config.pause', DEFAULT_RECORDING_PAUSE_ACCELERATOR);
          },
        });
      },
    };

    const okStatus = manager.sync(toctouInput);
    expect(okStatus.active).toBe(true);
    expect(reg.registered.size).toBe(3);
    expect(reads).toEqual({
      signedIn: 1,
      phase: 1,
      quickAddAccelerator: 1,
      retryFailed: 1,
      config: 1,
      'config.enabled': 1,
      'config.bookmark': 1,
      'config.note': 1,
      'config.pause': 1,
    });

    reg.trigger(DEFAULT_RECORDING_BOOKMARK_ACCELERATOR);
    expect(events).toEqual(['bookmark']);

    // Throwing getter on input or input.config while active fails closed and unregisters all shortcuts.
    const throwingInputs: unknown[] = [
      {
        get signedIn() {
          throw new Error('signedIn boom');
        },
      },
      {
        signedIn: true,
        phase: 'recording',
        get config() {
          throw new Error('config boom');
        },
      },
      {
        signedIn: true,
        phase: 'recording',
        config: {
          enabled: true,
          bookmark: DEFAULT_RECORDING_BOOKMARK_ACCELERATOR,
          get note() {
            throw new Error('note getter boom');
          },
          pause: DEFAULT_RECORDING_PAUSE_ACCELERATOR,
        },
      },
      {
        signedIn: true,
        phase: 'recording',
        config: BASE_CONFIG,
        get retryFailed() {
          throw new Error('retryFailed boom');
        },
      },
    ];

    for (const bad of throwingInputs) {
      manager.sync({ signedIn: true, phase: 'recording', config: BASE_CONFIG });
      expect(reg.registered.size).toBe(3);
      const failedStatus = manager.sync(bad as RecordingHotkeysSyncInput);
      expect(failedStatus).toEqual({ active: false, registered: {}, failures: [] });
      expect(reg.registered.size).toBe(0);
    }
  });

  it('clears entries before safeUnregister so re-entrant sync inside shortcut.unregister leaves no stale entries or leaked OS bindings', () => {
    let reentrantHook: ((accelerator: string) => void) | null = null;
    const reg = makeShortcutRegistry({
      onUnregister(accelerator) {
        const hook = reentrantHook;
        if (hook) {
          reentrantHook = null;
          hook(accelerator);
        }
      },
    });

    const manager = createRecordingHotkeysManager({
      shortcut: reg.adapter,
      platform: 'win32',
      handlers: {
        onBookmark: () => undefined,
        onQuickNoteFocus: () => undefined,
        onTogglePause: () => undefined,
      },
    });

    // Case 1: re-entrant sync switches bookmark & pause to new keys while reusing note's key.
    manager.sync({ signedIn: true, phase: 'recording', config: BASE_CONFIG });
    expect(reg.registered.size).toBe(3);

    reentrantHook = () => {
      manager.sync({
        signedIn: true,
        phase: 'recording',
        config: {
          enabled: true,
          bookmark: 'CommandOrControl+Alt+1',
          note: DEFAULT_RECORDING_NOTE_ACCELERATOR,
          pause: 'CommandOrControl+Alt+3',
        },
      });
    };

    manager.unregisterAll();

    // New sync state is intact, reused note binding stays live, and unowned old bookmark/pause bindings are unregistered.
    expect(manager.status()).toEqual({
      active: true,
      registered: {
        bookmark: 'CommandOrControl+Alt+1',
        note: DEFAULT_RECORDING_NOTE_ACCELERATOR,
        pause: 'CommandOrControl+Alt+3',
      },
      failures: [],
    });
    expect(Array.from(reg.registered.keys()).sort()).toEqual(
      ['CommandOrControl+Alt+1', 'CommandOrControl+Alt+3', DEFAULT_RECORDING_NOTE_ACCELERATOR].sort(),
    );
    expect(reg.registered.has(DEFAULT_RECORDING_BOOKMARK_ACCELERATOR)).toBe(false);
    expect(reg.registered.has(DEFAULT_RECORDING_PAUSE_ACCELERATOR)).toBe(false);

    // Case 2: re-entrant sync to idle during unregisterAll still cleans up every remaining old OS binding.
    reentrantHook = () => {
      manager.sync({ signedIn: true, phase: 'idle', config: BASE_CONFIG });
    };
    manager.unregisterAll();
    expect(manager.status()).toEqual({ active: false, registered: {}, failures: [] });
    expect(reg.registered.size).toBe(0);
  });
});

describe('quick-add.ts hardening (#11674)', () => {
  it('strips invisible fillers, variation selectors, tags, and lone surrogates, keeps U+0085 stripped, normalizes U+2028/U+2029 and NFC', () => {
    const invisibleOnly =
      '\u00AD\u034F\u115F\u1160\u180B\u180C\u180D\u180E\u200B\u200C\u200D\u2060\u2061\u2062\u2063\u2064' +
      '\u2066\u2069\u2800\u3164\uFE00\uFE0F\uFEFF\uFFA0\uFFF9\uFFFA\uFFFB\u{E0001}\u{E007F}\u{E0100}\u{E01EF}\uD800 \uDC00';

    // Zero-width/filler/tag/lone-surrogate-only title fails validation as empty.
    expect(validateQuickAddDraft({ kind: 'note', title: invisibleOnly })).toEqual({
      ok: false,
      error: 'Hãy nhập tiêu đề trước khi lưu.',
    });
    expect(validateQuickAddDraft({ kind: 'todo', title: '\u200B\u200C\u200D\uFEFF\u3164\u2800' })).toEqual({
      ok: false,
      error: 'Hãy nhập tiêu đề trước khi lưu.',
    });

    // Keeps U+0085 stripped (not space), normalizes U+2028/U+2029 to line breaks, strips invisible chars, and normalizes NFC.
    const noteRes = validateQuickAddDraft({
      kind: 'note',
      title: 'Tie\u200B\u0302\u0301ng\u2028Vie\u034F\u0302\u0323t\u0085A\u2029B\u3164\uFE0F\u{E0001}\u{E0100}\uD800',
      body: 'Do\u0300ng 1\u2028Do\u0300ng 2\u2029Do\u0300ng 3\u0085!\u200B\u2800\uFFA0\u{E0020}\uDC00',
      tags: 'Ho\u0323p\u2800\u3164, \u{E0001}sales\uFE0F\uD800, \u2028vip\u2029',
    });
    expect(noteRes).toEqual({
      ok: true,
      kind: 'note',
      title: 'Tiếng ViệtA B',
      body: 'Dòng 1\nDòng 2\nDòng 3!',
      tags: ['họp', 'sales', 'vip'],
    });

    // NFD Vietnamese title and details match NFC server code-point limits (200 / 4000).
    const nfdChar = 'e\u0302\u0323'; // 3 code points in NFD, 1 code point in NFC ('ệ')
    const nfdTitleExact = validateQuickAddDraft({ kind: 'note', title: nfdChar.repeat(QUICK_ADD_TITLE_MAX) });
    expect(nfdTitleExact.ok).toBe(true);
    if (nfdTitleExact.ok) {
      expect(nfdTitleExact.title).toBe('ệ'.repeat(QUICK_ADD_TITLE_MAX));
    }
    expect(validateQuickAddDraft({ kind: 'note', title: nfdChar.repeat(QUICK_ADD_TITLE_MAX + 1) }).ok).toBe(false);

    const nfdDetailsExact = validateQuickAddDraft({
      kind: 'todo',
      title: 'Todo',
      body: nfdChar.repeat(QUICK_ADD_DETAILS_MAX),
    });
    expect(nfdDetailsExact.ok).toBe(true);
    expect(
      validateQuickAddDraft({ kind: 'todo', title: 'Todo', body: nfdChar.repeat(QUICK_ADD_DETAILS_MAX + 1) }).ok,
    ).toBe(false);

    // Valid emoji ZWJ, skin-tone, variation-selector, keycap, and flag tag sequences survive unchanged in titles, bodies, details, and tags.
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
    const dev = '\u{1F469}\u{1F3FD}\u200D\u{1F4BB}';
    const heart = '\u2764\uFE0F';
    const keycapOne = '1\uFE0F\u20E3';
    const englandFlag = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
    const emojiNote = validateQuickAddDraft({
      kind: 'note',
      title: `${family} ${dev} ${heart} ${keycapOne} ${englandFlag}`,
      body: `Line 1 ${family} ${dev}\nLine 2 ${heart} ${keycapOne} ${englandFlag}`,
      tags: `${heart}, ${dev}, ${englandFlag}, \u200Dstray\uFE0F\u{E0001}`,
    });
    expect(emojiNote).toEqual({
      ok: true,
      kind: 'note',
      title: `${family} ${dev} ${heart} ${keycapOne} ${englandFlag}`,
      body: `Line 1 ${family} ${dev}\nLine 2 ${heart} ${keycapOne} ${englandFlag}`,
      tags: [heart, dev, englandFlag, 'stray'],
    });
    const emojiTodo = validateQuickAddDraft({
      kind: 'todo',
      title: `${keycapOne} ${heart}`,
      body: `${family} ${dev} ${englandFlag}`,
    });
    expect(emojiTodo).toEqual({
      ok: true,
      kind: 'todo',
      title: `${keycapOne} ${heart}`,
      details: `${family} ${dev} ${englandFlag}`,
      dueOn: null,
      dueTime: null,
    });

    // Rejects invisible fillers, Unicode tags, variation selectors, lone surrogates, and U+2028/U+2029 in dueOn/dueTime/timeZone.
    for (const bad of ['\u3164', '\u2800', '\uFE0F', '\u{E0001}', '\u{E0100}', '\uD800', '\u2028', '\u2029']) {
      expect(validateQuickAddDraft({ kind: 'todo', title: 'Task', timeZone: `UTC${bad}` }).ok).toBe(false);
      expect(validateQuickAddDraft({ kind: 'todo', title: 'Task', dueOn: `2026-12-01${bad}` }).ok).toBe(false);
      expect(
        validateQuickAddDraft({ kind: 'todo', title: 'Task', dueOn: '2026-12-01', dueTime: `09:30${bad}` }).ok,
      ).toBe(false);
    }
  });

  it('bounds parseQuickAddTags with indexOf scan without split allocation or mid-tag truncation', () => {
    // Stops immediately once QUICK_ADD_TAGS_MAX unique tags are collected.
    const manyTags = Array.from({ length: 100_000 }, (_, i) => `tag-${i}`).join(',');
    const parsed = parseQuickAddTags(manyTags);
    expect(parsed).toHaveLength(QUICK_ADD_TAGS_MAX);
    expect(parsed[0]).toBe('tag-0');
    expect(parsed[QUICK_ADD_TAGS_MAX - 1]).toBe(`tag-${QUICK_ADD_TAGS_MAX - 1}`);

    // Bounded scan cap handles huge empty-comma and single-token payloads cleanly.
    expect(parseQuickAddTags(','.repeat(200_000))).toEqual([]);
    expect(parseQuickAddTags('a'.repeat(200_000))).toEqual([]);

    // Never truncates an over-boundary segment into a bogus partial tag.
    const overBoundary = `alpha,beta,${'z'.repeat(30_000)}`;
    expect(parseQuickAddTags(overBoundary)).toEqual(['alpha', 'beta']);

    const exactBoundaryTag = `${'x'.repeat(16_380)},hello`;
    expect(parseQuickAddTags(exactBoundaryTag)).toEqual([]);

    // Stray U+FE0F after ASCII keycap bases (#, *, 0-9 without U+20E3) is stripped and cannot create invisible or duplicate tags,
    // while valid #️⃣ keycap emoji tags survive intact.
    expect(parseQuickAddTags('#\uFE0F, #\uFE0Fsales, sales, 2026\uFE0F, 2026, #\uFE0F\u20E3')).toEqual([
      'sales',
      '2026',
      '#\uFE0F\u20E3',
    ]);
  });

  it('snapshots draft and todoDraft fields once inside try/catch in validateQuickAddDraft', () => {
    // Note draft TOCTOU: each property read once.
    const noteReads: Record<string, number> = {};
    const count = <T,>(store: Record<string, number>, key: string, value: T): T => {
      store[key] = (store[key] ?? 0) + 1;
      if (store[key]! > 1) throw new Error(`TOCTOU re-read of ${key}`);
      return value;
    };

    const noteDraft: QuickAddInput = {
      get kind() {
        return count(noteReads, 'kind', 'note' as const);
      },
      get title() {
        return count(noteReads, 'title', 'Meeting note');
      },
      get body() {
        return count(noteReads, 'body', 'Summary');
      },
      get tags() {
        return count(noteReads, 'tags', 'sales, vip');
      },
    };
    expect(validateQuickAddDraft(noteDraft)).toEqual({
      ok: true,
      kind: 'note',
      title: 'Meeting note',
      body: 'Summary',
      tags: ['sales', 'vip'],
    });
    expect(noteReads).toEqual({ kind: 1, title: 1, body: 1, tags: 1 });

    // Todo draft TOCTOU: each property read once.
    const todoReads: Record<string, number> = {};
    const todoDraft: QuickAddInput = {
      get kind() {
        return count(todoReads, 'kind', 'todo' as const);
      },
      get title() {
        return count(todoReads, 'title', 'Send quote');
      },
      get body() {
        return count(todoReads, 'body', 'Details');
      },
      get dueOn() {
        return count(todoReads, 'dueOn', '2026-12-25');
      },
      get dueTime() {
        return count(todoReads, 'dueTime', '10:30');
      },
      get timeZone() {
        return count(todoReads, 'timeZone', 'Asia/Ho_Chi_Minh');
      },
    };
    expect(validateQuickAddDraft(todoDraft)).toEqual({
      ok: true,
      kind: 'todo',
      title: 'Send quote',
      details: 'Details',
      dueOn: '2026-12-25',
      dueTime: '10:30',
      timeZone: 'Asia/Ho_Chi_Minh',
    });
    expect(todoReads).toEqual({ kind: 1, title: 1, body: 1, dueOn: 1, dueTime: 1, timeZone: 1 });

    // Throwing getters return { ok: false, error } without throwing.
    const throwingDrafts: unknown[] = [
      {
        get kind() {
          throw new Error('kind boom');
        },
      },
      {
        kind: 'note',
        get title() {
          throw new Error('title boom');
        },
      },
      {
        kind: 'note',
        title: 'Ok',
        get tags() {
          throw new Error('tags boom');
        },
      },
      {
        kind: 'todo',
        title: 'Ok',
        get dueOn() {
          throw new Error('dueOn boom');
        },
      },
      {
        kind: 'todo',
        title: 'Ok',
        get timeZone() {
          throw new Error('tz boom');
        },
      },
    ];
    for (const bad of throwingDrafts) {
      expect(validateQuickAddDraft(bad as QuickAddInput)).toEqual({
        ok: false,
        error: 'Dữ liệu lưu nhanh không hợp lệ.',
      });
    }
  });

  it('snapshots session fields once, rejects throwing session getters, non-function fetchImpl, and empty noteId/todoId', async () => {
    let fetchCalls = 0;
    const okFetch: FetchLike = async (url) => {
      fetchCalls += 1;
      if (String(url).endsWith('/api/rpc/notes/clip')) {
        return json(200, { json: { noteId: 'note-ok' } });
      }
      return json(200, { json: { todoId: 'todo-ok' } });
    };

    // TOCTOU session getters are read once each.
    const sessReads: Record<string, number> = {};
    const toctouSession: QuickAddSession = {
      get notesEnabled() {
        sessReads.notesEnabled = (sessReads.notesEnabled ?? 0) + 1;
        if (sessReads.notesEnabled > 1) throw new Error('notesEnabled re-read');
        return true;
      },
      get token() {
        sessReads.token = (sessReads.token ?? 0) + 1;
        if (sessReads.token > 1) throw new Error('token re-read');
        return 'crx_valid_token';
      },
      get apiUrl() {
        sessReads.apiUrl = (sessReads.apiUrl ?? 0) + 1;
        if (sessReads.apiUrl > 1) throw new Error('apiUrl re-read');
        return 'https://api.ludy.example.vn';
      },
      get ludyUrl() {
        sessReads.ludyUrl = (sessReads.ludyUrl ?? 0) + 1;
        if (sessReads.ludyUrl > 1) throw new Error('ludyUrl re-read');
        return LUDY;
      },
    };
    const res = await submitQuickAdd(okFetch, toctouSession, { kind: 'note', title: 'Hello' });
    expect(res).toEqual({ ok: true, kind: 'note', id: 'note-ok' });
    expect(sessReads).toEqual({ notesEnabled: 1, token: 1, apiUrl: 1, ludyUrl: 1 });
    expect(fetchCalls).toBe(1);

    // Throwing getters on session fail closed without calling fetch.
    const throwingSessions: unknown[] = [
      {
        get notesEnabled() {
          throw new Error('notesEnabled boom');
        },
      },
      {
        notesEnabled: true,
        get token() {
          throw new Error('token boom');
        },
        ludyUrl: LUDY,
      },
      {
        notesEnabled: true,
        token: 'crx_tok',
        get apiUrl() {
          throw new Error('apiUrl boom');
        },
        ludyUrl: LUDY,
      },
      {
        notesEnabled: true,
        token: 'crx_tok',
        get ludyUrl() {
          throw new Error('ludyUrl boom');
        },
      },
    ];
    for (const badSession of throwingSessions) {
      const out = await submitQuickAdd(okFetch, badSession as QuickAddSession, { kind: 'note', title: 'Hello' });
      expect(out.ok).toBe(false);
    }
    expect(fetchCalls).toBe(1);

    // Rejects URLs and tokens containing invisible fillers, tags, lone surrogates, or U+2028/U+2029,
    // including trimmable control/invisible-only apiUrl values (must not silently fall back to ludyUrl).
    for (const badApiUrl of ['\r\n', '\t', '\u2028', '\uFEFF']) {
      expect(
        (
          await submitQuickAdd(
            okFetch,
            { ludyUrl: LUDY, apiUrl: badApiUrl, token: 'crx_tok', notesEnabled: true },
            { kind: 'note', title: 'Hello' },
          )
        ).ok,
      ).toBe(false);
    }
    for (const bad of ['\u3164', '\u{E0001}', '\uD800', '\u2028']) {
      expect(
        (
          await submitQuickAdd(
            okFetch,
            { ludyUrl: `${LUDY}${bad}`, token: 'crx_tok', notesEnabled: true },
            { kind: 'note', title: 'Hello' },
          )
        ).ok,
      ).toBe(false);
      expect(
        (
          await submitQuickAdd(
            okFetch,
            { ludyUrl: LUDY, token: `crx_tok${bad}`, notesEnabled: true },
            { kind: 'note', title: 'Hello' },
          )
        ).ok,
      ).toBe(false);
    }
    expect(fetchCalls).toBe(1);

    // Non-function fetchImpl returns { ok: false, error } without throwing.
    const validSession: QuickAddSession = { ludyUrl: LUDY, token: 'crx_tok', notesEnabled: true };
    for (const badFetch of [null, undefined, {}, 'fetch'] as unknown as FetchLike[]) {
      const out = await submitQuickAdd(badFetch, validSession, { kind: 'note', title: 'Hello' });
      expect(out).toEqual({
        ok: false,
        error: 'Không kết nối được máy chủ Ludy. Kiểm tra mạng rồi thử lại.',
      });
    }

    // Empty, whitespace, or non-string noteId / todoId is rejected cleanly.
    for (const badId of ['', '   ', null, 123]) {
      const noteOut = await submitQuickAdd(
        async () => json(200, { json: { noteId: badId } }),
        validSession,
        { kind: 'note', title: 'Hello' },
      );
      expect(noteOut.ok).toBe(false);

      const todoOut = await submitQuickAdd(
        async () => json(200, { json: { todoId: badId } }),
        validSession,
        { kind: 'todo', title: 'Task' },
      );
      expect(todoOut.ok).toBe(false);
    }
  });

  it('keeps SPDX license headers and zero em dashes in hardened source files', () => {
    for (const rel of ['../src/capture/recording-hotkeys.ts', '../src/quick-add.ts']) {
      const src = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
      expect(src).not.toContain('\u2014');
    }
  });
});
