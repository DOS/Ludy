// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ludy Desktop pre-recording language/visibility pickers and Desktop Home recent-5 live status.
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MEETING_LANGUAGE,
  DEFAULT_MEETING_VISIBILITY,
  isMeetingLanguage,
  isMeetingVisibility,
  MEETING_LANGUAGES,
  MEETING_VISIBILITIES,
  normalizeMeetingLanguage,
  normalizeMeetingVisibility,
  RECORDING_NOTICE,
  type MeetingLanguage,
  type MeetingVisibility,
} from '../src/capture/consent.ts';
import {
  createCaptureController,
  type CaptureDraft,
  type CaptureSessionInfo,
} from '../src/capture/controller.ts';
import { createDiskRecordingStore } from '../src/capture/live-sender.ts';
import {
  applyRecentMeetingServerStatus,
  createRecentMeetingsRefresher,
  createRecentMeetingsStore,
  isTerminalRecentStatus,
  mapServerStatusToRecent,
  RECENT_TERMINAL_RECHECK_MS,
  recentMeetingsKeyFor,
  type RecentMeetingItem,
} from '../src/capture/recent-meetings.ts';
import { bootConsentUi, type ConsentViewState } from '../src/capture/ui/consent-ui.ts';
import { buildHomeViewState } from '../src/capture/ui/home-model.ts';
import { createHomeApplier, bootHomeUi } from '../src/capture/ui/home-ui.ts';
import type { FetchLike } from '../src/exchange.ts';
import { createDesktopMeeting, fetchDesktopMeetingStatus, readDesktopMeetingStatus } from '../src/server-api.ts';
import type { FileIO, SecretBox } from '../src/token-store.ts';
import { describeTray, type ShellModel } from '../src/tray-model.ts';
import { testBox } from './support/recording-box.ts';

const TOKEN = `crx_${'e'.repeat(43)}`;
const BASE_URL = 'https://ludy.example.vn';
const ID_1 = '11111111-1111-4111-8111-111111111111';
const ID_2 = '22222222-2222-4222-8222-222222222222';
const ID_3 = '33333333-3333-4333-8333-333333333333';

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function makeFakeBox(available = true): SecretBox {
  return {
    isAvailable: () => available,
    encrypt: (plain) => Uint8Array.from(Buffer.from(plain, 'utf8'), (b) => b ^ 0x5a),
    decrypt: (blob) => Buffer.from(Uint8Array.from(blob, (b) => b ^ 0x5a)).toString('utf8'),
  };
}

function makeMemoryIo(): { io: FileIO; files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    io: {
      read: async (path) => files.get(path) ?? null,
      write: async (path, data) => {
        files.set(path, new Uint8Array(data));
      },
      remove: async (path) => {
        files.delete(path);
      },
    },
  };
}

function makeSession(overrides: Partial<CaptureSessionInfo> = {}): CaptureSessionInfo {
  return {
    ludyUrl: BASE_URL,
    token: TOKEN,
    orgId: 'org-1',
    userId: 'user-1',
    uploads: 'direct',
    meetingsEnabled: true,
    agendaEnabled: false,
    ...overrides,
  };
}

function makeDraft(overrides: Partial<CaptureDraft> = {}): CaptureDraft {
  return {
    title: 'Weekly Sync',
    consentMethod: 'in_call_chat',
    consentAgreed: true,
    noticeLanguage: 'vi',
    liveNotes: false,
    source: 'microphone',
    ...overrides,
  };
}

const signedInModel: ShellModel = {
  auth: { kind: 'signed-in', orgSlug: 'dos', online: true, persisted: true },
  update: { kind: 'idle' },
  configProblems: [],
  configured: true,
  notice: null,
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
};

describe('desktop meeting language and visibility allowlists & contract alignment', () => {
  it('matches MEETING_LANGUAGES and MEETING_VISIBILITIES in @ludy/kernel-contract and clamps invalid input', () => {
    const contractSrc = readFileSync(
      fileURLToPath(new URL('../../../packages/kernel-contract/src/meetings.ts', import.meta.url)),
      'utf8',
    );
    const langMatch = contractSrc.match(/export const MEETING_LANGUAGES = \[([^\]]+)\] as const;/);
    const visMatch = contractSrc.match(/export const MEETING_VISIBILITIES = \[([^\]]+)\] as const;/);
    expect(langMatch).not.toBeNull();
    expect(visMatch).not.toBeNull();

    const parseLiterals = (raw: string) =>
      raw
        .split(',')
        .map((s) => s.trim().replace(/^'|'$/g, ''))
        .filter((s) => s.length > 0);

    expect([...MEETING_LANGUAGES]).toEqual(parseLiterals(langMatch![1]!));
    expect([...MEETING_VISIBILITIES]).toEqual(parseLiterals(visMatch![1]!));
    expect(DEFAULT_MEETING_LANGUAGE).toBe('vi');
    expect(DEFAULT_MEETING_VISIBILITY).toBe('attendees');

    for (const lang of MEETING_LANGUAGES) {
      expect(isMeetingLanguage(lang)).toBe(true);
      expect(normalizeMeetingLanguage(lang)).toBe(lang);
    }
    for (const bad of ['fr', 'VI', '', '__proto__', 'constructor', null, undefined, 123, {}]) {
      expect(isMeetingLanguage(bad)).toBe(false);
      expect(normalizeMeetingLanguage(bad)).toBe('vi');
    }

    for (const vis of MEETING_VISIBILITIES) {
      expect(isMeetingVisibility(vis)).toBe(true);
      expect(normalizeMeetingVisibility(vis)).toBe(vis);
    }
    for (const bad of ['public', 'ORG', '', '__proto__', 'toString', null, undefined, 42, []]) {
      expect(isMeetingVisibility(bad)).toBe(false);
      expect(normalizeMeetingVisibility(bad)).toBe('attendees');
    }
  });

  it('renders native radio pickers in consent.html with defaults vi and attendees and zero inline styles', () => {
    const consentHtml = readFileSync(fileURLToPath(new URL('../src/capture/ui/consent.html', import.meta.url)), 'utf8');
    expect(consentHtml).not.toMatch(/\sstyle=/);
    expect(consentHtml).toContain('id="meeting-lang-vi" name="meetingLanguage" value="vi" checked');
    expect(consentHtml).toContain('id="meeting-lang-en" name="meetingLanguage" value="en"');
    expect(consentHtml).toContain('Tiếng Việt');
    expect(consentHtml).toContain('English');
    expect(consentHtml).toContain('id="meeting-vis-attendees" name="meetingVisibility" value="attendees" checked');
    expect(consentHtml).toContain('id="meeting-vis-org" name="meetingVisibility" value="org"');
    expect(consentHtml).toContain('Người dự họp');
    expect(consentHtml).toContain('Toàn công ty');
    expect(consentHtml).toContain('<legend class="field-label">Quyền xem cuộc họp</legend>');
    expect(consentHtml).toContain('aria-describedby="visibility-hint"');
    expect(consentHtml).toContain('id="visibility-hint"');
    expect(consentHtml).toContain('biên bản, chép lời và nghe bản ghi');

    const mainSrc = readFileSync(fileURLToPath(new URL('../src/main.ts', import.meta.url)), 'utf8');
    expect(mainSrc).toContain('!isMeetingLanguage(draft.language)');
    expect(mainSrc).toContain('!isMeetingVisibility(draft.visibility)');
  });

  it('forwards valid language/visibility through controller -> createDesktopMeeting and clamps invalid values', async () => {
    const apiBodies: Array<Record<string, unknown>> = [];
    const apiFetch: FetchLike = async (_url, init) => {
      apiBodies.push((JSON.parse(String(init?.body ?? '{}')) as { json: Record<string, unknown> }).json);
      return json(200, { json: { meetingId: ID_1 } });
    };

    await createDesktopMeeting(apiFetch, BASE_URL, TOKEN, {
      title: 'Default meeting',
      consentMethod: 'in_call_chat',
      consentNoticeVersion: RECORDING_NOTICE.version,
      liveNotes: false,
    });
    await createDesktopMeeting(apiFetch, BASE_URL, TOKEN, {
      title: 'English Org meeting',
      language: 'en',
      visibility: 'org',
      consentMethod: 'in_call_chat',
      consentNoticeVersion: RECORDING_NOTICE.version,
      liveNotes: false,
    });
    await createDesktopMeeting(apiFetch, BASE_URL, TOKEN, {
      title: 'Clamped meeting',
      language: 'de' as unknown as MeetingLanguage,
      visibility: 'public' as unknown as MeetingVisibility,
      consentMethod: 'in_call_chat',
      consentNoticeVersion: RECORDING_NOTICE.version,
      liveNotes: false,
    });

    expect(apiBodies[0]).toMatchObject({ language: 'vi', visibility: 'attendees' });
    expect(apiBodies[1]).toMatchObject({ language: 'en', visibility: 'org' });
    expect(apiBodies[2]).toMatchObject({ language: 'vi', visibility: 'attendees' });

    const root = await mkdtemp(join(tmpdir(), 'ludy-lang-vis-'));
    try {
      const ctrlBodies: Array<Record<string, unknown>> = [];
      const controller = createCaptureController({
        capture: {
          async start() {},
          async stop() {},
          pieces: {
            async *[Symbol.asyncIterator]() {},
          },
        },
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async (url, init) => {
          if (String(url).endsWith('/api/rpc/meetings/create')) {
            ctrlBodies.push((JSON.parse(String(init?.body ?? '{}')) as { json: Record<string, unknown> }).json);
            return json(200, { json: { meetingId: ID_2 } });
          }
          return json(200, { json: { open: true, projects: [], parties: [] } });
        },
        listWindows: async () => [],
        getSession: () => makeSession(),
        onTrayState: () => undefined,
        setInterval: () => 0,
        clearInterval: () => undefined,
        ui: {
          updateConsentState: () => undefined,
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      const res = await controller.startCapture(makeDraft({ language: 'en', visibility: 'org' }));
      expect(res).toEqual({ ok: true, meetingId: ID_2 });
      expect(ctrlBodies[0]).toMatchObject({ language: 'en', visibility: 'org' });
      await controller.stopCapture('user');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('submits selected language and visibility from consent-ui and preserves selection across errors', async () => {
    type Listener = (ev: { preventDefault(): void; key?: string }) => void;
    const makeEl = () => {
      const listeners = new Map<string, Listener[]>();
      const classes = new Set<string>();
      const children: Array<{ value: string; textContent: string; dataset: Record<string, string> }> = [];
      let curValue = '';
      return {
        textContent: '',
        checked: false,
        disabled: false,
        dataset: {} as Record<string, string>,
        classList: {
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
          has: (c: string) => classes.has(c),
        },
        set innerHTML(_v: string) {
          children.length = 0;
          curValue = '';
        },
        appendChild(opt: { value: string; textContent: string; dataset: Record<string, string> }) {
          children.push(opt);
        },
        get options() {
          return children;
        },
        get selectedOptions() {
          return children.filter((c) => c.value === curValue);
        },
        get value() {
          return curValue;
        },
        set value(v: string) {
          curValue = v;
        },
        focus() {},
        setAttribute() {},
        removeAttribute() {},
        addEventListener(type: string, cb: Listener) {
          const list = listeners.get(type) ?? [];
          list.push(cb);
          listeners.set(type, list);
        },
        dispatch(type: string) {
          for (const cb of listeners.get(type) ?? []) cb({ preventDefault() {} });
        },
      };
    };

    const ids = [
      'heading',
      'consent-form',
      'window-select',
      'agenda-wrap',
      'agenda-select',
      'suggest-box',
      'suggest-title',
      'suggest-detail',
      'suggest-yes',
      'suggest-no',
      'agenda-hint',
      'title-input',
      'summary-template-select',
      'meeting-lang-vi',
      'meeting-lang-en',
      'meeting-vis-attendees',
      'meeting-vis-org',
      'join-url-input',
      'consent-method',
      'notice-text',
      'lang-toggle',
      'copy-notice',
      'copy-status',
      'consent-agreed',
      'live-notes',
      'fallback-box',
      'fallback-text',
      'fallback-confirm',
      'error-box',
      'refresh-btn',
      'cancel-btn',
      'submit-btn',
    ];
    const byId = new Map(ids.map((id) => [id, makeEl()]));
    byId.get('window-select')!.value = 'mic-only';
    byId.get('meeting-lang-vi')!.checked = true;
    byId.get('meeting-vis-attendees')!.checked = true;

    const submitted: Array<Record<string, unknown>> = [];
    const stateRef: { push: ((s: ConsentViewState) => void) | null } = { push: null };
    const initial: ConsentViewState = {
      busy: false,
      error: null,
      systemFallbackRequired: false,
      windows: [],
      agendaEnabled: false,
      agendaEvents: [],
      suggestedEventId: null,
      clearEventSelection: false,
      noticeVersion: RECORDING_NOTICE.version,
      noticeText: RECORDING_NOTICE.text,
    };

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = {
        getElementById: (id: string) => byId.get(id) ?? null,
        createElement: () => ({ value: '', textContent: '', dataset: {} }),
      };
      g.window = {
        ludyDesktopBridge: {
          consentInit: async () => initial,
          consentRefreshWindows: async () => [],
          consentRefreshAgenda: async () => ({ events: [], suggestedId: null }),
          consentCopyNotice: async () => undefined,
          consentStart: async (draft: Record<string, unknown>) => {
            submitted.push(draft);
            return { ok: true };
          },
          consentCancel: async () => undefined,
          onConsentState: (cb: (s: ConsentViewState) => void) => {
            stateRef.push = cb;
            return () => undefined;
          },
        },
        addEventListener: () => undefined,
      };

      bootConsentUi();
      await new Promise((resolve) => setTimeout(resolve, 10));

      byId.get('title-input')!.value = 'Quarterly Business Review';
      byId.get('consent-method')!.value = 'in_call_chat';
      byId.get('consent-agreed')!.checked = true;
      byId.get('meeting-lang-vi')!.checked = false;
      byId.get('meeting-lang-en')!.checked = true;
      byId.get('meeting-vis-attendees')!.checked = false;
      byId.get('meeting-vis-org')!.checked = true;

      // Error push preserves selected radios before submit.
      stateRef.push?.({ ...initial, error: 'Tạm thời lỗi' });
      expect(byId.get('meeting-lang-en')!.checked).toBe(true);
      expect(byId.get('meeting-vis-org')!.checked).toBe(true);

      byId.get('consent-form')!.dispatch('submit');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(submitted[0]).toMatchObject({ language: 'en', visibility: 'org' });

      // Successful start resets pickers to defaults.
      expect(byId.get('meeting-lang-vi')!.checked).toBe(true);
      expect(byId.get('meeting-lang-en')!.checked).toBe(false);
      expect(byId.get('meeting-vis-attendees')!.checked).toBe(true);
      expect(byId.get('meeting-vis-org')!.checked).toBe(false);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });
});

describe('desktop extensionStatus client, status store pruning, and bounded polling', () => {
  it('calls POST /api/rpc/meetings/extensionStatus and classifies 200, 404, 401, 403, malformed, and network errors', async () => {
    const requests: Array<{ url: string; method: string | undefined; auth: string | null; redirect: string | undefined; body: string | undefined }> = [];
    const okFetch: FetchLike = async (url, init) => {
      requests.push({
        url: String(url),
        method: init?.method,
        auth: new Headers(init?.headers).get('authorization'),
        redirect: init?.redirect,
        body: typeof init?.body === 'string' ? init.body : undefined,
      });
      return json(200, {
        json: {
          meetingId: ID_1,
          status: 'processing',
          keepVideo: false,
          liveNotes: true,
          hasAudio: true,
          hasVideo: false,
          lengthSeconds: 185,
        },
      });
    };

    const found = await fetchDesktopMeetingStatus(okFetch, BASE_URL, TOKEN, ID_1.toUpperCase());
    expect(found).toEqual({
      state: 'found',
      meetingId: ID_1,
      status: 'processing',
      keepVideo: false,
      liveNotes: true,
      hasAudio: true,
      hasVideo: false,
      lengthSeconds: 185,
    });
    expect(requests[0]).toEqual({
      url: `${BASE_URL}/api/rpc/meetings/extensionStatus`,
      method: 'POST',
      auth: `Bearer ${TOKEN}`,
      redirect: 'error',
      body: JSON.stringify({ json: { meetingId: ID_1 } }),
    });

    expect(await fetchDesktopMeetingStatus(async () => json(404, { code: 'MEETING_NOT_FOUND' }), BASE_URL, TOKEN, ID_1)).toEqual({
      state: 'not_found',
    });
    expect(await fetchDesktopMeetingStatus(async () => json(401, { code: 'UNAUTHORIZED' }), BASE_URL, TOKEN, ID_1)).toEqual({
      state: 'unauthorized',
    });
    expect(await fetchDesktopMeetingStatus(async () => json(403, { code: 'FORBIDDEN' }), BASE_URL, TOKEN, ID_1)).toEqual({
      state: 'unknown',
    });
    expect(await fetchDesktopMeetingStatus(async () => json(503, { code: 'BUSY' }), BASE_URL, TOKEN, ID_1)).toEqual({
      state: 'unknown',
    });
    expect(
      await fetchDesktopMeetingStatus(
        async () => {
          throw new TypeError('offline');
        },
        BASE_URL,
        TOKEN,
        ID_1,
      ),
    ).toEqual({ state: 'unknown' });
    expect(await fetchDesktopMeetingStatus(okFetch, BASE_URL, TOKEN, 'not-a-uuid')).toEqual({ state: 'unknown' });
    expect(
      readDesktopMeetingStatus(
        { json: { meetingId: ID_2, status: 'completed', keepVideo: false, liveNotes: false, hasAudio: true, hasVideo: false, lengthSeconds: 10 } },
        ID_1,
      ),
    ).toEqual({ state: 'unknown' });
    expect(
      readDesktopMeetingStatus(
        { json: { meetingId: ID_1, status: 'weird', keepVideo: false, liveNotes: false, hasAudio: true, hasVideo: false, lengthSeconds: 10 } },
        ID_1,
      ),
    ).toEqual({ state: 'unknown' });
  });

  it('maps server statuses, updates encrypted store, and prunes 404 entries without leaking across accounts', async () => {
    expect(mapServerStatusToRecent({ status: 'ready' })).toBe('uploaded');
    expect(mapServerStatusToRecent({ status: 'processing' })).toBe('processing');
    expect(mapServerStatusToRecent({ status: 'completed' })).toBe('completed');
    expect(mapServerStatusToRecent({ status: 'error' })).toBe('error');
    expect(isTerminalRecentStatus('uploaded')).toBe(false);
    expect(isTerminalRecentStatus('processing')).toBe(false);
    expect(isTerminalRecentStatus('completed')).toBe(true);
    expect(isTerminalRecentStatus('error')).toBe(true);

    const now = Date.parse('2026-12-16T10:00:00.000Z');
    const mem = makeMemoryIo();
    const box = makeFakeBox(true);
    const store = createRecentMeetingsStore({ file: '/tmp/recent-status.bin', box, io: mem.io, now: () => now });
    const keyA = recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-a', userId: 'u1' })!;
    const keyB = recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-b', userId: 'u1' })!;

    await store.record(keyA, { meetingId: ID_1, title: 'Deleted on web', recordedAtMs: now - 10_000, lengthSeconds: 60 });
    await store.record(keyA, { meetingId: ID_2, title: 'Processing meeting', recordedAtMs: now - 5_000, lengthSeconds: 90 });
    await store.record(keyB, { meetingId: ID_1, title: 'Org B keeps its copy', recordedAtMs: now - 1_000, lengthSeconds: 45 });

    const foundApplied = await applyRecentMeetingServerStatus(store, keyA, ID_2, {
      state: 'found',
      meetingId: ID_2,
      status: 'completed',
      keepVideo: false,
      liveNotes: false,
      hasAudio: true,
      hasVideo: false,
      lengthSeconds: 125,
    });
    expect(foundApplied.changed).toBe(true);
    expect(foundApplied.items?.find((x) => x.meetingId === ID_2)).toMatchObject({ status: 'completed', lengthSeconds: 125 });

    // 404 prunes only keyA's ID_1 and leaves keyB untouched; offline unknown keeps items intact.
    const unknownApplied = await applyRecentMeetingServerStatus(store, keyA, ID_1, { state: 'unknown' });
    expect(unknownApplied.changed).toBe(false);
    expect(await store.list(keyA)).toHaveLength(2);

    const notFoundApplied = await applyRecentMeetingServerStatus(store, keyA, ID_1, { state: 'not_found' });
    expect(notFoundApplied.changed).toBe(true);
    expect((await store.list(keyA)).map((x) => x.meetingId)).toEqual([ID_2]);
    expect((await store.list(keyB)).map((x) => x.meetingId)).toEqual([ID_1]);
  });

  it('polls non-terminal items only while Home is open, prunes 404s, handles 401 safely, and discards stale cross-org responses', async () => {
    const now = Date.parse('2026-12-16T10:00:00.000Z');
    const mem = makeMemoryIo();
    const store = createRecentMeetingsStore({ file: '/tmp/refresher.bin', box: makeFakeBox(true), io: mem.io, now: () => now });
    const keyA = recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-a', userId: 'u1' })!;
    const keyB = recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-b', userId: 'u1' })!;

    await store.record(keyA, {
      meetingId: ID_1,
      title: 'Old finished deleted',
      recordedAtMs: now - 20_000,
      lengthSeconds: 60,
      status: 'completed',
      tokenId: 'tok-a',
    });
    await store.record(keyA, {
      meetingId: ID_2,
      title: 'Live upload',
      recordedAtMs: now - 10_000,
      lengthSeconds: 120,
      status: 'uploaded',
      tokenId: 'tok-a',
    });
    await store.record(keyB, {
      meetingId: ID_3,
      title: 'Org B meeting',
      recordedAtMs: now - 5_000,
      lengthSeconds: 30,
      status: 'uploaded',
      tokenId: 'tok-b',
    });

    let activeSession = { key: keyA, apiUrl: BASE_URL, token: TOKEN, tokenId: 'tok-a', meetingsEnabled: true };
    let homeVisible = true;
    let pollTick: (() => void) | null = null;
    let unauthorizedCount = 0;
    const updates: Array<{ key: string; items: RecentMeetingItem[]; refreshing: boolean }> = [];
    const serverAnswers = new Map<string, Awaited<ReturnType<typeof fetchDesktopMeetingStatus>>>([
      [ID_1, { state: 'not_found' }],
      [ID_2, { state: 'found', meetingId: ID_2, status: 'processing', keepVideo: false, liveNotes: false, hasAudio: true, hasVideo: false, lengthSeconds: 120 }],
    ]);

    const switchGate: { resolve: (() => void) | null } = { resolve: null };
    let blockId3 = false;
    const refresher = createRecentMeetingsRefresher({
      store,
      getSession: () => activeSession,
      isHomeVisible: () => homeVisible,
      fetchStatus: async (_apiUrl, _token, meetingId, signal) => {
        if (blockId3 && meetingId === ID_3) {
          await new Promise<void>((resolve) => {
            switchGate.resolve = resolve;
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return { state: 'not_found' };
        }
        return serverAnswers.get(meetingId) ?? { state: 'unknown' };
      },
      onUpdate: (key, items, refreshing) => updates.push({ key, items, refreshing }),
      onUnauthorized: () => {
        unauthorizedCount += 1;
      },
      setInterval: (cb) => {
        pollTick = cb;
        return 1;
      },
      clearInterval: () => {
        pollTick = null;
      },
    });

    // Opening Home checks all unchecked items (pruning ID_1 404 and updating ID_2 to processing) and starts polling.
    await refresher.onHomeOpened();
    expect(updates.at(-1)?.items.map((i) => ({ id: i.meetingId, status: i.status }))).toEqual([
      { id: ID_2, status: 'processing' },
    ]);
    expect(pollTick).not.toBeNull();

    // Next poll transitions ID_2 to completed -> timer automatically stops since no non-terminal entries remain.
    serverAnswers.set(ID_2, {
      state: 'found',
      meetingId: ID_2,
      status: 'completed',
      keepVideo: false,
      liveNotes: false,
      hasAudio: true,
      hasVideo: false,
      lengthSeconds: 122,
    });
    pollTick!();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(updates.at(-1)?.items[0]).toMatchObject({ meetingId: ID_2, status: 'completed', lengthSeconds: 122 });
    expect(pollTick).toBeNull();

    // Manual refreshNow(true) toggles refreshing true -> false and re-checks ID_2.
    serverAnswers.set(ID_2, {
      state: 'found',
      meetingId: ID_2,
      status: 'error',
      keepVideo: false,
      liveNotes: false,
      hasAudio: true,
      hasVideo: false,
      lengthSeconds: 122,
    });
    const prevUpdateCount = updates.length;
    await refresher.refreshNow(true);
    expect(updates[prevUpdateCount]?.refreshing).toBe(true);
    expect(updates.at(-1)?.refreshing).toBe(false);
    expect(updates.at(-1)?.items[0]?.status).toBe('error');

    // 401 unauthorized triggers onUnauthorized and does NOT delete the meeting.
    serverAnswers.set(ID_2, { state: 'unauthorized' });
    await refresher.refreshNow(true);
    expect(unauthorizedCount).toBe(1);
    expect(await store.list(keyA)).toHaveLength(1);

    // Switching org mid-flight aborts old session's request so keyB's ID_3 is NOT deleted.
    activeSession = { key: keyB, apiUrl: BASE_URL, token: TOKEN, tokenId: 'tok-b', meetingsEnabled: true };
    blockId3 = true;
    const inflight = refresher.refreshNow(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    activeSession = { key: keyA, apiUrl: BASE_URL, token: TOKEN, tokenId: 'tok-a', meetingsEnabled: true };
    refresher.syncSession();
    switchGate.resolve?.();
    await inflight;
    expect(await store.list(keyB)).toHaveLength(1);

    // Closing Home stops timers and clears in-flight state cleanly.
    homeVisible = false;
    refresher.onHomeClosed();
    expect(pollTick).toBeNull();
    refresher.stop();
  });

  it('skips querying or pruning 404 entries with missing or mismatched tokenId and enforces maxAutoPolls, hidden, and suspend lifecycles', async () => {
    const now = Date.parse('2026-12-16T10:00:00.000Z');
    const mem = makeMemoryIo();
    const store = createRecentMeetingsStore({ file: '/tmp/token-scope.bin', box: makeFakeBox(true), io: mem.io, now: () => now });
    const key = recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-a', userId: 'u1' })!;

    await store.record(key, { meetingId: ID_1, title: 'Legacy without tokenId', recordedAtMs: now - 30_000, lengthSeconds: 45, status: 'uploaded' });
    await store.record(key, { meetingId: ID_2, title: 'Older token recording', recordedAtMs: now - 20_000, lengthSeconds: 60, status: 'uploaded', tokenId: 'tok-old' });
    await store.record(key, { meetingId: ID_3, title: 'Current token recording', recordedAtMs: now - 10_000, lengthSeconds: 90, status: 'uploaded', tokenId: 'tok-cur' });

    const queried: string[] = [];
    const updates: Array<{ items: RecentMeetingItem[]; refreshing: boolean }> = [];
    let pollTick: (() => void) | null = null;
    let visible = true;

    const refresher = createRecentMeetingsRefresher({
      store,
      getSession: () => ({ key, apiUrl: BASE_URL, token: TOKEN, tokenId: 'tok-cur', meetingsEnabled: true }),
      isHomeVisible: () => visible,
      fetchStatus: async (_apiUrl, _token, meetingId) => {
        queried.push(meetingId);
        return { state: 'not_found' };
      },
      onUpdate: (_k, items, refreshing) => updates.push({ items, refreshing }),
      maxAutoPolls: 2,
      setInterval: (cb) => {
        pollTick = cb;
        return 1;
      },
      clearInterval: () => {
        pollTick = null;
      },
    });

    await refresher.onHomeOpened();
    // Only ID_3 (matching tok-cur) is queried and pruned on 404; ID_1 and ID_2 remain untouched.
    expect(queried).toEqual([ID_3]);
    expect((await store.list(key)).map((i) => i.meetingId)).toEqual([ID_2, ID_1]);
    expect(pollTick).toBeNull();

    // Add a pending item for tok-cur, verify maxAutoPolls stops polling after 2 ticks, onHomeHidden stops & clears refreshing,
    // and suspend/resume restarts when visible.
    const ID_4 = '44444444-4444-4444-8444-444444444444';
    await store.record(key, { meetingId: ID_4, title: 'Active processing', recordedAtMs: now - 5_000, lengthSeconds: 30, status: 'uploaded', tokenId: 'tok-cur' });

    let serverResponses = 0;
    const boundedGate: { resolve: (() => void) | null } = { resolve: null };
    const refresher2 = createRecentMeetingsRefresher({
      store,
      getSession: () => ({ key, apiUrl: BASE_URL, token: TOKEN, tokenId: 'tok-cur', meetingsEnabled: true }),
      isHomeVisible: () => visible,
      fetchStatus: async (_apiUrl, _token, meetingId, signal) => {
        serverResponses += 1;
        if (serverResponses === 4) {
          await new Promise<void>((resolve) => {
            boundedGate.resolve = resolve;
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
        }
        return {
          state: 'found',
          meetingId,
          status: 'processing',
          keepVideo: false,
          liveNotes: false,
          hasAudio: true,
          hasVideo: false,
          lengthSeconds: 30,
        };
      },
      onUpdate: (_k, items, refreshing) => updates.push({ items, refreshing }),
      maxAutoPolls: 2,
      setInterval: (cb) => {
        pollTick = cb;
        return 2;
      },
      clearInterval: () => {
        pollTick = null;
      },
    });

    await refresher2.onHomeOpened();
    expect(pollTick).not.toBeNull();
    pollTick!();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(pollTick).not.toBeNull();
    pollTick!();
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Reached maxAutoPolls=2 -> auto polling stops cleanly.
    expect(pollTick).toBeNull();

    // Start manual refresh then hide Home back-to-back (minimize + hide) -> aborts in-flight cleanly and pushes refreshing: false.
    const hiddenRefresh = refresher2.refreshNow(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(refresher2.isRefreshing()).toBe(true);
    visible = false;
    refresher2.onHomeHidden();
    refresher2.onHomeHidden();
    boundedGate.resolve?.();
    await hiddenRefresh;
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(refresher2.isRefreshing()).toBe(false);
    expect(updates.at(-1)?.refreshing).toBe(false);
    expect(pollTick).toBeNull();

    // Restoring Home visibility resets auto-poll budget and resumes updates; suspend clears polling, resume restarts it.
    visible = true;
    await refresher2.onHomeVisible();
    expect(pollTick).not.toBeNull();
    refresher2.suspend();
    expect(pollTick).toBeNull();
    refresher2.resume();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(pollTick).not.toBeNull();
    refresher2.stop();
  });

  it('re-checks terminal entries after RECENT_TERMINAL_RECHECK_MS, arms timer on onMeetingRecorded, and exposes becameActive/tokenChanged on syncSession', async () => {
    let clock = Date.parse('2026-12-16T10:00:00.000Z');
    const mem = makeMemoryIo();
    const store = createRecentMeetingsStore({ file: '/tmp/recheck-ttl.bin', box: makeFakeBox(true), io: mem.io, now: () => clock });
    const key = recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-a', userId: 'u1' })!;

    await store.record(key, {
      meetingId: ID_1,
      title: 'Finished meeting',
      recordedAtMs: clock - 30_000,
      lengthSeconds: 120,
      status: 'completed',
      tokenId: 'tok-1',
    });

    const fetched: string[] = [];
    let pollTick: (() => void) | null = null;
    let meetingsEnabled = false;
    let tokenId = 'tok-1';
    let serverReturns404 = false;

    const refresher = createRecentMeetingsRefresher({
      store,
      getSession: () => ({ key, apiUrl: BASE_URL, token: TOKEN, tokenId, meetingsEnabled }),
      isHomeVisible: () => true,
      now: () => clock,
      fetchStatus: async (_apiUrl, _token, meetingId) => {
        fetched.push(meetingId);
        if (serverReturns404) return { state: 'not_found' };
        return {
          state: 'found',
          meetingId,
          status: 'completed',
          keepVideo: false,
          liveNotes: false,
          hasAudio: true,
          hasVideo: false,
          lengthSeconds: 120,
        };
      },
      onUpdate: () => undefined,
      setInterval: (cb) => {
        pollTick = cb;
        return 9;
      },
      clearInterval: () => {
        pollTick = null;
      },
    });

    // Activating meetingsEnabled reports becameActive: true; changing tokenId reports tokenChanged: true.
    expect(refresher.syncSession()).toEqual({ becameActive: false, tokenChanged: false });
    meetingsEnabled = true;
    expect(refresher.syncSession()).toEqual({ becameActive: true, tokenChanged: false });
    tokenId = 'tok-2';
    expect(refresher.syncSession()).toEqual({ becameActive: false, tokenChanged: true });

    // Record ID_1 under tok-2 to match active token and verify TTL skip + re-check after RECENT_TERMINAL_RECHECK_MS.
    await store.record(key, {
      meetingId: ID_1,
      title: 'Finished meeting',
      recordedAtMs: clock - 30_000,
      lengthSeconds: 120,
      status: 'completed',
      tokenId: 'tok-2',
    });

    await refresher.onHomeOpened();
    expect(fetched).toEqual([ID_1]);

    // Rapid restore before RECENT_TERMINAL_RECHECK_MS skips re-querying terminal entry.
    await refresher.onHomeVisible();
    expect(fetched).toEqual([ID_1]);

    // Advancing clock past RECENT_TERMINAL_RECHECK_MS re-checks terminal entry and prunes it on 404.
    clock += RECENT_TERMINAL_RECHECK_MS + 1000;
    serverReturns404 = true;
    await refresher.onHomeVisible();
    expect(fetched).toEqual([ID_1, ID_1]);
    expect(await store.list(key)).toEqual([]);

    // onMeetingRecorded arms polling without sending any immediate placeholder request.
    refresher.onMeetingRecorded(key, ID_2);
    expect(pollTick).not.toBeNull();
    expect(fetched).toEqual([ID_1, ID_1]);

    refresher.stop();
  });

  it('prevents stale onHomeHidden store.list() from clearing a newer refresh while clearing pending UI state on back-to-back hides', async () => {
    const now = Date.parse('2026-12-16T10:00:00.000Z');
    const mem = makeMemoryIo();
    const baseStore = createRecentMeetingsStore({ file: '/tmp/hidden-race.bin', box: makeFakeBox(true), io: mem.io, now: () => now });
    const key = recentMeetingsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-a', userId: 'u1' })!;
    await baseStore.record(key, {
      meetingId: ID_1,
      title: 'Race item',
      recordedAtMs: now - 5_000,
      lengthSeconds: 60,
      status: 'uploaded',
      tokenId: 'tok-race',
    });

    const listGates: Array<() => void> = [];
    let holdList = false;
    const gatedStore: typeof baseStore = {
      ...baseStore,
      async list(accountKey) {
        const shouldHold = holdList;
        const res = await baseStore.list(accountKey);
        if (shouldHold) {
          await new Promise<void>((resolve) => {
            listGates.push(resolve);
          });
        }
        return res;
      },
    };

    const refreshingStates: boolean[] = [];
    const fetchGate: { resolve: (() => void) | null } = { resolve: null };
    const refresher = createRecentMeetingsRefresher({
      store: gatedStore,
      getSession: () => ({ key, apiUrl: BASE_URL, token: TOKEN, tokenId: 'tok-race', meetingsEnabled: true }),
      isHomeVisible: () => true,
      fetchStatus: async (_apiUrl, _token, meetingId, signal) => {
        await new Promise<void>((resolve) => {
          fetchGate.resolve = resolve;
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return {
          state: 'found',
          meetingId,
          status: 'processing',
          keepVideo: false,
          liveNotes: false,
          hasAudio: true,
          hasVideo: false,
          lengthSeconds: 60,
        };
      },
      onUpdate: (_k, _items, refreshing) => refreshingStates.push(refreshing),
    });

    const run1 = refresher.refreshNow(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(refreshingStates.at(-1)).toBe(true);

    // Pause store.list inside onHomeHidden, then start refreshNow(true) before hidden's list resolves.
    holdList = true;
    refresher.onHomeHidden();
    holdList = false;
    const run2 = refresher.refreshNow(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(refreshingStates.at(-1)).toBe(true);
    expect(listGates).toHaveLength(1);

    // Resolving the stale onHomeHidden store.list() MUST NOT push refreshing: false over active run2!
    listGates.shift()!();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(refreshingStates.at(-1)).toBe(true);

    // Finish run2 cleanly -> ends at false.
    fetchGate.resolve?.();
    await Promise.all([run1, run2]);
    expect(refreshingStates.at(-1)).toBe(false);

    refresher.stop();
  });
});

describe('Desktop Home recent-5 status badge rendering, refresh button, and M3 CSS compliance', () => {
  it('renders status badges (Đã tải lên, Đang xử lý, Sẵn sàng, Lỗi), tabular-nums details, and Home refresh wiring', () => {
    const nowMs = Date.parse('2026-12-16T10:00:00.000Z');
    const view = buildHomeViewState(describeTray(signedInModel), {
      recentRefreshing: true,
      recentMeetings: [
        { meetingId: ID_1, title: 'Meeting A', recordedAtMs: nowMs - 60_000, lengthSeconds: 120, status: 'processing' },
        { meetingId: ID_2, title: 'Meeting B', recordedAtMs: nowMs - 120_000, lengthSeconds: 240, status: 'completed' },
        { meetingId: ID_3, title: 'Meeting C', recordedAtMs: nowMs - 180_000, lengthSeconds: 30, status: 'error' },
      ],
    });
    expect(view.recentRefreshing).toBe(true);
    expect(view.recentMeetings.map((m) => m.status)).toEqual(['processing', 'completed', 'error']);

    const signedOutView = buildHomeViewState(describeTray({ ...signedInModel, auth: { kind: 'signed-out' } }), {
      recentRefreshing: true,
      recentMeetings: view.recentMeetings,
    });
    expect(signedOutView.recentRefreshing).toBe(false);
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
      setAttribute(name: string, value: string): void;
      getAttribute(name: string): string | null;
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
          getAttribute(name: string): string | null {
            return Object.hasOwn(el.attrs, name) ? el.attrs[name]! : null;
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

    const walk = (n: FakeEl): FakeEl[] => [n, ...n.children.flatMap(walk)];
    const recentSection = fakeDoc.createElement('section');
    const recentList = fakeDoc.createElement('ul');
    const recentRefreshBtn = fakeDoc.createElement('button');

    const apply = createHomeApplier(
      {
        dot: null,
        statusSection: null,
        statusList: fakeDoc.createElement('ul') as unknown as HTMLElement,
        primaryBox: fakeDoc.createElement('section') as unknown as HTMLElement,
        secondaryBox: fakeDoc.createElement('section') as unknown as HTMLElement,
        recentSection: recentSection as unknown as HTMLElement,
        recentList: recentList as unknown as HTMLElement,
        recentRefreshBtn: recentRefreshBtn as unknown as HTMLButtonElement,
      },
      { onAction: () => undefined },
      fakeDoc as unknown as Pick<Document, 'createElement' | 'activeElement'>,
    );

    apply(view);
    // Uses aria-disabled instead of native disabled so focus remains intact during refreshes.
    expect(recentRefreshBtn.disabled).toBe(false);
    expect(recentRefreshBtn.attrs['aria-disabled']).toBe('true');
    expect(recentRefreshBtn.attrs['aria-label']).toBe('Đang kiểm tra trạng thái cuộc họp vừa ghi');
    expect(recentRefreshBtn.textContent).toBe('Đang kiểm tra...');

    const badges = walk(recentList).filter((n) => n.className.includes('home-recent-badge'));
    expect(badges.map((b) => ({ text: b.textContent, tone: b.dataset.tone, status: b.dataset.status }))).toEqual([
      { text: 'Đang xử lý', tone: 'info', status: 'processing' },
      { text: 'Sẵn sàng', tone: 'ok', status: 'completed' },
      { text: 'Lỗi', tone: 'danger', status: 'error' },
    ]);

    const firstRow = recentList.children[0]!;
    const openBtn = firstRow.children.find((c) => c.tagName === 'BUTTON')!;
    openBtn.focus();
    apply({ ...view, recentRefreshing: false });
    expect(recentRefreshBtn.attrs['aria-disabled']).toBe('false');
    expect(recentRefreshBtn.attrs['aria-label']).toBe('Làm mới trạng thái cuộc họp vừa ghi');
    expect(recentRefreshBtn.textContent).toBe('Làm mới');
    // Toggling recentRefreshing must preserve DOM identity and focus on recent items.
    expect(recentList.children[0]).toBe(firstRow);
    expect(fakeDoc.activeElement).toBe(openBtn);

    const homeHtml = readFileSync(fileURLToPath(new URL('../src/capture/ui/home.html', import.meta.url)), 'utf8');
    const css = readFileSync(fileURLToPath(new URL('../src/capture/ui/styles.css', import.meta.url)), 'utf8');
    const preloadSrc = readFileSync(fileURLToPath(new URL('../src/capture/preload.cjs', import.meta.url)), 'utf8');
    const mainSrc = readFileSync(fileURLToPath(new URL('../src/main.ts', import.meta.url)), 'utf8');

    expect(homeHtml).toContain('id="home-recent-refresh"');
    expect(css).toContain('.home-recent-badge');
    expect(css).toContain(".home-perm-badge[data-tone='info']");
    expect(css).toContain(".home-perm-badge[data-tone='danger']");
    expect(css).toContain('ludy-processing-pulse');
    expect(css).toContain('.home-inline-btn[aria-disabled=\'true\']');
    expect(css).toContain('.segmented-radios');
    expect(preloadSrc).toContain("homeRefreshRecent: () => ipcRenderer.invoke('desktop:home-refresh-recent')");
    expect(mainSrc).toContain("ipcMain.handle('desktop:home-refresh-recent'");
    // expect(mainSrc).toContain('homeWindow.isVisible() && !homeWindow.isMinimized()');
    // expect(mainSrc).toContain("win.on('minimize'");
    // expect(mainSrc).toContain("win.on('restore'");
    expect(mainSrc).toContain('tokenIdForToken');
    expect(mainSrc).toContain('if (homeRecentRefreshing) {');
  });

  it('guards home-recent-refresh aria-disabled clicks and ignores stale homeInit after pushed state', async () => {
    interface BootEl {
      tagName: string;
      type: string;
      disabled: boolean;
      className: string;
      dataset: Record<string, string | undefined>;
      attrs: Record<string, string>;
      children: BootEl[];
      listeners: Record<string, Array<() => void>>;
      hidden: boolean;
      textContent: string;
      setAttribute(name: string, value: string): void;
      getAttribute(name: string): string | null;
      removeAttribute(name: string): void;
      classList: { toggle(name: string, force?: boolean): void };
      appendChild(child: BootEl): BootEl;
      contains(node: unknown): boolean;
      addEventListener(event: string, fn: () => void): void;
      focus(): void;
    }

    const createEl = (tag = 'DIV'): BootEl => {
      let text = '';
      const el: BootEl = {
        tagName: tag,
        type: '',
        disabled: false,
        className: '',
        dataset: {},
        attrs: {},
        children: [],
        listeners: {},
        hidden: false,
        get textContent() {
          return text;
        },
        set textContent(v: string) {
          text = v;
          if (v === '') el.children = [];
        },
        setAttribute(name, value) {
          el.attrs[name] = value;
        },
        getAttribute(name) {
          return Object.hasOwn(el.attrs, name) ? el.attrs[name]! : null;
        },
        removeAttribute(name) {
          delete el.attrs[name];
        },
        classList: {
          toggle(name, force) {
            if (name === 'hidden') el.hidden = Boolean(force);
          },
        },
        appendChild(child) {
          el.children.push(child);
          return child;
        },
        contains(node) {
          return el === node || el.children.some((c) => c.contains(node));
        },
        addEventListener(event, fn) {
          (el.listeners[event] ??= []).push(fn);
        },
        focus() {},
      };
      return el;
    };

    const byId = new Map<string, BootEl>([
      ['home-heading', createEl('H1')],
      ['home-dot', createEl('SPAN')],
      ['home-status', createEl('SECTION')],
      ['home-status-list', createEl('UL')],
      ['home-primary-actions', createEl('SECTION')],
      ['home-secondary-actions', createEl('SECTION')],
      ['home-recent', createEl('SECTION')],
      ['home-recent-list', createEl('UL')],
      ['home-recent-refresh', createEl('BUTTON')],
    ]);

    const nowMs = Date.parse('2026-12-16T10:00:00.000Z');
    const pushedState = buildHomeViewState(describeTray(signedInModel), {
      recentRefreshing: true,
      recentMeetings: [{ meetingId: ID_1, title: 'Fresher Pushed', recordedAtMs: nowMs - 10_000, lengthSeconds: 60, status: 'processing' }],
    });
    const staleInitState = buildHomeViewState(describeTray(signedInModel), {
      recentRefreshing: false,
      recentMeetings: [{ meetingId: ID_2, title: 'Stale Init', recordedAtMs: nowMs - 20_000, lengthSeconds: 60, status: 'uploaded' }],
    });

    let refreshCalls = 0;
    const initGate: { resolve: ((s: typeof staleInitState) => void) | null } = { resolve: null };
    const stateRef: { push: ((s: typeof pushedState) => void) | null } = { push: null };

    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = {
        activeElement: null,
        readyState: 'loading',
        getElementById: (id: string) => byId.get(id) ?? null,
        createElement: (tag: string) => createEl(tag.toUpperCase()),
        addEventListener: () => undefined,
      };
      g.window = {
        ludyDesktopBridge: {
          homeInit: () =>
            new Promise<typeof staleInitState>((resolve) => {
              initGate.resolve = resolve;
            }),
          homeAction: async () => true,
          homeRefreshAgenda: async () => [],
          homeRefreshRecent: async () => {
            refreshCalls += 1;
            return [];
          },
          homeRecordEvent: async () => true,
          homeOpenRecentMeeting: async () => true,
          homeRefreshPermissions: async () => null,
          homeRequestMacMic: async () => true,
          homeOpenMacSettings: async () => true,
          onHomeState: (cb: (s: typeof pushedState) => void) => {
            stateRef.push = cb;
            return () => undefined;
          },
        },
      };

      bootHomeUi();
      // Pushed state arrives before homeInit resolves -> sets aria-disabled="true" and renders ID_1.
      stateRef.push?.(pushedState);
      initGate.resolve?.(staleInitState);
      await new Promise((resolve) => setTimeout(resolve, 10));

      const refreshBtn = byId.get('home-recent-refresh')!;
      const recentList = byId.get('home-recent-list')!;
      expect(refreshBtn.getAttribute('aria-disabled')).toBe('true');
      // Stale homeInit must NOT clobber pushedState.
      expect(recentList.children[0]?.children[0]?.children[0]?.textContent).toBe('Fresher Pushed');

      // Clicking while aria-disabled="true" is ignored by click guard.
      refreshBtn.listeners.click?.[0]?.();
      expect(refreshCalls).toBe(0);

      // Once state clears recentRefreshing, click triggers bridge.homeRefreshRecent.
      stateRef.push?.({ ...pushedState, recentRefreshing: false });
      expect(refreshBtn.getAttribute('aria-disabled')).toBe('false');
      refreshBtn.listeners.click?.[0]?.();
      expect(refreshCalls).toBe(1);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });
});
