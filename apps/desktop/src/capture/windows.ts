// SPDX-License-Identifier: AGPL-3.0-only
// Meeting window recognition for Ludy Desktop (#4516): classifies visible native client windows (Zoom, Microsoft Teams, Zalo PC,
// Slack) from executable basename without ever scraping window titles into a meetingKey. Also checks pasted join addresses cleanly.
import { spawn, type ChildProcess } from 'node:child_process';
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
const CONTROL_WHITESPACE_RE = /[\t\n\r\v\f\u0085]+/g;
const CONTROL_AND_BIDI_RE = /[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]+/gu;
const MAX_WINDOW_TITLE_CODE_POINTS = 120;

function sanitizeWindowTitle(rawTitle: string): string {
  const collapsed = rawTitle
    .replace(CONTROL_WHITESPACE_RE, ' ')
    .replace(CONTROL_AND_BIDI_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed) return '';
  return Array.from(collapsed.toWellFormed()).slice(0, MAX_WINDOW_TITLE_CODE_POINTS).join('').trim();
}

export function classifyMeetingWindow(win: NativeWindowInfo): OfferedWindow | null {
  const exeKey = win.exe.trim().toLowerCase();
  const match = KNOWN_EXECUTABLES.get(exeKey);
  if (!match || !Number.isInteger(win.pid) || win.pid <= 0) return null;
  const cleanTitle = sanitizeWindowTitle(win.title);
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
const MAX_EXEC_HELPER_TIMEOUT_MS = 2_147_483_647;

function normalizePositiveBound(value: number | undefined, fallback: number, max?: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback;
  const floored = Math.floor(value);
  if (floored <= 0) return fallback;
  return max !== undefined ? Math.min(floored, max) : floored;
}

export function createExecHelper(
  options: {
    spawnImpl?: typeof spawn;
    timeoutMs?: number;
    maxStdoutBytes?: number;
    maxStderrBytes?: number;
  } = {},
): ExecHelper {
  const spawnImpl = options.spawnImpl ?? spawn;
  const timeoutMs = normalizePositiveBound(
    options.timeoutMs,
    DEFAULT_EXEC_HELPER_TIMEOUT_MS,
    MAX_EXEC_HELPER_TIMEOUT_MS,
  );
  const maxStdoutBytes = normalizePositiveBound(options.maxStdoutBytes, DEFAULT_EXEC_HELPER_MAX_STDOUT_BYTES);
  const maxStderrBytes = normalizePositiveBound(options.maxStderrBytes, DEFAULT_EXEC_HELPER_MAX_STDERR_BYTES);

  return (exePath, args) =>
    new Promise((resolve) => {
      let child: ChildProcess;
      try {
        child = spawnImpl(exePath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch {
        resolve({ code: 1, stdout: '', stderr: 'SPAWN_FAILED' });
        return;
      }

      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let outBytes = 0;
      let errBytes = 0;
      let settled = false;

      const destroyStream = (stream: ChildProcess['stdout'], listener: (chunk: Buffer | string) => void) => {
        if (!stream) return;
        try {
          stream.removeListener('data', listener);
        } catch {
          // ignore listener cleanup error
        }
        try {
          stream.destroy();
        } catch {
          // ignore stream destroy error
        }
      };

      const finish = (res: { code: number | null; stdout: string; stderr: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      };

      const abortChild = (res: { code: number | null; stdout: string; stderr: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        out.length = 0;
        err.length = 0;
        outBytes = 0;
        errBytes = 0;
        try {
          child.kill();
        } catch {
          // ignore kill error
        }
        destroyStream(child.stdout, onStdoutData);
        destroyStream(child.stderr, onStderrData);
        resolve(res);
      };

      const onStdoutData = (chunk: Buffer | string) => {
        if (settled) return;
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
        outBytes += buf.byteLength;
        if (outBytes > maxStdoutBytes) {
          abortChild({ code: 1, stdout: '', stderr: 'STDOUT_LIMIT' });
          return;
        }
        out.push(buf);
      };

      const onStderrData = (chunk: Buffer | string) => {
        if (settled) return;
        const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
        const remaining = maxStderrBytes - errBytes;
        if (remaining <= 0) return;
        const slice = buf.byteLength > remaining ? buf.subarray(0, remaining) : buf;
        errBytes += slice.byteLength;
        err.push(slice);
      };

      const timer = setTimeout(() => {
        abortChild({ code: null, stdout: '', stderr: 'TIMEOUT' });
      }, timeoutMs);

      child.stdout?.on('data', onStdoutData);
      child.stderr?.on('data', onStderrData);

      child.once('error', () => {
        if (settled) return;
        out.length = 0;
        err.length = 0;
        destroyStream(child.stdout, onStdoutData);
        destroyStream(child.stderr, onStderrData);
        finish({ code: 1, stdout: '', stderr: 'SPAWN_FAILED' });
      });
      child.once('close', (code) => {
        if (settled) return;
        const stdout = Buffer.concat(out).toString('utf8');
        const stderr = Buffer.concat(err).toString('utf8');
        out.length = 0;
        err.length = 0;
        finish({ code, stdout, stderr });
      });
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
    try {
      const apps = await (options.listMacApps ?? listMacMeetingApps)();
      return Array.isArray(apps) ? apps : [];
    } catch {
      return [];
    }
  }
  const exePath = options.exePath === undefined ? resolveHelperExePath() : options.exePath;
  if (!exePath) return [];
  let res: Awaited<ReturnType<ExecHelper>>;
  try {
    res = await (options.exec ?? defaultExecHelper)(exePath, ['--list-windows']);
  } catch {
    return [];
  }
  if (!res || res.code !== 0 || typeof res.stdout !== 'string' || !res.stdout.trim()) return [];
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
