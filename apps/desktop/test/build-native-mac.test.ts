// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for macOS Core Audio Process Tap native helper compilation and Mach-O verification (#8094).
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertSafeClangPath,
  buildNativeMac,
  formatClangArgs,
  macNativeOutputPath,
  parseBuildNativeMacArgs,
  verifyMachOBinary,
} from '../scripts/build-native-mac.mjs';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeMachOBytes(arch: 'arm64' | 'x64'): Buffer {
  const buf = Buffer.alloc(64);
  // Little-endian MH_MAGIC_64 (0xfeedfacf)
  buf.writeUInt32LE(0xfeedfacf, 0);
  // CPU_TYPE_ARM64 (0x0100000c) or CPU_TYPE_X86_64 (0x01000007)
  buf.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007, 4);
  return buf;
}

describe('build-native-mac.mjs', () => {
  it('parses CLI flags cleanly and rejects malformed or duplicate options', () => {
    expect(parseBuildNativeMacArgs([])).toEqual({ arches: ['arm64', 'x64'], requireDarwin: false });
    expect(parseBuildNativeMacArgs(['--arch', 'arm64', '--require-darwin'])).toEqual({ arches: ['arm64'], requireDarwin: true });
    expect(parseBuildNativeMacArgs(['--arch', 'x64'])).toEqual({ arches: ['x64'], requireDarwin: false });
    expect(parseBuildNativeMacArgs(['--arch', 'all'])).toEqual({ arches: ['arm64', 'x64'], requireDarwin: false });
    expect(() => parseBuildNativeMacArgs(['--arch', 'ia32'])).toThrow(/arm64, x64, or all/);
    expect(() => parseBuildNativeMacArgs(['--arch', 'arm64', '--arch', 'x64'])).toThrow(/multiple times/);
    expect(() => parseBuildNativeMacArgs(['--unknown'])).toThrow(/Unknown argument/);
  });

  it('validates clang paths and builds hardened arm64/x86_64 clang++ arguments', () => {
    expect(assertSafeClangPath('src', '/Users/dev/Ludy/native/ludy-coreaudio-tap.mm')).toBe(
      '/Users/dev/Ludy/native/ludy-coreaudio-tap.mm',
    );
    expect(() => assertSafeClangPath('src', '')).toThrow(/non-empty/);
    expect(() => assertSafeClangPath('src', '-Wl,evil')).toThrow(/must not start with '-'/);
    expect(() => assertSafeClangPath('src', '/tmp/bad\npath')).toThrow(/control characters/);
    expect(() => assertSafeClangPath('src', '/tmp/bad\0path')).toThrow(/control characters/);

    const armArgs = formatClangArgs({
      arch: 'arm64',
      srcPath: '/tmp/ludy-coreaudio-tap.mm',
      outBin: '/tmp/out/darwin-arm64/ludy-coreaudio-tap',
    });
    expect(armArgs).toContain('-arch');
    expect(armArgs[armArgs.indexOf('-arch') + 1]).toBe('arm64');
    expect(armArgs).toContain('-mmacosx-version-min=14.2');
    expect(armArgs).toContain('-std=c++17');
    expect(armArgs).toContain('-fobjc-arc');
    expect(armArgs).toContain('-Werror');
    expect(armArgs).toContain('-fstack-protector-strong');
    expect(armArgs).toContain('CoreAudio');
    expect(armArgs).toContain('AudioToolbox');
    expect(armArgs).toContain('Foundation');

    const x64Args = formatClangArgs({
      arch: 'x64',
      srcPath: '/tmp/ludy-coreaudio-tap.mm',
      outBin: '/tmp/out/darwin-x64/ludy-coreaudio-tap',
    });
    expect(x64Args[x64Args.indexOf('-arch') + 1]).toBe('x86_64');
  });

  it('verifies 64-bit Mach-O magic and architecture strictly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ludy-macho-'));
    tempDirs.push(dir);
    const armBin = join(dir, 'tap-arm64');
    const x64Bin = join(dir, 'tap-x64');
    const bogusBin = join(dir, 'bogus');
    const shortBin = join(dir, 'short');
    writeFileSync(armBin, makeMachOBytes('arm64'));
    writeFileSync(x64Bin, makeMachOBytes('x64'));
    writeFileSync(bogusBin, Buffer.from('MZ'.padEnd(64, '0')));
    writeFileSync(shortBin, Buffer.from([1, 2, 3]));

    expect(() => verifyMachOBinary(armBin, 'arm64')).not.toThrow();
    expect(() => verifyMachOBinary(x64Bin, 'x64')).not.toThrow();
    expect(() => verifyMachOBinary(armBin, 'x64')).toThrow(/architecture mismatch/);
    expect(() => verifyMachOBinary(x64Bin, 'arm64')).toThrow(/architecture mismatch/);
    expect(() => verifyMachOBinary(bogusBin, 'arm64')).toThrow(/Mach-O/);
    expect(() => verifyMachOBinary(shortBin, 'arm64')).toThrow(/non-empty file/);
    expect(() => verifyMachOBinary(join(dir, 'missing'), 'arm64')).toThrow(/Expected macOS native helper/);
  });

  it('skips cleanly on non-darwin unless --require-darwin is set, and compiles + chmods on darwin', async () => {
    const skipped = await buildNativeMac({ platform: 'linux', requireDarwin: false });
    expect(skipped).toEqual({ compiled: false, skipped: true, outputs: {} });

    await expect(buildNativeMac({ platform: 'win32', requireDarwin: true })).rejects.toThrow(/requires darwin/);

    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const chmods: Array<{ path: string; mode: number }> = [];
    const verified: Array<{ path: string; arch: string }> = [];
    const outRoot = '/tmp/ludy-native-out';

    const built = await buildNativeMac({
      platform: 'darwin',
      arches: ['arm64', 'x64'],
      srcPath: '/tmp/ludy-coreaudio-tap.mm',
      outRoot,
      mkdirImpl: async () => undefined,
      rmImpl: async () => undefined,
      runSpawn: (file, args) => {
        calls.push({ file, args });
        return { status: 0, error: undefined };
      },
      chmodImpl: async (path, mode) => {
        chmods.push({ path, mode });
      },
      verifyImpl: (path, arch) => {
        verified.push({ path, arch });
      },
    });

    expect(built).toEqual({
      compiled: true,
      skipped: false,
      outputs: {
        arm64: macNativeOutputPath('arm64', outRoot),
        x64: macNativeOutputPath('x64', outRoot),
      },
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.file).toBe('clang++');
    expect(calls[0]?.args).toContain('arm64');
    expect(calls[1]?.args).toContain('x86_64');
    expect(chmods).toEqual([
      { path: macNativeOutputPath('arm64', outRoot), mode: 0o755 },
      { path: macNativeOutputPath('x64', outRoot), mode: 0o755 },
    ]);
    expect(verified).toEqual([
      { path: macNativeOutputPath('arm64', outRoot), arch: 'arm64' },
      { path: macNativeOutputPath('x64', outRoot), arch: 'x64' },
    ]);

    await expect(
      buildNativeMac({
        platform: 'darwin',
        arches: ['arm64'],
        mkdirImpl: async () => undefined,
        rmImpl: async () => undefined,
        runSpawn: () => ({ status: 1, error: undefined }),
      }),
    ).rejects.toThrow(/clang\+\+ failed/);
  });
});
