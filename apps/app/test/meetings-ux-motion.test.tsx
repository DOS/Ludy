// SPDX-License-Identifier: AGPL-3.0-only
// Meetings Hub & Detail Smooth Lightweight Motion, View Transitions & Micro-Interaction Polish (#9854):
// progressive startSafeViewTransition tab transitions, @starting-style reveals under reduced-motion gates,
// gentle meetings-shimmer skeletons, pointer-fine tactile feedback, and Recorded-tab `/` + `Escape` search ergonomics.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, createRef, useRef, useState, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MeetingDetail, MeetingListItem, Transcript } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import type { PlaybackRate } from '../src/lib/playback.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const MEETING_1_ID = '00000000-0000-4000-8000-000000000001';
const MEETING_2_ID = '00000000-0000-4000-8000-000000000002';
const RECORDER_ID = '11111111-1111-4111-8111-111111111111';
const SEG_1_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const SEG_2_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  keepListPending: false,
  keepMeetingPending: false,
  keepTranscriptPending: false,
  meetingId: '00000000-0000-4000-8000-000000000001',
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: vi.fn(),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:3000',
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['kernel', 'crm', 'projects', 'meetings', 'notes'],
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({ defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input !== undefined && Object.keys(opts.input as object).length > 0 ? [...path, opts.input] : path,
            queryFn: async () => {
              const route = path.join('.');
              if (route === 'meetings.list' && state.keepListPending) {
                return new Promise(() => undefined);
              }
              if (route === 'meetings.get' && state.keepMeetingPending) {
                return new Promise(() => undefined);
              }
              if (route === 'meetings.transcript.get' && state.keepTranscriptPending) {
                return new Promise(() => undefined);
              }
              return new Promise(() => undefined);
            },
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    queryClient: state.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    apiFetch: vi.fn(async () => ({ blob: async () => new Blob(['audio-bytes'], { type: 'audio/webm' }) })),
    fetchVideoTicket: vi.fn(async () => 'ticket-1'),
    isStepUpRequired: () => false,
    getCurrentOrg: () => 'acme',
    setCurrentOrg: vi.fn(),
    assembleLivePieces: vi.fn(),
    claimImportedMedia: vi.fn(async () => undefined),
    claimImportedTranscript: vi.fn(async () => undefined),
    uploadMeetingMedia: vi.fn(),
    extractMeetingTranscriptDocx: vi.fn(),
    takeOrgLeftNotice: () => null,
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'crm', 'projects', 'meetings', 'notes'], aiEnabled: true }),
}));

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => `d:${v.slice(0, 10)}`,
    dateTime: (v: string) => `dt:${v.slice(0, 16)}`,
    time: (v: string) => `t:${v.slice(11, 16)}`,
    weekdayShort: () => 'Mon',
    number: (v: number | bigint | string) => String(v),
    aiAmount: (v: string) => `$${v}`,
    money: (amount: string, currency = 'VND') => `${amount} ${currency}`,
  }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'acme', id: state.meetingId }),
    useSearch: () => ({}),
    useNavigate: () => vi.fn(),
    Link: ({ children, to, params, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string> } & Record<string, unknown>) =>
      createElement('a', { href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest }, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingsPage } = await import('../src/routes/meetings.tsx');
const { MeetingDetailPage, MeetingDetailSkeleton } = await import('../src/routes/meeting-detail.tsx');
const { MeetingMiniPlayer } = await import('../src/components/meeting-mini-player.tsx');
const { MeetingTranscript } = await import('../src/components/meeting-transcript.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
function typeInput(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function makeMeetingItem(over: Partial<MeetingListItem> = {}): MeetingListItem {
  return {
    id: MEETING_1_ID,
    title: 'Họp giao ban tuần',
    language: 'vi',
    visibility: 'org',
    status: 'ready',
    recorderUserId: RECORDER_ID,
    startedAt: '2026-12-01T02:00:00.000Z',
    endedAt: '2026-12-01T02:30:00.000Z',
    lengthSeconds: 1800,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: null,
    audioRetentionDate: '2027-01-01',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: 'meet',
    readersCount: 3,
    createdAt: '2026-12-01T02:00:00.000Z',
    updatedAt: '2026-12-01T02:30:00.000Z',
    labels: [],
    ...over,
  };
}

function makeMeetingDetail(over: Partial<MeetingDetail> = {}): MeetingDetail {
  return {
    id: MEETING_1_ID,
    title: 'Họp giao ban tuần',
    language: 'vi',
    visibility: 'org',
    status: 'ready',
    recorderUserId: RECORDER_ID,
    startedAt: '2026-12-01T02:00:00.000Z',
    endedAt: '2026-12-01T02:30:00.000Z',
    lengthSeconds: 1800,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: null,
    audioRetentionDate: '2027-01-01',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: 'meet',
    readersCount: 3,
    createdAt: '2026-12-01T02:00:00.000Z',
    updatedAt: '2026-12-01T02:30:00.000Z',
    consentMethod: 'told_at_start',
    consentConfirmedBy: RECORDER_ID,
    consentConfirmedAt: '2026-12-01T01:59:00.000Z',
    consentNoticeVersion: 'v1',
    recordingStopReason: null,
    platformTranscriptCut: false,
    readers: [],
    videoRetentionDate: null,
    isRecorder: false,
    minutesTemplate: null,
    ...over,
  };
}

function makeSegment(id: string, startSeconds: number, endSeconds: number, text: string): Transcript['segments'][number] {
  return {
    id,
    startSeconds,
    endSeconds,
    speakerLabel: 'Lan',
    text,
    stage: 'published',
    corrected: false,
    source: 'ludy',
  };
}

function seedMeetingsHubQueries(items: MeetingListItem[]): void {
  state.client.setQueryData(['org', 'get'], { role: 'owner', name: 'Acme', members: [] });
  state.client.setQueryData(['me', 'get'], { userId: RECORDER_ID, orgs: [{ slug: 'acme', role: 'owner' }] });
  state.client.setQueryData(['meetings', 'list', { limit: 200 }], items);
  state.client.setQueryData(['meetings', 'sample', 'status'], { dismissed: true });
  state.client.setQueryData(['meetings', 'today', 'facts'], { enabled: false, totalMinutes: 0, items: [] });
  state.client.setQueryData(['meetings', 'agenda', 'list', { range: 'upcoming' }], { enabled: false, events: [] });
  state.client.setQueryData(
    ['meetings', 'actionItems', 'openList', { scope: 'all', status: 'open', overdueOnly: false, offset: 0, limit: 50 }],
    { rows: [], hasMore: false, totalOpen: 0, overdueCount: 0, partyOptions: [], dealOptions: [], projectOptions: [] },
  );
  state.client.setQueryData(['meetingPlatform', 'recordings'], []);
}

function seedMeetingDetailQueries(meeting: MeetingDetail, segments: Transcript['segments'] = []): void {
  state.meetingId = meeting.id;
  state.client.setQueryData(['meetings', 'get', { meetingId: meeting.id }], meeting);
  state.client.setQueryData(['me', 'get'], { userId: RECORDER_ID, orgs: [{ slug: 'acme', role: 'member' }] });
  state.client.setQueryData(['org', 'get'], {
    role: 'member',
    name: 'Acme',
    members: [{ userId: RECORDER_ID, displayName: 'Lan', email: 'lan@example.com', role: 'member' }],
  });
  state.client.setQueryData(['meetings', 'links', 'list', { meetingId: meeting.id }], []);
  state.client.setQueryData(['meetings', 'transcript', 'get', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    isRecorder: meeting.isRecorder,
    stage: segments.length > 0 ? 'published' : 'none',
    segments,
  });
  state.client.setQueryData(['meetings', 'transcript', 'status', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    enabled: false,
    state: 'none',
    runId: null,
    errorCode: null,
  });
  state.client.setQueryData(['meetings', 'transcript', 'redactCandidates', { meetingId: meeting.id }], { candidates: [], truncated: false });
  state.client.setQueryData(['meetings', 'highlight', 'list', { meetingId: meeting.id }], { meetingId: meeting.id, highlights: [] });
  state.client.setQueryData(['meetings', 'translation', 'transcriptStatus', { meetingId: meeting.id }], {
    enabled: false,
    state: 'none',
    to: 'en',
    done: 0,
    total: 0,
    remaining: 0,
    errorCode: null,
  });
  state.client.setQueryData(['meetings', 'translation', 'transcriptGet', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    to: 'en',
    parts: [],
  });
}

function attachStyleHelpers(doc: Document): () => void {
  const savedCreateElement = doc.createElement.bind(doc);
  (doc as unknown as { createElement: (tag: string) => FakeDomNode }).createElement = (tag: string) => {
    const node = savedCreateElement(tag) as unknown as FakeDomNode;
    const styles = new Map<string, string>();
    (
      node as unknown as {
        style: Record<string, unknown> & {
          setProperty: (prop: string, val: string) => void;
          removeProperty: (prop: string) => string;
          getPropertyValue: (prop: string) => string;
        };
      }
    ).style = Object.assign(Object.create(null) as Record<string, unknown>, {
      setProperty: (prop: string, val: string) => {
        styles.set(prop, val);
      },
      removeProperty: (prop: string) => {
        const prev = styles.get(prop) ?? '';
        styles.delete(prop);
        return prev;
      },
      getPropertyValue: (prop: string) => styles.get(prop) ?? '',
    });
    return node;
  };
  return () => {
    (doc as unknown as { createElement: typeof savedCreateElement }).createElement = savedCreateElement;
  };
}

describe('Meetings CSS motion, shimmer, reduced-motion, and pointer-fine contracts (#9854)', () => {
  it('gates @starting-style reveals, shimmer, hover polish, and focus-visible highlights in meetings-ux.css', () => {
    const css = readFileSync(join(ROOT, 'apps/app/src/styles/meetings-ux.css'), 'utf8');
    expect(css).not.toContain('\u2014');
    expect(css).toContain('@keyframes meetings-shimmer');
    expect(css).toContain('.meetings-shimmer [data-slot="skeleton"]');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain('animation: none;');
    expect(css).toContain('@media (prefers-reduced-motion: no-preference)');
    expect(css).toContain('@starting-style');
    expect(css).toContain('[id^="meetings-tool-panel-"]:not([hidden])');
    expect(css).toContain('.meetings-page-root .meetings-filter-chip');
    expect(css).toContain('.meetings-page-root [data-slot="tabs-content"]:not([hidden])');
    expect(css).toContain('@media (hover: hover) and (pointer: fine)');
    expect(css).toContain('.meetings-list-row:hover');
    expect(css).toContain('.meetings-page-root [data-testid="meeting-row"]:hover');
    expect(css).toContain('.meetings-tool-trigger:hover:not(:disabled)');
    expect(css).toContain('.meetings-transcript-list > .meetings-transcript-line:focus-visible');
    expect(css).toContain('.meetings-transcript-list > .meetings-transcript-line:has(:focus-visible)');

    // Active scale rules must follow hover transform rules so pointer-fine active clicks win cleanly.
    const hoverTriggerIdx = css.lastIndexOf('.meetings-tool-trigger:hover:not(:disabled)');
    const activeTriggerIdx = css.indexOf('.meetings-tool-trigger:active:not(:disabled)');
    expect(hoverTriggerIdx).toBeGreaterThan(-1);
    expect(activeTriggerIdx).toBeGreaterThan(hoverTriggerIdx);
  });

  it('gates @starting-style reveals, sticky-safe loaded fade, shimmer, and slider thumb feedback in meetings-detail-ux.css', () => {
    const css = readFileSync(join(ROOT, 'apps/app/src/styles/meetings-detail-ux.css'), 'utf8');
    expect(css).not.toContain('\u2014');
    expect(css).toContain('@keyframes meetings-shimmer');
    expect(css).toContain('.meetings-shimmer [data-slot="skeleton"]');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    expect(css).toContain('animation: none;');
    expect(css).toContain('@media (prefers-reduced-motion: no-preference)');
    expect(css).toContain('@starting-style');
    expect(css).toContain('.meetings-detail-loaded');
    expect(css).toContain('.meetings-mini-player-surface');
    expect(css).toContain('[data-testid^="meeting-detail-panel-"]:not([hidden])');
    expect(css).toContain('@media (hover: hover) and (pointer: fine)');
    expect(css).toContain('.meetings-mini-player-slider:not(:disabled):hover::-webkit-slider-thumb');
    expect(css).toContain('.meetings-mini-player-slider:not(:disabled):active::-webkit-slider-thumb');
    expect(css).toContain('.meetings-mini-player-slider:not(:disabled):hover::-moz-range-thumb');
    expect(css).toContain('.meetings-mini-player-slider:not(:disabled):active::-moz-range-thumb');

    // Hover thumb rules must precede active thumb rules so click-drag active scale/halo wins on pointer-fine devices.
    const hoverThumbIdx = css.lastIndexOf('.meetings-mini-player-slider:not(:disabled):hover::-webkit-slider-thumb');
    const activeThumbIdx = css.indexOf('.meetings-mini-player-slider:not(:disabled):active::-webkit-slider-thumb');
    expect(hoverThumbIdx).toBeGreaterThan(-1);
    expect(activeThumbIdx).toBeGreaterThan(hoverThumbIdx);
  });
});

describe('Meetings Hub & Detail progressive View Transitions (#9854)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.keepListPending = false;
    state.keepMeetingPending = false;
    state.keepTranscriptPending = false;
  });

  beforeEach(() => {
    state.client.clear();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('uses startSafeViewTransition on MeetingsPage tab switch, swallows AbortError, skips same-tab clicks, and bypasses on reduced-motion or unsupported browsers', async () => {
    seedMeetingsHubQueries([makeMeetingItem()]);
    const body = domHarness.installScopedDom();
    const savedHistory = (globalThis as { history?: unknown }).history;
    const savedLocation = (globalThis as { location?: unknown }).location;
    const savedMatchMedia = (globalThis as { matchMedia?: unknown }).matchMedia;
    const loc = { pathname: '/acme/meetings', search: '', hash: '' };
    const replaceCalls: string[] = [];
    let reducedMotion = false;
    let vtCalls = 0;

    (globalThis as unknown as { location: typeof loc }).location = loc;
    (globalThis as unknown as { history: { state: unknown; replaceState: (_s: unknown, _t: string, url: string) => void } }).history = {
      state: null,
      replaceState: (_s, _t, url) => {
        replaceCalls.push(url);
        const q = url.indexOf('?');
        loc.search = q >= 0 ? url.slice(q) : '';
      },
    };
    (globalThis as unknown as { matchMedia: (query: string) => { matches: boolean } }).matchMedia = (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)' ? reducedMotion : false,
    });

    const installStartViewTransition = () => {
      (document as unknown as { startViewTransition?: (cb: () => void) => { ready: Promise<void>; finished: Promise<void> } }).startViewTransition =
        (cb) => {
          vtCalls += 1;
          cb();
          return {
            ready: Promise.reject(Object.assign(new Error('Transition aborted'), { name: 'AbortError' })),
            finished: Promise.reject(Object.assign(new Error('Transition aborted'), { name: 'AbortError' })),
          };
        };
    };
    installStartViewTransition();

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <MeetingsPage />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });

      const recordedTab = container.querySelector('[data-testid="meetings-tab-recorded"]');
      const todayTab = container.querySelector('[data-testid="meetings-tab-today"]');
      const actionsTab = container.querySelector('[data-testid="meetings-tab-actions"]');
      const decisionsTab = container.querySelector('[data-testid="meetings-tab-decisions"]');

      // Clicking the already-active tab skips startViewTransition.
      await act(async () => {
        recordedTab?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(vtCalls).toBe(0);

      // Switching tabs uses startViewTransition and swallows AbortError rejections cleanly.
      await act(async () => {
        todayTab?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        await Promise.resolve();
      });
      expect(vtCalls).toBe(1);
      expect(todayTab?.getAttribute('aria-selected')).toBe('true');
      expect(replaceCalls).toEqual(['/acme/meetings?meetingsTab=today']);

      // Reduced motion bypasses document.startViewTransition and still updates tab state + URL.
      reducedMotion = true;
      await act(async () => {
        actionsTab?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(vtCalls).toBe(1);
      expect(actionsTab?.getAttribute('aria-selected')).toBe('true');
      expect(loc.search).toBe('?meetingsTab=actions');

      // Unsupported browser (no document.startViewTransition) switches cleanly without throwing.
      reducedMotion = false;
      delete (document as unknown as { startViewTransition?: unknown }).startViewTransition;
      await act(async () => {
        decisionsTab?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(decisionsTab?.getAttribute('aria-selected')).toBe('true');
      expect(loc.search).toBe('?meetingsTab=decisions');

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      if (savedMatchMedia !== undefined) (globalThis as { matchMedia?: unknown }).matchMedia = savedMatchMedia;
      else delete (globalThis as { matchMedia?: unknown }).matchMedia;
      if (savedHistory !== undefined) (globalThis as { history?: unknown }).history = savedHistory;
      else delete (globalThis as { history?: unknown }).history;
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
    }
  });

  it('uses startSafeViewTransition on MeetingDetailPage tab switch with AbortError safety, reduced-motion bypass, and fallback', async () => {
    seedMeetingDetailQueries(makeMeetingDetail(), [makeSegment(SEG_1_ID, 0, 5, 'Câu một')]);
    const body = domHarness.installScopedDom();
    const restoreCreateElement = attachStyleHelpers(document);
    const savedHistory = (globalThis as { history?: unknown }).history;
    const savedLocation = (globalThis as { location?: unknown }).location;
    const savedMatchMedia = (globalThis as { matchMedia?: unknown }).matchMedia;
    const savedCreateObjectURL = URL.createObjectURL;
    const savedRevokeObjectURL = URL.revokeObjectURL;
    const loc = { pathname: `/acme/meetings/${MEETING_1_ID}`, search: '', hash: '' };
    let reducedMotion = false;
    let vtCalls = 0;

    (globalThis as unknown as { location: typeof loc }).location = loc;
    (globalThis as unknown as { history: { state: unknown; replaceState: (_s: unknown, _t: string, url: string) => void } }).history = {
      state: null,
      replaceState: (_s, _t, url) => {
        const q = url.indexOf('?');
        loc.search = q >= 0 ? url.slice(q) : '';
      },
    };
    (globalThis as unknown as {
      matchMedia: (query: string) => {
        matches: boolean;
        media: string;
        addEventListener: () => void;
        removeEventListener: () => void;
      };
    }).matchMedia = (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)' ? reducedMotion : query === '(min-width: 64rem)',
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    URL.createObjectURL = () => 'blob:mock-meeting-audio';
    URL.revokeObjectURL = () => undefined;

    (document as unknown as { startViewTransition?: (cb: () => void) => { ready: Promise<void>; finished: Promise<void> } }).startViewTransition =
      (cb) => {
        vtCalls += 1;
        cb();
        return {
          ready: Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
          finished: Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
        };
      };

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <MeetingDetailPage />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });

      const summaryTab = container.querySelector('[data-testid="meeting-detail-tab-summary"]');
      const transcriptTab = container.querySelector('[data-testid="meeting-detail-tab-transcript"]');
      const followupTab = container.querySelector('[data-testid="meeting-detail-tab-followup"]');
      const settingsTab = container.querySelector('[data-testid="meeting-detail-tab-settings"]');

      // Same-tab click does not trigger a View Transition.
      await act(async () => {
        summaryTab?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(vtCalls).toBe(0);

      // Switching tab invokes startViewTransition and syncs URL.
      await act(async () => {
        transcriptTab?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        await Promise.resolve();
      });
      expect(vtCalls).toBe(1);
      expect(transcriptTab?.getAttribute('aria-selected')).toBe('true');
      expect(loc.search).toBe('?tab=transcript');

      // Reduced motion bypasses startViewTransition.
      reducedMotion = true;
      await act(async () => {
        followupTab?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(vtCalls).toBe(1);
      expect(followupTab?.getAttribute('aria-selected')).toBe('true');
      expect(loc.search).toBe('?tab=followup');

      // Missing document.startViewTransition falls back cleanly.
      reducedMotion = false;
      delete (document as unknown as { startViewTransition?: unknown }).startViewTransition;
      await act(async () => {
        settingsTab?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(settingsTab?.getAttribute('aria-selected')).toBe('true');
      expect(loc.search).toBe('?tab=settings');

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      restoreCreateElement();
      URL.createObjectURL = savedCreateObjectURL;
      URL.revokeObjectURL = savedRevokeObjectURL;
      if (savedMatchMedia !== undefined) (globalThis as { matchMedia?: unknown }).matchMedia = savedMatchMedia;
      else delete (globalThis as { matchMedia?: unknown }).matchMedia;
      if (savedHistory !== undefined) (globalThis as { history?: unknown }).history = savedHistory;
      else delete (globalThis as { history?: unknown }).history;
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
    }
  });
});

describe('Meetings skeleton shimmer, loaded reveal, and interactive classes (#9854)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.keepListPending = false;
    state.keepMeetingPending = false;
    state.keepTranscriptPending = false;
  });

  beforeEach(() => {
    state.client.clear();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('applies meetings-shimmer to Hub ListSkeleton, MeetingDetailSkeleton, MiniPlayer loading, and TranscriptSkeleton', () => {
    state.keepListPending = true;
    state.client.setQueryData(['org', 'get'], { role: 'owner', name: 'Acme', members: [] });
    state.client.setQueryData(['me', 'get'], { userId: RECORDER_ID, orgs: [{ slug: 'acme', role: 'owner' }] });
    state.client.setQueryData(['meetingPlatform', 'recordings'], []);

    const hubPendingHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <MeetingsPage />
        </IntlProvider>
      </QueryClientProvider>,
    );
    const hubPendingTag = hubPendingHtml.match(/<div[^>]*data-testid="meetings-list-skeleton"[^>]*>/)?.[0] ?? '';
    expect(hubPendingTag).toContain('meetings-shimmer');

    const detailSkeletonHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <MeetingDetailSkeleton label="Đang tải" />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(detailSkeletonHtml).toContain('data-testid="meeting-detail-skeleton"');
    expect(detailSkeletonHtml).toContain('meetings-shimmer');

    const miniLoadingHtml = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <MeetingMiniPlayer
          audioRef={createRef<HTMLAudioElement | null>()}
          videoRef={createRef<HTMLVideoElement | null>()}
          hasAudioSource={false}
          hasVideoSource={false}
          isMediaLoading
          currentTimeSeconds={0}
          isPlaying={false}
          onTimeChange={() => undefined}
          onPlayingChange={() => undefined}
          onSeekSeconds={() => undefined}
          rate={1 as PlaybackRate}
          onRateChange={() => undefined}
          autoFollow
          onAutoFollowChange={() => undefined}
        />
      </IntlProvider>,
    );
    expect(miniLoadingHtml).toContain('data-testid="meeting-mini-player-loading"');
    expect(miniLoadingHtml).toContain('meetings-shimmer');

    state.keepTranscriptPending = true;
    const transcriptPendingHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <MeetingTranscript meetingId={MEETING_1_ID} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(transcriptPendingHtml).toContain('data-testid="meeting-transcript-skeleton"');
    expect(transcriptPendingHtml).toContain('meetings-shimmer');
  });

  it('adds tactile classes while preserving 44px mobile touch targets on utility triggers, filter chips, loaded detail, mini-player playing state, and transcript lines', async () => {
    seedMeetingsHubQueries([makeMeetingItem()]);
    const savedWindow = (globalThis as { window?: unknown }).window;
    const savedLocation = (globalThis as { location?: unknown }).location;
    (globalThis as unknown as { window: typeof globalThis }).window = globalThis;
    (globalThis as unknown as { location: { pathname: string; search: string; hash: string } }).location = {
      pathname: '/acme/meetings',
      search: '?q=giao+ban',
      hash: '',
    };

    try {
      const hubHtml = renderToStaticMarkup(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <MeetingsPage />
          </IntlProvider>
        </QueryClientProvider>,
      );

      for (const trigger of [
        'meetings-tool-digest',
        'meetings-tool-customer-voice',
        'meetings-tool-ask',
        'meetings-tool-search',
        'meetings-tool-trackers',
        'meetings-tool-load',
      ]) {
        const tag = hubHtml.match(new RegExp(`<button[^>]*data-testid="${trigger}"[^>]*>`))?.[0] ?? '';
        expect(tag).toContain('meetings-tool-trigger');
        expect(tag).toContain('max-md:min-h-11');
      }

      const chipTag = hubHtml.match(/<button[^>]*data-testid="meetings-chip-search"[^>]*>/)?.[0] ?? '';
      expect(chipTag).toContain('meetings-filter-chip');
      expect(chipTag).toContain('max-md:min-h-11');
    } finally {
      if (savedWindow !== undefined) (globalThis as { window?: unknown }).window = savedWindow;
      else delete (globalThis as { window?: unknown }).window;
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
    }

    seedMeetingDetailQueries(makeMeetingDetail(), [
      makeSegment(SEG_1_ID, 0, 5, 'Câu một'),
      makeSegment(SEG_2_ID, 5, 10, 'Câu hai'),
    ]);
    const detailHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <MeetingDetailPage />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(detailHtml).toContain('meetings-detail-loaded');

    const transcriptHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <MeetingTranscript meetingId={MEETING_1_ID} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    const lines = transcriptHtml.split('<li ').filter((chunk) => chunk.includes('data-testid="transcript-line"'));
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).toContain('meetings-transcript-line');
      expect(line).toContain('rounded-md');
    }

    // Mini-player surface toggles data-playing="true" when audio plays and clears it on pause.
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    function MiniPlayerPlayHarness() {
      const audioRef = useRef<HTMLAudioElement | null>(null);
      const videoRef = useRef<HTMLVideoElement | null>(null);
      const [isPlaying, setIsPlaying] = useState(false);
      const [currentTime, setCurrentTime] = useState<number | null>(0);
      return (
        <div>
          <audio ref={audioRef} src="blob:mock" />
          <MeetingMiniPlayer
            audioRef={audioRef}
            videoRef={videoRef}
            hasAudioSource
            hasVideoSource={false}
            isMediaLoading={false}
            currentTimeSeconds={currentTime}
            isPlaying={isPlaying}
            onTimeChange={setCurrentTime}
            onPlayingChange={setIsPlaying}
            onSeekSeconds={setCurrentTime}
            rate={1 as PlaybackRate}
            onRateChange={() => undefined}
            autoFollow
            onAutoFollowChange={() => undefined}
          />
        </div>
      );
    }

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <MiniPlayerPlayHarness />
        </IntlProvider>,
      );
    });

    const audio = container.querySelector('audio') as unknown as FakeDomNode & {
      paused: boolean;
      ended: boolean;
      duration: number;
      currentTime: number;
      play: () => Promise<void>;
      pause: () => void;
    };
    audio.paused = true;
    audio.ended = false;
    audio.duration = 90;
    audio.currentTime = 0;
    audio.play = async () => {
      audio.paused = false;
      audio.dispatchEvent({ type: 'play', bubbles: false });
    };
    audio.pause = () => {
      audio.paused = true;
      audio.dispatchEvent({ type: 'pause', bubbles: false });
    };

    const playerSurface = container.querySelector('[data-testid="meeting-mini-player"]');
    expect(playerSurface?.classList.contains('meetings-mini-player-surface')).toBe(true);
    expect(playerSurface?.getAttribute('data-playing')).toBeNull();

    const playBtn = container.querySelector('[data-testid="mini-player-play-toggle"]');
    await act(async () => {
      playBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(playerSurface?.getAttribute('data-playing')).toBe('true');

    await act(async () => {
      playBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(playerSurface?.getAttribute('data-playing')).toBeNull();
  });
});

describe('Meetings Hub keyboard search ergonomics (`/` and `Escape`) alongside `j`/`k` (#9854)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.client.clear();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('focuses and selects #meeting-search on `/`, respects input/overlay/IME/modifier/tab guards, handles Escape clear-then-blur, and keeps j/k stepping', async () => {
    seedMeetingsHubQueries([
      makeMeetingItem({ id: MEETING_1_ID, title: 'Cuộc họp một', startedAt: '2026-12-02T02:00:00.000Z' }),
      makeMeetingItem({ id: MEETING_2_ID, title: 'Cuộc họp hai', startedAt: '2026-12-01T02:00:00.000Z' }),
    ]);

    const body = domHarness.installScopedDom();
    const savedHistory = (globalThis as { history?: unknown }).history;
    const savedLocation = (globalThis as { location?: unknown }).location;
    const loc = { pathname: '/acme/meetings', search: '', hash: '' };
    (globalThis as unknown as { location: typeof loc }).location = loc;
    (globalThis as unknown as { history: { state: unknown; replaceState: (_s: unknown, _t: string, url: string) => void } }).history = {
      state: null,
      replaceState: (_s, _t, url) => {
        const q = url.indexOf('?');
        loc.search = q >= 0 ? url.slice(q) : '';
      },
    };

    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="vi" messages={catalog('vi')}>
              <MeetingsPage />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });

      const searchInput = container.querySelector('#meeting-search') as (FakeDomNode & { select?: () => void }) | null;
      expect(searchInput).not.toBeNull();
      const selectSpy = vi.fn();
      searchInput!.select = selectSpy;

      // 1. Pressing `/` on the Recorded tab (outside inputs/overlays) focuses & selects #meeting-search.
      let notPrevented = true;
      await act(async () => {
        notPrevented = body.dispatchEvent({ type: 'keydown', key: '/', bubbles: true, cancelable: true });
      });
      expect(notPrevented).toBe(false);
      expect(document.activeElement).toBe(searchInput);
      expect(selectSpy).toHaveBeenCalledTimes(1);

      // 2. Typing text then pressing Escape during IME composition does NOT clear or blur.
      await act(async () => {
        typeInput(searchInput!, 'giao ban');
      });
      expect(searchInput!.value).toBe('giao ban');

      await act(async () => {
        searchInput!.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: true, bubbles: true, cancelable: true });
      });
      expect(searchInput!.value).toBe('giao ban');
      expect(document.activeElement).toBe(searchInput);

      await act(async () => {
        searchInput!.dispatchEvent({ type: 'keydown', key: 'Escape', keyCode: 229, bubbles: true, cancelable: true });
      });
      expect(searchInput!.value).toBe('giao ban');
      expect(document.activeElement).toBe(searchInput);

      // 3. Pressing Escape inside #meeting-search with active text clears text and keeps focus.
      let escapeNotPrevented = true;
      await act(async () => {
        escapeNotPrevented = searchInput!.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
      });
      expect(escapeNotPrevented).toBe(false);
      expect(searchInput!.value).toBe('');
      expect(document.activeElement).toBe(searchInput);

      // 4. Pressing Escape again when #meeting-search is empty blurs the input.
      await act(async () => {
        escapeNotPrevented = searchInput!.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
      });
      expect(escapeNotPrevented).toBe(false);
      expect(document.activeElement).toBeNull();

      // 5. Pressing `/` with Shift (international keyboard layout) still focuses & selects #meeting-search.
      await act(async () => {
        notPrevented = body.dispatchEvent({ type: 'keydown', key: '/', shiftKey: true, bubbles: true, cancelable: true });
      });
      expect(notPrevented).toBe(false);
      expect(document.activeElement).toBe(searchInput);
      expect(selectSpy).toHaveBeenCalledTimes(2);
      searchInput!.blur();

      // 6. Modifiers, repeat, and IME suppress `/`.
      for (const init of [
        { ctrlKey: true },
        { metaKey: true },
        { altKey: true },
        { repeat: true },
        { isComposing: true },
        { keyCode: 229 },
      ]) {
        await act(async () => {
          notPrevented = body.dispatchEvent({ type: 'keydown', key: '/', bubbles: true, cancelable: true, ...init });
        });
        expect(notPrevented).toBe(true);
        expect(document.activeElement).toBeNull();
      }
      expect(selectSpy).toHaveBeenCalledTimes(2);

      // 7. Editable targets (textarea, select, contenteditable) suppress `/`.
      const textarea = new FakeDomNode(1, 'textarea');
      const selectEl = new FakeDomNode(1, 'select');
      const editableDiv = new FakeDomNode(1, 'div');
      editableDiv.setAttribute('contenteditable', 'true');
      body.appendChild(textarea);
      body.appendChild(selectEl);
      body.appendChild(editableDiv);

      for (const el of [textarea, selectEl, editableDiv]) {
        el.focus();
        await act(async () => {
          notPrevented = el.dispatchEvent({ type: 'keydown', key: '/', bubbles: true, cancelable: true });
        });
        expect(notPrevented).toBe(true);
        expect(document.activeElement).toBe(el);
      }
      textarea.parentNode?.removeChild(textarea);
      selectEl.parentNode?.removeChild(selectEl);
      editableDiv.parentNode?.removeChild(editableDiv);
      (document as unknown as { activeElement: unknown }).activeElement = null;

      // 8. Visible open overlays (dialog, popover, sheet) suppress `/`, while closed/hidden overlays do NOT.
      const dialog = new FakeDomNode(1, 'div');
      dialog.setAttribute('role', 'dialog');
      body.appendChild(dialog);
      await act(async () => {
        notPrevented = body.dispatchEvent({ type: 'keydown', key: '/', bubbles: true, cancelable: true });
      });
      expect(notPrevented).toBe(true);
      expect(document.activeElement).toBeNull();

      dialog.setAttribute('data-state', 'closed');
      await act(async () => {
        notPrevented = body.dispatchEvent({ type: 'keydown', key: '/', bubbles: true, cancelable: true });
      });
      expect(notPrevented).toBe(false);
      expect(document.activeElement).toBe(searchInput);
      searchInput!.blur();
      body.removeChild(dialog);

      // 9. Existing j/k row stepping inside the Recorded table container still works.
      const rowLinks = container.querySelectorAll('[data-meeting-row-link]');
      expect(rowLinks).toHaveLength(2);
      rowLinks[0]!.focus();
      expect(document.activeElement).toBe(rowLinks[0]);

      await act(async () => {
        notPrevented = rowLinks[0]!.dispatchEvent({ type: 'keydown', key: 'j', bubbles: true, cancelable: true });
      });
      expect(notPrevented).toBe(false);
      expect(document.activeElement).toBe(rowLinks[1]);

      await act(async () => {
        notPrevented = rowLinks[1]!.dispatchEvent({ type: 'keydown', key: 'k', bubbles: true, cancelable: true });
      });
      expect(notPrevented).toBe(false);
      expect(document.activeElement).toBe(rowLinks[0]);

      // 10. Switching away from Recorded tab disables `/` search shortcut.
      const todayTab = container.querySelector('[data-testid="meetings-tab-today"]');
      await act(async () => {
        todayTab?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      (document as unknown as { activeElement: unknown }).activeElement = null;
      await act(async () => {
        notPrevented = body.dispatchEvent({ type: 'keydown', key: '/', bubbles: true, cancelable: true });
      });
      expect(notPrevented).toBe(true);
      expect(document.activeElement).toBeNull();
    } finally {
      if (savedHistory !== undefined) (globalThis as { history?: unknown }).history = savedHistory;
      else delete (globalThis as { history?: unknown }).history;
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
    }
  });
});
