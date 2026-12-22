// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #11587: windows.ts and consent.ts getter/Proxy guards, variation-selector/tag fillers,
// internal-whitespace hwnd rejection, exec arg caps, grapheme-safe title truncation, bounded scans, and strict ISO dates.
import type { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  MAX_CONSENT_TITLE_SCAN_CHARS,
  consentBlocker,
  formatCaptureAlreadyRunning,
} from '../src/capture/consent.ts';
import {
  MAX_EXEC_ARGS,
  MAX_RAW_WINDOW_TITLE_SCAN_CHARS,
  classifyMeetingWindow,
  createExecHelper,
  listMeetingWindows,
  resolveHelperExePath,
  sanitizePastedJoinUrl,
  selectOfferedWindows,
  type NativeWindowInfo,
} from '../src/capture/windows.ts';

describe('windows.ts and consent.ts hardening (#11587)', () => {
  it('blocks variation selectors and Unicode tags across titles, hwnds, paths, join URLs, exec args, and consentBlocker, and rejects internal-whitespace hwnds', async () => {
    // Variation-selector-only and disguised ignored titles fail closed in classifyMeetingWindow.
    for (const invisibleTitle of [
      '\uFE00',
      '\uFE0E',
      '\uFE0F',
      '\u{E0100}',
      '\u{E01EF}',
      ' \uFE00\uFE0F\u{E0100}\u{E01EF}\u{E0001}\u{E007F} ',
      'Default\uFE0F IME',
      'Default\u{E0100} IME',
      'MSCTFIME\uFE0E UI',
      'Program\u{E01EF} Manager',
    ]) {
      expect(
        classifyMeetingWindow({
          hwnd: '0x100',
          pid: 1000,
          exe: 'Zoom.exe',
          title: invisibleTitle,
        }),
      ).toBeNull();
    }

    // Visible title with smuggled variation selectors has them stripped cleanly.
    const cleaned = classifyMeetingWindow({
      hwnd: '0x101',
      pid: 1001,
      exe: 'Zoom.exe',
      title: 'Họp\uFE0F triển\u{E0100} khai\uFE00',
    });
    expect(cleaned?.title).toBe('Họp triển khai');

    // sanitizeHwnd rejects variation selectors and internal ASCII/Unicode whitespace while keeping outer trim.
    expect(
      classifyMeetingWindow({
        hwnd: '  0x102  ',
        pid: 1002,
        exe: 'Zoom.exe',
        title: 'Standup',
      })?.hwnd,
    ).toBe('0x102');

    for (const badHwnd of [
      '0x10 0x11',
      '0x10\u00A00x11',
      '0x10\u20000x11',
      '0x10\u30000x11',
      '0x10\uFE00',
      '0x10\uFE0F',
      '0x10\u{E0100}',
      '0x10\u{E01EF}',
    ]) {
      expect(
        classifyMeetingWindow({
          hwnd: badHwnd,
          pid: 1003,
          exe: 'Zoom.exe',
          title: 'Standup',
        }),
      ).toBeNull();
    }

    // macOS passthrough windows also reject internal-whitespace and variation-selector hwnds.
    const macFiltered = await listMeetingWindows({
      platform: 'darwin',
      listMacApps: async () => [
        { hwnd: 'mac:10 20', pid: 1010, client: 'zoom', appName: 'Zoom', title: 'Bad Space HWND' },
        { hwnd: 'mac:11\uFE0F', pid: 1011, client: 'zoom', appName: 'Zoom', title: 'Bad VS HWND' },
        { hwnd: 'mac:12', pid: 1012, client: 'zoom', appName: 'Zoom', title: '\uFE0F\u{E0100}' },
        { hwnd: '  mac:13  ', pid: 1013, client: 'zoom', appName: 'Zoom', title: 'Valid Mac Call' },
      ],
    });
    expect(macFiltered).toEqual([
      { hwnd: 'mac:13', pid: 1013, client: 'zoom', appName: 'Zoom', title: 'Valid Mac Call' },
    ]);

    // Join URLs and packaged helper paths reject variation selectors.
    for (const badUrl of [
      'https://meet.google.com/abc-defg-hij\uFE0F',
      'https://zoom.us/j/123456\uFE00',
      'https://teams.microsoft.com/l/meetup-join/19\u{E0100}abc',
      'zoom.us/j/123\u{E01EF}456',
    ]) {
      expect(sanitizePastedJoinUrl(badUrl)).toBeUndefined();
    }

    let existsCalls = 0;
    for (const badResourcesPath of [
      'C:\\Ludy\uFE00\\resources',
      'C:\\Ludy\uFE0F\\resources',
      'C:\\Ludy\u{E0100}\\resources',
      'C:\\Ludy\u{E01EF}\\resources',
    ]) {
      expect(
        resolveHelperExePath({
          isPackaged: true,
          resourcesPath: badResourcesPath,
          platform: 'win32',
          exists: () => {
            existsCalls += 1;
            return true;
          },
        }),
      ).toBeNull();
    }
    expect(existsCalls).toBe(0);

    // createExecHelper rejects variation selectors in exePath and args without spawning.
    let spawnCalls = 0;
    const guardedExec = createExecHelper({
      spawnImpl: (() => {
        spawnCalls += 1;
        return new EventEmitter();
      }) as unknown as typeof spawn,
    });
    await expect(guardedExec('helper\uFE0F.exe', ['--list-windows'])).resolves.toEqual({
      code: 1,
      stdout: '',
      stderr: 'SPAWN_FAILED',
    });
    await expect(guardedExec('helper.exe', ['--list-windows\u{E0100}'])).resolves.toEqual({
      code: 1,
      stdout: '',
      stderr: 'SPAWN_FAILED',
    });
    expect(spawnCalls).toBe(0);

    // consentBlocker rejects variation-selector-only and Unicode-tag-only titles as 'title'.
    for (const invisibleConsentTitle of [
      '\uFE00',
      '\uFE0E',
      '\uFE0F',
      '\u{E0100}',
      '\u{E01EF}',
      '\u{E0000}',
      '\u{E0001}',
      '\u{E0041}\u{E007F}',
      ' \uFE00\uFE0F\u{E0100}\u{E0020}\u{E0041}\u{E007F} ',
    ]) {
      expect(
        consentBlocker({
          title: invisibleConsentTitle,
          consentMethod: 'in_call_chat',
          consentAgreed: true,
        }),
      ).toBe('title');
    }

    // Real visible title mixed with variation selectors remains allowed.
    expect(
      consentBlocker({
        title: '⚠️ Họp tuần',
        consentMethod: 'in_call_chat',
        consentAgreed: true,
      }),
    ).toBeNull();
  });

  it('guards throwing getters, Proxies, arrays, and inherited properties on options and exec results, and caps exec args', async () => {
    type SpawnImpl = typeof spawn;

    // resolveHelperExePath fails closed on throwing getters, Proxies, arrays, non-boolean isPackaged, and inherited options.
    for (const field of ['platform', 'exists', 'isPackaged', 'resourcesPath'] as const) {
      const badOpts: Record<string, unknown> = {
        platform: 'win32',
        isPackaged: true,
        resourcesPath: 'C:\\Ludy\\resources',
        exists: () => true,
      };
      Object.defineProperty(badOpts, field, {
        get() {
          throw new Error(`resolve boom on ${field}`);
        },
      });
      expect(resolveHelperExePath(badOpts as Parameters<typeof resolveHelperExePath>[0])).toBeNull();
    }

    const throwingProxyResolve = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error('proxy descriptor boom');
        },
      },
    );
    expect(resolveHelperExePath(throwingProxyResolve as Parameters<typeof resolveHelperExePath>[0])).toBeNull();

    const revokedResolve = Proxy.revocable({ platform: 'win32' as const, exists: () => true }, {});
    revokedResolve.revoke();
    expect(resolveHelperExePath(revokedResolve.proxy)).toBeNull();
    expect(resolveHelperExePath([] as unknown as Parameters<typeof resolveHelperExePath>[0])).toBeNull();
    expect(
      resolveHelperExePath({
        platform: 'win32',
        isPackaged: 'true' as unknown as boolean,
        exists: () => true,
      }),
    ).toBeNull();

    const inheritedResourcesPath = Object.assign(Object.create({ resourcesPath: 'C:\\Ludy\\resources' }), {
      platform: 'win32' as const,
      isPackaged: true,
      exists: () => true,
    }) as Parameters<typeof resolveHelperExePath>[0];
    expect(resolveHelperExePath(inheritedResourcesPath)).toBeNull();

    const inheritedExists = Object.assign(Object.create({ exists: () => true }), {
      platform: 'win32' as const,
      isPackaged: true,
      resourcesPath: 'C:\\Ludy\\nonexistent-inherited-exists-check',
    }) as Parameters<typeof resolveHelperExePath>[0];
    expect(resolveHelperExePath(inheritedExists)).toBeNull();

    // createExecHelper fails closed to SPAWN_FAILED on throwing getters, Proxies, null, and arrays.
    let neverSpawned = 0;
    const countingSpawn = (() => {
      neverSpawned += 1;
      const ee = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill(): boolean };
      ee.stdout = new PassThrough();
      ee.stderr = new PassThrough();
      ee.kill = () => true;
      queueMicrotask(() => {
        ee.emit('close', 0);
      });
      return ee;
    }) as unknown as SpawnImpl;

    for (const field of ['spawnImpl', 'timeoutMs', 'maxStdoutBytes', 'maxStderrBytes'] as const) {
      const badOpts: Record<string, unknown> = { spawnImpl: countingSpawn };
      Object.defineProperty(badOpts, field, {
        get() {
          throw new Error(`exec opts boom on ${field}`);
        },
      });
      const helper = createExecHelper(badOpts as Parameters<typeof createExecHelper>[0]);
      await expect(helper('helper.exe', ['--list-windows'])).resolves.toEqual({
        code: 1,
        stdout: '',
        stderr: 'SPAWN_FAILED',
      });
    }

    const revokedExecOpts = Proxy.revocable({ spawnImpl: countingSpawn }, {});
    revokedExecOpts.revoke();
    for (const badExecOpts of [
      null,
      [],
      revokedExecOpts.proxy,
      new Proxy(
        {},
        {
          getOwnPropertyDescriptor() {
            throw new Error('exec proxy boom');
          },
        },
      ),
    ]) {
      const helper = createExecHelper(badExecOpts as Parameters<typeof createExecHelper>[0]);
      await expect(helper('helper.exe', ['--list-windows'])).resolves.toEqual({
        code: 1,
        stdout: '',
        stderr: 'SPAWN_FAILED',
      });
    }
    expect(neverSpawned).toBe(0);

    // sanitizeExecArgs enforces MAX_EXEC_ARGS = 64 and guards revoked Proxy args.
    let validSpawnCalls = 0;
    const validExec = createExecHelper({
      spawnImpl: (() => {
        validSpawnCalls += 1;
        const ee = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill(): boolean };
        ee.stdout = new PassThrough();
        ee.stderr = new PassThrough();
        ee.kill = () => true;
        queueMicrotask(() => {
          ee.stdout.write('ok');
          ee.emit('close', 0);
        });
        return ee;
      }) as unknown as SpawnImpl,
    });

    const exactMaxArgs = Array.from({ length: MAX_EXEC_ARGS }, (_, i) => `--arg-${i}`);
    await expect(validExec('helper.exe', exactMaxArgs)).resolves.toEqual({
      code: 0,
      stdout: 'ok',
      stderr: '',
    });
    expect(validSpawnCalls).toBe(1);

    const overMaxArgs = Array.from({ length: MAX_EXEC_ARGS + 1 }, (_, i) => `--arg-${i}`);
    await expect(validExec('helper.exe', overMaxArgs)).resolves.toEqual({
      code: 1,
      stdout: '',
      stderr: 'SPAWN_FAILED',
    });

    const revokedArgs = Proxy.revocable(['--list-windows'], {});
    revokedArgs.revoke();
    await expect(validExec('helper.exe', revokedArgs.proxy)).resolves.toEqual({
      code: 1,
      stdout: '',
      stderr: 'SPAWN_FAILED',
    });
    expect(validSpawnCalls).toBe(1);

    // listMeetingWindows fails closed on throwing getters, Proxies, arrays, and throwing res getters.
    for (const field of ['platform', 'listMacApps', 'exec', 'exePath'] as const) {
      const badOpts: Record<string, unknown> = {
        platform: 'win32',
        exePath: 'C:\\fake\\helper.exe',
        exec: async () => ({ code: 0, stdout: '[]', stderr: '' }),
      };
      Object.defineProperty(badOpts, field, {
        get() {
          throw new Error(`list opts boom on ${field}`);
        },
      });
      await expect(listMeetingWindows(badOpts as Parameters<typeof listMeetingWindows>[0])).resolves.toEqual([]);
    }

    const revokedListOpts = Proxy.revocable({ platform: 'win32' as const, exePath: 'C:\\fake\\helper.exe' }, {});
    revokedListOpts.revoke();
    await expect(listMeetingWindows(revokedListOpts.proxy)).resolves.toEqual([]);
    await expect(listMeetingWindows([] as unknown as Parameters<typeof listMeetingWindows>[0])).resolves.toEqual([]);

    // Throwing getters, revoked Proxy, and prototype-inherited code/stdout on exec result fail closed to [].
    const badResults: unknown[] = [
      null,
      [],
      Object.create({
        code: 0,
        stdout: JSON.stringify([{ hwnd: '0x1', pid: 1, exe: 'Zoom.exe', title: 'Inherited' }]),
        stderr: '',
      }),
    ];
    for (const resField of ['code', 'stdout'] as const) {
      const badRes: Record<string, unknown> = {
        code: 0,
        stdout: JSON.stringify([{ hwnd: '0x1', pid: 1, exe: 'Zoom.exe', title: 'Getter' }]),
        stderr: '',
      };
      Object.defineProperty(badRes, resField, {
        get() {
          throw new Error(`res boom on ${resField}`);
        },
      });
      badResults.push(badRes);
    }
    const revokedRes = Proxy.revocable(
      { code: 0, stdout: JSON.stringify([{ hwnd: '0x1', pid: 1, exe: 'Zoom.exe', title: 'Revoked' }]), stderr: '' },
      {},
    );
    revokedRes.revoke();
    badResults.push(revokedRes.proxy);

    for (const badRes of badResults) {
      await expect(
        listMeetingWindows({
          platform: 'win32',
          exePath: 'C:\\fake\\helper.exe',
          exec: async () => badRes as { code: number | null; stdout: string; stderr: string },
        }),
      ).resolves.toEqual([]);
    }

    // Revoked Proxy windows and lists fail closed cleanly in classifyMeetingWindow and selectOfferedWindows.
    const revokedWin = Proxy.revocable<NativeWindowInfo>(
      { hwnd: '0x1', pid: 1, exe: 'Zoom.exe', title: 'Standup' },
      {},
    );
    revokedWin.revoke();
    expect(classifyMeetingWindow(revokedWin.proxy)).toBeNull();

    const revokedList = Proxy.revocable<NativeWindowInfo[]>(
      [{ hwnd: '0x1', pid: 1, exe: 'Zoom.exe', title: 'Standup' }],
      {},
    );
    revokedList.revoke();
    expect(selectOfferedWindows(revokedList.proxy)).toEqual([]);
  });

  it('truncates titles safely by grapheme cluster with and without Intl.Segmenter and bounds raw scan length', () => {
    const assertGraphemeBoundaries = (): void => {
      // Uncomposed combining mark cluster (2 code points) at column 120 is not split mid-cluster.
      const combiningBoundary = classifyMeetingWindow({
        hwnd: '0x200',
        pid: 2000,
        exe: 'Zoom.exe',
        title: `${'a'.repeat(119)}x\u0301 trailing`,
      });
      expect(combiningBoundary?.title).toBe('a'.repeat(119));

      // Vietnamese NFD diacritics compose cleanly to NFC and keep full diacritic clusters at column 120.
      const vietnameseBase = `${'a'.repeat(119)}${'ệ'.normalize('NFD')} thêm`;
      const vietnameseBoundary = classifyMeetingWindow({
        hwnd: '0x201',
        pid: 2001,
        exe: 'Zoom.exe',
        title: vietnameseBase,
      });
      expect(vietnameseBoundary?.title).toBe(`${'a'.repeat(119)}ệ`);

      // Multi-mark Vietnamese cluster that remains multi-code-point after NFC is never split.
      const multiMarkVn = classifyMeetingWindow({
        hwnd: '0x202',
        pid: 2002,
        exe: 'Zoom.exe',
        title: `${'a'.repeat(119)}e\u0302\u0323\u0301 sau`,
      });
      expect(multiMarkVn?.title).toBe('a'.repeat(119));

      // Regional indicator flag emoji (2 code points) is never split into a half-flag.
      const flagOverflow = classifyMeetingWindow({
        hwnd: '0x203',
        pid: 2003,
        exe: 'Slack.exe',
        title: `${'a'.repeat(119)}🇻🇳 extra`,
      });
      expect(flagOverflow?.title).toBe('a'.repeat(119));

      const flagExact = classifyMeetingWindow({
        hwnd: '0x204',
        pid: 2004,
        exe: 'Slack.exe',
        title: `${'a'.repeat(118)}🇻🇳 extra`,
      });
      expect(flagExact?.title).toBe(`${'a'.repeat(118)}🇻🇳`);

      // Skin-tone modifier emoji (2 code points) is never split.
      const skinToneOverflow = classifyMeetingWindow({
        hwnd: '0x205',
        pid: 2005,
        exe: 'Teams.exe',
        title: `${'a'.repeat(119)}👍🏽 extra`,
      });
      expect(skinToneOverflow?.title).toBe('a'.repeat(119));

      // ZWJ emoji clusters stay intact when fitting and are never split mid-cluster at boundary.
      const zwjOverflow = classifyMeetingWindow({
        hwnd: '0x206',
        pid: 2006,
        exe: 'Zoom.exe',
        title: `${'a'.repeat(119)}👩‍💻 extra`,
      });
      expect(zwjOverflow?.title).toBe('a'.repeat(119));

      const zwjExact = classifyMeetingWindow({
        hwnd: '0x207',
        pid: 2007,
        exe: 'Zoom.exe',
        title: `${'a'.repeat(117)}👩‍💻 extra`,
      });
      expect(zwjExact?.title).toBe(`${'a'.repeat(117)}👩‍💻`);

      const familyOverflow = classifyMeetingWindow({
        hwnd: '0x208',
        pid: 2008,
        exe: 'Zoom.exe',
        title: `${'a'.repeat(119)}👨‍👩‍👧‍👦 extra`,
      });
      expect(familyOverflow?.title).toBe('a'.repeat(119));

      const familyExact = classifyMeetingWindow({
        hwnd: '0x209',
        pid: 2009,
        exe: 'Zoom.exe',
        title: `${'a'.repeat(113)}👨‍👩‍👧‍👦 extra`,
      });
      expect(familyExact?.title).toBe(`${'a'.repeat(113)}👨‍👩‍👧‍👦`);

      // A single pathological cluster exceeding 120 code points still preserves a bounded non-empty title.
      const singleOversizedCluster = classifyMeetingWindow({
        hwnd: '0x20a',
        pid: 2010,
        exe: 'Zoom.exe',
        title: `a${'\u0301'.repeat(130)}`,
      });
      expect(singleOversizedCluster).not.toBeNull();
      expect(Array.from(singleOversizedCluster!.title)).toHaveLength(120);
      expect(singleOversizedCluster!.title.isWellFormed()).toBe(true);
    };

    // 1. Default Intl.Segmenter path.
    assertGraphemeBoundaries();

    // 2. Combining-mark / cluster fallback path when Intl.Segmenter is unavailable.
    const intlRecord = Intl as unknown as { Segmenter?: unknown };
    const origSegmenter = intlRecord.Segmenter;
    try {
      intlRecord.Segmenter = undefined;
      assertGraphemeBoundaries();
    } finally {
      intlRecord.Segmenter = origSegmenter;
    }

    // Bounded raw scan length in sanitizeWindowTitle: excessive padding past cap fails closed; long visible text truncates cleanly.
    expect(
      classifyMeetingWindow({
        hwnd: '0x210',
        pid: 2010,
        exe: 'Zoom.exe',
        title: `${' '.repeat(MAX_RAW_WINDOW_TITLE_SCAN_CHARS + 512)}Hidden Title`,
      }),
    ).toBeNull();
    expect(
      classifyMeetingWindow({
        hwnd: '0x211',
        pid: 2011,
        exe: 'Zoom.exe',
        title: `${'\u200B'.repeat(MAX_RAW_WINDOW_TITLE_SCAN_CHARS + 512)}Hidden Title`,
      }),
    ).toBeNull();
    expect(
      classifyMeetingWindow({
        hwnd: '0x212',
        pid: 2012,
        exe: 'Zoom.exe',
        title: 'a'.repeat(MAX_RAW_WINDOW_TITLE_SCAN_CHARS * 4),
      })?.title,
    ).toBe('a'.repeat(120));

    // Bounded raw scan length in consentBlocker: excessive padding past cap fails closed without scanning entire input.
    expect(
      consentBlocker({
        title: `${' '.repeat(MAX_CONSENT_TITLE_SCAN_CHARS + 512)}Hidden Title`,
        consentMethod: 'in_call_chat',
        consentAgreed: true,
      }),
    ).toBe('title');
    expect(
      consentBlocker({
        title: `${'\u200B'.repeat(MAX_CONSENT_TITLE_SCAN_CHARS + 512)}Hidden Title`,
        consentMethod: 'in_call_chat',
        consentAgreed: true,
      }),
    ).toBe('title');
    expect(
      consentBlocker({
        title: `${' '.repeat(MAX_CONSENT_TITLE_SCAN_CHARS - 1)}🚀`,
        consentMethod: 'in_call_chat',
        consentAgreed: true,
      }),
    ).toBe('title');
    expect(
      consentBlocker({
        title: `Họp ${'a'.repeat(MAX_CONSENT_TITLE_SCAN_CHARS * 2)}`,
        consentMethod: 'in_call_chat',
        consentAgreed: true,
      }),
    ).toBeNull();
  });

  it('rejects control, invisible, and non-ASCII whitespace characters in conflict timestamps while allowing plain ASCII spaces', () => {
    const genericEn =
      'This meeting is already being recorded somewhere else. Use that recording, or stop it before recording again.';
    const genericVi =
      'Cuộc họp này đang được ghi ở một nơi khác. Hãy dùng bản ghi đó, hoặc dừng nó trước khi ghi lại.';

    // Smuggled control, BOM, NBSP, Unicode space, line separator, BiDi, variation selector, tag, or surrogate chars fail closed.
    for (const smuggledSince of [
      '\t2026-11-24T09:00:00Z',
      '2026-11-24T09:00:00Z\n',
      '\r2026-11-24T09:00:00Z',
      '\v2026-11-24T09:00:00Z',
      '\f2026-11-24T09:00:00Z',
      '\u00002026-11-24T09:00:00Z',
      '\uFEFF2026-11-24T09:00:00Z',
      '2026-11-24T09:00:00Z\uFEFF',
      '\u00A02026-11-24T09:00:00Z',
      '\u20002026-11-24T09:00:00Z',
      '\u202F2026-11-24T09:00:00Z',
      '\u30002026-11-24T09:00:00Z',
      '\u20282026-11-24T09:00:00Z',
      '2026-11-24T09:00:00Z\u2029',
      '\u200B2026-11-24T09:00:00Z',
      '\u202E2026-11-24T09:00:00Z',
      '\uFE0F2026-11-24T09:00:00Z',
      '\u{E0041}2026-11-24T09:00:00Z',
      '\u{E0100}2026-11-24T09:00:00Z',
      '\uD83D2026-11-24T09:00:00Z',
    ]) {
      expect(formatCaptureAlreadyRunning({ kind: 'desktop', since: smuggledSince }, 'en')).toBe(genericEn);
      expect(formatCaptureAlreadyRunning({ kind: 'desktop', since: smuggledSince }, 'vi')).toBe(genericVi);
    }

    // Plain ASCII space padding around a valid strict ISO timestamp remains accepted.
    expect(formatCaptureAlreadyRunning({ kind: 'desktop', since: '  2026-11-24T09:00:00Z  ' }, 'en')).toContain(
      'Ludy Desktop has been recording this meeting since ',
    );
    expect(formatCaptureAlreadyRunning({ kind: 'desktop', since: '  2026-11-24T09:00:00Z  ' }, 'vi')).toContain(
      'Ứng dụng Ludy Desktop đang ghi cuộc họp này từ ',
    );
  });
});
