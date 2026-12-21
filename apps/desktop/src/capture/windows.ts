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
const DISALLOWED_INVISIBLE_OR_CONTROL_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u180B-\u180E\u2028\u2029\u2800\u3164\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]/u;
const TITLE_FORBIDDEN_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u180B-\u180E\u2800\u3164\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]+/gu;
const WIN32_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;
const WIN32_UNC_RE = /^(?:\\\\|\/\/)([^\\/]+)[\\/]([^\\/]+)(?:[\\/]|$)/;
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
  if (!rawHwnd.isWellFormed() || DISALLOWED_INVISIBLE_OR_CONTROL_RE.test(rawHwnd)) return null;
  const trimmed = rawHwnd.trim();
  if (!trimmed || trimmed.length > MAX_HWND_LENGTH) return null;
  return trimmed;
}

function isAbsoluteForPlatform(value: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') {
    if (WIN32_DRIVE_ABS_RE.test(value)) return true;
    const uncMatch = WIN32_UNC_RE.exec(value);
    if (!uncMatch) return false;
    const server = uncMatch[1]!;
    const share = uncMatch[2]!;
    if (/\s/.test(server) || server === '.' || server === '..' || server === '?') return false;
    const trimmedShare = share.trim();
    return trimmedShare.length > 0 && trimmedShare !== '.' && trimmedShare !== '..';
  }
  return value.startsWith('/') && !value.startsWith('//');
}

function isValidHelperPath(value: unknown, platform: NodeJS.Platform): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) return false;
  if (!value.isWellFormed() || DISALLOWED_INVISIBLE_OR_CONTROL_RE.test(value)) return false;
  if (!isAbsoluteForPlatform(value, platform)) return false;
  const segments = value.split(/[\\/]/);
  return !segments.includes('..');
}

function safeExists(checkExists: (path: string) => boolean, candidatePath: string): boolean {
  try {
    return Boolean(checkExists(candidatePath));
  } catch {
    return false;
  }
}

function sanitizeWindowTitle(rawTitle: string): string {
  const collapsed = rawTitle
    .replace(CONTROL_WHITESPACE_RE, ' ')
    .replace(TITLE_FORBIDDEN_RE, '')
    .toWellFormed()
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!collapsed) return '';
  return Array.from(collapsed).slice(0, MAX_WINDOW_TITLE_CODE_POINTS).join('').trim();
}

export function classifyMeetingWindow(win: NativeWindowInfo): OfferedWindow | null {
  if (!win || typeof win !== 'object' || Array.isArray(win)) return null;
  let rawExe: unknown;
  let rawTitle: unknown;
  let rawPid: unknown;
  let rawHwnd: unknown;
  try {
    rawExe = win.exe;
    rawTitle = win.title;
    rawPid = win.pid;
    rawHwnd = win.hwnd;
  } catch {
    return null;
  }
  if (typeof rawExe !== 'string' || typeof rawTitle !== 'string') return null;
  const exeKey = rawExe.trim().toLowerCase();
  const match = KNOWN_EXECUTABLES.get(exeKey);
  if (!match || !isValidPid(rawPid)) return null;
  const cleanHwnd = sanitizeHwnd(rawHwnd);
  if (!cleanHwnd) return null;
  const cleanTitle = sanitizeWindowTitle(rawTitle);
  if (!cleanTitle || IGNORED_TITLES.has(cleanTitle.toLowerCase())) return null;
  return {
    hwnd: cleanHwnd,
    pid: rawPid,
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
    let rawWin: NativeWindowInfo;
    try {
      rawWin = windows[i]!;
    } catch {
      continue;
    }
    const offered = classifyMeetingWindow(rawWin);
    if (!offered || seenPids.has(offered.pid)) continue;
    seenPids.add(offered.pid);
    out.push(offered);
  }
  return out;
}

function sanitizeOfferedWindow(raw: unknown): OfferedWindow | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  let rawClient: unknown;
  let rawPid: unknown;
  let rawAppName: unknown;
  let rawTitle: unknown;
  let rawHwnd: unknown;
  try {
    rawClient = rec.client;
    rawPid = rec.pid;
    rawAppName = rec.appName;
    rawTitle = rec.title;
    rawHwnd = rec.hwnd;
  } catch {
    return null;
  }
  if (
    typeof rawClient !== 'string' ||
    !KNOWN_CLIENTS.has(rawClient as MeetingClientKind) ||
    !isValidPid(rawPid) ||
    typeof rawAppName !== 'string' ||
    typeof rawTitle !== 'string'
  ) {
    return null;
  }
  const cleanHwnd = sanitizeHwnd(rawHwnd);
  if (!cleanHwnd) return null;
  const cleanAppName = sanitizeWindowTitle(rawAppName);
  const cleanTitle = sanitizeWindowTitle(rawTitle);
  if (!cleanAppName || !cleanTitle || IGNORED_TITLES.has(cleanTitle.toLowerCase())) return null;
  return {
    hwnd: cleanHwnd,
    pid: rawPid,
    client: rawClient as MeetingClientKind,
    appName: cleanAppName,
    title: cleanTitle,
  };
}

// Validates an optional user-pasted meeting join URL (Google Meet, Zoom, or Teams). Window titles are never converted into a join URL.
const BARE_KNOWN_MEETING_HOST = /^(?:(?:[a-z0-9-]+\.)*zoom\.us|meet\.google\.com|teams\.(?:microsoft|live)\.com)$/i;

export function sanitizePastedJoinUrl(raw: string | undefined | null): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (!raw.isWellFormed() || DISALLOWED_INVISIBLE_OR_CONTROL_RE.test(raw)) return undefined;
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
  if (!options || typeof options !== 'object') return null;
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;
  if (platform !== 'win32') return null;
  if (options.exists !== undefined && typeof options.exists !== 'function') return null;
  const exists = options.exists ?? existsSync;
  if (options.isPackaged === true) {
    if (!isValidHelperPath(options.resourcesPath, 'win32')) return null;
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
    if (safeExists(exists, path)) return path;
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
  try {
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
      const candidate = (timer as { unref?: unknown }).unref;
      if (typeof candidate === 'function') {
        candidate.call(timer);
      }
    }
  } catch {
    // ignore timer unref error
  }
}

function isValidExecExePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.trim() === value &&
    value.isWellFormed() &&
    !DISALLOWED_INVISIBLE_OR_CONTROL_RE.test(value)
  );
}

function sanitizeExecArgs(args: unknown): string[] | null {
  if (!Array.isArray(args)) return null;
  const safeArgs: string[] = [];
  try {
    for (let i = 0; i < args.length; i += 1) {
      const arg: unknown = args[i];
      if (typeof arg !== 'string' || !arg.isWellFormed() || DISALLOWED_INVISIBLE_OR_CONTROL_RE.test(arg)) {
        return null;
      }
      safeArgs.push(arg);
    }
  } catch {
    return null;
  }
  return safeArgs;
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
  const opts = options !== null && typeof options === 'object' ? options : {};
  const invalidSpawnImpl = opts.spawnImpl !== undefined && typeof opts.spawnImpl !== 'function';
  const spawnImpl = typeof opts.spawnImpl === 'function' ? opts.spawnImpl : spawn;
  const timeoutMs = normalizePositiveBound(
    opts.timeoutMs,
    DEFAULT_EXEC_HELPER_TIMEOUT_MS,
    MAX_EXEC_HELPER_TIMEOUT_MS,
  );
  const maxStdoutBytes = normalizePositiveBound(
    opts.maxStdoutBytes,
    DEFAULT_EXEC_HELPER_MAX_STDOUT_BYTES,
    MAX_EXEC_HELPER_STDOUT_BYTES,
  );
  const maxStderrBytes = normalizePositiveBound(
    opts.maxStderrBytes,
    DEFAULT_EXEC_HELPER_MAX_STDERR_BYTES,
    MAX_EXEC_HELPER_STDERR_BYTES,
  );

  return (exePath, args) =>
    new Promise((resolve) => {
      if (invalidSpawnImpl || !isValidExecExePath(exePath)) {
        resolve({ code: 1, stdout: '', stderr: 'SPAWN_FAILED' });
        return;
      }
      const safeArgs = sanitizeExecArgs(args);
      if (!safeArgs) {
        resolve({ code: 1, stdout: '', stderr: 'SPAWN_FAILED' });
        return;
      }
      let child: ChildProcess;
      try {
        child = spawnImpl(exePath, safeArgs, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch {
        resolve({ code: 1, stdout: '', stderr: 'SPAWN_FAILED' });
        return;
      }
      let hasOnce = false;
      try {
        hasOnce = Boolean(child) && typeof child === 'object' && typeof child.once === 'function';
      } catch {
        hasOnce = false;
      }
      if (!hasOnce) {
        try {
          if (child && typeof child === 'object' && typeof child.kill === 'function') {
            child.kill();
          }
        } catch {
          // ignore kill error
        }
        resolve({ code: 1, stdout: '', stderr: 'SPAWN_FAILED' });
        return;
      }

      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let outBytes = 0;
      let errBytes = 0;
      let settled = false;

      const getStream = (key: 'stdout' | 'stderr'): ChildProcess['stdout'] => {
        try {
          return child[key];
        } catch {
          return null;
        }
      };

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
            child.removeListener('error', IGNORE_ERROR);
            child.on('error', IGNORE_ERROR);
          } catch {
            // ignore listener setup error
          }
        }
        try {
          getStream('stdout')?.removeListener('data', onStdoutData);
        } catch {
          // ignore listener cleanup error
        }
        try {
          getStream('stderr')?.removeListener('data', onStderrData);
        } catch {
          // ignore listener cleanup error
        }
        if (keepErrorGuard) {
          for (const key of ['stdout', 'stderr'] as const) {
            try {
              const stream = getStream(key);
              stream?.removeListener('error', IGNORE_ERROR);
              stream?.on('error', IGNORE_ERROR);
            } catch {
              // ignore listener setup error
            }
          }
        } else {
          try {
            getStream('stdout')?.removeListener('error', IGNORE_ERROR);
          } catch {
            // ignore listener cleanup error
          }
          try {
            getStream('stderr')?.removeListener('error', IGNORE_ERROR);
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
        destroyStream(getStream('stdout'));
        destroyStream(getStream('stderr'));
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
        destroyStream(getStream('stdout'));
        destroyStream(getStream('stderr'));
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

      try {
        child.stdout?.on('error', IGNORE_ERROR);
        child.stderr?.on('error', IGNORE_ERROR);
        child.once('error', onChildError);
        child.once('close', onChildClose);
        if (!settled) {
          child.stdout?.on('data', onStdoutData);
        }
        if (!settled) {
          child.stderr?.on('data', onStderrData);
        }
      } catch {
        abortChild({ code: 1, stdout: '', stderr: 'SPAWN_FAILED' });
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
  if (!options || typeof options !== 'object') return [];
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;
  if (platform === 'darwin') {
    if (options.listMacApps !== undefined && typeof options.listMacApps !== 'function') return [];
    try {
      const apps = await (options.listMacApps ?? listMacMeetingApps)();
      if (!Array.isArray(apps)) return [];
      const seenPids = new Set<number>();
      const out: OfferedWindow[] = [];
      const rawLimit = Math.min(apps.length, MAX_RAW_WINDOWS);
      for (let i = 0; i < rawLimit; i += 1) {
        if (out.length >= MAX_OFFERED_WINDOWS) break;
        let rawApp: unknown;
        try {
          rawApp = apps[i];
        } catch {
          continue;
        }
        const clean = sanitizeOfferedWindow(rawApp);
        if (!clean || seenPids.has(clean.pid)) continue;
        seenPids.add(clean.pid);
        out.push(clean);
      }
      return out;
    } catch {
      return [];
    }
  }
  if (options.exec !== undefined && typeof options.exec !== 'function') return [];
  const exePath =
    options.exePath === undefined
      ? resolveHelperExePath(options.platform !== undefined ? { platform: options.platform } : undefined)
      : options.exePath;
  if (!isValidHelperPath(exePath, platform)) return [];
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
      if (item && typeof item === 'object' && !Array.isArray(item)) {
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
