// SPDX-License-Identifier: AGPL-3.0-only
// Type declarations for apps/desktop/scripts/build-native-mac.mjs for TypeScript tests.

type MacNativeArch = 'arm64' | 'x64';

export function assertSafeClangPath(label: string, value: string): string;
export function macNativeOutputPath(arch: MacNativeArch, outRoot?: string): string;
export function formatClangArgs(options: { arch: MacNativeArch; srcPath?: string; outBin?: string }): string[];
export function verifyMachOBinary(binPath: string, expectedArch: MacNativeArch): void;
export function parseBuildNativeMacArgs(argv?: readonly string[]): {
  arches: MacNativeArch[];
  requireDarwin: boolean;
};
export function buildNativeMac(options?: {
  arches?: readonly MacNativeArch[];
  requireDarwin?: boolean;
  platform?: NodeJS.Platform;
  runSpawn?: (file: string, args: readonly string[], options?: unknown) => { status: number | null; error?: Error | undefined };
  mkdirImpl?: (path: string, options?: unknown) => Promise<unknown>;
  rmImpl?: (path: string, options?: unknown) => Promise<unknown>;
  chmodImpl?: (path: string, mode: number) => Promise<void>;
  verifyImpl?: (binPath: string, expectedArch: MacNativeArch) => void;
  srcPath?: string;
  outRoot?: string;
}): Promise<{
  compiled: boolean;
  skipped: boolean;
  outputs: Partial<Record<MacNativeArch, string>>;
}>;
