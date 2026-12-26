// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for smarter active-meeting detection, window ranking, browser active-call recognition,
// macOS CptHost active-call promotion, and cooldown-aware idle polling (#12818, Initiative 4I-2).
import { describe, expect, it } from 'vitest';
import { detectMacActiveCallClients, listMacMeetingAppsWithSignals } from '../src/capture/macos.ts';
import {
  DEFAULT_MEETING_COOLDOWN_MS,
  buildDetectedMeetingKey,
  classifyBrowserMeetingWindow,
  classifyWindowCallActivity,
  createActiveMeetingDetector,
  isExplicitIdleLobbyTitle,
  rankMeetingWindows,
  selectDetectedMeetingCandidate,
} from '../src/capture/meeting-detector.ts';
import type { OfferedWindow } from '../src/capture/windows.ts';

const win = (over: Partial<OfferedWindow> & Pick<OfferedWindow, 'pid' | 'client' | 'appName' | 'title'>): OfferedWindow => ({
  hwnd: `0x${over.pid.toString(16)}`,
  ...over,
});

describe('classifyBrowserMeetingWindow and idle-lobby ranking (#12818)', () => {
  it('detects active Google Meet, Zoom web, and Microsoft Teams web call windows across browsers', () => {
    expect(classifyBrowserMeetingWindow('chrome.exe', 'Meet - abc-defg-hij - Google Chrome')).toEqual({
      client: 'browser',
      appName: 'Google Meet',
      callState: 'active-call',
    });
    expect(classifyBrowserMeetingWindow('chrome.exe', 'Meet - Weekly Sync - Google Chrome')).toEqual({
      client: 'browser',
      appName: 'Google Meet',
      callState: 'active-call',
    });
    expect(classifyBrowserMeetingWindow('msedge.exe', 'Zoom Meeting - Work - Microsoft Edge')).toEqual({
      client: 'browser',
      appName: 'Zoom (Web)',
      callState: 'active-call',
    });
    expect(classifyBrowserMeetingWindow('msedge.exe', 'Zoom Meeting and 3 more pages - Work - Microsoft Edge')).toEqual({
      client: 'browser',
      appName: 'Zoom (Web)',
      callState: 'active-call',
    });
    expect(classifyBrowserMeetingWindow('brave.exe', 'Weekly Sync Call | Microsoft Teams - Brave')).toEqual({
      client: 'browser',
      appName: 'Microsoft Teams (Web)',
      callState: 'active-call',
    });
    expect(classifyBrowserMeetingWindow('firefox.exe', 'Cuộc họp chốt giá | Microsoft Teams \u2014 Mozilla Firefox')).toEqual({
      client: 'browser',
      appName: 'Microsoft Teams (Web)',
      callState: 'active-call',
    });
  });

  it('rejects bare landing/lobby browser pages, non-call Teams tabs, and non-browser executables', () => {
    expect(classifyBrowserMeetingWindow('chrome.exe', 'Google Meet')).toBeNull();
    expect(classifyBrowserMeetingWindow('chrome.exe', 'Google Meet - Google Chrome')).toBeNull();
    expect(classifyBrowserMeetingWindow('chrome.exe', 'Chat | Microsoft Teams - Google Chrome')).toBeNull();
    expect(classifyBrowserMeetingWindow('msedge.exe', 'Calendar (2) | Microsoft Teams - Microsoft Edge')).toBeNull();
    expect(classifyBrowserMeetingWindow('chrome.exe', 'Docs - Google Chrome')).toBeNull();
    expect(classifyBrowserMeetingWindow('notepad.exe', 'Meet - abc-defg-hij - Google Chrome')).toBeNull();
  });

  it('classifies active calls above neutral windows and explicit idle lobbies with stable ordering', () => {
    expect(isExplicitIdleLobbyTitle('zoom', 'Zoom Workplace')).toBe(true);
    expect(isExplicitIdleLobbyTitle('teams', 'Chat | Microsoft Teams')).toBe(true);
    expect(isExplicitIdleLobbyTitle('teams', 'Trò chuyện (3) | Microsoft Teams')).toBe(true);
    expect(isExplicitIdleLobbyTitle('zalo', 'Zalo')).toBe(true);
    expect(isExplicitIdleLobbyTitle('zoom', 'Zoom Meeting')).toBe(false);

    const idleZoom = win({ pid: 10, client: 'zoom', appName: 'Zoom', title: 'Zoom Workplace' });
    const idleTeams = win({ pid: 11, client: 'teams', appName: 'Microsoft Teams', title: 'Chat | Microsoft Teams' });
    const unknownZalo = win({ pid: 12, client: 'zalo', appName: 'Zalo', title: 'Khách hàng A' });
    const activeMeet = win({
      pid: 13,
      client: 'browser',
      appName: 'Google Meet',
      title: 'Meet - xyz-uvwx-yz - Google Chrome',
    });
    const activeZoom = win({ pid: 14, client: 'zoom', appName: 'Zoom', title: 'Zoom Meeting' });

    expect(classifyWindowCallActivity(idleZoom)).toBe('idle-lobby');
    expect(classifyWindowCallActivity(unknownZalo)).toBe('unknown');
    expect(classifyWindowCallActivity(activeMeet)).toBe('active-call');
    expect(classifyWindowCallActivity(activeZoom)).toBe('active-call');

    const ranked = rankMeetingWindows([idleZoom, unknownZalo, idleTeams, activeMeet, activeZoom]);
    expect(ranked.map((w) => w.pid)).toEqual([13, 14, 12, 10, 11]);
  });

  it('preserves privacy invariant: cooldown keys never contain raw window titles or meeting URLs', () => {
    const secretTitle = 'Meet - secret-room-999 - https://meet.google.com/abc-defg-hij';
    const key = buildDetectedMeetingKey({ client: 'browser', appName: 'Google Meet' });
    expect(key).toBe('browser:google meet');
    expect(key).not.toContain('secret-room-999');
    expect(key).not.toContain('meet.google.com');

    const candidate = selectDetectedMeetingCandidate(
      [win({ pid: 20, client: 'browser', appName: 'Google Meet', title: secretTitle })],
      { platform: 'win32', nowMs: 1_000 },
    );
    expect(candidate?.key).toBe('browser:google meet');
    expect(candidate?.pid).toBe(20);
    expect(candidate?.callState).toBe('active-call');
  });

  it('skips idle lobbies on Windows and honors activeCallClients + cooldown map on macOS', () => {
    const idleZoom = win({ pid: 30, client: 'zoom', appName: 'Zoom', title: 'Zoom Workplace' });
    expect(selectDetectedMeetingCandidate([idleZoom], { platform: 'win32', nowMs: 10_000 })).toBeNull();

    const macSlack = win({ pid: 31, client: 'slack', appName: 'Slack', title: 'Slack' });
    const macZoom = win({ pid: 32, client: 'zoom', appName: 'Zoom', title: 'Zoom' });
    const activeSet = new Set<'zoom'>(['zoom']);

    const promoted = selectDetectedMeetingCandidate([macSlack, macZoom], {
      platform: 'darwin',
      activeCallClients: activeSet,
      nowMs: 10_000,
    });
    expect(promoted).toMatchObject({ key: 'zoom:zoom', pid: 32, callState: 'active-call' });

    // When Zoom is snoozed, falls back to running Slack app on macOS as unknown callState.
    const cooldowns = new Map<string, number>([['zoom:zoom', 10_000 + DEFAULT_MEETING_COOLDOWN_MS]]);
    const fallback = selectDetectedMeetingCandidate([macSlack, macZoom], {
      platform: 'darwin',
      activeCallClients: activeSet,
      nowMs: 15_000,
      cooldownUntilByKey: cooldowns,
    });
    expect(fallback).toMatchObject({ key: 'slack:slack', pid: 31, callState: 'unknown' });
  });
});

describe('macOS CptHost active-call detection (#12818)', () => {
  it('promotes Zoom ahead of idle apps via a single shell-free ps invocation without Accessibility prompts', async () => {
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const psOutput = [
      '  201 /Applications/Slack.app/Contents/MacOS/Slack',
      '  202 /Applications/zoom.us.app/Contents/MacOS/zoom.us',
      '  203 /Applications/zoom.us.app/Contents/Frameworks/CptHost.app/Contents/MacOS/CptHost',
      '  204 /Applications/Zalo.app/Contents/MacOS/Zalo',
    ].join('\n');

    expect(detectMacActiveCallClients(psOutput).has('zoom')).toBe(true);

    const res = await listMacMeetingAppsWithSignals({
      platform: 'darwin',
      execPs: async (cmd, args) => {
        calls.push({ cmd, args });
        return { stdout: psOutput };
      },
    });
    expect(calls).toEqual([{ cmd: 'ps', args: ['-axo', 'pid=,comm='] }]);
    expect(res.activeCallClients.has('zoom')).toBe(true);
    expect(res.apps.map((w) => w.client)).toEqual(['zoom', 'slack', 'zalo']);
  });
});

describe('createActiveMeetingDetector cooldown, busy pause, and race guards (#12818)', () => {
  it('pauses strictly when busy, enforces 30-minute per-app snooze, handles suspend/resume, and resets on session change', async () => {
    let nowMs = 100_000;
    let idle = true;
    const changes: Array<string | null> = [];
    const activeZoom = win({ pid: 401, client: 'zoom', appName: 'Zoom', title: 'Zoom Meeting' });
    const activeMeet = win({
      pid: 402,
      client: 'browser',
      appName: 'Google Meet',
      title: 'Meet - abc-defg-hij - Google Chrome',
    });
    let currentList: OfferedWindow[] = [activeZoom];
    let pollCalls = 0;

    let timerCb: (() => void) | null = null;
    let clearedTimers = 0;

    const detector = createActiveMeetingDetector({
      platform: 'win32',
      now: () => nowMs,
      isIdle: () => idle,
      listWindows: async () => {
        pollCalls += 1;
        return currentList;
      },
      setInterval: (cb) => {
        timerCb = cb;
        return { id: 1 };
      },
      clearInterval: () => {
        clearedTimers += 1;
        timerCb = null;
      },
      onChange: (state) => {
        changes.push(state.candidate?.key ?? null);
      },
    });

    detector.start();
    expect(timerCb).not.toBeNull();
    await detector.pollNow();
    expect(detector.current().candidate).toMatchObject({ key: 'zoom:zoom', pid: 401 });

    // Snoozing Zoom suppresses it for 30 minutes immediately without affecting other apps.
    detector.snooze();
    expect(detector.current().candidate).toBeNull();
    await detector.pollNow();
    expect(detector.current().candidate).toBeNull();

    // Another app (Google Meet) still surfaces while Zoom is snoozed.
    currentList = [activeZoom, activeMeet];
    await detector.pollNow();
    expect(detector.current().candidate).toMatchObject({ key: 'browser:google meet', pid: 402 });

    // Entering recording/upload/consent pauses polling completely and clears candidate immediately.
    idle = false;
    const callsBeforeBusy = pollCalls;
    await detector.pollNow();
    expect(pollCalls).toBe(callsBeforeBusy);
    expect(detector.current().candidate).toBeNull();

    // Returning to idle after 30 minutes allows Zoom again.
    idle = true;
    currentList = [activeZoom];
    nowMs += DEFAULT_MEETING_COOLDOWN_MS + 1;
    await detector.pollNow();
    expect(detector.current().candidate).toMatchObject({ key: 'zoom:zoom', pid: 401 });

    // Suspend clears timer and blocks polls; resume restarts timer.
    detector.suspend();
    expect(clearedTimers).toBe(1);
    const callsWhileSuspended = pollCalls;
    await detector.pollNow();
    expect(pollCalls).toBe(callsWhileSuspended);
    detector.resume();
    expect(timerCb).not.toBeNull();

    // Session change clears cooldowns, windows, and candidate.
    detector.resetForSessionChange();
    expect(detector.current()).toEqual({ windows: [], candidate: null });
    detector.stop();
    expect(changes).toContain('zoom:zoom');
    expect(changes).toContain('browser:google meet');
  });

  it('drops stale async poll results if snooze or session reset happened while listWindows was in flight', async () => {
    let resolvePoll!: (windows: OfferedWindow[]) => void;
    const detector = createActiveMeetingDetector({
      platform: 'win32',
      isIdle: () => true,
      listWindows: () =>
        new Promise<OfferedWindow[]>((resolve) => {
          resolvePoll = resolve;
        }),
    });

    const inFlight = detector.pollNow();
    detector.resetForSessionChange();
    resolvePoll([win({ pid: 501, client: 'zoom', appName: 'Zoom', title: 'Zoom Meeting' })]);
    await inFlight;
    expect(detector.current()).toEqual({ windows: [], candidate: null });
  });
});
