// SPDX-License-Identifier: AGPL-3.0-only
// Smarter active-meeting window ranking, safe browser active-call recognition (Google Meet, Zoom web, Teams web),
// and cooldown-aware idle polling for Ludy Desktop (#12818, Initiative 4I-2).
// Privacy invariant: window titles are used ONLY for local UI display and active-call ranking, NEVER scraped into meetingKey or joinUrl.
import type { MeetingClientKind, OfferedWindow } from './windows.ts';

export type MeetingCallActivity = 'active-call' | 'unknown' | 'idle-lobby';

export interface BrowserMeetingMatch {
  readonly client: 'browser';
  readonly appName: string;
  readonly callState: 'active-call';
}

export interface DetectedMeetingCandidate {
  /** Stable per-app cooldown key (client + appName, never window title or meeting URL). */
  readonly key: string;
  readonly pid: number;
  readonly client: MeetingClientKind;
  readonly appName: string;
  /** Sanitized display label for Home / Consent UI only. */
  readonly label: string;
  readonly callState: 'active-call' | 'unknown';
  readonly detectedAtMs: number;
}

export interface ActiveMeetingPollResult {
  readonly windows: readonly OfferedWindow[];
  readonly activeCallClients?: ReadonlySet<MeetingClientKind> | undefined;
}

export interface ActiveMeetingDetectorState {
  readonly windows: readonly OfferedWindow[];
  readonly candidate: DetectedMeetingCandidate | null;
}

export interface ActiveMeetingDetectorDeps {
  listWindows: () => Promise<ActiveMeetingPollResult | readonly OfferedWindow[]>;
  isIdle: () => boolean;
  platform?: NodeJS.Platform | undefined;
  intervalMs?: number | undefined;
  cooldownMs?: number | undefined;
  now?: (() => number) | undefined;
  setInterval?: ((cb: () => void, ms: number) => unknown) | undefined;
  clearInterval?: ((handle: unknown) => void) | undefined;
  onChange?: ((state: ActiveMeetingDetectorState) => void) | undefined;
  log?: ((message: string) => void) | undefined;
}

export interface ActiveMeetingDetector {
  start(): void;
  stop(): void;
  suspend(): void;
  resume(): void;
  pollNow(): Promise<ActiveMeetingDetectorState>;
  snooze(key?: string): void;
  resetForSessionChange(): void;
  current(): ActiveMeetingDetectorState;
}

export const DEFAULT_MEETING_POLL_INTERVAL_MS = 10_000;
export const MIN_MEETING_POLL_INTERVAL_MS = 2_000;
export const MAX_MEETING_POLL_INTERVAL_MS = 120_000;
export const DEFAULT_MEETING_COOLDOWN_MS = 30 * 60_000;
export const MIN_MEETING_COOLDOWN_MS = 60_000;
export const MAX_MEETING_COOLDOWN_MS = 24 * 60 * 60_000;
const MAX_COOLDOWN_KEYS = 32;
const MAX_LABEL_CODE_POINTS = 100;

const BROWSER_EXECUTABLES: ReadonlySet<string> = new Set([
  'chrome.exe',
  'msedge.exe',
  'brave.exe',
  'firefox.exe',
  'arc.exe',
  'opera.exe',
  'vivaldi.exe',
  'chromium.exe',
  'google chrome',
  'microsoft edge',
  'brave browser',
  'firefox',
  'arc',
  'safari',
]);

// Strips trailing browser name (supports "-", en dash, Firefox em dash \u2014, "|") plus optional Edge tab-count suffix ("and 3 more pages").
const BROWSER_NAME_SUFFIX_RE =
  /(?:\s+(?:and|và)\s+\d+\s+more\s+pages?|\s+và\s+\d+\s+trang\s+khác)?\s*[-–\u2014|]\s*(?:google chrome|microsoft edge|brave|mozilla firefox|firefox|arc|opera|vivaldi|chromium|safari)\s*$/iu;
// Optional trailing browser profile segment (e.g. " - Work" or " - Personal"), only applied as a fallback after browser name removal.
const BROWSER_PROFILE_SUFFIX_RE = /\s*[-–\u2014]\s*[^-–\u2014|]{1,32}$/u;

// Explicit idle/lobby window titles that should rank below active calls and never trigger an active-call prompt on desktop.
const EXPLICIT_IDLE_LOBBY_TITLES: Readonly<Record<MeetingClientKind, ReadonlySet<string>>> = {
  zoom: new Set(['zoom', 'zoom workplace', 'zoom cloud meetings', 'zoom client', 'zoom home']),
  teams: new Set([
    'microsoft teams',
    'microsoft teams classic',
    'teams',
    'chat | microsoft teams',
    'activity | microsoft teams',
    'calendar | microsoft teams',
    'files | microsoft teams',
    'teams | microsoft teams',
    'trò chuyện | microsoft teams',
    'hoạt động | microsoft teams',
    'lịch | microsoft teams',
    'tệp | microsoft teams',
  ]),
  zalo: new Set(['zalo', 'zalo pc', 'zalo web']),
  slack: new Set(['slack']),
  browser: new Set(['google meet', 'meet', 'zoom', 'zoom workplace', 'microsoft teams', 'teams']),
};

const TEAMS_LOBBY_SECTION_PREFIX_RE =
  /^(?:chat|activity|calendar|files|teams|apps|calls|assignments|trò chuyện|hoạt động|lịch|tệp|cuộc gọi)(?:\s*\(\d+\))?\s*\|/iu;

// Active Google Meet tab title in browsers: "Meet - abc-defg-hij" or "Meet - Weekly Sync" (never bare "Google Meet" landing page).
const BROWSER_MEET_ACTIVE_RE = /^meet\s*(?:[-–:])\s*\S+/iu;
// Active Zoom web call tab title: "Zoom Meeting" or "Zoom Webinar" (optionally with meeting name).
const BROWSER_ZOOM_ACTIVE_RE = /^(?:zoom\s+(?:meeting|webinar)|cuộc họp\s+zoom)(?:\s*[-–:|]\s*.+)?$/iu;
// Active Teams web call tab title: "<subject> | Microsoft Teams" with call/meeting indicator and not an idle Chat/Calendar/Activity tab.
const BROWSER_TEAMS_ACTIVE_RE = /^(.+?)\s*\|\s*microsoft teams$/iu;
const TEAMS_WEB_CALL_INDICATOR_RE =
  /\b(?:call|meeting|huddle|standup|sync|cuộc gọi|cuộc họp|gọi video|gọi thoại)\b/iu;

// Active native call title signals per client.
const ZOOM_NATIVE_ACTIVE_RE = /\b(?:zoom\s+(?:meeting|webinar|call)|cuộc họp\s+zoom|meeting\s+controls)\b/iu;
const ZALO_NATIVE_ACTIVE_RE = /\b(?:zalo\s+(?:call|video)|cuộc gọi|cuoc goi|video\s+call|voice\s+call|gọi\s+(?:thoại|video))\b/iu;
const SLACK_NATIVE_ACTIVE_RE = /\b(?:huddle|slack\s+call|cuộc gọi)\b/iu;
const TEAMS_NATIVE_ACTIVE_RE =
  /(?:\|\s*microsoft teams$|\b(?:call|meeting|cuộc gọi|cuộc họp|gọi video|gọi thoại)\b)/iu;

function normalizeTitleForMatch(raw: string): string {
  return raw.normalize('NFC').replace(/\s+/gu, ' ').trim();
}

function stripBrowserSuffix(title: string): string {
  return title.replace(BROWSER_NAME_SUFFIX_RE, '').trim();
}

function matchBrowserTabTitle(tabTitle: string): BrowserMeetingMatch | null {
  if (!tabTitle) return null;
  const lowerTab = tabTitle.toLowerCase();
  if (EXPLICIT_IDLE_LOBBY_TITLES.browser.has(lowerTab)) return null;

  if (BROWSER_MEET_ACTIVE_RE.test(tabTitle)) {
    return { client: 'browser', appName: 'Google Meet', callState: 'active-call' };
  }
  if (BROWSER_ZOOM_ACTIVE_RE.test(tabTitle)) {
    return { client: 'browser', appName: 'Zoom (Web)', callState: 'active-call' };
  }
  const teamsMatch = BROWSER_TEAMS_ACTIVE_RE.exec(tabTitle);
  if (teamsMatch?.[1]) {
    const prefix = teamsMatch[1].trim();
    if (
      prefix.length > 0 &&
      !TEAMS_LOBBY_SECTION_PREFIX_RE.test(tabTitle) &&
      TEAMS_WEB_CALL_INDICATOR_RE.test(prefix)
    ) {
      return { client: 'browser', appName: 'Microsoft Teams (Web)', callState: 'active-call' };
    }
  }
  return null;
}

/**
 * Classifies a visible browser window as an active Google Meet, Zoom web, or Microsoft Teams web call.
 * Returns null for idle landing/lobby pages (such as bare "Google Meet") and ordinary tabs.
 * Never extracts URLs or titles into a meetingKey.
 */
export function classifyBrowserMeetingWindow(exeBase: string, cleanTitle: string): BrowserMeetingMatch | null {
  if (typeof exeBase !== 'string' || typeof cleanTitle !== 'string') return null;
  const normalizedExe = exeBase.trim().toLowerCase();
  if (!BROWSER_EXECUTABLES.has(normalizedExe)) return null;
  const normalizedTitle = normalizeTitleForMatch(cleanTitle);
  if (!normalizedTitle) return null;
  const tabTitle = stripBrowserSuffix(normalizedTitle);
  if (!tabTitle) return null;

  const direct = matchBrowserTabTitle(tabTitle);
  if (direct) return direct;

  // Fallback for browsers that append a profile name before the browser name (e.g. "Zoom Meeting - Work - Microsoft Edge").
  // Never strip a trailing segment that belongs to "Meet - <name>" or "| Microsoft Teams".
  if (/\|\s*microsoft teams$/iu.test(tabTitle) || /^meet\s*[-–:]/iu.test(tabTitle)) {
    return null;
  }
  const withoutProfile = tabTitle.replace(BROWSER_PROFILE_SUFFIX_RE, '').trim();
  if (!withoutProfile || withoutProfile === tabTitle) return null;
  // Also handle Edge tab-count suffix placed before the profile segment ("Zoom Meeting and 3 more pages - Work").
  const withoutEdgePages = withoutProfile
    .replace(/\s+(?:and\s+\d+\s+more\s+pages?|và\s+\d+\s+trang\s+khác)$/iu, '')
    .trim();
  return matchBrowserTabTitle(withoutEdgePages);
}

/** Returns true only for known idle lobby titles (used to demote lobbies behind active call windows). */
export function isExplicitIdleLobbyTitle(client: MeetingClientKind, title: string): boolean {
  if (typeof title !== 'string') return false;
  const normalized = normalizeTitleForMatch(title).toLowerCase();
  if (!normalized) return false;
  if (client === 'browser') {
    const tabTitle = stripBrowserSuffix(normalized).toLowerCase();
    return EXPLICIT_IDLE_LOBBY_TITLES.browser.has(tabTitle) || TEAMS_LOBBY_SECTION_PREFIX_RE.test(tabTitle);
  }
  if (EXPLICIT_IDLE_LOBBY_TITLES[client].has(normalized)) return true;
  if (client === 'teams' && TEAMS_LOBBY_SECTION_PREFIX_RE.test(normalized)) return true;
  return false;
}

/** Classifies whether a recognized meeting window looks like an active call, unknown meeting window, or idle lobby. */
export function classifyWindowCallActivity(
  window: OfferedWindow,
  options?: { activeCallClients?: ReadonlySet<MeetingClientKind> | undefined },
): MeetingCallActivity {
  if (window.client === 'browser') {
    return isExplicitIdleLobbyTitle('browser', window.title) ? 'idle-lobby' : 'active-call';
  }
  if (options?.activeCallClients?.has(window.client)) {
    return 'active-call';
  }
  if (isExplicitIdleLobbyTitle(window.client, window.title)) {
    return 'idle-lobby';
  }
  const normalized = normalizeTitleForMatch(window.title);
  if (!normalized) return 'unknown';
  switch (window.client) {
    case 'zoom':
      return ZOOM_NATIVE_ACTIVE_RE.test(normalized) ? 'active-call' : 'unknown';
    case 'zalo':
      return ZALO_NATIVE_ACTIVE_RE.test(normalized) ? 'active-call' : 'unknown';
    case 'slack':
      return SLACK_NATIVE_ACTIVE_RE.test(normalized) ? 'active-call' : 'unknown';
    case 'teams':
      return TEAMS_NATIVE_ACTIVE_RE.test(normalized) ? 'active-call' : 'unknown';
  }
}

function activityScore(activity: MeetingCallActivity): number {
  if (activity === 'active-call') return 2;
  if (activity === 'unknown') return 1;
  return 0;
}

/** Stable-sorts offered windows so active call windows always appear above neutral windows and idle lobbies. */
export function rankMeetingWindows(
  windows: readonly OfferedWindow[],
  options?: { activeCallClients?: ReadonlySet<MeetingClientKind> | undefined },
): OfferedWindow[] {
  if (!Array.isArray(windows) || windows.length <= 1) return Array.isArray(windows) ? [...windows] : [];
  return windows
    .map((win, index) => ({
      win,
      index,
      score: activityScore(classifyWindowCallActivity(win, options)),
    }))
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index))
    .map((entry) => entry.win);
}

/** Stable cooldown key scoped strictly to client + appName (never includes raw window title or URL). */
export function buildDetectedMeetingKey(window: Pick<OfferedWindow, 'client' | 'appName'>): string {
  const app = normalizeTitleForMatch(window.appName).toLowerCase() || window.client;
  return `${window.client}:${app}`;
}

function clampLabel(raw: string): string {
  const normalized = normalizeTitleForMatch(raw);
  if (!normalized) return '';
  const cps = Array.from(normalized);
  return cps.length <= MAX_LABEL_CODE_POINTS ? normalized : cps.slice(0, MAX_LABEL_CODE_POINTS).join('').trimEnd();
}

function formatCandidateLabel(window: OfferedWindow): string {
  const appName = clampLabel(window.appName);
  const title = clampLabel(window.title);
  if (!title || title.toLowerCase() === appName.toLowerCase()) return appName;
  if (window.client === 'browser') {
    const tabTitle = clampLabel(stripBrowserSuffix(title));
    if (!tabTitle || tabTitle.toLowerCase() === appName.toLowerCase()) return appName;
    if (tabTitle.toLowerCase().includes(appName.toLowerCase())) return tabTitle;
    return clampLabel(`${appName}: ${tabTitle}`);
  }
  return clampLabel(`${appName}: ${title}`);
}

/**
 * Picks the best active-meeting candidate to offer in Home's quick-start card.
 * Filters out explicit idle lobbies on Windows/Linux; on macOS (where `ps` has no window titles),
 * prioritizes confirmed active calls (such as Zoom with CptHost) while still allowing running native apps with per-app snooze.
 */
export function selectDetectedMeetingCandidate(
  windows: readonly OfferedWindow[],
  options?: {
    activeCallClients?: ReadonlySet<MeetingClientKind> | undefined;
    platform?: NodeJS.Platform | undefined;
    nowMs?: number | undefined;
    cooldownUntilByKey?: ReadonlyMap<string, number> | undefined;
  },
): DetectedMeetingCandidate | null {
  if (!Array.isArray(windows) || windows.length === 0) return null;
  const nowMs =
    typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs) ? Math.floor(options.nowMs) : Date.now();
  const platform = options?.platform ?? process.platform;
  const ranked = rankMeetingWindows(windows, { activeCallClients: options?.activeCallClients });

  for (const win of ranked) {
    const callState = classifyWindowCallActivity(win, { activeCallClients: options?.activeCallClients });
    const key = buildDetectedMeetingKey(win);
    const cooldownUntil = options?.cooldownUntilByKey?.get(key);
    if (cooldownUntil !== undefined && nowMs < cooldownUntil) continue;

    if (callState === 'active-call') {
      return {
        key,
        pid: win.pid,
        client: win.client,
        appName: clampLabel(win.appName) || win.appName,
        label: formatCandidateLabel(win),
        callState: 'active-call',
        detectedAtMs: nowMs,
      };
    }

    // On macOS, shell-free `ps` only reports running app bundles without window titles (zero Accessibility prompt).
    // When no stronger active-call signal is present, surface the running meeting app with per-app snooze support.
    if (platform === 'darwin' && win.client !== 'browser') {
      return {
        key,
        pid: win.pid,
        client: win.client,
        appName: clampLabel(win.appName) || win.appName,
        label: formatCandidateLabel(win),
        callState: 'unknown',
        detectedAtMs: nowMs,
      };
    }
  }
  return null;
}

function clampMs(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function unrefTimer(timer: unknown): void {
  try {
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
      const fn = (timer as { unref?: unknown }).unref;
      if (typeof fn === 'function') fn.call(timer);
    }
  } catch {
    // ignore timer unref failure
  }
}

function sameState(a: ActiveMeetingDetectorState, b: ActiveMeetingDetectorState): boolean {
  if (a.windows.length !== b.windows.length) return false;
  for (let i = 0; i < a.windows.length; i += 1) {
    const wa = a.windows[i]!;
    const wb = b.windows[i]!;
    if (wa.pid !== wb.pid || wa.client !== wb.client || wa.appName !== wb.appName || wa.title !== wb.title) {
      return false;
    }
  }
  const ca = a.candidate;
  const cb = b.candidate;
  if (ca === null && cb === null) return true;
  if (ca === null || cb === null) return false;
  return (
    ca.key === cb.key &&
    ca.pid === cb.pid &&
    ca.client === cb.client &&
    ca.appName === cb.appName &&
    ca.label === cb.label &&
    ca.callState === cb.callState
  );
}

/**
 * Cooldown-aware idle poller for active meetings.
 * Strictly pauses while recording, uploading, preparing, or in consent; clears stale results across session switches and snoozes.
 */
export function createActiveMeetingDetector(deps: ActiveMeetingDetectorDeps): ActiveMeetingDetector {
  const intervalMs = clampMs(
    deps.intervalMs,
    DEFAULT_MEETING_POLL_INTERVAL_MS,
    MIN_MEETING_POLL_INTERVAL_MS,
    MAX_MEETING_POLL_INTERVAL_MS,
  );
  const cooldownMs = clampMs(
    deps.cooldownMs,
    DEFAULT_MEETING_COOLDOWN_MS,
    MIN_MEETING_COOLDOWN_MS,
    MAX_MEETING_COOLDOWN_MS,
  );
  const platform = deps.platform ?? process.platform;
  const now = deps.now ?? (() => Date.now());
  const setTimer = deps.setInterval ?? ((cb: () => void, ms: number) => setInterval(cb, ms));
  const clearTimer = deps.clearInterval ?? ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>));
  const log = deps.log ?? (() => undefined);

  const cooldowns = new Map<string, number>();
  let state: ActiveMeetingDetectorState = { windows: [], candidate: null };
  let timer: unknown = null;
  let started = false;
  let suspended = false;
  let polling = false;
  let gen = 0;

  const emitIfChanged = (next: ActiveMeetingDetectorState): void => {
    if (sameState(state, next)) return;
    state = next;
    try {
      deps.onChange?.(state);
    } catch (error) {
      log(`active meeting detector onChange failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const pruneCooldowns = (nowMs: number): void => {
    for (const [k, until] of cooldowns.entries()) {
      if (nowMs >= until) cooldowns.delete(k);
    }
    while (cooldowns.size > MAX_COOLDOWN_KEYS) {
      const oldest = cooldowns.keys().next().value;
      if (oldest === undefined) break;
      cooldowns.delete(oldest);
    }
  };

  const isIdleSafe = (): boolean => {
    try {
      return deps.isIdle() === true;
    } catch {
      return false;
    }
  };

  async function pollNow(): Promise<ActiveMeetingDetectorState> {
    if (suspended) return state;
    if (!isIdleSafe()) {
      if (state.candidate !== null) {
        emitIfChanged({ windows: state.windows, candidate: null });
      }
      return state;
    }
    if (polling) return state;
    polling = true;
    const pollGen = gen;
    try {
      const rawResult = await deps.listWindows();
      if (pollGen !== gen || suspended) return state;
      if (!isIdleSafe()) {
        if (state.candidate !== null) {
          emitIfChanged({ windows: state.windows, candidate: null });
        }
        return state;
      }
      const rawWindows = Array.isArray(rawResult)
        ? rawResult
        : rawResult && typeof rawResult === 'object' && Array.isArray((rawResult as ActiveMeetingPollResult).windows)
          ? (rawResult as ActiveMeetingPollResult).windows
          : [];
      const activeCallClients =
        !Array.isArray(rawResult) && rawResult && typeof rawResult === 'object'
          ? (rawResult as ActiveMeetingPollResult).activeCallClients
          : undefined;
      const nowMs = now();
      pruneCooldowns(nowMs);
      const ranked = rankMeetingWindows(rawWindows, { activeCallClients });
      const candidate = selectDetectedMeetingCandidate(ranked, {
        activeCallClients,
        platform,
        nowMs,
        cooldownUntilByKey: cooldowns,
      });
      emitIfChanged({ windows: ranked, candidate });
      return state;
    } catch (error) {
      log(`active meeting poll failed: ${error instanceof Error ? error.message : String(error)}`);
      return state;
    } finally {
      polling = false;
    }
  }

  const startTimer = (): void => {
    if (timer !== null) return;
    timer = setTimer(() => {
      void pollNow();
    }, intervalMs);
    unrefTimer(timer);
  };

  const stopTimer = (): void => {
    if (timer === null) return;
    try {
      clearTimer(timer);
    } catch {
      // ignore clearTimer error
    }
    timer = null;
  };

  return {
    start() {
      if (started) return;
      started = true;
      suspended = false;
      startTimer();
    },
    stop() {
      started = false;
      suspended = false;
      gen += 1;
      stopTimer();
    },
    suspend() {
      if (suspended) return;
      suspended = true;
      gen += 1;
      stopTimer();
    },
    resume() {
      if (!suspended) return;
      suspended = false;
      if (started) {
        startTimer();
        void pollNow();
      }
    },
    pollNow,
    snooze(key?: string) {
      const targetKey = typeof key === 'string' && key.trim().length > 0 ? key.trim() : state.candidate?.key;
      if (!targetKey) return;
      const nowMs = now();
      pruneCooldowns(nowMs);
      cooldowns.set(targetKey, nowMs + cooldownMs);
      gen += 1;
      if (state.candidate?.key === targetKey) {
        emitIfChanged({ windows: state.windows, candidate: null });
      }
    },
    resetForSessionChange() {
      gen += 1;
      cooldowns.clear();
      emitIfChanged({ windows: [], candidate: null });
    },
    current() {
      return state;
    },
  };
}
