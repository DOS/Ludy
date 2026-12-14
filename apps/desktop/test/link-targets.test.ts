// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for optional project/customer pre-tagging in Ludy Desktop (#8723).
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createCaptureController,
  LINK_TARGET_NOT_FOUND_MESSAGE,
  type CaptureDraft,
  type CaptureSessionInfo,
  type ConsentWindowViewState,
} from '../src/capture/controller.ts';
import { RECORDING_NOTICE } from '../src/capture/consent.ts';
import { createDiskRecordingStore } from '../src/capture/live-sender.ts';
import { bootConsentUi, type ConsentViewState } from '../src/capture/ui/consent-ui.ts';
import type { FetchLike } from '../src/exchange.ts';
import { createDesktopMeeting, fetchLinkTargets, readLinkTargets } from '../src/server-api.ts';
import { testBox } from './support/recording-box.ts';

const TOKEN = `crx_${'f'.repeat(43)}`;
const URL_BASE = 'https://ludy.example.vn';
const PROJECT_A = '11111111-1111-4111-8111-111111111111';
const PARTY_A = '22222222-2222-4222-8222-222222222222';
const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function makeSession(): CaptureSessionInfo {
  return { ludyUrl: URL_BASE, token: TOKEN, orgId: 'org-1', userId: 'usr-1', uploads: 'direct', meetingsEnabled: true, agendaEnabled: false };
}

function makeDraft(overrides: Partial<CaptureDraft> = {}): CaptureDraft {
  return {
    title: 'Họp dự án',
    consentMethod: 'in_call_chat',
    consentAgreed: true,
    noticeLanguage: 'vi',
    liveNotes: false,
    source: 'microphone',
    ...overrides,
  };
}

describe('desktop link targets server API (#8723)', () => {
  it('parses valid linkTargets responses and falls back cleanly on errors or invalid shapes', async () => {
    expect(
      readLinkTargets({
        json: {
          projects: [{ id: PROJECT_A, name: 'Dự án Alpha' }],
          parties: [{ id: PARTY_A, name: 'Khách hàng Beta' }],
        },
      }),
    ).toEqual({
      projects: [{ id: PROJECT_A, name: 'Dự án Alpha' }],
      parties: [{ id: PARTY_A, name: 'Khách hàng Beta' }],
    });
    expect(readLinkTargets({ json: { projects: [{ id: 'bad', name: 'X' }], parties: [] } })).toBeNull();

    const ok = await fetchLinkTargets(
      async () => json(200, { json: { projects: [{ id: PROJECT_A, name: 'Dự án Alpha' }], parties: [] } }),
      URL_BASE,
      TOKEN,
    );
    expect(ok).toEqual({ projects: [{ id: PROJECT_A, name: 'Dự án Alpha' }], parties: [] });

    const fallback404 = await fetchLinkTargets(async () => json(404, { code: 'NOT_FOUND' }), URL_BASE, TOKEN);
    expect(fallback404).toEqual({ projects: [], parties: [] });

    const fallbackOffline = await fetchLinkTargets(
      async () => {
        throw new TypeError('offline');
      },
      URL_BASE,
      TOKEN,
    );
    expect(fallbackOffline).toEqual({ projects: [], parties: [] });
  });

  it('forwards optional projectId and partyId in createDesktopMeeting', async () => {
    const sent: unknown[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)));
      return json(200, { json: { meetingId: 'mtg-1' } });
    };
    await createDesktopMeeting(fetchImpl, URL_BASE, TOKEN, {
      title: 'Họp triển khai',
      consentMethod: 'in_call_chat',
      consentNoticeVersion: RECORDING_NOTICE.version,
      liveNotes: false,
      projectId: PROJECT_A,
      partyId: PARTY_A,
    });
    expect((sent[0] as { json: Record<string, unknown> }).json.projectId).toBe(PROJECT_A);
    expect((sent[0] as { json: Record<string, unknown> }).json.partyId).toBe(PARTY_A);
  });
});

describe('capture controller link target loading and error handling (#8723)', () => {
  it('loads linkTargets on openConsent, forwards valid UUIDs on start, and clears selection on LINK_TARGET_NOT_FOUND', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-link-targets-'));
    try {
      const consentViews: ConsentWindowViewState[] = [];
      const createBodies: Array<Record<string, unknown>> = [];
      let failTarget = false;
      let linkCalls = 0;

      const fetchImpl: FetchLike = async (url, init) => {
        const u = String(url);
        if (u.endsWith('/api/rpc/meetings/linkTargets')) {
          linkCalls += 1;
          return json(200, {
            json: {
              projects: failTarget ? [] : [{ id: PROJECT_A, name: 'Dự án Alpha' }],
              parties: [{ id: PARTY_A, name: 'Khách hàng Beta' }],
            },
          });
        }
        if (u.endsWith('/api/rpc/meetings/create')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { json: Record<string, unknown> };
          createBodies.push(parsed.json);
          if (failTarget) {
            return json(404, { code: 'LINK_TARGET_NOT_FOUND', message: 'Not found' });
          }
          return json(200, { json: { meetingId: 'mtg-linked' } });
        }
        return json(200, { json: { open: true } });
      };

      const controller = createCaptureController({
        capture: {
          async start() {},
          async stop() {},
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
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      const initial = await controller.openConsent();
      expect(initial.linkTargets).toEqual({
        projects: [{ id: PROJECT_A, name: 'Dự án Alpha' }],
        parties: [{ id: PARTY_A, name: 'Khách hàng Beta' }],
      });

      failTarget = true;
      const failed = await controller.startCapture(makeDraft({ projectId: PROJECT_A, partyId: 'not-a-uuid' }));
      expect(failed).toEqual({ ok: false, error: LINK_TARGET_NOT_FOUND_MESSAGE });
      expect(createBodies[0]?.projectId).toBe(PROJECT_A);
      expect('partyId' in (createBodies[0] ?? {})).toBe(false);
      expect(linkCalls).toBe(2);
      const lastView = consentViews.at(-1);
      expect(lastView?.clearLinkSelection).toBe(true);
      expect(lastView?.linkTargets?.projects).toEqual([]);

      failTarget = false;
      const ok = await controller.startCapture(makeDraft({ projectId: PROJECT_A, partyId: PARTY_A }));
      expect(ok).toEqual({ ok: true, meetingId: 'mtg-linked' });
      expect(createBodies[1]?.projectId).toBe(PROJECT_A);
      expect(createBodies[1]?.partyId).toBe(PARTY_A);
      await controller.stopCapture('user');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('consent UI project and customer pickers (#8723)', () => {
  it('hides pickers when empty, renders options when present, submits selected ids, and clears on clearLinkSelection', async () => {
    type Listener = (ev: { preventDefault(): void; key?: string }) => void;
    interface FakeOpt {
      value: string;
      textContent: string;
      dataset: Record<string, string>;
    }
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
        hidden: () => classes.has('hidden'),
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
      'link-targets-wrap',
      'project-wrap',
      'project-select',
      'party-wrap',
      'party-select',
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
      linkTargets: {
        projects: [{ id: PROJECT_A, name: 'Dự án Alpha' }],
        parties: [{ id: PARTY_A, name: 'Khách hàng Beta' }],
      },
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
          consentRefreshLinkTargets: async () => initial.linkTargets!,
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

      expect(byId.get('link-targets-wrap')!.hidden()).toBe(false);
      expect(byId.get('project-wrap')!.hidden()).toBe(false);
      expect(byId.get('party-wrap')!.hidden()).toBe(false);
      expect(byId.get('project-select')!.options.map((o) => o.textContent)).toEqual(['Không chọn', 'Dự án Alpha']);
      expect(byId.get('party-select')!.options.map((o) => o.textContent)).toEqual(['Không chọn', 'Khách hàng Beta']);

      byId.get('title-input')!.value = 'Họp triển khai';
      byId.get('project-select')!.value = PROJECT_A;
      byId.get('party-select')!.value = PARTY_A;
      byId.get('consent-method')!.value = 'in_call_chat';
      byId.get('consent-agreed')!.checked = true;
      byId.get('consent-form')!.dispatch('submit');
      expect(submitted[0]?.projectId).toBe(PROJECT_A);
      expect(submitted[0]?.partyId).toBe(PARTY_A);

      stateRef.push?.({ ...initial, clearLinkSelection: true });
      expect(byId.get('project-select')!.value).toBe('');
      expect(byId.get('party-select')!.value).toBe('');

      stateRef.push?.({ ...initial, linkTargets: { projects: [], parties: [] } });
      expect(byId.get('link-targets-wrap')!.hidden()).toBe(true);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });
});
