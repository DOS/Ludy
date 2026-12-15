// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for built-in Vietnamese minutes template selection & local persistence in Ludy Desktop (#8979).
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BUILT_IN_SUMMARY_TEMPLATES,
  DEFAULT_SUMMARY_TEMPLATE,
  isBuiltInSummaryTemplate,
  normalizeSummaryTemplate,
  RECORDING_NOTICE,
  type BuiltInSummaryTemplate,
} from '../src/capture/consent.ts';
import {
  createCaptureController,
  type CaptureDraft,
  type CaptureSessionInfo,
  type ConsentWindowViewState,
} from '../src/capture/controller.ts';
import { createDiskRecordingStore } from '../src/capture/live-sender.ts';
import { bootConsentUi, type ConsentViewState } from '../src/capture/ui/consent-ui.ts';
import type { FetchLike } from '../src/exchange.ts';
import {
  createDesktopPrefsController,
  createPrefsStore,
  DEFAULT_DESKTOP_PREFS,
  DEFAULT_QUICK_ADD_ACCELERATOR,
  prefsKeyFor,
  type DesktopPrefs,
  type DesktopPrefsController,
  type DesktopPrefsSessionInfo,
} from '../src/prefs.ts';
import { createDesktopMeeting } from '../src/server-api.ts';
import type { FileIO } from '../src/token-store.ts';
import { testBox } from './support/recording-box.ts';

const TOKEN = `crx_${'a'.repeat(43)}`;
const BASE_URL = 'https://ludy.example.vn';
const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function memoryIo() {
  const files = new Map<string, Uint8Array>();
  const io: FileIO = {
    read: async (path) => files.get(path) ?? null,
    write: async (path, data) => void files.set(path, data),
    remove: async (path) => void files.delete(path),
  };
  return { io, files };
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
    title: 'Họp giao ban đầu tuần',
    consentMethod: 'in_call_chat',
    consentAgreed: true,
    noticeLanguage: 'vi',
    liveNotes: false,
    source: 'microphone',
    ...overrides,
  };
}

describe('desktop built-in summary templates contract & UI alignment (#8979)', () => {
  it('matches the exact 5 built-in templates from @ludy/kernel-contract and excludes custom', () => {
    const contractSrc = readFileSync(
      fileURLToPath(new URL('../../../packages/kernel-contract/src/meeting-templates.ts', import.meta.url)),
      'utf8',
    );
    const match = contractSrc.match(/export const MEETING_SUMMARY_TEMPLATES = \[([^\]]+)\] as const;/);
    expect(match).not.toBeNull();
    const contractCodes = match![1]!
      .split(',')
      .map((s) => s.trim().replace(/^'|'$/g, ''))
      .filter((s) => s.length > 0);
    expect([...BUILT_IN_SUMMARY_TEMPLATES]).toEqual(contractCodes);
    expect(BUILT_IN_SUMMARY_TEMPLATES).toEqual(['general', 'briefing', 'customer', 'supplier', 'one_on_one']);
    expect(DEFAULT_SUMMARY_TEMPLATE).toBe('general');

    const consentHtml = readFileSync(fileURLToPath(new URL('../src/capture/ui/consent.html', import.meta.url)), 'utf8');
    const selectMatch = consentHtml.match(/<select id="summary-template-select"[^>]*>([\s\S]*?)<\/select>/);
    expect(selectMatch).not.toBeNull();
    const optionMatches = [...selectMatch![1]!.matchAll(/<option value="([^"]+)">([^<]+)<\/option>/g)];
    expect(optionMatches.map((m) => [m[1], m[2]])).toEqual([
      ['general', 'Tóm tắt chung'],
      ['briefing', 'Họp giao ban'],
      ['customer', 'Họp khách hàng'],
      ['supplier', 'Họp với nhà cung cấp'],
      ['one_on_one', 'Họp 1:1'],
    ]);
    expect(consentHtml).toContain('<label for="summary-template-select">Mẫu biên bản</label>');

    const consentUiSrc = readFileSync(fileURLToPath(new URL('../src/capture/ui/consent-ui.ts', import.meta.url)), 'utf8');
    expect(consentUiSrc).toContain("const BUILT_IN_SUMMARY_TEMPLATES = ['general', 'briefing', 'customer', 'supplier', 'one_on_one'] as const;");
  });

  it('validates strictly against the 5 built-in codes and falls back to general', () => {
    for (const code of BUILT_IN_SUMMARY_TEMPLATES) {
      expect(isBuiltInSummaryTemplate(code)).toBe(true);
      expect(normalizeSummaryTemplate(code)).toBe(code);
    }
    for (const bad of ['custom', 'org:123', '', 'GENERAL', '__proto__', 'constructor', 'toString', null, undefined, 42, ['briefing'], {}]) {
      expect(isBuiltInSummaryTemplate(bad)).toBe(false);
      expect(normalizeSummaryTemplate(bad)).toBe('general');
    }
  });
});

describe('desktop prefs summary template persistence (#8979)', () => {
  it('persists built-in templates per person and sanitizes invalid stored values to general', async () => {
    const { io, files } = memoryIo();
    const keyA = prefsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-1', userId: 'user-a' });
    const keyB = prefsKeyFor({ ludyUrl: BASE_URL, orgId: 'org-1', userId: 'user-b' });
    files.set(
      'prefs.json',
      Buffer.from(
        JSON.stringify({
          v: 1,
          profiles: {
            [keyA]: { notificationsEnabled: true, quickAddEnabled: false, quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR, summaryTemplate: 'custom' },
            [keyB]: { notificationsEnabled: false, quickAddEnabled: false, quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR, summaryTemplate: 'supplier' },
          },
        }),
        'utf8',
      ),
    );

    const store = createPrefsStore({ file: 'prefs.json', io });
    expect(await store.get(keyA)).toEqual({
      notificationsEnabled: true,
      quickAddEnabled: false,
      quickAddAccelerator: DEFAULT_QUICK_ADD_ACCELERATOR,
    });
    expect(normalizeSummaryTemplate((await store.get(keyA)).summaryTemplate)).toBe('general');
    expect((await store.get(keyB)).summaryTemplate).toBe('supplier');

    await store.set(keyA, { ...DEFAULT_DESKTOP_PREFS, summaryTemplate: 'one_on_one' });
    const reloaded = createPrefsStore({ file: 'prefs.json', io });
    expect((await reloaded.get(keyA)).summaryTemplate).toBe('one_on_one');

    await store.set(keyA, { ...DEFAULT_DESKTOP_PREFS, summaryTemplate: 'general' });
    expect(await store.get(keyA)).toEqual(DEFAULT_DESKTOP_PREFS);
  });

  it('preserves summaryTemplate across saveSettings and syncs safely across accounts', async () => {
    const { io } = memoryIo();
    const store = createPrefsStore({ file: 'prefs.json', io });
    const sessionA: DesktopPrefsSessionInfo = {
      ludyUrl: BASE_URL,
      orgId: 'org-1',
      orgSlug: 'acme',
      userId: 'user-a',
      notesEnabled: true,
    };
    const sessionB: DesktopPrefsSessionInfo = {
      ludyUrl: BASE_URL,
      orgId: 'org-2',
      orgSlug: 'beta',
      userId: 'user-b',
      notesEnabled: true,
    };

    const controller: DesktopPrefsController<DesktopPrefs> = createDesktopPrefsController({
      store,
      applyCapabilities: () => ({ shortcutError: null }),
      buildState: (): DesktopPrefs => controller.current(),
    });

    expect(await controller.getSummaryTemplate(null)).toBe('general');
    await controller.syncSession(sessionA);
    expect(await controller.getSummaryTemplate(sessionA)).toBe('general');

    expect(await controller.saveSummaryTemplate('customer', sessionA)).toBe('customer');
    expect(await controller.getSummaryTemplate(sessionA)).toBe('customer');

    const savedSettings = await controller.saveSettings(
      { notificationsEnabled: true, quickAddEnabled: true, quickAddAccelerator: 'Control+Shift+K' },
      sessionA,
    );
    expect(savedSettings.ok).toBe(true);
    expect(controller.current()).toEqual({
      notificationsEnabled: true,
      quickAddEnabled: true,
      quickAddAccelerator: 'Control+Shift+K',
      summaryTemplate: 'customer',
    });

    expect(await controller.saveSummaryTemplate('custom', sessionA)).toBe('general');
    expect(await controller.getSummaryTemplate(sessionA)).toBe('general');
    expect(controller.current().notificationsEnabled).toBe(true);

    await controller.syncSession(sessionB);
    expect(await controller.getSummaryTemplate(sessionB)).toBe('general');
    await controller.saveSummaryTemplate('briefing', sessionB);
    expect(await controller.getSummaryTemplate(sessionB)).toBe('briefing');
  });
});

describe('desktop server-api and capture controller summaryTemplate forwarding (#8979)', () => {
  it('forwards valid summaryTemplate in createDesktopMeeting and clamps invalid values to general', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      bodies.push((JSON.parse(String(init?.body ?? '{}')) as { json: Record<string, unknown> }).json);
      return json(200, { json: { meetingId: 'mtg-1' } });
    };

    await createDesktopMeeting(fetchImpl, BASE_URL, TOKEN, {
      title: 'Họp nhà cung cấp',
      consentMethod: 'in_call_chat',
      consentNoticeVersion: RECORDING_NOTICE.version,
      liveNotes: false,
      summaryTemplate: 'supplier',
    });
    await createDesktopMeeting(fetchImpl, BASE_URL, TOKEN, {
      title: 'Họp mặc định',
      consentMethod: 'in_call_chat',
      consentNoticeVersion: RECORDING_NOTICE.version,
      liveNotes: false,
      summaryTemplate: 'custom' as unknown as BuiltInSummaryTemplate,
    });
    await createDesktopMeeting(fetchImpl, BASE_URL, TOKEN, {
      title: 'Họp không truyền mẫu',
      consentMethod: 'in_call_chat',
      consentNoticeVersion: RECORDING_NOTICE.version,
      liveNotes: false,
    });

    expect(bodies[0]?.summaryTemplate).toBe('supplier');
    expect(bodies[1]?.summaryTemplate).toBe('general');
    expect('summaryTemplate' in bodies[2]!).toBe(false);
  });

  it('loads remembered template in openConsent, sends it on start, and saves only on successful start', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-tpl-ctrl-'));
    try {
      const consentViews: ConsentWindowViewState[] = [];
      const createBodies: Array<Record<string, unknown>> = [];
      const usedTemplates: BuiltInSummaryTemplate[] = [];
      let persistedTemplate: BuiltInSummaryTemplate = 'briefing';
      let nextCreateStatus = 200;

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
          const u = String(url);
          if (u.endsWith('/api/rpc/meetings/create')) {
            createBodies.push((JSON.parse(String(init?.body ?? '{}')) as { json: Record<string, unknown> }).json);
            if (nextCreateStatus === 409) {
              return json(409, { code: 'CAPTURE_ALREADY_RUNNING', message: 'Running', data: { kind: 'desktop', since: '2026-12-15T05:00:00.000Z' } });
            }
            return json(200, { json: { meetingId: 'mtg-tpl' } });
          }
          return json(200, { json: { open: true, projects: [], parties: [] } });
        },
        listWindows: async () => [],
        getSession: () => makeSession(),
        getSummaryTemplate: async () => persistedTemplate,
        onSummaryTemplateUsed: async (tpl) => {
          usedTemplates.push(tpl);
          persistedTemplate = tpl;
        },
        onTrayState: () => undefined,
        setInterval: () => 0,
        clearInterval: () => undefined,
        ui: {
          updateConsentState: (view) => consentViews.push(view),
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      const initialView = await controller.openConsent();
      expect(initialView.summaryTemplate).toBe('briefing');
      expect(consentViews.at(-1)?.summaryTemplate).toBe('briefing');

      nextCreateStatus = 409;
      const blocked = await controller.startCapture(makeDraft({ summaryTemplate: 'customer' }));
      expect(blocked.ok).toBe(false);
      expect(usedTemplates).toEqual([]);
      expect(persistedTemplate).toBe('briefing');

      nextCreateStatus = 200;
      const started = await controller.startCapture(makeDraft({ summaryTemplate: 'one_on_one' }));
      expect(started).toEqual({ ok: true, meetingId: 'mtg-tpl' });
      expect(createBodies.at(-1)?.summaryTemplate).toBe('one_on_one');
      expect(usedTemplates).toEqual(['one_on_one']);
      expect(persistedTemplate).toBe('one_on_one');
      await controller.stopCapture('user');

      // Invalid template passed in draft falls back strictly to general.
      const fallbackStart = await controller.startCapture(makeDraft({ summaryTemplate: 'custom' as unknown as BuiltInSummaryTemplate }));
      expect(fallbackStart.ok).toBe(true);
      expect(createBodies.at(-1)?.summaryTemplate).toBe('general');
      await controller.stopCapture('user');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('desktop consent UI summary template selector (#8979)', () => {
  it('initializes from remembered state, preserves user pick across refresh/error, and submits chosen code', async () => {
    interface FakeOpt {
      value: string;
      textContent: string;
      dataset: Record<string, string>;
    }
    type Listener = (ev: { preventDefault(): void; key?: string }) => void;
    const makeEl = () => {
      const listeners = new Map<string, Listener[]>();
      const classes = new Set<string>();
      const children: FakeOpt[] = [];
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
        replaceChildren(...nodes: FakeOpt[]) {
          children.length = 0;
          children.push(...nodes);
          curValue = '';
        },
        appendChild(opt: FakeOpt) {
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
    const templateSelect = byId.get('summary-template-select')!;
    for (const code of BUILT_IN_SUMMARY_TEMPLATES) {
      templateSelect.appendChild({ value: code, textContent: code, dataset: {} });
    }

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
      summaryTemplate: 'customer',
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

      expect(templateSelect.value).toBe('customer');

      // User switches template; subsequent state push from error/refresh must preserve user selection.
      templateSelect.value = 'supplier';
      templateSelect.dispatch('change');
      stateRef.push?.({ ...initial, error: 'Tạm thời lỗi', summaryTemplate: 'customer' });
      expect(templateSelect.value).toBe('supplier');

      byId.get('title-input')!.value = 'Họp chốt giá';
      byId.get('consent-method')!.value = 'in_call_chat';
      byId.get('consent-agreed')!.checked = true;
      byId.get('consent-form')!.dispatch('submit');

      expect(submitted[0]?.summaryTemplate).toBe('supplier');
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });
});
