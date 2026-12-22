// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #11503: getter-safe options/IPC reads, detached ArrayBuffer & bounded PCM scans,
// bounded ps output & Darwin release scanning, and C0/C1/BiDi/lone-surrogate/APFS NFD path hygiene.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createSilenceMonitor,
  MAX_RMS_SAMPLES,
  MAX_TICKS_BEFORE_ALERT,
  rmsFloat32,
  rmsInt16Interleaved,
  type SilenceMonitorOptions,
} from '../src/capture/levels.ts';
import {
  classifyMacMeetingProcess,
  createExecPs,
  DEFAULT_MAC_PS_MAX_BUFFER_BYTES,
  DEFAULT_MAC_PS_TIMEOUT_MS,
  isMacOsCoreAudioSupported,
  listMacMeetingApps,
  MAC_AUDIO_CAPTURE_SETTINGS_URL,
  MAX_DARWIN_RELEASE_LENGTH,
  MAX_MAC_PATH_LENGTH,
  MAX_MAC_PS_LINE_LENGTH,
  MAX_MAC_PS_LINES,
  parseDarwinMajorMinor,
  resolveMacHelperPath,
  selectMacMeetingApps,
} from '../src/capture/macos.ts';

function makeInt16Pcm(samples: readonly number[]): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i += 1) {
    view.setInt16(i * 2, samples[i] ?? 0, true);
  }
  return bytes;
}

describe('getter-safe options and IPC reads (#11503)', () => {
  it('fails closed in resolveMacHelperPath on arrays, primitives, inherited props, and throwing getters', () => {
    const existsCalls: string[] = [];
    const trackingExists = (p: string) => {
      existsCalls.push(p);
      return true;
    };

    // Null, primitives, and arrays fail closed without throwing or calling existsSync.
    for (const badOpts of [null, 42, true, 'darwin', [], Object.assign([], { platform: 'darwin', isPackaged: true })]) {
      expect(resolveMacHelperPath(badOpts as unknown as undefined)).toBeNull();
    }

    // Prototype-inherited resourcesPath is ignored (own-property check).
    const inherited = Object.create({
      platform: 'darwin',
      isPackaged: true,
      resourcesPath: '/Applications/Ludy.app/Contents/Resources',
      exists: trackingExists,
    }) as Record<string, unknown>;
    expect(
      resolveMacHelperPath(
        Object.assign(inherited, {
          platform: 'darwin' as const,
          isPackaged: true,
          exists: trackingExists,
        }) as Parameters<typeof resolveMacHelperPath>[0],
      ),
    ).toBeNull();
    expect(existsCalls).toEqual([]);

    // Non-boolean isPackaged or non-string platform fail closed without probing exists.
    expect(
      resolveMacHelperPath({
        platform: 123 as unknown as NodeJS.Platform,
        isPackaged: false,
        exists: trackingExists,
      }),
    ).toBeNull();
    expect(
      resolveMacHelperPath({
        platform: 'darwin',
        isPackaged: 'yes' as unknown as boolean,
        resourcesPath: '/Applications/Ludy.app/Contents/Resources',
        exists: trackingExists,
      }),
    ).toBeNull();
    expect(existsCalls).toEqual([]);

    // Throwing getters on any option fail closed cleanly without throwing.
    const throwingOptionCases: Array<Record<string, unknown>> = [
      {
        get platform() {
          throw new Error('platform boom');
        },
        exists: trackingExists,
      },
      {
        platform: 'darwin',
        get exists() {
          throw new Error('exists boom');
        },
      },
      {
        platform: 'darwin',
        get isPackaged() {
          throw new Error('isPackaged boom');
        },
        exists: trackingExists,
      },
      {
        platform: 'darwin',
        isPackaged: true,
        get resourcesPath() {
          throw new Error('resourcesPath boom');
        },
        exists: trackingExists,
      },
      {
        platform: 'darwin',
        isPackaged: false,
        get arch() {
          throw new Error('arch boom');
        },
        exists: trackingExists,
      },
    ];
    for (const opts of throwingOptionCases) {
      expect(resolveMacHelperPath(opts as unknown as Parameters<typeof resolveMacHelperPath>[0])).toBeNull();
    }
    expect(existsCalls).toEqual([]);
  });

  it('guards createExecPs against arrays, inherited props, and throwing getters with safe defaults', async () => {
    for (const badOpts of [null, 123, false, 'darwin', []]) {
      expect(() => createExecPs(badOpts as unknown as undefined)).not.toThrow();
    }

    const seen: Array<{ file: string; timeout: number; maxBuffer: number }> = [];
    const optsWithThrowingNumbers = {
      platform: 'darwin' as const,
      get timeoutMs(): number {
        throw new Error('timeout boom');
      },
      get maxBufferBytes(): number {
        throw new Error('maxBuffer boom');
      },
      execFileImpl: async (
        file: string,
        _args: readonly string[],
        execOpts: { encoding: 'utf8'; timeout: number; maxBuffer: number },
      ) => {
        seen.push({ file, timeout: execOpts.timeout, maxBuffer: execOpts.maxBuffer });
        return { stdout: '' };
      },
    };
    const execPs = createExecPs(optsWithThrowingNumbers);
    await execPs('ps', ['-axo', 'pid=,comm=']);
    expect(seen).toEqual([
      {
        file: '/bin/ps',
        timeout: DEFAULT_MAC_PS_TIMEOUT_MS,
        maxBuffer: DEFAULT_MAC_PS_MAX_BUFFER_BYTES,
      },
    ]);

    // Throwing getters on execFileImpl and platform do not throw during construction.
    expect(() =>
      createExecPs({
        get execFileImpl() {
          throw new Error('execFileImpl boom');
        },
        get platform() {
          throw new Error('platform boom');
        },
      } as unknown as Parameters<typeof createExecPs>[0]),
    ).not.toThrow();

    // Inherited options on prototype are ignored.
    const inherited = Object.create({
      platform: 'darwin',
      timeoutMs: 1234,
      maxBufferBytes: 5678,
    }) as Record<string, unknown>;
    const inheritedSeen: Array<{ timeout: number; maxBuffer: number }> = [];
    const inheritedExec = createExecPs(
      Object.assign(inherited, {
        platform: 'linux' as const,
        execFileImpl: async (
          _file: string,
          _args: readonly string[],
          execOpts: { encoding: 'utf8'; timeout: number; maxBuffer: number },
        ) => {
          inheritedSeen.push({ timeout: execOpts.timeout, maxBuffer: execOpts.maxBuffer });
          return { stdout: '' };
        },
      }) as Parameters<typeof createExecPs>[0],
    );
    await inheritedExec('ps', ['-axo', 'pid=,comm=']);
    expect(inheritedSeen).toEqual([
      { timeout: DEFAULT_MAC_PS_TIMEOUT_MS, maxBuffer: DEFAULT_MAC_PS_MAX_BUFFER_BYTES },
    ]);
  });

  it('guards listMacMeetingApps options and result.stdout against arrays, throwing getters, and repeated reads', async () => {
    for (const badOpts of [null, 42, true, 'darwin', []]) {
      expect(await listMacMeetingApps(badOpts as unknown as undefined)).toEqual([]);
    }

    // Throwing getters on options.execPs and options.platform fail closed to [].
    expect(
      await listMacMeetingApps({
        get execPs() {
          throw new Error('execPs boom');
        },
      } as unknown as Parameters<typeof listMacMeetingApps>[0]),
    ).toEqual([]);
    expect(
      await listMacMeetingApps({
        get platform() {
          throw new Error('platform boom');
        },
      } as unknown as Parameters<typeof listMacMeetingApps>[0]),
    ).toEqual([]);

    // Non-string platform fails closed without spawning defaultExecPs.
    expect(
      await listMacMeetingApps({
        platform: 123 as unknown as NodeJS.Platform,
      }),
    ).toEqual([]);

    // Stateful execPs getter and stateful result.stdout getter are each read at most once.
    let execPsReads = 0;
    let stdoutReads = 0;
    const apps = await listMacMeetingApps({
      get execPs() {
        execPsReads += 1;
        if (execPsReads > 1) throw new Error('execPs read more than once');
        return async () => ({
          get stdout() {
            stdoutReads += 1;
            if (stdoutReads > 1) throw new Error('stdout read more than once');
            return '  101 /Applications/Zalo.app/Contents/MacOS/Zalo';
          },
        });
      },
    });
    expect(execPsReads).toBe(1);
    expect(stdoutReads).toBe(1);
    expect(apps).toEqual([{ hwnd: 'mac:101', pid: 101, client: 'zalo', appName: 'Zalo', title: 'Zalo' }]);

    // Throwing getter, array result, primitive result, and inherited stdout all return [].
    expect(
      await listMacMeetingApps({
        execPs: async () => ({
          get stdout(): string {
            throw new Error('stdout boom');
          },
        }),
      }),
    ).toEqual([]);
    expect(
      await listMacMeetingApps({
        execPs: async () => ['101 /Applications/Zalo.app/Contents/MacOS/Zalo'] as unknown as { stdout: string },
      }),
    ).toEqual([]);
    expect(
      await listMacMeetingApps({
        execPs: async () => Object.create({ stdout: '101 /Applications/Zalo.app/Contents/MacOS/Zalo' }) as { stdout: string },
      }),
    ).toEqual([]);
  });

  it('guards createSilenceMonitor against null, primitives, arrays, inherited props, and throwing getters', () => {
    for (const badOpts of [null, undefined, 0, 'invalid', true, []]) {
      const monitor = createSilenceMonitor(badOpts as unknown as SilenceMonitorOptions);
      // Fails closed with checkLoopback=false, checkMic=false (no spurious alerts, no throw).
      for (let i = 0; i < 10; i += 1) {
        const snap = monitor.recordTick(0, 0);
        expect(snap.loopbackSilent).toBe(false);
        expect(snap.micSilent).toBe(false);
        expect(snap.newlyTriggered).toEqual([]);
      }
    }

    // Prototype-inherited flags/thresholds are ignored.
    const inheritedMonitor = createSilenceMonitor(
      Object.create({
        checkLoopback: true,
        checkMic: true,
        silenceThreshold: 0.5,
        ticksBeforeAlert: 1,
      }) as SilenceMonitorOptions,
    );
    expect(inheritedMonitor.recordTick(0, 0).newlyTriggered).toEqual([]);

    // Throwing getters fall back cleanly to safe defaults while preserving valid sibling properties.
    const partialThrowingMonitor = createSilenceMonitor({
      get silenceThreshold(): number {
        throw new Error('threshold boom');
      },
      get ticksBeforeAlert(): number {
        throw new Error('ticks boom');
      },
      checkLoopback: true,
      get checkMic(): boolean {
        throw new Error('mic boom');
      },
    });
    for (let i = 0; i < 6; i += 1) {
      expect(partialThrowingMonitor.recordTick(0, 0).newlyTriggered).toEqual([]);
    }
    const seventh = partialThrowingMonitor.recordTick(0, 0);
    expect(seventh.newlyTriggered).toEqual(['silent-loopback']);
    expect(seventh.loopbackSilent).toBe(true);
    expect(seventh.micSilent).toBe(false);
  });
});

describe('detached buffers, hostile TypedArray subclasses, and PCM/tick bounds (#11503)', () => {
  it('returns 0 cleanly on detached ArrayBuffers and hostile Uint8Array/Float32Array subclasses', () => {
    // Detached ArrayBuffer via transfer() returns 0 cleanly.
    const int16Buf = new ArrayBuffer(16);
    new Uint8Array(int16Buf).set(makeInt16Pcm([16384, -16384, 16384, -16384]));
    const detachedInt16 = new Uint8Array(int16Buf);
    int16Buf.transfer();
    expect(rmsInt16Interleaved(detachedInt16)).toBe(0);

    const floatBuf = new ArrayBuffer(16);
    new Float32Array(floatBuf).set([0.5, -0.5, 0.5, -0.5]);
    const detachedFloat = new Float32Array(floatBuf);
    floatBuf.transfer();
    expect(rmsFloat32(detachedFloat)).toBe(0);

    // Hostile Uint8Array and Float32Array subclasses with throwing/lying getters or spoofed toStringTag return 0 cleanly.
    class SubUint8Array extends Uint8Array {}
    class SubFloat32Array extends Float32Array {}
    const defineAccessor = <T extends object>(target: T, key: PropertyKey, get: () => unknown): T => {
      Object.defineProperty(target, key, { get, configurable: true });
      return target;
    };

    const throwingBufferUint8 = defineAccessor(new SubUint8Array(8), 'buffer', () => {
      throw new Error('buffer boom');
    });
    const throwingLengthUint8 = defineAccessor(new SubUint8Array(8), 'byteLength', () => {
      throw new Error('byteLength boom');
    });
    const oversizedViewUint8 = defineAccessor(new SubUint8Array(8), 'byteLength', () => 10_000_000);
    const detachedSpoilerUint8 = defineAccessor(new SubUint8Array(8), 'buffer', () => {
      const b = new ArrayBuffer(8);
      b.transfer();
      return b;
    });
    const throwingTagUint8 = defineAccessor(new SubUint8Array(8), Symbol.toStringTag, () => {
      throw new Error('tag boom');
    });
    const spoofedFloat32AsUint8 = defineAccessor(new SubUint8Array(8), Symbol.toStringTag, () => 'Float32Array');

    expect(rmsInt16Interleaved(throwingBufferUint8)).toBe(0);
    expect(rmsInt16Interleaved(throwingLengthUint8)).toBe(0);
    expect(rmsInt16Interleaved(oversizedViewUint8)).toBe(0);
    expect(rmsInt16Interleaved(detachedSpoilerUint8)).toBe(0);
    expect(rmsInt16Interleaved(throwingTagUint8)).toBe(0);
    expect(rmsFloat32(spoofedFloat32AsUint8 as unknown as Float32Array)).toBe(0);

    const throwingBufferFloat32 = defineAccessor(new SubFloat32Array(4), 'buffer', () => {
      throw new Error('buffer boom');
    });
    const throwingLengthFloat32 = defineAccessor(new SubFloat32Array(4), 'length', () => {
      throw new Error('length boom');
    });
    const oversizedViewFloat32 = defineAccessor(new SubFloat32Array(4), 'length', () => 10_000_000);
    const throwingTagFloat32 = defineAccessor(new SubFloat32Array(4), Symbol.toStringTag, () => {
      throw new Error('tag boom');
    });
    const spoofedUint8AsFloat32 = defineAccessor(new SubFloat32Array(4), Symbol.toStringTag, () => 'Uint8Array');

    expect(rmsFloat32(throwingBufferFloat32)).toBe(0);
    expect(rmsFloat32(throwingLengthFloat32)).toBe(0);
    expect(rmsFloat32(oversizedViewFloat32)).toBe(0);
    expect(rmsFloat32(throwingTagFloat32)).toBe(0);
    expect(rmsInt16Interleaved(spoofedUint8AsFloat32 as unknown as Uint8Array)).toBe(0);
  });

  it('bounds per-call PCM scanning to MAX_RMS_SAMPLES and caps ticksBeforeAlert to MAX_TICKS_BEFORE_ALERT', () => {
    // Int16: silence for MAX_RMS_SAMPLES followed by loud samples beyond the cap returns 0.
    const oversizedInt16 = new Uint8Array((MAX_RMS_SAMPLES + 128) * 2);
    const int16View = new DataView(oversizedInt16.buffer);
    for (let i = MAX_RMS_SAMPLES; i < MAX_RMS_SAMPLES + 128; i += 1) {
      int16View.setInt16(i * 2, 32767, true);
    }
    expect(rmsInt16Interleaved(oversizedInt16)).toBe(0);

    // Int16: oversized active buffer still computes valid bounded RMS without false silence.
    const activeInt16 = new Uint8Array((MAX_RMS_SAMPLES + 64) * 2);
    const activeInt16View = new DataView(activeInt16.buffer);
    for (let i = 0; i < MAX_RMS_SAMPLES + 64; i += 1) {
      activeInt16View.setInt16(i * 2, 16384, true);
    }
    expect(rmsInt16Interleaved(activeInt16)).toBeCloseTo(0.5, 4);

    // Float32: silence for MAX_RMS_SAMPLES followed by loud samples beyond the cap returns 0.
    const oversizedFloat = new Float32Array(MAX_RMS_SAMPLES + 128);
    oversizedFloat.fill(1, MAX_RMS_SAMPLES);
    expect(rmsFloat32(oversizedFloat)).toBe(0);

    // Float32: oversized active buffer still computes valid bounded RMS.
    const activeFloat = new Float32Array(MAX_RMS_SAMPLES + 64);
    activeFloat.fill(0.5);
    expect(rmsFloat32(activeFloat)).toBeCloseTo(0.5, 5);

    // ticksBeforeAlert caps to realistic finite MAX_TICKS_BEFORE_ALERT instead of MAX_SAFE_INTEGER.
    const cappedMonitor = createSilenceMonitor({
      ticksBeforeAlert: Number.MAX_SAFE_INTEGER,
      checkLoopback: true,
      checkMic: false,
    });
    for (let i = 0; i < MAX_TICKS_BEFORE_ALERT - 1; i += 1) {
      expect(cappedMonitor.recordTick(0, 0).newlyTriggered).toEqual([]);
    }
    const alertSnap = cappedMonitor.recordTick(0, 0);
    expect(alertSnap.loopbackSilent).toBe(true);
    expect(alertSnap.newlyTriggered).toEqual(['silent-loopback']);
  });
});

describe('bounded ps output and Darwin release scanning (#11503)', () => {
  it('bounds selectMacMeetingApps line count and per-line length without splitting unbounded buffers', () => {
    // Oversized line is skipped cleanly while subsequent valid lines within bounds are still matched.
    const hugeLine = `  100 /Applications/${'a'.repeat(MAX_MAC_PS_LINE_LENGTH + 200)}.app/Contents/MacOS/Zalo`;
    const validLine = '  201 /Applications/Zalo.app/Contents/MacOS/Zalo';
    expect(selectMacMeetingApps(`${hugeLine}\n${validLine}`)).toEqual([
      { hwnd: 'mac:201', pid: 201, client: 'zalo', appName: 'Zalo', title: 'Zalo' },
    ]);

    // Lines beyond MAX_MAC_PS_LINES are not scanned.
    const fillerLines = Array.from({ length: MAX_MAC_PS_LINES }, (_, i) => `  ${i + 1} /usr/bin/true`).join('\n');
    const afterCap = `${fillerLines}\n  99999 /Applications/Slack.app/Contents/MacOS/Slack`;
    expect(selectMacMeetingApps(afterCap)).toEqual([]);

    // Valid line at the exact MAX_MAC_PS_LINES boundary is scanned cleanly.
    const withinCap = `${Array.from({ length: MAX_MAC_PS_LINES - 1 }, () => '').join('\n')}\n  401 /Applications/Slack.app/Contents/MacOS/Slack`;
    expect(selectMacMeetingApps(withinCap)).toEqual([
      { hwnd: 'mac:401', pid: 401, client: 'slack', appName: 'Slack', title: 'Slack' },
    ]);

    // CRLF line endings work while stray bare CR mid-line is rejected as a C0 control char.
    expect(
      selectMacMeetingApps(
        '  101 /Applications/zoom.us.app/Contents/MacOS/zoom.us\r\n  301 /Applications/Zalo.app/Contents/MacOS/Zalo',
      ),
    ).toEqual([
      { hwnd: 'mac:101', pid: 101, client: 'zoom', appName: 'Zoom', title: 'Zoom' },
      { hwnd: 'mac:301', pid: 301, client: 'zalo', appName: 'Zalo', title: 'Zalo' },
    ]);
    expect(selectMacMeetingApps('  301 /Applications/Zalo.app/Contents/MacOS/Zalo\r')).toEqual([]);
  });

  it('rejects overlong and unsafe Darwin release strings before regex matching', () => {
    const overlongPadded = `${' '.repeat(MAX_DARWIN_RELEASE_LENGTH)}23.2.0`;
    const overlongSuffix = `23.2.0-${'a'.repeat(MAX_DARWIN_RELEASE_LENGTH)}`;
    expect(parseDarwinMajorMinor(overlongPadded)).toBeNull();
    expect(parseDarwinMajorMinor(overlongSuffix)).toBeNull();
    expect(isMacOsCoreAudioSupported(overlongPadded)).toBe(false);
    expect(isMacOsCoreAudioSupported(overlongSuffix)).toBe(false);

    // Exact MAX_DARWIN_RELEASE_LENGTH valid release is still accepted.
    const exactSuffix = `23.2.0-${'a'.repeat(MAX_DARWIN_RELEASE_LENGTH - '23.2.0-'.length)}`;
    expect(exactSuffix.length).toBe(MAX_DARWIN_RELEASE_LENGTH);
    expect(parseDarwinMajorMinor(exactSuffix)).toEqual({ major: 23, minor: 2 });
    expect(isMacOsCoreAudioSupported(exactSuffix)).toBe(true);

    // Control, BiDi, line separator, and lone surrogate characters are rejected.
    for (const bad of ['23.2.0\u2028', '23.2.0\u2029', '\ufeff23.2.0', '23.2.0\x85', '23.2.0\u200b', '23.2.0\ud800']) {
      expect(parseDarwinMajorMinor(bad)).toBeNull();
      expect(isMacOsCoreAudioSupported(bad)).toBe(false);
    }
  });
});

describe('complete C0/C1/BiDi/lone-surrogate and APFS NFD path hygiene (#11503)', () => {
  const unsafeChars: ReadonlyArray<{ label: string; ch: string }> = [
    { label: 'NUL (C0)', ch: '\x00' },
    { label: 'US (C0)', ch: '\x1f' },
    { label: 'DEL', ch: '\x7f' },
    { label: 'PAD (C1)', ch: '\x80' },
    { label: 'NEL (C1)', ch: '\x85' },
    { label: 'CSI (C1)', ch: '\x9b' },
    { label: 'APC (C1)', ch: '\x9f' },
    { label: 'LS', ch: '\u2028' },
    { label: 'PS', ch: '\u2029' },
    { label: 'ZWSP (Cf)', ch: '\u200b' },
    { label: 'RLO (Cf)', ch: '\u202e' },
    { label: 'LRI (Cf)', ch: '\u2066' },
    { label: 'ALM (Cf)', ch: '\u061c' },
    { label: 'SHY (Cf)', ch: '\u00ad' },
    { label: 'BOM (Cf)', ch: '\ufeff' },
    { label: 'lone high surrogate (Cs)', ch: '\ud800' },
    { label: 'lone low surrogate (Cs)', ch: '\udc00' },
    { label: 'reversed surrogates (Cs)', ch: '\udc00\ud800' },
  ];

  it('rejects C0/C1/BiDi/line-sep/lone-surrogate and overlong resourcesPath while normalizing APFS NFD safely', () => {
    const existsCalls: string[] = [];
    const trackingExists = (p: string) => {
      existsCalls.push(p);
      return true;
    };

    for (const { ch } of unsafeChars) {
      expect(
        resolveMacHelperPath({
          platform: 'darwin',
          isPackaged: true,
          resourcesPath: `/Applications/Ludy${ch}.app/Contents/Resources`,
          exists: trackingExists,
        }),
      ).toBeNull();
      expect(
        resolveMacHelperPath({
          platform: 'darwin',
          isPackaged: true,
          resourcesPath: `/Applications/Ludy.app/Contents/Resources${ch}`,
          exists: trackingExists,
        }),
      ).toBeNull();
    }

    // Overlong packaged resourcesPath fails closed without calling exists.
    expect(
      resolveMacHelperPath({
        platform: 'darwin',
        isPackaged: true,
        resourcesPath: `/Applications/${'a'.repeat(MAX_MAC_PATH_LENGTH)}/Contents/Resources`,
        exists: trackingExists,
      }),
    ).toBeNull();
    expect(existsCalls).toEqual([]);

    // APFS NFD path normalizes to NFC cleanly while preserving traversal and leading-slash checks.
    const nfdResources = '/Users/Nguy\u0065\u0302\u0303n/Ludy.app/Contents/Resources';
    const nfcResources = '/Users/Nguy\u1ec5n/Ludy.app/Contents/Resources';
    const expectedPackaged = join(nfcResources, 'app.asar.unpacked', 'bin', 'ludy-coreaudio-tap');
    expect(
      resolveMacHelperPath({
        platform: 'darwin',
        isPackaged: true,
        resourcesPath: nfdResources,
        exists: (p) => p === expectedPackaged,
      }),
    ).toBe(expectedPackaged);

    // NFD paths with traversal or missing leading slash remain rejected.
    expect(
      resolveMacHelperPath({
        platform: 'darwin',
        isPackaged: true,
        resourcesPath: '/Users/Nguy\u0065\u0302\u0303n/../evil/Resources',
        exists: trackingExists,
      }),
    ).toBeNull();
    expect(
      resolveMacHelperPath({
        platform: 'darwin',
        isPackaged: true,
        resourcesPath: 'Users/Nguy\u0065\u0302\u0303n/Ludy.app/Contents/Resources',
        exists: trackingExists,
      }),
    ).toBeNull();

    // Valid surrogate pair (non-lone emoji) in folder name is preserved cleanly.
    const emojiResources = '/Users/\uD83D\uDE00/Ludy.app/Contents/Resources';
    const expectedEmojiPackaged = join(emojiResources, 'app.asar.unpacked', 'bin', 'ludy-coreaudio-tap');
    expect(
      resolveMacHelperPath({
        platform: 'darwin',
        isPackaged: true,
        resourcesPath: emojiResources,
        exists: (p) => p === expectedEmojiPackaged,
      }),
    ).toBe(expectedEmojiPackaged);

    expect(MAC_AUDIO_CAPTURE_SETTINGS_URL).toBe(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_AudioCapture',
    );
  });

  it('rejects C0/C1/BiDi/line-sep/lone-surrogate in process comm and normalizes APFS NFD without weakening bundle or exclusion checks', () => {
    for (const { ch } of unsafeChars) {
      expect(classifyMacMeetingProcess(101, `/Applications/Zalo${ch}.app/Contents/MacOS/Zalo`)).toBeNull();
      expect(classifyMacMeetingProcess(101, `/Applications/Zalo.app/Contents/MacOS/Zalo${ch}`)).toBeNull();
      expect(selectMacMeetingApps(`  101 /Applications/Zalo.app/Contents/MacOS/Zalo${ch}`)).toEqual([]);
    }

    // ZWSP smuggling inside excluded /Contents/Frameworks/ segment is blocked.
    expect(
      classifyMacMeetingProcess(102, '/Applications/Zalo.app/Contents/Frame\u200bworks/Zalo.app/Contents/MacOS/Zalo'),
    ).toBeNull();

    // Unicode line separator smuggling inside psOutput cannot split or pass a poisoned line.
    expect(
      selectMacMeetingApps(
        '  101 /Applications/Zalo.app/Contents/MacOS/Zalo\u2028  102 /Applications/Slack.app/Contents/MacOS/Slack',
      ),
    ).toEqual([]);

    // APFS NFD user/folder paths still detect Zoom/Teams/Zalo/Slack and prefer real .app/Contents/MacOS/ bundles.
    const nfdPs = [
      '  100 /tmp/zalo',
      '  101 /Users/Nguy\u0065\u0302\u0303n/Applications/Zalo.app/Contents/Frameworks/Zalo.app/Contents/MacOS/Zalo',
      '  102 /Users/Nguy\u0065\u0302\u0303n/Applications/Zalo.app/Contents/MacOS/Zalo',
      '  201 /Users/Nguy\u0065\u0302\u0303n/Applications/Microsoft Teams.app/Contents/MacOS/MSTeams',
      '  301 /Users/Nguy\u0065\u0302\u0303n/Applications/zoom.us.app/Contents/MacOS/zoom.us',
      '  401 /Users/Nguy\u0065\u0302\u0303n/Applications/Slack.app/Contents/MacOS/Slack',
    ].join('\n');
    expect(selectMacMeetingApps(nfdPs)).toEqual([
      { hwnd: 'mac:102', pid: 102, client: 'zalo', appName: 'Zalo', title: 'Zalo' },
      { hwnd: 'mac:201', pid: 201, client: 'teams', appName: 'Microsoft Teams', title: 'Microsoft Teams' },
      { hwnd: 'mac:301', pid: 301, client: 'zoom', appName: 'Zoom', title: 'Zoom' },
      { hwnd: 'mac:401', pid: 401, client: 'slack', appName: 'Slack', title: 'Slack' },
    ]);

    // NFD bundle path with '..' traversal is never treated as a preferred .app bundle executable.
    const traversalNfdPs = [
      '  110 /Users/Nguy\u0065\u0302\u0303n/../Zalo.app/Contents/MacOS/Zalo',
      '  111 /Users/Nguy\u0065\u0302\u0303n/Applications/Zalo.app/Contents/MacOS/Zalo',
    ].join('\n');
    expect(selectMacMeetingApps(traversalNfdPs)).toEqual([
      { hwnd: 'mac:111', pid: 111, client: 'zalo', appName: 'Zalo', title: 'Zalo' },
    ]);
  });
});
