// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the Ludy Desktop Home window, upcoming meetings, macOS permissions, and bundle allowlist (#8280/#8420).
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createCaptureController } from '../src/capture/controller.ts';
import {
  MAC_AUDIO_CAPTURE_SETTINGS_URL,
  MAC_MICROPHONE_SETTINGS_URL,
  macPrivacySettingsUrl,
  normalizeMacMicAccessStatus,
} from '../src/capture/macos.ts';
import {
  HOME_RECENT_FILTER_SPECS,
  MAX_HOME_UPCOMING_EVENTS,
  buildHomeViewState,
  categorizeHomeRecentStatus,
  cleanInlineText,
  countHomeRecentMeetings,
  filterHomeRecentMeetings,
  formatHomePrepForCopy,
  formatPrepSummaryCounts,
  formatUpcomingCountdown,
  isPrepActionOverdue,
  recomputeUpcomingEventCountdowns,
  resolveHomeRecentFilterKey,
  vietnamDateKey,
} from '../src/capture/ui/home-model.ts';
import {
  HOME_COUNTDOWN_TICK_MS,
  bindDisclosureToggle,
  bindHomeKeyboardShortcuts,
  bootHomeUi,
  buildPrepCard,
  createHomeApplier,
  createVisibilityCountdownTicker,
  defaultCopyPrepText,
  formatShortDate,
  visibleHomeStatusLines,
  type HomeKeyboardShortcutEvent,
} from '../src/capture/ui/home-ui.ts';
import { CAPTURE_UI_SPECS } from '../src/capture/desktop-capture.ts';
import { resolveUiBundleFile } from '../src/capture/ui-bundle.ts';
import { describeTray, type ShellModel } from '../src/tray-model.ts';

const baseModel = (over: Partial<ShellModel> = {}): ShellModel => ({
  auth: { kind: 'signed-out' },
  update: { kind: 'idle' },
  configProblems: [],
  configured: true,
  notice: null,
  ...over,
});

describe('buildHomeViewState (#8280)', () => {
  it('promotes sign-in as a primary button when signed out', () => {
    const state = buildHomeViewState(describeTray(baseModel()));
    expect(state.icon).toBe('signed-out');
    expect(state.statusLines).toContain('Chưa đăng nhập');
    expect(state.primaryActions.map((a) => ({ id: a.id, tone: a.tone, enabled: a.enabled }))).toEqual([
      { id: 'sign-in', tone: 'primary', enabled: true },
    ]);
    expect(state.secondaryActions.map((a) => a.id)).toEqual(['open', 'quit']);
  });

  it('promotes record or stop-record as primary/danger action when signed in', () => {
    const ready = buildHomeViewState(
      describeTray(
        baseModel({
          auth: { kind: 'signed-in', orgSlug: 'dos', online: true, persisted: true },
          capture: {
            enabled: true,
            reconnectNeeded: false,
            agendaEnabled: true,
            phase: 'idle',
            meetingTitle: null,
            elapsedMs: 0,
            detectedApp: 'Zoom',
            warning: null,
          },
          desktop: {
            notificationsAvailable: true,
            notificationsEnabled: true,
            quickAddAvailable: true,
            quickAddEnabled: true,
            quickAddAccelerator: 'CommandOrControl+Shift+L',
            reconnectNeeded: false,
            shortcutError: null,
          },
        }),
      ),
    );
    expect(ready.icon).toBe('signed-in');
    expect(ready.primaryActions.map((a) => ({ id: a.id, tone: a.tone }))).toEqual([{ id: 'record', tone: 'primary' }]);
    expect(ready.secondaryActions.map((a) => a.id)).toEqual(['quick-add', 'settings', 'open', 'sign-out', 'quit']);

    const recording = buildHomeViewState(
      describeTray(
        baseModel({
          auth: { kind: 'signed-in', orgSlug: 'dos', online: true, persisted: true },
          capture: {
            enabled: true,
            reconnectNeeded: false,
            agendaEnabled: true,
            phase: 'recording',
            meetingTitle: 'Họp tuần',
            elapsedMs: 32_000,
            detectedApp: null,
            warning: null,
          },
        }),
      ),
    );
    expect(recording.icon).toBe('recording');
    expect(recording.primaryActions.map((a) => ({ id: a.id, tone: a.tone }))).toEqual([{ id: 'stop-record', tone: 'danger' }]);
    expect(recording.canRecord).toBe(false);
  });

  it('caps upcoming events to 5, sanitizes titles, and hides them when agendaEnabled is false (#8420)', () => {
    const spec = describeTray(
      baseModel({
        auth: { kind: 'signed-in', orgSlug: 'dos', online: true, persisted: true },
        capture: {
          enabled: true,
          reconnectNeeded: false,
          agendaEnabled: true,
          phase: 'idle',
          meetingTitle: null,
          elapsedMs: 0,
          detectedApp: null,
          warning: null,
        },
      }),
    );
    const events = Array.from({ length: 7 }, (_, i) => ({
      id: `evt-${i + 1}`,
      title: i === 0 ? `  ${'A'.repeat(200)}  ` : `Họp ${i + 1}`,
      startsAt: '2026-12-12T10:00:00.000Z',
      endsAt: '2026-12-12T10:30:00.000Z',
      joinHost: 'meet.google.com',
    }));

    const enabledState = buildHomeViewState(spec, {
      agendaEnabled: true,
      upcomingEvents: events,
      macPermissions: { microphone: 'granted', coreAudioSupported: true, helperInstalled: true },
    });
    expect(enabledState.agendaEnabled).toBe(true);
    expect(enabledState.canRecord).toBe(true);
    expect(enabledState.upcomingEvents).toHaveLength(MAX_HOME_UPCOMING_EVENTS);
    expect(enabledState.upcomingEvents[0]?.title).toHaveLength(160);
    expect(enabledState.macPermissions).toEqual({
      microphone: 'granted',
      coreAudioSupported: true,
      helperInstalled: true,
    });

    const disabledState = buildHomeViewState(spec, {
      agendaEnabled: false,
      upcomingEvents: events,
    });
    expect(disabledState.agendaEnabled).toBe(false);
    expect(disabledState.upcomingEvents).toEqual([]);
    expect(disabledState.macPermissions).toBeNull();
  });
});

describe('macOS privacy settings allowlist and status normalization (#8420)', () => {
  it('maps only hardcoded allowlisted targets and rejects arbitrary input', () => {
    expect(macPrivacySettingsUrl('microphone')).toBe(MAC_MICROPHONE_SETTINGS_URL);
    expect(macPrivacySettingsUrl('audio-capture')).toBe(MAC_AUDIO_CAPTURE_SETTINGS_URL);
    expect(macPrivacySettingsUrl('screen')).toBeNull();
    expect(macPrivacySettingsUrl('https://evil.example')).toBeNull();
    expect(macPrivacySettingsUrl('__proto__')).toBeNull();
    expect(macPrivacySettingsUrl('toString')).toBeNull();
    expect(macPrivacySettingsUrl(null)).toBeNull();
  });

  it('normalizes Electron microphone access statuses cleanly', () => {
    expect(normalizeMacMicAccessStatus('granted')).toBe('granted');
    expect(normalizeMacMicAccessStatus('denied')).toBe('denied');
    expect(normalizeMacMicAccessStatus('restricted')).toBe('restricted');
    expect(normalizeMacMicAccessStatus('not-determined')).toBe('not-determined');
    expect(normalizeMacMicAccessStatus('unexpected-value')).toBe('unknown');
  });
});

describe('home window bundle allowlist and main.ts macOS activate wiring (#8280)', () => {
  const uiRoot = fileURLToPath(new URL('../src/capture/ui', import.meta.url));

  it('serves home.html and home-ui.js only on the expected UI origin and rejects home-model.js', () => {
    expect(resolveUiBundleFile(uiRoot, `${CAPTURE_UI_SPECS.origin}/home.html`)).toEqual({
      path: resolve(uiRoot, 'home.html'),
      mimeType: 'text/html; charset=utf-8',
    });
    expect(resolveUiBundleFile(uiRoot, `${CAPTURE_UI_SPECS.origin}/home-ui.js`)).toEqual({
      path: resolve(uiRoot, 'home-ui.js'),
      mimeType: 'application/javascript; charset=utf-8',
    });
    expect(resolveUiBundleFile(uiRoot, `${CAPTURE_UI_SPECS.origin}/home-model.js`)).toBeNull();
    expect(resolveUiBundleFile(uiRoot, 'https://evil.example/home.html')).toBeNull();
    expect(resolveUiBundleFile(uiRoot, `${CAPTURE_UI_SPECS.origin}/../package.json`)).toBeNull();
    expect(resolveUiBundleFile(uiRoot, `${CAPTURE_UI_SPECS.origin}/sub/home.html`)).toBeNull();
    expect(resolveUiBundleFile(uiRoot, `${CAPTURE_UI_SPECS.origin}/home.html?x=1`)).toBeNull();
  });

  it('preserves button DOM identity and keyboard focus across 1-second recording ticks and pauses aria-live', () => {
    interface FakeEl {
      tagName: string;
      type: string;
      disabled: boolean;
      className: string;
      dataset: Record<string, string | undefined>;
      children: FakeEl[];
      listeners: Record<string, Array<() => void>>;
      focusedCount: number;
      hidden: boolean;
      textContent: string;
      classList: { toggle(name: string, force?: boolean): void };
      appendChild(child: FakeEl): FakeEl;
      contains(node: unknown): boolean;
      addEventListener(event: string, fn: () => void): void;
      focus(): void;
    }

    const fakeDoc: { activeElement: FakeEl | null; createElement(tag: string): FakeEl } = {
      activeElement: null,
      createElement(tag: string): FakeEl {
        let text = '';
        const el: FakeEl = {
          tagName: tag.toUpperCase(),
          type: '',
          disabled: false,
          className: '',
          dataset: {},
          children: [],
          listeners: {},
          focusedCount: 0,
          hidden: false,
          get textContent(): string {
            return text;
          },
          set textContent(v: string) {
            text = v;
            if (v === '') {
              if (fakeDoc.activeElement && el.children.includes(fakeDoc.activeElement)) {
                fakeDoc.activeElement = null;
              }
              el.children = [];
            }
          },
          classList: {
            toggle(name: string, force?: boolean) {
              if (name === 'hidden') el.hidden = Boolean(force);
            },
          },
          appendChild(child: FakeEl) {
            el.children.push(child);
            return child;
          },
          contains(node: unknown) {
            return el === node || el.children.includes(node as FakeEl);
          },
          addEventListener(event: string, fn: () => void) {
            (el.listeners[event] ??= []).push(fn);
          },
          focus() {
            el.focusedCount += 1;
            fakeDoc.activeElement = el;
          },
        };
        return el;
      },
    };

    const dot = { dataset: {} as Record<string, string | undefined> };
    const attrs: Record<string, string> = {};
    const statusSection = {
      setAttribute(name: string, value: string) {
        attrs[name] = value;
      },
    };
    const statusList = fakeDoc.createElement('ul');
    const primaryBox = fakeDoc.createElement('section');
    const secondaryBox = fakeDoc.createElement('section');
    const clicked: string[] = [];

    const applyState = createHomeApplier(
      {
        dot,
        statusSection,
        statusList: statusList as unknown as HTMLElement,
        primaryBox: primaryBox as unknown as HTMLElement,
        secondaryBox: secondaryBox as unknown as HTMLElement,
      },
      (id) => clicked.push(id),
      fakeDoc as unknown as Pick<Document, 'createElement' | 'activeElement'>,
    );

    const recordingAt = (elapsedMs: number) =>
      buildHomeViewState(
        describeTray(
          baseModel({
            auth: { kind: 'signed-in', orgSlug: 'dos', online: true, persisted: true },
            capture: {
              enabled: true,
              reconnectNeeded: false,
              agendaEnabled: true,
              phase: 'recording',
              meetingTitle: 'Họp tuần',
              elapsedMs,
              detectedApp: null,
              warning: null,
            },
          }),
        ),
      );

    applyState(recordingAt(32_000));
    expect(attrs['aria-live']).toBe('off');
    const stopBtn = primaryBox.children[0];
    expect(stopBtn?.dataset.actionId).toBe('stop-record');
    stopBtn?.focus();

    // Next 1-second tick updates elapsed time in statusLines only; buttons must keep identical DOM references & focus.
    applyState(recordingAt(33_000));
    expect(primaryBox.children[0]).toBe(stopBtn);
    expect(fakeDoc.activeElement).toBe(stopBtn);
    expect(statusList.children.map((c) => c.textContent).join(' ')).toContain('00:33');

    // Triggering click on the preserved button fires the action.
    stopBtn?.listeners.click?.[0]?.();
    expect(clicked).toEqual(['stop-record']);

    // When focus is on a secondary action that stays present across a state transition, focus is restored.
    const quitBtnBefore = secondaryBox.children.find((b) => b.dataset.actionId === 'quit');
    expect(quitBtnBefore).toBeDefined();
    quitBtnBefore?.focus();
    applyState(buildHomeViewState(describeTray(baseModel())));
    expect(attrs['aria-live']).toBe('polite');
    expect(fakeDoc.activeElement?.dataset.actionId).toBe('quit');
  });

  it('renders upcoming meetings and macOS permission actions safely and preserves DOM identity across recording ticks (#8420)', () => {
    interface FakeEl {
      tagName: string;
      type: string;
      disabled: boolean;
      className: string;
      dataset: Record<string, string | undefined>;
      attrs: Record<string, string>;
      children: FakeEl[];
      listeners: Record<string, Array<() => void>>;
      hidden: boolean;
      textContent: string;
      classList: { toggle(name: string, force?: boolean): void };
      setAttribute(name: string, value: string): void;
      appendChild(child: FakeEl): FakeEl;
      contains(node: unknown): boolean;
      addEventListener(event: string, fn: () => void): void;
      focus(): void;
    }

    const fakeDoc: { activeElement: FakeEl | null; createElement(tag: string): FakeEl } = {
      activeElement: null,
      createElement(tag: string): FakeEl {
        let text = '';
        const el: FakeEl = {
          tagName: tag.toUpperCase(),
          type: '',
          disabled: false,
          className: '',
          dataset: {},
          attrs: {},
          children: [],
          listeners: {},
          hidden: false,
          get textContent(): string {
            return text;
          },
          set textContent(v: string) {
            text = v;
            if (v === '') {
              if (fakeDoc.activeElement && el.contains(fakeDoc.activeElement)) {
                fakeDoc.activeElement = null;
              }
              el.children = [];
            }
          },
          classList: {
            toggle(name: string, force?: boolean) {
              if (name === 'hidden') el.hidden = Boolean(force);
            },
          },
          setAttribute(name: string, value: string) {
            el.attrs[name] = value;
          },
          appendChild(child: FakeEl) {
            el.children.push(child);
            return child;
          },
          contains(node: unknown): boolean {
            return el === node || el.children.some((c) => c.contains(node));
          },
          addEventListener(event: string, fn: () => void) {
            (el.listeners[event] ??= []).push(fn);
          },
          focus() {
            fakeDoc.activeElement = el;
          },
        };
        return el;
      },
    };

    const statusList = fakeDoc.createElement('ul');
    const primaryBox = fakeDoc.createElement('section');
    const secondaryBox = fakeDoc.createElement('section');
    const upcomingSection = fakeDoc.createElement('section');
    const upcomingList = fakeDoc.createElement('ul');
    const upcomingEmpty = fakeDoc.createElement('p');
    const macPermsSection = fakeDoc.createElement('section');
    const macPermsList = fakeDoc.createElement('ul');

    const recordedEvents: string[] = [];
    let micRequests = 0;
    const settingsTargets: string[] = [];

    const applyState = createHomeApplier(
      {
        dot: null,
        statusSection: null,
        statusList: statusList as unknown as HTMLElement,
        primaryBox: primaryBox as unknown as HTMLElement,
        secondaryBox: secondaryBox as unknown as HTMLElement,
        upcomingSection: upcomingSection as unknown as HTMLElement,
        upcomingList: upcomingList as unknown as HTMLElement,
        upcomingEmpty: upcomingEmpty as unknown as HTMLElement,
        macPermsSection: macPermsSection as unknown as HTMLElement,
        macPermsList: macPermsList as unknown as HTMLElement,
      },
      {
        onAction: () => undefined,
        onRecordEvent: (id) => recordedEvents.push(id),
        onRequestMacMic: () => {
          micRequests += 1;
        },
        onOpenMacSettings: (target) => settingsTargets.push(target),
      },
      fakeDoc as unknown as Pick<Document, 'createElement' | 'activeElement'>,
    );

    const idleSpec = describeTray(
      baseModel({
        auth: { kind: 'signed-in', orgSlug: 'dos', online: true, persisted: true },
        capture: {
          enabled: true,
          reconnectNeeded: false,
          agendaEnabled: true,
          phase: 'idle',
          meetingTitle: null,
          elapsedMs: 0,
          detectedApp: null,
          warning: null,
        },
      }),
    );

    applyState(
      buildHomeViewState(idleSpec, {
        agendaEnabled: true,
        upcomingEvents: [
          {
            id: 'evt-1',
            title: 'Họp giao ban <script>alert(1)</script>',
            startsAt: '2026-12-12T10:00:00.000Z',
            endsAt: '2026-12-12T10:30:00.000Z',
            joinHost: 'meet.google.com',
          },
        ],
        macPermissions: { microphone: 'not-determined', coreAudioSupported: true, helperInstalled: true },
      }),
    );

    expect(upcomingSection.hidden).toBe(false);
    expect(upcomingEmpty.hidden).toBe(true);
    expect(upcomingList.children).toHaveLength(1);
    const eventRow = upcomingList.children[0]!;
    const recordBtn = eventRow.children.find((c) => c.tagName === 'BUTTON')!;
    expect(recordBtn.dataset.eventId).toBe('evt-1');
    expect(recordBtn.disabled).toBe(false);
    recordBtn.listeners.click?.[0]?.();
    expect(recordedEvents).toEqual(['evt-1']);

    // macOS permissions: not-determined shows request-mic button + audio settings button
    expect(macPermsSection.hidden).toBe(false);
    expect(macPermsList.children).toHaveLength(2);
    const micBtn = macPermsList.children[0]!.children.find((c) => c.tagName === 'BUTTON')!;
    expect(micBtn.dataset.permAction).toBe('request-mic');
    micBtn.listeners.click?.[0]?.();
    expect(micRequests).toBe(1);
    const audioRow = macPermsList.children[1]!;
    const audioHeader = audioRow.children[0]!;
    const audioBadge = audioHeader.children[1]!;
    expect(audioBadge.textContent).toBe('Hỏi khi ghi');
    expect(audioBadge.dataset.tone).toBe('neutral');
    expect(audioRow.children.some((c) => c.tagName === 'P')).toBe(false);
    const audioBtn = audioRow.children.find((c) => c.tagName === 'BUTTON')!;
    expect(audioBtn.dataset.permAction).toBe('open-audio-settings');
    audioBtn.listeners.click?.[0]?.();
    expect(settingsTargets).toEqual(['audio-capture']);

    // Denied microphone switches button to open-mic-settings
    applyState(
      buildHomeViewState(idleSpec, {
        agendaEnabled: true,
        upcomingEvents: [
          {
            id: 'evt-1',
            title: 'Họp giao ban <script>alert(1)</script>',
            startsAt: '2026-12-12T10:00:00.000Z',
            endsAt: '2026-12-12T10:30:00.000Z',
            joinHost: 'meet.google.com',
          },
        ],
        macPermissions: { microphone: 'denied', coreAudioSupported: true, helperInstalled: true },
      }),
    );
    const deniedMicBtn = macPermsList.children[0]!.children.find((c) => c.tagName === 'BUTTON')!;
    expect(deniedMicBtn.dataset.permAction).toBe('open-mic-settings');
    deniedMicBtn.listeners.click?.[0]?.();
    expect(settingsTargets).toEqual(['audio-capture', 'microphone']);

    // Recording ticks must preserve upcoming & permission DOM identity (memoized)
    const recordingSpec = (elapsedMs: number) =>
      describeTray(
        baseModel({
          auth: { kind: 'signed-in', orgSlug: 'dos', online: true, persisted: true },
          capture: {
            enabled: true,
            reconnectNeeded: false,
            agendaEnabled: true,
            phase: 'recording',
            meetingTitle: 'Họp tuần',
            elapsedMs,
            detectedApp: null,
            warning: null,
          },
        }),
      );
    const sharedCtx = {
      agendaEnabled: true,
      upcomingEvents: [
        {
          id: 'evt-1',
          title: 'Họp tuần',
          startsAt: '2026-12-12T10:00:00.000Z',
          endsAt: '2026-12-12T10:30:00.000Z',
          joinHost: null,
        },
      ],
      macPermissions: { microphone: 'granted' as const, coreAudioSupported: true, helperInstalled: true },
    };
    applyState(buildHomeViewState(recordingSpec(10_000), sharedCtx));
    const rowTick1 = upcomingList.children[0];
    const permRowTick1 = macPermsList.children[0];
    expect(rowTick1?.children.find((c) => c.tagName === 'BUTTON')?.disabled).toBe(true);
    applyState(buildHomeViewState(recordingSpec(11_000), sharedCtx));
    expect(upcomingList.children[0]).toBe(rowTick1);
    expect(macPermsList.children[0]).toBe(permRowTick1);

    // Non-macOS (null macPermissions) hides macOS permission card cleanly
    applyState(buildHomeViewState(idleSpec, { agendaEnabled: false, upcomingEvents: [], macPermissions: null }));
    expect(upcomingSection.hidden).toBe(true);
    expect(macPermsSection.hidden).toBe(true);
  });

  it('validates preselectedEventId in controller.openConsent against fetched agenda without auto-starting recording (#8420)', async () => {
    let startCalls = 0;
    const updates: Array<{ preselectedEventId: string | null | undefined }> = [];
    const controller = createCaptureController({
      capture: {
        start: async () => {
          startCalls += 1;
        },
        stop: async () => undefined,
        pieces: (async function* () {})(),
      },
      recordingStore: {
        prepareDir: async () => undefined,
        appendChunk: async () => undefined,
        writeMeta: async () => undefined,
        assemble: async () => new Uint8Array(0),
        remove: async () => undefined,
        list: async () => [],
        keepsOnDisk: () => true,
      },
      fetch: async () =>
        new Response(
          JSON.stringify({
            json: {
              enabled: true,
              events: [
                {
                  id: 'evt-valid',
                  title: 'Họp sáng',
                  startsAt: '2026-12-12T10:00:00.000Z',
                  endsAt: '2026-12-12T10:30:00.000Z',
                  joinHost: 'meet.google.com',
                },
              ],
              suggestedId: 'evt-valid',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      listWindows: async () => [],
      getSession: () => ({
        ludyUrl: 'https://app.ludy.vn',
        token: 'tok-test',
        orgId: 'org-1',
        userId: 'user-1',
        uploads: 'direct',
        meetingsEnabled: true,
        agendaEnabled: true,
      }),
      onTrayState: () => undefined,
      ui: {
        updateConsentState: (s) => {
          updates.push({ preselectedEventId: s.preselectedEventId });
        },
        showPill: () => undefined,
        updatePill: () => undefined,
        hidePill: () => undefined,
        closeConsent: () => undefined,
      },
    });

    const validView = await controller.openConsent({ preselectedEventId: 'evt-valid' });
    expect(validView.preselectedEventId).toBe('evt-valid');
    expect(controller.phase()).toBe('consent');
    expect(startCalls).toBe(0);

    const staleView = await controller.openConsent({ preselectedEventId: 'evt-not-in-agenda' });
    expect(staleView.preselectedEventId).toBeNull();
    expect(controller.phase()).toBe('consent');
    expect(startCalls).toBe(0);
    expect(updates).toEqual([{ preselectedEventId: 'evt-valid' }, { preselectedEventId: null }]);
  });

  it('marks imminent upcoming events, renders recent recorded meetings with memoized focus preservation, and hides them when signed out (#8536)', () => {
    const nowMs = Date.parse('2026-12-13T09:57:00.000Z');
    const signedInSpec = describeTray(
      baseModel({
        auth: { kind: 'signed-in', orgSlug: 'dos', online: true, persisted: true },
        capture: {
          enabled: true,
          reconnectNeeded: false,
          agendaEnabled: true,
          phase: 'idle',
          meetingTitle: null,
          elapsedMs: 0,
          detectedApp: null,
          warning: null,
        },
      }),
    );

    const view = buildHomeViewState(signedInSpec, {
      agendaEnabled: true,
      nowMs,
      upcomingEvents: [
        {
          id: 'evt-soon',
          title: 'Họp gấp 10h',
          startsAt: '2026-12-13T10:00:00.000Z',
          endsAt: '2026-12-13T10:30:00.000Z',
          joinHost: 'meet.google.com',
        },
        {
          id: 'evt-later',
          title: 'Họp 10h20',
          startsAt: '2026-12-13T10:20:00.000Z',
          endsAt: '2026-12-13T10:50:00.000Z',
          joinHost: null,
        },
      ],
      recentMeetings: [
        {
          meetingId: '11111111-1111-4111-8111-111111111111',
          title: 'Họp bán hàng sáng nay',
          recordedAtMs: nowMs - 30 * 60_000,
          lengthSeconds: 185,
        },
        {
          meetingId: 'invalid-id',
          title: 'Should be skipped',
          recordedAtMs: nowMs - 10_000,
          lengthSeconds: 10,
        },
      ],
    });
    expect(view.upcomingEvents[0]?.imminent).toBe(true);
    expect(view.upcomingEvents[1]?.imminent).toBeUndefined();
    expect(view.recentMeetings).toHaveLength(1);
    expect(view.recentMeetings[0]?.meetingId).toBe('11111111-1111-4111-8111-111111111111');

    // Signed-out spec must hide recent meetings even if stale context passed them.
    const signedOutView = buildHomeViewState(describeTray(baseModel()), {
      recentMeetings: view.recentMeetings,
    });
    expect(signedOutView.recentMeetings).toEqual([]);

    interface FakeEl {
      tagName: string;
      type: string;
      disabled: boolean;
      className: string;
      dataset: Record<string, string | undefined>;
      attrs: Record<string, string>;
      children: FakeEl[];
      listeners: Record<string, Array<() => void>>;
      hidden: boolean;
      textContent: string;
      classList: { toggle(name: string, force?: boolean): void };
      setAttribute(name: string, value: string): void;
      appendChild(child: FakeEl): FakeEl;
      contains(node: unknown): boolean;
      addEventListener(event: string, fn: () => void): void;
      focus(): void;
    }

    const fakeDoc: { activeElement: FakeEl | null; createElement(tag: string): FakeEl } = {
      activeElement: null,
      createElement(tag: string): FakeEl {
        let text = '';
        const el: FakeEl = {
          tagName: tag.toUpperCase(),
          type: '',
          disabled: false,
          className: '',
          dataset: {},
          attrs: {},
          children: [],
          listeners: {},
          hidden: false,
          get textContent(): string {
            return text;
          },
          set textContent(v: string) {
            text = v;
            if (v === '') {
              if (fakeDoc.activeElement && el.contains(fakeDoc.activeElement)) fakeDoc.activeElement = null;
              el.children = [];
            }
          },
          classList: {
            toggle(name: string, force?: boolean) {
              if (name === 'hidden') el.hidden = Boolean(force);
            },
          },
          setAttribute(name: string, value: string) {
            el.attrs[name] = value;
          },
          appendChild(child: FakeEl) {
            el.children.push(child);
            return child;
          },
          contains(node: unknown): boolean {
            return el === node || el.children.some((c) => c.contains(node));
          },
          addEventListener(event: string, fn: () => void) {
            (el.listeners[event] ??= []).push(fn);
          },
          focus() {
            fakeDoc.activeElement = el;
          },
        };
        return el;
      },
    };

    const statusList = fakeDoc.createElement('ul');
    const primaryBox = fakeDoc.createElement('section');
    const secondaryBox = fakeDoc.createElement('section');
    const upcomingSection = fakeDoc.createElement('section');
    const upcomingList = fakeDoc.createElement('ul');
    const upcomingEmpty = fakeDoc.createElement('p');
    const recentSection = fakeDoc.createElement('section');
    const recentList = fakeDoc.createElement('ul');
    const opened: string[] = [];

    const applyState = createHomeApplier(
      {
        dot: null,
        statusSection: null,
        statusList: statusList as unknown as HTMLElement,
        primaryBox: primaryBox as unknown as HTMLElement,
        secondaryBox: secondaryBox as unknown as HTMLElement,
        upcomingSection: upcomingSection as unknown as HTMLElement,
        upcomingList: upcomingList as unknown as HTMLElement,
        upcomingEmpty: upcomingEmpty as unknown as HTMLElement,
        recentSection: recentSection as unknown as HTMLElement,
        recentList: recentList as unknown as HTMLElement,
      },
      {
        onAction: () => undefined,
        onOpenRecentMeeting: (id) => opened.push(id),
      },
      fakeDoc as unknown as Pick<Document, 'createElement' | 'activeElement'>,
    );

    applyState(view);
    // Upcoming imminent event renders "Sắp bắt đầu" badge.
    const soonMeta = upcomingList.children[0]?.children[0];
    const titleRow = soonMeta?.children[0];
    expect(titleRow?.children.some((c) => c.textContent === 'Sắp bắt đầu')).toBe(true);

    // Recent meeting renders button and dispatches meetingId on click.
    expect(recentSection.hidden).toBe(false);
    expect(recentList.children).toHaveLength(1);
    const recentRow1 = recentList.children[0]!;
    const openBtn = recentRow1.children.find((c) => c.tagName === 'BUTTON')!;
    expect(openBtn.dataset.meetingId).toBe('11111111-1111-4111-8111-111111111111');
    openBtn.focus();
    openBtn.listeners.click?.[0]?.();
    expect(opened).toEqual(['11111111-1111-4111-8111-111111111111']);

    // Next state update with identical recentMeetings preserves DOM identity & keyboard focus.
    applyState({ ...view, statusLines: [...view.statusLines, 'tick'] });
    expect(recentList.children[0]).toBe(recentRow1);
    expect(fakeDoc.activeElement).toBe(openBtn);
  });

  

  it('enforces DESIGN.md v4.3 styles, .hidden precedence, heading focus outline suppression, and clean Home status lines (#8612)', () => {
    const css = readFileSync(fileURLToPath(new URL('../src/capture/ui/styles.css', import.meta.url)), 'utf8');
    expect(css).toContain('display: none !important;');
    expect(css).toContain("h1[tabindex='-1']:focus");
    expect(css).not.toContain('ButtonFace');
    expect(css).not.toContain('GrayText');
    expect(css).toContain('--accent: oklch(0.75 0.13 293);');

    expect(visibleHomeStatusLines(['Chưa đăng nhập', 'Tự cập nhật: tắt (chưa có địa chỉ cập nhật)'])).toEqual(['Chưa đăng nhập']);
    expect(visibleHomeStatusLines(['Đã đăng nhập (dos)', 'Có bản cập nhật 0.4.0, sẵn sàng khởi động lại'])).toEqual([
      'Đã đăng nhập (dos)',
      'Có bản cập nhật 0.4.0, sẵn sàng khởi động lại',
    ]);
    expect(visibleHomeStatusLines(['Tự cập nhật: tắt (chưa có địa chỉ cập nhật)'])).toEqual([
      'Tự cập nhật: tắt (chưa có địa chỉ cập nhật)',
    ]);
  });
  it('handles macOS app activate and guards all home IPC handlers with isHomeSender and allowlists', () => {
    const mainSrc = readFileSync(fileURLToPath(new URL('../src/main.ts', import.meta.url)), 'utf8');
    const controllerSrc = readFileSync(fileURLToPath(new URL('../src/capture/controller.ts', import.meta.url)), 'utf8');
    expect(mainSrc).toContain("app.on('activate'");
    expect(mainSrc).toContain('isWindowMainFrameSender(ev, getWorkspaceWindow(), allowedOrigin)');
    expect(mainSrc).toContain("ipcMain.handle('desktop:home-init'");
    expect(mainSrc).toContain("ipcMain.handle('desktop:home-action'");
    expect(mainSrc).toContain("ipcMain.handle('desktop:home-refresh-agenda'");
    expect(mainSrc).toContain("ipcMain.handle('desktop:home-record-event'");
    expect(mainSrc).toContain("ipcMain.handle('desktop:home-open-recent-meeting'");
    expect(mainSrc).toContain("ipcMain.handle('desktop:home-refresh-permissions'");
    expect(mainSrc).toContain("ipcMain.handle('desktop:home-request-mac-mic'");
    expect(mainSrc).toContain("ipcMain.handle('desktop:home-open-mac-settings'");
    expect(mainSrc).toContain('macPrivacySettingsUrl(target)');
    expect(mainSrc).toContain('createMeetingReminderPoller({');
    expect(mainSrc).toContain('isEnabled: () => interactiveLaunch');
    expect(mainSrc).toContain('if (openingConsent === tracked) openingConsent = null;');
    expect(mainSrc).toContain('refreshingHomeAgenda !== null && refreshingHomeAgenda.key === key');
    expect(controllerSrc).toContain('preselectedEventId');
    expect(controllerSrc).toContain('onUploadComplete');
  });

  it('categorizes, counts, and filters recent meetings and formats upcoming countdown boundaries deterministically (#9702)', () => {
    expect(HOME_RECENT_FILTER_SPECS.map((s) => s.label)).toEqual(['Tất cả', 'Sẵn sàng', 'Đang xử lý', 'Lỗi']);

    expect(categorizeHomeRecentStatus('completed')).toBe('ready');
    expect(categorizeHomeRecentStatus('processing')).toBe('processing');
    expect(categorizeHomeRecentStatus('uploaded')).toBe('processing');
    expect(categorizeHomeRecentStatus(undefined)).toBe('processing');
    expect(categorizeHomeRecentStatus('error')).toBe('error');

    const recent = [
      { meetingId: '11111111-1111-4111-8111-111111111111', title: 'A', recordedAtMs: 1000, lengthSeconds: 60, status: 'completed' as const },
      { meetingId: '22222222-2222-4222-8222-222222222222', title: 'B', recordedAtMs: 2000, lengthSeconds: 60, status: 'processing' as const },
      { meetingId: '33333333-3333-4333-8333-333333333333', title: 'C', recordedAtMs: 3000, lengthSeconds: 60, status: 'uploaded' as const },
      { meetingId: '44444444-4444-4444-8444-444444444444', title: 'D', recordedAtMs: 4000, lengthSeconds: 60, status: 'error' as const },
    ];
    const counts = countHomeRecentMeetings(recent);
    expect(counts).toEqual({ all: 4, ready: 1, processing: 2, error: 1 });
    expect(filterHomeRecentMeetings(recent, 'all').map((m) => m.title)).toEqual(['A', 'B', 'C', 'D']);
    expect(filterHomeRecentMeetings(recent, 'ready').map((m) => m.title)).toEqual(['A']);
    expect(filterHomeRecentMeetings(recent, 'processing').map((m) => m.title)).toEqual(['B', 'C']);
    expect(filterHomeRecentMeetings(recent, 'error').map((m) => m.title)).toEqual(['D']);

    const startIso = '2026-12-17T10:00:00.000Z';
    const endIso = '2026-12-17T10:30:00.000Z';
    const startMs = Date.parse(startIso);
    const endMs = Date.parse(endIso);

    // Invalid / omitted clock or timestamps -> null.
    expect(formatUpcomingCountdown(startIso, endIso, undefined)).toBeNull();
    expect(formatUpcomingCountdown(startIso, endIso, Number.NaN)).toBeNull();
    expect(formatUpcomingCountdown('', endIso, startMs - 60_000)).toBeNull();

    // > 5 minutes before start -> upcoming info badge.
    expect(formatUpcomingCountdown(startIso, endIso, startMs - 20 * 60_000)).toEqual({
      kind: 'upcoming',
      label: 'Còn 20 phút',
      tone: 'info',
    });
    expect(formatUpcomingCountdown(startIso, endIso, startMs - 60 * 60_000)).toEqual({
      kind: 'upcoming',
      label: 'Còn 1 giờ',
      tone: 'info',
    });
    expect(formatUpcomingCountdown(startIso, endIso, startMs - 75 * 60_000)).toEqual({
      kind: 'upcoming',
      label: 'Còn 1 giờ 15 phút',
      tone: 'info',
    });

    // 1 to 5 minutes before start -> imminent warn countdown.
    expect(formatUpcomingCountdown(startIso, endIso, startMs - 3 * 60_000)).toEqual({
      kind: 'imminent',
      label: 'Còn 3 phút',
      tone: 'warn',
    });
    expect(formatUpcomingCountdown(startIso, endIso, startMs - 60_000)).toEqual({
      kind: 'imminent',
      label: 'Còn 1 phút',
      tone: 'warn',
    });

    // 0 to 1 minute before start (1ms..59,999ms) -> Sắp bắt đầu.
    expect(formatUpcomingCountdown(startIso, endIso, startMs - 30_000)).toEqual({
      kind: 'imminent',
      label: 'Sắp bắt đầu',
      tone: 'warn',
    });
    expect(formatUpcomingCountdown(startIso, endIso, startMs - 1)).toEqual({
      kind: 'imminent',
      label: 'Sắp bắt đầu',
      tone: 'warn',
    });

    // Exact start and in progress -> Đang diễn ra.
    expect(formatUpcomingCountdown(startIso, endIso, startMs)).toEqual({
      kind: 'in-progress',
      label: 'Đang diễn ra',
      tone: 'ok',
    });
    expect(formatUpcomingCountdown(startIso, endIso, startMs + 10 * 60_000)).toEqual({
      kind: 'in-progress',
      label: 'Đang diễn ra',
      tone: 'ok',
    });

    // Ended (at exact endsAt or after) or missing endsAt after start -> null.
    expect(formatUpcomingCountdown(startIso, endIso, endMs)).toBeNull();
    expect(formatUpcomingCountdown(startIso, endIso, endMs + 60_000)).toBeNull();
    expect(formatUpcomingCountdown(startIso, '', startMs + 60_000)).toBeNull();
  });

  it('renders recent filter pills with live counts, empty-filter state, and upcoming countdown badges while keeping home-ui standalone (#9702)', () => {
    interface FakeEl {
      tagName: string;
      type: string;
      disabled: boolean;
      className: string;
      dataset: Record<string, string | undefined>;
      attrs: Record<string, string>;
      children: FakeEl[];
      listeners: Record<string, Array<() => void>>;
      hidden: boolean;
      textContent: string;
      setAttribute(name: string, value: string): void;
      getAttribute(name: string): string | null;
      classList: { toggle(name: string, force?: boolean): void };
      appendChild(child: FakeEl): FakeEl;
      contains(node: unknown): boolean;
      addEventListener(event: string, fn: () => void): void;
      focus(): void;
    }

    const fakeDoc: { activeElement: FakeEl | null; createElement(tag: string): FakeEl } = {
      activeElement: null,
      createElement(tag: string): FakeEl {
        let text = '';
        const el: FakeEl = {
          tagName: tag.toUpperCase(),
          type: '',
          disabled: false,
          className: '',
          dataset: {},
          attrs: {},
          children: [],
          listeners: {},
          hidden: false,
          get textContent(): string {
            return text;
          },
          set textContent(v: string) {
            text = v;
            if (v === '') {
              if (fakeDoc.activeElement && el.contains(fakeDoc.activeElement)) fakeDoc.activeElement = null;
              el.children = [];
            }
          },
          setAttribute(name: string, value: string) {
            el.attrs[name] = value;
          },
          getAttribute(name: string) {
            return Object.hasOwn(el.attrs, name) ? el.attrs[name]! : null;
          },
          classList: {
            toggle(name: string, force?: boolean) {
              if (name === 'hidden') el.hidden = Boolean(force);
            },
          },
          appendChild(child: FakeEl) {
            el.children.push(child);
            return child;
          },
          contains(node: unknown): boolean {
            return el === node || el.children.some((c) => c.contains(node));
          },
          addEventListener(event: string, fn: () => void) {
            (el.listeners[event] ??= []).push(fn);
          },
          focus() {
            fakeDoc.activeElement = el;
          },
        };
        return el;
      },
    };

    const upcomingSection = fakeDoc.createElement('section');
    const upcomingList = fakeDoc.createElement('ul');
    const upcomingEmpty = fakeDoc.createElement('p');
    const recentSection = fakeDoc.createElement('section');
    const recentFilters = fakeDoc.createElement('div');
    const recentList = fakeDoc.createElement('ul');
    const recentEmpty = fakeDoc.createElement('p');
    const opened: string[] = [];

    const apply = createHomeApplier(
      {
        dot: null,
        statusSection: null,
        statusList: fakeDoc.createElement('ul') as unknown as HTMLElement,
        primaryBox: fakeDoc.createElement('section') as unknown as HTMLElement,
        secondaryBox: fakeDoc.createElement('section') as unknown as HTMLElement,
        upcomingSection: upcomingSection as unknown as HTMLElement,
        upcomingList: upcomingList as unknown as HTMLElement,
        upcomingEmpty: upcomingEmpty as unknown as HTMLElement,
        recentSection: recentSection as unknown as HTMLElement,
        recentFilters: recentFilters as unknown as HTMLElement,
        recentList: recentList as unknown as HTMLElement,
        recentEmpty: recentEmpty as unknown as HTMLElement,
      },
      {
        onAction: () => undefined,
        onOpenRecentMeeting: (id) => opened.push(id),
      },
      fakeDoc as unknown as Pick<Document, 'createElement' | 'activeElement'>,
    );

    const nowMs = Date.parse('2026-12-17T10:05:00.000Z');
    const signedInSpec = describeTray(
      baseModel({
        auth: { kind: 'signed-in', orgSlug: 'dos', online: true, persisted: true },
        capture: {
          enabled: true,
          reconnectNeeded: false,
          agendaEnabled: true,
          phase: 'idle',
          meetingTitle: null,
          elapsedMs: 0,
          detectedApp: null,
          warning: null,
        },
      }),
    );

    const view = buildHomeViewState(signedInSpec, {
      agendaEnabled: true,
      nowMs,
      upcomingEvents: [
        {
          id: 'evt-live',
          title: 'Họp đang diễn ra',
          startsAt: '2026-12-17T10:00:00.000Z',
          endsAt: '2026-12-17T10:30:00.000Z',
          joinHost: 'meet.google.com',
        },
        {
          id: 'evt-under-min',
          title: 'Họp 30 giây nữa',
          startsAt: '2026-12-17T10:05:30.000Z',
          endsAt: '2026-12-17T10:35:00.000Z',
          joinHost: null,
        },
        {
          id: 'evt-upcoming',
          title: 'Họp 12 phút nữa',
          startsAt: '2026-12-17T10:17:00.000Z',
          endsAt: '2026-12-17T10:47:00.000Z',
          joinHost: null,
        },
        {
          id: 'evt-ended',
          title: 'Họp đã kết thúc',
          startsAt: '2026-12-17T09:00:00.000Z',
          endsAt: '2026-12-17T09:30:00.000Z',
          joinHost: null,
        },
      ],
      recentMeetings: [
        {
          meetingId: '11111111-1111-4111-8111-111111111111',
          title: 'Họp đã xong',
          recordedAtMs: nowMs - 300_000,
          lengthSeconds: 180,
          status: 'completed',
        },
        {
          meetingId: '22222222-2222-4222-8222-222222222222',
          title: 'Họp đang chạy',
          recordedAtMs: nowMs - 120_000,
          lengthSeconds: 90,
          status: 'processing',
        },
        {
          meetingId: '33333333-3333-4333-8333-333333333333',
          title: 'Họp vừa tải',
          recordedAtMs: nowMs - 60_000,
          lengthSeconds: 60,
          status: 'uploaded',
        },
      ],
    });

    apply(view);

    // Upcoming countdown badges: live -> Đang diễn ra, <1m -> single Sắp bắt đầu (no duplicate), +12m -> Còn 12 phút, ended -> none.
    const badgesFor = (idx: number) =>
      (upcomingList.children[idx]?.children[0]?.children[0]?.children ?? [])
        .filter((c) => c.className.includes('home-perm-badge'))
        .map((c) => ({ text: c.textContent, tone: c.dataset.tone, countdown: c.dataset.countdown }));

    expect(badgesFor(0)).toEqual([{ text: 'Đang diễn ra', tone: 'ok', countdown: 'in-progress' }]);
    expect(badgesFor(1)).toEqual([{ text: 'Sắp bắt đầu', tone: 'warn', countdown: 'imminent' }]);
    expect(badgesFor(2)).toEqual([{ text: 'Còn 12 phút', tone: 'info', countdown: 'upcoming' }]);
    expect(badgesFor(3)).toEqual([]);

    // Recent filter pills show live counts with Tất cả selected initially.
    expect(recentFilters.hidden).toBe(false);
    expect(recentFilters.children).toHaveLength(4);
    expect(
      recentFilters.children.map((btn) => ({
        id: btn.dataset.recentFilter,
        label: btn.children[0]?.textContent,
        count: btn.children[1]?.textContent,
        pressed: btn.getAttribute('aria-pressed'),
      })),
    ).toEqual([
      { id: 'all', label: 'Tất cả', count: '3', pressed: 'true' },
      { id: 'ready', label: 'Sẵn sàng', count: '1', pressed: 'false' },
      { id: 'processing', label: 'Đang xử lý', count: '2', pressed: 'false' },
      { id: 'error', label: 'Lỗi', count: '0', pressed: 'false' },
    ]);
    expect(recentList.children).toHaveLength(3);
    expect(recentEmpty.hidden).toBe(true);

    // Clicking "Sẵn sàng" filters to completed meeting, restores focus to pill, and preserves open action.
    const readyPill = recentFilters.children[1]!;
    readyPill.focus();
    readyPill.listeners.click?.[0]?.();
    expect(fakeDoc.activeElement?.dataset.recentFilter).toBe('ready');
    expect(recentFilters.children[1]!.getAttribute('aria-pressed')).toBe('true');
    expect(recentList.children).toHaveLength(1);
    expect(recentEmpty.hidden).toBe(true);
    const openBtn = recentList.children[0]!.children.find((c) => c.tagName === 'BUTTON')!;
    openBtn.listeners.click?.[0]?.();
    expect(opened).toEqual(['11111111-1111-4111-8111-111111111111']);

    // Clicking "Đang xử lý" includes both processing and uploaded meetings.
    recentFilters.children[2]!.listeners.click?.[0]?.();
    expect(recentList.children).toHaveLength(2);

    // Clicking "Lỗi" (0 items) renders informative empty-filter state cleanly.
    recentFilters.children[3]!.listeners.click?.[0]?.();
    expect(recentList.children).toHaveLength(0);
    expect(recentEmpty.hidden).toBe(false);
    expect(recentEmpty.textContent).toBe('Không có cuộc họp nào bị lỗi.');

    // Clearing recentMeetings hides filters/empty state and resets filter to "all" when meetings reappear.
    apply({ ...view, recentMeetings: [] });
    expect(recentSection.hidden).toBe(true);
    expect(recentFilters.hidden).toBe(true);
    expect(recentEmpty.hidden).toBe(true);

    apply(view);
    expect(recentFilters.children[0]!.getAttribute('aria-pressed')).toBe('true');
    expect(recentList.children).toHaveLength(3);

    // Critical runtime bundle invariant: home-ui.ts stripped to JS must have ZERO runtime ES module imports
    // because ui-bundle.ts does not serve home-model.js under ludy-desktop://ui/.
    const homeUiSrc = readFileSync(fileURLToPath(new URL('../src/capture/ui/home-ui.ts', import.meta.url)), 'utf8');
    const homeModelSrc = readFileSync(fileURLToPath(new URL('../src/capture/ui/home-model.ts', import.meta.url)), 'utf8');
    const homeHtml = readFileSync(fileURLToPath(new URL('../src/capture/ui/home.html', import.meta.url)), 'utf8');
    expect(stripTypeScriptTypes(homeUiSrc, { mode: 'strip' })).not.toMatch(/\bimport\s+[^'"]*['"]\.\//);
    expect(homeHtml).toContain('id="home-recent-filters"');
    expect(homeHtml).toContain('id="home-recent-empty"');
    expect(homeHtml).not.toMatch(/\sstyle=/);
    expect(homeHtml).not.toContain('\u2014');
    expect(homeUiSrc).not.toContain('\u2014');
    expect(homeModelSrc).not.toContain('\u2014');
  });

  it('evaluates Vietnam UTC+7 prep overdue boundaries and compact prep summary counts deterministically (#9717)', () => {
    // 2026-12-17T16:59:59Z === 2026-12-17 23:59:59 ICT (UTC+7): Dec 17 is due today, Dec 16 is overdue.
    const beforeVnMidnight = Date.parse('2026-12-17T16:59:59.000Z');
    expect(vietnamDateKey(beforeVnMidnight)).toBe('2026-12-17');
    expect(isPrepActionOverdue('2026-12-16', beforeVnMidnight)).toBe(true);
    expect(isPrepActionOverdue('2026-12-17', beforeVnMidnight)).toBe(false);
    expect(isPrepActionOverdue('2026-12-18', beforeVnMidnight)).toBe(false);

    // 1 second later: 2026-12-17T17:00:00Z === 2026-12-18 00:00:00 ICT (UTC+7): Dec 17 becomes overdue!
    const atVnMidnight = Date.parse('2026-12-17T17:00:00.000Z');
    expect(vietnamDateKey(atVnMidnight)).toBe('2026-12-18');
    expect(isPrepActionOverdue('2026-12-17', atVnMidnight)).toBe(true);
    expect(isPrepActionOverdue('2026-12-17T02:00:00.000Z', atVnMidnight)).toBe(true);
    expect(isPrepActionOverdue('2026-12-18', atVnMidnight)).toBe(false);

    // Invalid / missing dates or clocks never falsely flag overdue.
    expect(vietnamDateKey(Number.NaN)).toBeNull();
    expect(isPrepActionOverdue(null, atVnMidnight)).toBe(false);
    expect(isPrepActionOverdue('', atVnMidnight)).toBe(false);
    expect(isPrepActionOverdue('2026-02-31', atVnMidnight)).toBe(false);
    expect(isPrepActionOverdue('not-a-date', atVnMidnight)).toBe(false);
    expect(isPrepActionOverdue('2026-12-16', undefined)).toBe(false);

    // Compact Vietnamese collapsed summary counts.
    expect(
      formatPrepSummaryCounts({
        openActions: [
          { title: 'A', dueDate: '2026-12-16' },
          { title: 'B', dueDate: null },
        ],
        decisions: ['D1'],
      }),
    ).toBe('2 việc · 1 quyết định');
    expect(formatPrepSummaryCounts({ openActions: [{ title: 'A', dueDate: null }], decisions: [] })).toBe('1 việc');
    expect(formatPrepSummaryCounts({ openActions: [], decisions: ['D1', 'D2'] })).toBe('2 quyết định');
    expect(formatPrepSummaryCounts({ openActions: [], decisions: [] })).toBe('');

    // buildHomeViewState annotates overdue: true when nowMs is provided.
    const agendaId = '11111111-1111-4111-8111-111111111111';
    const prevMeetingId = '22222222-2222-4222-8222-222222222222';
    const signedInSpec = describeTray(
      baseModel({
        auth: { kind: 'signed-in', orgSlug: 'dos', online: true, persisted: true },
        capture: {
          enabled: true,
          reconnectNeeded: false,
          agendaEnabled: true,
          phase: 'idle',
          meetingTitle: null,
          elapsedMs: 0,
          detectedApp: null,
          warning: null,
        },
      }),
    );
    const view = buildHomeViewState(signedInSpec, {
      agendaEnabled: true,
      nowMs: atVnMidnight,
      upcomingEvents: [
        {
          id: agendaId,
          title: 'Họp giao ban',
          startsAt: '2026-12-18T02:00:00.000Z',
          endsAt: '2026-12-18T02:30:00.000Z',
          joinHost: 'meet.google.com',
        },
      ],
      agendaPrep: [
        {
          agendaId,
          previousMeetingId: prevMeetingId,
          previousMeetingTitle: 'Họp tuần trước',
          previousMeetingDate: '2026-12-11T02:00:00.000Z',
          decisions: ['Chốt giá quý 1'],
          openActions: [
            { title: 'Gửi hợp đồng', dueDate: '2026-12-17' },
            { title: 'Chuẩn bị slide', dueDate: '2026-12-18' },
          ],
        },
      ],
    });
    expect(view.upcomingEvents[0]?.prep?.openActions[0]?.overdue).toBe(true);
    expect(view.upcomingEvents[0]?.prep?.openActions[1]?.overdue).toBeUndefined();
  });

  it('renders Quá hạn overdue badges and collapsed item/decision counts in buildPrepCard and updates across Vietnam midnight (#9717)', () => {
    interface FakeEl {
      tagName: string;
      type: string;
      disabled: boolean;
      className: string;
      dataset: Record<string, string | undefined>;
      attrs: Record<string, string>;
      children: FakeEl[];
      listeners: Record<string, Array<() => void>>;
      hidden: boolean;
      textContent: string;
      setAttribute(name: string, value: string): void;
      classList: { toggle(name: string, force?: boolean): void };
      appendChild(child: FakeEl): FakeEl;
      contains(node: unknown): boolean;
      addEventListener(event: string, fn: () => void): void;
      focus(): void;
    }

    const fakeDoc: { activeElement: FakeEl | null; createElement(tag: string): FakeEl } = {
      activeElement: null,
      createElement(tag: string): FakeEl {
        let text = '';
        const el: FakeEl = {
          tagName: tag.toUpperCase(),
          type: '',
          disabled: false,
          className: '',
          dataset: {},
          attrs: {},
          children: [],
          listeners: {},
          hidden: false,
          get textContent(): string {
            return text;
          },
          set textContent(v: string) {
            text = v;
            if (v === '') el.children = [];
          },
          setAttribute(name: string, value: string) {
            el.attrs[name] = value;
          },
          classList: {
            toggle(name: string, force?: boolean) {
              if (name === 'hidden') el.hidden = Boolean(force);
            },
          },
          appendChild(child: FakeEl) {
            el.children.push(child);
            return child;
          },
          contains(node: unknown) {
            return el === node || el.children.some((c) => c.contains(node));
          },
          addEventListener(event: string, fn: () => void) {
            (el.listeners[event] ??= []).push(fn);
          },
          focus() {
            fakeDoc.activeElement = el;
          },
        };
        return el;
      },
    };

    const walk = (node: FakeEl): FakeEl[] => [node, ...node.children.flatMap(walk)];
    const agendaId = '11111111-1111-4111-8111-111111111111';
    const prevMeetingId = '22222222-2222-4222-8222-222222222222';
    const prep = {
      agendaId,
      previousMeetingId: prevMeetingId,
      previousMeetingTitle: 'Họp tuần trước',
      previousMeetingDate: '2026-12-11T02:00:00.000Z',
      decisions: ['Chốt giá quý 1'],
      openActions: [
        { title: 'Gửi hợp đồng', dueDate: '2026-12-17' },
        { title: 'Chuẩn bị slide', dueDate: '2026-12-18' },
      ],
    };

    // Direct buildPrepCard test at VN 2026-12-18 00:00:00 (2026-12-17T17:00:00Z).
    const collapsed = new Set<string>();
    const card = buildPrepCard(
      prep,
      collapsed,
      undefined,
      fakeDoc as unknown as Pick<Document, 'createElement' | 'activeElement'>,
      Date.parse('2026-12-17T17:00:00.000Z'),
    ) as unknown as FakeEl;

    const nodes = walk(card);
    const actionRows = nodes.filter((n) => n.className === 'home-prep-row');
    expect(actionRows[0]?.dataset.overdue).toBe('true');
    expect(actionRows[1]?.dataset.overdue).toBeUndefined();
    const row0Texts = walk(actionRows[0]!).map((n) => n.textContent).filter(Boolean);
    expect(row0Texts).toContain('Quá hạn');
    expect(row0Texts).toContain('Hạn 17/12');
    const row1Texts = walk(actionRows[1]!).map((n) => n.textContent).filter(Boolean);
    expect(row1Texts).not.toContain('Quá hạn');
    expect(row1Texts).toContain('Hạn 18/12');

    // Expanded initially: prevMeta visible, collapsed summary hidden.
    const toggleBtn = nodes.find((n) => n.className === 'home-prep-toggle')!;
    const prevMeta = nodes.find((n) => n.className === 'home-prep-meta')!;
    const summaryWrap = nodes.find((n) => n.className === 'home-prep-summary')!;
    const countsSpan = nodes.find((n) => n.className === 'home-prep-counts')!;
    const collapsedOverdue = nodes.find((n) => n.className.includes('home-prep-collapsed-overdue'))!;
    expect(prevMeta.hidden).toBe(false);
    expect(summaryWrap.hidden).toBe(true);
    expect(countsSpan.textContent).toBe('2 việc · 1 quyết định');
    expect(collapsedOverdue.textContent).toBe('1 quá hạn');

    // Collapsing swaps disclosure header to compact counts + overdue badge; re-expanding restores prevMeta.
    toggleBtn.listeners.click?.[0]?.();
    expect(toggleBtn.attrs['aria-expanded']).toBe('false');
    expect(prevMeta.hidden).toBe(true);
    expect(summaryWrap.hidden).toBe(false);
    toggleBtn.listeners.click?.[0]?.();
    expect(toggleBtn.attrs['aria-expanded']).toBe('true');
    expect(prevMeta.hidden).toBe(false);
    expect(summaryWrap.hidden).toBe(true);

    // createHomeApplier with injectable clock re-renders prep overdue cleanly when crossing Vietnam UTC+7 midnight.
    let currentNowMs = Date.parse('2026-12-17T16:59:59.000Z');
    const upcomingSection = fakeDoc.createElement('section');
    const upcomingList = fakeDoc.createElement('ul');
    const upcomingEmpty = fakeDoc.createElement('p');
    const apply = createHomeApplier(
      {
        dot: null,
        statusSection: null,
        statusList: fakeDoc.createElement('ul') as unknown as HTMLElement,
        primaryBox: fakeDoc.createElement('section') as unknown as HTMLElement,
        secondaryBox: fakeDoc.createElement('section') as unknown as HTMLElement,
        upcomingSection: upcomingSection as unknown as HTMLElement,
        upcomingList: upcomingList as unknown as HTMLElement,
        upcomingEmpty: upcomingEmpty as unknown as HTMLElement,
      },
      { onAction: () => undefined },
      fakeDoc as unknown as Pick<Document, 'createElement' | 'activeElement'>,
      () => currentNowMs,
    );

    const idleSpec = describeTray(
      baseModel({
        auth: { kind: 'signed-in', orgSlug: 'dos', online: true, persisted: true },
        capture: {
          enabled: true,
          reconnectNeeded: false,
          agendaEnabled: true,
          phase: 'idle',
          meetingTitle: null,
          elapsedMs: 0,
          detectedApp: null,
          warning: null,
        },
      }),
    );
    const state = buildHomeViewState(idleSpec, {
      agendaEnabled: true,
      upcomingEvents: [
        {
          id: agendaId,
          title: 'Họp giao ban',
          startsAt: '2026-12-18T02:00:00.000Z',
          endsAt: '2026-12-18T02:30:00.000Z',
          joinHost: 'meet.google.com',
        },
      ],
      agendaPrep: [prep],
    });

    apply(state);
    expect(walk(upcomingList).some((n) => n.textContent === 'Quá hạn')).toBe(false);

    // Cross Vietnam UTC+7 midnight -> Dec 17 due item becomes Quá hạn.
    currentNowMs = Date.parse('2026-12-17T17:00:00.000Z');
    apply(state);
    expect(walk(upcomingList).some((n) => n.textContent === 'Quá hạn')).toBe(true);
  });

  it('formats Vietnamese Pre-Meeting Prep plain text with UTC+7 overdue markers and locks async copy while in-flight (#9855/#10302)', async () => {
    const agendaId = '11111111-1111-4111-8111-111111111111';
    const prevMeetingId = '22222222-2222-4222-8222-222222222222';
    const prep = {
      agendaId,
      previousMeetingId: prevMeetingId,
      previousMeetingTitle: 'Họp giao ban tuần trước',
      previousMeetingDate: '2026-12-11T17:30:00.000Z', // 2026-12-12 00:30 ICT (UTC+7)
      decisions: ['Chốt giá quý 1', 'Mở thêm kho quận 7'],
      openActions: [
        { title: 'Gửi hợp đồng', dueDate: '2026-12-17' },
        { title: 'Chuẩn bị slide', dueDate: '2026-12-18' },
        { title: 'Gọi khách hàng', dueDate: null },
      ],
    };

    const beforeVnMidnight = Date.parse('2026-12-17T16:59:59.000Z');
    const atVnMidnight = Date.parse('2026-12-17T17:00:00.000Z');

    const beforeText = formatHomePrepForCopy(prep, beforeVnMidnight);
    expect(beforeText).toBe(
      [
        'Chuẩn bị họp: Họp giao ban tuần trước (12/12/2026)',
        '',
        'Việc còn dở:',
        '- Gửi hợp đồng (Hạn 17/12/2026)',
        '- Chuẩn bị slide (Hạn 18/12/2026)',
        '- Gọi khách hàng',
        '',
        'Quyết định buổi trước:',
        '- Chốt giá quý 1',
        '- Mở thêm kho quận 7',
      ].join('\n'),
    );
    expect(beforeText).not.toContain('Quá hạn');
    expect(beforeText).not.toContain('\u2014');

    const afterText = formatHomePrepForCopy(prep, atVnMidnight);
    expect(afterText).toContain('- Gửi hợp đồng (Hạn 17/12/2026, Quá hạn)');
    expect(afterText).toContain('- Chuẩn bị slide (Hạn 18/12/2026)');
    expect(afterText).not.toContain('\u2014');

    // Omits empty sections cleanly and handles missing date / overdue without dueDate.
    expect(
      formatHomePrepForCopy({
        agendaId,
        previousMeetingId: prevMeetingId,
        previousMeetingTitle: 'Họp nhanh',
        previousMeetingDate: '',
        decisions: [],
        openActions: [{ title: 'Xử lý gấp', dueDate: null, overdue: true }],
      }),
    ).toBe('Chuẩn bị họp: Họp nhanh\n\nViệc còn dở:\n- Xử lý gấp (Quá hạn)');

    interface FakeEl {
      tagName: string;
      type: string;
      disabled: boolean;
      className: string;
      dataset: Record<string, string | undefined>;
      attrs: Record<string, string>;
      children: FakeEl[];
      listeners: Record<string, Array<() => void>>;
      hidden: boolean;
      textContent: string;
      setAttribute(name: string, value: string): void;
      classList: { toggle(name: string, force?: boolean): void };
      appendChild(child: FakeEl): FakeEl;
      contains(node: unknown): boolean;
      addEventListener(event: string, fn: () => void): void;
      focus(): void;
    }

    const fakeDoc: { activeElement: FakeEl | null; createElement(tag: string): FakeEl } = {
      activeElement: null,
      createElement(tag: string): FakeEl {
        let text = '';
        const el: FakeEl = {
          tagName: tag.toUpperCase(),
          type: '',
          disabled: false,
          className: '',
          dataset: {},
          attrs: {},
          children: [],
          listeners: {},
          hidden: false,
          get textContent(): string {
            return text;
          },
          set textContent(v: string) {
            text = v;
            if (v === '') el.children = [];
          },
          setAttribute(name: string, value: string) {
            el.attrs[name] = value;
          },
          classList: {
            toggle(name: string, force?: boolean) {
              if (name === 'hidden') el.hidden = Boolean(force);
            },
          },
          appendChild(child: FakeEl) {
            el.children.push(child);
            return child;
          },
          contains(node: unknown) {
            return el === node || el.children.some((c) => c.contains(node));
          },
          addEventListener(event: string, fn: () => void) {
            (el.listeners[event] ??= []).push(fn);
          },
          focus() {
            fakeDoc.activeElement = el;
          },
        };
        return el;
      },
    };
    const walk = (node: FakeEl): FakeEl[] => [node, ...node.children.flatMap(walk)];

    const pending: Array<{ text: string; resolve: () => void; reject: (err: Error) => void }> = [];
    const copyFn = (text: string) =>
      new Promise<void>((resolve, reject) => {
        pending.push({ text, resolve, reject });
      });

    const card = buildPrepCard(
      prep,
      new Set<string>(),
      undefined,
      fakeDoc as unknown as Pick<Document, 'createElement' | 'activeElement'>,
      atVnMidnight,
      copyFn,
    ) as unknown as FakeEl;

    const nodes = walk(card);
    const actionsRow = nodes.find((n) => n.className === 'home-card-actions')!;
    expect(actionsRow).toBeDefined();
    const copyBtn = actionsRow.children.find((n) => n.className.includes('home-prep-copy'))!;
    const openBtn = actionsRow.children.find((n) => n.className.includes('home-prep-open'))!;
    expect(copyBtn.className).toContain('home-inline-btn');
    expect(copyBtn.textContent).toBe('Sao chép chuẩn bị');
    expect(openBtn.textContent).toBe('Mở trên Ludy');

    const statusEl = nodes.find((n) => n.className.includes('home-prep-copy-status'))!;
    expect(statusEl.attrs.role).toBe('status');
    expect(statusEl.attrs['aria-live']).toBe('polite');
    expect(statusEl.hidden).toBe(true);

    // Click #1 locks copyBtn while copying; click #2 while in-flight is ignored so clipboard writes never overlap.
    copyBtn.listeners.click?.[0]?.();
    expect(copyBtn.disabled).toBe(true);
    expect(copyBtn.attrs['aria-busy']).toBe('true');
    copyBtn.listeners.click?.[0]?.();
    await Promise.resolve();
    expect(pending).toHaveLength(1);
    expect(pending[0]?.text).toBe(afterText);

    pending[0]!.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(copyBtn.disabled).toBe(false);
    expect(statusEl.textContent).toBe('Đã sao chép');
    expect(statusEl.hidden).toBe(false);

    // Next click locks copyBtn again and surfaces error message + unlocks on rejection.
    copyBtn.listeners.click?.[0]?.();
    expect(copyBtn.disabled).toBe(true);
    copyBtn.listeners.click?.[0]?.();
    await Promise.resolve();
    expect(pending).toHaveLength(2);
    pending[1]!.reject(new Error('clipboard denied'));
    await new Promise((r) => setTimeout(r, 0));
    expect(copyBtn.disabled).toBe(false);
    expect(statusEl.textContent).toBe('Không sao chép được');

    // Electron clipboard-sanitized-write fallback: when navigator.clipboard.writeText rejects,
    // defaultCopyPrepText falls back to a CSP-safe .visually-hidden textarea + execCommand('copy') and restores focus.
    const g = globalThis as Record<string, unknown>;
    const prevNavigator = Object.getOwnPropertyDescriptor(g, 'navigator');
    const prevDocument = g.document;
    try {
      let restoredFocus = false;
      let removed = false;
      let selectedValue = '';
      let textareaClass = '';
      const prevActive = {
        focus() {
          restoredFocus = true;
        },
      };
      const fakeBody = {
        children: [] as unknown[],
        appendChild(node: unknown) {
          this.children.push(node);
          return node;
        },
      };
      Object.defineProperty(g, 'navigator', {
        configurable: true,
        value: {
          clipboard: {
            writeText: async () => {
              throw new Error('NotAllowedError');
            },
          },
        },
      });
      g.document = {
        activeElement: prevActive,
        body: fakeBody,
        createElement: () => ({
          value: '',
          className: '',
          readOnly: false,
          tabIndex: 0,
          setAttribute: () => undefined,
          focus: () => undefined,
          select() {
            selectedValue = this.value;
            textareaClass = this.className;
          },
          remove() {
            removed = true;
          },
        }),
        execCommand: (cmd: string) => cmd === 'copy',
      };
      await defaultCopyPrepText(afterText);
      expect(selectedValue).toBe(afterText);
      expect(textareaClass).toBe('visually-hidden');
      expect(removed).toBe(true);
      expect(restoredFocus).toBe(true);
    } finally {
      if (prevNavigator) Object.defineProperty(g, 'navigator', prevNavigator);
      else delete g.navigator;
      g.document = prevDocument;
    }
  });

  it('auto-ticks upcoming countdown badges in-place every 30s while visible, pauses when hidden, syncs on visibility restore, and preserves focus (#9855)', () => {
    const startIso = '2026-12-18T10:00:00.000Z';
    const endIso = '2026-12-18T10:30:00.000Z';
    const startMs = Date.parse(startIso);
    const endMs = Date.parse(endIso);

    // Pure model helper recomputes countdowns cleanly.
    const recomputed = recomputeUpcomingEventCountdowns(
      [{ id: 'evt-1', title: 'Họp nhóm', startsAt: startIso, endsAt: endIso, joinHost: 'meet.google.com' }],
      startMs - 30_000,
    );
    expect(recomputed[0]?.countdown).toEqual({ kind: 'imminent', label: 'Sắp bắt đầu', tone: 'warn' });
    expect(recomputed[0]?.imminent).toBe(true);

    interface FakeEl {
      tagName: string;
      type: string;
      disabled: boolean;
      className: string;
      dataset: Record<string, string | undefined>;
      attrs: Record<string, string>;
      children: FakeEl[];
      listeners: Record<string, Array<() => void>>;
      hidden: boolean;
      textContent: string;
      setAttribute(name: string, value: string): void;
      classList: { toggle(name: string, force?: boolean): void };
      appendChild(child: FakeEl): FakeEl;
      contains(node: unknown): boolean;
      addEventListener(event: string, fn: () => void): void;
      focus(): void;
    }

    const fakeDoc: { activeElement: FakeEl | null; createElement(tag: string): FakeEl } = {
      activeElement: null,
      createElement(tag: string): FakeEl {
        let text = '';
        const el: FakeEl = {
          tagName: tag.toUpperCase(),
          type: '',
          disabled: false,
          className: '',
          dataset: {},
          attrs: {},
          children: [],
          listeners: {},
          hidden: false,
          get textContent(): string {
            return text;
          },
          set textContent(v: string) {
            text = v;
            if (v === '') {
              if (fakeDoc.activeElement && el.contains(fakeDoc.activeElement)) fakeDoc.activeElement = null;
              el.children = [];
            }
          },
          setAttribute(name: string, value: string) {
            el.attrs[name] = value;
          },
          classList: {
            toggle(name: string, force?: boolean) {
              if (name === 'hidden') el.hidden = Boolean(force);
            },
          },
          appendChild(child: FakeEl) {
            el.children.push(child);
            return child;
          },
          contains(node: unknown) {
            return el === node || el.children.some((c) => c.contains(node));
          },
          addEventListener(event: string, fn: () => void) {
            (el.listeners[event] ??= []).push(fn);
          },
          focus() {
            fakeDoc.activeElement = el;
          },
        };
        return el;
      },
    };

    let currentNowMs = startMs - 6 * 60_000;
    const upcomingSection = fakeDoc.createElement('section');
    const upcomingList = fakeDoc.createElement('ul');
    const upcomingEmpty = fakeDoc.createElement('p');
    const apply = createHomeApplier(
      {
        dot: null,
        statusSection: null,
        statusList: fakeDoc.createElement('ul') as unknown as HTMLElement,
        primaryBox: fakeDoc.createElement('section') as unknown as HTMLElement,
        secondaryBox: fakeDoc.createElement('section') as unknown as HTMLElement,
        upcomingSection: upcomingSection as unknown as HTMLElement,
        upcomingList: upcomingList as unknown as HTMLElement,
        upcomingEmpty: upcomingEmpty as unknown as HTMLElement,
      },
      { onAction: () => undefined },
      fakeDoc as unknown as Pick<Document, 'createElement' | 'activeElement'>,
      () => currentNowMs,
    );

    const idleSpec = describeTray(
      baseModel({
        auth: { kind: 'signed-in', orgSlug: 'dos', online: true, persisted: true },
        capture: {
          enabled: true,
          reconnectNeeded: false,
          agendaEnabled: true,
          phase: 'idle',
          meetingTitle: null,
          elapsedMs: 0,
          detectedApp: null,
          warning: null,
        },
      }),
    );

    apply(
      buildHomeViewState(idleSpec, {
        agendaEnabled: true,
        nowMs: currentNowMs,
        upcomingEvents: [
          {
            id: 'evt-tick',
            title: 'Họp sản phẩm',
            startsAt: startIso,
            endsAt: endIso,
            joinHost: 'meet.google.com',
          },
        ],
      }),
    );

    const badgesNow = () =>
      (upcomingList.children[0]?.children[0]?.children[0]?.children ?? [])
        .filter((c) => c.className.includes('home-perm-badge'))
        .map((c) => c.textContent);

    const recordBtn = upcomingList.children[0]!.children.find((c) => c.tagName === 'BUTTON')!;
    recordBtn.focus();
    expect(badgesNow()).toEqual(['Còn 6 phút']);

    // Wire visibility-aware ticker with deterministic interval stub.
    let docHidden = false;
    const tickerHooks: { visCb: (() => void) | null; intervalCb: (() => void) | null } = {
      visCb: null,
      intervalCb: null,
    };
    let intervalMsRecorded = 0;
    let clearCount = 0;

    const ticker = createVisibilityCountdownTicker({
      intervalMs: HOME_COUNTDOWN_TICK_MS,
      isHidden: () => docHidden,
      hasUpcoming: () => apply.hasUpcomingEvents(),
      onTick: () => {
        apply.tickCountdowns();
      },
      addVisibilityListener: (cb) => {
        tickerHooks.visCb = cb;
        return () => {
          tickerHooks.visCb = null;
        };
      },
      setIntervalFn: (cb, ms) => {
        tickerHooks.intervalCb = cb;
        intervalMsRecorded = ms;
        return 42 as unknown as ReturnType<typeof setInterval>;
      },
      clearIntervalFn: () => {
        tickerHooks.intervalCb = null;
        clearCount += 1;
      },
    });

    ticker.sync();
    expect(ticker.isRunning()).toBe(true);
    expect(intervalMsRecorded).toBe(30_000);

    // Advance clock to 30s before start -> tick updates badge in-place to "Sắp bắt đầu" & preserves button identity + focus.
    currentNowMs = startMs - 30_000;
    tickerHooks.intervalCb?.();
    expect(badgesNow()).toEqual(['Sắp bắt đầu']);
    expect(upcomingList.children[0]?.children.find((c) => c.tagName === 'BUTTON')).toBe(recordBtn);
    expect(fakeDoc.activeElement).toBe(recordBtn);

    // Hide document -> ticker pauses automatically.
    docHidden = true;
    tickerHooks.visCb?.();
    expect(ticker.isRunning()).toBe(false);
    expect(clearCount).toBe(1);

    // Time passes into active meeting while hidden -> restoring visibility syncs immediately to "Đang diễn ra" and restarts interval.
    currentNowMs = startMs + 5 * 60_000;
    docHidden = false;
    tickerHooks.visCb?.();
    expect(ticker.isRunning()).toBe(true);
    expect(badgesNow()).toEqual(['Đang diễn ra']);
    expect(fakeDoc.activeElement).toBe(recordBtn);

    // Meeting ends -> countdown badge clears cleanly while preserving focus.
    currentNowMs = endMs + 1_000;
    tickerHooks.intervalCb?.();
    expect(badgesNow()).toEqual([]);
    expect(fakeDoc.activeElement).toBe(recordBtn);

    ticker.dispose();
    expect(ticker.isRunning()).toBe(false);
    expect(tickerHooks.visCb).toBeNull();
  });

  it('handles Home keyboard triage shortcuts (Cmd/Ctrl+R, F5, 1-4) outside editable elements and guards visibility (#9855)', () => {
    expect(resolveHomeRecentFilterKey('1')).toBe('all');
    expect(resolveHomeRecentFilterKey('2')).toBe('ready');
    expect(resolveHomeRecentFilterKey('3')).toBe('processing');
    expect(resolveHomeRecentFilterKey('4')).toBe('error');
    expect(resolveHomeRecentFilterKey('5')).toBeNull();
    expect(resolveHomeRecentFilterKey('a')).toBeNull();

    let keyListener: ((ev: HomeKeyboardShortcutEvent) => void) | null = null;
    let filterBarVisible = true;
    let refreshCount = 0;
    const selectedFilters: string[] = [];

    const dispose = bindHomeKeyboardShortcuts({
      addKeydownListener: (cb) => {
        keyListener = cb;
        return () => {
          keyListener = null;
        };
      },
      isFilterBarVisible: () => filterBarVisible,
      onRefresh: () => {
        refreshCount += 1;
      },
      onSelectFilter: (filter) => {
        selectedFilters.push(filter);
      },
    });

    const fire = (ev: Omit<HomeKeyboardShortcutEvent, 'preventDefault'>) => {
      let prevented = false;
      keyListener?.({
        ...ev,
        preventDefault: () => {
          prevented = true;
        },
      });
      return prevented;
    };

    // Cmd+R, Ctrl+R, F5 trigger refresh and preventDefault; held key repeats are ignored.
    expect(fire({ key: 'r', metaKey: true })).toBe(true);
    expect(fire({ key: 'R', ctrlKey: true })).toBe(true);
    expect(fire({ key: 'F5' })).toBe(true);
    expect(fire({ key: 'F5', repeat: true })).toBe(false);
    expect(fire({ key: 'r', ctrlKey: true, repeat: true })).toBe(false);
    expect(refreshCount).toBe(3);

    // 1..4 switch filters when filter bar is visible.
    expect(fire({ key: '1' })).toBe(true);
    expect(fire({ key: '2' })).toBe(true);
    expect(fire({ key: '3' })).toBe(true);
    expect(fire({ key: '4' })).toBe(true);
    expect(selectedFilters).toEqual(['all', 'ready', 'processing', 'error']);

    // Modified 1..4 (e.g. Cmd+1) or hidden filter bar are ignored.
    expect(fire({ key: '2', metaKey: true })).toBe(false);
    filterBarVisible = false;
    expect(fire({ key: '2' })).toBe(false);
    expect(selectedFilters).toEqual(['all', 'ready', 'processing', 'error']);

    // Editable inputs/textareas/selects/contenteditable are never hijacked.
    filterBarVisible = true;
    for (const target of [
      { tagName: 'INPUT' },
      { tagName: 'TEXTAREA' },
      { tagName: 'SELECT' },
      { tagName: 'DIV', isContentEditable: true },
    ]) {
      expect(fire({ key: 'r', ctrlKey: true, target: target as unknown as EventTarget })).toBe(false);
      expect(fire({ key: 'F5', target: target as unknown as EventTarget })).toBe(false);
      expect(fire({ key: '2', target: target as unknown as EventTarget })).toBe(false);
    }
    expect(refreshCount).toBe(3);
    expect(selectedFilters).toEqual(['all', 'ready', 'processing', 'error']);

    // Vietnamese IME composition (isComposing, legacy Electron keyCode === 229, or Process key) never fires shortcuts (#10051).
    filterBarVisible = true;
    expect(fire({ key: '1', keyCode: 229 })).toBe(false);
    expect(fire({ key: '2', keyCode: 229 })).toBe(false);
    expect(fire({ key: 'r', ctrlKey: true, keyCode: 229 })).toBe(false);
    expect(fire({ key: 'r', metaKey: true, keyCode: 229 })).toBe(false);
    expect(fire({ key: 'F5', keyCode: 229 })).toBe(false);
    expect(fire({ key: '3', isComposing: true })).toBe(false);
    expect(fire({ key: 'Process', keyCode: 229 })).toBe(false);
    expect(refreshCount).toBe(3);
    expect(selectedFilters).toEqual(['all', 'ready', 'processing', 'error']);

    // Non-IME keyCode still works normally.
    expect(fire({ key: '2', keyCode: 50 })).toBe(true);
    expect(selectedFilters).toEqual(['all', 'ready', 'processing', 'error', 'ready']);

    dispose();
    expect(keyListener).toBeNull();

    // home.html carries keyboard shortcut hints and aria-keyshortcuts cleanly without inline styles or em dashes.
    const homeHtml = readFileSync(fileURLToPath(new URL('../src/capture/ui/home.html', import.meta.url)), 'utf8');
    expect(homeHtml).toContain('aria-keyshortcuts="Control+R Meta+R F5"');
    expect(homeHtml).not.toMatch(/\sstyle=/);
    expect(homeHtml).not.toContain('\u2014');
  });

  it('guards bootHomeUi homeInit disposal/focus/rejections and deduplicates in-flight bridge IPC calls (#10051)', async () => {
    interface FakeEl {
      id: string;
      tagName: string;
      type: string;
      disabled: boolean;
      className: string;
      dataset: Record<string, string | undefined>;
      attrs: Record<string, string>;
      children: FakeEl[];
      listeners: Record<string, Array<(ev?: unknown) => void>>;
      hidden: boolean;
      focusedCount: number;
      textContent: string;
      setAttribute(name: string, value: string): void;
      getAttribute(name: string): string | null;
      removeAttribute(name: string): void;
      classList: { toggle(name: string, force?: boolean): void; contains(name: string): boolean };
      appendChild(child: FakeEl): FakeEl;
      contains(node: unknown): boolean;
      addEventListener(event: string, fn: (ev?: unknown) => void): void;
      focus(): void;
    }

    const createFakeEnv = () => {
      const byId = new Map<string, FakeEl>();
      const docListeners: Record<string, Array<(ev?: unknown) => void>> = {};
      const winListeners: Record<string, Array<(ev?: unknown) => void>> = {};

      const makeEl = (tag: string, id = ''): FakeEl => {
        let text = '';
        const el: FakeEl = {
          id,
          tagName: tag.toUpperCase(),
          type: '',
          disabled: false,
          className: '',
          dataset: {},
          attrs: {},
          children: [],
          listeners: {},
          hidden: false,
          focusedCount: 0,
          get textContent(): string {
            return text;
          },
          set textContent(v: string) {
            text = v;
            if (v === '') {
              if (fakeDoc.activeElement && el.contains(fakeDoc.activeElement)) fakeDoc.activeElement = null;
              el.children = [];
            }
          },
          setAttribute(name: string, value: string) {
            el.attrs[name] = value;
          },
          getAttribute(name: string) {
            return Object.hasOwn(el.attrs, name) ? el.attrs[name]! : null;
          },
          removeAttribute(name: string) {
            delete el.attrs[name];
          },
          classList: {
            toggle(name: string, force?: boolean) {
              if (name === 'hidden') el.hidden = Boolean(force);
            },
            contains(name: string) {
              return name === 'hidden' && el.hidden;
            },
          },
          appendChild(child: FakeEl) {
            el.children.push(child);
            return child;
          },
          contains(node: unknown): boolean {
            return el === node || el.children.some((c) => c.contains(node));
          },
          addEventListener(event: string, fn: (ev?: unknown) => void) {
            (el.listeners[event] ??= []).push(fn);
          },
          focus() {
            el.focusedCount += 1;
            fakeDoc.activeElement = el;
          },
        };
        if (id) byId.set(id, el);
        return el;
      };

      const fakeDoc = {
        hidden: false,
        readyState: 'complete',
        activeElement: null as FakeEl | null,
        createElement: (tag: string) => makeEl(tag),
        getElementById: (id: string) => byId.get(id) ?? null,
        addEventListener: (event: string, fn: (ev?: unknown) => void) => {
          (docListeners[event] ??= []).push(fn);
        },
        removeEventListener: (event: string, fn: (ev?: unknown) => void) => {
          const list = docListeners[event];
          if (list) docListeners[event] = list.filter((cb) => cb !== fn);
        },
      };

      const elements = {
        heading: makeEl('h1', 'home-heading'),
        dot: makeEl('span', 'home-dot'),
        statusSection: makeEl('section', 'home-status'),
        statusList: makeEl('ul', 'home-status-list'),
        primaryBox: makeEl('section', 'home-primary-actions'),
        secondaryBox: makeEl('section', 'home-secondary-actions'),
        upcomingSection: makeEl('section', 'home-upcoming'),
        upcomingList: makeEl('ul', 'home-upcoming-list'),
        upcomingEmpty: makeEl('p', 'home-upcoming-empty'),
        upcomingRefresh: makeEl('button', 'home-upcoming-refresh'),
        recentSection: makeEl('section', 'home-recent'),
        recentFilters: makeEl('div', 'home-recent-filters'),
        recentList: makeEl('ul', 'home-recent-list'),
        recentEmpty: makeEl('p', 'home-recent-empty'),
        recentRefresh: makeEl('button', 'home-recent-refresh'),
        macPermsSection: makeEl('section', 'home-mac-perms'),
        macPermsList: makeEl('ul', 'home-mac-perms-list'),
        permsRefresh: makeEl('button', 'home-perms-refresh'),
      };

      const fakeWin = {
        ludyDesktopBridge: undefined as unknown,
        addEventListener: (event: string, fn: (ev?: unknown) => void) => {
          (winListeners[event] ??= []).push(fn);
        },
        removeEventListener: (event: string, fn: (ev?: unknown) => void) => {
          const list = winListeners[event];
          if (list) winListeners[event] = list.filter((cb) => cb !== fn);
        },
        dispatch: (event: string, payload?: unknown) => {
          const listeners = winListeners[event];
          if (!listeners) return;
          for (const cb of listeners.slice()) cb(payload);
        },
      };

      return { fakeDoc, fakeWin, elements, winListeners };
    };

    const walk = (node: FakeEl): FakeEl[] => [node, ...node.children.flatMap(walk)];
    const flush = async () => {
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    };

    const agendaId = '11111111-1111-4111-8111-111111111111';
    const prevMeetingId = '22222222-2222-4222-8222-222222222222';
    const recentMeetingId = '33333333-3333-4333-8333-333333333333';
    const signedInSpec = describeTray(
      baseModel({
        auth: { kind: 'signed-in', orgSlug: 'dos', online: true, persisted: true },
        capture: {
          enabled: true,
          reconnectNeeded: false,
          agendaEnabled: true,
          phase: 'idle',
          meetingTitle: null,
          elapsedMs: 0,
          detectedApp: null,
          warning: null,
        },
      }),
    );
    const fullState = buildHomeViewState(signedInSpec, {
      agendaEnabled: true,
      nowMs: Date.parse('2026-12-18T01:00:00.000Z'),
      upcomingEvents: [
        {
          id: agendaId,
          title: 'Họp giao ban',
          startsAt: '2026-12-18T02:00:00.000Z',
          endsAt: '2026-12-18T02:30:00.000Z',
          joinHost: 'meet.google.com',
        },
      ],
      agendaPrep: [
        {
          agendaId,
          previousMeetingId: prevMeetingId,
          previousMeetingTitle: 'Họp tuần trước',
          previousMeetingDate: '2026-12-11T02:00:00.000Z',
          decisions: ['Chốt giá quý 1'],
          openActions: [{ title: 'Gửi hợp đồng', dueDate: '2026-12-17' }],
        },
      ],
      recentMeetings: [
        {
          meetingId: recentMeetingId,
          title: 'Họp gần đây',
          recordedAtMs: Date.parse('2026-12-18T00:30:00.000Z'),
          lengthSeconds: 120,
          status: 'completed',
        },
      ],
      macPermissions: { microphone: 'not-determined', coreAudioSupported: true, helperInstalled: true },
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const g = globalThis as Record<string, unknown>;
    const hasPrevWindow = Object.hasOwn(g, 'window');
    const hasPrevDocument = Object.hasOwn(g, 'document');
    const prevWindow = g.window;
    const prevDocument = g.document;

    try {
      // Case 1: homeInit resolves normally -> applies state and focuses heading; rapid IPC clicks deduplicate and rejections release locks cleanly.
      const env1 = createFakeEnv();
      const deferred = <T,>() => {
        let resolve!: (v: T) => void;
        let reject!: (err: Error) => void;
        const promise = new Promise<T>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        return { promise, resolve, reject };
      };

      const actionCalls: string[] = [];
      const actionQueue: Array<ReturnType<typeof deferred<boolean>>> = [];
      const recordCalls: string[] = [];
      const recordQueue: Array<ReturnType<typeof deferred<boolean>>> = [];
      const prepCalls: string[] = [];
      const prepQueue: Array<ReturnType<typeof deferred<boolean>>> = [];
      const recentCalls: string[] = [];
      const recentQueue: Array<ReturnType<typeof deferred<boolean>>> = [];
      let micCalls = 0;
      const micQueue: Array<ReturnType<typeof deferred<boolean>>> = [];
      const settingsCalls: string[] = [];
      const settingsQueue: Array<ReturnType<typeof deferred<boolean>>> = [];
      let agendaRefreshCalls = 0;
      const agendaRefreshQueue: Array<ReturnType<typeof deferred<unknown>>> = [];
      let recentRefreshCalls = 0;
      const recentRefreshQueue: Array<ReturnType<typeof deferred<unknown>>> = [];
      let permsRefreshCalls = 0;
      const permsRefreshQueue: Array<ReturnType<typeof deferred<unknown>>> = [];
      const initDeferred1 = deferred<ReturnType<typeof buildHomeViewState> | null>();

      env1.fakeWin.ludyDesktopBridge = {
        homeInit: () => initDeferred1.promise,
        homeAction: (id: string) => {
          actionCalls.push(id);
          const d = deferred<boolean>();
          actionQueue.push(d);
          return d.promise;
        },
        homeRecordEvent: (eventId: string) => {
          recordCalls.push(eventId);
          const d = deferred<boolean>();
          recordQueue.push(d);
          return d.promise;
        },
        homeOpenPrepMeeting: (meetingId: string) => {
          prepCalls.push(meetingId);
          const d = deferred<boolean>();
          prepQueue.push(d);
          return d.promise;
        },
        homeOpenRecentMeeting: (meetingId: string) => {
          recentCalls.push(meetingId);
          const d = deferred<boolean>();
          recentQueue.push(d);
          return d.promise;
        },
        homeRequestMacMic: () => {
          micCalls += 1;
          const d = deferred<boolean>();
          micQueue.push(d);
          return d.promise;
        },
        homeOpenMacSettings: (target: string) => {
          settingsCalls.push(target);
          const d = deferred<boolean>();
          settingsQueue.push(d);
          return d.promise;
        },
        homeRefreshAgenda: () => {
          agendaRefreshCalls += 1;
          const d = deferred<unknown>();
          agendaRefreshQueue.push(d);
          return d.promise;
        },
        homeRefreshRecent: () => {
          recentRefreshCalls += 1;
          const d = deferred<unknown>();
          recentRefreshQueue.push(d);
          return d.promise;
        },
        homeRefreshPermissions: () => {
          permsRefreshCalls += 1;
          const d = deferred<unknown>();
          permsRefreshQueue.push(d);
          return d.promise;
        },
        onHomeState: () => () => undefined,
      };

      g.window = env1.fakeWin;
      g.document = env1.fakeDoc;
      bootHomeUi();

      initDeferred1.resolve(fullState);
      await flush();
      expect(env1.elements.heading.focusedCount).toBe(1);

      // Rapid double-click on primary action ('record') dispatches once; distinct action ('open') is not blocked.
      const recordActionBtn = env1.elements.primaryBox.children.find((b) => b.dataset.actionId === 'record')!;
      const openActionBtn = env1.elements.secondaryBox.children.find((b) => b.dataset.actionId === 'open')!;
      recordActionBtn.listeners.click?.[0]?.();
      recordActionBtn.listeners.click?.[0]?.();
      openActionBtn.listeners.click?.[0]?.();
      expect(actionCalls).toEqual(['record', 'open']);

      // Rejecting 'record' releases its in-flight lock without unhandled rejection, allowing retry.
      actionQueue[0]!.reject(new Error('ipc failed'));
      actionQueue[1]!.resolve(true);
      await flush();
      recordActionBtn.listeners.click?.[0]?.();
      expect(actionCalls).toEqual(['record', 'open', 'record']);
      actionQueue[2]!.resolve(true);
      await flush();

      // Rapid double-click on record-event, open-prep, open-recent, mic, settings, and all 3 refresh buttons.
      const recordEventBtn = walk(env1.elements.upcomingList).find((n) => n.dataset.eventId === agendaId)!;
      const openPrepBtn = walk(env1.elements.upcomingList).find((n) => n.dataset.prepMeetingId === prevMeetingId)!;
      const openRecentBtn = walk(env1.elements.recentList).find((n) => n.dataset.meetingId === recentMeetingId)!;
      const micBtn = walk(env1.elements.macPermsList).find((n) => n.dataset.permAction === 'request-mic')!;
      const audioSettingsBtn = walk(env1.elements.macPermsList).find((n) => n.dataset.permAction === 'open-audio-settings')!;

      recordEventBtn.listeners.click?.[0]?.();
      recordEventBtn.listeners.click?.[0]?.();
      openPrepBtn.listeners.click?.[0]?.();
      openPrepBtn.listeners.click?.[0]?.();
      openRecentBtn.listeners.click?.[0]?.();
      openRecentBtn.listeners.click?.[0]?.();
      micBtn.listeners.click?.[0]?.();
      micBtn.listeners.click?.[0]?.();
      audioSettingsBtn.listeners.click?.[0]?.();
      audioSettingsBtn.listeners.click?.[0]?.();
      env1.elements.upcomingRefresh.listeners.click?.[0]?.();
      env1.elements.upcomingRefresh.listeners.click?.[0]?.();
      env1.elements.recentRefresh.listeners.click?.[0]?.();
      env1.elements.recentRefresh.listeners.click?.[0]?.();
      env1.elements.permsRefresh.listeners.click?.[0]?.();
      env1.elements.permsRefresh.listeners.click?.[0]?.();
      // Keyboard refresh shortcut shares the same in-flight guard while refresh calls are pending.
      env1.fakeWin.dispatch('keydown', { key: 'F5', preventDefault: () => undefined });

      expect(recordCalls).toEqual([agendaId]);
      expect(prepCalls).toEqual([prevMeetingId]);
      expect(recentCalls).toEqual([recentMeetingId]);
      expect(micCalls).toBe(1);
      expect(settingsCalls).toEqual(['audio-capture']);
      expect(agendaRefreshCalls).toBe(1);
      expect(recentRefreshCalls).toBe(1);
      expect(permsRefreshCalls).toBe(1);

      // Reject every in-flight IPC call -> zero unhandled rejections and locks release for next click.
      recordQueue[0]!.reject(new Error('record err'));
      prepQueue[0]!.reject(new Error('prep err'));
      recentQueue[0]!.reject(new Error('recent err'));
      micQueue[0]!.reject(new Error('mic err'));
      settingsQueue[0]!.reject(new Error('settings err'));
      agendaRefreshQueue[0]!.reject(new Error('agenda err'));
      recentRefreshQueue[0]!.reject(new Error('recent refresh err'));
      permsRefreshQueue[0]!.reject(new Error('perms err'));
      await flush();

      recordEventBtn.listeners.click?.[0]?.();
      openPrepBtn.listeners.click?.[0]?.();
      openRecentBtn.listeners.click?.[0]?.();
      micBtn.listeners.click?.[0]?.();
      audioSettingsBtn.listeners.click?.[0]?.();
      env1.elements.upcomingRefresh.listeners.click?.[0]?.();
      env1.elements.recentRefresh.listeners.click?.[0]?.();
      env1.elements.permsRefresh.listeners.click?.[0]?.();

      expect(recordCalls).toEqual([agendaId, agendaId]);
      expect(prepCalls).toEqual([prevMeetingId, prevMeetingId]);
      expect(recentCalls).toEqual([recentMeetingId, recentMeetingId]);
      expect(micCalls).toBe(2);
      expect(settingsCalls).toEqual(['audio-capture', 'audio-capture']);
      expect(agendaRefreshCalls).toBe(2);
      expect(recentRefreshCalls).toBe(2);
      expect(permsRefreshCalls).toBe(2);

      recordQueue[1]!.resolve(true);
      prepQueue[1]!.resolve(true);
      recentQueue[1]!.resolve(true);
      micQueue[1]!.resolve(true);
      settingsQueue[1]!.resolve(true);
      agendaRefreshQueue[1]!.resolve(undefined);
      recentRefreshQueue[1]!.resolve(undefined);
      permsRefreshQueue[1]!.resolve(undefined);
      await flush();
      env1.fakeWin.dispatch('pagehide');
      // After pagehide disposal, further clicks do not dispatch IPC calls.
      env1.elements.upcomingRefresh.listeners.click?.[0]?.();
      expect(agendaRefreshCalls).toBe(2);

      // Case 2: pushed state arrives before homeInit resolves -> initial heading focus runs once on pushed state, and late homeInit does NOT overwrite state or steal focus again (#10051/#10743).
      const env2 = createFakeEnv();
      const initDeferred2 = deferred<ReturnType<typeof buildHomeViewState> | null>();
      const pushed: { cb: ((state: ReturnType<typeof buildHomeViewState>) => void) | null } = { cb: null };
      env2.fakeWin.ludyDesktopBridge = {
        homeInit: () => initDeferred2.promise,
        homeAction: async () => true,
        homeRecordEvent: async () => true,
        homeOpenRecentMeeting: async () => true,
        homeRequestMacMic: async () => true,
        homeOpenMacSettings: async () => true,
        homeRefreshAgenda: async () => undefined,
        homeRefreshPermissions: async () => undefined,
        onHomeState: (cb: (state: ReturnType<typeof buildHomeViewState>) => void) => {
          pushed.cb = cb;
          return () => {
            pushed.cb = null;
          };
        },
      };
      g.window = env2.fakeWin;
      g.document = env2.fakeDoc;
      bootHomeUi();

      const signedOutState = buildHomeViewState(describeTray(baseModel()));
      expect(pushed.cb).toBeTypeOf('function');
      pushed.cb?.(signedOutState);
      expect(env2.elements.heading.focusedCount).toBe(1);
      initDeferred2.resolve(fullState);
      await flush();
      expect(env2.elements.dot.dataset.state).toBe('signed-out');
      expect(env2.elements.heading.focusedCount).toBe(1);
      env2.fakeWin.dispatch('beforeunload');

      // Case 3: beforeunload/pagehide disposes before homeInit resolves -> no applyState, no heading focus, no unhandled rejection.
      const env3 = createFakeEnv();
      const initDeferred3 = deferred<ReturnType<typeof buildHomeViewState> | null>();
      env3.fakeWin.ludyDesktopBridge = {
        homeInit: () => initDeferred3.promise,
        homeAction: async () => true,
        homeRecordEvent: async () => true,
        homeOpenRecentMeeting: async () => true,
        homeRequestMacMic: async () => true,
        homeOpenMacSettings: async () => true,
        homeRefreshAgenda: async () => undefined,
        homeRefreshPermissions: async () => undefined,
        onHomeState: () => () => undefined,
      };
      g.window = env3.fakeWin;
      g.document = env3.fakeDoc;
      bootHomeUi();
      env3.fakeWin.dispatch('beforeunload');
      initDeferred3.resolve(fullState);
      await flush();
      expect(env3.elements.dot.dataset.state).toBeUndefined();
      expect(env3.elements.heading.focusedCount).toBe(0);

      // Case 4: rejected homeInit produces zero unhandled rejections and null homeInit does not focus heading.
      const env4 = createFakeEnv();
      env4.fakeWin.ludyDesktopBridge = {
        homeInit: () => Promise.reject(new Error('init failed')),
        homeAction: async () => true,
        homeRecordEvent: async () => true,
        homeOpenRecentMeeting: async () => true,
        homeRequestMacMic: async () => true,
        homeOpenMacSettings: async () => true,
        homeRefreshAgenda: async () => undefined,
        homeRefreshPermissions: async () => undefined,
        onHomeState: () => () => undefined,
      };
      g.window = env4.fakeWin;
      g.document = env4.fakeDoc;
      bootHomeUi();
      await flush();
      expect(env4.elements.heading.focusedCount).toBe(0);
      env4.fakeWin.dispatch('pagehide');

      const env5 = createFakeEnv();
      env5.fakeWin.ludyDesktopBridge = {
        homeInit: () => Promise.resolve(null),
        homeAction: async () => true,
        homeRecordEvent: async () => true,
        homeOpenRecentMeeting: async () => true,
        homeRequestMacMic: async () => true,
        homeOpenMacSettings: async () => true,
        homeRefreshAgenda: async () => undefined,
        homeRefreshPermissions: async () => undefined,
        onHomeState: () => () => undefined,
      };
      g.window = env5.fakeWin;
      g.document = env5.fakeDoc;
      bootHomeUi();
      await flush();
      expect(env5.elements.heading.focusedCount).toBe(0);
      env5.fakeWin.dispatch('pagehide');

      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      if (hasPrevWindow) g.window = prevWindow;
      else delete g.window;
      if (hasPrevDocument) g.document = prevDocument;
      else delete g.document;
    }
  });

  it('recomputes prep copy and card overdue live across Vietnam midnight even when action.overdue is false, prunes collapsedAgendaIds, and resets recent filter on account switch/disconnect (#10051)', async () => {
    interface FakeEl {
      tagName: string;
      type: string;
      disabled: boolean;
      className: string;
      dataset: Record<string, string | undefined>;
      attrs: Record<string, string>;
      children: FakeEl[];
      listeners: Record<string, Array<() => void>>;
      hidden: boolean;
      textContent: string;
      setAttribute(name: string, value: string): void;
      getAttribute(name: string): string | null;
      classList: { toggle(name: string, force?: boolean): void };
      appendChild(child: FakeEl): FakeEl;
      contains(node: unknown): boolean;
      addEventListener(event: string, fn: () => void): void;
      focus(): void;
    }

    const fakeDoc: { activeElement: FakeEl | null; createElement(tag: string): FakeEl } = {
      activeElement: null,
      createElement(tag: string): FakeEl {
        let text = '';
        const el: FakeEl = {
          tagName: tag.toUpperCase(),
          type: '',
          disabled: false,
          className: '',
          dataset: {},
          attrs: {},
          children: [],
          listeners: {},
          hidden: false,
          get textContent(): string {
            return text;
          },
          set textContent(v: string) {
            text = v;
            if (v === '') {
              if (fakeDoc.activeElement && el.contains(fakeDoc.activeElement)) fakeDoc.activeElement = null;
              el.children = [];
            }
          },
          setAttribute(name: string, value: string) {
            el.attrs[name] = value;
          },
          getAttribute(name: string) {
            return Object.hasOwn(el.attrs, name) ? el.attrs[name]! : null;
          },
          classList: {
            toggle(name: string, force?: boolean) {
              if (name === 'hidden') el.hidden = Boolean(force);
            },
          },
          appendChild(child: FakeEl) {
            el.children.push(child);
            return child;
          },
          contains(node: unknown): boolean {
            return el === node || el.children.some((c) => c.contains(node));
          },
          addEventListener(event: string, fn: () => void) {
            (el.listeners[event] ??= []).push(fn);
          },
          focus() {
            fakeDoc.activeElement = el;
          },
        };
        return el;
      },
    };

    const walk = (node: FakeEl): FakeEl[] => [node, ...node.children.flatMap(walk)];
    const agenda1 = '11111111-1111-4111-8111-111111111111';
    const agenda2 = '22222222-2222-4222-8222-222222222222';
    const prevMeetingId = '33333333-3333-4333-8333-333333333333';

    let currentNowMs = Date.parse('2026-12-17T16:59:59.000Z'); // 2026-12-17 23:59:59 ICT
    const copiedTexts: string[] = [];

    const upcomingSection = fakeDoc.createElement('section');
    const upcomingList = fakeDoc.createElement('ul');
    const upcomingEmpty = fakeDoc.createElement('p');
    const recentSection = fakeDoc.createElement('section');
    const recentFilters = fakeDoc.createElement('div');
    const recentList = fakeDoc.createElement('ul');
    const recentEmpty = fakeDoc.createElement('p');

    const apply = createHomeApplier(
      {
        dot: null,
        statusSection: null,
        statusList: fakeDoc.createElement('ul') as unknown as HTMLElement,
        primaryBox: fakeDoc.createElement('section') as unknown as HTMLElement,
        secondaryBox: fakeDoc.createElement('section') as unknown as HTMLElement,
        upcomingSection: upcomingSection as unknown as HTMLElement,
        upcomingList: upcomingList as unknown as HTMLElement,
        upcomingEmpty: upcomingEmpty as unknown as HTMLElement,
        recentSection: recentSection as unknown as HTMLElement,
        recentFilters: recentFilters as unknown as HTMLElement,
        recentList: recentList as unknown as HTMLElement,
        recentEmpty: recentEmpty as unknown as HTMLElement,
      },
      {
        onAction: () => undefined,
        onCopyPrep: async (text) => {
          copiedTexts.push(text);
        },
      },
      fakeDoc as unknown as Pick<Document, 'createElement' | 'activeElement'>,
      () => currentNowMs,
    );

    const makeSpec = (orgSlug: string, phase: 'idle' | 'recording' = 'idle') =>
      describeTray(
        baseModel({
          auth: { kind: 'signed-in', orgSlug, online: true, persisted: true },
          capture: {
            enabled: true,
            reconnectNeeded: false,
            agendaEnabled: true,
            phase,
            meetingTitle: phase === 'recording' ? 'Họp tuần' : null,
            elapsedMs: phase === 'recording' ? 5_000 : 0,
            detectedApp: null,
            warning: null,
          },
        }),
      );

    const makePrepEvent = (id: string, title: string) => ({
      id,
      title,
      startsAt: '2026-12-18T02:00:00.000Z',
      endsAt: '2026-12-18T02:30:00.000Z',
      joinHost: 'meet.google.com',
      prep: {
        agendaId: id,
        previousMeetingId: prevMeetingId,
        previousMeetingTitle: `Buổi trước ${title}`,
        previousMeetingDate: '2026-12-11T02:00:00.000Z',
        decisions: ['Chốt ngân sách'],
        // Explicitly includes stale pre-midnight overdue: false to prove midnight rollover recomputes from dueDate.
        openActions: [
          { title: 'Gửi hợp đồng', dueDate: '2026-12-17', overdue: false },
          { title: 'Chuẩn bị slide', dueDate: '2026-12-18', overdue: false },
        ],
      },
    });

    const recentA = [
      {
        meetingId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        title: 'Họp A1',
        recordedAtMs: currentNowMs - 60_000,
        lengthSeconds: 120,
        status: 'completed' as const,
      },
      {
        meetingId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        title: 'Họp A2',
        recordedAtMs: currentNowMs - 30_000,
        lengthSeconds: 90,
        status: 'processing' as const,
      },
    ];
    const recentB = [
      {
        meetingId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        title: 'Họp B1',
        recordedAtMs: currentNowMs - 10_000,
        lengthSeconds: 60,
        status: 'completed' as const,
      },
    ];

    const initialView = buildHomeViewState(makeSpec('dos'), {
      agendaEnabled: true,
      recentMeetings: recentA,
    });
    const stateWithTwoPreps = {
      ...initialView,
      upcomingEvents: [makePrepEvent(agenda1, 'A'), makePrepEvent(agenda2, 'B')],
    };

    apply(stateWithTwoPreps);

    // Before Vietnam midnight: no Quá hạn badge and Copy prep omits Quá hạn.
    expect(walk(upcomingList).some((n) => n.textContent === 'Quá hạn')).toBe(false);
    const copyBtnBefore = walk(upcomingList).find((n) => n.dataset.prepCopyId === agenda1)!;
    copyBtnBefore.listeners.click?.[0]?.();
    await Promise.resolve();
    expect(copiedTexts[0]).toContain('- Gửi hợp đồng (Hạn 17/12/2026)');
    expect(copiedTexts[0]).not.toContain('Quá hạn');

    // Cross Vietnam midnight WITHOUT any server push or tickCountdowns -> clicking Copy prep uses live now()!
    currentNowMs = Date.parse('2026-12-17T17:00:00.000Z'); // 2026-12-18 00:00:00 ICT
    copyBtnBefore.listeners.click?.[0]?.();
    await Promise.resolve();
    expect(copiedTexts[1]).toContain('- Gửi hợp đồng (Hạn 17/12/2026, Quá hạn)');
    expect(copiedTexts[1]).toContain('- Chuẩn bị slide (Hạn 18/12/2026)');

    // Running tickCountdowns across Vietnam midnight re-renders DOM with Quá hạn even though action.overdue === false.
    expect(apply.tickCountdowns()).toBe(true);
    expect(walk(upcomingList).some((n) => n.textContent === 'Quá hạn')).toBe(true);
    expect(walk(upcomingList).some((n) => n.textContent === '1 quá hạn')).toBe(true);

    // Prune collapsedAgendaIds when upcomingEvents drops an event or agendaEnabled turns false.
    const toggle1 = walk(upcomingList).find((n) => n.dataset.prepToggleId === agenda1)!;
    const toggle2 = walk(upcomingList).find((n) => n.dataset.prepToggleId === agenda2)!;
    toggle1.listeners.click?.[0]?.();
    toggle2.listeners.click?.[0]?.();
    expect(toggle1.getAttribute('aria-expanded')).toBe('false');
    expect(toggle2.getAttribute('aria-expanded')).toBe('false');

    // Drop agenda1 from upcomingEvents -> agenda2 stays collapsed, agenda1 is pruned.
    apply({ ...stateWithTwoPreps, upcomingEvents: [makePrepEvent(agenda2, 'B')] });
    expect(walk(upcomingList).find((n) => n.dataset.prepToggleId === agenda2)?.getAttribute('aria-expanded')).toBe('false');

    // Re-add agenda1 -> agenda1 renders expanded (proving it was pruned), agenda2 remains collapsed.
    apply(stateWithTwoPreps);
    expect(walk(upcomingList).find((n) => n.dataset.prepToggleId === agenda1)?.getAttribute('aria-expanded')).toBe('true');
    expect(walk(upcomingList).find((n) => n.dataset.prepToggleId === agenda2)?.getAttribute('aria-expanded')).toBe('false');

    // Disable agenda -> clears all collapsedAgendaIds so re-enabling starts expanded.
    apply({ ...stateWithTwoPreps, agendaEnabled: false, upcomingEvents: [] });
    apply(stateWithTwoPreps);
    expect(walk(upcomingList).find((n) => n.dataset.prepToggleId === agenda2)?.getAttribute('aria-expanded')).toBe('true');

    // activeRecentFilter stays selected across recording updates, but resets on direct org/account switch (even with non-empty recentMeetings) and on disconnect.
    recentFilters.children[1]!.listeners.click?.[0]?.(); // select 'ready'
    expect(recentFilters.children[1]!.getAttribute('aria-pressed')).toBe('true');
    expect(recentList.children).toHaveLength(1);

    // Recording phase in same account preserves 'ready' filter.
    apply(
      buildHomeViewState(makeSpec('dos', 'recording'), {
        agendaEnabled: true,
        recentMeetings: recentA,
      }),
    );
    expect(recentFilters.children[1]!.getAttribute('aria-pressed')).toBe('true');

    // Switching directly from 'dos' to 'acme' with non-empty recentMeetings resets filter to 'all'.
    apply(
      buildHomeViewState(makeSpec('acme', 'idle'), {
        agendaEnabled: true,
        recentMeetings: recentB,
      }),
    );
    expect(recentFilters.children[0]!.getAttribute('aria-pressed')).toBe('true');
    expect(recentFilters.children[1]!.getAttribute('aria-pressed')).toBe('false');

    // Select 'error' filter, then disconnect (signed-out with error notice and non-empty stale recentMeetings) -> resets filter to 'all'.
    recentFilters.children[3]!.listeners.click?.[0]?.(); // select 'error'
    expect(recentFilters.children[3]!.getAttribute('aria-pressed')).toBe('true');
    const signedOutErrorState = buildHomeViewState(
      describeTray(baseModel({ auth: { kind: 'signed-out' }, notice: 'Phiên đăng nhập hết hạn' })),
      { recentMeetings: recentB },
    );
    apply(signedOutErrorState);
    apply(
      buildHomeViewState(makeSpec('acme', 'idle'), {
        agendaEnabled: true,
        recentMeetings: recentB,
      }),
    );
    expect(recentFilters.children[0]!.getAttribute('aria-pressed')).toBe('true');
    expect(recentFilters.children[3]!.getAttribute('aria-pressed')).toBe('false');
  });

  it('hardens imminent/overdue recomputation, prep cap ordering, event deduplication, and bidi/surrogate sanitization in home-model (#10178)', () => {
    const signedInSpec = describeTray(
      baseModel({
        auth: { kind: 'signed-in', orgSlug: 'dos', online: true, persisted: true },
        capture: {
          enabled: true,
          reconnectNeeded: false,
          agendaEnabled: true,
          phase: 'idle',
          meetingTitle: null,
          elapsedMs: 0,
          detectedApp: null,
          warning: null,
        },
      }),
    );

    // 1. Stop latching stale imminent: true when finite nowMs is provided; only fall back when nowMs is absent/non-finite.
    const baseNowMs = Date.parse('2026-12-18T09:00:00.000Z');
    const imminentView = buildHomeViewState(signedInSpec, {
      agendaEnabled: true,
      nowMs: baseNowMs,
      upcomingEvents: [
        {
          id: 'evt-future-stale',
          title: 'Họp 30 phút nữa',
          startsAt: '2026-12-18T09:30:00.000Z',
          endsAt: '2026-12-18T10:00:00.000Z',
          joinHost: 'meet.google.com',
          imminent: true,
        },
        {
          id: 'evt-ended-stale',
          title: 'Họp đã kết thúc',
          startsAt: '2026-12-18T08:00:00.000Z',
          endsAt: '2026-12-18T08:30:00.000Z',
          joinHost: null,
          imminent: true,
        },
        {
          id: 'evt-soon-fresh',
          title: 'Họp 3 phút nữa',
          startsAt: '2026-12-18T09:03:00.000Z',
          endsAt: '2026-12-18T09:30:00.000Z',
          joinHost: null,
          imminent: false,
        },
      ],
    });
    expect(imminentView.upcomingEvents[0]?.imminent).toBeUndefined();
    expect(imminentView.upcomingEvents[0]?.countdown).toEqual({ kind: 'upcoming', label: 'Còn 30 phút', tone: 'info' });
    expect(imminentView.upcomingEvents[1]?.imminent).toBeUndefined();
    expect(imminentView.upcomingEvents[1]?.countdown).toBeUndefined();
    expect(imminentView.upcomingEvents[2]?.imminent).toBe(true);
    expect(imminentView.upcomingEvents[2]?.countdown).toEqual({ kind: 'imminent', label: 'Còn 3 phút', tone: 'warn' });

    for (const missingNow of [undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      const fallbackView = buildHomeViewState(signedInSpec, {
        agendaEnabled: true,
        nowMs: missingNow,
        upcomingEvents: [
          {
            id: 'evt-fallback',
            title: 'Họp dự phòng',
            startsAt: '2026-12-18T09:30:00.000Z',
            endsAt: '2026-12-18T10:00:00.000Z',
            joinHost: null,
            imminent: true,
            countdown: { kind: 'imminent', label: 'Sắp bắt đầu', tone: 'warn' },
          },
        ],
      });
      expect(fallbackView.upcomingEvents[0]?.imminent).toBe(true);
      expect(fallbackView.upcomingEvents[0]?.countdown).toEqual({ kind: 'imminent', label: 'Sắp bắt đầu', tone: 'warn' });
    }

    // 2. Recompute overdue cleanly in formatHomePrepForCopy when finite nowMs is provided, preserving dueDate: null/empty and non-finite nowMs.
    const agendaId = '11111111-1111-4111-8111-111111111111';
    const prevMeetingId = '22222222-2222-4222-8222-222222222222';
    const beforeVnMidnight = Date.parse('2026-12-17T16:59:59.000Z'); // 2026-12-17 23:59:59 ICT
    const atVnMidnight = Date.parse('2026-12-17T17:00:00.000Z'); // 2026-12-18 00:00:00 ICT
    const copyPrep = {
      agendaId,
      previousMeetingId: prevMeetingId,
      previousMeetingTitle: 'Họp giao ban',
      previousMeetingDate: '2026-12-11T02:00:00.000Z',
      decisions: ['Chốt giá quý 1'],
      openActions: [
        { title: 'Gửi hợp đồng', dueDate: '2026-12-17', overdue: true },
        { title: 'Gọi khách hàng', dueDate: '2026-12-16', overdue: false },
        { title: 'Xử lý gấp', dueDate: null, overdue: true },
      ],
    };

    const beforeCopy = formatHomePrepForCopy(copyPrep, beforeVnMidnight);
    expect(beforeCopy).toContain('- Gửi hợp đồng (Hạn 17/12/2026)');
    expect(beforeCopy).not.toContain('- Gửi hợp đồng (Hạn 17/12/2026, Quá hạn)');
    expect(beforeCopy).toContain('- Gọi khách hàng (Hạn 16/12/2026, Quá hạn)');
    expect(beforeCopy).toContain('- Xử lý gấp (Quá hạn)');

    const afterCopy = formatHomePrepForCopy(
      {
        ...copyPrep,
        openActions: [
          { title: 'Gửi hợp đồng', dueDate: '2026-12-17', overdue: false },
          { title: 'Chuẩn bị slide', dueDate: '2026-12-18', overdue: true },
          { title: 'Việc không hạn', dueDate: '   ', overdue: true },
        ],
      },
      atVnMidnight,
    );
    expect(afterCopy).toContain('- Gửi hợp đồng (Hạn 17/12/2026, Quá hạn)');
    expect(afterCopy).toContain('- Chuẩn bị slide (Hạn 18/12/2026)');
    expect(afterCopy).not.toContain('- Chuẩn bị slide (Hạn 18/12/2026, Quá hạn)');
    expect(afterCopy).toContain('- Việc không hạn (Quá hạn)');

    for (const nonFiniteNow of [undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      const preservedCopy = formatHomePrepForCopy(
        {
          ...copyPrep,
          openActions: [{ title: 'Giữ cờ quá hạn', dueDate: '2026-12-25', overdue: true }],
        },
        nonFiniteNow,
      );
      expect(preservedCopy).toContain('- Giữ cờ quá hạn (Hạn 25/12/2026, Quá hạn)');
    }

    // 3. Recompute event.prep.openActions[].overdue on live ticks in recomputeUpcomingEventCountdowns with reference stability when unchanged.
    const livePrep = {
      agendaId,
      previousMeetingId: prevMeetingId,
      previousMeetingTitle: 'Họp tuần trước',
      previousMeetingDate: '2026-12-11T02:00:00.000Z',
      decisions: ['Chốt giá'],
      openActions: [
        { title: 'Gửi hợp đồng', dueDate: '2026-12-17', overdue: false },
        { title: 'Xử lý gấp', dueDate: null, overdue: true },
      ],
    };
    const liveEvents = [
      {
        id: agendaId,
        title: 'Họp sáng',
        startsAt: '2026-12-18T02:00:00.000Z',
        endsAt: '2026-12-18T02:30:00.000Z',
        joinHost: 'meet.google.com',
        prep: livePrep,
      },
    ];

    const unchangedTick = recomputeUpcomingEventCountdowns(liveEvents, beforeVnMidnight);
    expect(unchangedTick[0]?.prep).toBe(livePrep);

    const nanTick = recomputeUpcomingEventCountdowns(liveEvents, Number.NaN);
    expect(nanTick[0]?.prep).toBe(livePrep);

    const midnightTick = recomputeUpcomingEventCountdowns(liveEvents, atVnMidnight);
    expect(midnightTick[0]?.prep).not.toBe(livePrep);
    expect(midnightTick[0]?.prep?.openActions).toEqual([
      { title: 'Gửi hợp đồng', dueDate: '2026-12-17', overdue: true },
      { title: 'Xử lý gấp', dueDate: null, overdue: true },
    ]);
    // Original object remains unmutated.
    expect(livePrep.openActions[0]?.overdue).toBe(false);

    // Subsequent tick at same VN day keeps the updated prep reference intact.
    const steadyTick = recomputeUpcomingEventCountdowns(midnightTick, atVnMidnight + 60_000);
    expect(steadyTick[0]?.prep).toBe(midnightTick[0]?.prep);

    // Stale overdue: true clears when nowMs moves before the due date.
    const clearedTick = recomputeUpcomingEventCountdowns(midnightTick, beforeVnMidnight);
    expect(clearedTick[0]?.prep?.openActions[0]?.overdue).toBeUndefined();
    expect(clearedTick[0]?.prep?.openActions[1]?.overdue).toBe(true);

    // 4. Deduplicate/trim event.id in sanitizeUpcomingEvents and prevent 6+ unrelated prep records from starving displayed upcoming events.
    const displayedUuid1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const displayedUuid5 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const unrelatedPrepItems = Array.from({ length: 7 }, (_, i) => ({
      agendaId: `0000000${i}-0000-4000-8000-00000000000${i}`,
      previousMeetingId: prevMeetingId,
      previousMeetingTitle: `Cuộc họp không hiển thị ${i}`,
      previousMeetingDate: '2026-12-10T02:00:00.000Z',
      decisions: [`Quyết định cũ ${i}`],
      openActions: [],
    }));
    const starvationView = buildHomeViewState(signedInSpec, {
      agendaEnabled: true,
      nowMs: atVnMidnight,
      upcomingEvents: [
        { id: '', title: 'Empty ID', startsAt: '2026-12-18T02:00:00.000Z', endsAt: '2026-12-18T02:30:00.000Z', joinHost: null },
        { id: '   \t\n  ', title: 'Whitespace ID', startsAt: '2026-12-18T02:00:00.000Z', endsAt: '2026-12-18T02:30:00.000Z', joinHost: null },
        { id: `  ${displayedUuid1}  `, title: 'Event 1', startsAt: '2026-12-18T02:00:00.000Z', endsAt: '2026-12-18T02:30:00.000Z', joinHost: null },
        { id: displayedUuid1.toUpperCase(), title: 'Event 1 Duplicate', startsAt: '2026-12-18T02:00:00.000Z', endsAt: '2026-12-18T02:30:00.000Z', joinHost: null },
        { id: '  evt-2  ', title: 'Event 2', startsAt: '2026-12-18T03:00:00.000Z', endsAt: '2026-12-18T03:30:00.000Z', joinHost: null },
        { id: 'evt-2', title: 'Event 2 Duplicate', startsAt: '2026-12-18T03:00:00.000Z', endsAt: '2026-12-18T03:30:00.000Z', joinHost: null },
        { id: 'evt-3', title: 'Event 3', startsAt: '2026-12-18T04:00:00.000Z', endsAt: '2026-12-18T04:30:00.000Z', joinHost: null },
        { id: 'evt-4', title: 'Event 4', startsAt: '2026-12-18T05:00:00.000Z', endsAt: '2026-12-18T05:30:00.000Z', joinHost: null },
        { id: ` ${displayedUuid5} `, title: 'Event 5', startsAt: '2026-12-18T06:00:00.000Z', endsAt: '2026-12-18T06:30:00.000Z', joinHost: null },
        { id: 'evt-6', title: 'Event 6 Capped', startsAt: '2026-12-18T07:00:00.000Z', endsAt: '2026-12-18T07:30:00.000Z', joinHost: null },
      ],
      agendaPrep: [
        ...unrelatedPrepItems,
        {
          agendaId: displayedUuid5,
          previousMeetingId: prevMeetingId,
          previousMeetingTitle: 'Họp cho sự kiện 5',
          previousMeetingDate: '2026-12-11T02:00:00.000Z',
          decisions: ['Giữ nguyên tiến độ'],
          openActions: [{ title: 'Việc không hạn quá hạn', dueDate: null, overdue: true }],
        },
        {
          agendaId: displayedUuid1,
          previousMeetingId: prevMeetingId,
          previousMeetingTitle: 'Họp cho sự kiện 1',
          previousMeetingDate: '2026-12-11T02:00:00.000Z',
          decisions: ['Chốt kế hoạch'],
          openActions: [],
        },
      ],
    });
    expect(starvationView.upcomingEvents.map((e) => e.id)).toEqual([
      displayedUuid1,
      'evt-2',
      'evt-3',
      'evt-4',
      displayedUuid5,
    ]);
    expect(starvationView.upcomingEvents[0]?.prep?.previousMeetingTitle).toBe('Họp cho sự kiện 1');
    expect(starvationView.upcomingEvents[4]?.prep?.previousMeetingTitle).toBe('Họp cho sự kiện 5');
    expect(starvationView.upcomingEvents[4]?.prep?.openActions[0]?.overdue).toBe(true);

    // 5. Surrogate-safe truncation and C0/C1 + Unicode bidi control sanitization across all display strings and formatHomePrepForCopy.
    const dirtyControls =
      '\u0000\u0007\u001B\u001F\u007F\u0080\u009B\u009F\u061C\u200E\u200F\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069';
    expect(cleanInlineText(`  ${dirtyControls}Họp\r\n\t\v\f\u0085  tuần\u202E mới  `, 160)).toBe('Họp tuần mới');
    expect(cleanInlineText(` ${dirtyControls} \n\t `, 160)).toBe('');

    const boundarySurrogate = `${'A'.repeat(159)}🚀tail`;
    const truncatedBoundary = cleanInlineText(boundarySurrogate, 160);
    expect(truncatedBoundary).toBe(`${'A'.repeat(159)}🚀`);
    expect(truncatedBoundary.isWellFormed()).toBe(true);

    const emojiFlood = '🚀'.repeat(200);
    const truncatedEmoji = cleanInlineText(emojiFlood, 160);
    expect(Array.from(truncatedEmoji)).toHaveLength(160);
    expect(truncatedEmoji.isWellFormed()).toBe(true);

    // Lone surrogates separated by a bidi char never forge a surrogate pair and always stay well-formed.
    const forgedPairAttempt = cleanInlineText('\uD83D\u202E\uDE80', 10);
    expect(forgedPairAttempt.isWellFormed()).toBe(true);
    expect(forgedPairAttempt).not.toContain('🚀');

    const sanitizedView = buildHomeViewState(signedInSpec, {
      agendaEnabled: true,
      upcomingEvents: [
        {
          id: agendaId,
          title: `Họp\u202E\n${'B'.repeat(155)}🚀extra`,
          startsAt: '2026-12-18T02:00:00.000Z',
          endsAt: '2026-12-18T02:30:00.000Z',
          joinHost: `  meet.google.com\u202E\r\n\u0000 `,
          countdown: { kind: 'imminent', label: `  Sắp\u202E\n bắt đầu\u0007 `, tone: 'warn' },
        },
        {
          id: 'evt-blank-fields',
          title: ` ${dirtyControls}\r\n `,
          startsAt: '2026-12-18T03:00:00.000Z',
          endsAt: '2026-12-18T03:30:00.000Z',
          joinHost: ` ${dirtyControls} `,
        },
      ],
      agendaPrep: [
        {
          agendaId,
          previousMeetingId: prevMeetingId,
          previousMeetingTitle: `Họp\u202E tuần\n\ttrước\u2066`,
          previousMeetingDate: '2026-12-11T02:00:00.000Z',
          decisions: [`Chốt\u202E giá\r\n- giả mạo`],
          openActions: [{ title: `Gửi\u0000 hợp đồng\u2069\n- thêm dòng`, dueDate: '2026-12-17\u202E' }],
        },
      ],
      recentMeetings: [
        {
          meetingId: prevMeetingId,
          title: `Ghi\u202E chú\n${'C'.repeat(151)}🚀tail`,
          recordedAtMs: atVnMidnight,
          lengthSeconds: 120,
          status: 'completed',
        },
        {
          meetingId: '44444444-4444-4444-8444-444444444444',
          title: ` ${dirtyControls} `,
          recordedAtMs: atVnMidnight,
          lengthSeconds: 60,
          status: 'completed',
        },
      ],
    });

    const ev0 = sanitizedView.upcomingEvents[0]!;
    expect(ev0.title.isWellFormed()).toBe(true);
    expect(ev0.title).toBe(`Họp ${'B'.repeat(155)}🚀`);
    expect(ev0.joinHost).toBe('meet.google.com');
    expect(ev0.countdown?.label).toBe('Sắp bắt đầu');
    expect(ev0.prep?.previousMeetingTitle).toBe('Họp tuần trước');
    expect(ev0.prep?.decisions).toEqual(['Chốt giá - giả mạo']);
    expect(ev0.prep?.openActions).toEqual([{ title: 'Gửi hợp đồng - thêm dòng', dueDate: '2026-12-17' }]);

    const ev1 = sanitizedView.upcomingEvents[1]!;
    expect(ev1.title).toBe('Sự kiện lịch');
    expect(ev1.joinHost).toBeNull();

    expect(sanitizedView.recentMeetings[0]?.title.isWellFormed()).toBe(true);
    expect(sanitizedView.recentMeetings[0]?.title).toBe(`Ghi chú ${'C'.repeat(151)}🚀`);
    expect(sanitizedView.recentMeetings[1]?.title).toBe('Cuộc họp');

    const sanitizedCopy = formatHomePrepForCopy(
      {
        agendaId,
        previousMeetingId: prevMeetingId,
        previousMeetingTitle: `Họp\u202E\n- dòng giả`,
        previousMeetingDate: '2026-12-11T02:00:00.000Z',
        decisions: [`Quyết định\u2066\r\n- giả mạo\u2069`],
        openActions: [{ title: `Gửi\u202E báo giá\n- dòng lén`, dueDate: '2026-12-17\u202E' }],
      },
      atVnMidnight,
    );
    expect(sanitizedCopy).toBe(
      [
        'Chuẩn bị họp: Họp - dòng giả (11/12/2026)',
        '',
        'Việc còn dở:',
        '- Gửi báo giá - dòng lén (Hạn 17/12/2026, Quá hạn)',
        '',
        'Quyết định buổi trước:',
        '- Quyết định - giả mạo',
      ].join('\n'),
    );
    expect(sanitizedCopy.isWellFormed()).toBe(true);

    // Critical runtime bundle invariant: home-model.ts stripped to JS must have ZERO runtime ES module imports.
    const homeModelSrc = readFileSync(fileURLToPath(new URL('../src/capture/ui/home-model.ts', import.meta.url)), 'utf8');
    expect(stripTypeScriptTypes(homeModelSrc, { mode: 'strip' })).not.toMatch(/^\s*import\b/m);
    expect(homeModelSrc).not.toContain('\u2014');
  });

  it('disposes all 6 disclosure/refresh click listeners on cleanup and rolls back on bridge.onHomeState throw (#10302)', async () => {
    interface TrackedEl {
      id: string;
      tagName: string;
      type: string;
      disabled: boolean;
      className: string;
      dataset: Record<string, string | undefined>;
      attrs: Record<string, string>;
      children: TrackedEl[];
      listeners: Record<string, Array<(ev?: unknown) => void>>;
      hidden: boolean;
      textContent: string;
      setAttribute(name: string, value: string): void;
      getAttribute(name: string): string | null;
      removeAttribute(name: string): void;
      classList: { toggle(name: string, force?: boolean): void; contains(name: string): boolean };
      appendChild(child: TrackedEl): TrackedEl;
      contains(node: unknown): boolean;
      addEventListener(event: string, fn: (ev?: unknown) => void): void;
      removeEventListener(event: string, fn: (ev?: unknown) => void): void;
      focus(): void;
    }

    // 1. bindDisclosureToggle remains callable AND exposes .dispose() removing its click listener cleanly.
    const toggleAttrs: Record<string, string> = { 'aria-expanded': 'true' };
    const bodyAttrs: Record<string, string> = {};
    const bodyDataset: Record<string, string | undefined> = { open: 'true' };
    let clickHandlers: Array<() => void> = [];
    const disclosureHandle = bindDisclosureToggle({
      toggle: {
        textContent: 'Thu gọn',
        setAttribute: (name, value) => {
          toggleAttrs[name] = value;
        },
        getAttribute: (name) => toggleAttrs[name] ?? null,
        addEventListener: (type, cb) => {
          if (type === 'click') clickHandlers.push(cb);
        },
        removeEventListener: (type, cb) => {
          if (type === 'click') clickHandlers = clickHandlers.filter((fn) => fn !== cb);
        },
      },
      body: {
        dataset: bodyDataset,
        setAttribute: (name, value) => {
          bodyAttrs[name] = value;
        },
        removeAttribute: (name) => {
          delete bodyAttrs[name];
        },
      },
      label: 'Cuộc họp sắp tới',
    });
    expect(clickHandlers).toHaveLength(1);
    expect(disclosureHandle(false)).toBe(false);
    expect(toggleAttrs['aria-expanded']).toBe('false');
    expect(disclosureHandle(true)).toBe(true);
    expect(toggleAttrs['aria-expanded']).toBe('true');
    disclosureHandle.dispose();
    disclosureHandle.dispose();
    expect(clickHandlers).toHaveLength(0);

    const createEnv = () => {
      const byId = new Map<string, TrackedEl>();
      const docListeners: Record<string, Array<(ev?: unknown) => void>> = {};
      const winListeners: Record<string, Array<(ev?: unknown) => void>> = {};
      const makeEl = (tag: string, id = ''): TrackedEl => {
        let text = '';
        const el: TrackedEl = {
          id,
          tagName: tag.toUpperCase(),
          type: '',
          disabled: false,
          className: '',
          dataset: {},
          attrs: {},
          children: [],
          listeners: {},
          hidden: false,
          get textContent(): string {
            return text;
          },
          set textContent(v: string) {
            text = v;
            if (v === '') el.children = [];
          },
          setAttribute(name: string, value: string) {
            el.attrs[name] = value;
          },
          getAttribute(name: string) {
            return Object.hasOwn(el.attrs, name) ? el.attrs[name]! : null;
          },
          removeAttribute(name: string) {
            delete el.attrs[name];
          },
          classList: {
            toggle(name: string, force?: boolean) {
              if (name === 'hidden') el.hidden = Boolean(force);
            },
            contains(name: string) {
              return name === 'hidden' && el.hidden;
            },
          },
          appendChild(child: TrackedEl) {
            el.children.push(child);
            return child;
          },
          contains(node: unknown): boolean {
            return el === node || el.children.some((c) => c.contains(node));
          },
          addEventListener(event: string, fn: (ev?: unknown) => void) {
            (el.listeners[event] ??= []).push(fn);
          },
          removeEventListener(event: string, fn: (ev?: unknown) => void) {
            const list = el.listeners[event];
            if (list) el.listeners[event] = list.filter((cb) => cb !== fn);
          },
          focus() {},
        };
        if (id) byId.set(id, el);
        return el;
      };

      const fakeDoc = {
        hidden: false,
        readyState: 'complete',
        activeElement: null as TrackedEl | null,
        createElement: (tag: string) => makeEl(tag),
        getElementById: (id: string) => byId.get(id) ?? null,
        addEventListener: (event: string, fn: (ev?: unknown) => void) => {
          (docListeners[event] ??= []).push(fn);
        },
        removeEventListener: (event: string, fn: (ev?: unknown) => void) => {
          const list = docListeners[event];
          if (list) docListeners[event] = list.filter((cb) => cb !== fn);
        },
      };

      const elements = {
        heading: makeEl('h1', 'home-heading'),
        dot: makeEl('span', 'home-dot'),
        statusSection: makeEl('section', 'home-status'),
        statusList: makeEl('ul', 'home-status-list'),
        primaryBox: makeEl('section', 'home-primary-actions'),
        secondaryBox: makeEl('section', 'home-secondary-actions'),
        upcomingSection: makeEl('section', 'home-upcoming'),
        upcomingList: makeEl('ul', 'home-upcoming-list'),
        upcomingEmpty: makeEl('p', 'home-upcoming-empty'),
        upcomingRefresh: makeEl('button', 'home-upcoming-refresh'),
        upcomingToggle: makeEl('button', 'home-upcoming-toggle'),
        upcomingBody: makeEl('div', 'home-upcoming-body'),
        recentSection: makeEl('section', 'home-recent'),
        recentFilters: makeEl('div', 'home-recent-filters'),
        recentList: makeEl('ul', 'home-recent-list'),
        recentEmpty: makeEl('p', 'home-recent-empty'),
        recentRefresh: makeEl('button', 'home-recent-refresh'),
        recentToggle: makeEl('button', 'home-recent-toggle'),
        recentBody: makeEl('div', 'home-recent-body'),
        macPermsSection: makeEl('section', 'home-mac-perms'),
        macPermsList: makeEl('ul', 'home-mac-perms-list'),
        permsRefresh: makeEl('button', 'home-perms-refresh'),
        permsToggle: makeEl('button', 'home-perms-toggle'),
        macPermsBody: makeEl('div', 'home-mac-perms-body'),
      };

      const fakeWin = {
        ludyDesktopBridge: undefined as unknown,
        addEventListener: (event: string, fn: (ev?: unknown) => void) => {
          (winListeners[event] ??= []).push(fn);
        },
        removeEventListener: (event: string, fn: (ev?: unknown) => void) => {
          const list = winListeners[event];
          if (list) winListeners[event] = list.filter((cb) => cb !== fn);
        },
        dispatch: (event: string, payload?: unknown) => {
          for (const cb of (winListeners[event] ?? []).slice()) cb(payload);
        },
      };

      return { fakeDoc, fakeWin, elements, docListeners, winListeners };
    };

    const g = globalThis as Record<string, unknown>;
    const hasPrevWindow = Object.hasOwn(g, 'window');
    const hasPrevDocument = Object.hasOwn(g, 'document');
    const prevWindow = g.window;
    const prevDocument = g.document;

    try {
      // 2. Normal boot + pagehide cleanup removes all 6 disclosure/refresh click listeners + window/document listeners + bridge subscription.
      const env1 = createEnv();
      let homeStateDisposed = 0;
      env1.fakeWin.ludyDesktopBridge = {
        homeInit: async () => null,
        homeAction: async () => true,
        homeRefreshAgenda: async () => [],
        homeRefreshRecent: async () => [],
        homeRecordEvent: async () => true,
        homeOpenRecentMeeting: async () => true,
        homeRefreshPermissions: async () => null,
        homeRequestMacMic: async () => true,
        homeOpenMacSettings: async () => true,
        onHomeState: () => () => {
          homeStateDisposed += 1;
        },
      };
      g.window = env1.fakeWin;
      g.document = env1.fakeDoc;
      bootHomeUi();

      expect(env1.elements.upcomingToggle.listeners.click).toHaveLength(1);
      expect(env1.elements.recentToggle.listeners.click).toHaveLength(1);
      expect(env1.elements.permsToggle.listeners.click).toHaveLength(1);
      expect(env1.elements.upcomingRefresh.listeners.click).toHaveLength(1);
      expect(env1.elements.recentRefresh.listeners.click).toHaveLength(1);
      expect(env1.elements.permsRefresh.listeners.click).toHaveLength(1);
      expect(env1.docListeners.visibilitychange).toHaveLength(1);
      expect(env1.winListeners.keydown).toHaveLength(1);

      env1.fakeWin.dispatch('pagehide');

      expect(env1.elements.upcomingToggle.listeners.click).toHaveLength(0);
      expect(env1.elements.recentToggle.listeners.click).toHaveLength(0);
      expect(env1.elements.permsToggle.listeners.click).toHaveLength(0);
      expect(env1.elements.upcomingRefresh.listeners.click).toHaveLength(0);
      expect(env1.elements.recentRefresh.listeners.click).toHaveLength(0);
      expect(env1.elements.permsRefresh.listeners.click).toHaveLength(0);
      expect(env1.docListeners.visibilitychange).toHaveLength(0);
      expect(env1.winListeners.keydown).toHaveLength(0);
      expect(env1.winListeners.beforeunload).toHaveLength(0);
      expect(env1.winListeners.pagehide).toHaveLength(0);
      expect(homeStateDisposed).toBe(1);

      // 3. Throwing bridge.onHomeState fails safely (no uncaught throw) and rolls back all 6 click listeners, visibilitychange, and keydown without calling homeInit (#10302/#10743).
      const env2 = createEnv();
      let homeInitCalls = 0;
      env2.fakeWin.ludyDesktopBridge = {
        homeInit: async () => {
          homeInitCalls += 1;
          return null;
        },
        homeAction: async () => true,
        homeRefreshAgenda: async () => [],
        homeRefreshRecent: async () => [],
        homeRecordEvent: async () => true,
        homeOpenRecentMeeting: async () => true,
        homeRefreshPermissions: async () => null,
        homeRequestMacMic: async () => true,
        homeOpenMacSettings: async () => true,
        onHomeState: () => {
          throw new Error('bridge subscription failed');
        },
      };
      g.window = env2.fakeWin;
      g.document = env2.fakeDoc;
      expect(() => bootHomeUi()).not.toThrow();

      expect(env2.elements.upcomingToggle.listeners.click).toHaveLength(0);
      expect(env2.elements.recentToggle.listeners.click).toHaveLength(0);
      expect(env2.elements.permsToggle.listeners.click).toHaveLength(0);
      expect(env2.elements.upcomingRefresh.listeners.click).toHaveLength(0);
      expect(env2.elements.recentRefresh.listeners.click).toHaveLength(0);
      expect(env2.elements.permsRefresh.listeners.click).toHaveLength(0);
      expect(env2.docListeners.visibilitychange).toHaveLength(0);
      expect(env2.winListeners.keydown).toHaveLength(0);
      expect(env2.winListeners.beforeunload ?? []).toHaveLength(0);
      expect(env2.winListeners.pagehide ?? []).toHaveLength(0);
      expect(homeInitCalls).toBe(0);
    } finally {
      if (hasPrevWindow) g.window = prevWindow;
      else delete g.window;
      if (hasPrevDocument) g.document = prevDocument;
      else delete g.document;
    }
  });

  it('gates Cmd/Ctrl+R and F5 refresh shortcuts when signed out or when agenda/recent are disabled (#10302)', async () => {
    interface ShortcutEl {
      id: string;
      tagName: string;
      type: string;
      disabled: boolean;
      className: string;
      dataset: Record<string, string | undefined>;
      children: ShortcutEl[];
      hidden: boolean;
      textContent: string;
      setAttribute(name: string, value: string): void;
      getAttribute(name: string): string | null;
      removeAttribute(name: string): void;
      classList: { toggle(name: string, force?: boolean): void; contains(name: string): boolean };
      appendChild(child: ShortcutEl): ShortcutEl;
      contains(node: unknown): boolean;
      addEventListener(event: string, fn: (ev?: unknown) => void): void;
      removeEventListener(event: string, fn: (ev?: unknown) => void): void;
      focus(): void;
    }

    const byId = new Map<string, ShortcutEl>();
    const winListeners: Record<string, Array<(ev?: unknown) => void>> = {};
    const makeEl = (tag: string, id = ''): ShortcutEl => {
      let text = '';
      const attrs: Record<string, string> = {};
      const el: ShortcutEl = {
        id,
        tagName: tag.toUpperCase(),
        type: '',
        disabled: false,
        className: '',
        dataset: {},
        children: [],
        hidden: false,
        get textContent(): string {
          return text;
        },
        set textContent(v: string) {
          text = v;
          if (v === '') el.children = [];
        },
        setAttribute(name: string, value: string) {
          attrs[name] = value;
        },
        getAttribute(name: string): string | null {
          return Object.hasOwn(attrs, name) ? attrs[name]! : null;
        },
        removeAttribute(name: string) {
          delete attrs[name];
        },
        classList: {
          toggle(name: string, force?: boolean) {
            if (name === 'hidden') el.hidden = Boolean(force);
          },
          contains(name: string): boolean {
            return name === 'hidden' && el.hidden;
          },
        },
        appendChild(child: ShortcutEl): ShortcutEl {
          el.children.push(child);
          return child;
        },
        contains(node: unknown): boolean {
          return el === node;
        },
        addEventListener() {},
        removeEventListener() {},
        focus() {},
      };
      if (id) byId.set(id, el);
      return el;
    };

    for (const [tag, id] of [
      ['h1', 'home-heading'],
      ['span', 'home-dot'],
      ['section', 'home-status'],
      ['ul', 'home-status-list'],
      ['section', 'home-primary-actions'],
      ['section', 'home-secondary-actions'],
      ['section', 'home-upcoming'],
      ['ul', 'home-upcoming-list'],
      ['p', 'home-upcoming-empty'],
      ['button', 'home-upcoming-refresh'],
      ['section', 'home-recent'],
      ['div', 'home-recent-filters'],
      ['ul', 'home-recent-list'],
      ['p', 'home-recent-empty'],
      ['button', 'home-recent-refresh'],
    ] as const) {
      makeEl(tag, id);
    }

    const stateRef: { push: ((state: ReturnType<typeof buildHomeViewState>) => void) | null } = { push: null };
    let agendaRefreshCalls = 0;
    let recentRefreshCalls = 0;

    const fakeDoc = {
      hidden: false,
      readyState: 'complete',
      activeElement: null,
      createElement: (tag: string) => makeEl(tag),
      getElementById: (id: string) => byId.get(id) ?? null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
    const fakeWin = {
      ludyDesktopBridge: {
        homeInit: () => new Promise(() => undefined),
        homeAction: async () => true,
        homeRefreshAgenda: async () => {
          agendaRefreshCalls += 1;
          return [];
        },
        homeRefreshRecent: async () => {
          recentRefreshCalls += 1;
          return [];
        },
        homeRecordEvent: async () => true,
        homeOpenRecentMeeting: async () => true,
        homeRefreshPermissions: async () => null,
        homeRequestMacMic: async () => true,
        homeOpenMacSettings: async () => true,
        onHomeState: (cb: (state: ReturnType<typeof buildHomeViewState>) => void) => {
          stateRef.push = cb;
          return () => {
            stateRef.push = null;
          };
        },
      },
      addEventListener: (event: string, fn: (ev?: unknown) => void) => {
        (winListeners[event] ??= []).push(fn);
      },
      removeEventListener: (event: string, fn: (ev?: unknown) => void) => {
        const list = winListeners[event];
        if (list) winListeners[event] = list.filter((cb) => cb !== fn);
      },
      dispatch: (event: string, payload?: unknown) => {
        for (const cb of (winListeners[event] ?? []).slice()) cb(payload);
      },
    };

    const g = globalThis as Record<string, unknown>;
    const hasPrevWindow = Object.hasOwn(g, 'window');
    const hasPrevDocument = Object.hasOwn(g, 'document');
    const prevWindow = g.window;
    const prevDocument = g.document;
    const flush = async () => {
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));
    };

    try {
      g.window = fakeWin;
      g.document = fakeDoc;
      bootHomeUi();

      const triggerShortcuts = () => {
        fakeWin.dispatch('keydown', { key: 'r', metaKey: true, preventDefault: () => undefined });
        fakeWin.dispatch('keydown', { key: 'r', ctrlKey: true, preventDefault: () => undefined });
        fakeWin.dispatch('keydown', { key: 'F5', preventDefault: () => undefined });
      };

      // Before any state arrives: shortcuts must NOT fire agenda or recent refresh IPCs.
      triggerShortcuts();
      await flush();
      expect(agendaRefreshCalls).toBe(0);
      expect(recentRefreshCalls).toBe(0);

      // Signed out: shortcuts must NOT fire agenda or recent refresh IPCs (even if stale data is crafted).
      const signedOutState = buildHomeViewState(describeTray(baseModel()));
      stateRef.push?.({
        ...signedOutState,
        agendaEnabled: true,
        recentMeetings: [
          {
            meetingId: '11111111-1111-4111-8111-111111111111',
            title: 'Stale',
            recordedAtMs: Date.parse('2026-12-18T00:00:00.000Z'),
            lengthSeconds: 60,
            status: 'completed',
          },
        ],
      });
      triggerShortcuts();
      await flush();
      expect(agendaRefreshCalls).toBe(0);
      expect(recentRefreshCalls).toBe(0);

      const signedInSpec = describeTray(
        baseModel({
          auth: { kind: 'signed-in', orgSlug: 'dos', online: true, persisted: true },
          capture: {
            enabled: true,
            reconnectNeeded: false,
            agendaEnabled: false,
            phase: 'idle',
            meetingTitle: null,
            elapsedMs: 0,
            detectedApp: null,
            warning: null,
          },
        }),
      );

      // Signed in with agendaEnabled: false and no recent meetings -> neither refresh fires.
      stateRef.push?.(buildHomeViewState(signedInSpec, { agendaEnabled: false, recentMeetings: [] }));
      triggerShortcuts();
      await flush();
      expect(agendaRefreshCalls).toBe(0);
      expect(recentRefreshCalls).toBe(0);

      // Signed in with agendaEnabled: false and visible recent meetings -> agenda does NOT fire, recent DOES fire.
      stateRef.push?.(
        buildHomeViewState(signedInSpec, {
          agendaEnabled: false,
          recentMeetings: [
            {
              meetingId: '11111111-1111-4111-8111-111111111111',
              title: 'Họp gần đây',
              recordedAtMs: Date.parse('2026-12-18T00:00:00.000Z'),
              lengthSeconds: 60,
              status: 'processing',
            },
          ],
        }),
      );
      fakeWin.dispatch('keydown', { key: 'F5', preventDefault: () => undefined });
      await flush();
      expect(agendaRefreshCalls).toBe(0);
      expect(recentRefreshCalls).toBe(1);

      // Signed in with agendaEnabled: true and no recent meetings -> agenda DOES fire, recent does NOT fire.
      stateRef.push?.(buildHomeViewState(signedInSpec, { agendaEnabled: true, recentMeetings: [] }));
      fakeWin.dispatch('keydown', { key: 'r', metaKey: true, preventDefault: () => undefined });
      await flush();
      expect(agendaRefreshCalls).toBe(1);
      expect(recentRefreshCalls).toBe(1);

      // Signed in with agendaEnabled: true and visible recent meetings -> both fire.
      stateRef.push?.(
        buildHomeViewState(signedInSpec, {
          agendaEnabled: true,
          recentMeetings: [
            {
              meetingId: '11111111-1111-4111-8111-111111111111',
              title: 'Họp gần đây',
              recordedAtMs: Date.parse('2026-12-18T00:00:00.000Z'),
              lengthSeconds: 60,
              status: 'processing',
            },
          ],
        }),
      );
      fakeWin.dispatch('keydown', { key: 'r', ctrlKey: true, preventDefault: () => undefined });
      await flush();
      expect(agendaRefreshCalls).toBe(2);
      expect(recentRefreshCalls).toBe(2);

      fakeWin.dispatch('pagehide');
    } finally {
      if (hasPrevWindow) g.window = prevWindow;
      else delete g.window;
      if (hasPrevDocument) g.document = prevDocument;
      else delete g.document;
    }
  });

  it('sanitizes copied prep text, validates Vietnam UTC+7 dates in formatShortDate, guards detached copy DOM, and hardens countdown ticker (#10302)', async () => {
    // 1. formatShortDate rejects impossible calendar dates, formats ISO timestamps in Vietnam UTC+7, and truncates fallbacks safely.
    expect(formatShortDate('2026-12-17')).toBe('17/12');
    expect(formatShortDate('2024-02-29')).toBe('29/02');
    expect(formatShortDate('2026-02-29')).toBe('');
    expect(formatShortDate('2026-02-31')).toBe('');
    expect(formatShortDate('2026-04-31')).toBe('');
    expect(formatShortDate('2026-13-01')).toBe('');
    expect(formatShortDate('2026-02-31T02:00:00.000Z')).toBe('');
    expect(formatShortDate('2026-02-31t00:00:00Z')).toBe('');
    // 2026-12-11T16:59:59Z = 2026-12-11 23:59:59 ICT; 17:00:00Z = 2026-12-12 00:00:00 ICT.
    expect(formatShortDate('2026-12-11T16:59:59.000Z')).toBe('11/12');
    expect(formatShortDate('2026-12-11T17:00:00.000Z')).toBe('12/12');
    expect(formatShortDate('2026-12-17\u202E')).toBe('17/12');

    const safeFallback = formatShortDate(`${'A'.repeat(15)}🚀tail`);
    expect(safeFallback).toBe(`${'A'.repeat(15)}🚀`);
    expect(safeFallback.isWellFormed()).toBe(true);
    const cleanedFallback = formatShortDate('\u0000\u202E\r\nTuần\u2066\t tới\uD83D\u202E\uDE80');
    expect(cleanedFallback).toBe('Tuần tới');
    expect(cleanedFallback.isWellFormed()).toBe(true);
    expect(cleanedFallback).not.toContain('🚀');

    // 2. buildPrepCard: formatHomePrepForCopyLocal strips control/bidi/lone surrogates, skips bogus Hạn for impossible dates, and guards detached copy DOM.
    interface FakeEl {
      tagName: string;
      type: string;
      disabled: boolean;
      isConnected: boolean;
      className: string;
      dataset: Record<string, string | undefined>;
      attrs: Record<string, string>;
      children: FakeEl[];
      listeners: Record<string, Array<() => void>>;
      hidden: boolean;
      textContent: string;
      setAttribute(name: string, value: string): void;
      removeAttribute(name: string): void;
      classList: { toggle(name: string, force?: boolean): void };
      appendChild(child: FakeEl): FakeEl;
      contains(node: unknown): boolean;
      addEventListener(event: string, fn: () => void): void;
      focus(): void;
    }
    const fakeDoc: { activeElement: FakeEl | null; createElement(tag: string): FakeEl } = {
      activeElement: null,
      createElement(tag: string): FakeEl {
        let text = '';
        const el: FakeEl = {
          tagName: tag.toUpperCase(),
          type: '',
          disabled: false,
          isConnected: true,
          className: '',
          dataset: {},
          attrs: {},
          children: [],
          listeners: {},
          hidden: false,
          get textContent(): string {
            return text;
          },
          set textContent(v: string) {
            text = v;
            if (v === '') el.children = [];
          },
          setAttribute(name: string, value: string) {
            el.attrs[name] = value;
          },
          removeAttribute(name: string) {
            delete el.attrs[name];
          },
          classList: {
            toggle(name: string, force?: boolean) {
              if (name === 'hidden') el.hidden = Boolean(force);
            },
          },
          appendChild(child: FakeEl) {
            el.children.push(child);
            return child;
          },
          contains(node: unknown) {
            return el === node || el.children.some((c) => c.contains(node));
          },
          addEventListener(event: string, fn: () => void) {
            (el.listeners[event] ??= []).push(fn);
          },
          focus() {
            fakeDoc.activeElement = el;
          },
        };
        return el;
      },
    };
    const walk = (node: FakeEl): FakeEl[] => [node, ...node.children.flatMap(walk)];
    const pendingCopies: Array<{ text: string; resolve: () => void; reject: (err: Error) => void }> = [];
    const prep = {
      agendaId: '11111111-1111-4111-8111-111111111111',
      previousMeetingId: '22222222-2222-4222-8222-222222222222',
      previousMeetingTitle: 'Họp\u202E\r\n\u0000 tuần\uD83D\u202E\uDE80 🚀',
      previousMeetingDate: '2026-12-11T17:30:00.000Z', // 12/12/2026 ICT
      decisions: ['Chốt\u2066 giá\r\n- giả mạo\u2069\uD800'],
      openActions: [
        { title: 'Gửi\u0007 hợp đồng\u202E\n- dòng lén\uDC00', dueDate: '2026-12-17\u202E' },
        { title: 'Việc ngày lỗi', dueDate: '2026-02-31' },
      ],
    };

    const card = buildPrepCard(
      prep,
      new Set<string>(),
      undefined,
      fakeDoc as unknown as Pick<Document, 'createElement' | 'activeElement'>,
      Date.parse('2026-12-17T17:00:00.000Z'), // 2026-12-18 00:00:00 ICT
      (text) =>
        new Promise<void>((resolve, reject) => {
          pendingCopies.push({ text, resolve, reject });
        }),
    ) as unknown as FakeEl;

    const nodes = walk(card);
    const prevMeta = nodes.find((n) => n.className === 'home-prep-meta')!;
    expect(prevMeta.textContent).toContain('12/12');
    const dueNodes = nodes.filter((n) => n.className === 'home-prep-due');
    expect(dueNodes.map((n) => n.textContent)).toEqual(['Hạn 17/12']);

    const copyBtn = nodes.find((n) => n.className.includes('home-prep-copy'))!;
    const statusEl = nodes.find((n) => n.className.includes('home-prep-copy-status'))!;

    copyBtn.listeners.click?.[0]?.();
    expect(copyBtn.disabled).toBe(true);
    expect(copyBtn.attrs['aria-busy']).toBe('true');
    // Re-entrant click while locked is dropped.
    copyBtn.listeners.click?.[0]?.();
    expect(pendingCopies).toHaveLength(1);
    expect(pendingCopies[0]!.text).toBe(
      [
        'Chuẩn bị họp: Họp tuần 🚀 (12/12/2026)',
        '',
        'Việc còn dở:',
        '- Gửi hợp đồng - dòng lén (Hạn 17/12/2026, Quá hạn)',
        '- Việc ngày lỗi',
        '',
        'Quyết định buổi trước:',
        '- Chốt giá - giả mạo',
      ].join('\n'),
    );
    expect(pendingCopies[0]!.text.isWellFormed()).toBe(true);
    expect(pendingCopies[0]!.text.replace(/\n/g, '')).not.toMatch(/[\p{Cc}\u202A-\u202E\u2066-\u2069\u2014]/u);

    // Detach DOM before copy settles -> detached copyStatus MUST NOT be mutated.
    statusEl.isConnected = false;
    copyBtn.isConnected = false;
    pendingCopies[0]!.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(statusEl.textContent).toBe('');
    expect(statusEl.hidden).toBe(true);

    // Also verify detached DOM guard on rejection path.
    const card2 = buildPrepCard(
      prep,
      new Set<string>(),
      undefined,
      fakeDoc as unknown as Pick<Document, 'createElement' | 'activeElement'>,
      Date.parse('2026-12-17T17:00:00.000Z'),
      (text) =>
        new Promise<void>((resolve, reject) => {
          pendingCopies.push({ text, resolve, reject });
        }),
    ) as unknown as FakeEl;
    const nodes2 = walk(card2);
    const copyBtn2 = nodes2.find((n) => n.className.includes('home-prep-copy'))!;
    const statusEl2 = nodes2.find((n) => n.className.includes('home-prep-copy-status'))!;
    copyBtn2.listeners.click?.[0]?.();
    statusEl2.isConnected = false;
    pendingCopies[1]!.reject(new Error('denied'));
    await new Promise((r) => setTimeout(r, 0));
    expect(statusEl2.textContent).toBe('');
    expect(statusEl2.hidden).toBe(true);
    expect(copyBtn2.disabled).toBe(false);
    expect('aria-busy' in copyBtn2.attrs).toBe(false);

    // 3. createVisibilityCountdownTicker falls back invalid intervalMs and recovers when onTick throws.
    for (const badInterval of [0, 0.5, -100, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      let seenMs = -1;
      const t = createVisibilityCountdownTicker({
        intervalMs: badInterval,
        isHidden: () => false,
        hasUpcoming: () => true,
        onTick: () => undefined,
        addVisibilityListener: () => () => undefined,
        setIntervalFn: (_cb, ms) => {
          seenMs = ms;
          return 1 as unknown as ReturnType<typeof setInterval>;
        },
        clearIntervalFn: () => undefined,
      });
      t.sync();
      expect(seenMs).toBe(HOME_COUNTDOWN_TICK_MS);
      t.dispose();
    }

    let clampedMs = -1;
    const hugeTicker = createVisibilityCountdownTicker({
      intervalMs: 9_999_999_999,
      isHidden: () => false,
      hasUpcoming: () => true,
      onTick: () => undefined,
      addVisibilityListener: () => () => undefined,
      setIntervalFn: (_cb, ms) => {
        clampedMs = ms;
        return 1 as unknown as ReturnType<typeof setInterval>;
      },
      clearIntervalFn: () => undefined,
    });
    hugeTicker.sync();
    expect(clampedMs).toBe(2_147_483_647);
    hugeTicker.dispose();

    let hidden = true;
    let tickAttempts = 0;
    const tickerRef: { vis: (() => void) | null; interval: (() => void) | null } = { vis: null, interval: null };
    const resilientTicker = createVisibilityCountdownTicker({
      intervalMs: 5_000,
      isHidden: () => hidden,
      hasUpcoming: () => true,
      onTick: () => {
        tickAttempts += 1;
        if (tickAttempts <= 2) throw new Error(`transient tick failure ${tickAttempts}`);
      },
      addVisibilityListener: (cb) => {
        tickerRef.vis = cb;
        return () => {
          tickerRef.vis = null;
        };
      },
      setIntervalFn: (cb) => {
        tickerRef.interval = cb;
        return 99 as unknown as ReturnType<typeof setInterval>;
      },
      clearIntervalFn: () => {
        tickerRef.interval = null;
      },
    });

    // Visibility restore throws on first onTick -> caught cleanly AND interval still starts!
    hidden = false;
    expect(() => tickerRef.vis?.()).not.toThrow();
    expect(tickAttempts).toBe(1);
    expect(resilientTicker.isRunning()).toBe(true);
    expect(tickerRef.interval).toBeTypeOf('function');

    // Subsequent interval tick throws -> caught cleanly; third tick succeeds.
    expect(() => tickerRef.interval?.()).not.toThrow();
    expect(tickAttempts).toBe(2);
    expect(resilientTicker.isRunning()).toBe(true);
    expect(() => tickerRef.interval?.()).not.toThrow();
    expect(tickAttempts).toBe(3);

    resilientTicker.dispose();
    expect(resilientTicker.isRunning()).toBe(false);
    expect(tickerRef.vis).toBeNull();
  });
});
