// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for Initiative 4K-1 (#12968):
// ReDoS-safe linear Vietnamese keyword highlighter, Customer/Deal/Project entity pill join & filter,
// opt-in recorder-owned marked moments (bounded cap 15, concurrency 3, AbortSignal, ADR-0047 draft exclusion),
// viewer fail-closed gate, and ?t= / ?seg= deep-link exact audio-second priming without unasked autoplay.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DecisionRegister,
  HighlightReel,
  MeetingDetail,
  MeetingListItem,
  MeetingSearchResult,
  OpenActionItemsResponse,
  Transcript,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  INSTANT_SEARCH_MAX_TOKENS,
  highlightInstantSearchText,
  parseDeepLinkSeconds,
  tokenizeInstantSearchQuery,
} from '../src/lib/meeting-instant-search-highlight.ts';
import {
  KNOWLEDGE_MEETINGS_LIST_LIMIT,
  KNOWLEDGE_MOMENTS_CONCURRENCY,
  KNOWLEDGE_MOMENTS_MEETINGS_MAX,
  buildKnowledgeHits,
  buildKnowledgeJumpHref,
  buildMeetingEntityMap,
  buildVySynthesisPrompt,
  collectEntityFilterOptions,
  fetchRecorderMomentNotes,
  filterKnowledgeHitsByEntity,
  selectRecorderMeetingsForMoments,
} from '../src/lib/meeting-knowledge-search.ts';
import {
  buildMeetingDetailTabUrl,
  buildMeetingDetailWithoutClipUrl,
  parseMeetingDetailTab,
} from '../src/lib/meeting-detail-tab.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ME_USER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_USER_ID = '11111111-1111-4111-8111-222222222222';
const M1 = '01900000-0000-7000-8000-000000004001';
const M2 = '01900000-0000-7000-8000-000000004002';
const SEG1 = '33333333-3333-4333-8333-000000004001';
const SEG2 = '33333333-3333-4333-8333-000000004002';
const PARTY_1 = '44444444-4444-4444-8444-000000000001';
const DEAL_1 = '55555555-5555-4555-8555-000000000001';
const PROJECT_1 = '66666666-6666-4666-8666-000000000001';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  params: { slug: 'acme', id: '01900000-0000-7000-8000-000000004001' } as Record<string, unknown>,
  search: {} as { seg?: string; clip?: string; hl?: string; t?: number },
  orgRole: 'member' as 'owner' | 'admin' | 'member' | 'viewer',
  currentUserId: '11111111-1111-4111-8111-111111111111',
  rpcCalls: [] as Array<{ route: string; input: unknown }>,
  notesActive: 0,
  notesMaxConcurrency: 0,
  notesDelayMs: 0,
  notesByMeetingId: new Map<string, string>(),
  decisionsData: {
    rows: [],
    hasMore: false,
    series: [],
    deals: [],
    projects: [],
    dealOptions: [],
    projectOptions: [],
  } as DecisionRegister,
  actionsData: {
    rows: [],
    hasMore: false,
    totalOpen: 0,
    overdueCount: 0,
    partyOptions: [],
    dealOptions: [],
    projectOptions: [],
  } as OpenActionItemsResponse,
  highlightsData: { items: [], truncated: false } as HighlightReel,
  quotesData: { hits: [], hasMore: false, capped: false } as MeetingSearchResult,
  meetingsData: [] as MeetingListItem[],
  vyPrompts: [] as Array<{ prompt?: string }>,
  videoTicketResolver: null as (() => Promise<{ ticket: string; expiresInSeconds: number }>) | null,
  failCoreSources: false,
}));

vi.mock('../src/lib/home-vy.ts', () => ({
  dispatchOpenVyDrawer: (detail: { prompt?: string } = {}) => {
    state.vyPrompts.push(detail);
  },
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:3000',
  apiUrl: (path: string, origin?: string) => `${origin ?? 'http://localhost:3000'}${path}`,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'crm', 'meetings'] }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false },
      mutations: { retry: false },
    },
  });

  const handleNotesGet = async (input: { meetingId?: string } | undefined) => {
    const meetingId = input?.meetingId ?? '';
    state.rpcCalls.push({ route: 'meetings.results.notesGet', input });
    state.notesActive += 1;
    if (state.notesActive > state.notesMaxConcurrency) {
      state.notesMaxConcurrency = state.notesActive;
    }
    try {
      if (state.notesDelayMs > 0) {
        await new Promise((r) => setTimeout(r, state.notesDelayMs));
      } else {
        await Promise.resolve();
      }
      return { body: state.notesByMeetingId.get(meetingId) ?? '' };
    } finally {
      state.notesActive -= 1;
    }
  };

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'call') {
          return async (input?: unknown) => {
            const route = path.join('.');
            if (route === 'meetings.results.notesGet') {
              return await handleNotesGet(input as { meetingId?: string } | undefined);
            }
            state.rpcCalls.push({ route, input });
            return {};
          };
        }
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            const hasInput = opts?.input !== undefined && Object.keys(opts.input as object).length > 0;
            const queryKey = hasInput ? [...path, opts?.input] : [...path];
            return {
              queryKey,
              queryFn: async () => {
                if (route === 'org.get') {
                  return { orgId: 'org-acme', slug: 'acme', role: state.orgRole, members: [] };
                }
                if (route === 'me.get') {
                  state.rpcCalls.push({ route, input: opts?.input });
                  return { userId: state.currentUserId, email: 'lan@example.com', displayName: 'Chị Lan' };
                }
                if (route === 'meetings.decisions.list') {
                  state.rpcCalls.push({ route, input: opts?.input });
                  if (state.failCoreSources) throw new Error('decisions down');
                  return state.decisionsData;
                }
                if (route === 'meetings.actionItems.openList') {
                  state.rpcCalls.push({ route, input: opts?.input });
                  if (state.failCoreSources) throw new Error('actions down');
                  return state.actionsData;
                }
                if (route === 'meetings.highlight.listReel') {
                  state.rpcCalls.push({ route, input: opts?.input });
                  if (state.failCoreSources) throw new Error('highlights down');
                  return state.highlightsData;
                }
                if (route === 'meetings.search') {
                  state.rpcCalls.push({ route, input: opts?.input });
                  if (state.failCoreSources) throw new Error('quotes down');
                  return state.quotesData;
                }
                if (route === 'meetings.list') {
                  state.rpcCalls.push({ route, input: opts?.input });
                  return state.meetingsData;
                }
                if (route === 'meetings.results.notesGet') {
                  return await handleNotesGet(opts?.input as { meetingId?: string } | undefined);
                }
                return new Promise(() => undefined);
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return () => ({ mutationFn: () => Promise.resolve({}) });
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : [...path]);
        }
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    queryClient: state.queryClient,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    apiFetch: vi.fn(async () => ({ blob: async () => new Blob(['audio-bytes'], { type: 'audio/webm' }) })),
    fetchVideoTicket: vi.fn(async () =>
      state.videoTicketResolver
        ? await state.videoTicketResolver()
        : { ticket: 'ticket-1', expiresInSeconds: 300 },
    ),
    isStepUpRequired: () => false,
    getCurrentOrg: () => 'acme',
    setCurrentOrg: vi.fn(),
    assembleLivePieces: vi.fn(),
    claimImportedMedia: vi.fn(async () => undefined),
    claimImportedTranscript: vi.fn(async () => undefined),
    uploadMeetingMedia: vi.fn(),
    extractMeetingTranscriptDocx: vi.fn(),
  };
});

vi.mock('../src/i18n/provider.tsx', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useLocaleSetting: () => ({ locale: 'vi' as const, setLocale: () => undefined }),
  useOrgCurrency: () => 'VND',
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
    useParams: () => state.params,
    useSearch: () => state.search,
    useNavigate: () => vi.fn(),
    Link: ({
      children,
      to,
      params,
      search,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, unknown>;
    } & Record<string, unknown>) => {
      const resolved = to
        .replace('$slug', params?.slug ?? '')
        .replace('$id', params?.id ?? '');
      const qs =
        search && Object.keys(search).length > 0
          ? `?${new URLSearchParams(
              Object.entries(search)
                .filter(([, v]) => v !== undefined && v !== null)
                .map(([k, v]) => [k, String(v)]),
            ).toString()}`
          : '';
      return createElement('a', { href: `${resolved}${qs}`, ...rest }, children);
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingSearch } = await import('../src/components/meeting-search.tsx');
const { MeetingKnowledgeWorkbench } = await import('../src/components/meeting-knowledge-workbench.tsx');
const { MeetingDetailPage } = await import('../src/routes/meeting-detail.tsx');

function makeMeetingListItem(over: Partial<MeetingListItem> = {}): MeetingListItem {
  return {
    id: M1,
    title: 'Họp báo giá Công ty Minh Phát',
    language: 'vi',
    visibility: 'org',
    status: 'ready',
    recorderUserId: ME_USER_ID,
    startedAt: '2026-12-10T03:00:00.000Z',
    endedAt: '2026-12-10T03:30:00.000Z',
    lengthSeconds: 1800,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: null,
    audioRetentionDate: '2027-01-10',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: 'meet',
    readersCount: 2,
    createdAt: '2026-12-10T03:00:00.000Z',
    updatedAt: '2026-12-10T03:30:00.000Z',
    labels: [],
    links: [
      { kind: 'party', id: PARTY_1, name: 'Công ty Minh Phát' },
      { kind: 'deal', id: DEAL_1, name: 'Hợp đồng ERP Q4' },
      { kind: 'project', id: PROJECT_1, name: 'Triển khai miền Nam' },
    ],
    ...over,
  };
}

function makeMeetingDetail(over: Partial<MeetingDetail> = {}): MeetingDetail {
  return {
    id: M1,
    title: 'Họp chốt báo giá quý 4',
    language: 'vi',
    visibility: 'org',
    status: 'ready',
    recorderUserId: ME_USER_ID,
    startedAt: '2026-12-10T03:00:00.000Z',
    endedAt: '2026-12-10T03:30:00.000Z',
    lengthSeconds: 240,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    place: null,
    audioRetentionDate: '2027-01-10',
    textRetentionDate: null,
    hasAudio: true,
    hasVideo: false,
    hasTranscript: true,
    platform: 'meet',
    readersCount: 2,
    createdAt: '2026-12-10T03:00:00.000Z',
    updatedAt: '2026-12-10T03:30:00.000Z',
    consentMethod: 'told_at_start',
    consentConfirmedBy: ME_USER_ID,
    consentConfirmedAt: '2026-12-10T02:59:00.000Z',
    consentNoticeVersion: 'v1',
    recordingStopReason: null,
    platformTranscriptCut: false,
    readers: [],
    videoRetentionDate: null,
    isRecorder: true,
    minutesTemplate: null,
    ...over,
  };
}

function makeSegment(
  id: string,
  startSeconds: number,
  endSeconds: number,
  speakerLabel: string,
  text: string,
): Transcript['segments'][number] {
  return {
    id,
    startSeconds,
    endSeconds,
    speakerLabel,
    text,
    stage: 'published',
    corrected: false,
    source: 'ludy',
  };
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setFieldValue(node: FakeDomNode, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'search';
  setter?.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode | null | undefined, value: string): void {
  if (!node) throw new Error('Expected select node');
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  setter?.call(node, value);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function submitForm(form: FakeDomNode | null | undefined): void {
  if (!form) throw new Error('Expected form node to submit');
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

async function flushMicrotasks(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function attachFakeAudio(node: FakeDomNode, duration = 240) {
  const playCalls: number[] = [];
  const audio = node as unknown as FakeDomNode & {
    paused: boolean;
    ended: boolean;
    readyState: number;
    duration: number;
    currentTime: number;
    play: () => Promise<void>;
    pause: () => void;
  };
  audio.paused = true;
  audio.ended = false;
  audio.readyState = 4;
  audio.duration = duration;
  audio.currentTime = 0;
  audio.play = async () => {
    playCalls.push(audio.currentTime);
    audio.paused = false;
  };
  audio.pause = () => {
    audio.paused = true;
  };
  return { audio, playCalls };
}

function seedMeetingDetailQueries(meeting: MeetingDetail, segments: Transcript['segments']): void {
  state.params = { slug: 'acme', id: meeting.id };
  state.queryClient.setQueryData(['meetings', 'get', { meetingId: meeting.id }], meeting);
  state.queryClient.setQueryData(['org', 'get'], {
    role: 'member',
    name: 'Acme',
    members: [{ userId: ME_USER_ID, displayName: 'Chị Lan', email: 'lan@example.com', role: 'member' }],
  });
  state.queryClient.setQueryData(['meetings', 'links', 'list', { meetingId: meeting.id }], []);
  state.queryClient.setQueryData(['meetings', 'transcript', 'get', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    isRecorder: meeting.isRecorder,
    stage: segments.length > 0 ? 'published' : 'none',
    segments,
  });
  state.queryClient.setQueryData(['meetings', 'transcript', 'status', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    enabled: false,
    state: 'none',
    runId: null,
    errorCode: null,
  });
  state.queryClient.setQueryData(['meetings', 'transcript', 'redactCandidates', { meetingId: meeting.id }], {
    candidates: [],
    truncated: false,
  });
  state.queryClient.setQueryData(['meetings', 'highlight', 'list', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    highlights: [],
  });
  state.queryClient.setQueryData(['meetings', 'translation', 'transcriptStatus', { meetingId: meeting.id }], {
    enabled: false,
    state: 'none',
    to: 'en',
    done: 0,
    total: 0,
    remaining: 0,
    errorCode: null,
  });
  state.queryClient.setQueryData(['meetings', 'translation', 'transcriptGet', { meetingId: meeting.id }], {
    meetingId: meeting.id,
    to: 'en',
    parts: [],
  });
}

describe('ReDoS-safe linear Vietnamese highlighter and parseDeepLinkSeconds (#12968)', () => {
  it('distinguishes exact diacritic matches from folded Vietnamese matches across NFC, NFD, and đ/Đ', () => {
    const nfcExact = highlightInstantSearchText('Khách chốt đặt cọc thanh toán hôm nay', 'đặt cọc');
    const markedExact = nfcExact.filter((s) => s.mark);
    expect(markedExact).toEqual([
      { text: 'đặt', mark: true, exact: true },
      { text: 'cọc', mark: true, exact: true },
    ]);

    const folded = highlightInstantSearchText('Khách chốt đặt cọc thanh toán hôm nay', 'dat coc');
    const markedFolded = folded.filter((s) => s.mark);
    expect(markedFolded).toEqual([
      { text: 'đặt', mark: true, exact: false },
      { text: 'cọc', mark: true, exact: false },
    ]);

    // NFD decomposed text (a + combining acute \u0301) matched by NFC query and folded query.
    const nfdText = 'Xác nhận thanh toa\u0301n đợt một';
    const nfdExact = highlightInstantSearchText(nfdText, 'toán');
    expect(nfdExact.some((s) => s.mark && s.exact && s.text.normalize('NFC') === 'toán')).toBe(true);

    const upperD = highlightInstantSearchText('Đặt lịch giao hàng', 'dat');
    expect(upperD.some((s) => s.mark && !s.exact && s.text === 'Đặt')).toBe(true);
  });

  it('caps query tokens at 8, centers ~160-char snippet around first match, stays linear on huge input, and preserves XSS text literally', () => {
    const tokens = tokenizeInstantSearchQuery('một hai ba bốn năm sáu bảy tám chín mười');
    expect(tokens).toHaveLength(INSTANT_SEARCH_MAX_TOKENS);

    const longText = `${'Nội dung trao đổi mở đầu dài. '.repeat(9)}Chốt thanh toán 50 triệu trước thứ Sáu.${' Chi tiết triển khai tiếp theo rất dài.'.repeat(8)}`;
    const snippet = highlightInstantSearchText(longText, 'thanh toan');
    const joined = snippet.map((s) => s.text).join('');
    expect(joined.startsWith('...')).toBe(true);
    expect(joined.endsWith('...')).toBe(true);
    expect(joined.length).toBeLessThanOrEqual(210);
    expect(snippet.some((s) => s.mark && s.text.toLowerCase().includes('thanh'))).toBe(true);

    // Adversarial 50,000-char string with 8 overlapping prefix tokens completes quickly in O(n).
    const huge = `${'a'.repeat(49_950)} thanh toán xong`;
    const started = performance.now();
    const hugeResult = highlightInstantSearchText(huge, 'aaaa aaaa thanh toan aaaa aaaa xong aaaa');
    const elapsedMs = performance.now() - started;
    expect(elapsedMs).toBeLessThan(250);
    expect(hugeResult.some((s) => s.mark)).toBe(true);

    // Literal XSS payload stays pure text with zero HTML interpretation.
    const xss = '<img src=x onerror=alert(1)> thanh toán <script>evil()</script>';
    const xssParts = highlightInstantSearchText(xss, 'thanh toan');
    expect(xssParts.map((p) => p.text).join('')).toBe(xss);
  });

  it('validates parseDeepLinkSeconds strictly within integer 0..86400', () => {
    expect(parseDeepLinkSeconds(0)).toBe(0);
    expect(parseDeepLinkSeconds('0')).toBe(0);
    expect(parseDeepLinkSeconds(95)).toBe(95);
    expect(parseDeepLinkSeconds('86400')).toBe(86400);
    expect(parseDeepLinkSeconds(-1)).toBeNull();
    expect(parseDeepLinkSeconds('86401')).toBeNull();
    expect(parseDeepLinkSeconds(12.5)).toBeNull();
    expect(parseDeepLinkSeconds('12s')).toBeNull();
    expect(parseDeepLinkSeconds('NaN')).toBeNull();
    expect(parseDeepLinkSeconds(Infinity)).toBeNull();
    expect(parseDeepLinkSeconds('')).toBeNull();
    expect(parseDeepLinkSeconds(null)).toBeNull();
    expect(parseDeepLinkSeconds(undefined)).toBeNull();
  });
});

describe('Entity pill join, opt-in moments ADR-0047, and ?t= / ?seg= tab helpers (#12968)', () => {
  it('joins party/deal/project entity pills and filters hits by entity cleanly', () => {
    const meetings = [
      makeMeetingListItem({ id: M1 }),
      makeMeetingListItem({
        id: M2,
        title: 'Họp nội bộ',
        links: [{ kind: 'project', id: PROJECT_1, name: 'Triển khai miền Nam' }],
      }),
    ];
    const entityMap = buildMeetingEntityMap(meetings);
    expect(entityMap.get(M1)?.map((e) => e.kind)).toEqual(['party', 'deal', 'project']);

    const hits = buildKnowledgeHits(
      {
        meetings,
        quotes: [
          {
            meetingId: M1,
            meetingTitle: 'Họp báo giá Công ty Minh Phát',
            heldAt: '2026-12-10T03:00:00.000Z',
            segmentId: SEG1,
            startSeconds: 75,
            speakerLabel: 'Chị Lan',
            text: 'Khách xác nhận thanh toán đợt 1',
            stage: 'published',
          },
          {
            meetingId: M2,
            meetingTitle: 'Họp nội bộ',
            heldAt: '2026-12-11T03:00:00.000Z',
            segmentId: SEG2,
            startSeconds: 20,
            speakerLabel: 'Anh Nam',
            text: 'Lịch thanh toán nội bộ',
            stage: 'published',
          },
        ],
      },
      'thanh toan',
    );

    const options = collectEntityFilterOptions(hits);
    expect(options.map((o) => o.key)).toContain(`party:${PARTY_1}`);
    expect(options.map((o) => o.key)).toContain(`deal:${DEAL_1}`);
    expect(options.map((o) => o.key)).toContain(`project:${PROJECT_1}`);

    const onlyParty1 = filterKnowledgeHitsByEntity(hits, `party:${PARTY_1}`);
    expect(onlyParty1).toHaveLength(1);
    expect(onlyParty1[0]?.meetingId).toBe(M1);
  });

  it('caps recorder-owned meetings at 15, honors AbortSignal, parses 5+1 markers, and excludes moments from Vy (ADR-0047)', async () => {
    const twentyOwned = Array.from({ length: 20 }, (_, i) =>
      makeMeetingListItem({
        id: `01900000-0000-7000-8000-${(i + 1).toString(16).padStart(12, '0')}`,
        recorderUserId: ME_USER_ID,
        startedAt: `2026-12-${String((i % 28) + 1).padStart(2, '0')}T03:00:00.000Z`,
      }),
    );
    const foreignMeeting = makeMeetingListItem({
      id: '01900000-0000-7000-8000-999999999999',
      recorderUserId: OTHER_USER_ID,
    });
    const selected = selectRecorderMeetingsForMoments(
      [...twentyOwned, foreignMeeting],
      ME_USER_ID,
      KNOWLEDGE_MOMENTS_MEETINGS_MAX,
    );
    expect(selected).toHaveLength(KNOWLEDGE_MOMENTS_MEETINGS_MAX);
    expect(selected.every((m) => m.recorderUserId === ME_USER_ID)).toBe(true);
    expect(selectRecorderMeetingsForMoments(twentyOwned, null)).toEqual([]);

    // AbortSignal stops scheduling remaining meetings.
    const controller = new AbortController();
    const fetchedIds: string[] = [];
    const res = await fetchRecorderMomentNotes({
      meetings: selected,
      concurrency: KNOWLEDGE_MOMENTS_CONCURRENCY,
      signal: controller.signal,
      fetchNotes: async (meetingId) => {
        fetchedIds.push(meetingId);
        if (fetchedIds.length >= 2) controller.abort();
        await Promise.resolve();
        return { body: '[02:15] [Giá/Chốt] Chốt thanh toán 50tr' };
      },
    });
    expect(fetchedIds.length).toBeLessThan(selected.length);
    expect(res.notes.length).toBeLessThanOrEqual(fetchedIds.length);

    // Every moment hit is isDraft: true and strictly excluded from Vy synthesis (ADR-0047).
    const momentHits = buildKnowledgeHits(
      {
        meetings: [makeMeetingListItem({ id: M1 })],
        momentNotes: [
          {
            meetingId: M1,
            meetingTitle: 'Họp báo giá Công ty Minh Phát',
            heldAt: '2026-12-10T03:00:00.000Z',
            body: '[02:15] [Giá/Chốt] SECRET_PRIVATE_MOMENT chốt thanh toán 50tr\n[04:05] [Rủi ro] Trễ lịch giao',
          },
        ],
      },
      'thanh toan',
    );
    expect(momentHits).toHaveLength(1);
    expect(momentHits[0]?.type).toBe('moment');
    expect(momentHits[0]?.markerCategory).toBe('pricing');
    expect(momentHits[0]?.isDraft).toBe(true);
    expect(buildKnowledgeJumpHref('acme', momentHits[0]!)).toBe(`/acme/meetings/${M1}?tab=transcript&t=135`);

    const vy = buildVySynthesisPrompt({
      query: 'thanh toan',
      hits: momentHits,
      locale: 'vi',
    });
    expect(vy.includedCount).toBe(0);
    expect(vy.excludedDraftCount).toBe(1);
    expect(vy.prompt).toBe('');
    expect(vy.prompt).not.toContain('SECRET_PRIVATE_MOMENT');
  });

  it('opens transcript tab on valid ?t= unless explicit ?tab= is set and preserves ?tab=summary when switching', () => {
    expect(parseMeetingDetailTab('?t=95', undefined, undefined, 95)).toBe('transcript');
    expect(parseMeetingDetailTab('?t=95&tab=summary', undefined, undefined, 95)).toBe('summary');
    expect(parseMeetingDetailTab('?t=999999', undefined, undefined, undefined)).toBe('summary');
    expect(parseMeetingDetailTab('?t=-1', undefined, undefined, undefined)).toBe('summary');
    expect(
      buildMeetingDetailTabUrl({ pathname: `/acme/meetings/${M1}`, search: '?t=95' }, 'summary'),
    ).toBe(`/acme/meetings/${M1}?t=95&tab=summary`);
    expect(
      buildMeetingDetailWithoutClipUrl({
        pathname: `/acme/meetings/${M1}`,
        search: '?tab=transcript&clip=30-60&t=30',
      }),
    ).toBe(`/acme/meetings/${M1}?tab=transcript`);
  });
});

describe('Mounted UI flows for 4K-1 instant search, opt-in moments, and deep-link seek (#12968)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.queryClient.clear();
    state.rpcCalls.length = 0;
    state.vyPrompts.length = 0;
    state.notesActive = 0;
    state.notesMaxConcurrency = 0;
    state.notesDelayMs = 0;
    state.notesByMeetingId.clear();
    state.params = { slug: 'acme', id: M1 };
    state.search = {};
    state.orgRole = 'member';
    state.currentUserId = ME_USER_ID;
    state.decisionsData = {
      rows: [],
      hasMore: false,
      series: [],
      deals: [],
      projects: [],
      dealOptions: [],
      projectOptions: [],
    };
    state.actionsData = {
      rows: [],
      hasMore: false,
      totalOpen: 0,
      overdueCount: 0,
      partyOptions: [],
      dealOptions: [],
      projectOptions: [],
    };
    state.highlightsData = { items: [], truncated: false };
    state.quotesData = { hits: [], hasMore: false, capped: false };
    state.meetingsData = [];
    state.videoTicketResolver = null;
    state.failCoreSources = false;
  });

  beforeEach(() => {
    vi.useRealTimers();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  function mount(node: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    return {
      container,
      root,
      render: async (nextNode: ReactNode = node) => {
        await act(async () => {
          root.render(
            <StrictMode>
              <QueryClientProvider client={state.queryClient}>
                <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
                  {nextNode}
                </IntlProvider>
              </QueryClientProvider>
            </StrictMode>,
          );
        });
      },
    };
  }

  it('renders Entity Pills from cached meetings.list in inline MeetingSearch, escapes XSS, emits ?seg=&t=, and blocks viewer', async () => {
    state.queryClient.setQueryData(
      ['meetings', 'list', { limit: KNOWLEDGE_MEETINGS_LIST_LIMIT }],
      [makeMeetingListItem({ id: M1 })],
    );
    state.quotesData = {
      hits: [
        {
          meetingId: M1,
          meetingTitle: 'Họp báo giá Công ty Minh Phát',
          heldAt: '2026-12-10T03:00:00.000Z',
          segmentId: SEG1,
          startSeconds: 75.8,
          speakerLabel: 'Chị Lan',
          text: '<img src=x onerror=alert(1)> khách chốt thanh toán đợt 1',
          stage: 'published',
        },
      ],
      hasMore: false,
      capped: false,
    };

    const view = mount(<MeetingSearch slug="acme" role="member" />);
    await view.render();

    const input = view.container.querySelector('input[type="search"]')!;
    const form = view.container.querySelector('form')!;
    await act(async () => {
      setFieldValue(input, 'thanh toan');
    });
    await act(async () => {
      submitForm(form);
      await flushMicrotasks();
    });

    // Only meetings.search fired; meetings.list was read passively from cache!
    expect(state.rpcCalls.map((c) => c.route)).toEqual(['meetings.search']);
    expect(view.container.querySelectorAll('[data-testid="meeting-search-entity-pill"]')).toHaveLength(3);
    expect(view.container.querySelector('img')).toBeNull();
    expect(view.container.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(view.container.querySelectorAll('mark').length).toBeGreaterThanOrEqual(2);

    const openAt = view.container.querySelector('[data-testid="meeting-search-jump-time"]')!;
    expect(openAt.textContent).toContain('Mở tại 1:15');
    expect(openAt.getAttribute('href')).toBe(`/acme/meetings/${M1}?seg=${SEG1}&t=75`);

    // Viewer is blocked with 0 sensitive RPCs.
    await domHarness.teardownScopedDom();
    const viewerView = mount(<MeetingSearch slug="acme" role="viewer" />);
    await viewerView.render();
    await act(async () => {
      await flushMicrotasks();
    });
    expect(viewerView.container.querySelector('[data-testid="meeting-search-viewer-denied"]')).not.toBeNull();
    expect(state.rpcCalls).toHaveLength(0);
  });

  it('supports Entity Filter dropdown and opt-in recorder moments with concurrency <= 3, cap 15, and ADR-0047 exclusion in MeetingKnowledgeWorkbench', async () => {
    const ownedMeetings = Array.from({ length: 17 }, (_, idx) => {
      const id = idx === 0 ? M1 : `01900000-0000-7000-8000-${(idx + 50).toString(16).padStart(12, '0')}`;
      return makeMeetingListItem({
        id,
        title: idx === 0 ? 'Họp báo giá Công ty Minh Phát' : `Họp tuần ${idx}`,
        recorderUserId: ME_USER_ID,
        startedAt: `2026-12-${String(28 - idx).padStart(2, '0')}T03:00:00.000Z`,
        links:
          idx === 0
            ? [
                { kind: 'party', id: PARTY_1, name: 'Công ty Minh Phát' },
                { kind: 'deal', id: DEAL_1, name: 'Hợp đồng ERP Q4' },
              ]
            : [{ kind: 'project', id: PROJECT_1, name: 'Triển khai miền Nam' }],
      });
    });
    const otherMeeting = makeMeetingListItem({
      id: M2,
      title: 'Họp của người khác',
      recorderUserId: OTHER_USER_ID,
      links: [{ kind: 'project', id: PROJECT_1, name: 'Triển khai miền Nam' }],
    });
    state.meetingsData = [...ownedMeetings, otherMeeting];
    state.notesByMeetingId.set(M1, '[02:15] [Giá/Chốt] SECRET_MOMENT_DRAFT chốt thanh toán 50tr');
    state.notesByMeetingId.set(M2, '[01:00] [Quyết định] KHÔNG ĐƯỢC ĐỌC thanh toán');
    state.quotesData = {
      hits: [
        {
          meetingId: M1,
          meetingTitle: 'Họp báo giá Công ty Minh Phát',
          heldAt: '2026-12-28T03:00:00.000Z',
          segmentId: SEG1,
          startSeconds: 45,
          speakerLabel: 'Chị Lan',
          text: 'Công khai: chốt thanh toán đợt 1',
          stage: 'published',
        },
        {
          meetingId: M2,
          meetingTitle: 'Họp của người khác',
          heldAt: '2026-12-10T03:00:00.000Z',
          segmentId: SEG2,
          startSeconds: 30,
          speakerLabel: 'Anh Nam',
          text: 'Công khai: lịch thanh toán dự án',
          stage: 'published',
        },
      ],
      hasMore: false,
      capped: false,
    };

    const view = mount(<MeetingKnowledgeWorkbench slug="acme" role="member" initialQuery="thanh toan" />);
    await view.render();
    await act(async () => {
      await flushMicrotasks();
    });

    // Default OFF: 0 notesGet and 0 me.get calls.
    expect(state.rpcCalls.filter((c) => c.route === 'meetings.results.notesGet')).toHaveLength(0);
    expect(state.rpcCalls.filter((c) => c.route === 'me.get')).toHaveLength(0);
    expect(view.container.querySelectorAll('[data-testid="knowledge-entity-pill"]').length).toBeGreaterThanOrEqual(3);

    // Filter by party:PARTY_1 leaves only M1 hit without extra RPCs.
    const rpcCountBeforeFilter = state.rpcCalls.length;
    await act(async () => {
      setSelectValue(view.container.querySelector('[data-testid="knowledge-entity-filter"]'), `party:${PARTY_1}`);
    });
    expect(state.rpcCalls.length).toBe(rpcCountBeforeFilter);
    expect(view.container.querySelectorAll('[data-testid="knowledge-hit-item"]')).toHaveLength(1);

    // Reset entity filter and turn ON opt-in "Mốc ghi chú của tôi".
    await act(async () => {
      setSelectValue(view.container.querySelector('[data-testid="knowledge-entity-filter"]'), '');
      clickNode(view.container.querySelector('[data-testid="knowledge-moments-toggle"]'));
    });
    await act(async () => {
      await flushMicrotasks(20);
    });
    await act(async () => {
      await flushMicrotasks(30);
    });

    const notesCalls = state.rpcCalls.filter((c) => c.route === 'meetings.results.notesGet');
    expect(notesCalls).toHaveLength(KNOWLEDGE_MOMENTS_MEETINGS_MAX);
    expect(notesCalls.some((c) => (c.input as { meetingId?: string })?.meetingId === M2)).toBe(false);
    expect(state.notesMaxConcurrency).toBeLessThanOrEqual(KNOWLEDGE_MOMENTS_CONCURRENCY);
    expect(view.container.querySelector('[data-testid="knowledge-moment-category-badge"]')?.textContent).toBe('Giá/Chốt');

    const jumpHrefs = [...view.container.querySelectorAll('[data-testid="knowledge-hit-jump"]')].map((a) =>
      a.getAttribute('href'),
    );
    expect(jumpHrefs).toContain(`/acme/meetings/${M1}?tab=transcript&t=135`);

    // Vy synthesis MUST exclude the opt-in personal moment draft (ADR-0047).
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="knowledge-synthesize-vy"]'));
    });
    expect(state.vyPrompts).toHaveLength(1);
    expect(state.vyPrompts[0]?.prompt).toContain('Công khai: chốt thanh toán đợt 1');
    expect(state.vyPrompts[0]?.prompt).not.toContain('SECRET_MOMENT_DRAFT');
  });

  it('keeps opt-in personal moment hits visible with partial-error banner when all 4 core sources fail', async () => {
    state.failCoreSources = true;
    state.meetingsData = [makeMeetingListItem({ id: M1, recorderUserId: ME_USER_ID })];
    state.notesByMeetingId.set(M1, '[02:15] [Giá/Chốt] chốt thanh toán đợt 1');

    const view = mount(<MeetingKnowledgeWorkbench slug="acme" role="member" initialQuery="thanh toan" />);
    await view.render();
    await act(async () => {
      await flushMicrotasks();
    });

    const toggle = view.container.querySelector('[data-testid="knowledge-moments-toggle"]')!;
    await act(async () => {
      clickNode(toggle);
    });
    await act(async () => {
      await flushMicrotasks(20);
    });

    expect(view.container.querySelector('[data-testid="knowledge-results-section"]')).not.toBeNull();
    expect(view.container.querySelector('[data-testid="knowledge-partial-error"]')).not.toBeNull();
    expect(view.container.querySelector('[data-testid="knowledge-moment-category-badge"]')?.textContent).toBe('Giá/Chốt');
    expect(view.container.textContent).toContain('chốt thanh toán đợt 1');
  });

  it('primes audio once on ?t= without auto-playing or overriding user scrub, and supports ?seg= + expired media degradation', async () => {
    const savedLocation = (globalThis as { location?: unknown }).location;
    const savedMatchMedia = (globalThis as { matchMedia?: unknown }).matchMedia;
    const savedCreateObjectURL = URL.createObjectURL;
    const savedRevokeObjectURL = URL.revokeObjectURL;

    (globalThis as unknown as {
      matchMedia: (query: string) => {
        matches: boolean;
        media: string;
        addEventListener: () => void;
        removeEventListener: () => void;
      };
    }).matchMedia = (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    URL.createObjectURL = () => 'blob:mock-4k1-audio';
    URL.revokeObjectURL = () => undefined;

    try {
      // Case 1: ?t=95 arrival.
      seedMeetingDetailQueries(makeMeetingDetail({ id: M1, hasAudio: true, hasVideo: false }), [
        makeSegment(SEG1, 10, 30, 'Lan', 'Mở đầu cuộc họp'),
        makeSegment(SEG2, 95, 115, 'Nam', 'Chốt thanh toán quý 4'),
      ]);
      state.search = { t: 95 };
      (globalThis as unknown as { location: { origin: string; pathname: string; search: string; hash: string } }).location = {
        origin: 'https://app.ludy.vn',
        pathname: `/acme/meetings/${M1}`,
        search: '?t=95',
        hash: '',
      };

      const view1 = mount(<MeetingDetailPage />);
      await view1.render();
      await act(async () => {
        await flushMicrotasks();
      });

      expect(
        view1.container.querySelector('[data-testid="meeting-detail-tab-transcript"]')?.getAttribute('aria-selected'),
      ).toBe('true');

      const audioEl = view1.container.querySelector('audio')!;
      const { audio, playCalls } = attachFakeAudio(audioEl, 240);
      await act(async () => {
        audio.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
      });

      expect(audio.currentTime).toBe(95);
      expect(playCalls).toHaveLength(0);
      expect(audio.paused).toBe(true);
      expect(view1.container.querySelector('[data-testid="mini-player-clip-bar"]')).toBeNull();
      expect(view1.container.querySelector('[data-testid="meeting-detail-cockpit-live"]')?.textContent).toContain(
        'Đã tua đến 1:35',
      );

      // User manually scrubs to 120s -> subsequent loadedmetadata must NEVER snap back to 95s.
      await act(async () => {
        audio.currentTime = 120;
        audio.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
      });
      expect(audio.currentTime).toBe(120);

      await domHarness.teardownScopedDom();

      // Case 2: ?seg=SEG2 arrival resolves segment startSeconds (64s) once transcript loads.
      seedMeetingDetailQueries(makeMeetingDetail({ id: M1, hasAudio: true, hasVideo: false }), [
        makeSegment(SEG1, 10, 30, 'Lan', 'Mở đầu'),
        makeSegment(SEG2, 64, 80, 'Nam', 'Đoạn chốt thanh toán'),
      ]);
      state.search = { seg: SEG2 };
      (globalThis as unknown as { location: { origin: string; pathname: string; search: string; hash: string } }).location = {
        origin: 'https://app.ludy.vn',
        pathname: `/acme/meetings/${M1}`,
        search: `?seg=${SEG2}`,
        hash: '',
      };

      const view2 = mount(<MeetingDetailPage />);
      await view2.render();
      await act(async () => {
        await flushMicrotasks();
      });

      const audioEl2 = view2.container.querySelector('audio')!;
      const { audio: audio2, playCalls: playCalls2 } = attachFakeAudio(audioEl2, 240);
      await act(async () => {
        audio2.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
      });
      expect(audio2.currentTime).toBe(64);
      expect(playCalls2).toHaveLength(0);
      expect(view2.container.querySelector('[data-testid="meeting-detail-cockpit-live"]')?.textContent).toContain(
        'Đã tua đến 1:04',
      );

      await domHarness.teardownScopedDom();

      // Case 3: Expired media (hasAudio: false, hasVideo: false) with mid-line ?t=95 (segment 90..115) degrades cleanly
      // to Transcript tab and highlights the containing transcript segment.
      seedMeetingDetailQueries(makeMeetingDetail({ id: M1, hasAudio: false, hasVideo: false }), [
        makeSegment(SEG1, 10, 40, 'Lan', 'Mở đầu cuộc họp'),
        makeSegment(SEG2, 90, 115, 'Nam', 'Chốt thanh toán quý 4'),
      ]);
      state.search = { t: 95 };
      (globalThis as unknown as { location: { origin: string; pathname: string; search: string; hash: string } }).location = {
        origin: 'https://app.ludy.vn',
        pathname: `/acme/meetings/${M1}`,
        search: '?t=95',
        hash: '',
      };

      const view3 = mount(<MeetingDetailPage />);
      await view3.render();
      await act(async () => {
        await flushMicrotasks();
      });

      expect(
        view3.container.querySelector('[data-testid="meeting-detail-tab-transcript"]')?.getAttribute('aria-selected'),
      ).toBe('true');
      expect(view3.container.querySelector('audio')).toBeNull();
      const focusedLine3 = view3.container.querySelector('[data-testid="transcript-line"][data-focused="true"]');
      expect(focusedLine3).not.toBeNull();
      expect(focusedLine3?.textContent).toContain('Chốt thanh toán quý 4');

      await domHarness.teardownScopedDom();

      // Case 4a: ?clip=30-60&t=30 seeking outside clip to 120s must NEVER snap back to 30s.
      const savedHistory = (globalThis as { history?: unknown }).history;
      const replaceCalls: string[] = [];
      const mockLocation = {
        origin: 'https://app.ludy.vn',
        pathname: `/acme/meetings/${M1}`,
        search: '?tab=transcript&clip=30-60&t=30',
        hash: '',
      };
      (globalThis as unknown as { location: typeof mockLocation }).location = mockLocation;
      (globalThis as unknown as {
        history: { state: unknown; replaceState: (_s: unknown, _t: string, u: string) => void };
      }).history = {
        state: null,
        replaceState: (_s, _t, u) => {
          replaceCalls.push(u);
          const parsed = new URL(u, 'https://app.ludy.vn');
          mockLocation.pathname = parsed.pathname;
          mockLocation.search = parsed.search;
          const nextSearch: { seg?: string; clip?: string; hl?: string; t?: number } = {};
          const clipVal = parsed.searchParams.get('clip');
          const hlVal = parsed.searchParams.get('hl');
          const tVal = parsed.searchParams.get('t');
          if (clipVal) nextSearch.clip = clipVal;
          if (hlVal) nextSearch.hl = hlVal;
          if (tVal) nextSearch.t = Number(tVal);
          state.search = nextSearch;
        },
      };

      try {
        seedMeetingDetailQueries(makeMeetingDetail({ id: M1, hasAudio: true, hasVideo: false }), [
          makeSegment(SEG1, 30, 60, 'Lan', 'Đoạn trong clip'),
          makeSegment(SEG2, 120, 140, 'Nam', 'Đoạn ngoài clip'),
        ]);
        state.search = { clip: '30-60', t: 30 };

        const view4a = mount(<MeetingDetailPage />);
        await view4a.render();
        await act(async () => {
          await flushMicrotasks();
        });

        const audioEl4a = view4a.container.querySelector('audio')!;
        const { audio: audio4a } = attachFakeAudio(audioEl4a, 240);
        await act(async () => {
          audio4a.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
        });
        expect(audio4a.currentTime).toBe(30);

        // Clicking transcript timestamp at 2:00 (120s) exits Clip Mode and stays at 120s without snapping back to 30s.
        const seekBtn120 = [...view4a.container.querySelectorAll('button')].find(
          (b) => b.textContent?.trim() === '2:00',
        );
        expect(seekBtn120).toBeDefined();
        await act(async () => {
          clickNode(seekBtn120);
        });
        await view4a.render(<MeetingDetailPage />);
        await act(async () => {
          await flushMicrotasks();
        });
        expect(audio4a.currentTime).toBe(120);
        expect(view4a.container.querySelector('[data-testid="mini-player-clip-bar"]')).toBeNull();
        expect(replaceCalls.at(-1)).not.toContain('t=');

        await domHarness.teardownScopedDom();

        // Case 4b: ?clip=30-60&t=30 clicking "Thoát Clip" while at 42s stays at 42s and never rewinds to 30s.
        mockLocation.search = '?tab=transcript&clip=30-60&t=30';
        seedMeetingDetailQueries(makeMeetingDetail({ id: M1, hasAudio: true, hasVideo: false }), [
          makeSegment(SEG1, 30, 60, 'Lan', 'Đoạn trong clip'),
        ]);
        state.search = { clip: '30-60', t: 30 };

        const view4b = mount(<MeetingDetailPage />);
        await view4b.render();
        await act(async () => {
          await flushMicrotasks();
        });

        const audioEl4b = view4b.container.querySelector('audio')!;
        const { audio: audio4b } = attachFakeAudio(audioEl4b, 240);
        await act(async () => {
          audio4b.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
        });
        expect(audio4b.currentTime).toBe(30);

        await act(async () => {
          audio4b.currentTime = 42;
          clickNode(view4b.container.querySelector('[data-testid="mini-player-clip-exit"]'));
        });
        await view4b.render(<MeetingDetailPage />);
        await act(async () => {
          await flushMicrotasks();
        });
        expect(audio4b.currentTime).toBe(42);
        expect(view4b.container.querySelector('[data-testid="mini-player-clip-bar"]')).toBeNull();
      } finally {
        if (savedHistory !== undefined) (globalThis as { history?: unknown }).history = savedHistory;
        else delete (globalThis as { history?: unknown }).history;
      }

      await domHarness.teardownScopedDom();

      // Case 5: Both hasAudio and hasVideo with staggered metadata events seek BOTH audio and video to ?t=95.
      const videoTicketGate: {
        resolve: ((ticket: { ticket: string; expiresInSeconds: number }) => void) | null;
      } = { resolve: null };
      state.videoTicketResolver = () =>
        new Promise<{ ticket: string; expiresInSeconds: number }>((resolve) => {
          videoTicketGate.resolve = resolve;
        });
      seedMeetingDetailQueries(makeMeetingDetail({ id: M1, hasAudio: true, hasVideo: true }), [
        makeSegment(SEG2, 95, 115, 'Nam', 'Chốt thanh toán quý 4'),
      ]);
      state.search = { t: 95 };
      (globalThis as unknown as { location: { origin: string; pathname: string; search: string; hash: string } }).location = {
        origin: 'https://app.ludy.vn',
        pathname: `/acme/meetings/${M1}`,
        search: '?t=95',
        hash: '',
      };

      const view5 = mount(<MeetingDetailPage />);
      await view5.render();
      await act(async () => {
        await flushMicrotasks();
      });

      // Audio is mounted while video is still waiting for its ticket.
      const audioEl5 = view5.container.querySelector('audio')!;
      expect(view5.container.querySelector('video')).toBeNull();
      const { audio: audio5, playCalls: audio5Plays } = attachFakeAudio(audioEl5, 240);
      await act(async () => {
        audio5.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
      });
      expect(audio5.currentTime).toBe(95);
      expect(audio5Plays).toHaveLength(0);

      // Video ticket resolves asynchronously after audio was already primed.
      expect(videoTicketGate.resolve).not.toBeNull();
      await act(async () => {
        videoTicketGate.resolve?.({ ticket: 'ticket-staggered', expiresInSeconds: 300 });
        await flushMicrotasks(20);
      });
      state.videoTicketResolver = null;
      const videoEl5 = view5.container.querySelector('video')!;
      expect(videoEl5).not.toBeNull();
      const { audio: video5, playCalls: video5Plays } = attachFakeAudio(videoEl5, 240);
      await act(async () => {
        video5.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
      });
      expect(video5.currentTime).toBe(95);
      expect(video5Plays).toHaveLength(0);

      await domHarness.teardownScopedDom();

      // Case 6: Pressing Play while readyState === 0 must NOT cancel pending ?t=95 seek before loadedmetadata arrives.
      seedMeetingDetailQueries(makeMeetingDetail({ id: M1, hasAudio: true, hasVideo: false }), [
        makeSegment(SEG2, 95, 115, 'Nam', 'Chốt thanh toán quý 4'),
      ]);
      state.search = { t: 95 };
      (globalThis as unknown as { location: { origin: string; pathname: string; search: string; hash: string } }).location = {
        origin: 'https://app.ludy.vn',
        pathname: `/acme/meetings/${M1}`,
        search: '?t=95',
        hash: '',
      };

      const view6 = mount(<MeetingDetailPage />);
      await view6.render();
      await act(async () => {
        await flushMicrotasks();
      });

      const audioEl6 = view6.container.querySelector('audio')!;
      const { audio: audio6 } = attachFakeAudio(audioEl6, 240);
      audio6.readyState = 0;
      await act(async () => {
        audio6.dispatchEvent({ type: 'play', bubbles: false });
      });
      // Metadata arrives after Play was pressed: deep-link seek still moves audio to 95s.
      audio6.readyState = 4;
      await act(async () => {
        audio6.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
      });
      expect(audio6.currentTime).toBe(95);

      await domHarness.teardownScopedDom();

      // Case 7: Same-instance in-page navigation from M1 (?t=90) to cached M2 (without ?t=) must NEVER leak ?t=90 into M2.
      seedMeetingDetailQueries(makeMeetingDetail({ id: M1, hasAudio: true, hasVideo: false }), [
        makeSegment(SEG1, 90, 110, 'Lan', 'Đoạn cuộc họp A'),
      ]);
      seedMeetingDetailQueries(makeMeetingDetail({ id: M2, title: 'Cuộc họp B đã cache', hasAudio: true, hasVideo: false }), [
        makeSegment(SEG2, 10, 30, 'Nam', 'Đoạn cuộc họp B'),
      ]);
      state.params = { slug: 'acme', id: M1 };
      state.search = { t: 90 };
      (globalThis as unknown as { location: { origin: string; pathname: string; search: string; hash: string } }).location = {
        origin: 'https://app.ludy.vn',
        pathname: `/acme/meetings/${M1}`,
        search: '?t=90',
        hash: '',
      };

      const view7 = mount(<MeetingDetailPage />);
      await view7.render();
      await act(async () => {
        await flushMicrotasks();
      });
      const audioEl7a = view7.container.querySelector('audio')!;
      const { audio: audio7a } = attachFakeAudio(audioEl7a, 240);
      await act(async () => {
        audio7a.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
      });
      expect(audio7a.currentTime).toBe(90);

      // Navigate in-page (WITHOUT tearing down DOM) to cached M2 with no ?t=.
      state.params = { slug: 'acme', id: M2 };
      state.search = {};
      (globalThis as unknown as { location: { origin: string; pathname: string; search: string; hash: string } }).location = {
        origin: 'https://app.ludy.vn',
        pathname: `/acme/meetings/${M2}`,
        search: '',
        hash: '',
      };
      await view7.render(<MeetingDetailPage />);
      await act(async () => {
        await flushMicrotasks(20);
      });

      // M2 rendered and must NOT receive a stale "Đã tua đến 1:30" announcement and its audio must start at 0.
      expect(view7.container.textContent).toContain('Cuộc họp B đã cache');
      expect(view7.container.querySelector('[data-testid="meeting-detail-cockpit-live"]')?.textContent ?? '').toBe('');
      const audioEl7b = view7.container.querySelector('audio')!;
      const { audio: audio7b } = attachFakeAudio(audioEl7b, 240);
      await act(async () => {
        audio7b.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
      });
      expect(audio7b.currentTime).toBe(0);
      expect(view7.container.querySelector('[data-testid="meeting-detail-cockpit-live"]')?.textContent ?? '').toBe('');

      await domHarness.teardownScopedDom();

      // Case 8: Native <audio> scrub while paused before ?seg= transcript arrives cancels pending deep-link seek.
      seedMeetingDetailQueries(makeMeetingDetail({ id: M1, hasAudio: true, hasVideo: false }), []);
      state.search = { seg: SEG2 };
      (globalThis as unknown as { location: { origin: string; pathname: string; search: string; hash: string } }).location = {
        origin: 'https://app.ludy.vn',
        pathname: `/acme/meetings/${M1}`,
        search: `?seg=${SEG2}`,
        hash: '',
      };

      const view8 = mount(<MeetingDetailPage />);
      await view8.render();
      await act(async () => {
        await flushMicrotasks();
      });

      const audioEl8 = view8.container.querySelector('audio')!;
      const { audio: audio8 } = attachFakeAudio(audioEl8, 240);
      await act(async () => {
        audio8.dispatchEvent({ type: 'loadedmetadata', bubbles: false });
      });
      // User scrubs native audio control to 120s while paused before transcript loads.
      await act(async () => {
        audio8.currentTime = 120;
        audio8.dispatchEvent({ type: 'seeking', bubbles: false });
      });
      // Transcript now arrives with SEG2 at 64s: user's 120s position must NOT be overridden.
      await act(async () => {
        state.queryClient.setQueryData(['meetings', 'transcript', 'get', { meetingId: M1 }], {
          meetingId: M1,
          isRecorder: true,
          stage: 'published',
          segments: [makeSegment(SEG2, 64, 80, 'Nam', 'Đoạn chốt thanh toán')],
        });
        await flushMicrotasks();
      });
      expect(audio8.currentTime).toBe(120);
    } finally {
      URL.createObjectURL = savedCreateObjectURL;
      URL.revokeObjectURL = savedRevokeObjectURL;
      if (savedMatchMedia !== undefined) (globalThis as { matchMedia?: unknown }).matchMedia = savedMatchMedia;
      else delete (globalThis as { matchMedia?: unknown }).matchMedia;
      if (savedLocation !== undefined) (globalThis as { location?: unknown }).location = savedLocation;
      else delete (globalThis as { location?: unknown }).location;
    }
  });
});
