// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mounted DOM tests for Highlight Clips Library (Initiative 4K-2, #12969):
// URL param round-trip & backwards compatibility, 5+1 marker + entity + Vietnam date-range + Vietnamese keyword
// filtering, PII/email/phone/UUID/media-ticket citation scrubbing preserving [Đã ẩn ...] marks, Quote draft notes
// append preserving lines/Decimal money/optimistic version lock + no-draft/CRM-off fallback, Email draft CRLF-safe
// mailto: & zero auto-send, viewer fail-closed gate, and opt-in private recorder moment warning & badge.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HIGHLIGHT_REEL_LIMIT_MAX,
  QUOTE_TEXT_MAX,
  type HighlightReel,
  type HighlightReelItem,
  type MeetingListItem,
  type Quote,
  type QuoteSummary,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import {
  HIGHLIGHT_LIBRARY_COPY,
  MAILTO_URL_MAX_LENGTH,
  PRIVATE_NOTES_FETCH_MAX,
  appendCitationToQuoteNotes,
  buildClipEmailDraft,
  buildHighlightLibraryClips,
  buildQuoteNotesSavePayload,
  buildSafeMailtoHref,
  countHighlightClipsByKind,
  fetchScopedPrivateNotes,
  filterHighlightLibraryClips,
  formatScrubbedClipCitation,
  mergeHighlightEntityOptions,
  scrubCitationText,
  selectRecorderOwnedMeetingIdsForPrivateNotes,
  type HighlightLibraryClip,
} from '../src/lib/meeting-highlight-library.ts';
import {
  REEL_FORBIDDEN_PARAMS,
  buildInternalReelUrl,
  parseMeetingReelSearch,
  reelSearchToRpcInput,
  resolveMeetingReelView,
} from '../src/lib/meeting-reel.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_1 = '01900000-0000-7000-8000-000000000101';
const MEETING_2 = '01900000-0000-7000-8000-000000000102';
const HL_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const HL_2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const PARTY_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const DEAL_1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const DEAL_2 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';
const PROJECT_1 = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
const QUOTE_DRAFT_1 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
const QUOTE_SENT_1 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2';
const USER_1 = '01900000-0000-7000-8000-000000000901';
const USER_2 = '01900000-0000-7000-8000-000000000902';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  params: { slug: 'acme' } as Record<string, unknown>,
  search: {} as Record<string, unknown>,
  navigateCalls: [] as Array<Record<string, unknown>>,
  orgRole: 'member' as 'owner' | 'admin' | 'member' | 'viewer',
  crmEnabled: true,
  projectsEnabled: true,
  reelCalls: [] as unknown[],
  meetingsListCalls: 0,
  notesGetCalls: [] as string[],
  crmDealsListCalls: 0,
  crmDealsListInputs: [] as unknown[],
  crmQuotesByDealCalls: [] as string[],
  crmQuotesGetCalls: [] as string[],
  crmQuotesSavePayloads: [] as unknown[],
  crmQuotesSendCalls: 0,
  reelData: { items: [], truncated: false } as HighlightReel,
  meetingsData: [] as MeetingListItem[],
  notesByMeeting: {} as Record<string, string>,
  dealsListData: [] as Array<{ id: string; title: string; partyId?: string; partyName?: string }>,
  quotesByDealData: {} as Record<string, QuoteSummary[]>,
  quotesGetData: {} as Record<string, Quote>,
  meError: null as Error | null,
  meetingsError: null as Error | null,
  notesGetError: null as Error | null,
  reelError: null as Error | null,
  deferQuoteSave: null as null | ((payload: { quoteId: string; version: number; notes?: string | null }) => Promise<Quote>),
  copiedTexts: [] as string[],
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:3000',
  apiUrl: (path: string, origin = 'http://localhost:3000') => `${origin}${path}`,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'crm', 'meetings', 'projects'] }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            const queryKey = opts?.input !== undefined ? [...path, opts.input] : path;
            return {
              queryKey,
              queryFn: async () => {
                if (route === 'org.get') {
                  return { orgId: 'org-acme', slug: 'acme', role: state.orgRole };
                }
                if (route === 'org.apps') {
                  return {
                    apps: [
                      { id: 'crm', effective: state.crmEnabled },
                      { id: 'projects', effective: state.projectsEnabled },
                    ],
                  };
                }
                if (route === 'me.get') {
                  if (state.meError) throw state.meError;
                  return { userId: USER_1, email: 'an@example.com', displayName: 'An', orgs: [] };
                }
                if (route === 'meetings.highlight.listReel') {
                  state.reelCalls.push(opts?.input);
                  if (state.reelError) throw state.reelError;
                  return state.reelData;
                }
                if (route === 'meetings.list') {
                  state.meetingsListCalls += 1;
                  if (state.meetingsError) throw state.meetingsError;
                  return state.meetingsData;
                }
                if (route === 'meetings.results.notesGet') {
                  const meetingId = String((opts?.input as { meetingId?: string } | undefined)?.meetingId ?? '');
                  state.notesGetCalls.push(meetingId);
                  if (state.notesGetError) throw state.notesGetError;
                  return {
                    meetingId,
                    body: state.notesByMeeting[meetingId] ?? '',
                    updatedAt: '2026-12-20T05:00:00.000Z',
                  };
                }
                if (route === 'crm.deals.list') {
                  state.crmDealsListCalls += 1;
                  state.crmDealsListInputs.push(opts?.input);
                  return { items: state.dealsListData, next: null };
                }
                if (route === 'crm.contacts.list') {
                  return { items: [], next: null };
                }
                if (route === 'projects.list') {
                  return { projects: [], canWrite: true, truncated: false };
                }
                if (route === 'crm.quotes.byDeal') {
                  const dealId = String((opts?.input as { dealId?: string } | undefined)?.dealId ?? '');
                  state.crmQuotesByDealCalls.push(dealId);
                  return state.quotesByDealData[dealId] ?? [];
                }
                if (route === 'crm.quotes.get') {
                  const quoteId = String((opts?.input as { quoteId?: string } | undefined)?.quoteId ?? '');
                  state.crmQuotesGetCalls.push(quoteId);
                  const found = state.quotesGetData[quoteId];
                  if (!found) throw new Error(`Quote not found: ${quoteId}`);
                  return found;
                }
                return {};
              },
            };
          };
        }
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      crm: {
        quotes: {
          save: vi.fn(async (payload: unknown) => {
            state.crmQuotesSavePayloads.push(payload);
            const input = payload as { quoteId: string; version: number; notes?: string | null };
            if (state.deferQuoteSave) {
              return await state.deferQuoteSave(input);
            }
            const base = state.quotesGetData[input.quoteId]!;
            return { ...base, version: base.version + 1, notes: input.notes ?? null };
          }),
          send: vi.fn(async () => {
            state.crmQuotesSendCalls += 1;
            throw new Error('crm.quotes.send must never be called from highlight library dialogs');
          }),
        },
      },
    },
    queryClient: state.queryClient,
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    apiFetch: vi.fn(),
    fetchVideoTicket: vi.fn(),
  };
});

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

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useParams: () => state.params,
  useSearch: () => state.search,
  useNavigate: () => (opts: Record<string, unknown>) => {
    state.navigateCalls.push(opts);
    return Promise.resolve();
  },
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
      .replace('$id', params?.id ?? '')
      .replace('$dealId', params?.dealId ?? '');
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
}));

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? createElement('div', { 'data-slot': 'dialog-mock' }, children) : null,
  DialogContent: ({
    children,
    closeLabel: _closeLabel,
    ...rest
  }: { children?: ReactNode; closeLabel?: string } & Record<string, unknown>) =>
    createElement('div', { role: 'dialog', ...rest }, children),
  DialogHeader: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('div', rest, children),
  DialogTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('h2', rest, children),
  DialogDescription: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('p', rest, children),
  DialogFooter: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('div', rest, children),
}));

vi.mock('@ludy/ui/components/switch', () => ({
  Switch: ({
    id,
    checked,
    onCheckedChange,
    ...rest
  }: {
    id?: string;
    checked?: boolean;
    onCheckedChange?: (next: boolean) => void;
  } & Record<string, unknown>) =>
    createElement('button', {
      type: 'button',
      role: 'switch',
      id,
      'aria-checked': String(Boolean(checked)),
      onClick: () => onCheckedChange?.(!checked),
      ...rest,
    }),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingReelPage } = await import('../src/routes/meeting-reel.tsx');
const { InsertClipToQuoteDialog, InsertClipToEmailDraftDialog } = await import(
  '../src/components/meeting-clip-insert-dialogs.tsx'
);

const makeMeeting = (over: Partial<MeetingListItem> & { id: string }): MeetingListItem => ({
  id: over.id,
  title: over.title ?? 'Họp báo giá khách hàng Minh Phát',
  language: 'vi',
  visibility: 'org',
  status: 'ready',
  recorderUserId: over.recorderUserId ?? USER_1,
  startedAt: over.startedAt ?? '2026-12-20T03:00:00.000Z',
  endedAt: over.endedAt ?? '2026-12-20T03:30:00.000Z',
  lengthSeconds: 1800,
  keepVideo: false,
  liveNotes: true,
  summaryTemplate: 'general',
  place: null,
  audioRetentionDate: '2027-01-20',
  textRetentionDate: null,
  hasAudio: over.hasAudio ?? true,
  hasVideo: over.hasVideo ?? false,
  hasTranscript: true,
  platform: null,
  readersCount: 2,
  createdAt: over.createdAt ?? '2026-12-20T03:00:00.000Z',
  updatedAt: over.updatedAt ?? '2026-12-20T03:30:00.000Z',
  labels: over.labels ?? [],
  links: over.links ?? [],
  openActionCount: 0,
});

const makeReelItem = (
  over: Partial<HighlightReelItem> & { highlightId: string; meetingId: string },
): HighlightReelItem => ({
  highlightId: over.highlightId,
  meetingId: over.meetingId,
  meetingTitle: over.meetingTitle ?? 'Họp báo giá khách hàng Minh Phát',
  meetingStartedAt: over.meetingStartedAt ?? '2026-12-20T03:00:00.000Z',
  startSeconds: over.startSeconds ?? 65,
  endSeconds: over.endSeconds ?? 80,
  clipEndSeconds: over.clipEndSeconds ?? 85,
  quote: over.quote ?? 'Chốt giá gói doanh nghiệp 15 triệu đồng mỗi tháng.',
  speakerLabel: over.speakerLabel === undefined ? 'Chị Lan' : over.speakerLabel,
  captionSegments: over.captionSegments ?? [
    { startSeconds: 65, endSeconds: 85, speakerLabel: 'Chị Lan', text: 'Chốt giá gói doanh nghiệp 15 triệu đồng mỗi tháng.' },
  ],
  mine: over.mine ?? true,
  markedBy: over.markedBy === undefined ? null : over.markedBy,
  hasAudio: over.hasAudio ?? true,
  hasVideo: over.hasVideo ?? false,
  durationSeconds: 1800,
});

const makeDraftQuote = (over?: Partial<Quote>): Quote => ({
  id: over?.id ?? QUOTE_DRAFT_1,
  dealId: over?.dealId ?? DEAL_1,
  dealTitle: over?.dealTitle ?? 'Gói triển khai ERP Minh Phát',
  partyId: over?.partyId ?? PARTY_1,
  partyName: over?.partyName ?? 'Công ty Minh Phát',
  number: over?.number ?? 'BG-2026-009',
  revision: over?.revision ?? 1,
  revisesId: null,
  status: over?.status ?? 'draft',
  expired: false,
  validUntil: over?.validUntil ?? '2027-01-15',
  currency: over?.currency ?? 'VND',
  subtotal: over?.subtotal ?? '15000000.00',
  vatAmount: over?.vatAmount ?? '1500000.00',
  total: over?.total ?? '16500000.00',
  lineCount: over?.lines?.length ?? 2,
  sentAt: null,
  sentVia: null,
  firstViewedAt: null,
  version: over?.version ?? 4,
  createdBy: USER_1,
  createdAt: '2026-12-18T02:00:00.000Z',
  updatedAt: '2026-12-20T02:00:00.000Z',
  actorOrigin: 'ui',
  tainted: false,
  notes: over?.notes === undefined ? 'Ghi chú ban đầu của báo giá.' : over.notes,
  terms: over?.terms === undefined ? 'Thanh toán 50% khi ký hợp đồng.' : over.terms,
  buyer: null,
  lines: over?.lines ?? [
    {
      lineNo: 1,
      kind: 'item',
      description: 'Gói bản quyền Ludy Doanh nghiệp',
      unit: 'Gói',
      quantity: '1.500000',
      unitPrice: '10000000.00000000',
      discountPercent: '5.50',
      vatRate: '10%',
      amount: '14175000.00',
      vatAmount: '1417500.00',
      stockItemId: null,
      optional: true,
      selected: true,
      warrantyMonths: 12,
    },
    {
      lineNo: 2,
      kind: 'text',
      description: 'Đã bao gồm đào tạo 2 buổi trực tuyến.',
      unit: null,
      quantity: null,
      unitPrice: null,
      discountPercent: '0',
      vatRate: null,
      amount: '0',
      vatAmount: '0',
      stockItemId: null,
    },
  ],
  links: [],
});

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return root.querySelector(`[data-testid="${testId}"]`);
}

function findAllByTestId(root: FakeDomNode, testId: string): FakeDomNode[] {
  return root.querySelectorAll(`[data-testid="${testId}"]`);
}

function clickNode(node: FakeDomNode) {
  node.dispatchEvent({
    type: 'click',
    bubbles: true,
    cancelable: true,
    target: node,
    currentTarget: node,
  });
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('Highlight Clips Library pure helpers (Initiative 4K-2, #12969)', () => {
  it('round-trips URL params (view, kind, range, q) while keeping backwards compatibility and stripping forbidden params', () => {
    expect(parseMeetingReelSearch({})).toEqual({});
    expect(resolveMeetingReelView({})).toBe('library');
    expect(resolveMeetingReelView({ clip: HL_1 })).toBe('player');
    expect(resolveMeetingReelView({ clip: HL_1, view: 'library' })).toBe('library');

    const parsed = parseMeetingReelSearch({
      targetKind: 'deal',
      targetId: DEAL_1.toUpperCase(),
      mine: '1',
      view: 'library',
      kind: 'pricing',
      range: '30d',
      q: '  chốt   giá\u200B\r\n  ',
      ticket: 'secret-ticket',
      token: 'secret-token',
      sig: 'bad-sig',
      auth: 'bearer-xyz',
    });
    expect(parsed).toEqual({
      targetKind: 'deal',
      targetId: DEAL_1,
      mine: true,
      view: 'library',
      kind: 'pricing',
      range: '30d',
      q: 'chốt giá',
    });

    // Default values `'all'` are omitted to keep clean URLs.
    expect(parseMeetingReelSearch({ kind: 'all', range: 'all', q: '   ' })).toEqual({});

    // TanStack Router parses bare numeric query params (e.g. ?q=2026) as numbers.
    expect(parseMeetingReelSearch({ q: 2026 })).toEqual({ q: '2026' });
    expect(parseMeetingReelSearch({ q: Number.NaN })).toEqual({});

    const built = buildInternalReelUrl({
      origin: 'https://app.ludy.vn',
      orgSlug: 'acme',
      search: {
        ...parsed,
        ...({ ticket: 'leak', token: 'leak', sig: 'leak', auth: 'leak' } as Record<string, unknown>),
      },
    });
    const url = new URL(built);
    expect(url.pathname).toBe('/acme/meetings/reel');
    expect(url.searchParams.get('targetKind')).toBe('deal');
    expect(url.searchParams.get('targetId')).toBe(DEAL_1);
    expect(url.searchParams.get('view')).toBe('library');
    expect(url.searchParams.get('kind')).toBe('pricing');
    expect(url.searchParams.get('range')).toBe('30d');
    expect(url.searchParams.get('q')).toBe('chốt giá');
    for (const forbidden of REEL_FORBIDDEN_PARAMS) {
      expect(url.searchParams.has(forbidden)).toBe(false);
    }
  });

  it('filters clips by entity (party/deal/project), 5+1 marker kinds + highlight, Vietnam date range, and Vietnamese diacritic-tolerant keyword', () => {
    const now = new Date('2026-12-25T10:00:00.000Z'); // 2026-12-25 17:00 ICT
    const meetings: MeetingListItem[] = [
      makeMeeting({
        id: MEETING_1,
        title: 'Họp chốt giá gói doanh nghiệp',
        startedAt: '2026-12-22T02:00:00.000Z',
        recorderUserId: USER_1,
        links: [
          { kind: 'party', id: PARTY_1, name: 'Công ty Minh Phát' },
          { kind: 'deal', id: DEAL_1, name: 'Hợp đồng Q1' },
        ],
      }),
      makeMeeting({
        id: MEETING_2,
        title: 'Họp triển khai dự án Bắc Bộ',
        startedAt: '2026-11-10T02:00:00.000Z',
        recorderUserId: USER_2,
        links: [{ kind: 'project', id: PROJECT_1, name: 'Dự án Bắc Bộ' }],
      }),
    ];

    const reelItems: HighlightReelItem[] = [
      makeReelItem({
        highlightId: HL_1,
        meetingId: MEETING_1,
        meetingTitle: meetings[0]!.title,
        meetingStartedAt: meetings[0]!.startedAt,
        quote: 'Đồng ý mức giá ưu đãi 15 triệu cho gói năm.',
        mine: true,
      }),
      makeReelItem({
        highlightId: HL_2,
        meetingId: MEETING_2,
        meetingTitle: meetings[1]!.title,
        meetingStartedAt: meetings[1]!.startedAt,
        quote: '[Rủi ro] Cần kiểm tra lại tiến độ bàn giao hạ tầng.',
        mine: false,
      }),
    ];

    const privateNotes = new Map<string, string>([
      [MEETING_1, '[02:15] [Giá/Chốt] Khách chốt giảm 5% khi thanh toán sớm\n[04:00] [Quyết định] Ký phụ lục tuần tới'],
      // Non-recorder meeting note must be ignored by defense-in-depth owner check.
      [MEETING_2, '[01:00] [Câu hỏi] Không được phép lộ ghi chú người khác'],
    ]);

    const clips = buildHighlightLibraryClips({
      reelItems,
      meetings,
      privateNotesByMeeting: privateNotes,
      includePrivateMarkers: true,
      currentUserId: USER_1,
    });

    // 2 published highlights + 2 recorder-owned private markers = 4 clips (USER_2 note excluded!)
    expect(clips).toHaveLength(4);
    expect(clips.filter((c) => c.isPrivate)).toHaveLength(2);

    const counts = countHighlightClipsByKind(clips, {}, { now });
    expect(counts.all).toBe(4);
    expect(counts.highlight).toBe(1);
    expect(counts.pricing).toBe(1);
    expect(counts.decision).toBe(1);
    expect(counts.risk).toBe(1);

    // Filter by Deal
    expect(filterHighlightLibraryClips(clips, { targetKind: 'deal', targetId: DEAL_1 }, { now })).toHaveLength(3);
    // Filter by Project
    expect(filterHighlightLibraryClips(clips, { targetKind: 'project', targetId: PROJECT_1 }, { now })).toHaveLength(1);
    // Filter by marker kind `pricing`
    const pricingClips = filterHighlightLibraryClips(clips, { kind: 'pricing' }, { now });
    expect(pricingClips).toHaveLength(1);
    expect(pricingClips[0]?.isPrivate).toBe(true);
    // Filter by Vietnam date range `7d` (excludes Nov 10 meeting)
    expect(filterHighlightLibraryClips(clips, { range: '7d' }, { now })).toHaveLength(3);
    // Vietnamese diacritic-tolerant keyword search
    const kwClips = filterHighlightLibraryClips(clips, { q: 'thanh toan som' }, { now });
    expect(kwClips).toHaveLength(1);
    expect(kwClips[0]?.kind).toBe('pricing');

    // Entity options merge meeting links + lazy CRM/Projects entities
    const merged = mergeHighlightEntityOptions({
      meetings,
      deals: [
        { id: DEAL_1, title: 'Hợp đồng Q1' },
        { id: DEAL_2, title: 'Cơ hội mới chưa có cuộc họp' },
      ],
    });
    expect(merged.deal).toHaveLength(2);
    expect(merged.deal[0]?.id).toBe(DEAL_1);
    expect(merged.deal[0]?.count).toBe(1);
    expect(merged.deal[1]?.id).toBe(DEAL_2);
    expect(merged.deal[1]?.count).toBe(0);
  });

  it('scrubs PII, emails, phone numbers, raw UUIDs, URLs, media tickets/tokens, and control/BiDi chars while preserving [Đã ẩn ...] marks', () => {
    const syntheticJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'sig1234567890'].join('.');
    const raw =
      'Liên hệ lan.nguyen@example.com hoặc 0912 345 678 (+84 988-111-222), mã ' +
      `${DEAL_1}, xem https://app.ludy.vn/acme/meetings/${MEETING_1}?ticket=secret123 ` +
      'hoặc /api/meetings/123/video?token=tok_abc Bearer abcdef1234567890 ' +
      `${syntheticJwt} ` +
      'ticket=my_media_ticket_999 tick\u200Bet=smuggled_999 \u202E [Đã ẩn số điện thoại] và [Đã ẩn email] \u2014 chốt gói 15 triệu.';

    const scrubbed = scrubCitationText(raw);
    expect(scrubbed).not.toContain('lan.nguyen@example.com');
    expect(scrubbed).not.toContain('0912');
    expect(scrubbed).not.toContain('988-111-222');
    expect(scrubbed).not.toContain(DEAL_1);
    expect(scrubbed).not.toContain('https://');
    expect(scrubbed).not.toContain('/api/');
    expect(scrubbed).not.toContain('secret123');
    expect(scrubbed).not.toContain('tok_abc');
    expect(scrubbed).not.toContain('my_media_ticket_999');
    expect(scrubbed).not.toContain('smuggled_999');
    expect(scrubbed).not.toContain('Bearer');
    expect(scrubbed).not.toContain('eyJhbGci');
    expect(scrubbed).not.toContain('\u202E');
    expect(scrubbed).not.toContain('\u2014');
    expect(scrubbed).toContain('[Đã ẩn số điện thoại]');
    expect(scrubbed).toContain('[Đã ẩn email]');
    expect(scrubbed).toContain('chốt gói 15 triệu');

    const citation = formatScrubbedClipCitation(
      {
        startSeconds: 125,
        speakerLabel: 'Chị Lan (lan@example.com)',
        quote: 'Gọi 0909123456 hoặc [Đã ẩn CCCD] để xác nhận đơn.',
        meetingTitle: `Họp với ${PARTY_1}`,
        meetingStartedAt: '2026-12-20T18:00:00.000Z', // 2026-12-21 01:00 in Asia/Ho_Chi_Minh!
      },
      'vi',
    );
    expect(citation).toContain('[02:05]');
    expect(citation).toContain('21/12/2026');
    expect(citation).toContain('[Đã ẩn CCCD]');
    expect(citation).not.toContain('lan@example.com');
    expect(citation).not.toContain('0909123456');
    expect(citation).not.toContain(PARTY_1);
  });

  it('appends quote notes cleanly within QUOTE_TEXT_MAX, preserves existing formatting verbatim, reports doesNotFit near limit, and preserves Quote lines, Decimal money strings, and optimistic version lock verbatim', () => {
    const quote = makeDraftQuote();
    const existingRich = 'Cột A\tCột B · \uD83D\uDC68\u200D\uD83D\uDCBB · mục 1 \u2013 mục 2';
    const appended = appendCitationToQuoteNotes(existingRich, '[01:05] Chị Lan: "Chốt gói 15 triệu."');
    expect(appended.truncated).toBe(false);
    expect(appended.doesNotFit).toBe(false);
    expect(appended.nextNotes).toBe(`${existingRich}\n\n[01:05] Chị Lan: "Chốt gói 15 triệu."`);

    // Near the 2,000-character limit: never cut mid-quote or silently drop the citation.
    const almostFull = 'A'.repeat(QUOTE_TEXT_MAX - 10);
    const oversized = appendCitationToQuoteNotes(almostFull, 'B'.repeat(100));
    expect(oversized.doesNotFit).toBe(true);
    expect(oversized.truncated).toBe(false);
    expect(oversized.nextNotes).toBe(almostFull);

    const payload = buildQuoteNotesSavePayload(quote, appended.nextNotes);
    expect(payload.quoteId).toBe(QUOTE_DRAFT_1);
    expect(payload.version).toBe(4);
    expect(payload.validUntil).toBe('2027-01-15');
    expect(payload.currency).toBe('VND');
    expect(payload.terms).toBe('Thanh toán 50% khi ký hợp đồng.');
    expect(payload.notes).toBe(appended.nextNotes);
    expect(payload.notes).toContain('Cột A\tCột B');
    expect(payload.notes).toContain('\uD83D\uDC68\u200D\uD83D\uDCBB');
    expect(payload.notes).toContain('\u2013');
    expect(payload.lines).toEqual([
      {
        kind: 'item',
        description: 'Gói bản quyền Ludy Doanh nghiệp',
        unit: 'Gói',
        quantity: '1.500000',
        unitPrice: '10000000.00000000',
        discountPercent: '5.50',
        vatRate: '10%',
        stockItemId: null,
        optional: true,
        selected: true,
        warrantyMonths: 12,
      },
      {
        kind: 'text',
        description: 'Đã bao gồm đào tạo 2 buổi trực tuyến.',
      },
    ]);
  });

  it('builds CRLF-safe, length-capped mailto links and client-safe vs internal email drafts', () => {
    const clip: HighlightLibraryClip = {
      id: HL_1,
      source: 'highlight',
      kind: 'highlight',
      isPrivate: false,
      highlightId: HL_1,
      meetingId: MEETING_1,
      meetingTitle: 'Họp báo giá Minh Phát',
      meetingStartedAt: '2026-12-20T03:00:00.000Z',
      startSeconds: 65,
      endSeconds: 80,
      clipEndSeconds: 85,
      speakerLabel: 'Chị Lan',
      quote: 'Liên hệ sales@example.com, xem https://internal.ludy.vn/secret?ticket=abc',
      captionPreview: null,
      mine: true,
      markedBy: null,
      hasAudio: true,
      hasVideo: false,
      links: [],
    };

    const clientDraft = buildClipEmailDraft({
      clip,
      locale: 'vi',
      clientSafe: true,
      orgSlug: 'acme',
      origin: 'https://app.ludy.vn',
    });
    expect(clientDraft.internalUrl).toBe('');
    expect(clientDraft.body).not.toContain('sales@example.com');
    expect(clientDraft.body).not.toContain('https://');
    expect(clientDraft.body).not.toContain('ticket=abc');

    const internalDraft = buildClipEmailDraft({
      clip,
      locale: 'vi',
      clientSafe: false,
      orgSlug: 'acme',
      origin: 'https://app.ludy.vn',
    });
    expect(internalDraft.internalUrl).toContain(`/acme/meetings/${MEETING_1}?tab=transcript&clip=65-85&hl=${HL_1}`);
    expect(internalDraft.internalUrl).not.toContain('ticket=');
    expect(internalDraft.body).toContain(internalDraft.internalUrl);
    expect(internalDraft.body).not.toContain('ticket=abc');

    const mailto = buildSafeMailtoHref({
      to: 'victim@example.com\r\nBcc:evil@attacker.test',
      subject: 'Chốt báo giá\r\nBcc: injected@evil.test',
      body: 'Xin chào\r\nNội dung trích dẫn.',
    });
    expect(mailto.truncated).toBe(false);
    expect(mailto.href.startsWith('mailto:?subject=')).toBe(true);
    const subjectParam = mailto.href.split('subject=')[1]?.split('&body=')[0] ?? '';
    expect(subjectParam.toUpperCase()).not.toContain('%0D');
    expect(subjectParam.toUpperCase()).not.toContain('%0A');

    // CRLF-split recipient address is rejected rather than spliced, and emoji subject truncation never throws URIError.
    const splicedTo = buildSafeMailtoHref({
      to: 'victim@example.com\r\n.evil.com',
      subject: `${'A'.repeat(159)}\u{1F680}extra`,
      body: 'OK',
    });
    expect(splicedTo.href.startsWith('mailto:?subject=')).toBe(true);

    const longMailto = buildSafeMailtoHref({
      subject: 'Chốt giá',
      body: 'Nội dung rất dài '.repeat(500),
    });
    expect(longMailto.truncated).toBe(true);
    expect(longMailto.href.length).toBeLessThanOrEqual(MAILTO_URL_MAX_LENGTH);
  });

  it('caps recorder-owned private notes fetching at 15, honors concurrency <= 3, and aborts cleanly', async () => {
    const manyMeetings = Array.from({ length: 20 }, (_, i) =>
      makeMeeting({
        id: `01900000-0000-7000-8000-${String(i + 1).padStart(12, '0')}`,
        recorderUserId: i % 4 === 0 ? USER_2 : USER_1,
        startedAt: `2026-12-${String((i % 20) + 1).padStart(2, '0')}T02:00:00.000Z`,
      }),
    );
    const selected = selectRecorderOwnedMeetingIdsForPrivateNotes(manyMeetings, USER_1);
    expect(selected.length).toBeLessThanOrEqual(PRIVATE_NOTES_FETCH_MAX);
    expect(selected.every((id) => manyMeetings.find((m) => m.id === id)?.recorderUserId === USER_1)).toBe(true);

    let active = 0;
    let peak = 0;
    const map = await fetchScopedPrivateNotes(
      selected.slice(0, 7),
      async (id) => {
        active += 1;
        if (active > peak) peak = active;
        await Promise.resolve();
        active -= 1;
        if (id === selected[2]) throw new Error('403 Forbidden');
        return { body: `[00:10] [Quyết định] Note for ${id}` };
      },
      { concurrency: 3 },
    );
    expect(peak).toBeLessThanOrEqual(3);
    expect(map.size).toBe(6);

    const ac = new AbortController();
    ac.abort();
    const aborted = await fetchScopedPrivateNotes(selected.slice(0, 3), async () => ({ body: 'nope' }), {
      signal: ac.signal,
    });
    expect(aborted.size).toBe(0);
  });

  it('provides complete VI/EN copy without em dashes or non-Vy coworker prompts', () => {
    for (const locale of ['vi', 'en'] as const) {
      const copy = HIGHLIGHT_LIBRARY_COPY[locale];
      for (const value of Object.values(copy)) {
        const rendered =
          typeof value === 'function'
            ? (value as (...args: unknown[]) => string)('test', '100 VND', 2)
            : value;
        expect(rendered).not.toContain('\u2014');
        expect(rendered).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/i);
      }
    }
  });
});

describe('Mounted Highlight Clips Library & Insert Dialogs DOM tests (Initiative 4K-2, #12969)', () => {
  const harness = createScopedDomHarness();

  beforeEach(() => {
    harness.installScopedDom();
    setCurrentOrg('acme');
    state.queryClient.clear();
    state.params = { slug: 'acme' };
    state.search = {};
    state.navigateCalls = [];
    state.orgRole = 'member';
    state.crmEnabled = true;
    state.projectsEnabled = true;
    state.reelCalls = [];
    state.meetingsListCalls = 0;
    state.notesGetCalls = [];
    state.crmDealsListCalls = 0;
    state.crmDealsListInputs = [];
    state.crmQuotesByDealCalls = [];
    state.crmQuotesGetCalls = [];
    state.crmQuotesSavePayloads = [];
    state.crmQuotesSendCalls = 0;
    state.reelData = { items: [], truncated: false };
    state.meetingsData = [];
    state.notesByMeeting = {};
    state.dealsListData = [];
    state.quotesByDealData = {};
    state.quotesGetData = {};
    state.meError = null;
    state.meetingsError = null;
    state.notesGetError = null;
    state.reelError = null;
    state.deferQuoteSave = null;
    state.copiedTexts = [];
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: vi.fn(async (text: string) => {
            state.copiedTexts.push(text);
          }),
        },
      },
    });
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  function mount(node: ReactNode) {
    const container = new FakeDomNode(1, 'div');
    globalThis.document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    act(() => {
      root.render(
        <QueryClientProvider client={state.queryClient}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            {node}
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    return {
      container,
      unmount: () => {
        act(() => {
          root.unmount();
        });
        harness.setMountedRoot(null);
      },
    };
  }

  it('refuses viewer role cleanly in MeetingReelPage before firing listReel, meetings.list, or notesGet', async () => {
    state.orgRole = 'viewer';
    const mounted = mount(<MeetingReelPage />);
    await flushMicrotasks();

    expect(state.reelCalls).toHaveLength(0);
    expect(state.meetingsListCalls).toBe(0);
    expect(state.notesGetCalls).toHaveLength(0);
    expect(findByTestId(mounted.container, 'meeting-highlight-library')).toBeNull();
    expect(mounted.container.textContent).toContain('Không có quyền xem tuyển tập');
    mounted.unmount();
  });

  it('renders Library by default, copies scrubbed citation with polite live feedback, plays clip in player mode, and loads opt-in private markers', async () => {
    state.meetingsData = [
      makeMeeting({
        id: MEETING_1,
        title: 'Họp chốt gói Enterprise',
        recorderUserId: USER_1,
        links: [
          { kind: 'party', id: PARTY_1, name: 'Minh Phát JSC' },
          { kind: 'deal', id: DEAL_1, name: 'Deal Minh Phát' },
        ],
      }),
    ];
    state.reelData = {
      items: [
        makeReelItem({
          highlightId: HL_1,
          meetingId: MEETING_1,
          meetingTitle: 'Họp chốt gói Enterprise',
          quote: 'Gửi báo giá qua an@example.com hoặc 0912345678, chốt 15 triệu.',
        }),
      ],
      truncated: false,
    };
    state.notesByMeeting = {
      [MEETING_1]: '[03:20] [Rủi ro] Khách cần kiểm tra bảo mật trước khi ký',
    };

    const mounted = mount(<MeetingReelPage />);
    await flushMicrotasks();

    expect(findByTestId(mounted.container, 'meeting-highlight-library')).not.toBeNull();
    expect(findAllByTestId(mounted.container, 'highlight-library-card')).toHaveLength(1);
    expect(state.notesGetCalls).toHaveLength(0);

    // Copy scrubbed citation
    act(() => {
      clickNode(findByTestId(mounted.container, 'clip-action-copy-citation')!);
    });
    await flushMicrotasks();
    expect(state.copiedTexts).toHaveLength(1);
    expect(state.copiedTexts[0]).not.toContain('an@example.com');
    expect(state.copiedTexts[0]).not.toContain('0912345678');
    expect(state.copiedTexts[0]).toContain('chốt 15 triệu');
    expect(findByTestId(mounted.container, 'highlight-library-copy-status')?.textContent).toContain(
      'Đã sao chép trích dẫn sạch',
    );

    // Toggle opt-in private recorder markers
    act(() => {
      clickNode(findByTestId(mounted.container, 'highlight-library-private-toggle')!);
    });
    await flushMicrotasks(12);
    expect(state.notesGetCalls).toEqual([MEETING_1]);
    expect(findAllByTestId(mounted.container, 'highlight-library-card')).toHaveLength(2);
    expect(findByTestId(mounted.container, 'clip-private-badge')?.textContent).toBe('Ghi chú riêng');

    // Click Play clip on the published highlight switches to player mode at exact highlightId
    const playButtons = findAllByTestId(mounted.container, 'clip-action-play');
    const highlightPlayBtn = playButtons.find((btn) => btn.tagName === 'BUTTON');
    expect(highlightPlayBtn).toBeDefined();
    act(() => {
      clickNode(highlightPlayBtn!);
    });
    await flushMicrotasks();
    const lastNav = state.navigateCalls[state.navigateCalls.length - 1];
    expect(lastNav?.search).toMatchObject({ view: 'player', clip: HL_1 });

    mounted.unmount();
  });

  it('InsertClipToQuoteDialog saves scrubbed citation to draft quote notes preserving lines/Decimal money/version lock, shows private warning, and handles no-draft fallback', async () => {
    const draftQuote = makeDraftQuote();
    const sentQuoteSummary: QuoteSummary = {
      ...draftQuote,
      id: QUOTE_SENT_1,
      status: 'sent',
      number: 'BG-2026-008',
    };
    state.dealsListData = [{ id: DEAL_1, title: 'Gói triển khai ERP Minh Phát' }];
    state.quotesByDealData = {
      [DEAL_1]: [sentQuoteSummary, draftQuote],
    };
    state.quotesGetData = {
      [QUOTE_DRAFT_1]: draftQuote,
    };

    const privateClip: HighlightLibraryClip = {
      id: `marker:${MEETING_1}:0:pricing`,
      source: 'private_marker',
      kind: 'pricing',
      isPrivate: true,
      highlightId: null,
      meetingId: MEETING_1,
      meetingTitle: 'Họp giá Minh Phát',
      meetingStartedAt: '2026-12-20T03:00:00.000Z',
      startSeconds: 90,
      endSeconds: 90,
      clipEndSeconds: 105,
      speakerLabel: null,
      quote: 'Đồng ý chiết khấu 5%, liên hệ test@example.com',
      captionPreview: null,
      mine: true,
      markedBy: null,
      hasAudio: true,
      hasVideo: false,
      links: [{ kind: 'deal', id: DEAL_1, name: 'Gói triển khai ERP Minh Phát' }],
    };

    const mounted = mount(
      <InsertClipToQuoteDialog
        open
        onOpenChange={() => undefined}
        clip={privateClip}
        slug="acme"
        locale="vi"
        crmEnabled
        canWrite
      />,
    );
    await flushMicrotasks(12);

    // Private warning banner is visible for private recorder moments.
    expect(findByTestId(mounted.container, 'quote-insert-private-warning')).not.toBeNull();
    // Only draft quote is loaded (sent quote skipped).
    expect(state.crmQuotesGetCalls).toEqual([QUOTE_DRAFT_1]);

    const saveBtn = findByTestId(mounted.container, 'quote-insert-save-btn');
    expect(saveBtn).not.toBeNull();
    act(() => {
      clickNode(saveBtn!);
    });
    await flushMicrotasks();

    expect(state.crmQuotesSendCalls).toBe(0);
    expect(state.crmQuotesSavePayloads).toHaveLength(1);
    const savedPayload = state.crmQuotesSavePayloads[0] as {
      quoteId: string;
      version: number;
      notes: string;
      lines: Array<{ unitPrice?: string; quantity?: string }>;
    };
    expect(savedPayload.quoteId).toBe(QUOTE_DRAFT_1);
    expect(savedPayload.version).toBe(4);
    expect(savedPayload.notes).toContain('Ghi chú ban đầu của báo giá.');
    expect(savedPayload.notes).toContain('Đồng ý chiết khấu 5%');
    expect(savedPayload.notes).not.toContain('test@example.com');
    expect(savedPayload.lines[0]?.unitPrice).toBe('10000000.00000000');
    expect(savedPayload.lines[0]?.quantity).toBe('1.500000');
    expect(findByTestId(mounted.container, 'quote-insert-saved-status')).not.toBeNull();
    // Refetch after save must NOT duplicate the appended citation in the textarea.
    const postSaveNotes = findByTestId(mounted.container, 'quote-insert-notes-textarea')?.value ?? '';
    expect(postSaveNotes.split('Đồng ý chiết khấu 5%').length - 1).toBe(1);
    mounted.unmount();

    // No-draft fallback when deal has only sent quotes
    state.queryClient.clear();
    state.quotesByDealData = { [DEAL_1]: [sentQuoteSummary] };
    const noDraft = mount(
      <InsertClipToQuoteDialog
        open
        onOpenChange={() => undefined}
        clip={privateClip}
        slug="acme"
        locale="vi"
        crmEnabled
        canWrite
      />,
    );
    await flushMicrotasks(10);
    expect(findByTestId(noDraft.container, 'quote-insert-no-draft')).not.toBeNull();
    expect(findByTestId(noDraft.container, 'quote-insert-open-deal-link')?.attrs.get('href')).toBe(
      `/acme/deals/${DEAL_1}?tab=quotes`,
    );
    noDraft.unmount();

    // Viewer fail-closed inside Quote Dialog (0 CRM queries)
    state.queryClient.clear();
    state.crmDealsListCalls = 0;
    const viewerBlocked = mount(
      <InsertClipToQuoteDialog
        open
        onOpenChange={() => undefined}
        clip={privateClip}
        slug="acme"
        locale="vi"
        crmEnabled
        canWrite={false}
      />,
    );
    await flushMicrotasks();
    expect(state.crmDealsListCalls).toBe(0);
    expect(findByTestId(viewerBlocked.container, 'quote-insert-viewer-blocked')).not.toBeNull();
    viewerBlocked.unmount();
  });

  it('InsertClipToEmailDraftDialog defaults client-safe ON, renders CRLF-safe mailto & followup link, shows private warning, and never auto-sends', async () => {
    const privateClip: HighlightLibraryClip = {
      id: `marker:${MEETING_1}:0:decision`,
      source: 'private_marker',
      kind: 'decision',
      isPrivate: true,
      highlightId: null,
      meetingId: MEETING_1,
      meetingTitle: 'Họp triển khai\r\nBcc:evil@example.com',
      meetingStartedAt: '2026-12-20T03:00:00.000Z',
      startSeconds: 45,
      endSeconds: 45,
      clipEndSeconds: 60,
      speakerLabel: null,
      quote: 'Chốt triển khai tuần sau, gửi qua private@example.com',
      captionPreview: null,
      mine: true,
      markedBy: null,
      hasAudio: true,
      hasVideo: false,
      links: [],
    };

    const mounted = mount(
      <InsertClipToEmailDraftDialog
        open
        onOpenChange={() => undefined}
        clip={privateClip}
        slug="acme"
        locale="vi"
        origin="https://app.ludy.vn"
      />,
    );
    await flushMicrotasks();

    expect(findByTestId(mounted.container, 'email-insert-private-warning')).not.toBeNull();
    const toggle = findByTestId(mounted.container, 'email-insert-client-safe-toggle')!;
    expect(toggle.attrs.get('aria-checked')).toBe('true');

    const bodyNode = findByTestId(mounted.container, 'email-insert-body')!;
    const clientBody = bodyNode.value;
    expect(clientBody).not.toContain('private@example.com');
    expect(clientBody).not.toContain('https://app.ludy.vn');

    const mailtoLink = findByTestId(mounted.container, 'email-insert-mailto')!;
    const href = mailtoLink.attrs.get('href') ?? '';
    expect(href.startsWith('mailto:?subject=')).toBe(true);
    const encodedSubject = href.split('subject=')[1]?.split('&body=')[0] ?? '';
    expect(encodedSubject.toUpperCase()).not.toContain('%0D');
    expect(encodedSubject.toUpperCase()).not.toContain('%0A');

    const followupLink = findByTestId(mounted.container, 'email-insert-open-followup')!;
    expect(followupLink.attrs.get('href')).toBe(`/acme/meetings/${MEETING_1}?tab=followup`);

    // Copy draft works cleanly
    act(() => {
      clickNode(findByTestId(mounted.container, 'email-insert-copy')!);
    });
    await flushMicrotasks();
    expect(state.copiedTexts).toHaveLength(1);
    expect(state.copiedTexts[0]).toContain('Chốt triển khai tuần sau');

    // Switching client-safe OFF adds clean internal link with zero tickets/tokens
    act(() => {
      clickNode(toggle);
    });
    await flushMicrotasks();
    expect(toggle.attrs.get('aria-checked')).toBe('false');
    const internalBody = findByTestId(mounted.container, 'email-insert-body')?.value ?? '';
    expect(internalBody).toContain(`/acme/meetings/${MEETING_1}?tab=transcript&clip=45-60`);
    expect(internalBody).not.toContain('ticket=');

    mounted.unmount();
  });

  it('requests HIGHLIGHT_REEL_LIMIT_MAX (50), shows truncated notice in both grid and filtered-empty state, and surfaces private-markers errors with retry', async () => {
    state.meetingsData = [
      makeMeeting({
        id: MEETING_1,
        recorderUserId: USER_1,
      }),
    ];
    state.reelData = {
      items: [
        makeReelItem({
          highlightId: HL_1,
          meetingId: MEETING_1,
          quote: 'Đoạn nổi bật nằm trong nhóm 50 bản ghi mới nhất.',
        }),
      ],
      truncated: true,
    };

    const mounted = mount(<MeetingReelPage />);
    await flushMicrotasks();

    // Verifies full bounded server window (50) is requested.
    expect(state.reelCalls).toHaveLength(1);
    expect((state.reelCalls[0] as { limit?: number } | undefined)?.limit).toBe(
      HIGHLIGHT_REEL_LIMIT_MAX,
    );

    // Truncated notice renders alongside the populated grid.
    expect(findByTestId(mounted.container, 'highlight-library-grid')).not.toBeNull();
    const truncatedNotice = findByTestId(mounted.container, 'highlight-library-truncated-notice');
    expect(truncatedNotice).not.toBeNull();
    expect(truncatedNotice?.textContent).toContain('1');

    // Toggle private markers while me.get fails -> inline error with retry button appears.
    state.meError = new Error('Profile temporarily unavailable');
    act(() => {
      clickNode(findByTestId(mounted.container, 'highlight-library-private-toggle')!);
    });
    await flushMicrotasks();

    expect(findByTestId(mounted.container, 'highlight-library-private-error')).not.toBeNull();
    const retryBtn = findByTestId(mounted.container, 'highlight-library-private-retry');
    expect(retryBtn).not.toBeNull();

    // Retry succeeds after error clears.
    state.meError = null;
    state.notesByMeeting = { [MEETING_1]: '[00:30] [Rủi ro] Chờ phản hồi kế toán' };
    act(() => {
      clickNode(retryBtn!);
    });
    await flushMicrotasks();
    expect(findByTestId(mounted.container, 'highlight-library-private-error')).toBeNull();
    expect(mounted.container.textContent).toContain('Chờ phản hồi kế toán');

    mounted.unmount();

    // Filtered-empty state when truncated: true also surfaces the truncated notice and hint.
    state.search = { q: 'khong-ton-tai-trong-50-ban-ghi' };
    const emptyTruncated = mount(<MeetingReelPage />);
    await flushMicrotasks();
    expect(findByTestId(emptyTruncated.container, 'highlight-library-grid')).toBeNull();
    expect(findByTestId(emptyTruncated.container, 'highlight-library-truncated-notice')).not.toBeNull();
    expect(emptyTruncated.container.textContent).toContain('đoạn nổi bật mới nhất');
    emptyTruncated.unmount();

    // When all notesGet calls fail under the private-markers toggle, show inline error and allow retry.
    state.search = {};
    state.notesGetError = new Error('503 Notes temporarily unavailable');
    const notesFailMount = mount(<MeetingReelPage />);
    await flushMicrotasks();
    act(() => {
      clickNode(findByTestId(notesFailMount.container, 'highlight-library-private-toggle')!);
    });
    await flushMicrotasks();
    expect(findByTestId(notesFailMount.container, 'highlight-library-private-error')).not.toBeNull();

    state.notesGetError = null;
    state.notesByMeeting = { [MEETING_1]: '[01:10] [Câu hỏi] Phục hồi sau khi thử lại' };
    act(() => {
      clickNode(findByTestId(notesFailMount.container, 'highlight-library-private-retry')!);
    });
    await flushMicrotasks();
    expect(findByTestId(notesFailMount.container, 'highlight-library-private-error')).toBeNull();
    expect(notesFailMount.container.textContent).toContain('Phục hồi sau khi thử lại');
    notesFailMount.unmount();

    // Never paints a stale reel cached before mount at the 50-item limit while revalidating.
    state.queryClient.clear();
    state.reelError = new Error('Access revoked');
    state.queryClient.setQueryData(['org', 'get'], { orgId: 'org-acme', slug: 'acme', role: 'member' });
    state.queryClient.setQueryData(
      ['meetings', 'highlight', 'listReel', reelSearchToRpcInput(parseMeetingReelSearch({}), HIGHLIGHT_REEL_LIMIT_MAX)],
      {
        items: [makeReelItem({ highlightId: HL_1, meetingId: MEETING_1, quote: 'Stale revoked secret quote.' })],
        truncated: false,
      },
    );
    const staleMount = mount(<MeetingReelPage />);
    expect(staleMount.container.textContent).not.toContain('Stale revoked secret quote.');
    await flushMicrotasks();
    expect(staleMount.container.textContent).not.toContain('Stale revoked secret quote.');
    staleMount.unmount();
  });

  it('InsertClipToQuoteDialog disables Save and offers retry + copy fallback when existing notes leave no room for the full citation', async () => {
    const nearlyFullQuote = makeDraftQuote({
      notes: 'G'.repeat(QUOTE_TEXT_MAX - 5),
    });
    state.quotesByDealData = {
      [DEAL_1]: [nearlyFullQuote],
    };
    state.quotesGetData = { [QUOTE_DRAFT_1]: nearlyFullQuote };
    const clip: HighlightLibraryClip = {
      id: HL_1,
      source: 'highlight',
      kind: 'highlight',
      isPrivate: false,
      highlightId: HL_1,
      meetingId: MEETING_1,
      meetingTitle: 'Họp chốt giá',
      meetingStartedAt: '2026-12-20T03:00:00.000Z',
      startSeconds: 65,
      endSeconds: 80,
      clipEndSeconds: 85,
      speakerLabel: 'Chị Lan',
      quote: 'Chốt gói doanh nghiệp 15 triệu đồng.',
      captionPreview: null,
      mine: true,
      markedBy: null,
      hasAudio: true,
      hasVideo: false,
      links: [{ kind: 'deal', id: DEAL_1, name: 'Hợp đồng Minh Phát' }],
    };

    const mounted = mount(
      <InsertClipToQuoteDialog
        open
        onOpenChange={() => undefined}
        clip={clip}
        slug="acme"
        locale="vi"
        crmEnabled
        canWrite
      />,
    );
    await flushMicrotasks();

    expect(findByTestId(mounted.container, 'quote-insert-does-not-fit')).not.toBeNull();
    const saveBtn = findByTestId(mounted.container, 'quote-insert-save-btn')!;
    expect(saveBtn.disabled).toBe(true);
    const notesTextarea = findByTestId(mounted.container, 'quote-insert-notes-textarea')!;
    expect(notesTextarea.value).toBe('G'.repeat(QUOTE_TEXT_MAX - 5));
    expect(state.crmQuotesSavePayloads).toHaveLength(0);

    // Fallback copy works while notes are full.
    act(() => {
      clickNode(findByTestId(mounted.container, 'quote-insert-fallback-copy')!);
    });
    await flushMicrotasks();
    expect(state.copiedTexts).toHaveLength(1);
    expect(state.copiedTexts[0]).toContain('Chốt gói doanh nghiệp 15 triệu đồng.');

    mounted.unmount();
  });

  it('InsertClipToQuoteDialog locks deal/quote selects and textarea while saving and prevents mid-save quote A notes from overwriting quote B', async () => {
    const quoteA = makeDraftQuote({
      id: QUOTE_DRAFT_1,
      notes: 'Ghi chú riêng của báo giá A.',
      version: 2,
    });
    const quoteB = makeDraftQuote({
      id: 'ffffffff-ffff-4fff-8fff-fffffffffff9',
      notes: 'Ghi chú riêng của báo giá B.',
      version: 7,
    });
    state.quotesByDealData = {
      [DEAL_1]: [quoteA, quoteB],
    };
    state.quotesGetData = {
      [quoteA.id]: quoteA,
      [quoteB.id]: quoteB,
    };

    let resolveSave!: (saved: Quote) => void;
    state.deferQuoteSave = () =>
      new Promise<Quote>((resolve) => {
        resolveSave = resolve;
      });

    const clip: HighlightLibraryClip = {
      id: HL_1,
      source: 'highlight',
      kind: 'highlight',
      isPrivate: false,
      highlightId: HL_1,
      meetingId: MEETING_1,
      meetingTitle: 'Họp chốt giá',
      meetingStartedAt: '2026-12-20T03:00:00.000Z',
      startSeconds: 65,
      endSeconds: 80,
      clipEndSeconds: 85,
      speakerLabel: 'Chị Lan',
      quote: 'Chốt gói doanh nghiệp 15 triệu đồng.',
      captionPreview: null,
      mine: true,
      markedBy: null,
      hasAudio: true,
      hasVideo: false,
      links: [{ kind: 'deal', id: DEAL_1, name: 'Hợp đồng Minh Phát' }],
    };

    const mounted = mount(
      <InsertClipToQuoteDialog
        open
        onOpenChange={() => undefined}
        clip={clip}
        slug="acme"
        locale="vi"
        crmEnabled
        canWrite
      />,
    );
    await flushMicrotasks();

    const dealSelect = findByTestId(mounted.container, 'quote-insert-deal-select')!;
    const quoteSelect = findByTestId(mounted.container, 'quote-insert-quote-select')!;
    const textarea = findByTestId(mounted.container, 'quote-insert-notes-textarea')!;
    const saveBtn = findByTestId(mounted.container, 'quote-insert-save-btn')!;

    expect(dealSelect.disabled).toBe(false);
    expect(quoteSelect.disabled).toBe(false);
    expect(textarea.disabled).toBe(false);

    // Start deferred save on Quote A.
    act(() => {
      clickNode(saveBtn);
    });
    await flushMicrotasks();

    // Selects and textarea are locked while saving so user cannot switch to Quote B mid-flight.
    expect(dealSelect.disabled).toBe(true);
    expect(quoteSelect.disabled).toBe(true);
    expect(textarea.disabled).toBe(true);
    expect(saveBtn.disabled).toBe(true);

    // Even if a synthetic change event fires on the quote select mid-save, the handler ignores it
    // (never switches selection or fetches Quote B).
    const getCallsBeforeAttempt = state.crmQuotesGetCalls.length;
    act(() => {
      quoteSelect.dispatchEvent({
        type: 'change',
        bubbles: true,
        cancelable: true,
        target: { value: quoteB.id },
        currentTarget: { value: quoteB.id },
      });
    });
    await flushMicrotasks();
    expect(state.crmQuotesGetCalls).toHaveLength(getCallsBeforeAttempt);
    expect(state.crmQuotesGetCalls).not.toContain(quoteB.id);

    // Resolve Quote A's save cleanly.
    const savedQuoteA: Quote = {
      ...quoteA,
      version: quoteA.version + 1,
      notes: `${quoteA.notes}\n\n[01:05] Chị Lan: "Chốt gói doanh nghiệp 15 triệu đồng."`,
    };
    act(() => {
      resolveSave(savedQuoteA);
    });
    await flushMicrotasks();

    expect(dealSelect.disabled).toBe(false);
    expect(quoteSelect.disabled).toBe(false);
    expect(textarea.disabled).toBe(false);
    expect(state.crmQuotesSavePayloads).toHaveLength(1);
    expect((state.crmQuotesSavePayloads[0] as { quoteId: string }).quoteId).toBe(quoteA.id);
    expect(findByTestId(mounted.container, 'quote-insert-saved-status')).not.toBeNull();

    mounted.unmount();
  });

  it('InsertClipToQuoteDialog never auto-selects an unlinked deal, filters deals by linked party, shows partyName, and renders no Save button until a deal is explicitly picked', async () => {
    const otherDealId = DEAL_2;
    state.dealsListData = [
      {
        id: otherDealId,
        partyId: PARTY_1,
        partyName: 'Công ty Minh Phát',
        title: 'Gói triển khai Q1',
      },
    ];
    state.quotesByDealData = {
      [otherDealId]: [makeDraftQuote({ dealId: otherDealId })],
    };
    state.quotesGetData = {
      [QUOTE_DRAFT_1]: makeDraftQuote({ dealId: otherDealId }),
    };

    const unlinkedDealClip: HighlightLibraryClip = {
      id: HL_2,
      source: 'highlight',
      kind: 'highlight',
      isPrivate: false,
      highlightId: HL_2,
      meetingId: MEETING_1,
      meetingTitle: 'Họp trao đổi khách hàng Minh Phát',
      meetingStartedAt: '2026-12-20T03:00:00.000Z',
      startSeconds: 30,
      endSeconds: 45,
      clipEndSeconds: 50,
      speakerLabel: 'Anh Nam',
      quote: 'Cần thêm gói hỗ trợ triển khai.',
      captionPreview: null,
      mine: true,
      markedBy: null,
      hasAudio: true,
      hasVideo: false,
      // Party linked, NO deal linked!
      links: [{ kind: 'party', id: PARTY_1, name: 'Công ty Minh Phát' }],
    };

    const mounted = mount(
      <InsertClipToQuoteDialog
        open
        onOpenChange={() => undefined}
        clip={unlinkedDealClip}
        slug="acme"
        locale="vi"
        crmEnabled
        canWrite
      />,
    );
    await flushMicrotasks();

    // Scoped crm.deals.list by clip's linked partyId.
    expect(state.crmDealsListInputs).toHaveLength(1);
    expect((state.crmDealsListInputs[0] as { partyId?: string } | undefined)?.partyId).toBe(PARTY_1);

    // Must NOT auto-select dealOptions[0], must NOT load quotes, and must NOT render a Save button.
    const dealSelect = findByTestId(mounted.container, 'quote-insert-deal-select')!;
    expect(dealSelect.value).toBe('');
    expect(dealSelect.textContent).toContain('Gói triển khai Q1 (Công ty Minh Phát)');
    expect(state.crmQuotesByDealCalls).toHaveLength(0);
    expect(state.crmQuotesGetCalls).toHaveLength(0);
    expect(findByTestId(mounted.container, 'quote-insert-save-btn')).toBeNull();
    expect(findByTestId(mounted.container, 'quote-insert-no-deal')).not.toBeNull();

    mounted.unmount();
  });
});
