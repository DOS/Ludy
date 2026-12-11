// SPDX-License-Identifier: AGPL-3.0-only
// Compiles the zero-dependency macOS 14.2+ Core Audio Process Tap helper
// (native/ludy-coreaudio-tap.mm -> out/native/darwin-<arch>/ludy-coreaudio-tap)
// for arm64 and x64 using Apple clang++. Skips cleanly on non-darwin hosts unless --require-darwin is set.
//   node scripts/build-native-mac.mjs [--arch arm64|x64|all] [--require-darwin]
import { spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { chmod, mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainEntry } from './build-native.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
export const MAC_NATIVE_SOURCE = join(root, 'native', 'ludy-coreaudio-tap.mm');
export const MAC_NATIVE_OUT_ROOT = join(root, 'out', 'native');
export const MAC_NATIVE_BINARY_NAME = 'ludy-coreaudio-tap';
export const SUPPORTED_MAC_NATIVE_ARCHES = ['arm64', 'x64'];

const CLANG_ARCH_BY_NODE_ARCH = {
  arm64: 'arm64',
  x64: 'x86_64',
};

// Little-endian 64-bit Mach-O header magic (MH_MAGIC_64) and CPU types.
const MH_MAGIC_64_LE = 0xfeedfacf;
const CPU_TYPE_X86_64 = 0x01000007;
const CPU_TYPE_ARM64 = 0x0100000c;

const EXPECTED_CPU_TYPE_BY_ARCH = {
  arm64: CPU_TYPE_ARM64,
  x64: CPU_TYPE_X86_64,
};

const UNSAFE_PATH_CHARS = /[\0\r\n]/;

export function assertSafeClangPath(label, value) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`Invalid ${label}: expected non-empty path`);
  }
  if (value.startsWith('-')) {
    throw new Error(`Refused ${label}: path must not start with '-'`);
  }
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new Error(`Refused ${label}: contains control characters`);
    }
  }
  if (UNSAFE_PATH_CHARS.test(value)) {
    throw new Error(`Refused ${label}: contains unsafe characters`);
  }
  return value;
}

export function macNativeOutputPath(arch, outRoot = MAC_NATIVE_OUT_ROOT) {
  if (!SUPPORTED_MAC_NATIVE_ARCHES.includes(arch)) {
    throw new Error(`Unsupported macOS native architecture: ${String(arch)}`);
  }
  return join(outRoot, `darwin-${arch}`, MAC_NATIVE_BINARY_NAME);
}

export function formatClangArgs({ arch, srcPath = MAC_NATIVE_SOURCE, outBin }) {
  const clangArch = CLANG_ARCH_BY_NODE_ARCH[arch];
  if (!clangArch) {
    throw new Error(`Unsupported macOS native architecture: ${String(arch)}`);
  }
  assertSafeClangPath('clang++ source path', srcPath);
  const resolvedOut = outBin ?? macNativeOutputPath(arch);
  assertSafeClangPath('clang++ output path', resolvedOut);
  return [
    '-arch',
    clangArch,
    '-mmacosx-version-min=14.2',
    '-std=c++17',
    '-fobjc-arc',
    '-O2',
    '-Wall',
    '-Wextra',
    '-Werror',
    '-fstack-protector-strong',
    srcPath,
    '-framework',
    'CoreAudio',
    '-framework',
    'AudioToolbox',
    '-framework',
    'Foundation',
    '-o',
    resolvedOut,
  ];
}

export function verifyMachOBinary(binPath, expectedArch) {
  const expectedCpu = EXPECTED_CPU_TYPE_BY_ARCH[expectedArch];
  if (expectedCpu === undefined) {
    throw new Error(`Unsupported macOS architecture for Mach-O verification: ${String(expectedArch)}`);
  }
  if (!existsSync(binPath)) {
    throw new Error(`Expected macOS native helper at ${binPath}`);
  }
  const stat = statSync(binPath);
  if (!stat.isFile() || stat.size < 32) {
    throw new Error(`macOS native helper is not a valid non-empty file: ${binPath}`);
  }
  const header = Buffer.alloc(8);
  const fd = openSync(binPath, 'r');
  let bytesRead = 0;
  try {
    bytesRead = readSync(fd, header, 0, 8, 0);
  } finally {
    closeSync(fd);
  }
  if (bytesRead < 8) {
    throw new Error(`macOS native helper header is truncated: ${binPath}`);
  }
  const magic = header.readUInt32LE(0);
  if (magic !== MH_MAGIC_64_LE) {
    throw new Error(`macOS native helper is not a 64-bit little-endian Mach-O binary (magic 0x${magic.toString(16)}): ${binPath}`);
  }
  const cpuType = header.readUInt32LE(4);
  if (cpuType !== expectedCpu) {
    throw new Error(
      `macOS native helper architecture mismatch for ${expectedArch} (got cputype 0x${cpuType.toString(16)}, expected 0x${expectedCpu.toString(16)}): ${binPath}`,
    );
  }
}

export function parseBuildNativeMacArgs(argv = process.argv.slice(2)) {
  let archArg;
  let requireDarwin = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--require-darwin') {
      requireDarwin = true;
    } else if (arg === '--arch') {
      if (archArg !== undefined) throw new Error('--arch specified multiple times');
      const next = argv[++i];
      if (next !== 'arm64' && next !== 'x64' && next !== 'all') {
        throw new Error('--arch must be arm64, x64, or all');
      }
      archArg = next;
    } else {
      throw new Error(`Unknown argument for build-native-mac.mjs: ${arg}`);
    }
  }
  const arches = archArg === undefined || archArg === 'all' ? [...SUPPORTED_MAC_NATIVE_ARCHES] : [archArg];
  return { arches, requireDarwin };
}

export async function buildNativeMac({
  arches = [...SUPPORTED_MAC_NATIVE_ARCHES],
  requireDarwin = false,
  platform = process.platform,
  runSpawn = spawnSync,
  mkdirImpl = mkdir,
  rmImpl = rm,
  chmodImpl = chmod,
  verifyImpl = verifyMachOBinary,
  srcPath = MAC_NATIVE_SOURCE,
  outRoot = MAC_NATIVE_OUT_ROOT,
} = {}) {
  if (platform !== 'darwin') {
    if (requireDarwin) {
      throw new Error('build-native-mac.mjs requires darwin to compile ludy-coreaudio-tap');
    }
    return { compiled: false, skipped: true, outputs: {} };
  }
  if (!Array.isArray(arches) || arches.length === 0) {
    throw new Error('buildNativeMac requires at least one target architecture');
  }

  const outputs = {};
  for (const arch of arches) {
    const outBin = macNativeOutputPath(arch, outRoot);
    const archDir = dirname(outBin);
    await rmImpl(archDir, { recursive: true, force: true });
    await mkdirImpl(archDir, { recursive: true });
    const args = formatClangArgs({ arch, srcPath, outBin });
    const res = runSpawn('clang++', args, { stdio: 'inherit' });
    if (res.status !== 0) {
      const detail = res.status === null && res.error ? res.error.message : `exit ${String(res.status)}`;
      throw new Error(`clang++ failed compiling ${srcPath} for ${arch} (${detail})`);
    }
    await chmodImpl(outBin, 0o755);
    verifyImpl(outBin, arch);
    outputs[arch] = outBin;
  }
  return { compiled: true, skipped: false, outputs };
}

if (isMainEntry(process.argv[1], fileURLToPath(import.meta.url))) {
  const { arches, requireDarwin } = parseBuildNativeMacArgs();
  const result = await buildNativeMac({ arches, requireDarwin });
  if (result.skipped) {
    console.log(`skipped macOS Core Audio tap helper build on ${process.platform} (darwin only)`);
  } else {
    for (const [arch, path] of Object.entries(result.outputs)) {
      console.log(`built macOS Core Audio tap helper (${arch}): ${path}`);
    }
  }
}
