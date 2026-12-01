// SPDX-License-Identifier: AGPL-3.0-only
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FuseState, FuseV1Options, FuseVersion, getCurrentFuseWire } from '@electron/fuses';

// Upstream Electron fuse sentinel string from @electron/fuses (not re-exported on package root).
const FUSE_SENTINEL = 'dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DESKTOP_FUSE_CONFIG,
  buildDesktopFusesAfterExtract,
  flipDesktopFuses,
  resolveExtractedElectronTarget,
  verifyDesktopFuses,
} from '../scripts/fuses.mjs';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeSyntheticElectronBinary(dir: string): string {
  const target = join(dir, 'electron.exe');
  // Initial wire: RunAsNode=ENABLE, EnableNodeOptionsEnvironmentVariable=ENABLE, EnableNodeCliInspectArguments=ENABLE, integrity=DISABLE, OnlyLoadAppFromAsar=DISABLE, GrantFileProtocolExtraPrivileges=ENABLE.
  const initialWire = Buffer.from([
    FuseState.ENABLE,
    FuseState.DISABLE,
    FuseState.ENABLE,
    FuseState.ENABLE,
    FuseState.DISABLE,
    FuseState.DISABLE,
    FuseState.DISABLE,
    FuseState.ENABLE,
    FuseState.DISABLE,
  ]);
  const header = Buffer.from([Number(FuseVersion.V1), initialWire.length]);
  const payload = Buffer.concat([Buffer.from('MZ-stub-prefix'), Buffer.from(FUSE_SENTINEL), header, initialWire, Buffer.from('-suffix')]);
  writeFileSync(target, payload);
  return target;
}

describe('desktop Electron fuses', () => {
  it('resolves extracted Electron targets per platform and rejects unsupported platforms', () => {
    expect(resolveExtractedElectronTarget('/tmp/ext-win', 'win32')).toBe(join('/tmp/ext-win', 'electron.exe'));
    expect(resolveExtractedElectronTarget('/tmp/ext-mac', 'darwin')).toBe(join('/tmp/ext-mac', 'Electron.app'));
    expect(() => resolveExtractedElectronTarget('/tmp/ext-linux', 'linux')).toThrow(/Unsupported platform/);
  });

  it('flips RunAsNode, NODE_OPTIONS, Node inspect, and GrantFileProtocolExtraPrivileges off and ASAR integrity + OnlyLoadAppFromAsar on, then verifies cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ludy-fuses-'));
    tempDirs.push(dir);
    const exe = writeSyntheticElectronBinary(dir);

    const before = await getCurrentFuseWire(exe);
    expect(before[FuseV1Options.RunAsNode]).toBe(FuseState.ENABLE);
    expect(before[FuseV1Options.EnableNodeOptionsEnvironmentVariable]).toBe(FuseState.ENABLE);
    expect(before[FuseV1Options.EnableNodeCliInspectArguments]).toBe(FuseState.ENABLE);
    expect(before[FuseV1Options.EnableEmbeddedAsarIntegrityValidation]).toBe(FuseState.DISABLE);
    expect(before[FuseV1Options.OnlyLoadAppFromAsar]).toBe(FuseState.DISABLE);
    expect(before[FuseV1Options.GrantFileProtocolExtraPrivileges]).toBe(FuseState.ENABLE);

    const sentinels = await flipDesktopFuses(exe, { platform: 'win32', hostPlatform: 'win32' });
    expect(sentinels).toBe(1);

    const verified = await verifyDesktopFuses(exe);
    expect(verified[FuseV1Options.RunAsNode]).toBe(FuseState.DISABLE);
    expect(verified[FuseV1Options.EnableNodeOptionsEnvironmentVariable]).toBe(FuseState.DISABLE);
    expect(verified[FuseV1Options.EnableNodeCliInspectArguments]).toBe(FuseState.DISABLE);
    expect(verified[FuseV1Options.EnableEmbeddedAsarIntegrityValidation]).toBe(FuseState.ENABLE);
    expect(verified[FuseV1Options.OnlyLoadAppFromAsar]).toBe(FuseState.ENABLE);
    expect(verified[FuseV1Options.GrantFileProtocolExtraPrivileges]).toBe(FuseState.DISABLE);
  });

  it('fails closed when any expected fuse is not in its hardened state', async () => {
    const validWire = {
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: FuseState.DISABLE,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: FuseState.DISABLE,
      [FuseV1Options.EnableNodeCliInspectArguments]: FuseState.DISABLE,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: FuseState.ENABLE,
      [FuseV1Options.OnlyLoadAppFromAsar]: FuseState.ENABLE,
      [FuseV1Options.GrantFileProtocolExtraPrivileges]: FuseState.DISABLE,
    };
    await expect(verifyDesktopFuses('/tmp/app.exe', { readWire: async () => validWire })).resolves.toEqual(validWire);

    for (const [key, wrong] of [
      [FuseV1Options.RunAsNode, FuseState.ENABLE],
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable, FuseState.ENABLE],
      [FuseV1Options.EnableNodeCliInspectArguments, FuseState.ENABLE],
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation, FuseState.DISABLE],
      [FuseV1Options.OnlyLoadAppFromAsar, FuseState.DISABLE],
      [FuseV1Options.GrantFileProtocolExtraPrivileges, FuseState.ENABLE],
    ] as const) {
      await expect(
        verifyDesktopFuses('/tmp/app.exe', {
          readWire: async () => ({ ...validWire, [key]: wrong }),
        }),
      ).rejects.toThrow(/mismatch/);
    }
  });

  it('wires afterExtract with resetAdHocDarwinSignature on macOS hosts only', async () => {
    const calls: Array<{ target: string; config: unknown }> = [];
    const hooks = buildDesktopFusesAfterExtract({
      hostPlatform: 'darwin',
      flip: async (target, config) => {
        calls.push({ target, config });
        return 1;
      },
    });
    expect(hooks).toHaveLength(1);
    await hooks[0]!({ buildPath: '/tmp/mac-extract', platform: 'darwin' });
    await hooks[0]!({ buildPath: '/tmp/win-extract', platform: 'win32' });
    expect(calls).toEqual([
      { target: join('/tmp/mac-extract', 'Electron.app'), config: { ...DESKTOP_FUSE_CONFIG, resetAdHocDarwinSignature: true } },
      { target: join('/tmp/win-extract', 'electron.exe'), config: { ...DESKTOP_FUSE_CONFIG } },
    ]);
  });
});
