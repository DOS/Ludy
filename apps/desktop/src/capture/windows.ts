// SPDX-License-Identifier: AGPL-3.0-only
// Meeting window recognition for Ludy Desktop (#4516): classifies visible native client windows (Zoom, Microsoft Teams, Zalo PC,
// Slack) from executable basename without ever scraping window titles into a meetingKey. Also checks pasted join addresses cleanly.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listMacMeetingApps } from './macos.ts';

export interface NativeWindowInfo {
  hwnd: string;
  pid: number;
  exe: string;
  title: string;
}

export type MeetingClientKind = 'zoom' | 'teams' | 'zalo' | 'slack';

export interface OfferedWindow {
  hwnd: string;
  pid: number;
  client: MeetingClientKind;
  appName: string;
  title: string;
}

const KNOWN_EXECUTABLES = new Map<string, { client: MeetingClientKind; appName: string }>([
  ['zoom.exe', { client: 'zoom', appName: 'Zoom' }],
  ['ms-teams.exe', { client: 'teams', appName: 'Microsoft Teams' }],
  ['teams.exe', { client: 'teams', appName: 'Microsoft Teams' }],
  ['zalo.exe', { client: 'zalo', appName: 'Zalo PC' }],
  ['slack.exe', { client: 'slack', appName: 'Slack' }],
]);

const IGNORED_TITLES = new Set(['msctfime ui', 'default ime', 'program manager']);

export function classifyMeetingWindow(win: NativeWindowInfo): OfferedWindow | null {
  const exeKey = win.exe.trim().toLowerCase();
  const match = KNOWN_EXECUTABLES.get(exeKey);
  if (!match || !Number.isInteger(win.pid) || win.pid <= 0) return null;
  const cleanTitle = win.title.replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!cleanTitle || IGNORED_TITLES.has(cleanTitle.toLowerCase())) return null;
  return {
    hwnd: win.hwnd,
    pid: win.pid,
    client: match.client,
    appName: match.appName,
    title: cleanTitle,
  };
}

export function selectOfferedWindows(windows: readonly NativeWindowInfo[]): OfferedWindow[] {
  const seenPids = new Set<number>();
  const out: OfferedWindow[] = [];
  for (const w of windows) {
    const offered = classifyMeetingWindow(w);
    if (!offered || seenPids.has(offered.pid)) continue;
    seenPids.add(offered.pid);
    out.push(offered);
  }
  return out;
}

// Validates an optional user-pasted meeting join URL (Google Meet, Zoom, or Teams). Window titles are never converted into a join URL.
const BARE_KNOWN_MEETING_HOST = /^(?:(?:[a-z0-9-]+\.)*zoom\.us|meet\.google\.com|teams\.(?:microsoft|live)\.com)$/i;

export function sanitizePastedJoinUrl(raw: string | undefined | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500) return undefined;
  let candidate = trimmed;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) && !trimmed.startsWith('//')) {
    const hostMatch = /^([^/?#@]+)(?:[/?#]|$)/.exec(trimmed);
    if (hostMatch?.[1] && BARE_KNOWN_MEETING_HOST.test(hostMatch[1])) {
      candidate = `https://${trimmed}`;
    }
  }
  try {
    const url = new URL(candidate);
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return undefined;
    return `${url.origin}${url.pathname}`;
  } catch {
    return undefined;
  }
}

export function resolveHelperExePath(
  options: {
    isPackaged?: boolean;
    resourcesPath?: string;
    platform?: NodeJS.Platform;
    exists?: (path: string) => boolean;
  } = {},
): string | null {
  if ((options.platform ?? process.platform) !== 'win32') return null;
  const exists = options.exists ?? existsSync;
  if (options.isPackaged === true) {
    if (!options.resourcesPath) return null;
    const unpacked = join(options.resourcesPath, 'app.asar.unpacked', 'bin', 'ludy-wasapi-loopback.exe');
    return exists(unpacked) ? unpacked : null;
  }
  const candidates = [
    fileURLToPath(new URL('../../bin/ludy-wasapi-loopback.exe', import.meta.url)),
    fileURLToPath(new URL('../../native/ludy-wasapi-loopback.exe', import.meta.url)),
    fileURLToPath(new URL('../../out/native/ludy-wasapi-loopback.exe', import.meta.url)),
  ];
  for (const path of candidates) {
    if (exists(path)) return path;
  }
  return null;
}

export type ExecHelper = (exePath: string, args: readonly string[]) => Promise<{ code: number | null; stdout: string; stderr: string }>;

export const DEFAULT_EXEC_HELPER_TIMEOUT_MS = 4000;
export const DEFAULT_EXEC_HELPER_MAX_STDOUT_BYTES = 1024 * 1024;
export const DEFAULT_EXEC_HELPER_MAX_STDERR_BYTES = 64 * 1024;

export function createExecHelper(
  options: {
    spawnImpl?: typeof spawn;
    timeoutMs?: number;
    maxStdoutBytes?: number;
    maxStderrBytes?: number;
  } = {},
): ExecHelper {
  const spawnImpl = options.spawnImpl ?? spawn;
  const timeoutMs = options.timeoutMs ?? DEFAULT_EXEC_HELPER_TIMEOUT_MS;
  const maxStdoutBytes = options.maxStdoutBytes ?? DEFAULT_EXEC_HELPER_MAX_STDOUT_BYTES;
  const maxStderrBytes = options.maxStderrBytes ?? DEFAULT_EXEC_HELPER_MAX_STDERR_BYTES;

  return (exePath, args) =>
    new Promise((resolve) => {
      const child = spawnImpl(exePath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let outBytes = 0;
      let errBytes = 0;
      let settled = false;

      const finish = (res: { code: number | null; stdout: string; stderr: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      };

      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore kill error
        }
        finish({ code: null, stdout: '', stderr: 'TIMEOUT' });
      }, timeoutMs);

      child.stdout?.on('data', (chunk: Buffer) => {
        if (settled) return;
        outBytes += chunk.byteLength;
        if (outBytes > maxStdoutBytes) {
          try {
            child.kill();
          } catch {
            // ignore kill error
          }
          finish({ code: 1, stdout: '', stderr: 'STDOUT_LIMIT' });
          return;
        }
        out.push(chunk);
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        if (settled) return;
        const remaining = maxStderrBytes - errBytes;
        if (remaining <= 0) return;
        const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
        errBytes += slice.byteLength;
        err.push(slice);
      });

      child.once('error', () => finish({ code: 1, stdout: '', stderr: 'SPAWN_FAILED' }));
      child.once('close', (code) =>
        finish({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }),
      );
    });
}

export const defaultExecHelper: ExecHelper = createExecHelper();

export async function listMeetingWindows(
  options: {
    exePath?: string | null;
    exec?: ExecHelper;
    platform?: NodeJS.Platform;
    listMacApps?: () => Promise<OfferedWindow[]>;
  } = {},
): Promise<OfferedWindow[]> {
  if ((options.platform ?? process.platform) === 'darwin') {
    return (options.listMacApps ?? listMacMeetingApps)();
  }
  const exePath = options.exePath === undefined ? resolveHelperExePath() : options.exePath;
  if (!exePath) return [];
  const res = await (options.exec ?? defaultExecHelper)(exePath, ['--list-windows']);
  if (res.code !== 0 || !res.stdout.trim()) return [];
  try {
    const parsed = JSON.parse(res.stdout) as unknown;
    if (!Array.isArray(parsed)) return [];
    const normalized: NativeWindowInfo[] = [];
    for (const item of parsed) {
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        if (typeof rec.hwnd === 'string' && typeof rec.pid === 'number' && typeof rec.exe === 'string' && typeof rec.title === 'string') {
          normalized.push({ hwnd: rec.hwnd, pid: rec.pid, exe: rec.exe, title: rec.title });
        }
      }
    }
    return selectOfferedWindows(normalized);
  } catch {
    return [];
  }
}
