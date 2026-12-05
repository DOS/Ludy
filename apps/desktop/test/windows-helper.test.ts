// SPDX-License-Identifier: AGPL-3.0-only
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createExecHelper, resolveHelperExePath, sanitizePastedJoinUrl } from '../src/capture/windows.ts';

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
});
