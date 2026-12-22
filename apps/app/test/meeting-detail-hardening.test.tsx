// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for MeetingDetailPage and MeetingTitleRename (#11444):
// cross-org/cross-meeting scope fencing and state resets, media teardown on org switch and revocation,
// synchronous submit locks, viewer/recorder reader filtering, scoped cache invalidations,
// safe finite-date formatting, closed enum allowlists, BiDi/surrogate-safe roadmap excerpt sanitization,
// useId()-scoped DOM IDs, and 44 px mobile touch targets.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MeetingDetail } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { formatDate } from '../src/lib/format.ts';
import type { RoadmapSignalSourcePrefill } from '../src/components/roadmap-signal-modal.tsx';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Deferred<T = unknown> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function createDeferred<T = unknown>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const MEETING_A = '00000000-0000-4000-8000-000000011444';
const MEETING_B = '00000000-0000-4000-8000-000000011445';
const RECORDER_ID = '11111111-1111-4111-8111-111111111111';
const MEMBER_LAN = '22222222-2222-4222-8222-222222222222';
const MEMBER_NAM = '33333333-3333-4333-8333-333333333333';
const VIEWER_MAI = '44444444-4444-4444-8444-444444444444';
const ADMIN_HUY = '55555555-5555-4555-8555-555555555555';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  slug: 'org-a',
  meetingId: '00000000-0000-4000-8000-000000011444',
  navigateCalls: [] as Array<Record<string, unknown>>,
  toasts: [] as Array<{ message: string; tone?: string | undefined }>,
  invalidatedKeys: [] as unknown[],
  renameCalls: [] as Array<Record<string, unknown>>,
  renameHandler: null as null | ((input: Record<string, unknown>) => Promise<Record<string, unknown>>),
  deleteCalls: [] as Array<Record<string, unknown>>,
  deleteHandler: null as null | ((input: Record<string, unknown>) => Promise<Record<string, unknown>>),
  ownerDeleteCalls: [] as Array<Record<string, unknown>>,
  ownerDeleteHandler: null as null | ((input: Record<string, unknown>) => Promise<Record<string, unknown>>),
  addReaderCalls: [] as Array<Record<string, unknown>>,
  addReaderHandler: null as null | ((input: Record<string, unknown>) => Promise<Record<string, unknown>>),
  removeReaderCalls: [] as Array<Record<string, unknown>>,
  removeReaderHandler: null as null | ((input: Record<string, unknown>) => Promise<Record<string, unknown>>),
  apiFetchMock: vi.fn(),
  fetchVideoTicketMock: vi.fn(),
  lastRoadmapPrefill: null as RoadmapSignalSourcePrefill | null,
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:3000',
  apiUrl: (path: string, origin = '') => `${origin}${path}`,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone?: string) => {
    state.toasts.push({ message, tone });
    return state.toasts.length;
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const qc = new QC({
    defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } },
  });
  const origInvalidate = qc.invalidateQueries.bind(qc);
  qc.invalidateQueries = ((filters?: { queryKey?: unknown }) => {
    if (filters?.queryKey !== undefined) state.invalidatedKeys.push(filters.queryKey);
    return origInvalidate(filters as Parameters<QueryClient['invalidateQueries']>[0]);
  }) as QueryClient['invalidateQueries'];
  state.client = qc;

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => ({
            queryKey: opts?.input !== undefined && Object.keys(opts.input).length > 0 ? [...path, opts.input] : path,
            queryFn: async () => new Promise(() => undefined),
          });
        }
        if (prop === 'key' || prop === 'queryKey') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async (input?: Record<string, unknown>) => {
            const route = path.join('.');
            const payload = input ?? {};
            if (route === 'meetings.rename') {
              state.renameCalls.push(payload);
              if (state.renameHandler) return state.renameHandler(payload);
              return { meetingId: String(payload.meetingId ?? MEETING_A), title: String(payload.title ?? '') };
            }
            if (route === 'meetings.delete') {
              state.deleteCalls.push(payload);
              if (state.deleteHandler) return state.deleteHandler(payload);
              return { deleted: true };
            }
            if (route === 'meetings.ownerDelete') {
              state.ownerDeleteCalls.push(payload);
              if (state.ownerDeleteHandler) return state.ownerDeleteHandler(payload);
              return { deleted: true };
            }
            if (route === 'meetings.readers.add') {
              state.addReaderCalls.push(payload);
              if (state.addReaderHandler) return state.addReaderHandler(payload);
              return { added: true };
            }
            if (route === 'meetings.readers.remove') {
              state.removeReaderCalls.push(payload);
              if (state.removeReaderHandler) return state.removeReaderHandler(payload);
              return { removed: true };
            }
            return {};
          };
        }
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    queryClient: qc,
    errorMessage: (e: unknown) => {
      if (e instanceof Error) return e.message;
      if (e && typeof e === 'object' && 'message' in e && typeof (e as { message?: unknown }).message === 'string') {
        return (e as { message: string }).message;
      }
      return String(e);
    },
    apiFetch: (...args: unknown[]) => state.apiFetchMock(...args),
    fetchVideoTicket: (...args: unknown[]) => state.fetchVideoTicketMock(...args),
    isStepUpRequired: (e: unknown) =>
      Boolean(e && typeof e === 'object' && (e as { code?: unknown }).code === 'STEP_UP_REQUIRED'),
    getCurrentOrg: () => state.slug,
    setCurrentOrg: vi.fn(),
    assembleLivePieces: vi.fn(),
    claimImportedMedia: vi.fn(async () => undefined),
    claimImportedTranscript: vi.fn(async () => undefined),
    uploadMeetingMedia: vi.fn(),
    extractMeetingTranscriptDocx: vi.fn(),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'meetings', 'projects'], aiEnabled: false }),
}));

vi.mock('../src/i18n/provider.tsx', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useLocaleSetting: () => ({ locale: 'en' as const, setLocale: () => undefined }),
  useFormat: () => ({
    date: (v: string | null | undefined) => formatDate(v, 'en'),
    dateTime: (v: string | null | undefined) => (v ? `dt:${v.slice(0, 16)}` : ''),
    time: (v: string | null | undefined) => (v ? `t:${v.slice(11, 16)}` : ''),
    weekdayShort: () => 'Mon',
    number: (v: number | bigint | string) => String(v),
    decimal: (v: string) => v,
    aiAmount: (v: string) => `$${v}`,
    money: (amount: string | null | undefined, currency = 'VND') => `${amount ?? ''} ${currency}`,
    fileSize: (bytes: number) => `${bytes} B`,
    monthYear: (v: string) => v.slice(0, 7),
  }),
}));

vi.mock('../src/components/confirm-dialog.tsx', async () => {
  const { createElement } = await import('react');
  return {
    ConfirmDialog: ({
      open,
      onOpenChange,
      title,
      confirm,
      onConfirm,
    }: {
      open?: boolean;
      onOpenChange?: (next: boolean) => void;
      title: string;
      confirm: string;
      onConfirm: () => void;
    }) =>
      open
        ? createElement(
            'div',
            { 'data-testid': 'mock-confirm-dialog', 'data-title': title },
            createElement('button', { type: 'button', 'data-testid': 'mock-confirm-action', onClick: onConfirm }, confirm),
            createElement(
              'button',
              { type: 'button', 'data-testid': 'mock-confirm-close', onClick: () => onOpenChange?.(false) },
              'Close',
            ),
          )
        : null,
  };
});

vi.mock('../src/components/two-factor.tsx', async () => {
  const { createElement } = await import('react');
  return {
    StepUpPrompt: ({
      action,
      onVerified,
      onCancel,
    }: {
      action: string;
      onVerified: () => void;
      onCancel: () => void;
    }) =>
      createElement(
        'div',
        { 'data-testid': 'mock-stepup-prompt', 'data-action': action },
        createElement('button', { type: 'button', 'data-testid': 'mock-stepup-verify', onClick: onVerified }, 'Verify'),
        createElement('button', { type: 'button', 'data-testid': 'mock-stepup-cancel', onClick: onCancel }, 'Cancel'),
      ),
  };
});

vi.mock('../src/components/roadmap-signal-modal.tsx', () => ({
  RoadmapSignalModal: ({ prefillSource }: { prefillSource?: RoadmapSignalSourcePrefill }) => {
    state.lastRoadmapPrefill = prefillSource ?? null;
    return null;
  },
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: state.slug, id: state.meetingId }),
    useSearch: () => ({}),
    useNavigate: () => (opts: Record<string, unknown>) => {
      state.navigateCalls.push(opts);
      return Promise.resolve();
    },
    Link: ({
      children,
      to,
      params,
      ...rest
    }: { children?: ReactNode; to: string; params?: Record<string, string> } & Record<string, unknown>) =>
      createElement(
        'a',
        { href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest },
        children,
      ),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  MeetingDetailPage,
  MeetingTitleRename,
  ROADMAP_QUOTE_EXCERPT_MAX,
  eligibleMeetingReaderMembers,
  formatSafeMeetingDate,
  resolveConsentMethodKey,
  resolveMeetingStatus,
  sanitizeRoadmapQuoteExcerpt,
} = await import('../src/routes/meeting-detail.tsx');

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  fakeValueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  for (const opt of node.querySelectorAll('option')) {
    opt.selected = opt.value === nextValue;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
}

function findAncestorForm(node: FakeDomNode): FakeDomNode {
  let cur = node.parentNode;
  while (cur && cur.tagName !== 'FORM') {
    cur = cur.parentNode;
  }
  if (!cur) throw new Error('Expected ancestor FORM element');
  return cur;
}

function getReadersSelect(root: FakeDomNode): FakeDomNode {
  const settingsPanel = root.querySelector('[data-testid="meeting-detail-panel-settings"]');
  if (!settingsPanel) throw new Error('Expected meeting-detail-panel-settings');
  const select = settingsPanel.querySelector('select');
  if (!select) throw new Error('Expected Readers select element');
  return select;
}

function createMeetingDomHarness(getPathname: () => string) {
  let savedLocation: { had: boolean; value: unknown } | null = null;
  const domHarness = createScopedDomHarness(() => {
    if (savedLocation) {
      if (savedLocation.had) (globalThis as Record<string, unknown>).location = savedLocation.value;
      else delete (globalThis as Record<string, unknown>).location;
      savedLocation = null;
    }
  });
  return {
    domHarness,
    install: () => {
      const body = domHarness.installScopedDom();
      if (!savedLocation) {
        savedLocation = {
          had: 'location' in globalThis,
          value: (globalThis as Record<string, unknown>).location,
        };
      }
      (globalThis as unknown as { location: { pathname: string; search: string; hash: string } }).location = {
        pathname: getPathname(),
        search: '',
        hash: '',
      };
      return body;
    },
  };
}

function submitForm(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }
  });
}

function makeMeetingDetail(id: string, over: Partial<MeetingDetail> = {}): MeetingDetail {
  return {
    id,
    title: `Meeting ${id.slice(-4)}`,
    language: 'vi',
    visibility: 'attendees',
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
    hasAudio: false,
    hasVideo: false,
    hasTranscript: false,
    platform: 'meet',
    readersCount: 1,
    createdAt: '2026-12-01T02:00:00.000Z',
    updatedAt: '2026-12-01T02:30:00.000Z',
    consentMethod: 'told_at_start',
    consentConfirmedBy: RECORDER_ID,
    consentConfirmedAt: '2026-12-01T01:59:00.000Z',
    consentNoticeVersion: '2026-11-v1',
    recordingStopReason: null,
    platformTranscriptCut: false,
    readers: [MEMBER_LAN],
    videoRetentionDate: null,
    isRecorder: true,
    minutesTemplate: null,
    ...over,
  };
}

function seedDetailQueries(
  meeting: MeetingDetail,
  role: 'owner' | 'admin' | 'member' | 'viewer' = 'member',
  summaryText?: string,
): void {
  state.client.setQueryData(['me', 'get'], { userId: RECORDER_ID });
  state.client.setQueryData(['meetings', 'get', { meetingId: meeting.id }], meeting);
  state.client.setQueryData(['org', 'get'], {
    role,
    name: 'Acme',
    members: [
      { userId: RECORDER_ID.toUpperCase(), displayName: 'Recorder An', email: 'an@example.com', role: 'member' },
      { userId: MEMBER_LAN, displayName: 'Lan', email: 'lan@example.com', role: 'member' },
      { userId: MEMBER_NAM, displayName: 'Nam', email: 'nam@example.com', role: 'member' },
      { userId: VIEWER_MAI, displayName: 'Viewer Mai', email: 'mai@example.com', role: 'viewer' },
      { userId: ADMIN_HUY, displayName: 'Admin Huy', email: 'huy@example.com', role: 'admin' },
    ],
    permissions: [],
    approvalPreset: 'founder',
    approvalPolicyVersion: 1,
  });
  state.client.setQueryData(['meetings', 'links', 'list', { meetingId: meeting.id }], []);
  state.client.setQueryData(['meetings', 'transcript', 'get', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    isRecorder: meeting.isRecorder,
    stage: 'published',
    segments: [],
  });
  state.client.setQueryData(['meetings', 'transcript', 'status', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    enabled: false,
    state: 'none',
    runId: null,
    errorCode: null,
  });
  state.client.setQueryData(['meetings', 'transcript', 'redactCandidates', { meetingId: meeting.id }], {
    candidates: [],
    truncated: false,
  });
  state.client.setQueryData(['meetings', 'highlight', 'list', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    highlights: [],
  });
  state.client.setQueryData(['meetings', 'results', 'get', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    isRecorder: meeting.isRecorder,
    draft: null,
    published: summaryText !== undefined ? { summary: summaryText, decisions: [], nextSteps: [] } : null,
    items: [],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
  });
  state.client.setQueryData(['meetings', 'results', 'chaptersGet', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    isRecorder: meeting.isRecorder,
    draft: [],
    published: [],
  });
  state.client.setQueryData(['meetings', 'title', 'status', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    enabled: false,
    reason: 'off',
  });
  state.client.setQueryData(['meetings', 'label', 'list', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    labels: [],
  });
  state.client.setQueryData(['meetings', 'results', 'notesGet', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    body: '',
  });
}

function findButtonByText(root: FakeDomNode, text: string): FakeDomNode | undefined {
  return root.querySelectorAll('button').find((btn) => btn.textContent.trim() === text);
}

describe('meeting-detail pure hardening helpers (#11444)', () => {
  it('formats only real finite calendar dates and catches throwing formatters', () => {
    expect(formatSafeMeetingDate('2026-12-01T02:00:00.000Z', (v) => formatDate(v, 'en'))).toBe('01/12/2026');
    expect(formatSafeMeetingDate('2028-02-29', (v) => formatDate(v, 'en'))).toBe('29/02/2028');
    expect(formatSafeMeetingDate('2026-02-29', (v) => formatDate(v, 'en'))).toBe('');
    expect(formatSafeMeetingDate('2026-02-30T00:00:00Z', (v) => formatDate(v, 'en'))).toBe('');
    expect(formatSafeMeetingDate('2026-12-01T99:99:00Z', (v) => formatDate(v, 'en'))).toBe('');
    expect(formatSafeMeetingDate('0000-01-01', (v) => formatDate(v, 'en'))).toBe('');
    expect(formatSafeMeetingDate('not-a-date', (v) => formatDate(v, 'en'))).toBe('');
    expect(formatSafeMeetingDate('', (v) => formatDate(v, 'en'))).toBe('');
    expect(formatSafeMeetingDate(null, (v) => formatDate(v, 'en'))).toBe('');
    expect(formatSafeMeetingDate(undefined, (v) => formatDate(v, 'en'))).toBe('');
    expect(
      formatSafeMeetingDate('2026-12-01T02:00:00.000Z', () => {
        throw new RangeError('boom');
      }),
    ).toBe('');
  });

  it('guards meeting status and consentMethod lookups via Object.hasOwn closed allowlists', () => {
    expect(resolveMeetingStatus('ready')).toEqual({ key: 'ready', variant: 'default' });
    expect(resolveMeetingStatus('processing')).toEqual({ key: 'processing', variant: 'secondary' });
    expect(resolveMeetingStatus('completed')).toEqual({ key: 'completed', variant: 'default' });
    expect(resolveMeetingStatus('error')).toEqual({ key: 'error', variant: 'destructive' });
    expect(resolveMeetingStatus('unknown_status')).toEqual({ key: null, variant: 'outline' });
    expect(resolveMeetingStatus('__proto__')).toEqual({ key: null, variant: 'outline' });
    expect(resolveMeetingStatus('toString')).toEqual({ key: null, variant: 'outline' });
    expect(resolveMeetingStatus('constructor')).toEqual({ key: null, variant: 'outline' });

    expect(resolveConsentMethodKey('told_at_start')).toBe('toldAtStart');
    expect(resolveConsentMethodKey('in_invite')).toBe('inInvite');
    expect(resolveConsentMethodKey('in_writing')).toBe('inWriting');
    expect(resolveConsentMethodKey('in_call_chat')).toBe('inCallChat');
    expect(resolveConsentMethodKey('platform_notice')).toBe('platformNotice');
    expect(resolveConsentMethodKey('unknown_method')).toBeNull();
    expect(resolveConsentMethodKey('__proto__')).toBeNull();
    expect(resolveConsentMethodKey('constructor')).toBeNull();
  });

  it('sanitizes RoadmapSignalModal quoteExcerpt: strips controls/BiDi/tags/lone surrogates, normalizes NFC, never splits surrogate pairs', () => {
    const dirty = '\u0000\u202EHello\u202C\u200B\u{E0041}\uD83D\tVie\u0323\u0302t\uDC00\u3164\u2066World\u2069';
    expect(sanitizeRoadmapQuoteExcerpt(dirty)).toBe('Hello ViệtWorld');

    // Only invisible/control chars and genuinely lone surrogates (low before high) yields null.
    expect(sanitizeRoadmapQuoteExcerpt('\u202E\u200B\u0000\uDC00\uD83D\u3164   ')).toBeNull();
    expect(sanitizeRoadmapQuoteExcerpt('')).toBeNull();
    expect(sanitizeRoadmapQuoteExcerpt(null)).toBeNull();

    // Boundary surrogate test: 999 ASCII chars + 2-code-unit emoji would be split by naive .slice(0, 1000).
    const nearBoundary = `${'a'.repeat(ROADMAP_QUOTE_EXCERPT_MAX - 1)}🚀tail`;
    const clipped = sanitizeRoadmapQuoteExcerpt(nearBoundary, ROADMAP_QUOTE_EXCERPT_MAX);
    expect(clipped).toBe('a'.repeat(ROADMAP_QUOTE_EXCERPT_MAX - 1));
    expect(clipped!.length).toBeLessThanOrEqual(ROADMAP_QUOTE_EXCERPT_MAX);
    expect(/[\uD800-\uDFFF]/.test(clipped!)).toBe(false);

    // Pure emoji sequence keeps whole surrogate pairs within the 1000 UTF-16 unit cap.
    const emojiFlood = '🚀'.repeat(600);
    const clippedEmoji = sanitizeRoadmapQuoteExcerpt(emojiFlood, ROADMAP_QUOTE_EXCERPT_MAX)!;
    expect(clippedEmoji).toBe('🚀'.repeat(500));
    expect(clippedEmoji.length).toBe(1000);
  });

  it('filters out viewer-role members, existing readers, and recorder case-insensitively', () => {
    const members = [
      { userId: RECORDER_ID.toUpperCase(), role: 'member' },
      { userId: MEMBER_LAN.toUpperCase(), role: 'member' },
      { userId: VIEWER_MAI, role: 'viewer' },
      { userId: MEMBER_NAM, role: 'member' },
      { userId: ADMIN_HUY, role: 'admin' },
    ];
    const eligible = eligibleMeetingReaderMembers(members, [MEMBER_LAN.toLowerCase()], RECORDER_ID.toLowerCase());
    expect(eligible.map((m) => m.userId)).toEqual([MEMBER_NAM, ADMIN_HUY]);
  });
});

describe('MeetingTitleRename and MeetingDetailPage runtime hardening (#11444)', () => {
  const { domHarness, install } = createMeetingDomHarness(() => `/${state.slug}/meetings/${state.meetingId}`);

  beforeEach(() => {
    state.client.clear();
    state.slug = 'org-a';
    state.meetingId = MEETING_A;
    state.navigateCalls = [];
    state.toasts = [];
    state.invalidatedKeys = [];
    state.renameCalls = [];
    state.renameHandler = null;
    state.deleteCalls = [];
    state.deleteHandler = null;
    state.ownerDeleteCalls = [];
    state.ownerDeleteHandler = null;
    state.addReaderCalls = [];
    state.addReaderHandler = null;
    state.removeReaderCalls = [];
    state.removeReaderHandler = null;
    state.apiFetchMock.mockReset();
    state.fetchVideoTicketMock.mockReset();
    state.lastRoadmapPrefill = null;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  async function mountNode(element: ReactNode) {
    const body = install();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const render = async (next: ReactNode) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
              {next}
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };
    await render(element);
    return { container, root, render };
  }

  it('fences MeetingTitleRename across meeting switch, uses submitted variables fallback, and scopes meetings.get invalidation', async () => {
    const deferred = createDeferred<Record<string, unknown>>();
    state.renameHandler = () => deferred.promise;
    state.client.setQueryData(['meetings', 'get', { meetingId: MEETING_A }], makeMeetingDetail(MEETING_A, { title: 'Title A' }));
    state.client.setQueryData(['meetings', 'get', { meetingId: MEETING_B }], makeMeetingDetail(MEETING_B, { title: 'Title B' }));

    const { container, render } = await mountNode(
      <MeetingTitleRename meetingId={MEETING_A} orgSlug="org-a" title="Title A" canRename />,
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-rename-button"]')!);
    });
    await act(async () => {
      setInputValue(container.querySelector('[data-testid="meeting-rename-input"]')!, 'Renamed A');
    });
    // Synchronous double submit fires only one rename RPC.
    await act(async () => {
      const form = container.querySelector('[data-testid="meeting-rename-form"]')!;
      submitForm(form);
      submitForm(form);
    });
    expect(state.renameCalls).toHaveLength(1);

    // Switch to Meeting B (same org) before Meeting A's rename resolves.
    await render(<MeetingTitleRename meetingId={MEETING_B} orgSlug="org-a" title="Title B" canRename />);

    // Late resolution for Meeting A still refreshes Meeting A's cache/list in the same org,
    // without toasting or touching Meeting B's cache/state.
    deferred.resolve({ meetingId: MEETING_A, title: 'Renamed A' });
    await flushAsync();
    expect(state.toasts).toHaveLength(0);
    const staleSwitchKeys = state.invalidatedKeys.map((k) => JSON.stringify(k));
    expect(staleSwitchKeys).toContain(`["meetings","get",{"meetingId":"${MEETING_A}"}]`);
    expect(staleSwitchKeys).toContain('["meetings","list"]');
    expect(staleSwitchKeys).not.toContain('["meetings","get"]');
    expect((state.client.getQueryData(['meetings', 'get', { meetingId: MEETING_A }]) as MeetingDetail).title).toBe('Renamed A');
    expect((state.client.getQueryData(['meetings', 'get', { meetingId: MEETING_B }]) as MeetingDetail).title).toBe('Title B');

    // Now rename Meeting B with a response that omits `title`: fallback uses submitted `variables.title` and scopes meetings.get invalidation.
    state.invalidatedKeys = [];
    state.renameHandler = async () => ({ meetingId: MEETING_B });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-rename-button"]')!);
    });
    await act(async () => {
      setInputValue(container.querySelector('[data-testid="meeting-rename-input"]')!, '  Clean B Title  ');
    });
    await act(async () => {
      submitForm(container.querySelector('[data-testid="meeting-rename-form"]')!);
    });
    await flushAsync();

    expect((state.client.getQueryData(['meetings', 'get', { meetingId: MEETING_B }]) as MeetingDetail).title).toBe(
      'Clean B Title',
    );
    const keyStrings = state.invalidatedKeys.map((k) => JSON.stringify(k));
    expect(keyStrings).toContain(`["meetings","get",{"meetingId":"${MEETING_B}"}]`);
    expect(keyStrings).not.toContain('["meetings","get"]');
    expect(state.toasts).toHaveLength(1);
  });

  it('resets reader/delete/step-up state on slug or id switch and suppresses stale delete/reader callbacks and navigate hijacks', async () => {
    const deleteDeferred = createDeferred<Record<string, unknown>>();
    const addReaderDeferred = createDeferred<Record<string, unknown>>();
    state.deleteHandler = () => deleteDeferred.promise;
    state.addReaderHandler = () => addReaderDeferred.promise;

    seedDetailQueries(makeMeetingDetail(MEETING_A, { isRecorder: true }), 'member');
    seedDetailQueries(makeMeetingDetail(MEETING_B, { isRecorder: true }), 'member');

    const { container, render } = await mountNode(<MeetingDetailPage />);

    // Select reader + trigger addReader + open delete dialog + confirm delete.
    const select = getReadersSelect(container);
    await act(async () => {
      setSelectValue(select, MEMBER_NAM);
    });
    await act(async () => {
      submitForm(findAncestorForm(select));
    });
    expect(state.addReaderCalls).toHaveLength(1);

    const deleteBtn = findButtonByText(container, en.meetings.detail.delete)!;
    await act(async () => {
      clickNode(deleteBtn);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="mock-confirm-action"]')!);
    });
    expect(state.deleteCalls).toHaveLength(1);

    // Switch org (slug) and bump cache epoch (as enterOrg does) while both RPCs are still in flight.
    bumpCacheEpoch(state.client);
    state.slug = 'org-b';
    await render(<MeetingDetailPage />);
    await flushAsync();

    // Dialog and reader draft are reset.
    expect(container.querySelector('[data-testid="mock-confirm-dialog"]')).toBeNull();
    expect(getReadersSelect(container).value).toBe('');
    expect(findButtonByText(container, en.meetings.detail.addReader)?.disabled).toBe(true);

    // Late resolutions/rejections from org-a must NOT navigate, toast, set readerError, or invalidate org-b queries.
    deleteDeferred.resolve({ deleted: true });
    addReaderDeferred.reject(new Error('Stale Org A reader error'));
    await flushAsync();

    expect(state.navigateCalls).toHaveLength(0);
    expect(state.toasts).toHaveLength(0);
    expect(state.invalidatedKeys).toHaveLength(0);
    expect(container.textContent).not.toContain('Stale Org A reader error');
  });

  it('keeps same-org cache invalidation on unmount during pending delete while suppressing toast and navigate', async () => {
    const deleteDeferred = createDeferred<Record<string, unknown>>();
    state.deleteHandler = () => deleteDeferred.promise;
    seedDetailQueries(makeMeetingDetail(MEETING_A, { isRecorder: true }), 'member');

    const { container, root } = await mountNode(<MeetingDetailPage />);
    await act(async () => {
      clickNode(findButtonByText(container, en.meetings.detail.delete)!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="mock-confirm-action"]')!);
    });
    expect(state.deleteCalls).toHaveLength(1);

    // User clicks Back and unmounts the detail page before the delete commits in the same org.
    await act(async () => {
      root.unmount();
    });
    domHarness.setMountedRoot(null);

    deleteDeferred.resolve({ deleted: true });
    await flushAsync();

    expect(state.invalidatedKeys.map((k) => JSON.stringify(k))).toContain('["meetings"]');
    expect(state.navigateCalls).toHaveLength(0);
    expect(state.toasts).toHaveLength(0);
  });

  it('tears down media audioUrl/videoUrl and aborts fetch on org switch and on meetingQuery error (access revocation)', async () => {
    const savedCreateObjectURL = URL.createObjectURL;
    const savedRevokeObjectURL = URL.revokeObjectURL;
    const revokeSpy = vi.fn();
    let blobSeq = 0;
    URL.createObjectURL = vi.fn(() => `blob:audio-${++blobSeq}`);
    URL.revokeObjectURL = revokeSpy;

    const signals: AbortSignal[] = [];
    state.apiFetchMock.mockImplementation((_path: string, init?: RequestInit) => {
      if (init?.signal) signals.push(init.signal);
      return Promise.resolve({ blob: async () => new Blob(['audio-bytes'], { type: 'audio/webm' }) });
    });
    state.fetchVideoTicketMock.mockImplementation(async (meetingId: string) => ({
      ticket: `ticket-${state.slug}-${meetingId}`,
      expiresInSeconds: 600,
    }));

    try {
      seedDetailQueries(makeMeetingDetail(MEETING_A, { hasAudio: true, hasVideo: true }), 'member');
      const { container, render } = await mountNode(<MeetingDetailPage />);
      await flushAsync();

      expect(container.querySelector('audio')?.getAttribute('src')).toBe('blob:audio-1');
      expect(container.querySelector('video')?.getAttribute('src')).toContain(`ticket-org-a-${MEETING_A}`);

      // Switch org (slug changes while meetingId stays the same): old blob URL revoked and fresh media fetched.
      state.slug = 'org-b';
      await render(<MeetingDetailPage />);
      await flushAsync();

      expect(revokeSpy).toHaveBeenCalledWith('blob:audio-1');
      expect(signals[0]?.aborted).toBe(true);
      expect(container.querySelector('video')?.getAttribute('src')).toContain(`ticket-org-b-${MEETING_A}`);

      // Access revocation (meetingQuery error): media players unmount and second blob URL is revoked immediately.
      const query = state.client.getQueryCache().find({ queryKey: ['meetings', 'get', { meetingId: MEETING_A }] });
      await act(async () => {
        query?.setState({ status: 'error', error: new Error('FORBIDDEN') });
      });
      await flushAsync();

      expect(revokeSpy).toHaveBeenCalledWith('blob:audio-2');
      expect(signals[1]?.aborted).toBe(true);
      expect(container.querySelector('audio')).toBeNull();
      expect(container.querySelector('video')).toBeNull();
    } finally {
      URL.createObjectURL = savedCreateObjectURL;
      URL.revokeObjectURL = savedRevokeObjectURL;
    }
  });

  it('guards Delete, Owner Delete, Step-Up verify, Add Reader, and Remove Reader with synchronous submit locks and scoped reader invalidation', async () => {
    // 1. Recorder Delete double-click lock.
    const deleteDeferred = createDeferred<Record<string, unknown>>();
    state.deleteHandler = () => deleteDeferred.promise;
    seedDetailQueries(makeMeetingDetail(MEETING_A, { isRecorder: true }), 'member');

    const { container, render } = await mountNode(<MeetingDetailPage />);
    await act(async () => {
      clickNode(findButtonByText(container, en.meetings.detail.delete)!);
    });
    await act(async () => {
      const confirmBtn = container.querySelector('[data-testid="mock-confirm-action"]')!;
      clickNode(confirmBtn);
      clickNode(confirmBtn);
    });
    expect(state.deleteCalls).toHaveLength(1);
    deleteDeferred.reject(new Error('Delete failed'));
    await flushAsync();

    // 2. Add Reader double-submit lock + scoped invalidation.
    const addDeferred = createDeferred<Record<string, unknown>>();
    state.addReaderHandler = () => addDeferred.promise;
    const select = getReadersSelect(container);
    await act(async () => {
      setSelectValue(select, MEMBER_NAM);
    });
    await act(async () => {
      const form = findAncestorForm(select);
      submitForm(form);
      submitForm(form);
    });
    expect(state.addReaderCalls).toHaveLength(1);
    state.invalidatedKeys = [];
    addDeferred.resolve({ added: true });
    await flushAsync();

    const addKeys = state.invalidatedKeys.map((k) => JSON.stringify(k));
    expect(addKeys).toContain(`["meetings","get",{"meetingId":"${MEETING_A}"}]`);
    expect(addKeys).toContain('["meetings","list"]');
    expect(addKeys).not.toContain('["meetings"]');

    // 3. Remove Reader double-click lock + scoped invalidation.
    const removeDeferred = createDeferred<Record<string, unknown>>();
    state.removeReaderHandler = () => removeDeferred.promise;
    const removeBtn = findButtonByText(container, en.meetings.detail.removeReader)!;
    await act(async () => {
      clickNode(removeBtn);
      clickNode(removeBtn);
    });
    expect(state.removeReaderCalls).toHaveLength(1);
    state.invalidatedKeys = [];
    removeDeferred.resolve({ removed: true });
    await flushAsync();

    const removeKeys = state.invalidatedKeys.map((k) => JSON.stringify(k));
    expect(removeKeys).toContain(`["meetings","get",{"meetingId":"${MEETING_A}"}]`);
    expect(removeKeys).toContain('["meetings","list"]');
    expect(removeKeys).not.toContain('["meetings"]');

    // 4. Owner Delete double-click lock + Step-Up onVerified double-click lock.
    state.meetingId = MEETING_B;
    seedDetailQueries(makeMeetingDetail(MEETING_B, { isRecorder: false }), 'owner');
    const firstOwnerDelete = createDeferred<Record<string, unknown>>();
    const retryOwnerDelete = createDeferred<Record<string, unknown>>();
    let ownerAttempt = 0;
    state.ownerDeleteHandler = () => {
      ownerAttempt += 1;
      return ownerAttempt === 1 ? firstOwnerDelete.promise : retryOwnerDelete.promise;
    };

    await render(<MeetingDetailPage />);
    const ownerDeleteBtn = findButtonByText(container, en.meetings.detail.ownerDelete)!;
    expect(ownerDeleteBtn.className).toContain('max-md:min-h-11');

    await act(async () => {
      clickNode(ownerDeleteBtn);
    });
    await act(async () => {
      const confirmBtn = container.querySelector('[data-testid="mock-confirm-action"]')!;
      clickNode(confirmBtn);
      clickNode(confirmBtn);
    });
    expect(state.ownerDeleteCalls).toHaveLength(1);

    // Server requires step-up; StepUpPrompt renders; double-clicking Verify fires at most one retry RPC.
    firstOwnerDelete.reject(Object.assign(new Error('Step up'), { code: 'STEP_UP_REQUIRED' }));
    await flushAsync();

    const verifyBtn = container.querySelector('[data-testid="mock-stepup-verify"]')!;
    expect(verifyBtn).not.toBeNull();
    await act(async () => {
      clickNode(verifyBtn);
      clickNode(verifyBtn);
    });
    expect(state.ownerDeleteCalls).toHaveLength(2);

    retryOwnerDelete.resolve({ deleted: true });
    await flushAsync();
    expect(state.navigateCalls).toHaveLength(1);
  });

  it('filters viewer/recorder readers, renders invalid dates/enums/excerpts safely, and enforces useId() IDs and 44px mobile touch targets', async () => {
    const dirtySummary = `\u202E\u0000${'x'.repeat(999)}🚀extra`;
    const weirdMeeting = makeMeetingDetail(MEETING_A, {
      isRecorder: true,
      visibility: 'attendees',
      createdAt: '2026-02-30T99:99:99Z',
      consentConfirmedAt: 'not-a-date',
      status: '__proto__' as unknown as MeetingDetail['status'],
      consentMethod: 'constructor' as unknown as MeetingDetail['consentMethod'],
    });
    seedDetailQueries(weirdMeeting, 'member', dirtySummary);

    // Mount two MeetingDetailPage instances side-by-side to prove useId() produces distinct scoped IDs.
    const { container } = await mountNode(
      <div>
        <div data-testid="instance-1">
          <MeetingDetailPage />
        </div>
        <div data-testid="instance-2">
          <MeetingDetailPage />
        </div>
      </div>,
    );

    const inst1 = container.querySelector('[data-testid="instance-1"]')!;
    const inst2 = container.querySelector('[data-testid="instance-2"]')!;

    // Unknown status / consentMethod never render raw missing-key strings or prototype names.
    expect(inst1.textContent).not.toContain('status.__proto__');
    expect(inst1.textContent).not.toContain('form.undefined');
    expect(inst1.textContent).not.toContain('not-a-date');
    expect(inst1.textContent).not.toContain('2026-02-30');

    // Sanitized quoteExcerpt passed to RoadmapSignalModal has no BiDi/controls and no split surrogate pair.
    expect(state.lastRoadmapPrefill?.quoteExcerpt).toBe('x'.repeat(999));

    // Readers dropdown excludes viewer (VIEWER_MAI), existing reader (MEMBER_LAN), and recorder (RECORDER_ID, case-insensitive).
    const select1 = getReadersSelect(inst1);
    const optionValues = select1.querySelectorAll('option').map((o) => o.value);
    expect(optionValues).toEqual(['', MEMBER_NAM, ADMIN_HUY]);

    // Scoped DOM IDs via useId(): no hardcoded reader-user-id or reader-name-*, and distinct across instances.
    expect(container.querySelector('#reader-user-id')).toBeNull();
    expect(container.querySelector(`[id="reader-name-${MEMBER_LAN}"]`)).toBeNull();

    const selectId1 = select1.getAttribute('id');
    const selectId2 = getReadersSelect(inst2).getAttribute('id');
    expect(selectId1).toBeTruthy();
    expect(selectId2).toBeTruthy();
    expect(selectId1).not.toBe(selectId2);
    expect(inst1.querySelector(`label[for="${selectId1}"]`)).not.toBeNull();
    expect(inst2.querySelector(`label[for="${selectId2}"]`)).not.toBeNull();

    const removeBtn1 = findButtonByText(inst1, en.meetings.detail.removeReader)!;
    const removeBtn2 = findButtonByText(inst2, en.meetings.detail.removeReader)!;
    const desc1 = removeBtn1.getAttribute('aria-describedby');
    const desc2 = removeBtn2.getAttribute('aria-describedby');
    expect(desc1).toBeTruthy();
    expect(desc2).toBeTruthy();
    expect(desc1).not.toBe(desc2);
    expect(inst1.querySelector(`[id="${desc1}"]`)?.textContent).toBe('Lan');
    expect(inst2.querySelector(`[id="${desc2}"]`)?.textContent).toBe('Lan');

    // 44px mobile touch targets (`max-md:min-h-11`) on Delete, NativeSelect, Add Reader, and Remove Reader.
    const deleteBtn1 = findButtonByText(inst1, en.meetings.detail.delete)!;
    const addReaderBtn1 = findButtonByText(inst1, en.meetings.detail.addReader)!;
    expect(deleteBtn1.className).toContain('max-md:min-h-11');
    expect(select1.className).toContain('max-md:min-h-11');
    expect(addReaderBtn1.className).toContain('max-md:min-h-11');
    expect(removeBtn1.className).toContain('max-md:min-h-11');
  });
});
