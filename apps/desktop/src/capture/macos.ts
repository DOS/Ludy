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
export const MAX_DARWIN_RELEASE_LENGTH = 128;
export const MAX_MAC_PATH_LENGTH = 4_096;
export const MAX_MAC_PS_LINES = 8_192;
export const MAX_MAC_PS_LINE_LENGTH = 4_096;

const DARWIN_RELEASE_RE = /^(\d+)\.(\d+)(?:\.\d+)*(?:-[0-9A-Za-z_]+(?:[.-][0-9A-Za-z_]+)*)?$/;

const EXCLUDED_MAC_BUNDLE_SEGMENTS = [
  '/contents/frameworks/',
  '/contents/helpers/',
  '/contents/xpcservices/',
  '/contents/plugins/',
  '/contents/library/loginitems/',
] as const;

// Reject C0/C1 controls (0x00..0x1f, 0x7f..0x9f), BiDi/format invisibles (\p{Cf}),
// lone UTF-16 surrogates (\p{Cs}), and Unicode line/paragraph separators (\u2028, \u2029).
const UNSAFE_MAC_UNICODE_RE = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;

type PropertyReadResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

function isOptionsRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  try {
    return !Array.isArray(value);
  } catch {
    return false;
  }
}

function readOwnPropertySafe(obj: Record<string, unknown>, key: string): PropertyReadResult {
  try {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) {
      return { ok: true, value: undefined };
    }
    return { ok: true, value: obj[key] };
  } catch {
    return { ok: false };
  }
}

function hasUnsafeMacUnicode(value: string): boolean {
  return UNSAFE_MAC_UNICODE_RE.test(value);
}

function hasParentTraversalSegment(value: string): boolean {
  const segments = sep === '/' ? value.split('/') : value.split(/[\\/]/);
  return segments.includes('..');
}

function sanitizePackagedResourcesPath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_MAC_PATH_LENGTH) return null;
  if (hasUnsafeMacUnicode(value)) return null;
  const trimmed = value.trim();
  if (!trimmed || !isAbsolute(trimmed) || !trimmed.startsWith('/') || hasParentTraversalSegment(trimmed)) {
    return null;
  }
  const normalized = trimmed.normalize('NFC');
  if (
    !normalized ||
    normalized.length > MAX_MAC_PATH_LENGTH ||
    hasUnsafeMacUnicode(normalized) ||
    !isAbsolute(normalized) ||
    !normalized.startsWith('/') ||
    hasParentTraversalSegment(normalized)
  ) {
    return null;
  }
  return normalized;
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
  if (!isOptionsRecord(options)) return null;

  const platformRead = readOwnPropertySafe(options, 'platform');
  if (!platformRead.ok) return null;
  if (platformRead.value !== undefined && typeof platformRead.value !== 'string') return null;
  const platform = platformRead.value ?? process.platform;
  if (platform !== 'darwin') return null;

  const existsRead = readOwnPropertySafe(options, 'exists');
  if (!existsRead.ok) return null;
  if (existsRead.value !== undefined && typeof existsRead.value !== 'function') return null;
  const checkExists: (path: string) => boolean =
    typeof existsRead.value === 'function' ? (existsRead.value as (path: string) => boolean) : existsSync;

  const isPackagedRead = readOwnPropertySafe(options, 'isPackaged');
  if (!isPackagedRead.ok) return null;
  if (isPackagedRead.value !== undefined && typeof isPackagedRead.value !== 'boolean') return null;

  // Packaged builds fail closed: only trust the signed unpacked binary inside Resources/app.asar.unpacked/bin/.
  if (isPackagedRead.value === true) {
    const resourcesPathRead = readOwnPropertySafe(options, 'resourcesPath');
    if (!resourcesPathRead.ok) return null;
    const resourcesPath = sanitizePackagedResourcesPath(resourcesPathRead.value);
    if (!resourcesPath) return null;
    const packagedPath = join(resourcesPath, 'app.asar.unpacked', 'bin', 'ludy-coreaudio-tap');
    return safeExists(checkExists, packagedPath) ? packagedPath : null;
  }

  const archRead = readOwnPropertySafe(options, 'arch');
  if (!archRead.ok) return null;
  const arch = typeof archRead.value === 'string' ? archRead.value : process.arch;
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
  if (
    typeof release !== 'string' ||
    release.length === 0 ||
    release.length > MAX_DARWIN_RELEASE_LENGTH ||
    hasUnsafeMacUnicode(release)
  ) {
    return null;
  }
  const trimmed = release.trim();
  if (!trimmed) return null;
  const match = DARWIN_RELEASE_RE.exec(trimmed);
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
  if (typeof comm !== 'string' || comm.length === 0 || comm.length > MAX_MAC_PS_LINE_LENGTH || hasUnsafeMacUnicode(comm)) {
    return false;
  }
  const trimmed = comm.trim();
  if (!trimmed || !trimmed.startsWith('/')) return false;
  if (trimmed.split('/').includes('..')) return false;
  const normalized = trimmed.normalize('NFC');
  if (!normalized || normalized.length > MAX_MAC_PS_LINE_LENGTH || hasUnsafeMacUnicode(normalized) || !normalized.startsWith('/')) {
    return false;
  }
  const lower = normalized.toLowerCase();
  if (EXCLUDED_MAC_BUNDLE_SEGMENTS.some((segment) => lower.includes(segment))) {
    return false;
  }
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
  if (typeof comm !== 'string' || comm.length === 0 || comm.length > MAX_MAC_PS_LINE_LENGTH || hasUnsafeMacUnicode(comm)) {
    return null;
  }
  const trimmed = comm.trim();
  if (!trimmed) return null;
  const normalized = trimmed.normalize('NFC');
  if (!normalized || normalized.length > MAX_MAC_PS_LINE_LENGTH || hasUnsafeMacUnicode(normalized)) return null;
  const normalizedLower = normalized.toLowerCase();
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
  const opts = isOptionsRecord(options) ? options : null;
  const readOption = (key: string): PropertyReadResult =>
    opts ? readOwnPropertySafe(opts, key) : { ok: true, value: undefined };

  const execFileImplRead = readOption('execFileImpl');
  const rawExecFileImpl = execFileImplRead.ok ? execFileImplRead.value : undefined;
  const execFileImpl: ExecFilePsImpl =
    typeof rawExecFileImpl === 'function'
      ? (rawExecFileImpl as ExecFilePsImpl)
      : (file, args, execOpts) => execFileAsync(file, args, execOpts);

  const platformRead = readOption('platform');
  const platform =
    platformRead.ok && typeof platformRead.value === 'string' ? platformRead.value : process.platform;

  const timeoutRead = readOption('timeoutMs');
  const rawTimeout = timeoutRead.ok ? timeoutRead.value : undefined;
  const timeout =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && Math.floor(rawTimeout) > 0
      ? Math.min(Math.floor(rawTimeout), MAX_MAC_PS_TIMEOUT_MS)
      : DEFAULT_MAC_PS_TIMEOUT_MS;

  const maxBufferRead = readOption('maxBufferBytes');
  const rawMaxBuffer = maxBufferRead.ok ? maxBufferRead.value : undefined;
  const maxBuffer =
    typeof rawMaxBuffer === 'number' && Number.isFinite(rawMaxBuffer) && Math.floor(rawMaxBuffer) > 0
      ? Math.min(Math.floor(rawMaxBuffer), MAX_MAC_PS_MAX_BUFFER_BYTES)
      : DEFAULT_MAC_PS_MAX_BUFFER_BYTES;

  return (file, args) => {
    const resolvedFile = platform === 'darwin' && file === 'ps' ? '/bin/ps' : file;
    return execFileImpl(resolvedFile, args, { encoding: 'utf8', timeout, maxBuffer });
  };
}

const defaultExecPs: ExecPs = createExecPs();

// Zoom spawns CptHost inside its Frameworks bundle only while a live meeting call is active.
const ZOOM_ACTIVE_CALL_HELPER_SEGMENT = '/zoom.us.app/contents/frameworks/cpthost.app/contents/macos/cpthost';

export interface MacMeetingScanResult {
  readonly apps: OfferedWindow[];
  readonly activeCallClients: ReadonlySet<MeetingClientKind>;
}

/**
 * Inspects shell-free `ps -axo pid=,comm=` output for helper processes that indicate an active call
 * (zero Accessibility prompt, bounded to MAX_MAC_PS_LINES / MAX_MAC_PS_LINE_LENGTH).
 */
export function detectMacActiveCallClients(psOutput: string): Set<MeetingClientKind> {
  const active = new Set<MeetingClientKind>();
  if (typeof psOutput !== 'string' || psOutput.length === 0) return active;

  let cursor = 0;
  let scannedLines = 0;
  const totalLength = psOutput.length;

  while (cursor < totalLength && scannedLines < MAX_MAC_PS_LINES) {
    const lineStart = cursor;
    const nextNewline = psOutput.indexOf('\n', lineStart);
    const lineEnd = nextNewline === -1 ? totalLength : nextNewline;
    cursor = nextNewline === -1 ? totalLength : nextNewline + 1;
    scannedLines += 1;

    const hasTrailingCr = nextNewline !== -1 && lineEnd > lineStart && psOutput.charCodeAt(lineEnd - 1) === 0x0d;
    const effectiveEnd = hasTrailingCr ? lineEnd - 1 : lineEnd;
    const rawLen = effectiveEnd - lineStart;
    if (rawLen === 0 || rawLen > MAX_MAC_PS_LINE_LENGTH) continue;

    const rawLine = psOutput.slice(lineStart, effectiveEnd);
    if (hasUnsafeMacUnicode(rawLine)) continue;
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+) +(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0 || pid > MAX_MAC_PID) continue;
    const commLower = (match[2] ?? '').trim().normalize('NFC').toLowerCase();
    if (commLower.includes(ZOOM_ACTIVE_CALL_HELPER_SEGMENT)) {
      active.add('zoom');
    }
  }
  return active;
}

export function selectMacMeetingApps(psOutput: string): OfferedWindow[] {
  if (typeof psOutput !== 'string' || psOutput.length === 0) return [];
  const seenPids = new Set<number>();
  const byClient = new Map<MeetingClientKind, { index: number; isBundle: boolean }>();
  const out: OfferedWindow[] = [];

  let cursor = 0;
  let scannedLines = 0;
  const totalLength = psOutput.length;

  while (cursor < totalLength && scannedLines < MAX_MAC_PS_LINES) {
    const lineStart = cursor;
    const nextNewline = psOutput.indexOf('\n', lineStart);
    const lineEnd = nextNewline === -1 ? totalLength : nextNewline;
    cursor = nextNewline === -1 ? totalLength : nextNewline + 1;
    scannedLines += 1;

    const hasTrailingCr = nextNewline !== -1 && lineEnd > lineStart && psOutput.charCodeAt(lineEnd - 1) === 0x0d;
    const effectiveEnd = hasTrailingCr ? lineEnd - 1 : lineEnd;
    const rawLen = effectiveEnd - lineStart;
    if (rawLen === 0 || rawLen > MAX_MAC_PS_LINE_LENGTH) continue;

    const rawLine = psOutput.slice(lineStart, effectiveEnd);
    if (hasUnsafeMacUnicode(rawLine)) continue;
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+) +(.+)$/.exec(line);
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
  if (out.length <= 1) return out;
  const activeClients = detectMacActiveCallClients(psOutput);
  if (activeClients.size === 0) return out;
  const activeApps: OfferedWindow[] = [];
  const otherApps: OfferedWindow[] = [];
  for (const app of out) {
    if (activeClients.has(app.client)) activeApps.push(app);
    else otherApps.push(app);
  }
  return activeApps.length === 0 ? out : [...activeApps, ...otherApps];
}

export async function listMacMeetingAppsWithSignals(
  options: { execPs?: ExecPs; platform?: NodeJS.Platform } = {},
): Promise<MacMeetingScanResult> {
  const empty: MacMeetingScanResult = { apps: [], activeCallClients: new Set() };
  if (!isOptionsRecord(options)) return empty;

  const execPsRead = readOwnPropertySafe(options, 'execPs');
  if (!execPsRead.ok) return empty;
  const rawExecPs = execPsRead.value;
  if (rawExecPs !== undefined && typeof rawExecPs !== 'function') return empty;

  const hasInjectedExecPs = typeof rawExecPs === 'function';
  if (!hasInjectedExecPs) {
    const platformRead = readOwnPropertySafe(options, 'platform');
    if (!platformRead.ok) return empty;
    if (platformRead.value !== undefined && typeof platformRead.value !== 'string') return empty;
    const platform = platformRead.value ?? process.platform;
    if (platform !== 'darwin') return empty;
  }

  const execPs: ExecPs = hasInjectedExecPs ? (rawExecPs as ExecPs) : defaultExecPs;
  try {
    const result: unknown = await execPs('ps', ['-axo', 'pid=,comm=']);
    if (!isOptionsRecord(result)) return empty;
    const stdoutRead = readOwnPropertySafe(result, 'stdout');
    if (!stdoutRead.ok || typeof stdoutRead.value !== 'string') return empty;
    return {
      apps: selectMacMeetingApps(stdoutRead.value),
      activeCallClients: detectMacActiveCallClients(stdoutRead.value),
    };
  } catch {
    return empty;
  }
}

export async function listMacMeetingApps(
  options: { execPs?: ExecPs; platform?: NodeJS.Platform } = {},
): Promise<OfferedWindow[]> {
  const { apps } = await listMacMeetingAppsWithSignals(options);
  return apps;
}
