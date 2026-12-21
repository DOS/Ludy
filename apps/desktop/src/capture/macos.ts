// SPDX-License-Identifier: AGPL-3.0-only
// macOS Core Audio loopback support check & meeting app detection (ADR-0055 slice 3c, #4701):
// gates system-audio loopback cleanly to macOS 14.2+ (Darwin >= 23.2) and detects running Zoom,
// Microsoft Teams, Zalo, and Slack processes via `ps -axo pid=,comm=` with zero shell and zero Accessibility prompt.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { MeetingClientKind, OfferedWindow } from './windows.ts';

const execFileAsync = promisify(execFile);

// Electron Core Audio system-audio loopback and Process Tap require macOS 14.2+ (Darwin kernel 23.2+).
export const MIN_DARWIN_MAJOR = 23;
export const MIN_DARWIN_MINOR = 2;

// Hardcoded macOS System Settings deep links for audio privacy permissions (never user-supplied).
export const MAC_AUDIO_CAPTURE_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_AudioCapture';
export const MAC_MICROPHONE_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone';

export type MacPrivacySettingsTarget = 'microphone' | 'audio-capture';
export type MacMicAccessStatus = 'granted' | 'denied' | 'restricted' | 'not-determined' | 'unknown';

const MAC_PRIVACY_SETTINGS_URLS: Readonly<Record<MacPrivacySettingsTarget, string>> = {
  microphone: MAC_MICROPHONE_SETTINGS_URL,
  'audio-capture': MAC_AUDIO_CAPTURE_SETTINGS_URL,
};

/** Maps a strictly allowlisted macOS privacy target to its hardcoded System Settings URL, or null. */
export function macPrivacySettingsUrl(target: unknown): string | null {
  if (typeof target !== 'string' || !Object.hasOwn(MAC_PRIVACY_SETTINGS_URLS, target)) return null;
  return MAC_PRIVACY_SETTINGS_URLS[target as MacPrivacySettingsTarget];
}

/** Normalizes Electron's systemPreferences.getMediaAccessStatus('microphone') string to a known union. */
export function normalizeMacMicAccessStatus(raw: string): MacMicAccessStatus {
  switch (raw) {
    case 'granted':
    case 'denied':
    case 'restricted':
    case 'not-determined':
      return raw;
    default:
      return 'unknown';
  }
}

const MAX_INT32 = 2_147_483_647;
export const MAX_MAC_PID = MAX_INT32;

const DARWIN_RELEASE_RE = /^(\d+)\.(\d+)(?:\.\d+)*(?:-[0-9A-Za-z_]+(?:[.-][0-9A-Za-z_]+)*)?$/;

const EXCLUDED_MAC_BUNDLE_SEGMENTS = [
  '/contents/frameworks/',
  '/contents/helpers/',
  '/contents/xpcservices/',
  '/contents/plugins/',
  '/contents/library/loginitems/',
] as const;

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function sanitizePackagedResourcesPath(value: unknown): string | null {
  if (typeof value !== 'string' || hasAsciiControlChar(value)) return null;
  const trimmed = value.trim();
  if (!trimmed || !isAbsolute(trimmed) || !trimmed.startsWith('/')) return null;
  const segments = sep === '/' ? trimmed.split('/') : trimmed.split(/[\\/]/);
  if (segments.includes('..')) return null;
  return trimmed;
}

function safeExists(checkExists: (path: string) => boolean, candidatePath: string): boolean {
  try {
    return Boolean(checkExists(candidatePath));
  } catch {
    return false;
  }
}

export function resolveMacHelperPath(
  options: {
    isPackaged?: boolean;
    resourcesPath?: string;
    platform?: NodeJS.Platform;
    arch?: string;
    exists?: (path: string) => boolean;
  } = {},
): string | null {
  const opts = options !== null && typeof options === 'object' ? options : {};
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  if (platform !== 'darwin') return null;
  if (opts.exists !== undefined && typeof opts.exists !== 'function') return null;
  const checkExists = opts.exists ?? existsSync;
  // Packaged builds fail closed: only trust the signed unpacked binary inside Resources/app.asar.unpacked/bin/.
  if (opts.isPackaged) {
    const resourcesPath = sanitizePackagedResourcesPath(opts.resourcesPath);
    if (!resourcesPath) return null;
    const packagedPath = join(resourcesPath, 'app.asar.unpacked', 'bin', 'ludy-coreaudio-tap');
    return safeExists(checkExists, packagedPath) ? packagedPath : null;
  }
  const arch = typeof opts.arch === 'string' ? opts.arch : process.arch;
  const validArch = arch === 'arm64' || arch === 'x64' ? arch : null;
  const candidates = [
    fileURLToPath(new URL('../../bin/ludy-coreaudio-tap', import.meta.url)),
    ...(validArch ? [fileURLToPath(new URL(`../../out/native/darwin-${validArch}/ludy-coreaudio-tap`, import.meta.url))] : []),
    fileURLToPath(new URL('../../out/native/ludy-coreaudio-tap', import.meta.url)),
  ];
  for (const path of candidates) {
    if (safeExists(checkExists, path)) return path;
  }
  return null;
}

export interface DarwinVersion {
  major: number;
  minor: number;
}

export function parseDarwinMajorMinor(release: string): DarwinVersion | null {
  if (typeof release !== 'string') return null;
  const match = DARWIN_RELEASE_RE.exec(release.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (
    !Number.isInteger(major) ||
    !Number.isInteger(minor) ||
    major < 0 ||
    minor < 0 ||
    major > MAX_INT32 ||
    minor > MAX_INT32
  ) {
    return null;
  }
  return { major, minor };
}

export function isMacOsCoreAudioSupported(release: string): boolean {
  const parsed = parseDarwinMajorMinor(release);
  if (!parsed) return false;
  return parsed.major > MIN_DARWIN_MAJOR || (parsed.major === MIN_DARWIN_MAJOR && parsed.minor >= MIN_DARWIN_MINOR);
}

const MAC_MEETING_APPS = new Map<string, { client: MeetingClientKind; appName: string }>([
  ['zoom.us', { client: 'zoom', appName: 'Zoom' }],
  ['msteams', { client: 'teams', appName: 'Microsoft Teams' }],
  ['microsoft teams', { client: 'teams', appName: 'Microsoft Teams' }],
  ['microsoft teams (work or school)', { client: 'teams', appName: 'Microsoft Teams' }],
  ['teams', { client: 'teams', appName: 'Microsoft Teams' }],
  ['zalo', { client: 'zalo', appName: 'Zalo' }],
  ['slack', { client: 'slack', appName: 'Slack' }],
]);

function isMacAppBundleExecutable(comm: string): boolean {
  const lower = comm.trim().toLowerCase();
  if (!lower.startsWith('/')) return false;
  const marker = '.app/contents/macos/';
  const markerIdx = lower.lastIndexOf(marker);
  if (markerIdx <= 0) return false;
  const bundleStart = lower.lastIndexOf('/', markerIdx) + 1;
  const bundleName = lower.slice(bundleStart, markerIdx);
  if (!bundleName || bundleName === '.' || bundleName === '..') return false;
  const exePart = lower.slice(markerIdx + marker.length);
  if (!exePart || exePart.includes('/')) return false;
  if (lower.split('/').includes('..')) return false;
  return true;
}

export function classifyMacMeetingProcess(pid: number, comm: string): OfferedWindow | null {
  if (!Number.isInteger(pid) || pid <= 0 || pid > MAX_MAC_PID) return null;
  if (typeof comm !== 'string' || hasAsciiControlChar(comm)) return null;
  const trimmed = comm.trim();
  if (!trimmed) return null;
  const normalizedLower = trimmed.toLowerCase();
  if (EXCLUDED_MAC_BUNDLE_SEGMENTS.some((segment) => normalizedLower.includes(segment))) {
    return null;
  }
  const lastSlash = normalizedLower.lastIndexOf('/');
  const basename = lastSlash >= 0 ? normalizedLower.slice(lastSlash + 1) : normalizedLower;
  const match = MAC_MEETING_APPS.get(basename);
  if (!match) return null;
  return {
    hwnd: `mac:${pid}`,
    pid,
    client: match.client,
    appName: match.appName,
    title: match.appName,
  };
}

export const DEFAULT_MAC_PS_TIMEOUT_MS = 3000;
export const DEFAULT_MAC_PS_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
export const MAX_MAC_PS_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_MAC_PS_TIMEOUT_MS = MAX_INT32;

export type ExecPs = (file: string, args: readonly string[]) => Promise<{ stdout: string }>;

type ExecFilePsImpl = (
  file: string,
  args: readonly string[],
  options: { encoding: 'utf8'; timeout: number; maxBuffer: number },
) => Promise<{ stdout: string }>;

export function createExecPs(
  options: {
    execFileImpl?: ExecFilePsImpl;
    platform?: NodeJS.Platform;
    timeoutMs?: number;
    maxBufferBytes?: number;
  } = {},
): ExecPs {
  const opts = options !== null && typeof options === 'object' ? options : {};
  const execFileImpl: ExecFilePsImpl =
    typeof opts.execFileImpl === 'function' ? opts.execFileImpl : (file, args, execOpts) => execFileAsync(file, args, execOpts);
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const timeout =
    typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && Math.floor(opts.timeoutMs) > 0
      ? Math.min(Math.floor(opts.timeoutMs), MAX_MAC_PS_TIMEOUT_MS)
      : DEFAULT_MAC_PS_TIMEOUT_MS;
  const maxBuffer =
    typeof opts.maxBufferBytes === 'number' && Number.isFinite(opts.maxBufferBytes) && Math.floor(opts.maxBufferBytes) > 0
      ? Math.min(Math.floor(opts.maxBufferBytes), MAX_MAC_PS_MAX_BUFFER_BYTES)
      : DEFAULT_MAC_PS_MAX_BUFFER_BYTES;

  return (file, args) => {
    const resolvedFile = platform === 'darwin' && file === 'ps' ? '/bin/ps' : file;
    return execFileImpl(resolvedFile, args, { encoding: 'utf8', timeout, maxBuffer });
  };
}

const defaultExecPs: ExecPs = createExecPs();

export function selectMacMeetingApps(psOutput: string): OfferedWindow[] {
  if (typeof psOutput !== 'string') return [];
  const seenPids = new Set<number>();
  const byClient = new Map<MeetingClientKind, { index: number; isBundle: boolean }>();
  const out: OfferedWindow[] = [];
  for (const rawLine of psOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const comm = match[2] ?? '';
    const app = classifyMacMeetingProcess(pid, comm);
    if (!app || seenPids.has(app.pid)) continue;
    const isBundle = isMacAppBundleExecutable(comm);
    const existing = byClient.get(app.client);
    if (existing) {
      if (!existing.isBundle && isBundle) {
        out[existing.index] = app;
        existing.isBundle = true;
        seenPids.add(app.pid);
      }
      continue;
    }
    seenPids.add(app.pid);
    byClient.set(app.client, { index: out.length, isBundle });
    out.push(app);
  }
  return out;
}

export async function listMacMeetingApps(
  options: { execPs?: ExecPs; platform?: NodeJS.Platform } = {},
): Promise<OfferedWindow[]> {
  const opts = options !== null && typeof options === 'object' ? options : {};
  if (opts.execPs !== undefined && typeof opts.execPs !== 'function') return [];
  const hasInjectedExecPs = typeof opts.execPs === 'function';
  if (!hasInjectedExecPs) {
    const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
    if (platform !== 'darwin') return [];
  }
  const execPs = hasInjectedExecPs ? opts.execPs! : defaultExecPs;
  try {
    const result = await execPs('ps', ['-axo', 'pid=,comm=']);
    if (!result || typeof result.stdout !== 'string') return [];
    return selectMacMeetingApps(result.stdout);
  } catch {
    return [];
  }
}
