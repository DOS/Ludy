// SPDX-License-Identifier: AGPL-3.0-only
// Meeting window recognition for Ludy Desktop (#4516): classifies visible native client windows (Zoom, Microsoft Teams, Zalo PC,
// Slack) from executable basename without ever scraping window titles into a meetingKey. Also checks pasted join addresses cleanly.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { listMacMeetingApps } from './macos.ts';
import { classifyBrowserMeetingWindow, classifyWindowCallActivity, isExplicitIdleLobbyTitle } from './meeting-detector.ts';

export interface NativeWindowInfo {
  hwnd: string;
  pid: number;
  exe: string;
  title: string;
}

export type MeetingClientKind = 'zoom' | 'teams' | 'zalo' | 'slack' | 'browser';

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

const KNOWN_CLIENTS: ReadonlySet<MeetingClientKind> = new Set(['zoom', 'teams', 'zalo', 'slack', 'browser']);
const IGNORED_TITLES = new Set(['msctfime ui', 'default ime', 'program manager']);
const CONTROL_WHITESPACE_RE = /[\t\n\r\v\f\u0085\u2028\u2029]+/g;
const DISALLOWED_INVISIBLE_OR_CONTROL_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u180B-\u180E\u2028\u2029\u2800\u3164\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]|[\uFE00-\uFE0F]|[\u{E0100}-\u{E01EF}]/u;
const TITLE_FORBIDDEN_RE =
  /(?:(?!\u200D)(?:[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u180B-\u180E\u2800\u3164\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]|[\uFE00-\uFE0F]|[\u{E0100}-\u{E01EF}]))+/gu;
const NON_EMOJI_ZWJ_RE =
  /(?<![\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}])\u200D|\u200D(?!\p{Extended_Pictographic})/gu;
const FALLBACK_CLUSTER_EXTEND_RE = /\p{M}|\u200D|[\u{1F3FB}-\u{1F3FF}]|[\uFE00-\uFE0F]|[\u{E0100}-\u{E01EF}]/u;
const REGIONAL_INDICATOR_RE = /[\u{1F1E6}-\u{1F1FF}]/u;
const WIN32_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;
const WIN32_UNC_RE = /^(?:\\\\|\/\/)([^\\/]+)[\\/]([^\\/]+)(?:[\\/]|$)/;
const MAX_WINDOW_TITLE_CODE_POINTS = 120;
export const MAX_RAW_WINDOW_TITLE_SCAN_CHARS = 4096;
const MAX_HWND_LENGTH = 64;
const MAX_WIN32_PID = 0xffffffff;
const MAX_JOIN_URL_LENGTH = 500;
export const MAX_EXEC_ARGS = 64;
export const MAX_RAW_WINDOWS = 1024;
export const MAX_OFFERED_WINDOWS = 64;

type OwnPropertyRead =
  | { readonly ok: true; readonly present: true; readonly value: unknown }
  | { readonly ok: true; readonly present: false; readonly value: undefined }
  | { readonly ok: false; readonly present: false; readonly value: undefined };

function isRecordObject(value: unknown): value is object {
  if (value === null || typeof value !== 'object') return false;
  try {
    return !Array.isArray(value);
  } catch {
    return false;
  }
}

function readOwnProperty(obj: object, key: string): OwnPropertyRead {
  try {
    if (!Object.hasOwn(obj, key)) {
      return { ok: true, present: false, value: undefined };
    }
    return { ok: true, present: true, value: (obj as Record<string, unknown>)[key] };
  } catch {
    return { ok: false, present: false, value: undefined };
  }
}

function sliceUtf16Prefix(raw: string, maxUnits: number): string {
  if (raw.length <= maxUnits) return raw;
  let end = maxUnits;
  const lastCode = raw.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    const nextCode = raw.charCodeAt(end);
    if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
      end -= 1;
    }
  }
  return raw.slice(0, end);
}

let cachedSegmenterCtor: unknown;
let cachedSegmenter: Intl.Segmenter | null = null;

function getGraphemeSegmenter(): Intl.Segmenter | null {
  const ctor: unknown = typeof Intl !== 'undefined' ? (Intl as { Segmenter?: unknown }).Segmenter : undefined;
  if (typeof ctor !== 'function') return null;
  if (cachedSegmenter !== null && cachedSegmenterCtor === ctor) return cachedSegmenter;
  try {
    const SegmenterCtor = ctor as typeof Intl.Segmenter;
    cachedSegmenter = new SegmenterCtor(undefined, { granularity: 'grapheme' });
    cachedSegmenterCtor = ctor;
    return cachedSegmenter;
  } catch {
    return null;
  }
}

function countCodePoints(segment: string): number {
  let count = 0;
  for (let i = 0; i < segment.length; i += 1) {
    const code = segment.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < segment.length) {
      const next = segment.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      }
    }
    count += 1;
  }
  return count;
}

function truncateGraphemeSafe(text: string, maxCodePoints: number): string {
  if (text.length <= maxCodePoints) return text;
  const segmenter = getGraphemeSegmenter();
  if (segmenter) {
    try {
      let out = '';
      let usedCodePoints = 0;
      for (const { segment } of segmenter.segment(text)) {
        const segCodePoints = countCodePoints(segment);
        if (usedCodePoints + segCodePoints > maxCodePoints) break;
        out += segment;
        usedCodePoints += segCodePoints;
      }
      if (out.length > 0) return out.trim();
      return Array.from(text).slice(0, maxCodePoints).join('').trim();
    } catch {
      // Fall through to combining-mark/cluster fallback if segment() throws.
    }
  }
  const codePoints = Array.from(text);
  let out = '';
  let usedCodePoints = 0;
  let i = 0;
  while (i < codePoints.length) {
    const first = codePoints[i];
    if (first === undefined) break;
    let end = i + 1;
    if (REGIONAL_INDICATOR_RE.test(first)) {
      const next = codePoints[end];
      if (next !== undefined && REGIONAL_INDICATOR_RE.test(next)) {
        end += 1;
      }
    }
    while (end < codePoints.length) {
      const next = codePoints[end];
      if (next === undefined || !FALLBACK_CLUSTER_EXTEND_RE.test(next)) break;
      end += 1;
      if (next === '\u200D' && end < codePoints.length) {
        end += 1;
      }
    }
    const clusterLen = end - i;
    if (usedCodePoints + clusterLen > maxCodePoints) break;
    for (let j = i; j < end; j += 1) {
      out += codePoints[j] ?? '';
    }
    usedCodePoints += clusterLen;
    i = end;
  }
  if (out.length > 0) return out.trim();
  return codePoints.slice(0, maxCodePoints).join('').trim();
}

function isValidPid(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isInteger(pid) && pid > 0 && pid <= MAX_WIN32_PID;
}

function sanitizeHwnd(rawHwnd: unknown): string | null {
  if (typeof rawHwnd !== 'string') return null;
  if (!rawHwnd.isWellFormed() || DISALLOWED_INVISIBLE_OR_CONTROL_RE.test(rawHwnd)) return null;
  const trimmed = rawHwnd.trim();
  if (!trimmed || trimmed.length > MAX_HWND_LENGTH || /\s/.test(trimmed)) return null;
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
  const bounded = sliceUtf16Prefix(rawTitle, MAX_RAW_WINDOW_TITLE_SCAN_CHARS);
  const collapsed = bounded
    .replace(CONTROL_WHITESPACE_RE, ' ')
    .replace(TITLE_FORBIDDEN_RE, '')
    .replace(NON_EMOJI_ZWJ_RE, '')
    .toWellFormed()
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!collapsed) return '';
  return truncateGraphemeSafe(collapsed, MAX_WINDOW_TITLE_CODE_POINTS);
}

export function classifyMeetingWindow(win: NativeWindowInfo): OfferedWindow | null {
  if (!isRecordObject(win)) return null;
  const exeRead = readOwnProperty(win, 'exe');
  const titleRead = readOwnProperty(win, 'title');
  const pidRead = readOwnProperty(win, 'pid');
  const hwndRead = readOwnProperty(win, 'hwnd');
  if (!exeRead.ok || !titleRead.ok || !pidRead.ok || !hwndRead.ok) return null;
  if (!exeRead.present || !titleRead.present || !pidRead.present || !hwndRead.present) return null;
  const rawExe = exeRead.value;
  const rawTitle = titleRead.value;
  const rawPid = pidRead.value;
  const rawHwnd = hwndRead.value;
  if (typeof rawExe !== 'string' || typeof rawTitle !== 'string') return null;
  if (!isValidPid(rawPid)) return null;
  const cleanHwnd = sanitizeHwnd(rawHwnd);
  if (!cleanHwnd) return null;
  const cleanTitle = sanitizeWindowTitle(rawTitle);
  if (!cleanTitle || IGNORED_TITLES.has(cleanTitle.toLowerCase())) return null;
  const exeKey = rawExe.trim().toLowerCase();
  const match = KNOWN_EXECUTABLES.get(exeKey);
  if (match) {
    return {
      hwnd: cleanHwnd,
      pid: rawPid,
      client: match.client,
      appName: match.appName,
      title: cleanTitle,
    };
  }
  const browserMatch = classifyBrowserMeetingWindow(exeKey, cleanTitle);
  if (!browserMatch) return null;
  return {
    hwnd: cleanHwnd,
    pid: rawPid,
    client: browserMatch.client,
    appName: browserMatch.appName,
    title: cleanTitle,
  };
}

export function selectOfferedWindows(windows: readonly NativeWindowInfo[]): OfferedWindow[] {
  let rawLimit: number;
  try {
    if (!Array.isArray(windows)) return [];
    rawLimit = Math.min(windows.length, MAX_RAW_WINDOWS);
  } catch {
    return [];
  }
  const byPid = new Map<number, { win: OfferedWindow; score: number }>();
  const pidOrder: number[] = [];
  const scoreOf = (w: OfferedWindow): number => {
    const activity = classifyWindowCallActivity(w);
    return activity === 'active-call' ? 2 : activity === 'unknown' ? 1 : 0;
  };
  for (let i = 0; i < rawLimit; i += 1) {
    let rawWin: NativeWindowInfo;
    try {
      if (!Object.hasOwn(windows, i)) continue;
      rawWin = windows[i]!;
    } catch {
      continue;
    }
    const offered = classifyMeetingWindow(rawWin);
    if (!offered) continue;
    const score = scoreOf(offered);
    const existing = byPid.get(offered.pid);
    if (!existing) {
      byPid.set(offered.pid, { win: offered, score });
      pidOrder.push(offered.pid);
    } else if (score > existing.score) {
      byPid.set(offered.pid, { win: offered, score });
    }
  }
  const primary: OfferedWindow[] = [];
  const lobbies: OfferedWindow[] = [];
  for (const pid of pidOrder) {
    const entry = byPid.get(pid);
    if (!entry) continue;
    if (isExplicitIdleLobbyTitle(entry.win.client, entry.win.title)) {
      lobbies.push(entry.win);
    } else {
      primary.push(entry.win);
    }
  }
  const ordered = lobbies.length === 0 ? primary : [...primary, ...lobbies];
  return ordered.length > MAX_OFFERED_WINDOWS ? ordered.slice(0, MAX_OFFERED_WINDOWS) : ordered;
}

function sanitizeOfferedWindow(raw: unknown): OfferedWindow | null {
  if (!isRecordObject(raw)) return null;
  const clientRead = readOwnProperty(raw, 'client');
  const pidRead = readOwnProperty(raw, 'pid');
  const appNameRead = readOwnProperty(raw, 'appName');
  const titleRead = readOwnProperty(raw, 'title');
  const hwndRead = readOwnProperty(raw, 'hwnd');
  if (!clientRead.ok || !pidRead.ok || !appNameRead.ok || !titleRead.ok || !hwndRead.ok) return null;
  if (!clientRead.present || !pidRead.present || !appNameRead.present || !titleRead.present || !hwndRead.present) {
    return null;
  }
  const rawClient = clientRead.value;
  const rawPid = pidRead.value;
  const rawAppName = appNameRead.value;
  const rawTitle = titleRead.value;
  const rawHwnd = hwndRead.value;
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
  rawOptions: {
    isPackaged?: boolean;
    resourcesPath?: string;
    platform?: NodeJS.Platform;
    exists?: (path: string) => boolean;
  } = {},
): string | null {
  if (!isRecordObject(rawOptions)) return null;
  const platformRead = readOwnProperty(rawOptions, 'platform');
  const existsRead = readOwnProperty(rawOptions, 'exists');
  const isPackagedRead = readOwnProperty(rawOptions, 'isPackaged');
  const resourcesPathRead = readOwnProperty(rawOptions, 'resourcesPath');
  if (!platformRead.ok || !existsRead.ok || !isPackagedRead.ok || !resourcesPathRead.ok) {
    return null;
  }
  if (platformRead.present && platformRead.value !== undefined && typeof platformRead.value !== 'string') {
    return null;
  }
  const platform =
    platformRead.present && typeof platformRead.value === 'string'
      ? (platformRead.value as NodeJS.Platform)
      : process.platform;
  if (platform !== 'win32') return null;
  if (existsRead.present && existsRead.value !== undefined && typeof existsRead.value !== 'function') {
    return null;
  }
  const exists =
    existsRead.present && typeof existsRead.value === 'function'
      ? (existsRead.value as (path: string) => boolean)
      : existsSync;
  if (isPackagedRead.present && isPackagedRead.value !== undefined && typeof isPackagedRead.value !== 'boolean') {
    return null;
  }
  const options = {
    isPackaged: isPackagedRead.present ? isPackagedRead.value : undefined,
    resourcesPath: resourcesPathRead.present ? resourcesPathRead.value : undefined,
  };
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
  try {
    if (!Array.isArray(args)) return null;
    const len = args.length;
    if (!Number.isInteger(len) || len < 0 || len > MAX_EXEC_ARGS) return null;
    const safeArgs: string[] = [];
    for (let i = 0; i < len; i += 1) {
      if (!Object.hasOwn(args, i)) return null;
      const arg: unknown = args[i];
      if (typeof arg !== 'string' || !arg.isWellFormed() || DISALLOWED_INVISIBLE_OR_CONTROL_RE.test(arg)) {
        return null;
      }
      safeArgs.push(arg);
    }
    return safeArgs;
  } catch {
    return null;
  }
}

function normalizePositiveBound(value: unknown, fallback: number, max?: number): number {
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
  let invalidOptions = !isRecordObject(options);
  let spawnImpl: typeof spawn = spawn;
  let timeoutMs = DEFAULT_EXEC_HELPER_TIMEOUT_MS;
  let maxStdoutBytes = DEFAULT_EXEC_HELPER_MAX_STDOUT_BYTES;
  let maxStderrBytes = DEFAULT_EXEC_HELPER_MAX_STDERR_BYTES;

  if (!invalidOptions) {
    const spawnImplRead = readOwnProperty(options, 'spawnImpl');
    const timeoutRead = readOwnProperty(options, 'timeoutMs');
    const maxStdoutRead = readOwnProperty(options, 'maxStdoutBytes');
    const maxStderrRead = readOwnProperty(options, 'maxStderrBytes');
    if (!spawnImplRead.ok || !timeoutRead.ok || !maxStdoutRead.ok || !maxStderrRead.ok) {
      invalidOptions = true;
    } else if (
      spawnImplRead.present &&
      spawnImplRead.value !== undefined &&
      typeof spawnImplRead.value !== 'function'
    ) {
      invalidOptions = true;
    } else {
      if (spawnImplRead.present && typeof spawnImplRead.value === 'function') {
        spawnImpl = spawnImplRead.value as typeof spawn;
      }
      timeoutMs = normalizePositiveBound(
        timeoutRead.value,
        DEFAULT_EXEC_HELPER_TIMEOUT_MS,
        MAX_EXEC_HELPER_TIMEOUT_MS,
      );
      maxStdoutBytes = normalizePositiveBound(
        maxStdoutRead.value,
        DEFAULT_EXEC_HELPER_MAX_STDOUT_BYTES,
        MAX_EXEC_HELPER_STDOUT_BYTES,
      );
      maxStderrBytes = normalizePositiveBound(
        maxStderrRead.value,
        DEFAULT_EXEC_HELPER_MAX_STDERR_BYTES,
        MAX_EXEC_HELPER_STDERR_BYTES,
      );
    }
  }

  return (exePath, args) =>
    new Promise((resolve) => {
      if (invalidOptions || !isValidExecExePath(exePath)) {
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
  if (!isRecordObject(options)) return [];
  const platformRead = readOwnProperty(options, 'platform');
  const listMacAppsRead = readOwnProperty(options, 'listMacApps');
  const execRead = readOwnProperty(options, 'exec');
  const exePathRead = readOwnProperty(options, 'exePath');
  if (!platformRead.ok || !listMacAppsRead.ok || !execRead.ok || !exePathRead.ok) {
    return [];
  }
  if (platformRead.present && platformRead.value !== undefined && typeof platformRead.value !== 'string') {
    return [];
  }
  const platform =
    platformRead.present && typeof platformRead.value === 'string'
      ? (platformRead.value as NodeJS.Platform)
      : process.platform;
  if (platform === 'darwin') {
    if (
      listMacAppsRead.present &&
      listMacAppsRead.value !== undefined &&
      typeof listMacAppsRead.value !== 'function'
    ) {
      return [];
    }
    const macRunner =
      listMacAppsRead.present && typeof listMacAppsRead.value === 'function'
        ? (listMacAppsRead.value as () => Promise<OfferedWindow[]>)
        : listMacMeetingApps;
    try {
      const apps = await macRunner();
      if (!Array.isArray(apps)) return [];
      const seenPids = new Set<number>();
      const out: OfferedWindow[] = [];
      const rawLimit = Math.min(apps.length, MAX_RAW_WINDOWS);
      for (let i = 0; i < rawLimit; i += 1) {
        if (out.length >= MAX_OFFERED_WINDOWS) break;
        let rawApp: unknown;
        try {
          if (!Object.hasOwn(apps, i)) continue;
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
  if (execRead.present && execRead.value !== undefined && typeof execRead.value !== 'function') {
    return [];
  }
  const execRunner =
    execRead.present && typeof execRead.value === 'function'
      ? (execRead.value as ExecHelper)
      : defaultExecHelper;
  const exePath =
    !exePathRead.present || exePathRead.value === undefined
      ? resolveHelperExePath(
          platformRead.present && typeof platformRead.value === 'string'
            ? { platform: platformRead.value as NodeJS.Platform }
            : undefined,
        )
      : exePathRead.value;
  if (!isValidHelperPath(exePath, platform)) return [];
  let res: unknown;
  try {
    res = await execRunner(exePath, ['--list-windows']);
  } catch {
    return [];
  }
  if (!isRecordObject(res)) return [];
  const codeRead = readOwnProperty(res, 'code');
  const stdoutRead = readOwnProperty(res, 'stdout');
  if (
    !codeRead.ok ||
    !codeRead.present ||
    codeRead.value !== 0 ||
    !stdoutRead.ok ||
    !stdoutRead.present ||
    typeof stdoutRead.value !== 'string' ||
    !stdoutRead.value.trim()
  ) {
    return [];
  }
  try {
    const parsed = JSON.parse(stdoutRead.value) as unknown;
    if (!Array.isArray(parsed)) return [];
    const normalized: NativeWindowInfo[] = [];
    const rawLimit = Math.min(parsed.length, MAX_RAW_WINDOWS);
    for (let i = 0; i < rawLimit; i += 1) {
      const item = parsed[i];
      if (isRecordObject(item)) {
        const rec = item as Record<string, unknown>;
        if (
          Object.hasOwn(rec, 'hwnd') &&
          Object.hasOwn(rec, 'pid') &&
          Object.hasOwn(rec, 'exe') &&
          Object.hasOwn(rec, 'title') &&
          typeof rec.hwnd === 'string' &&
          typeof rec.pid === 'number' &&
          typeof rec.exe === 'string' &&
          typeof rec.title === 'string'
        ) {
          normalized.push({ hwnd: rec.hwnd, pid: rec.pid, exe: rec.exe, title: rec.title });
        }
      }
    }
    return selectOfferedWindows(normalized);
  } catch {
    return [];
  }
}
