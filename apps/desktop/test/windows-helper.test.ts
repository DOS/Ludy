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
  resolveHelperExePath,
  sanitizePastedJoinUrl,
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
});
