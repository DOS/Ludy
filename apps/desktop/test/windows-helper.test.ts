// SPDX-License-Identifier: AGPL-3.0-only
import type { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  classifyMeetingWindow,
  createExecHelper,
  listMeetingWindows,
  MAX_EXEC_HELPER_STDERR_BYTES,
  MAX_EXEC_HELPER_STDOUT_BYTES,
  MAX_OFFERED_WINDOWS,
  MAX_RAW_WINDOWS,
  resolveHelperExePath,
  sanitizePastedJoinUrl,
  selectOfferedWindows,
  type NativeWindowInfo,
  type OfferedWindow,
} from '../src/capture/windows.ts';

describe('windows helper path resolution, bounded exec, and join URL sanitization', () => {
  it('fails closed in packaged mode to app.asar.unpacked/bin only and uses fixed dev out/native path when unpackaged', () => {
    const resourcesPath = join('C:', 'Program Files', 'Ludy Desktop', 'resources');
    const expectedPackaged = join(resourcesPath, 'app.asar.unpacked', 'bin', 'ludy-wasapi-loopback.exe');
    const devOutNative = fileURLToPath(new URL('../out/native/ludy-wasapi-loopback.exe', import.meta.url));

    // Packaged mode: returns unpacked path only if it exists; never falls back to unpackaged paths even if they exist.
    expect(
      resolveHelperExePath({
        isPackaged: true,
        resourcesPath,
        platform: 'win32',
        exists: (p) => p === expectedPackaged,
      }),
    ).toBe(expectedPackaged);

    expect(
      resolveHelperExePath({
        isPackaged: true,
        resourcesPath,
        platform: 'win32',
        exists: (p) => p === devOutNative,
      }),
    ).toBeNull();

    expect(
      resolveHelperExePath({
        isPackaged: true,
        resourcesPath: '',
        platform: 'win32',
        exists: () => true,
      }),
    ).toBeNull();

    // Unpackaged mode resolves ../../out/native/ludy-wasapi-loopback.exe accurately.
    expect(
      resolveHelperExePath({
        isPackaged: false,
        platform: 'win32',
        exists: (p) => p === devOutNative,
      }),
    ).toBe(devOutNative);

    // Non-Windows always returns null.
    expect(
      resolveHelperExePath({
        isPackaged: true,
        resourcesPath,
        platform: 'linux',
        exists: () => true,
      }),
    ).toBeNull();
  });

  it('bounds helper execution with spawn timeout and stdout size limit', async () => {
    let killed = 0;
    const timeoutExec = createExecHelper({
      timeoutMs: 25,
      spawnImpl: (() => {
        const ee = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill(): boolean };
        ee.stdout = new PassThrough();
        ee.stderr = new PassThrough();
        ee.kill = () => {
          killed += 1;
          return true;
        };
        return ee;
      }) as unknown as Parameters<typeof createExecHelper>[0] extends { spawnImpl?: infer S } ? S : never,
    });

    const timedOut = await timeoutExec('helper.exe', ['--list-windows']);
    expect(timedOut).toEqual({ code: null, stdout: '', stderr: 'TIMEOUT' });
    expect(killed).toBe(1);

    let overflowKilled = 0;
    const overflowExec = createExecHelper({
      timeoutMs: 1000,
      maxStdoutBytes: 16,
      spawnImpl: (() => {
        const ee = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill(): boolean };
        ee.stdout = new PassThrough();
        ee.stderr = new PassThrough();
        ee.kill = () => {
          overflowKilled += 1;
          return true;
        };
        queueMicrotask(() => {
          ee.stdout.write(Buffer.alloc(32, 0x61));
        });
        return ee;
      }) as unknown as Parameters<typeof createExecHelper>[0] extends { spawnImpl?: infer S } ? S : never,
    });

    const overflowed = await overflowExec('helper.exe', ['--list-windows']);
    expect(overflowed).toEqual({ code: 1, stdout: '', stderr: 'STDOUT_LIMIT' });
    expect(overflowKilled).toBe(1);
  });

  it('auto-prepends https:// for bare known meeting hosts while preserving strict HTTPS checks', () => {
    expect(sanitizePastedJoinUrl('zoom.us/j/123456?pwd=secret')).toBe('https://zoom.us/j/123456');
    expect(sanitizePastedJoinUrl('us02web.zoom.us/j/999#frag')).toBe('https://us02web.zoom.us/j/999');
    expect(sanitizePastedJoinUrl('meet.google.com/abc-defg-hij?authuser=1')).toBe('https://meet.google.com/abc-defg-hij');
    expect(sanitizePastedJoinUrl('teams.microsoft.com/l/meetup-join/19%3ameeting')).toBe(
      'https://teams.microsoft.com/l/meetup-join/19%3ameeting',
    );
    expect(sanitizePastedJoinUrl('teams.live.com/meet/987654')).toBe('https://teams.live.com/meet/987654');

    expect(sanitizePastedJoinUrl('http://zoom.us/j/123')).toBeUndefined();
    expect(sanitizePastedJoinUrl('javascript:alert(1)')).toBeUndefined();
    expect(sanitizePastedJoinUrl('https://user:pass@zoom.us/j/123')).toBeUndefined();
    expect(sanitizePastedJoinUrl(['user', 'zoom.us/j/123'].join('@'))).toBeUndefined();
    expect(sanitizePastedJoinUrl('evilzoom.us/j/123')).toBeUndefined();
    expect(sanitizePastedJoinUrl('zoom.us.evil.com/j/123')).toBeUndefined();
  });

  it('fails closed on synchronous spawnImpl throws and rejecting exec/listMacApps calls', async () => {
    type SpawnImpl = typeof spawn;
    const throwingExec = createExecHelper({
      spawnImpl: (() => {
        throw new Error('ENOENT');
      }) as unknown as SpawnImpl,
    });

    await expect(throwingExec('missing.exe', ['--list-windows'])).resolves.toEqual({
      code: 1,
      stdout: '',
      stderr: 'SPAWN_FAILED',
    });

    await expect(
      listMeetingWindows({
        platform: 'win32',
        exePath: 'C:\\fake\\helper.exe',
        exec: async () => {
          throw new Error('async exec failure');
        },
      }),
    ).resolves.toEqual([]);

    await expect(
      listMeetingWindows({
        platform: 'win32',
        exePath: 'C:\\fake\\helper.exe',
        exec: () => {
          throw new Error('sync exec failure');
        },
      }),
    ).resolves.toEqual([]);

    await expect(
      listMeetingWindows({
        platform: 'darwin',
        listMacApps: async () => {
          throw new Error('async mac failure');
        },
      }),
    ).resolves.toEqual([]);

    await expect(
      listMeetingWindows({
        platform: 'darwin',
        listMacApps: () => {
          throw new Error('sync mac failure');
        },
      }),
    ).resolves.toEqual([]);
  });

  it('validates numeric bounds and destroys stdio pipes and listeners on timeout and stdout overflow', async () => {
    type SpawnImpl = typeof spawn;

    // Non-finite or <= 0 bounds fall back safely so normal helper execution still succeeds past a macrotask tick.
    const fallbackExec = createExecHelper({
      timeoutMs: 0,
      maxStdoutBytes: -10,
      maxStderrBytes: Number.NaN,
      spawnImpl: (() => {
        const ee = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill(): boolean };
        ee.stdout = new PassThrough();
        ee.stderr = new PassThrough();
        ee.kill = () => true;
        setTimeout(() => {
          ee.stdout.write('[{"ok":true}]');
          ee.stderr.write('warn-note');
          ee.emit('close', 0);
        }, 15);
        return ee;
      }) as unknown as SpawnImpl,
    });
    await expect(fallbackExec('helper.exe', ['--list-windows'])).resolves.toEqual({
      code: 0,
      stdout: '[{"ok":true}]',
      stderr: 'warn-note',
    });

    const boundedStderrExec = createExecHelper({
      timeoutMs: Number.POSITIVE_INFINITY,
      maxStdoutBytes: Number.NaN,
      maxStderrBytes: 5,
      spawnImpl: (() => {
        const ee = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill(): boolean };
        ee.stdout = new PassThrough();
        ee.stderr = new PassThrough();
        ee.kill = () => true;
        queueMicrotask(() => {
          ee.stdout.write('ok');
          ee.stderr.write('0123456789');
          ee.emit('close', 0);
        });
        return ee;
      }) as unknown as SpawnImpl,
    });
    await expect(boundedStderrExec('helper.exe', ['--list-windows'])).resolves.toEqual({
      code: 0,
      stdout: 'ok',
      stderr: '01234',
    });

    // Timeout destroys both stdout and stderr pipes and detaches data listeners.
    const timeoutCap: { stdout?: PassThrough; stderr?: PassThrough; child?: EventEmitter } = {};
    const timeoutExec = createExecHelper({
      timeoutMs: 20,
      spawnImpl: (() => {
        const ee = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill(): boolean };
        ee.stdout = new PassThrough();
        ee.stderr = new PassThrough();
        timeoutCap.stdout = ee.stdout;
        timeoutCap.stderr = ee.stderr;
        timeoutCap.child = ee;
        ee.kill = () => true;
        queueMicrotask(() => {
          ee.stdout.write('partial');
          ee.stderr.write('err');
        });
        return ee;
      }) as unknown as SpawnImpl,
    });

    await expect(timeoutExec('helper.exe', ['--list-windows'])).resolves.toEqual({
      code: null,
      stdout: '',
      stderr: 'TIMEOUT',
    });
    expect(timeoutCap.stdout?.destroyed).toBe(true);
    expect(timeoutCap.stderr?.destroyed).toBe(true);
    expect(timeoutCap.stdout?.listenerCount('data')).toBe(0);
    expect(timeoutCap.stderr?.listenerCount('data')).toBe(0);
    // Late close/error events after abort must not throw.
    timeoutCap.child?.emit('close', 0);
    timeoutCap.child?.emit('error', new Error('late'));

    // STDOUT_LIMIT destroys pipes cleanly even when kill() synchronously emits close or destroy() throws.
    const overflowCap: { stdout?: PassThrough; stderr?: PassThrough } = {};
    const overflowExec = createExecHelper({
      timeoutMs: 1000,
      maxStdoutBytes: 8,
      spawnImpl: (() => {
        const ee = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill(): boolean };
        ee.stdout = new PassThrough();
        ee.stderr = new PassThrough();
        overflowCap.stdout = ee.stdout;
        overflowCap.stderr = ee.stderr;
        const origDestroy = ee.stderr.destroy.bind(ee.stderr);
        ee.stderr.destroy = () => {
          origDestroy();
          throw new Error('destroy error ignored');
        };
        ee.kill = () => {
          ee.emit('close', 0);
          return true;
        };
        queueMicrotask(() => {
          ee.stdout.write(Buffer.alloc(16, 0x62));
        });
        return ee;
      }) as unknown as SpawnImpl,
    });

    await expect(overflowExec('helper.exe', ['--list-windows'])).resolves.toEqual({
      code: 1,
      stdout: '',
      stderr: 'STDOUT_LIMIT',
    });
    expect(overflowCap.stdout?.destroyed).toBe(true);
    expect(overflowCap.stderr?.destroyed).toBe(true);
    expect(overflowCap.stdout?.listenerCount('data')).toBe(0);
    expect(overflowCap.stderr?.listenerCount('data')).toBe(0);
  });

  it('strips control and bidi characters and truncates window titles by Unicode code points without splitting surrogates', () => {
    const spoofed = classifyMeetingWindow({
      hwnd: '0x10',
      pid: 200,
      exe: 'Zoom.exe',
      title: '  \u0000\u0007\u001B\u001F\u007F\u0080\u009F\u061C\u200E\u200F\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069Zoom   \u202EMeeting\u009B  ',
    });
    expect(spoofed?.title).toBe('Zoom Meeting');

    // Control whitespace (tabs/newlines) collapses to single spaces rather than merging adjacent words.
    const multiline = classifyMeetingWindow({
      hwnd: '0x16',
      pid: 206,
      exe: 'Zoom.exe',
      title: 'Zoom\nMeeting\tCall',
    });
    expect(multiline?.title).toBe('Zoom Meeting Call');

    // Pre-existing lone UTF-16 surrogates from native titles are normalized to well-formed Unicode.
    const loneSurrogate = classifyMeetingWindow({
      hwnd: '0x17',
      pid: 207,
      exe: 'Zoom.exe',
      title: 'Design \uD83D Review',
    });
    expect(loneSurrogate).not.toBeNull();
    expect(loneSurrogate?.title.isWellFormed()).toBe(true);

    // Control/bidi-only title or disguised ignored title is rejected.
    expect(
      classifyMeetingWindow({
        hwnd: '0x11',
        pid: 201,
        exe: 'Zoom.exe',
        title: ' \u0000\u001F\u202E\u2066\u2069 ',
      }),
    ).toBeNull();
    expect(
      classifyMeetingWindow({
        hwnd: '0x12',
        pid: 202,
        exe: 'Zoom.exe',
        title: 'Default\u202E\u0000 IME',
      }),
    ).toBeNull();

    // Surrogate-pair emoji at column 120 must stay intact with no broken UTF-16 surrogate.
    const boundaryTitle = `${'a'.repeat(119)}😀 extra`;
    const boundaryWin = classifyMeetingWindow({
      hwnd: '0x13',
      pid: 203,
      exe: 'Slack.exe',
      title: boundaryTitle,
    });
    expect(boundaryWin).not.toBeNull();
    expect(boundaryWin!.title).toBe(`${'a'.repeat(119)}😀`);
    expect(Array.from(boundaryWin!.title)).toHaveLength(120);
    expect(boundaryWin!.title.isWellFormed()).toBe(true);

    // Pure emoji title truncates to 120 code points cleanly.
    const emojiWin = classifyMeetingWindow({
      hwnd: '0x14',
      pid: 204,
      exe: 'Zalo.exe',
      title: '🎉'.repeat(130),
    });
    expect(emojiWin).not.toBeNull();
    expect(emojiWin!.title).toBe('🎉'.repeat(120));
    expect(Array.from(emojiWin!.title)).toHaveLength(120);
    expect(emojiWin!.title.isWellFormed()).toBe(true);

    // Trailing space landing at code point 120 is trimmed cleanly.
    const trailingSpaceWin = classifyMeetingWindow({
      hwnd: '0x15',
      pid: 205,
      exe: 'Teams.exe',
      title: `${'x'.repeat(119)} next`,
    });
    expect(trailingSpaceWin?.title).toBe('x'.repeat(119));
  });

  it('validates hwnd, bounds 32-bit DWORD pid, guards runtime field types, and strips invisible format and line-separator chars in titles', () => {
    // Non-object and non-string runtime fields fail closed without throwing TypeError.
    expect(classifyMeetingWindow(null as unknown as NativeWindowInfo)).toBeNull();
    expect(classifyMeetingWindow(undefined as unknown as NativeWindowInfo)).toBeNull();
    expect(
      classifyMeetingWindow({
        hwnd: 123 as unknown as string,
        pid: 100,
        exe: 'Zoom.exe',
        title: 'Standup',
      }),
    ).toBeNull();
    expect(
      classifyMeetingWindow({
        hwnd: '0x10',
        pid: 100,
        exe: null as unknown as string,
        title: 'Standup',
      }),
    ).toBeNull();
    expect(
      classifyMeetingWindow({
        hwnd: '0x10',
        pid: 100,
        exe: 'Zoom.exe',
        title: 42 as unknown as string,
      }),
    ).toBeNull();
    expect(
      classifyMeetingWindow({
        hwnd: '0x10',
        pid: '100' as unknown as number,
        exe: 'Zoom.exe',
        title: 'Standup',
      }),
    ).toBeNull();

    // hwnd trimming, control/bidi/lone-surrogate rejection, and 64-char cap.
    const trimmedHwnd = classifyMeetingWindow({
      hwnd: '  0x20  ',
      pid: 300,
      exe: 'Zoom.exe',
      title: 'Weekly Sync',
    });
    expect(trimmedHwnd?.hwnd).toBe('0x20');

    const maxHwnd = `0x${'a'.repeat(62)}`;
    expect(
      classifyMeetingWindow({
        hwnd: maxHwnd,
        pid: 301,
        exe: 'Zoom.exe',
        title: 'Max HWND',
      })?.hwnd,
    ).toBe(maxHwnd);

    for (const badHwnd of [
      '',
      '   ',
      '\u0000\u001F\u202E',
      '0x20\u0000',
      '0x20\n',
      '0x20\t',
      '0x20\u202E',
      '0x20\u200B',
      '0x20\uD83D',
      `0x${'a'.repeat(63)}`,
    ]) {
      expect(
        classifyMeetingWindow({
          hwnd: badHwnd,
          pid: 302,
          exe: 'Zoom.exe',
          title: 'Valid Title',
        }),
      ).toBeNull();
    }

    // 32-bit Windows DWORD PID upper bound.
    expect(
      classifyMeetingWindow({
        hwnd: '0x30',
        pid: 0xffffffff,
        exe: 'Zoom.exe',
        title: 'Max DWORD PID',
      })?.pid,
    ).toBe(0xffffffff);
    for (const badPid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 0xffffffff + 1]) {
      expect(
        classifyMeetingWindow({
          hwnd: '0x31',
          pid: badPid,
          exe: 'Zoom.exe',
          title: 'Bad PID',
        }),
      ).toBeNull();
    }

    // Invisible format chars and Unicode line/paragraph separators cannot bypass IGNORED_TITLES.
    for (const disguised of [
      'Default\u200B IME',
      'Default\u00AD IME',
      'Default\u200C IME',
      'Default\u2060 IME',
      'Default\uFEFF IME',
      'Default\u2028IME',
      'Default\u2029IME',
      'MSCTFIME\u200B UI',
      'Program\uFEFF Manager',
      '\uD83D',
    ]) {
      expect(
        classifyMeetingWindow({
          hwnd: '0x32',
          pid: 303,
          exe: 'Zoom.exe',
          title: disguised,
        }),
      ).toBeNull();
    }

    const sanitizedTitle = classifyMeetingWindow({
      hwnd: '0x33',
      pid: 304,
      exe: 'Zoom.exe',
      title: 'Zoom\u200B\u00AD\u200C\u2060\uFEFF\u2028Meeting\u2029Call',
    });
    expect(sanitizedTitle?.title).toBe('Zoom Meeting Call');
  });

  it('blocks WHATWG URL control-char smuggling, non-string inputs, bidi/lone-surrogates, and post-encoding length bypasses', () => {
    // Non-string runtime inputs fail closed without throwing.
    expect(sanitizePastedJoinUrl(123 as unknown as string)).toBeUndefined();
    expect(sanitizePastedJoinUrl({} as unknown as string)).toBeUndefined();
    expect(sanitizePastedJoinUrl([] as unknown as string)).toBeUndefined();

    // Leading/trailing ASCII spaces are trimmed cleanly.
    expect(sanitizePastedJoinUrl('  https://zoom.us/j/123456?pwd=secret  ')).toBe('https://zoom.us/j/123456');

    // ASCII controls, C1 controls, bidi controls, line/paragraph separators, and lone surrogates are rejected before URL parsing.
    for (const badUrl of [
      'https://zoom.us/j/12\t34',
      'https://zoom.us/j/12\n34',
      'https://zoom.us/j/12\r34',
      'ht\ttps://zoom.us/j/1234',
      '\nhttps://zoom.us/j/1234',
      'https://zoom.us/j/1234\u0000',
      'https://zoom.us/j/1234\u001F',
      'https://zoom.us/j/1234\u007F',
      'https://zoom.us/j/1234\u0085',
      'https://zoom.us/j/\u202E1234',
      'https://zoom.us/j/\u20661234\u2069',
      'https://zoom.us/j/\u061C1234',
      'https://zoom.us/j/1234\u2028',
      'https://zoom.us/j/1234\u2029',
      'https://zoom.us/j/1234\uD83D',
    ]) {
      expect(sanitizePastedJoinUrl(badUrl)).toBeUndefined();
    }

    // Post-encoding length bypass: trimmed input <= 500 chars but percent-encoded origin+pathname > 500 chars.
    const encodedExpansion = `https://zoom.us/j/${'é'.repeat(100)}`;
    expect(encodedExpansion.length).toBeLessThanOrEqual(500);
    expect(sanitizePastedJoinUrl(encodedExpansion)).toBeUndefined();

    // Bare host auto-prepend pushing normalized URL over 500 chars is rejected while exact 500 chars is accepted.
    expect(sanitizePastedJoinUrl(`zoom.us/j/${'a'.repeat(485)}`)).toBeUndefined();
    const exact500 = sanitizePastedJoinUrl(`zoom.us/j/${'a'.repeat(482)}`);
    expect(exact500).toBe(`https://zoom.us/j/${'a'.repeat(482)}`);
    expect(exact500?.length).toBe(500);

    // Oversized trimmed input (> 500 chars) is rejected even when stripped origin+pathname would be short.
    expect(sanitizePastedJoinUrl(`https://zoom.us/j/123?q=${'x'.repeat(490)}`)).toBeUndefined();
  });

  it('fails closed in resolveHelperExePath on malformed resourcesPath and throwing exists checks', () => {
    let existsCalls = 0;
    for (const badResourcesPath of [
      '   ',
      '\t\n',
      'C:\\Ludy\u0000\\resources',
      'C:\\Ludy\nresources',
      'C:\\Ludy\u001Fresources',
      'C:\\Ludy\u007Fresources',
      'C:\\Ludy\uD83D',
      123 as unknown as string,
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

    // Throwing exists() in packaged mode returns null.
    expect(
      resolveHelperExePath({
        isPackaged: true,
        resourcesPath: join('C:', 'Program Files', 'Ludy Desktop', 'resources'),
        platform: 'win32',
        exists: () => {
          throw new Error('EACCES');
        },
      }),
    ).toBeNull();

    // Throwing exists() in unpackaged mode fails closed immediately without falling through to later candidates.
    let unpackagedCalls = 0;
    expect(
      resolveHelperExePath({
        isPackaged: false,
        platform: 'win32',
        exists: () => {
          unpackagedCalls += 1;
          if (unpackagedCalls === 1) throw new Error('EIO');
          return true;
        },
      }),
    ).toBeNull();
    expect(unpackagedCalls).toBe(1);
  });

  it('guards stream error events, caps stdio upper bounds, detaches listeners cleanly, and unrefs timeout timers', async () => {
    type SpawnImpl = typeof spawn;

    // Normal close detaches all child/stdout/stderr listeners and unrefs the timeout timer.
    let unrefCalls = 0;
    const origSetTimeout = globalThis.setTimeout;
    const wrappedSetTimeout = ((...args: unknown[]) => {
      const handle: unknown = (origSetTimeout as (...callArgs: unknown[]) => unknown)(...args);
      if (typeof handle === 'object' && handle !== null && 'unref' in handle) {
        const timerHandle = handle as { unref?: unknown };
        if (typeof timerHandle.unref === 'function') {
          const origUnref = timerHandle.unref.bind(handle);
          timerHandle.unref = () => {
            unrefCalls += 1;
            return origUnref();
          };
        }
      }
      return handle;
    }) as unknown as typeof setTimeout;

    const normalCap: { child?: EventEmitter; stdout?: PassThrough; stderr?: PassThrough } = {};
    globalThis.setTimeout = wrappedSetTimeout;
    try {
      const normalExec = createExecHelper({
        timeoutMs: 1000,
        spawnImpl: (() => {
          const ee = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill(): boolean };
          ee.stdout = new PassThrough();
          ee.stderr = new PassThrough();
          normalCap.child = ee;
          normalCap.stdout = ee.stdout;
          normalCap.stderr = ee.stderr;
          ee.kill = () => true;
          queueMicrotask(() => {
            // Mid-flight broken pipe error on stdout/stderr must never cause an unhandled error event.
            ee.stdout.emit('error', new Error('EPIPE'));
            ee.stderr.emit('error', new Error('EPIPE'));
            ee.stdout.write('done');
            ee.emit('close', 0);
          });
          return ee;
        }) as unknown as SpawnImpl,
      });

      await expect(normalExec('helper.exe', ['--list-windows'])).resolves.toEqual({
        code: 0,
        stdout: 'done',
        stderr: '',
      });
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }

    expect(unrefCalls).toBe(1);
    expect(normalCap.child?.listenerCount('close')).toBe(0);
    expect(normalCap.child?.listenerCount('error')).toBe(0);
    expect(normalCap.stdout?.listenerCount('data')).toBe(0);
    expect(normalCap.stdout?.listenerCount('error')).toBe(0);
    expect(normalCap.stderr?.listenerCount('data')).toBe(0);
    expect(normalCap.stderr?.listenerCount('error')).toBe(0);

    // Abort with stream.destroy() emitting error synchronously and late stream/child errors must never throw.
    const abortCap: { child?: EventEmitter; stdout?: PassThrough; stderr?: PassThrough } = {};
    const abortExec = createExecHelper({
      timeoutMs: 15,
      spawnImpl: (() => {
        const ee = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill(): boolean };
        ee.stdout = new PassThrough();
        ee.stderr = new PassThrough();
        abortCap.child = ee;
        abortCap.stdout = ee.stdout;
        abortCap.stderr = ee.stderr;
        const origOutDestroy = ee.stdout.destroy.bind(ee.stdout);
        ee.stdout.destroy = () => {
          ee.stdout.emit('error', new Error('destroy-epipe'));
          return origOutDestroy();
        };
        ee.kill = () => true;
        return ee;
      }) as unknown as SpawnImpl,
    });

    await expect(abortExec('helper.exe', ['--list-windows'])).resolves.toEqual({
      code: null,
      stdout: '',
      stderr: 'TIMEOUT',
    });
    expect(abortCap.child?.listenerCount('close')).toBe(0);
    expect(abortCap.stdout?.listenerCount('data')).toBe(0);
    expect(abortCap.stderr?.listenerCount('data')).toBe(0);
    // Late errors on streams and child after abort must remain absorbed.
    abortCap.stdout?.emit('error', new Error('late-stdout-error'));
    abortCap.stderr?.emit('error', new Error('late-stderr-error'));
    abortCap.child?.emit('error', new Error('late-child-error'));

    // Async child 'error' event detaches listeners and destroys streams safely.
    const errCap: { child?: EventEmitter; stdout?: PassThrough; stderr?: PassThrough } = {};
    const errExec = createExecHelper({
      timeoutMs: 1000,
      spawnImpl: (() => {
        const ee = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill(): boolean };
        ee.stdout = new PassThrough();
        ee.stderr = new PassThrough();
        errCap.child = ee;
        errCap.stdout = ee.stdout;
        errCap.stderr = ee.stderr;
        ee.kill = () => true;
        queueMicrotask(() => {
          ee.emit('error', new Error('ENOENT'));
        });
        return ee;
      }) as unknown as SpawnImpl,
    });
    await expect(errExec('missing.exe', ['--list-windows'])).resolves.toEqual({
      code: 1,
      stdout: '',
      stderr: 'SPAWN_FAILED',
    });
    expect(errCap.child?.listenerCount('close')).toBe(0);
    expect(errCap.stdout?.destroyed).toBe(true);
    expect(errCap.stderr?.destroyed).toBe(true);
    errCap.stdout?.emit('error', new Error('post-error-stdout'));
    errCap.child?.emit('error', new Error('second-child-error'));

    // Upper caps on maxStdoutBytes (16 MiB) and maxStderrBytes (1 MiB) are enforced even when callers request huge bounds.
    const cappedStdoutExec = createExecHelper({
      timeoutMs: 1000,
      maxStdoutBytes: MAX_EXEC_HELPER_STDOUT_BYTES * 4,
      spawnImpl: (() => {
        const ee = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill(): boolean };
        ee.stdout = new PassThrough();
        ee.stderr = new PassThrough();
        ee.kill = () => true;
        queueMicrotask(() => {
          ee.stdout.write(Buffer.alloc(MAX_EXEC_HELPER_STDOUT_BYTES + 1, 0x61));
        });
        return ee;
      }) as unknown as SpawnImpl,
    });
    await expect(cappedStdoutExec('helper.exe', ['--list-windows'])).resolves.toEqual({
      code: 1,
      stdout: '',
      stderr: 'STDOUT_LIMIT',
    });

    const cappedStderrExec = createExecHelper({
      timeoutMs: 1000,
      maxStderrBytes: MAX_EXEC_HELPER_STDERR_BYTES * 4,
      spawnImpl: (() => {
        const ee = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill(): boolean };
        ee.stdout = new PassThrough();
        ee.stderr = new PassThrough();
        ee.kill = () => true;
        queueMicrotask(() => {
          ee.stderr.write(Buffer.alloc(MAX_EXEC_HELPER_STDERR_BYTES + 64, 0x65));
          ee.emit('close', 0);
        });
        return ee;
      }) as unknown as SpawnImpl,
    });
    const stderrRes = await cappedStderrExec('helper.exe', ['--list-windows']);
    expect(stderrRes.code).toBe(0);
    expect(stderrRes.stderr.length).toBe(MAX_EXEC_HELPER_STDERR_BYTES);

    // Null spawnImpl return fails closed cleanly.
    const nullSpawnExec = createExecHelper({
      spawnImpl: (() => null) as unknown as SpawnImpl,
    });
    await expect(nullSpawnExec('helper.exe', ['--list-windows'])).resolves.toEqual({
      code: 1,
      stdout: '',
      stderr: 'SPAWN_FAILED',
    });
  });

  it('bounds raw and offered window lists and defensively validates macOS listMacApps passthrough entries', async () => {
    // Non-array input to selectOfferedWindows returns empty array.
    expect(selectOfferedWindows(null as unknown as readonly NativeWindowInfo[])).toEqual([]);

    // Raw array cap (MAX_RAW_WINDOWS = 1024): entry at index 1024 is ignored.
    const fillerRaw: NativeWindowInfo[] = Array.from({ length: MAX_RAW_WINDOWS }, (_, i) => ({
      hwnd: `0x${i + 1}`,
      pid: i + 1,
      exe: 'chrome.exe',
      title: `Tab ${i}`,
    }));
    fillerRaw.push({
      hwnd: '0x9999',
      pid: 9999,
      exe: 'Zoom.exe',
      title: 'Past Raw Cap',
    });
    expect(selectOfferedWindows(fillerRaw)).toEqual([]);

    // Offered window cap (MAX_OFFERED_WINDOWS = 64): at most 64 distinct meeting PIDs returned.
    const manyMeetingWindows: NativeWindowInfo[] = Array.from({ length: MAX_OFFERED_WINDOWS + 20 }, (_, i) => ({
      hwnd: `0x${i + 1}`,
      pid: i + 1,
      exe: 'Zoom.exe',
      title: `Meeting ${i + 1}`,
    }));
    const offered = selectOfferedWindows(manyMeetingWindows);
    expect(offered).toHaveLength(MAX_OFFERED_WINDOWS);
    expect(offered[0]?.pid).toBe(1);
    expect(offered[MAX_OFFERED_WINDOWS - 1]?.pid).toBe(MAX_OFFERED_WINDOWS);

    // listMeetingWindows on win32 enforces raw & offered caps and rejects malformed exePath.
    let execCalled = false;
    await expect(
      listMeetingWindows({
        platform: 'win32',
        exePath: 'C:\\bad\u0000\\helper.exe',
        exec: async () => {
          execCalled = true;
          return { code: 0, stdout: '[]', stderr: '' };
        },
      }),
    ).resolves.toEqual([]);
    expect(execCalled).toBe(false);

    const winBounded = await listMeetingWindows({
      platform: 'win32',
      exePath: 'C:\\fake\\helper.exe',
      exec: async () => ({
        code: 0,
        stdout: JSON.stringify(manyMeetingWindows),
        stderr: '',
      }),
    });
    expect(winBounded).toHaveLength(MAX_OFFERED_WINDOWS);

    const winRawCapped = await listMeetingWindows({
      platform: 'win32',
      exePath: 'C:\\fake\\helper.exe',
      exec: async () => ({
        code: 0,
        stdout: JSON.stringify(fillerRaw),
        stderr: '',
      }),
    });
    expect(winRawCapped).toEqual([]);

    // listMeetingWindows on darwin sanitizes/validates listMacApps passthrough entries and applies list caps.
    const macSanitized = await listMeetingWindows({
      platform: 'darwin',
      listMacApps: async () =>
        [
          null,
          'bad',
          { hwnd: 'mac:10', pid: 10, client: 'evil', appName: 'Evil', title: 'Evil' },
          { hwnd: 'mac:11', pid: 11, client: '__proto__', appName: 'Proto', title: 'Proto' },
          { hwnd: 'mac:12', pid: 0, client: 'zoom', appName: 'Zoom', title: 'Zero PID' },
          { hwnd: 'mac:13', pid: 0xffffffff + 1, client: 'zoom', appName: 'Zoom', title: 'Overflow PID' },
          { hwnd: 'mac:14\u0000', pid: 14, client: 'zoom', appName: 'Zoom', title: 'Control HWND' },
          { hwnd: '', pid: 15, client: 'zoom', appName: 'Zoom', title: 'Empty HWND' },
          { hwnd: 'mac:16', pid: 16, client: 'zoom', appName: 'Zoom', title: 'Default\u200B IME' },
          { hwnd: '  mac:20  ', pid: 20, client: 'zoom', appName: 'Zoom\u200B', title: 'Zoom\u202EMeeting\u2028Call' },
          { hwnd: 'mac:20', pid: 20, client: 'zoom', appName: 'Zoom', title: 'Duplicate PID' },
        ] as unknown as OfferedWindow[],
    });
    expect(macSanitized).toEqual([
      { hwnd: 'mac:20', pid: 20, client: 'zoom', appName: 'Zoom', title: 'ZoomMeeting Call' },
    ]);

    const macCapped = await listMeetingWindows({
      platform: 'darwin',
      listMacApps: async () =>
        Array.from({ length: MAX_OFFERED_WINDOWS + 10 }, (_, i) => ({
          hwnd: `mac:${i + 1}`,
          pid: i + 1,
          client: 'slack' as const,
          appName: 'Slack',
          title: `Slack ${i + 1}`,
        })),
    });
    expect(macCapped).toHaveLength(MAX_OFFERED_WINDOWS);

    const macRawCapped = await listMeetingWindows({
      platform: 'darwin',
      listMacApps: async () => [
        ...Array.from({ length: MAX_RAW_WINDOWS }, (_, i) => ({
          hwnd: `mac:${i + 1}`,
          pid: i + 1,
          client: 'unknown' as unknown as OfferedWindow['client'],
          appName: 'Unknown',
          title: 'Unknown',
        })),
        { hwnd: 'mac:9999', pid: 9999, client: 'zoom' as const, appName: 'Zoom', title: 'Past Cap' },
      ],
    });
    expect(macRawCapped).toEqual([]);
  });
});
