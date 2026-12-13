// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the Ludy Desktop Home window, upcoming meetings, macOS permissions, and bundle allowlist (#8280/#8420).
import { readFileSync } from 'node:fs';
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
import { buildHomeViewState, MAX_HOME_UPCOMING_EVENTS } from '../src/capture/ui/home-model.ts';
import { createHomeApplier, visibleHomeStatusLines } from '../src/capture/ui/home-ui.ts';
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

  it('handles macOS app activate and guards all home IPC handlers with isHomeSender and allowlists', () => {
    const mainSrc = readFileSync(fileURLToPath(new URL('../src/main.ts', import.meta.url)), 'utf8');
    const controllerSrc = readFileSync(fileURLToPath(new URL('../src/capture/controller.ts', import.meta.url)), 'utf8');
    expect(mainSrc).toContain("app.on('activate'");
    expect(mainSrc).toContain('isWindowMainFrameSender(ev, homeWindow, CAPTURE_UI_SPECS.origin)');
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
    expect(mainSrc).toContain('await win.loadURL(`${CAPTURE_UI_SPECS.origin}/home.html`)');
    expect(controllerSrc).toContain('preselectedEventId');
    expect(controllerSrc).toContain('onUploadComplete');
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
});
