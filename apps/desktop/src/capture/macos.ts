// SPDX-License-Identifier: AGPL-3.0-only
// macOS Core Audio loopback support check & meeting app detection (ADR-0055 slice 3c, #4701):
// gates system-audio loopback cleanly to macOS 14.2+ (Darwin >= 23.2) and detects running Zoom,
// Microsoft Teams, Zalo, and Slack processes via `ps -axo pid=,comm=` with zero shell and zero Accessibility prompt.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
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

export function resolveMacHelperPath(
  options: {
    isPackaged?: boolean;
    resourcesPath?: string;
    platform?: NodeJS.Platform;
    arch?: string;
    exists?: (path: string) => boolean;
  } = {},
): string | null {
  if ((options.platform ?? process.platform) !== 'darwin') return null;
  const checkExists = options.exists ?? existsSync;
  // Packaged builds fail closed: only trust the signed unpacked binary inside Resources/app.asar.unpacked/bin/.
  if (options.isPackaged) {
    if (!options.resourcesPath) return null;
    const packagedPath = join(options.resourcesPath, 'app.asar.unpacked', 'bin', 'ludy-coreaudio-tap');
    return checkExists(packagedPath) ? packagedPath : null;
  }
  const arch = options.arch ?? process.arch;
  const validArch = arch === 'arm64' || arch === 'x64' ? arch : null;
  const candidates = [
    fileURLToPath(new URL('../../bin/ludy-coreaudio-tap', import.meta.url)),
    ...(validArch ? [fileURLToPath(new URL(`../../out/native/darwin-${validArch}/ludy-coreaudio-tap`, import.meta.url))] : []),
    fileURLToPath(new URL('../../out/native/ludy-coreaudio-tap', import.meta.url)),
  ];
  for (const path of candidates) {
    if (checkExists(path)) return path;
  }
  return null;
}

export interface DarwinVersion {
  major: number;
  minor: number;
}

export function parseDarwinMajorMinor(release: string): DarwinVersion | null {
  const match = /^(\d+)\.(\d+)(?:\.\d+)?(?:[.-].*)?$/.exec(release.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isInteger(major) || !Number.isInteger(minor) || major < 0 || minor < 0) return null;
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

export function classifyMacMeetingProcess(pid: number, comm: string): OfferedWindow | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const trimmed = comm.trim();
  if (!trimmed || trimmed.includes('/Contents/Frameworks/')) return null;
  const basename = trimmed.replace(/^.*\//, '').toLowerCase();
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
const MAX_MAC_PS_TIMEOUT_MS = 2_147_483_647;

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
  const execFileImpl: ExecFilePsImpl = options.execFileImpl ?? ((file, args, opts) => execFileAsync(file, args, opts));
  const platform = options.platform ?? process.platform;
  const timeout =
    typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && Math.floor(options.timeoutMs) > 0
      ? Math.min(Math.floor(options.timeoutMs), MAX_MAC_PS_TIMEOUT_MS)
      : DEFAULT_MAC_PS_TIMEOUT_MS;
  const maxBuffer =
    typeof options.maxBufferBytes === 'number' && Number.isFinite(options.maxBufferBytes) && Math.floor(options.maxBufferBytes) > 0
      ? Math.floor(options.maxBufferBytes)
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
  const seenClients = new Set<MeetingClientKind>();
  const out: OfferedWindow[] = [];
  for (const rawLine of psOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const comm = match[2] ?? '';
    const app = classifyMacMeetingProcess(pid, comm);
    if (!app || seenPids.has(app.pid) || seenClients.has(app.client)) continue;
    seenPids.add(app.pid);
    seenClients.add(app.client);
    out.push(app);
  }
  return out;
}

export async function listMacMeetingApps(options: { execPs?: ExecPs } = {}): Promise<OfferedWindow[]> {
  try {
    const result = await (options.execPs ?? defaultExecPs)('ps', ['-axo', 'pid=,comm=']);
    if (!result || typeof result.stdout !== 'string') return [];
    return selectMacMeetingApps(result.stdout);
  } catch {
    return [];
  }
}
