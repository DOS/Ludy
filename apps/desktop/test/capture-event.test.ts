// SPDX-License-Identifier: AGPL-3.0-only
// ADR-0055 section 3.1 item 3 (#5830), desktop half: the start window asks about at most one near calendar event, attaches an
// event only after the person's choice, handles CAPTURE_EVENT_NOT_NEAR, and the pill can take the event off a running capture.
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  createCaptureController,
  EVENT_NOT_NEAR_MESSAGE,
  pillWindowBounds,
  pillWindowHeight,
  type CaptureDraft,
  type CaptureSessionInfo,
  type ConsentWindowViewState,
  type PillViewState,
} from '../src/capture/controller.ts';
import { createDiskRecordingStore } from '../src/capture/live-sender.ts';
import { testBox } from './support/recording-box.ts';
import { RECORDING_NOTICE } from '../src/capture/consent.ts';
import { bootConsentUi, type ConsentViewState } from '../src/capture/ui/consent-ui.ts';
import { bootPillUi, PILL_DETACHED_TEXT, PILL_DETACH_FAILED_TEXT, type PillViewPayload } from '../src/capture/ui/pill-ui.ts';
import type { FetchLike } from '../src/exchange.ts';
import { DesktopApiError, detachCaptureEvent, fetchCaptureSuggest, readCaptureSuggestion } from '../src/server-api.ts';

const TOKEN = `crx_${'e'.repeat(43)}`;
const URL_BASE = 'https://ludy.example.vn';
const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const EVENT_A = { id: 'ev-a', title: 'Họp giao ban', startsAt: '2026-12-02T09:00:00.000Z', endsAt: '2026-12-02T10:00:00.000Z', joinHost: 'meet.google.com' };
const EVENT_B = { id: 'ev-b', title: 'Gặp khách hàng', startsAt: '2026-12-02T09:10:00.000Z', endsAt: '2026-12-02T09:40:00.000Z', joinHost: null };

function makeSession(): CaptureSessionInfo {
  return { ludyUrl: URL_BASE, token: TOKEN, uploads: 'direct', meetingsEnabled: true, agendaEnabled: true };
}

function makeDraft(overrides: Partial<CaptureDraft> = {}): CaptureDraft {
  return {
    title: 'Giao ban tuần',
    consentMethod: 'told_at_start',
    consentAgreed: true,
    noticeLanguage: 'vi',
    liveNotes: false,
    source: 'microphone',
    ...overrides,
  };
}

describe('readCaptureSuggestion (server answer parsing)', () => {
  it('accepts a valid answer, bare or in the json envelope, and caps title and host length', () => {
    const body = { enabled: true, events: [{ ...EVENT_A, title: 'x'.repeat(500), joinHost: 'h'.repeat(500) }, EVENT_B], suggestedId: 'ev-b' };
    for (const raw of [body, { json: body }]) {
      const out = readCaptureSuggestion(raw);
      expect(out?.enabled).toBe(true);
      expect(out?.events.map((e) => e.id)).toEqual(['ev-a', 'ev-b']);
      expect(out?.events[0]?.title).toHaveLength(200);
      expect(out?.events[0]?.joinHost).toHaveLength(100);
      expect(out?.events[1]?.joinHost).toBeNull();
      expect(out?.suggestedId).toBe('ev-b');
    }
    expect(readCaptureSuggestion({ json: { enabled: false, events: [], suggestedId: null } })).toEqual({ enabled: false, events: [], suggestedId: null });
  });

  it('returns null for a malformed answer', () => {
    expect(readCaptureSuggestion(null)).toBeNull();
    expect(readCaptureSuggestion('x')).toBeNull();
    expect(readCaptureSuggestion({ json: { events: [], suggestedId: null } })).toBeNull();
    expect(readCaptureSuggestion({ json: { enabled: 'yes', events: [], suggestedId: null } })).toBeNull();
    expect(readCaptureSuggestion({ json: { enabled: true, events: 'none', suggestedId: null } })).toBeNull();
    expect(readCaptureSuggestion({ json: { enabled: true, events: [EVENT_A], suggestedId: 7 } })).toBeNull();
    // A bad shape inside an event spoils the whole answer.
    const { id: _id, ...noId } = EVENT_A;
    expect(readCaptureSuggestion({ json: { enabled: true, events: [noId], suggestedId: null } })).toBeNull();
    expect(readCaptureSuggestion({ json: { enabled: true, events: [{ ...EVENT_A, id: '' }], suggestedId: null } })).toBeNull();
    expect(readCaptureSuggestion({ json: { enabled: true, events: [{ ...EVENT_A, id: 'i'.repeat(65) }], suggestedId: null } })).toBeNull();
    expect(readCaptureSuggestion({ json: { enabled: true, events: [{ ...EVENT_A, id: 42 }], suggestedId: null } })).toBeNull();
    expect(readCaptureSuggestion({ json: { enabled: true, events: [{ ...EVENT_A, startsAt: 'not a date' }], suggestedId: null } })).toBeNull();
    expect(readCaptureSuggestion({ json: { enabled: true, events: [{ ...EVENT_A, joinHost: 5 }], suggestedId: null } })).toBeNull();
    expect(readCaptureSuggestion({ json: { enabled: true, events: [null], suggestedId: null } })).toBeNull();
  });

  it('refuses more than 5 events and accepts exactly 5', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ ...EVENT_A, id: `ev-${i}` }));
    expect(readCaptureSuggestion({ json: { enabled: true, events: many(6), suggestedId: null } })).toBeNull();
    expect(readCaptureSuggestion({ json: { enabled: true, events: many(5), suggestedId: null } })?.events).toHaveLength(5);
  });

  it('keeps a suggestion only when it names a listed event', () => {
    expect(readCaptureSuggestion({ json: { enabled: true, events: [EVENT_A], suggestedId: 'ev-zzz' } })?.suggestedId).toBeNull();
    expect(readCaptureSuggestion({ json: { enabled: true, events: [EVENT_A] } })?.suggestedId).toBeNull();
    expect(readCaptureSuggestion({ json: { enabled: true, events: [EVENT_A], suggestedId: 'ev-a' } })?.suggestedId).toBe('ev-a');
  });
});

describe('fetchCaptureSuggest and detachCaptureEvent (HTTP calls)', () => {
  it('posts an empty body with the bearer token to captureSuggest and parses the answer', async () => {
    const seen: Array<{ url: string; init: RequestInit | undefined }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      seen.push({ url: String(url), init });
      return json(200, { json: { enabled: true, events: [EVENT_A], suggestedId: 'ev-a' } });
    };
    const out = await fetchCaptureSuggest(fetchImpl, URL_BASE, TOKEN);
    expect(out?.suggestedId).toBe('ev-a');
    expect(seen[0]?.url).toBe(`${URL_BASE}/api/rpc/meetings/captureSuggest`);
    expect(seen[0]?.init?.method).toBe('POST');
    const headers = (seen[0]?.init?.headers ?? {}) as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(String(seen[0]?.init?.body))).toEqual({ json: {} });
  });

  it('returns null for a malformed answer and throws a DesktopApiError on an HTTP failure', async () => {
    expect(await fetchCaptureSuggest(async () => json(200, { json: { enabled: true } }), URL_BASE, TOKEN)).toBeNull();
    await expect(fetchCaptureSuggest(async () => json(403, { code: 'FORBIDDEN', message: 'no' }), URL_BASE, TOKEN)).rejects.toBeInstanceOf(DesktopApiError);
  });

  it('detach sends only the meeting id and reads the detached flag', async () => {
    const bodies: unknown[] = [];
    const urls: string[] = [];
    const fetchImpl = (detached: boolean): FetchLike => async (url, init) => {
      urls.push(String(url));
      bodies.push(JSON.parse(String(init?.body)));
      return json(200, { json: { meetingId: 'mtg-1', detached } });
    };
    expect(await detachCaptureEvent(fetchImpl(true), URL_BASE, TOKEN, { meetingId: 'mtg-1' })).toBe(true);
    // Nothing left to take off (ended or already detached) is the same end state.
    expect(await detachCaptureEvent(fetchImpl(false), URL_BASE, TOKEN, { meetingId: 'mtg-1' })).toBe(true);
    expect(await detachCaptureEvent(async () => json(200, { json: {} }), URL_BASE, TOKEN, { meetingId: 'mtg-1' })).toBe(false);
    expect(urls[0]).toBe(`${URL_BASE}/api/rpc/meetings/captureDetachEvent`);
    expect(bodies[0]).toEqual({ json: { meetingId: 'mtg-1' } });
    await expect(detachCaptureEvent(async () => json(500, { code: 'INTERNAL_ERROR', message: 'boom' }), URL_BASE, TOKEN, { meetingId: 'mtg-1' })).rejects.toBeInstanceOf(
      DesktopApiError,
    );
  });
});

interface Harness {
  controller: ReturnType<typeof createCaptureController>;
  requests: Array<{ url: string; body: unknown }>;
  consentViews: ConsentWindowViewState[];
  pillsShown: PillViewState[];
  pillsUpdated: PillViewState[];
  counters: { captureStarts: number; captureStops: number };
  setDetach(mode: 'ok' | 'false' | 'http500' | 'throw'): void;
  setCreate(mode: 'ok' | 'not-near'): void;
  setSuggestion(events: unknown[], suggestedId: string | null): void;
  cleanup(): Promise<void>;
}

async function makeHarness(): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'ludy-event-'));
  const requests: Array<{ url: string; body: unknown }> = [];
  const consentViews: ConsentWindowViewState[] = [];
  const pillsShown: PillViewState[] = [];
  const pillsUpdated: PillViewState[] = [];
  const counters = { captureStarts: 0, captureStops: 0 };
  let detachMode: 'ok' | 'false' | 'http500' | 'throw' = 'ok';
  let createMode: 'ok' | 'not-near' = 'ok';
  let suggestion: { events: unknown[]; suggestedId: string | null } = { events: [EVENT_A], suggestedId: 'ev-a' };

  const fetchImpl: FetchLike = async (url, init) => {
    const u = String(url);
    requests.push({ url: u, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (u.endsWith('/api/rpc/meetings/captureSuggest')) return json(200, { json: { enabled: true, ...suggestion } });
    if (u.endsWith('/api/rpc/meetings/create')) {
      if (createMode === 'not-near') return json(422, { code: 'CAPTURE_EVENT_NOT_NEAR', message: 'Event is not near' });
      return json(200, { json: { meetingId: 'mtg-ev' } });
    }
    if (u.endsWith('/api/rpc/meetings/captureDetachEvent')) {
      if (detachMode === 'throw') throw new Error('network down');
      if (detachMode === 'http500') return json(500, { code: 'INTERNAL_ERROR', message: 'boom' });
      return json(200, { json: { meetingId: 'mtg-ev', detached: detachMode === 'ok' } });
    }
    return json(200, { json: { open: true } });
  };

  const controller = createCaptureController({
    capture: {
      async start() {
        counters.captureStarts += 1;
      },
      async stop() {
        counters.captureStops += 1;
      },
      pieces: (async function* () {})(),
    },
    recordingStore: createDiskRecordingStore(root, testBox()),
    fetch: fetchImpl,
    listWindows: async () => [],
    getSession: () => makeSession(),
    onTrayState: () => undefined,
    setInterval: () => 0,
    clearInterval: () => undefined,
    ui: {
      updateConsentState: (s) => consentViews.push(s),
      showPill: (p) => pillsShown.push(p),
      updatePill: (p) => pillsUpdated.push(p),
      hidePill: () => undefined,
      closeConsent: () => undefined,
    },
  });

  return {
    controller,
    requests,
    consentViews,
    pillsShown,
    pillsUpdated,
    counters,
    setDetach: (m) => {
      detachMode = m;
    },
    setCreate: (m) => {
      createMode = m;
    },
    setSuggestion: (events, suggestedId) => {
      suggestion = { events, suggestedId };
    },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

const createBody = (h: Harness): { json: Record<string, unknown> } | undefined =>
  h.requests.find((r) => r.url.endsWith('/api/rpc/meetings/create'))?.body as { json: Record<string, unknown> } | undefined;

describe('capture controller: suggestion, attach only on choice, event refused, detach', () => {
  it('loads the suggestion when the window opens and does not attach it by itself', async () => {
    const h = await makeHarness();
    try {
      const view = await h.controller.openConsent();
      expect(view.agendaEvents.map((e) => e.id)).toEqual(['ev-a']);
      expect(view.suggestedEventId).toBe('ev-a');
      expect(view.clearEventSelection).toBe(false);
      expect(h.requests.filter((r) => r.url.endsWith('/captureSuggest'))).toHaveLength(1);

      // The window sends no agendaId (nothing chosen): the suggestion is not sent for it.
      const started = await h.controller.startCapture(makeDraft());
      expect(started).toEqual({ ok: true, meetingId: 'mtg-ev' });
      expect(createBody(h)?.json).not.toHaveProperty('capture');
      expect(h.pillsShown[0]).toMatchObject({ eventTitle: null, eventDetached: false });
      expect(await h.controller.detachEvent()).toEqual({ ok: false });
      expect(h.requests.some((r) => r.url.endsWith('/captureDetachEvent'))).toBe(false);
      await h.controller.stopCapture('user');
    } finally {
      await h.cleanup();
    }
  });

  it('keeps no suggestion when the server names an id outside the listed events', async () => {
    const h = await makeHarness();
    try {
      h.setSuggestion([EVENT_A, EVENT_B], 'ev-unknown');
      const view = await h.controller.openConsent();
      expect(view.agendaEvents).toHaveLength(2);
      expect(view.suggestedEventId).toBeNull();
    } finally {
      await h.cleanup();
    }
  });

  it('sends agendaId after the person chose or confirmed it, and the pill shows that event', async () => {
    const h = await makeHarness();
    try {
      await h.controller.openConsent();
      const started = await h.controller.startCapture(makeDraft({ agendaId: 'ev-a' }));
      expect(started.ok).toBe(true);
      expect(createBody(h)?.json.capture).toEqual({ agendaId: 'ev-a' });
      expect(h.pillsShown[0]).toMatchObject({ meetingId: 'mtg-ev', eventTitle: 'Họp giao ban', eventDetached: false });
      await h.controller.stopCapture('user');
    } finally {
      await h.cleanup();
    }
  });

  it('on CAPTURE_EVENT_NOT_NEAR creates no meeting, shows the message, refreshes the events and clears the selection', async () => {
    const h = await makeHarness();
    try {
      await h.controller.openConsent();
      h.setCreate('not-near');
      h.setSuggestion([EVENT_B], null);
      const res = await h.controller.startCapture(makeDraft({ agendaId: 'ev-a' }));
      expect(res).toEqual({ ok: false, error: EVENT_NOT_NEAR_MESSAGE });
      expect(EVENT_NOT_NEAR_MESSAGE).toBe('Sự kiện lịch này không còn gần giờ họp. Hãy chọn lại hoặc bỏ chọn sự kiện.');
      const last = h.consentViews.at(-1);
      expect(last).toMatchObject({ busy: false, error: EVENT_NOT_NEAR_MESSAGE, clearEventSelection: true, suggestedEventId: null });
      expect(last?.agendaEvents.map((e) => e.id)).toEqual(['ev-b']);
      expect(h.requests.filter((r) => r.url.endsWith('/captureSuggest'))).toHaveLength(2);
      expect(h.pillsShown).toHaveLength(0);
      expect(h.counters.captureStarts).toBe(0);
      expect(h.counters.captureStops).toBe(h.counters.captureStarts);
      expect(h.controller.phase()).toBe('consent');
      expect(h.controller.activeMeetingId()).toBeNull();
      expect(h.requests.some((r) => r.url.endsWith('/captureHeartbeat'))).toBe(false);

      // The next start (event dropped) goes through and sends no capture key.
      h.setCreate('ok');
      const again = await h.controller.startCapture(makeDraft());
      expect(again.ok).toBe(true);
      await h.controller.stopCapture('user');
    } finally {
      await h.cleanup();
    }
  });

  it('detach sends only the meeting id and the pill state flips; the capture keeps recording', async () => {
    const h = await makeHarness();
    try {
      await h.controller.openConsent();
      await h.controller.startCapture(makeDraft({ agendaId: 'ev-a' }));
      const res = await h.controller.detachEvent();
      expect(res).toEqual({ ok: true });
      const call = h.requests.find((r) => r.url.endsWith('/captureDetachEvent'));
      expect(call?.body).toEqual({ json: { meetingId: 'mtg-ev' } });
      expect(h.pillsUpdated.at(-1)).toMatchObject({ eventTitle: 'Họp giao ban', eventDetached: true });
      expect(h.controller.phase()).toBe('recording');
      expect(h.counters.captureStops).toBe(0);
      // A second press does not call the server again.
      expect(await h.controller.detachEvent()).toEqual({ ok: true });
      expect(h.requests.filter((r) => r.url.endsWith('/captureDetachEvent'))).toHaveLength(1);
      await h.controller.stopCapture('user');
    } finally {
      await h.cleanup();
    }
  });

  it('detach failure (HTTP error or network error) leaves the pill unchanged and keeps recording; nothing left to detach counts as done', async () => {
    const h = await makeHarness();
    try {
      await h.controller.openConsent();
      await h.controller.startCapture(makeDraft({ agendaId: 'ev-a' }));
      for (const mode of ['http500', 'throw'] as const) {
        h.setDetach(mode);
        expect(await h.controller.detachEvent()).toEqual({ ok: false });
      }
      expect(h.pillsUpdated.some((p) => p.eventDetached)).toBe(false);
      expect(h.controller.phase()).toBe('recording');
      // A later retry can still succeed; so does one with nothing left to take off.
      h.setDetach('false');
      expect(await h.controller.detachEvent()).toEqual({ ok: true });
      await h.controller.stopCapture('user');
    } finally {
      await h.cleanup();
    }
  });

  it('sizes and positions the pill window in top-right workArea with 64px warning allowance and clamping', () => {
    expect(pillWindowHeight({ warning: null, eventTitle: null })).toBe(68);
    expect(pillWindowHeight({ warning: 'x', eventTitle: null })).toBe(132);
    expect(pillWindowHeight({ warning: null, eventTitle: 'Họp' })).toBeGreaterThanOrEqual(68 + 44);
    expect(pillWindowHeight({ warning: 'x', eventTitle: 'Họp' })).toBeGreaterThan(pillWindowHeight({ warning: null, eventTitle: 'Họp' }));

    expect(pillWindowBounds({ x: 0, y: 25, width: 1920, height: 1055 }, { warning: null, eventTitle: null })).toEqual({
      x: 1920 - 360 - 16,
      y: 25 + 16,
      width: 360,
      height: 68,
    });
    expect(pillWindowBounds({ x: 100, y: 50, width: 300, height: 100 }, { warning: 'warn', eventTitle: 'Họp' })).toEqual({
      x: 100,
      y: 50,
      width: 300,
      height: 100,
    });
  });

  it('wires the detach channel in the preload bridge and the main process behind the pill sender check', () => {
    const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
    expect(read('../src/capture/preload.cjs')).toContain("pillDetachEvent: () => ipcRenderer.invoke('desktop-capture:pill-detach-event')");
    expect(read('../src/main.ts')).toContain("ipcMain.handle('desktop-capture:pill-detach-event', (ev) => (isPillSender(ev)");
  });
});

// Minimal fake DOM for the window scripts: elements with classList, text, listeners and (for the drop-down) options.
type Listener = (ev: { preventDefault(): void; key?: string }) => void;
interface FakeOption {
  value: string;
  textContent: string;
  dataset: Record<string, string>;
}
function makeEl() {
  const listeners = new Map<string, Listener[]>();
  const classes = new Set<string>();
  const children: FakeOption[] = [];
  let curValue = '';
  const el = {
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
    appendChild(opt: FakeOption) {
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
    addEventListener(type: string, cb: Listener) {
      const list = listeners.get(type) ?? [];
      list.push(cb);
      listeners.set(type, list);
    },
    dispatch(type: string) {
      for (const cb of listeners.get(type) ?? []) cb({ preventDefault() {} });
    },
    hidden: () => classes.has('hidden'),
  };
  return el;
}
type FakeEl = ReturnType<typeof makeEl>;

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 10));
}

const CONSENT_IDS = [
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

function baseConsentState(overrides: Partial<ConsentViewState>): ConsentViewState {
  return {
    busy: false,
    error: null,
    systemFallbackRequired: false,
    windows: [],
    agendaEnabled: true,
    agendaEvents: [EVENT_A],
    suggestedEventId: null,
    clearEventSelection: false,
    noticeVersion: RECORDING_NOTICE.version,
    noticeText: RECORDING_NOTICE.text,
    ...overrides,
  };
}

async function withConsentWindow(
  initial: ConsentViewState,
  run: (ctx: {
    byId: Map<string, FakeEl>;
    submitted: Array<Record<string, unknown>>;
    pushState(state: ConsentViewState): void;
    refreshAnswer: { events: ConsentViewState['agendaEvents']; suggestedId: string | null };
  }) => Promise<void>,
): Promise<void> {
  const byId = new Map<string, FakeEl>();
  for (const id of CONSENT_IDS) byId.set(id, makeEl());
  byId.get('window-select')!.value = 'mic-only';
  const submitted: Array<Record<string, unknown>> = [];
  let stateCb: ((s: ConsentViewState) => void) | null = null;
  const refreshAnswer = { events: initial.agendaEvents, suggestedId: initial.suggestedEventId ?? null };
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
        consentRefreshAgenda: async () => refreshAnswer,
        consentCopyNotice: async () => undefined,
        consentStart: async (draft: Record<string, unknown>) => {
          submitted.push(draft);
          return { ok: true };
        },
        consentCancel: async () => undefined,
        onConsentState: (cb: (s: ConsentViewState) => void) => {
          stateCb = cb;
          return () => undefined;
        },
      },
      addEventListener: () => undefined,
    };
    bootConsentUi();
    await flush();
    await run({ byId, submitted, pushState: (s) => stateCb?.(s), refreshAnswer });
  } finally {
    g.window = prevWindow;
    g.document = prevDocument;
  }
}

const submitForm = (byId: Map<string, FakeEl>) => {
  byId.get('consent-method')!.value = 'told_at_start';
  byId.get('consent-agreed')!.checked = true;
  byId.get('consent-form')!.dispatch('submit');
};

describe('start window: the question about the suggested event', () => {
  it('stays on "no event" by default and sends no agendaId even with a suggestion shown', async () => {
    await withConsentWindow(baseConsentState({ suggestedEventId: 'ev-a' }), async ({ byId, submitted }) => {
      const select = byId.get('agenda-select')!;
      expect(select.options.map((o) => o.textContent)[0]).toBe('Không chọn sự kiện lịch');
      expect(select.value).toBe('');
      expect(byId.get('suggest-box')!.hidden()).toBe(false);
      expect(byId.get('suggest-title')!.textContent).toBe('Họp giao ban');
      expect(byId.get('suggest-detail')!.textContent).toContain('meet.google.com');
      expect(byId.get('suggest-detail')!.textContent).toContain(' đến ');
      expect(byId.get('agenda-hint')!.hidden()).toBe(true);
      (byId.get('title-input') as unknown as { value: string }).value = 'Họp nhóm';
      submitForm(byId);
      expect(submitted).toHaveLength(1);
      expect('agendaId' in submitted[0]!).toBe(false);
    });
  });

  it('"Đúng, dùng sự kiện này" selects the event, fills an empty title, hides the question and sends agendaId', async () => {
    await withConsentWindow(baseConsentState({ suggestedEventId: 'ev-a' }), async ({ byId, submitted }) => {
      byId.get('suggest-yes')!.dispatch('click');
      const select = byId.get('agenda-select')!;
      expect(select.selectedOptions[0]?.dataset.agendaId).toBe('ev-a');
      expect((byId.get('title-input') as unknown as { value: string }).value).toBe('Họp giao ban');
      expect(byId.get('suggest-box')!.hidden()).toBe(true);
      expect(byId.get('agenda-hint')!.hidden()).toBe(true);
      submitForm(byId);
      expect(submitted[0]?.agendaId).toBe('ev-a');
    });
  });

  it('keeps a title the person already typed when confirming', async () => {
    await withConsentWindow(baseConsentState({ suggestedEventId: 'ev-a' }), async ({ byId }) => {
      (byId.get('title-input') as unknown as { value: string }).value = 'Tên của tôi';
      byId.get('suggest-yes')!.dispatch('click');
      expect((byId.get('title-input') as unknown as { value: string }).value).toBe('Tên của tôi');
    });
  });

  it('"Không phải" hides the question, leaves the drop-down on none and sends no agendaId', async () => {
    await withConsentWindow(baseConsentState({ suggestedEventId: 'ev-a' }), async ({ byId, submitted, pushState }) => {
      byId.get('suggest-no')!.dispatch('click');
      expect(byId.get('suggest-box')!.hidden()).toBe(true);
      expect(byId.get('agenda-select')!.value).toBe('');
      // The question does not come back for the same event when the window state refreshes.
      pushState(baseConsentState({ suggestedEventId: 'ev-a', busy: true }));
      expect(byId.get('suggest-box')!.hidden()).toBe(true);
      expect(byId.get('agenda-hint')!.hidden()).toBe(false);
      pushState(baseConsentState({ suggestedEventId: 'ev-a', busy: false }));
      (byId.get('title-input') as unknown as { value: string }).value = 'Họp';
      submitForm(byId);
      expect('agendaId' in submitted[0]!).toBe(false);
    });
  });

  it('does not ask when the person already picked an event in the drop-down', async () => {
    await withConsentWindow(baseConsentState({ agendaEvents: [EVENT_A, EVENT_B], suggestedEventId: 'ev-b' }), async ({ byId, submitted }) => {
      expect(byId.get('suggest-box')!.hidden()).toBe(false);
      const select = byId.get('agenda-select')!;
      select.value = '0';
      select.dispatch('change');
      expect(byId.get('suggest-box')!.hidden()).toBe(true);
      submitForm(byId);
      expect(submitted[0]?.agendaId).toBe('ev-a');
    });
  });

  it('shows no question with several events and none suggested, only the hint; shows nothing with no events', async () => {
    await withConsentWindow(baseConsentState({ agendaEvents: [EVENT_A, EVENT_B], suggestedEventId: null }), async ({ byId }) => {
      expect(byId.get('suggest-box')!.hidden()).toBe(true);
      expect(byId.get('agenda-hint')!.hidden()).toBe(false);
    });
    await withConsentWindow(baseConsentState({ agendaEvents: [], suggestedEventId: null }), async ({ byId }) => {
      expect(byId.get('suggest-box')!.hidden()).toBe(true);
      expect(byId.get('agenda-hint')!.hidden()).toBe(true);
    });
  });

  it('keeps the pick across a refresh by event id and drops the selection when the server asks to clear it', async () => {
    await withConsentWindow(baseConsentState({ agendaEvents: [EVENT_A, EVENT_B] }), async ({ byId, submitted, pushState }) => {
      const select = byId.get('agenda-select')!;
      select.value = '1';
      select.dispatch('change');
      // The list changed: ev-b is now first, so its position moved but the pick follows the id.
      pushState(baseConsentState({ agendaEvents: [EVENT_B, EVENT_A] }));
      expect(select.selectedOptions[0]?.dataset.agendaId).toBe('ev-b');
      // The server refused the event: back to none, no agendaId on the next start.
      pushState(baseConsentState({ agendaEvents: [EVENT_B], error: EVENT_NOT_NEAR_MESSAGE, clearEventSelection: true }));
      expect(select.value).toBe('');
      expect(byId.get('error-box')!.textContent).toBe(EVENT_NOT_NEAR_MESSAGE);
      (byId.get('title-input') as unknown as { value: string }).value = 'Họp';
      submitForm(byId);
      expect('agendaId' in submitted[0]!).toBe(false);
    });
  });

  it('the refresh button reloads events and the suggestion', async () => {
    await withConsentWindow(baseConsentState({ agendaEvents: [], suggestedEventId: null }), async ({ byId, refreshAnswer }) => {
      refreshAnswer.events = [EVENT_A];
      refreshAnswer.suggestedId = 'ev-a';
      byId.get('refresh-btn')!.dispatch('click');
      await flush();
      expect(byId.get('suggest-box')!.hidden()).toBe(false);
      expect(byId.get('agenda-select')!.options).toHaveLength(2);
    });
  });
});

describe('recording pill: event row and detach button', () => {
  async function withPill(
    initial: PillViewPayload | null,
    detach: () => Promise<{ ok: boolean }>,
    run: (ctx: { byId: Map<string, FakeEl>; push(state: PillViewPayload): void; detachCalls: () => number }) => Promise<void>,
  ): Promise<void> {
    const byId = new Map<string, FakeEl>();
    for (const id of ['pill-title', 'pill-clock', 'pill-warning', 'pill-stop', 'pill-event', 'pill-event-title', 'pill-detach', 'pill-detach-status']) {
      byId.set(id, makeEl());
    }
    let updateCb: ((s: PillViewPayload) => void) | null = null;
    let calls = 0;
    const g = globalThis as Record<string, unknown>;
    const prevWindow = g.window;
    const prevDocument = g.document;
    try {
      g.document = { getElementById: (id: string) => byId.get(id) ?? null };
      g.window = {
        ludyDesktopBridge: {
          pillInit: async () => initial,
          pillStop: async () => undefined,
          pillDetachEvent: async () => {
            calls += 1;
            return detach();
          },
          onPillUpdate: (cb: (s: PillViewPayload) => void) => {
            updateCb = cb;
            return () => undefined;
          },
        },
      };
      bootPillUi();
      await flush();
      await run({ byId, push: (s) => updateCb?.(s), detachCalls: () => calls });
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  }

  const base: PillViewPayload = { meetingId: 'mtg-ev', title: 'Giao ban tuần', elapsedMs: 5000, warning: null, eventTitle: 'Họp giao ban', eventDetached: false };

  it('shows the event title and the button when an event was attached, and nothing when none was', async () => {
    await withPill(base, async () => ({ ok: true }), async ({ byId, push }) => {
      expect(byId.get('pill-event')!.hidden()).toBe(false);
      expect(byId.get('pill-event-title')!.textContent).toBe('Họp giao ban');
      expect(byId.get('pill-detach')!.hidden()).toBe(false);
      push({ ...base, eventTitle: null });
      expect(byId.get('pill-event')!.hidden()).toBe(true);
    });
  });

  it('after a successful press shows "Đã gỡ sự kiện lịch" instead of the button', async () => {
    await withPill(base, async () => ({ ok: true }), async ({ byId, detachCalls, push }) => {
      byId.get('pill-detach')!.dispatch('click');
      await flush();
      expect(detachCalls()).toBe(1);
      expect(byId.get('pill-detach')!.hidden()).toBe(true);
      expect(byId.get('pill-detach-status')!.textContent).toBe(PILL_DETACHED_TEXT);
      // The next clock tick from the controller (already detached) keeps that state.
      push({ ...base, eventDetached: true, elapsedMs: 6000 });
      expect(byId.get('pill-detach')!.hidden()).toBe(true);
      expect(byId.get('pill-detach-status')!.textContent).toBe(PILL_DETACHED_TEXT);
    });
  });

  it('after a failed press shows "Chưa gỡ được, thử lại", keeps the button usable and survives clock ticks', async () => {
    let fail = true;
    await withPill(base, async () => (fail ? { ok: false } : { ok: true }), async ({ byId, detachCalls, push }) => {
      const btn = byId.get('pill-detach')!;
      btn.dispatch('click');
      await flush();
      expect(byId.get('pill-detach-status')!.textContent).toBe(PILL_DETACH_FAILED_TEXT);
      expect(btn.disabled).toBe(false);
      expect(btn.hidden()).toBe(false);
      push({ ...base, elapsedMs: 7000 });
      expect(byId.get('pill-detach-status')!.textContent).toBe(PILL_DETACH_FAILED_TEXT);
      fail = false;
      btn.dispatch('click');
      await flush();
      expect(detachCalls()).toBe(2);
      expect(byId.get('pill-detach-status')!.textContent).toBe(PILL_DETACHED_TEXT);
    });
  });

  it('treats a rejected bridge call as a failure', async () => {
    await withPill(base, async () => Promise.reject(new Error('ipc closed')), async ({ byId }) => {
      byId.get('pill-detach')!.dispatch('click');
      await flush();
      expect(byId.get('pill-detach-status')!.textContent).toBe(PILL_DETACH_FAILED_TEXT);
      expect(byId.get('pill-detach')!.disabled).toBe(false);
    });
  });

  it('ships the button as a native, labelled button in the pill page', () => {
    const html = readFileSync(fileURLToPath(new URL('../src/capture/ui/pill.html', import.meta.url)), 'utf8');
    expect(html).toMatch(/<button id="pill-detach" type="button" aria-label="[^"]+">Không phải cuộc họp này<\/button>/);
  });
});
