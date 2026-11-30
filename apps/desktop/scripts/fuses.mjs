// SPDX-License-Identifier: AGPL-3.0-only
// Electron security fuses for Ludy Desktop (#4586, #5588): flips RunAsNode, NODE_OPTIONS, Node CLI inspect arguments, and
// GrantFileProtocolExtraPrivileges off, and enables OnlyLoadAppFromAsar and embedded ASAR integrity validation during @electron/packager extraction before signing.
import { join } from 'node:path';
import { FuseState, FuseV1Options, FuseVersion, flipFuses, getCurrentFuseWire } from '@electron/fuses';

export const DESKTOP_FUSE_CONFIG = Object.freeze({
  version: FuseVersion.V1,
  [FuseV1Options.RunAsNode]: false,
  [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
  [FuseV1Options.EnableNodeCliInspectArguments]: false,
  [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
  [FuseV1Options.OnlyLoadAppFromAsar]: true,
  [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
});

export const EXPECTED_DESKTOP_FUSES = Object.freeze([
  { name: 'RunAsNode', option: FuseV1Options.RunAsNode, state: FuseState.DISABLE },
  {
    name: 'EnableNodeOptionsEnvironmentVariable',
    option: FuseV1Options.EnableNodeOptionsEnvironmentVariable,
    state: FuseState.DISABLE,
  },
  { name: 'EnableNodeCliInspectArguments', option: FuseV1Options.EnableNodeCliInspectArguments, state: FuseState.DISABLE },
  { name: 'EnableEmbeddedAsarIntegrityValidation', option: FuseV1Options.EnableEmbeddedAsarIntegrityValidation, state: FuseState.ENABLE },
  { name: 'OnlyLoadAppFromAsar', option: FuseV1Options.OnlyLoadAppFromAsar, state: FuseState.ENABLE },
  { name: 'GrantFileProtocolExtraPrivileges', option: FuseV1Options.GrantFileProtocolExtraPrivileges, state: FuseState.DISABLE },
]);

export function resolveExtractedElectronTarget(buildPath, platform) {
  if (platform === 'win32') return join(buildPath, 'electron.exe');
  if (platform === 'darwin') return join(buildPath, 'Electron.app');
  throw new Error(`Unsupported platform for Electron fuses: ${String(platform)}`);
}

export async function flipDesktopFuses(
  targetPath,
  { platform = process.platform, hostPlatform = process.platform, flip = flipFuses } = {},
) {
  const sentinels = await flip(targetPath, {
    ...DESKTOP_FUSE_CONFIG,
    // Re-sealing the ad-hoc signature keeps the extracted macOS template valid before packager embeds the ASAR digest and signs.
    ...(platform === 'darwin' && hostPlatform === 'darwin' ? { resetAdHocDarwinSignature: true } : {}),
  });
  if (!Number.isInteger(sentinels) || sentinels < 1) {
    throw new Error(`Expected at least one Electron fuse sentinel in ${targetPath} (found ${String(sentinels)})`);
  }
  return sentinels;
}

export function buildDesktopFusesAfterExtract(options = {}) {
  return [
    async ({ buildPath, platform }) => {
      const targetPath = resolveExtractedElectronTarget(buildPath, platform);
      await flipDesktopFuses(targetPath, { ...options, platform });
    },
  ];
}

export async function verifyDesktopFuses(targetPath, { readWire = getCurrentFuseWire } = {}) {
  const wire = await readWire(targetPath);
  if (wire.version !== FuseVersion.V1) {
    throw new Error(`Unexpected Electron fuse wire version in ${targetPath}: ${String(wire.version)}`);
  }
  for (const expected of EXPECTED_DESKTOP_FUSES) {
    const actual = wire[expected.option];
    if (actual !== expected.state) {
      throw new Error(
        `Electron fuse ${expected.name} mismatch in ${targetPath}: expected ${String(expected.state)}, got ${String(actual)}`,
      );
    }
  }
  return wire;
}
