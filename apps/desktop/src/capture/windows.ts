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

const KNOWN_CLIENTS: ReadonlySet<MeetingClientKind> = new Set(['zoom', 'teams', 'zalo', 'slack']);
const IGNORED_TITLES = new Set(['msctfime ui', 'default ime', 'program manager']);
const CONTROL_WHITESPACE_RE = /[\t\n\r\v\f\u0085\u2028\u2029]+/g;
const CONTROL_AND_BIDI_RE = /[\p{Cc}\p{Cs}\u00AD\u061C\u200B\u200C\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]+/gu;
const DISALLOWED_HWND_CHARS_RE = /[\p{Cc}\p{Cs}\u00AD\u061C\u200B\u200C\u200E\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u;
const URL_FORBIDDEN_CHARS_RE = /[\p{Cc}\p{Cs}\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/u;
const PATH_FORBIDDEN_CONTROL_RE = /[\p{Cc}\p{Cs}\u2028\u2029]/u;
const MAX_WINDOW_TITLE_CODE_POINTS = 120;
const MAX_HWND_LENGTH = 64;
const MAX_WIN32_PID = 0xffffffff;
const MAX_JOIN_URL_LENGTH = 500;
export const MAX_RAW_WINDOWS = 1024;
export const MAX_OFFERED_WINDOWS = 64;

function isValidPid(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && pid <= MAX_WIN32_PID;
}

function sanitizeHwnd(rawHwnd: unknown): string | null {
  if (typeof rawHwnd !== 'string') return null;
  if (!rawHwnd.isWellFormed() || DISALLOWED_HWND_CHARS_RE.test(rawHwnd)) return null;
  const trimmed = rawHwnd.trim();
  if (!trimmed || trimmed.length > MAX_HWND_LENGTH) return null;
  return trimmed;
}

function isValidResourcesPath(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.isWellFormed() && !PATH_FORBIDDEN_CONTROL_RE.test(value);
}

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
  if (!win || typeof win !== 'object') return null;
  if (typeof win.exe !== 'string' || typeof win.title !== 'string') return null;
  const exeKey = win.exe.trim().toLowerCase();
  const match = KNOWN_EXECUTABLES.get(exeKey);
  if (!match || !isValidPid(win.pid)) return null;
  const cleanHwnd = sanitizeHwnd(win.hwnd);
  if (!cleanHwnd) return null;
  const cleanTitle = sanitizeWindowTitle(win.title);
  if (!cleanTitle || IGNORED_TITLES.has(cleanTitle.toLowerCase())) return null;
  return {
    hwnd: cleanHwnd,
    pid: win.pid,
    client: match.client,
    appName: match.appName,
    title: cleanTitle,
  };
}

export function selectOfferedWindows(windows: readonly NativeWindowInfo[]): OfferedWindow[] {
  if (!Array.isArray(windows)) return [];
  const seenPids = new Set<number>();
  const out: OfferedWindow[] = [];
  const rawLimit = Math.min(windows.length, MAX_RAW_WINDOWS);
  for (let i = 0; i < rawLimit; i += 1) {
    if (out.length >= MAX_OFFERED_WINDOWS) break;
    const offered = classifyMeetingWindow(windows[i]!);
    if (!offered || seenPids.has(offered.pid)) continue;
    seenPids.add(offered.pid);
    out.push(offered);
  }
  return out;
}

function sanitizeOfferedWindow(raw: unknown): OfferedWindow | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (
    typeof rec.client !== 'string' ||
    !KNOWN_CLIENTS.has(rec.client as MeetingClientKind) ||
    !isValidPid(rec.pid) ||
    typeof rec.appName !== 'string' ||
    typeof rec.title !== 'string'
  ) {
    return null;
  }
  const cleanHwnd = sanitizeHwnd(rec.hwnd);
  if (!cleanHwnd) return null;
  const cleanAppName = sanitizeWindowTitle(rec.appName);
  const cleanTitle = sanitizeWindowTitle(rec.title);
  if (!cleanAppName || !cleanTitle || IGNORED_TITLES.has(cleanTitle.toLowerCase())) return null;
  return {
    hwnd: cleanHwnd,
    pid: rec.pid,
    client: rec.client as MeetingClientKind,
    appName: cleanAppName,
    title: cleanTitle,
  };
}

// Validates an optional user-pasted meeting join URL (Google Meet, Zoom, or Teams). Window titles are never converted into a join URL.
const BARE_KNOWN_MEETING_HOST = /^(?:(?:[a-z0-9-]+\.)*zoom\.us|meet\.google\.com|teams\.(?:microsoft|live)\.com)$/i;

export function sanitizePastedJoinUrl(raw: string | undefined | null): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (!raw.isWellFormed() || URL_FORBIDDEN_CHARS_RE.test(raw)) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_JOIN_URL_LENGTH) return undefined;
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
    const normalized = `${url.origin}${url.pathname}`;
    if (normalized.length > MAX_JOIN_URL_LENGTH) return undefined;
    return normalized;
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
    if (!isValidResourcesPath(options.resourcesPath)) return null;
    const unpacked = join(options.resourcesPath, 'app.asar.unpacked', 'bin', 'ludy-wasapi-loopback.exe');
    try {
      return exists(unpacked) ? unpacked : null;
    } catch {
      return null;
    }
  }
  const candidates = [
    fileURLToPath(new URL('../../bin/ludy-wasapi-loopback.exe', import.meta.url)),
    fileURLToPath(new URL('../../native/ludy-wasapi-loopback.exe', import.meta.url)),
    fileURLToPath(new URL('../../out/native/ludy-wasapi-loopback.exe', import.meta.url)),
  ];
  for (const path of candidates) {
    try {
      if (exists(path)) return path;
    } catch {
      return null;
    }
  }
  return null;
}

export type ExecHelper = (exePath: string, args: readonly string[]) => Promise<{ code: number | null; stdout: string; stderr: string }>;

export const DEFAULT_EXEC_HELPER_TIMEOUT_MS = 4000;
export const DEFAULT_EXEC_HELPER_MAX_STDOUT_BYTES = 1024 * 1024;
export const DEFAULT_EXEC_HELPER_MAX_STDERR_BYTES = 64 * 1024;
export const MAX_EXEC_HELPER_STDOUT_BYTES = 16 * 1024 * 1024;
export const MAX_EXEC_HELPER_STDERR_BYTES = 1024 * 1024;
const MAX_EXEC_HELPER_TIMEOUT_MS = 2_147_483_647;
const IGNORE_ERROR = (): void => {};

function unrefTimer(timer: unknown): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    const candidate = (timer as { unref?: unknown }).unref;
    if (typeof candidate === 'function') {
      candidate.call(timer);
    }
  }
}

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
  const maxStdoutBytes = normalizePositiveBound(
    options.maxStdoutBytes,
    DEFAULT_EXEC_HELPER_MAX_STDOUT_BYTES,
    MAX_EXEC_HELPER_STDOUT_BYTES,
  );
  const maxStderrBytes = normalizePositiveBound(
    options.maxStderrBytes,
    DEFAULT_EXEC_HELPER_MAX_STDERR_BYTES,
    MAX_EXEC_HELPER_STDERR_BYTES,
  );

  return (exePath, args) =>
    new Promise((resolve) => {
      let child: ChildProcess;
      try {
        child = spawnImpl(exePath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch {
        resolve({ code: 1, stdout: '', stderr: 'SPAWN_FAILED' });
        return;
      }
      if (!child || typeof child.once !== 'function') {
        resolve({ code: 1, stdout: '', stderr: 'SPAWN_FAILED' });
        return;
      }

      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let outBytes = 0;
      let errBytes = 0;
      let settled = false;

      const detachListeners = (keepErrorGuard: boolean) => {
        try {
          child.removeListener('error', onChildError);
        } catch {
          // ignore listener cleanup error
        }
        try {
          child.removeListener('close', onChildClose);
        } catch {
          // ignore listener cleanup error
        }
        if (keepErrorGuard) {
          try {
            child.on('error', IGNORE_ERROR);
          } catch {
            // ignore listener setup error
          }
        }
        try {
          child.stdout?.removeListener('data', onStdoutData);
        } catch {
          // ignore listener cleanup error
        }
        try {
          child.stderr?.removeListener('data', onStderrData);
        } catch {
          // ignore listener cleanup error
        }
        if (!keepErrorGuard) {
          try {
            child.stdout?.removeListener('error', IGNORE_ERROR);
          } catch {
            // ignore listener cleanup error
          }
          try {
            child.stderr?.removeListener('error', IGNORE_ERROR);
          } catch {
            // ignore listener cleanup error
          }
        }
      };

      const destroyStream = (stream: ChildProcess['stdout']) => {
        if (!stream) return;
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
        detachListeners(false);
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
        detachListeners(true);
        try {
          child.kill();
        } catch {
          // ignore kill error
        }
        destroyStream(child.stdout);
        destroyStream(child.stderr);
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

      const onChildError = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        out.length = 0;
        err.length = 0;
        outBytes = 0;
        errBytes = 0;
        detachListeners(true);
        destroyStream(child.stdout);
        destroyStream(child.stderr);
        resolve({ code: 1, stdout: '', stderr: 'SPAWN_FAILED' });
      };

      const onChildClose = (code: number | null) => {
        if (settled) return;
        const stdout = Buffer.concat(out).toString('utf8');
        const stderr = Buffer.concat(err).toString('utf8');
        out.length = 0;
        err.length = 0;
        finish({ code, stdout, stderr });
      };

      const timer = setTimeout(() => {
        abortChild({ code: null, stdout: '', stderr: 'TIMEOUT' });
      }, timeoutMs);
      unrefTimer(timer);

      child.stdout?.on('error', IGNORE_ERROR);
      child.stderr?.on('error', IGNORE_ERROR);
      child.once('error', onChildError);
      child.once('close', onChildClose);
      child.stdout?.on('data', onStdoutData);
      if (!settled) {
        child.stderr?.on('data', onStderrData);
      }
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
      if (!Array.isArray(apps)) return [];
      const seenPids = new Set<number>();
      const out: OfferedWindow[] = [];
      const rawLimit = Math.min(apps.length, MAX_RAW_WINDOWS);
      for (let i = 0; i < rawLimit; i += 1) {
        if (out.length >= MAX_OFFERED_WINDOWS) break;
        const clean = sanitizeOfferedWindow(apps[i]);
        if (!clean || seenPids.has(clean.pid)) continue;
        seenPids.add(clean.pid);
        out.push(clean);
      }
      return out;
    } catch {
      return [];
    }
  }
  const exePath =
    options.exePath === undefined
      ? resolveHelperExePath(options.platform !== undefined ? { platform: options.platform } : undefined)
      : options.exePath;
  if (!isValidResourcesPath(exePath)) return [];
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
    const rawLimit = Math.min(parsed.length, MAX_RAW_WINDOWS);
    for (let i = 0; i < rawLimit; i += 1) {
      const item = parsed[i];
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
