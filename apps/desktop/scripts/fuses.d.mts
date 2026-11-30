// SPDX-License-Identifier: AGPL-3.0-only
// Type declarations for apps/desktop/scripts/fuses.mjs for TypeScript tests.
import type { FuseConfig, FuseState, FuseV1Options, FuseVersion } from '@electron/fuses';

export const DESKTOP_FUSE_CONFIG: {
  readonly version: FuseVersion.V1;
  readonly [FuseV1Options.RunAsNode]: false;
  readonly [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false;
  readonly [FuseV1Options.EnableNodeCliInspectArguments]: false;
  readonly [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true;
  readonly [FuseV1Options.OnlyLoadAppFromAsar]: true;
  readonly [FuseV1Options.GrantFileProtocolExtraPrivileges]: false;
};

export const EXPECTED_DESKTOP_FUSES: ReadonlyArray<{
  readonly name: string;
  readonly option: FuseV1Options;
  readonly state: FuseState;
}>;

export function resolveExtractedElectronTarget(buildPath: string, platform: string): string;

export function flipDesktopFuses(
  targetPath: string,
  options?: {
    platform?: string;
    hostPlatform?: string;
    flip?: (pathToElectron: string, fuseConfig: FuseConfig) => Promise<number>;
  },
): Promise<number>;

export function buildDesktopFusesAfterExtract(options?: {
  hostPlatform?: string;
  flip?: (pathToElectron: string, fuseConfig: FuseConfig) => Promise<number>;
}): Array<(opts: { buildPath: string; platform: string }) => Promise<void>>;

export function verifyDesktopFuses(
  targetPath: string,
  options?: {
    readWire?: (pathToElectron: string) => Promise<FuseConfig<FuseState>>;
  },
): Promise<FuseConfig<FuseState>>;
