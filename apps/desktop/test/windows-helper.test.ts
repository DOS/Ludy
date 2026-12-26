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

    // Throwing exists() on one unpackaged dev candidate is isolated and continues to later candidates.
    const devNative = fileURLToPath(new URL('../native/ludy-wasapi-loopback.exe', import.meta.url));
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
    ).toBe(devNative);
    expect(unpackagedCalls).toBe(2);

    // If every unpackaged candidate throws, resolveHelperExePath still fails closed to null.
    let allThrowCalls = 0;
    expect(
      resolveHelperExePath({
        isPackaged: false,
        platform: 'win32',
        exists: () => {
          allThrowCalls += 1;
          throw new Error('EACCES');
        },
      }),
    ).toBeNull();
    expect(allThrowCalls).toBe(3);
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

  it('rejects relative, traversal, untrimmed, device-prefix, and format-char helper paths in resolveHelperExePath and listMeetingWindows', async () => {
    let existsCalls = 0;
    for (const badResourcesPath of [
      'resources',
      '.\\resources',
      '../resources',
      'C:relative\\resources',
      '\\root-relative\\resources',
      '/posix/resources',
      '  C:\\Program Files\\Ludy Desktop\\resources',
      'C:\\Program Files\\Ludy Desktop\\resources  ',
      'C:\\Program Files\\..\\evil\\resources',
      'C:/Program Files/../evil/resources',
      'C:\\Program Files\\Ludy\\..',
      '\\\\fileserver\\share\\..\\evil',
      '\\\\?\\C:\\Program Files\\Ludy\\resources',
      '\\\\.\\pipe\\ludy',
      '\\\\fileserver',
      '\\\\fileserver\\',
      '\\\\ \\share\\resources',
      '\\\\fileserver\\ \\resources',
      '\\\\? \\C:\\resources',
      'C:\\Ludy\u200B\\resources',
      'C:\\Ludy\u202E\\resources',
      'C:\\Ludy\u034F\\resources',
      'C:\\Ludy\u180E\\resources',
      'C:\\Ludy\uFFF9\\resources',
      'C:\\Ludy\u{E0041}\\resources',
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

    // Valid Windows UNC packaged resourcesPath is accepted when the unpacked binary exists.
    const uncResources = '\\\\fileserver\\ludy\\resources';
    const expectedUnc = join(uncResources, 'app.asar.unpacked', 'bin', 'ludy-wasapi-loopback.exe');
    expect(
      resolveHelperExePath({
        isPackaged: true,
        resourcesPath: uncResources,
        platform: 'win32',
        exists: (p) => p === expectedUnc,
      }),
    ).toBe(expectedUnc);

    // Malformed options object or non-function exists fails closed cleanly.
    expect(resolveHelperExePath(null as unknown as Parameters<typeof resolveHelperExePath>[0])).toBeNull();
    expect(
      resolveHelperExePath({
        isPackaged: false,
        platform: 'win32',
        exists: 'not-a-fn' as unknown as (path: string) => boolean,
      }),
    ).toBeNull();

    // listMeetingWindows enforces platform-aware absolute paths, rejects .. traversal, untrimmed, and invisible/format chars.
    let execCalls = 0;
    const countingExec = async () => {
      execCalls += 1;
      return {
        code: 0,
        stdout: JSON.stringify([{ hwnd: '0x1', pid: 50, exe: 'Zoom.exe', title: 'Sync' }]),
        stderr: '',
      };
    };

    for (const badWinExePath of [
      'helper.exe',
      '.\\helper.exe',
      'C:helper.exe',
      '\\fake\\helper.exe',
      '/opt/ludy/helper',
      '  C:\\fake\\helper.exe',
      'C:\\fake\\helper.exe  ',
      'C:\\fake\\..\\evil\\helper.exe',
      'C:/fake/../evil/helper.exe',
      '\\\\fileserver\\share\\..\\evil.exe',
      '\\\\?\\C:\\fake\\helper.exe',
      'C:\\fake\u200B\\helper.exe',
      'C:\\fake\u202E\\helper.exe',
      'C:\\fake\u{E0041}\\helper.exe',
    ]) {
      await expect(
        listMeetingWindows({
          platform: 'win32',
          exePath: badWinExePath,
          exec: countingExec,
        }),
      ).resolves.toEqual([]);
    }

    for (const badPosixExePath of [
      'helper',
      './helper',
      '../helper',
      'C:\\fake\\helper.exe',
      '//server/share/helper',
      ' /opt/ludy/helper',
      '/opt/ludy/helper ',
      '/opt/ludy/../evil/helper',
      '/opt/ludy\u200B/helper',
    ]) {
      await expect(
        listMeetingWindows({
          platform: 'linux',
          exePath: badPosixExePath,
          exec: countingExec,
        }),
      ).resolves.toEqual([]);
    }
    expect(execCalls).toBe(0);

    // Valid UNC on win32 and valid POSIX root on linux both invoke exec cleanly.
    const uncWindows = await listMeetingWindows({
      platform: 'win32',
      exePath: '\\\\fileserver\\share\\helper.exe',
      exec: countingExec,
    });
    expect(uncWindows).toEqual([{ hwnd: '0x1', pid: 50, client: 'zoom', appName: 'Zoom', title: 'Sync' }]);

    const linuxWindows = await listMeetingWindows({
      platform: 'linux',
      exePath: '/opt/ludy/helper',
      exec: countingExec,
    });
    expect(linuxWindows).toEqual([{ hwnd: '0x1', pid: 50, client: 'zoom', appName: 'Zoom', title: 'Sync' }]);
    expect(execCalls).toBe(2);
  });

  it('normalizes Vietnamese NFD titles to NFC, strips format/tag/filler chars, and rejects invisible chars in hwnd and join URLs', () => {
    const nfcTitle = 'Cuộc họp triển khai quý 4';
    const nfdTitle = nfcTitle.normalize('NFD');
    expect(nfdTitle).not.toBe(nfcTitle);

    const normalizedWin = classifyMeetingWindow({
      hwnd: '0x50',
      pid: 500,
      exe: 'Zoom.exe',
      title: `\u034F\u180E\uFFF9${nfdTitle}\u{E0041}\u{E007F}\u3164\u2800\u115F\u1160\uFFA0\u200D`,
    });
    expect(normalizedWin?.title).toBe(nfcTitle);

    // Invisible-only and disguised ignored titles using CGJ, MVS, interlinear annotations, tags, and fillers return null.
    for (const invisibleTitle of [
      '\u034F',
      '\u180E',
      '\uFFF9\uFFFA\uFFFB',
      '\u{E0000}\u{E0001}\u{E0041}\u{E007F}',
      '\u115F\u1160\u2800\u3164\uFFA0',
      '\u200D\u2061\u2062\u2063\u2064\u206A',
      'Default\u034F\u180E\u3164\u{E0041} IME',
      'Default\u200D IME',
    ]) {
      expect(
        classifyMeetingWindow({
          hwnd: '0x51',
          pid: 501,
          exe: 'Zoom.exe',
          title: invisibleTitle,
        }),
      ).toBeNull();
    }

    // sanitizeHwnd rejects format, ZWJ, CGJ, MVS, interlinear annotations, Unicode tags, and fillers.
    for (const badHwnd of [
      '0x52\u200D',
      '0x52\u2061',
      '0x52\u034F',
      '0x52\u180E',
      '0x52\uFFF9',
      '0x52\u{E0041}',
      '0x52\u3164',
    ]) {
      expect(
        classifyMeetingWindow({
          hwnd: badHwnd,
          pid: 502,
          exe: 'Zoom.exe',
          title: 'Valid Meeting',
        }),
      ).toBeNull();
    }

    // sanitizePastedJoinUrl rejects zero-width, format, BiDi, CGJ, MVS, interlinear, tag, and filler chars.
    for (const badUrl of [
      'https://meet.google.com/abc-defg-hij\u200B',
      'https://meet.google.com/abc-defg-hij\u200C',
      'https://meet.google.com/abc-defg-hij\u200D',
      'https://zoom.us/j/123456\uFEFF',
      'https://zoom.us/j/123456\u00AD',
      'https://teams.microsoft.com/l/meetup-join/19\u2060abc',
      'https://meet.google.com/abc\u034F',
      'https://meet.google.com/abc\u180E',
      'https://meet.google.com/abc\uFFF9',
      'https://meet.google.com/abc\u{E0041}',
      'https://meet.google.com/abc\u3164',
      'zoom.us/j/123\u200B456',
      '\u200Bhttps://zoom.us/j/123456',
    ]) {
      expect(sanitizePastedJoinUrl(badUrl)).toBeUndefined();
    }
  });

  it('validates exePath/args upfront in createExecHelper and cleans up timers and child process if listener setup throws', async () => {
    type SpawnImpl = typeof spawn;

    // Invalid exePath or args never invokes spawnImpl.
    let spawnCalls = 0;
    const guardedExec = createExecHelper({
      spawnImpl: (() => {
        spawnCalls += 1;
        return new EventEmitter();
      }) as unknown as SpawnImpl,
    });

    for (const badExe of [
      '',
      '   ',
      ' helper.exe',
      'helper.exe ',
      'helper\u0000.exe',
      'helper\n.exe',
      'helper\u200B.exe',
      'helper\u202E.exe',
      'helper\uD83D.exe',
      null as unknown as string,
      123 as unknown as string,
    ]) {
      await expect(guardedExec(badExe, ['--list-windows'])).resolves.toEqual({
        code: 1,
        stdout: '',
        stderr: 'SPAWN_FAILED',
      });
    }

    const throwingArgs = ['--list-windows'];
    Object.defineProperty(throwingArgs, 1, {
      enumerable: true,
      get() {
        throw new Error('args getter boom');
      },
    });
    const sparseArgs: string[] = ['--list-windows'];
    sparseArgs.length = 2;

    for (const badArgs of [
      null as unknown as readonly string[],
      '--list-windows' as unknown as readonly string[],
      ['--list-windows', 42 as unknown as string],
      ['--list-windows\u0000'],
      ['--list-windows\n'],
      ['--list-windows\u200B'],
      ['--list-windows\uD83D'],
      sparseArgs,
      throwingArgs,
    ]) {
      await expect(guardedExec('helper.exe', badArgs)).resolves.toEqual({
        code: 1,
        stdout: '',
        stderr: 'SPAWN_FAILED',
      });
    }
    expect(spawnCalls).toBe(0);

    // If listener registration throws (child.once or child.stdout.on or throwing stdout getter),
    // createExecHelper clears the timeout timer, kills the child, detaches listeners, and resolves SPAWN_FAILED.
    const activeTimers = new Set<unknown>();
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    globalThis.setTimeout = ((...args: unknown[]) => {
      const handle: unknown = (origSetTimeout as (...callArgs: unknown[]) => unknown)(...args);
      activeTimers.add(handle);
      return handle;
    }) as unknown as typeof setTimeout;
    globalThis.clearTimeout = ((handle: unknown) => {
      activeTimers.delete(handle);
      return (origClearTimeout as (h: unknown) => void)(handle);
    }) as unknown as typeof clearTimeout;

    try {
      // Case 1: child.once('close', ...) throws after error listeners were already attached.
      let onceKilled = 0;
      const onceCap: { child?: EventEmitter; stdout?: PassThrough; stderr?: PassThrough } = {};
      const onceThrowsExec = createExecHelper({
        timeoutMs: 1000,
        spawnImpl: (() => {
          const ee = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill(): boolean };
          ee.stdout = new PassThrough();
          ee.stderr = new PassThrough();
          onceCap.child = ee;
          onceCap.stdout = ee.stdout;
          onceCap.stderr = ee.stderr;
          ee.kill = () => {
            onceKilled += 1;
            return true;
          };
          const origOnce = ee.once.bind(ee);
          ee.once = ((event: string | symbol, listener: (...a: unknown[]) => void) => {
            if (event === 'close') throw new Error('once close boom');
            return origOnce(event, listener);
          }) as typeof ee.once;
          return ee;
        }) as unknown as SpawnImpl,
      });

      await expect(onceThrowsExec('helper.exe', ['--list-windows'])).resolves.toEqual({
        code: 1,
        stdout: '',
        stderr: 'SPAWN_FAILED',
      });
      expect(onceKilled).toBe(1);
      expect(activeTimers.size).toBe(0);
      expect(onceCap.stdout?.destroyed).toBe(true);
      expect(onceCap.stderr?.destroyed).toBe(true);
      expect(onceCap.child?.listenerCount('close')).toBe(0);

      // Case 2: child.stdout.on('data', ...) throws after child.once listeners were attached.
      let stdoutOnKilled = 0;
      const stdoutCap: { child?: EventEmitter; stdout?: PassThrough; stderr?: PassThrough } = {};
      const stdoutThrowsExec = createExecHelper({
        timeoutMs: 1000,
        spawnImpl: (() => {
          const ee = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill(): boolean };
          ee.stdout = new PassThrough();
          ee.stderr = new PassThrough();
          stdoutCap.child = ee;
          stdoutCap.stdout = ee.stdout;
          stdoutCap.stderr = ee.stderr;
          ee.kill = () => {
            stdoutOnKilled += 1;
            return true;
          };
          const origOn = ee.stdout.on.bind(ee.stdout);
          ee.stdout.on = ((event: string | symbol, listener: (...a: unknown[]) => void) => {
            if (event === 'data') throw new Error('stdout data boom');
            return origOn(event, listener);
          }) as typeof ee.stdout.on;
          return ee;
        }) as unknown as SpawnImpl,
      });

      await expect(stdoutThrowsExec('helper.exe', ['--list-windows'])).resolves.toEqual({
        code: 1,
        stdout: '',
        stderr: 'SPAWN_FAILED',
      });
      expect(stdoutOnKilled).toBe(1);
      expect(activeTimers.size).toBe(0);
      expect(stdoutCap.stdout?.destroyed).toBe(true);
      expect(stdoutCap.stderr?.destroyed).toBe(true);
      expect(stdoutCap.child?.listenerCount('close')).toBe(0);

      // Case 3: child.stdout getter itself throws during setup and abortChild stream destruction;
      // stderr still gets an error guard before destroy so late stderr errors never crash Node.
      let getterKilled = 0;
      const getterCap: { stderr?: PassThrough } = {};
      const getterThrowsExec = createExecHelper({
        timeoutMs: 1000,
        spawnImpl: (() => {
          const ee = new EventEmitter() as EventEmitter & { stderr: PassThrough; kill(): boolean };
          ee.stderr = new PassThrough();
          getterCap.stderr = ee.stderr;
          const origErrDestroy = ee.stderr.destroy.bind(ee.stderr);
          ee.stderr.destroy = () => {
            ee.stderr.emit('error', new Error('stderr-destroy-epipe'));
            return origErrDestroy();
          };
          ee.kill = () => {
            getterKilled += 1;
            return true;
          };
          Object.defineProperty(ee, 'stdout', {
            get() {
              throw new Error('stdout getter boom');
            },
          });
          return ee;
        }) as unknown as SpawnImpl,
      });

      await expect(getterThrowsExec('helper.exe', ['--list-windows'])).resolves.toEqual({
        code: 1,
        stdout: '',
        stderr: 'SPAWN_FAILED',
      });
      expect(getterKilled).toBe(1);
      expect(activeTimers.size).toBe(0);
      expect(getterCap.stderr?.destroyed).toBe(true);
      getterCap.stderr?.emit('error', new Error('late-stderr-after-setup-throw'));
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  it('isolates throwing getters and malformed window objects in classifyMeetingWindow, selectOfferedWindows, and listMeetingWindows', async () => {
    // Array passed as window object fails closed.
    expect(classifyMeetingWindow([] as unknown as NativeWindowInfo)).toBeNull();

    // Throwing getters on each field of NativeWindowInfo return null instead of throwing.
    for (const field of ['exe', 'title', 'pid', 'hwnd'] as const) {
      const badWin: Record<string, unknown> = {
        hwnd: '0x60',
        pid: 600,
        exe: 'Zoom.exe',
        title: 'Sync',
      };
      Object.defineProperty(badWin, field, {
        get() {
          throw new Error(`boom on ${field}`);
        },
      });
      expect(classifyMeetingWindow(badWin as unknown as NativeWindowInfo)).toBeNull();
    }

    // selectOfferedWindows isolates throwing element/property getters and keeps valid neighbors.
    const validNeighbor: NativeWindowInfo = { hwnd: '0x61', pid: 601, exe: 'Slack.exe', title: 'Huddle' };
    const throwingWin = {} as NativeWindowInfo;
    Object.defineProperty(throwingWin, 'exe', {
      get() {
        throw new Error('exe getter boom');
      },
    });
    const listWithThrowingElem: NativeWindowInfo[] = [throwingWin, validNeighbor, validNeighbor];
    Object.defineProperty(listWithThrowingElem, 2, {
      enumerable: true,
      get() {
        throw new Error('index getter boom');
      },
    });
    expect(selectOfferedWindows(listWithThrowingElem)).toEqual([
      { hwnd: '0x61', pid: 601, client: 'slack', appName: 'Slack', title: 'Huddle' },
    ]);

    // listMeetingWindows on darwin isolates throwing getters in sanitizeOfferedWindow and array elements.
    const macThrowingFields: unknown[] = [];
    for (const field of ['client', 'pid', 'appName', 'title', 'hwnd'] as const) {
      const badApp: Record<string, unknown> = {
        hwnd: 'mac:70',
        pid: 70,
        client: 'zoom',
        appName: 'Zoom',
        title: 'Zoom',
      };
      Object.defineProperty(badApp, field, {
        get() {
          throw new Error(`mac boom on ${field}`);
        },
      });
      macThrowingFields.push(badApp);
    }
    const validMacApp: OfferedWindow = {
      hwnd: 'mac:71',
      pid: 71,
      client: 'teams',
      appName: 'Microsoft Teams',
      title: 'Cuộc họp'.normalize('NFD'),
    };
    const macApps = [...macThrowingFields, validMacApp, validMacApp];
    Object.defineProperty(macApps, macApps.length - 1, {
      enumerable: true,
      get() {
        throw new Error('mac index boom');
      },
    });

    const macRes = await listMeetingWindows({
      platform: 'darwin',
      listMacApps: async () => macApps as OfferedWindow[],
    });
    expect(macRes).toEqual([
      {
        hwnd: 'mac:71',
        pid: 71,
        client: 'teams',
        appName: 'Microsoft Teams',
        title: 'Cuộc họp',
      },
    ]);
  });

  it('recognizes active browser Google Meet / Zoom / Teams call windows, demotes idle lobbies, and keeps meetingKey absent (#12818)', () => {
    expect(
      classifyMeetingWindow({
        hwnd: '0x70',
        pid: 700,
        exe: 'chrome.exe',
        title: 'Meet - abc-defg-hij - Google Chrome',
      }),
    ).toEqual({
      hwnd: '0x70',
      pid: 700,
      client: 'browser',
      appName: 'Google Meet',
      title: 'Meet - abc-defg-hij - Google Chrome',
    });

    expect(
      classifyMeetingWindow({
        hwnd: '0x71',
        pid: 701,
        exe: 'msedge.exe',
        title: 'Zoom Meeting - Microsoft Edge',
      }),
    ).toEqual({
      hwnd: '0x71',
      pid: 701,
      client: 'browser',
      appName: 'Zoom (Web)',
      title: 'Zoom Meeting - Microsoft Edge',
    });

    expect(
      classifyMeetingWindow({
        hwnd: '0x72',
        pid: 702,
        exe: 'brave.exe',
        title: 'Daily Standup Call | Microsoft Teams - Brave',
      }),
    ).toEqual({
      hwnd: '0x72',
      pid: 702,
      client: 'browser',
      appName: 'Microsoft Teams (Web)',
      title: 'Daily Standup Call | Microsoft Teams - Brave',
    });

    // Bare landing/lobby pages remain ignored so idle tabs never trigger false detections.
    expect(classifyMeetingWindow({ hwnd: '0x73', pid: 703, exe: 'chrome.exe', title: 'Google Meet' })).toBeNull();
    expect(
      classifyMeetingWindow({ hwnd: '0x74', pid: 704, exe: 'chrome.exe', title: 'Chat | Microsoft Teams - Google Chrome' }),
    ).toBeNull();

    // selectOfferedWindows stably demotes explicit idle lobbies behind active call windows.
    // When one PID exposes both a lobby window and an active call window, the active call window wins per-PID dedup.
    const offered = selectOfferedWindows([
      { hwnd: '0x80', pid: 800, exe: 'Zoom.exe', title: 'Zoom Workplace' },
      { hwnd: '0x81', pid: 801, exe: 'ms-teams.exe', title: 'Chat | Microsoft Teams' },
      { hwnd: '0x84', pid: 810, exe: 'ms-teams.exe', title: 'Chat | Microsoft Teams' },
      { hwnd: '0x85', pid: 810, exe: 'ms-teams.exe', title: 'Weekly Sync Call | Microsoft Teams' },
      { hwnd: '0x82', pid: 802, exe: 'chrome.exe', title: 'Meet - xyz-abcd-efg - Google Chrome' },
      { hwnd: '0x83', pid: 803, exe: 'Zoom.exe', title: 'Zoom Meeting' },
    ]);
    expect(offered.map((w) => w.pid)).toEqual([810, 802, 803, 800, 801]);
    expect(offered[0]?.title).toBe('Weekly Sync Call | Microsoft Teams');
    for (const w of offered) {
      expect('meetingKey' in w).toBe(false);
      expect('joinUrl' in w).toBe(false);
    }

    // Active call windows appearing after many idle lobby PIDs are never dropped by MAX_OFFERED_WINDOWS capping.
    const manyLobbies: NativeWindowInfo[] = Array.from({ length: 12 }, (_, idx) => ({
      hwnd: `0x9${idx.toString(16)}`,
      pid: 900 + idx,
      exe: 'Zoom.exe',
      title: 'Zoom Workplace',
    }));
    manyLobbies.push({
      hwnd: '0x9ff',
      pid: 999,
      exe: 'chrome.exe',
      title: 'Meet - abc-defg-hij - Google Chrome',
    });
    const rankedWithCap = selectOfferedWindows(manyLobbies);
    expect(rankedWithCap[0]?.pid).toBe(999);
    expect(rankedWithCap[0]?.client).toBe('browser');
  });
});
