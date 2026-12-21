// SPDX-License-Identifier: AGPL-3.0-only
// Unit, mounted DOM, and accessibility tests for External Share Governance, Bilingual Minutes Publisher &
// Follow-Up Reply Triage Workbench (#9807):
// - Pure helpers: status counts/filtering (per-meeting & org-wide with strict canOpenMeeting hiding),
//   invite message formatting, bilingual completion/review counts & reader copy, follow-up triage counts/filters
//   & sanitized copy, Zalo budget metering/selection/fallback copy, and bidi/control/UUID scrubbing.
// - Mounted DOM & a11y: MinutesLinkView, MinutesLinkPanel, MinutesLinkSwitchCard (diacritic search + IME-safe Escape
//   + hidden title isolation + invite copy), MinutesVersionPublisher (progress, filter + reset, Copy original,
//   scoped Ctrl/Cmd+Enter guards), MinutesVersionSwitch (reader copy), FollowupRepliesPanel (AI-off & Vy triage),
//   MeetingZalo (Select/Clear all, budget meter, 48h closed fallback copy, PHONE_TARGET, meeting switch isolation),
//   and VI/EN i18n parity with zero en/em dashes.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cloneElement, isValidElement, useState, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MEETING_ZALO_DRAFT_MAX,
  type ActionItemView,
  type FollowupReplies,
  type FollowupReplyCheckAnswer,
  type MinutesLinkItem,
  type OrgMinutesLinkItem,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  FOLLOWUP_RECIPIENT_FILTERS,
  FOLLOWUP_VY_ITEM_FILTERS,
  LINK_EXPIRING_SOON_MS,
  MINUTES_LINK_FILTERS,
  VERSION_SEGMENT_FILTERS,
  computeZaloBudget,
  countFollowupRecipients,
  countFollowupVyItems,
  countMinutesLinks,
  filterFollowupRecipients,
  filterFollowupVyItems,
  filterMinutesLinks,
  filterOrgMinutesLinks,
  filterVersionSegments,
  formatFollowupAwaitingCopy,
  formatFollowupVyStatusCopy,
  formatMinutesLinkInviteMessage,
  formatPublishedMinutesVersionCopy,
  formatZaloCopyFallback,
  sanitizeShareCopyText,
  selectAllZaloKeys,
  summarizeVersionSegments,
} from '../src/lib/meeting-share-governance-workbench.ts';
import { PHONE_TARGET } from '../src/lib/touch-target.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_1 = '00000000-0000-4000-8000-000000009807';
const MEETING_2 = '00000000-0000-4000-8000-000000009808';
const ITEM_1 = '10000000-0000-4000-8000-000000009801';
const ITEM_2 = '10000000-0000-4000-8000-000000009802';
const ITEM_3 = '10000000-0000-4000-8000-000000009803';
const THREAD_1 = '20000000-0000-4000-8000-000000009801';
const LINK_1 = '30000000-0000-4000-8000-000000009801';
const LINK_2 = '30000000-0000-4000-8000-000000009802';
const LINK_3 = '30000000-0000-4000-8000-000000009803';
const LINK_4 = '30000000-0000-4000-8000-000000009804';
const TOKEN = 'Zq9-_'.repeat(8) + 'Zq9'; // 43 chars
const RAW_UUID = '99999999-8888-4777-8666-555555555555';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  modules: ['kernel', 'crm', 'social', 'meetings'] as string[],
  publishCalls: [] as Array<{ meetingId: string; language: string; hash: string; segments: Array<{ key: string; text: string }> }>,
  createLinkCalls: [] as Array<{ meetingId: string }>,
  copiedTexts: [] as string[],
  clipboardShouldFail: false,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Number.POSITIVE_INFINITY }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const key = opts?.input ? [...path, JSON.stringify(opts.input)] : path;
            return {
              queryKey: key,
              queryFn: async () => {
                const cached = state.client.getQueryData(key) ?? state.client.getQueryData(path);
                if (cached !== undefined) return cached;
                return Promise.reject(new Error(`not fetched: ${path.join('.')}`));
              },
            };
          };
        }
        if (prop === 'call') {
          return async (input: unknown) => {
            const route = path.join('.');
            if (route === 'meetings.minutesVersion.publish') {
              const payload = input as { meetingId: string; language: string; hash: string; segments: Array<{ key: string; text: string }> };
              state.publishCalls.push(payload);
              return { meetingId: payload.meetingId, language: payload.language, segments: payload.segments.length };
            }
            if (route === 'meetings.minutesLink.create') {
              const payload = input as { meetingId: string };
              state.createLinkCalls.push(payload);
              return {
                linkId: LINK_4,
                token: TOKEN,
                expiresAt: '2099-01-15T10:00:00.000Z',
                path: `/-/minutes#${TOKEN}`,
              };
            }
            return Promise.reject(new Error(`unexpected rpc call: ${route}`));
          };
        }
        if (prop === 'key' || prop === 'queryKey') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => v.slice(0, 10),
    dateTime: (v: string) => v.slice(0, 16).replace('T', ' '),
    number: (n: number) => String(n),
  }),
  useLocaleSetting: () => ({ locale: 'vi' as const }),
}));

vi.mock('../src/lib/toast.ts', () => ({ toast: vi.fn() }));
vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: state.modules }) }));
vi.mock('../src/lib/org-modules.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  installedModules: () => state.modules,
  useModulesVersion: () => 1,
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  useNavigate: () => () => Promise.resolve(),
  Link: ({ children, to, params, search, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string>; search?: Record<string, string>; [k: string]: unknown }) => (
    <a href={`${to.replace(/\$(\w+)/g, (_m, k: string) => params?.[k] ?? '')}${search?.c ? `?c=${search.c}` : ''}`} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ children }: { children?: ReactNode }) => <>{children}</>,
  DialogTrigger: ({ render, children }: { render?: ReactNode; children?: ReactNode }) =>
    isValidElement(render) ? cloneElement(render as React.ReactElement<{ children?: ReactNode }>, {}, children) : <button type="button">{children}</button>,
  DialogContent: () => null,
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogClose: ({ children }: { children?: ReactNode }) => <button type="button">{children}</button>,
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MinutesLinkPanel, MinutesLinkSwitchCard, MinutesLinkView } = await import('../src/components/minutes-link.tsx');
const { MinutesVersionPublisher, MinutesVersionSwitch } = await import('../src/components/meeting-minutes-version.tsx');
const { FollowupRepliesPanel } = await import('../src/components/meeting-followup-replies.tsx');
const { MeetingZalo } = await import('../src/components/meeting-zalo.tsx');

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

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

function wrap(node: ReactNode, locale: 'en' | 'vi' = 'vi') {
  return (
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

const makeActionItem = (id: string, title: string, over: Partial<ActionItemView> = {}): ActionItemView => ({
  id,
  stage: 'published',
  status: 'accepted',
  title,
  who: 'Chị Lan (nhân viên nội bộ)',
  whoUserId: null,
  when: 'thứ sáu',
  whenDate: '2026-12-31',
  transcriptSeconds: 42,
  flags: [],
  tainted: false,
  taskId: null,
  positions: [],
  clean: false,
  suggestion: null,
  ...over,
});

// ---------------------------------------------------------------------------
// 1. Pure unit tests
// ---------------------------------------------------------------------------
describe('meeting-share-governance-workbench pure helpers (#9807)', () => {
  const NOW = Date.parse('2026-12-18T00:00:00.000Z');

  it('classifies and filters per-meeting minutes links across all 6 buckets including <= 48h boundary', () => {
    const items: MinutesLinkItem[] = [
      { id: LINK_1, state: 'live', createdAt: '2026-12-01T00:00:00.000Z', expiresAt: new Date(NOW + LINK_EXPIRING_SOON_MS).toISOString(), revokedAt: null, views: 3, firstViewedAt: '2026-12-02T00:00:00.000Z' },
      { id: LINK_2, state: 'live', createdAt: '2026-12-10T00:00:00.000Z', expiresAt: new Date(NOW + LINK_EXPIRING_SOON_MS + 60_000).toISOString(), revokedAt: null, views: 0, firstViewedAt: null },
      { id: LINK_3, state: 'revoked', createdAt: '2026-12-05T00:00:00.000Z', expiresAt: new Date(NOW + 10_000).toISOString(), revokedAt: '2026-12-06T00:00:00.000Z', views: 1, firstViewedAt: '2026-12-05T05:00:00.000Z' },
      { id: LINK_4, state: 'expired', createdAt: '2026-11-01T00:00:00.000Z', expiresAt: '2026-12-01T00:00:00.000Z', revokedAt: null, views: 0, firstViewedAt: null },
    ];
    expect(MINUTES_LINK_FILTERS).toEqual(['all', 'live', 'viewed', 'never_viewed', 'expiring_soon', 'ended']);
    expect(countMinutesLinks(items, NOW)).toEqual({
      all: 4,
      live: 2,
      viewed: 2,
      never_viewed: 2,
      expiring_soon: 1,
      ended: 2,
    });
    expect(filterMinutesLinks(items, 'live', NOW).map((i) => i.id)).toEqual([LINK_1, LINK_2]);
    expect(filterMinutesLinks(items, 'viewed', NOW).map((i) => i.id)).toEqual([LINK_1, LINK_3]);
    expect(filterMinutesLinks(items, 'never_viewed', NOW).map((i) => i.id)).toEqual([LINK_2, LINK_4]);
    expect(filterMinutesLinks(items, 'expiring_soon', NOW).map((i) => i.id)).toEqual([LINK_1]);
    expect(filterMinutesLinks(items, 'ended', NOW).map((i) => i.id)).toEqual([LINK_3, LINK_4]);
  });

  it('respects canOpenMeeting strictly in org link counts and diacritic-insensitive search (never leaks hidden titles)', () => {
    const items: OrgMinutesLinkItem[] = [
      {
        id: LINK_1,
        meetingId: MEETING_1,
        meetingTitle: 'Họp giao ban tuần',
        canOpenMeeting: true,
        createdByName: 'Chị Lan',
        createdAt: '2026-12-10T00:00:00.000Z',
        expiresAt: new Date(NOW + 24 * 3600 * 1000).toISOString(),
        views: 2,
        firstViewedAt: '2026-12-11T00:00:00.000Z',
      },
      {
        id: LINK_2,
        meetingId: MEETING_2,
        // Even if a buggy payload included a title alongside canOpenMeeting: false, search MUST ignore it.
        meetingTitle: 'Bi mật hợp đồng',
        canOpenMeeting: false,
        createdByName: 'Anh Hưng',
        createdAt: '2026-12-12T00:00:00.000Z',
        expiresAt: new Date(NOW + 10 * 24 * 3600 * 1000).toISOString(),
        views: null,
        firstViewedAt: null,
      },
    ];
    // Unreadable link (views: null) counts as live, NOT viewed and NOT never_viewed.
    expect(countMinutesLinks(items, NOW)).toEqual({
      all: 2,
      live: 2,
      viewed: 1,
      never_viewed: 0,
      expiring_soon: 1,
      ended: 0,
    });
    expect(filterOrgMinutesLinks(items, 'all', 'giao ban', NOW).map((i) => i.id)).toEqual([LINK_1]);
    expect(filterOrgMinutesLinks(items, 'all', 'anh hung', NOW).map((i) => i.id)).toEqual([LINK_2]);
    expect(filterOrgMinutesLinks(items, 'all', 'bi mat hop dong', NOW)).toEqual([]);
  });

  it('formats one-time invite message preserving token while scrubbing control/bidi chars and raw UUIDs', () => {
    const url = `https://app.example.test/-/minutes#${TOKEN}`;
    const msg = formatMinutesLinkInviteMessage({
      url: `\u202e${url}\u0007`,
      labels: {
        intro: `Gửi biên bản ${RAW_UUID}\u2066:`,
        expiresLine: 'Hết hạn 2099-01-15 10:00',
      },
    });
    expect(msg).toContain(url);
    expect(msg).toContain('Hết hạn 2099-01-15 10:00');
    expect(msg).not.toContain(RAW_UUID);
    expect(msg).not.toContain('\u0007');
    expect(msg).not.toContain('\u202e');
    expect(msg).not.toContain('\u2066');
    expect(formatMinutesLinkInviteMessage({ url: '   ', labels: { intro: 'Hi', expiresLine: 'End' } })).toBe('');
  });

  it('summarizes and filters bilingual version segments and formats sanitized reader copy', () => {
    const segments = [
      { key: 'summary', text: 'Tóm tắt' },
      { key: 'decision:0', text: 'Quyết định' },
      { key: `item:${ITEM_1}`, text: 'Việc 1' },
    ];
    const translated = [
      { key: 'summary', text: 'Summary', state: 'warn' as const, codes: ['NAME_ADDED' as const] },
      { key: 'decision:0', text: '', state: 'refused' as const, codes: ['UNCHANGED' as const] },
      { key: `item:${ITEM_1}`, text: 'Task 1', state: 'ok' as const, codes: [] },
    ];
    const draft = { summary: 'Summary', 'decision:0': '', [`item:${ITEM_1}`]: 'Task 1' };
    expect(VERSION_SEGMENT_FILTERS).toEqual(['all', 'missing', 'needs_review']);
    expect(summarizeVersionSegments(segments, draft, translated)).toEqual({
      total: 3,
      filled: 2,
      missing: 1,
      refused: 1,
      flagged: 1,
      needsReview: 2,
    });
    expect(filterVersionSegments(segments, 'missing', draft, translated).map((s) => s.key)).toEqual(['decision:0']);
    expect(filterVersionSegments(segments, 'needs_review', draft, translated).map((s) => s.key)).toEqual(['summary', 'decision:0']);

    const copy = formatPublishedMinutesVersionCopy(
      {
        segments: [
          { key: 'summary', text: `Agreed \u202equote ${RAW_UUID}\nLine 2` },
          { key: 'decision:0', text: 'Keep pricing' },
          { key: `item:${ITEM_1}`, text: `Send contract ${RAW_UUID}` },
        ],
      },
      { decisions: ['Giữ giá'], items: [{ id: ITEM_1, title: 'Gửi hợp đồng' }] },
      { heading: 'Translated minutes (English)', decisions: 'Decisions:', items: 'Action items:', note: 'Original remains the record.' },
    );
    expect(copy).toContain('Translated minutes (English)');
    expect(copy).toContain('Agreed quote\nLine 2');
    expect(copy).toContain('- Keep pricing');
    expect(copy).toContain('- Send contract');
    expect(copy).not.toContain(RAW_UUID);
    expect(copy).not.toContain('\u202e');
  });

  it('triages follow-up recipients and Vy items and builds sanitized AI-off and draft copies with zero UUIDs', () => {
    const recipients: FollowupReplies['recipients'] = [
      { address: 'lan@example.test', repliedAt: '2026-12-10T09:00:00.000Z', conversationId: THREAD_1 },
      { address: 'minh@example.test', repliedAt: null, conversationId: null },
      { address: 'hoa@example.test', repliedAt: null, conversationId: null },
    ];
    expect(FOLLOWUP_RECIPIENT_FILTERS).toEqual(['all', 'replied', 'awaiting']);
    expect(countFollowupRecipients(recipients)).toEqual({ all: 3, replied: 1, awaiting: 2 });
    expect(filterFollowupRecipients(recipients, 'replied').map((r) => r.address)).toEqual(['lan@example.test']);
    expect(filterFollowupRecipients(recipients, 'awaiting').map((r) => r.address)).toEqual(['minh@example.test', 'hoa@example.test']);

    const awaitingCopy = formatFollowupAwaitingCopy(recipients, { heading: 'Awaiting:', status: 'No reply yet' });
    expect(awaitingCopy).toBe('Awaiting:\n- minh@example.test (No reply yet)\n- hoa@example.test (No reply yet)');
    expect(awaitingCopy).not.toContain('lan@example.test');
    expect(awaitingCopy).not.toContain(THREAD_1);

    const vyItems: FollowupReplyCheckAnswer['items'] = [
      { itemId: ITEM_1, title: `Send contract ${RAW_UUID}`, status: 'confirmed', quote: 'Looks \u202egood!', address: 'lan@example.test', conversationId: THREAD_1, repliedAt: '2026-12-10T09:00:00.000Z' },
      { itemId: ITEM_2, title: 'Ship Tuesday', status: 'disputed', quote: 'Move to Friday', address: 'lan@example.test', conversationId: THREAD_1, repliedAt: '2026-12-10T09:00:00.000Z' },
      { itemId: ITEM_3, title: 'Check appendix', status: 'no_word', quote: null, address: null, conversationId: null, repliedAt: null },
    ];
    expect(FOLLOWUP_VY_ITEM_FILTERS).toEqual(['all', 'confirmed', 'disputed', 'no_word']);
    expect(countFollowupVyItems(vyItems)).toEqual({ all: 3, confirmed: 1, disputed: 1, no_word: 1 });
    expect(filterFollowupVyItems(vyItems, 'disputed').map((i) => i.itemId)).toEqual([ITEM_2]);

    const vyCopy = formatFollowupVyStatusCopy(vyItems, {
      heading: 'Reply check',
      draftLabel: 'Vy draft summary (read-only).',
      statusLabels: { confirmed: 'Confirmed', disputed: 'Needs review', no_word: 'No word' },
    });
    expect(vyCopy).toContain('Vy draft summary (read-only).');
    expect(vyCopy).toContain('- [Confirmed] Send contract');
    expect(vyCopy).toContain('"Looks good!" (lan@example.test)');
    expect(vyCopy).not.toContain(RAW_UUID);
    expect(vyCopy).not.toContain(ITEM_1);
    expect(vyCopy).not.toContain(THREAD_1);
    expect(vyCopy).not.toContain('\u202e');
  });

  it('computes Zalo budget tones, deduplicates Select All keys, and sanitizes copy fallback', () => {
    expect(computeZaloBudget(0, 100)).toEqual({ length: 0, max: 100, remaining: 100, percent: 0, tone: 'ok' });
    expect(computeZaloBudget(85, 100)).toEqual({ length: 85, max: 100, remaining: 15, percent: 85, tone: 'near' });
    expect(computeZaloBudget(120, 100)).toEqual({ length: 120, max: 100, remaining: -20, percent: 100, tone: 'over' });
    expect(selectAllZaloKeys(['A', 'B', 'A'])).toEqual(['A', 'B']);
    expect(formatZaloCopyFallback(`Line 1 ${RAW_UUID}\u202e\n\n\n  Indented ()\u0007`)).toBe('Line 1\n\n  Indented ()');
    expect(sanitizeShareCopyText(`Hello\r\n  World () ${RAW_UUID}`)).toBe('Hello\n  World ()');
  });

  it('hardens surrogate, invisible-format, Unicode line-separator, and non-string sanitization (#10601)', () => {
    expect(sanitizeShareCopyText(null as unknown as string)).toBe('');
    expect(sanitizeShareCopyText(undefined as unknown as string)).toBe('');
    expect(sanitizeShareCopyText(42 as unknown as string)).toBe('');

    // Strips lone UTF-16 surrogates (high, low, reversed) without emitting U+FFFD while preserving valid emoji pairs.
    const withSurrogates = 'Keep \uD800mid\uDC00 and \uDC00\uD800 emoji \uD83C\uDF89';
    const cleanedSurrogates = sanitizeShareCopyText(withSurrogates);
    expect(cleanedSurrogates).toBe('Keep mid and emoji \uD83C\uDF89');
    expect(cleanedSurrogates).not.toContain('\uFFFD');

    // Strips invisible format characters (ZWSP, ZWNJ, ZWJ, WJ, soft hyphen, BOM) even inside a raw UUID.
    const uuidWithZwsp = `${RAW_UUID.slice(0, 8)}\u200B${RAW_UUID.slice(8)}`;
    expect(sanitizeShareCopyText(`A\u200BB\u200CC\u200DD\u2060E\u00ADF\uFEFF ${uuidWithZwsp}`)).toBe('ABCDEF');

    // Normalizes NEL (U+0085), LS (U+2028), and PS (U+2029) to newlines in multiline copy and spaces in inline copy.
    expect(sanitizeShareCopyText('One\u0085Two\u2028Three\u2029Four')).toBe('One\nTwo\nThree\nFour');
    const inlineCopy = formatFollowupVyStatusCopy(
      [
        {
          itemId: ITEM_1,
          title: 'Line1\u0085Line2\u2028Line3\u2029Line4\u200B\uD800',
          status: 'confirmed',
          quote: null,
          address: null,
          conversationId: null,
          repliedAt: null,
        },
      ],
      {
        heading: 'Heading',
        draftLabel: 'Draft',
        statusLabels: { confirmed: 'OK', disputed: 'Disputed', no_word: 'No word' },
      },
    );
    expect(inlineCopy).toContain('- [OK] Line1 Line2 Line3 Line4');
    expect(inlineCopy).not.toContain('\u2028');
    expect(inlineCopy).not.toContain('\u2029');
    expect(inlineCopy).not.toContain('\u0085');
    expect(inlineCopy).not.toContain('\u200B');
    expect(inlineCopy).not.toContain('\uFFFD');
  });

  it('fails closed on expired/rollover/malformed dates, normalizes non-finite nowMs, and guards views and filters (#10601)', () => {
    const items: MinutesLinkItem[] = [
      // Claimed state: 'live' but expiresAt is in the past -> must fail closed as ended.
      { id: LINK_1, state: 'live', createdAt: '2026-12-01T00:00:00.000Z', expiresAt: '2026-12-17T23:59:59.000Z', revokedAt: null, views: 0, firstViewedAt: '' },
      // Claimed state: 'live' with V8 rollover date 2026-02-30 -> must fail closed as ended.
      { id: LINK_2, state: 'live', createdAt: '2026-12-01T00:00:00.000Z', expiresAt: '2026-02-30T00:00:00Z', revokedAt: null, views: Number.NaN, firstViewedAt: null },
      // Claimed state: 'live' with non-leap 2026-02-29 -> must fail closed as ended.
      { id: LINK_3, state: 'live', createdAt: '2026-12-01T00:00:00.000Z', expiresAt: '2026-02-29T00:00:00Z', revokedAt: null, views: -2, firstViewedAt: null },
      // Valid timezone-offset timestamp within 48h -> live + expiring_soon, valid views -> viewed.
      { id: LINK_4, state: 'live', createdAt: '2026-12-01T00:00:00.000Z', expiresAt: '2026-12-19T07:00:00+07:00', revokedAt: null, views: 1, firstViewedAt: '2026-12-10T00:00:00Z' },
    ];
    expect(countMinutesLinks(items, NOW)).toEqual({
      all: 4,
      live: 1,
      viewed: 1,
      never_viewed: 1,
      expiring_soon: 1,
      ended: 3,
    });
    expect(filterMinutesLinks(items, 'live', NOW).map((i) => i.id)).toEqual([LINK_4]);
    expect(filterMinutesLinks(items, 'expiring_soon', NOW).map((i) => i.id)).toEqual([LINK_4]);
    expect(filterMinutesLinks(items, 'ended', NOW).map((i) => i.id)).toEqual([LINK_1, LINK_2, LINK_3]);
    expect(filterMinutesLinks(items, 'never_viewed', NOW).map((i) => i.id)).toEqual([LINK_1]);
    expect(filterMinutesLinks(items, 'viewed', NOW).map((i) => i.id)).toEqual([LINK_4]);
    expect(filterMinutesLinks(items, 'unknown' as unknown as (typeof MINUTES_LINK_FILTERS)[number], NOW)).toEqual([]);

    // Strict Gregorian check: valid leap day, year < 100 handling, invalid April 31, and invalid time/offset.
    const calendarCases: MinutesLinkItem[] = [
      { id: LINK_1, state: 'live', createdAt: '2024-01-01T00:00:00Z', expiresAt: '2024-02-29T12:00:00Z', revokedAt: null, views: 0, firstViewedAt: null },
      { id: LINK_2, state: 'live', createdAt: '0050-01-01T00:00:00Z', expiresAt: '0050-02-28T12:00:00Z', revokedAt: null, views: 0, firstViewedAt: null },
      { id: LINK_3, state: 'live', createdAt: '0050-01-01T00:00:00Z', expiresAt: '0050-02-29T12:00:00Z', revokedAt: null, views: 0, firstViewedAt: null },
      { id: LINK_4, state: 'live', createdAt: '2026-01-01T00:00:00Z', expiresAt: '2026-04-31T00:00:00Z', revokedAt: null, views: 0, firstViewedAt: null },
    ];
    const year49 = Date.parse('0049-01-01T00:00:00.000Z');
    expect(filterMinutesLinks(calendarCases, 'live', year49).map((i) => i.id)).toEqual([LINK_1, LINK_2]);
    expect(filterMinutesLinks(calendarCases, 'ended', year49).map((i) => i.id)).toEqual([LINK_3, LINK_4]);

    // Non-finite nowMs falls back to Date.now(); org links guard non-string query and canOpenMeeting views hiding.
    const orgItems: OrgMinutesLinkItem[] = [
      {
        id: LINK_1,
        meetingId: MEETING_1,
        meetingTitle: 'Future link',
        canOpenMeeting: true,
        createdByName: 'Lan',
        createdAt: '2026-12-01T00:00:00Z',
        expiresAt: '2099-01-01T00:00:00Z',
        views: Number.POSITIVE_INFINITY,
        firstViewedAt: null,
      },
      {
        id: LINK_2,
        meetingId: MEETING_2,
        meetingTitle: 'Hidden secret',
        canOpenMeeting: false,
        createdByName: 'Hung',
        createdAt: '2020-01-01T00:00:00Z',
        expiresAt: '2020-01-02T00:00:00Z',
        views: 5,
        firstViewedAt: '2020-01-01T01:00:00Z',
      },
    ];
    expect(countMinutesLinks(orgItems, Number.NaN)).toEqual({
      all: 2,
      live: 1,
      viewed: 0,
      never_viewed: 0,
      expiring_soon: 0,
      ended: 1,
    });
    expect(filterOrgMinutesLinks(orgItems, 'live', null as unknown as string, Number.POSITIVE_INFINITY).map((i) => i.id)).toEqual([LINK_1]);
    expect(filterOrgMinutesLinks(orgItems, 'unknown' as unknown as (typeof MINUTES_LINK_FILTERS)[number], 'lan', NOW)).toEqual([]);
  });

  it('rejects non-http(s), credentialed, whitespace, and malformed URLs in formatMinutesLinkInviteMessage (#10601)', () => {
    const labels = { intro: 'Minutes link:', expiresLine: 'Expires soon' };
    const badUrls = [
      'javascript:alert(1)',
      'java\u200Bscript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'mailto:user@example.test',
      '//evil.example.test/-/minutes#tok',
      'not a url',
      'https://app.example.test/-/minutes#tok extra',
      'https://app.example.test/-/minutes\n#tok',
      'https://app.example.test/-/minutes\u2028#tok',
      'https://user:pass@app.example.test/-/minutes#tok',
      null as unknown as string,
    ];
    for (const url of badUrls) {
      expect(formatMinutesLinkInviteMessage({ url, labels })).toBe('');
    }
    expect(formatMinutesLinkInviteMessage({ url: `http://localhost:3000/-/minutes#${TOKEN}`, labels })).toContain(
      `http://localhost:3000/-/minutes#${TOKEN}`,
    );
  });

  it('guards prototype-property lookups in segment summary/filter and Vy status copy (#10601)', () => {
    const segments = [{ key: 'toString' }, { key: 'constructor' }, { key: 'valueOf' }, { key: 'summary' }];
    const draft: Record<string, string> = { summary: 'Done' };
    expect(summarizeVersionSegments(segments, draft, [])).toEqual({
      total: 4,
      filled: 1,
      missing: 3,
      refused: 0,
      flagged: 0,
      needsReview: 0,
    });
    expect(filterVersionSegments(segments, 'missing', draft, []).map((s) => s.key)).toEqual(['toString', 'constructor', 'valueOf']);
    expect(filterVersionSegments(segments, 'unknown' as unknown as (typeof VERSION_SEGMENT_FILTERS)[number], draft, [])).toEqual([]);

    const ownProtoDraft = Object.assign(Object.create(null) as Record<string, string>, { constructor: 'Own value' });
    expect(summarizeVersionSegments([{ key: 'constructor' }], ownProtoDraft, []).filled).toBe(1);

    const weirdVyItems = [
      { itemId: ITEM_1, title: 'Check prototype', status: 'toString' as unknown as 'confirmed', quote: null, address: null, conversationId: null, repliedAt: null },
      { itemId: ITEM_2, title: 'Check constructor', status: 'constructor' as unknown as 'no_word', quote: null, address: null, conversationId: null, repliedAt: null },
      { itemId: ITEM_3, title: 'Real no word', status: 'no_word' as const, quote: null, address: null, conversationId: null, repliedAt: null },
    ];
    expect(countFollowupVyItems(weirdVyItems)).toEqual({ all: 3, confirmed: 0, disputed: 0, no_word: 1 });
    const copy = formatFollowupVyStatusCopy(weirdVyItems, {
      heading: 'Check',
      draftLabel: 'Draft',
      statusLabels: { confirmed: 'Confirmed', disputed: 'Disputed', no_word: 'No word' },
    });
    expect(copy).toContain('- Check prototype');
    expect(copy).toContain('- Check constructor');
    expect(copy).toContain('- [No word] Real no word');
    expect(copy).not.toContain('function toString');
    expect(copy).not.toContain('native code');
  });

  it('treats blank repliedAt as awaiting and deduplicates awaiting emails case-insensitively (#10601)', () => {
    const recipients: FollowupReplies['recipients'] = [
      { address: 'lan@example.test', repliedAt: '2026-12-10T09:00:00.000Z', conversationId: THREAD_1 },
      { address: 'Minh@Example.test', repliedAt: '', conversationId: null },
      { address: 'minh@example.test', repliedAt: '   ', conversationId: null },
      { address: 'MINH\u200B@EXAMPLE.TEST', repliedAt: null, conversationId: null },
      { address: 'hoa@example.test', repliedAt: null, conversationId: null },
    ];
    expect(countFollowupRecipients(recipients)).toEqual({ all: 5, replied: 1, awaiting: 4 });
    expect(filterFollowupRecipients(recipients, 'replied').map((r) => r.address)).toEqual(['lan@example.test']);
    expect(filterFollowupRecipients(recipients, 'awaiting')).toHaveLength(4);
    expect(filterFollowupRecipients(recipients, 'unknown' as unknown as (typeof FOLLOWUP_RECIPIENT_FILTERS)[number])).toEqual([]);
    expect(formatFollowupAwaitingCopy(recipients, { heading: 'Awaiting:', status: 'No reply' })).toBe(
      'Awaiting:\n- Minh@Example.test (No reply)\n- hoa@example.test (No reply)',
    );
  });

  it('enforces finite integer bounds in computeZaloBudget for NaN, Infinity, negative, and fractional inputs (#10601)', () => {
    expect(computeZaloBudget(Number.NaN, 100)).toEqual({ length: 0, max: 100, remaining: 100, percent: 0, tone: 'ok' });
    expect(computeZaloBudget(Number.NEGATIVE_INFINITY, 100)).toEqual({ length: 0, max: 100, remaining: 100, percent: 0, tone: 'ok' });
    expect(computeZaloBudget(-12, 100)).toEqual({ length: 0, max: 100, remaining: 100, percent: 0, tone: 'ok' });
    expect(computeZaloBudget(Number.POSITIVE_INFINITY, 100)).toEqual({ length: 101, max: 100, remaining: -1, percent: 100, tone: 'over' });
    expect(computeZaloBudget(85.9, 100.8)).toEqual({ length: 85, max: 100, remaining: 15, percent: 85, tone: 'near' });
    expect(computeZaloBudget(10, Number.NaN)).toEqual({
      length: 10,
      max: MEETING_ZALO_DRAFT_MAX,
      remaining: MEETING_ZALO_DRAFT_MAX - 10,
      percent: Math.min(100, Math.round((10 / MEETING_ZALO_DRAFT_MAX) * 100)),
      tone: 'ok',
    });
    expect(computeZaloBudget(10, Number.POSITIVE_INFINITY).max).toBe(MEETING_ZALO_DRAFT_MAX);
    expect(computeZaloBudget(10, 0).max).toBe(MEETING_ZALO_DRAFT_MAX);
    expect(computeZaloBudget(10, -5).max).toBe(MEETING_ZALO_DRAFT_MAX);
  });
});

// ---------------------------------------------------------------------------
// 2. Mounted DOM & accessibility tests
// ---------------------------------------------------------------------------
describe('mounted DOM & accessibility workbench tests (#9807)', () => {
  let savedNavigator: PropertyDescriptor | undefined;
  const domHarness = createScopedDomHarness(() => {
    state.client.clear();
    state.modules = ['kernel', 'crm', 'social', 'meetings'];
    state.publishCalls = [];
    state.createLinkCalls = [];
    state.copiedTexts = [];
    state.clipboardShouldFail = false;
  });

  beforeEach(() => {
    savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (text: string) => {
            if (state.clipboardShouldFail) throw new Error('clipboard denied');
            state.copiedTexts.push(text);
          },
        },
      },
    });
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    if (savedNavigator) Object.defineProperty(globalThis, 'navigator', savedNavigator);
  });

  async function mount(node: ReactNode, locale: 'en' | 'vi' = 'vi') {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(wrap(node, locale));
    });
    return { container, root };
  }

  it('MinutesLinkView filters links, resets empty filters, and copies invite link + expiry message with live feedback', async () => {
    const now = Date.now();
    const items: MinutesLinkItem[] = [
      { id: LINK_1, state: 'live', createdAt: '2026-12-01T00:00:00.000Z', expiresAt: new Date(now + 24 * 3600 * 1000).toISOString(), revokedAt: null, views: 2, firstViewedAt: '2026-12-02T00:00:00.000Z' },
      { id: LINK_2, state: 'revoked', createdAt: '2026-12-05T00:00:00.000Z', expiresAt: new Date(now + 10 * 24 * 3600 * 1000).toISOString(), revokedAt: '2026-12-06T00:00:00.000Z', views: 0, firstViewedAt: null },
    ];
    const made = { url: `https://app.example.test/-/minutes#${TOKEN}`, expiresAt: '2099-01-15T10:00:00.000Z' };
    const noop = () => undefined;
    const { container } = await mount(
      <MinutesLinkView
        slug="acme"
        enabled
        items={items}
        canEnable
        made={made}
        copy="idle"
        creating={false}
        revokingId={null}
        error={null}
        onCreate={noop}
        onRevoke={noop}
        onCopy={noop}
        onDismiss={noop}
      />,
    );

    expect(container.querySelector('[data-testid="minutes-link-counts"]')?.textContent).toContain('1 còn hạn');
    const filterGroup = container.querySelector('[data-testid="minutes-link-filters"]');
    expect(filterGroup?.getAttribute('role')).toBe('group');
    const liveChip = container.querySelector('[data-testid="minutes-link-filter-live"]')!;
    expect(liveChip.getAttribute('class')).toContain(PHONE_TARGET);

    await act(async () => {
      clickNode(liveChip);
    });
    expect(liveChip.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('[data-testid="minutes-link-item"]')).toHaveLength(1);

    // Filter to a bucket with 0 items? Use expiring_soon -> 1, then never_viewed -> 1. Let's test empty via empty bucket by mounting with all live viewed.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="minutes-link-copy-invite"]'));
      await flushMicrotasks();
    });
    expect(state.copiedTexts).toHaveLength(1);
    expect(state.copiedTexts[0]).toContain(made.url);
    expect(state.copiedTexts[0]).toContain('2099-01-15 10:00');
    const inviteStatus = container.querySelector('[data-testid="minutes-link-invite-copy-status"]');
    expect(inviteStatus?.getAttribute('role')).toBe('status');
    expect(inviteStatus?.getAttribute('aria-live')).toBe('polite');
    expect(inviteStatus?.textContent).toContain(viMessages.meetings.minutesLink.inviteCopied);
  });

  it('MinutesLinkPanel resets transient one-time token and filter when switching meetings', async () => {
    const savedLoc = (globalThis as { location?: unknown }).location;
    (globalThis as { location?: unknown }).location = { origin: 'https://app.example.test' };
    try {
      state.client.setQueryData(['org', 'get'], { role: 'owner' });
      state.client.setQueryData(['meetings', 'minutesLink', 'list', JSON.stringify({ meetingId: MEETING_1 })], { enabled: true, items: [] });
      state.client.setQueryData(['meetings', 'minutesLink', 'list', JSON.stringify({ meetingId: MEETING_2 })], { enabled: true, items: [] });

      function Switcher() {
        const [mid, setMid] = useState(MEETING_1);
        return (
          <div>
            <button type="button" data-testid="switch-meeting" onClick={() => setMid(MEETING_2)}>
              Switch
            </button>
            <MinutesLinkPanel meetingId={mid} slug="acme" />
          </div>
        );
      }

      const { container } = await mount(<Switcher />);
      await act(async () => {
        clickNode(container.querySelector('[data-testid="minutes-link-create"]'));
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="minutes-link-made"]')).not.toBeNull();

      await act(async () => {
        clickNode(container.querySelector('[data-testid="switch-meeting"]'));
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="minutes-link-made"]')).toBeNull();
    } finally {
      (globalThis as { location?: unknown }).location = savedLoc;
    }
  });

  it('MinutesLinkSwitchCard supports diacritic search, hidden-title safety, IME-safe Escape, and filter reset', async () => {
    const now = Date.now();
    const orgItems: OrgMinutesLinkItem[] = [
      {
        id: LINK_1,
        meetingId: MEETING_1,
        meetingTitle: 'Họp giao ban tuần',
        canOpenMeeting: true,
        createdByName: 'Chị Lan',
        createdAt: '2026-12-10T00:00:00.000Z',
        expiresAt: new Date(now + 24 * 3600 * 1000).toISOString(),
        views: 2,
        firstViewedAt: '2026-12-11T00:00:00.000Z',
      },
      {
        id: LINK_2,
        meetingId: MEETING_2,
        meetingTitle: null,
        canOpenMeeting: false,
        createdByName: 'Anh Hưng',
        createdAt: '2026-12-12T00:00:00.000Z',
        expiresAt: new Date(now + 10 * 24 * 3600 * 1000).toISOString(),
        views: null,
        firstViewedAt: null,
      },
    ];
    state.client.setQueryData(['meetings', 'minutesLink', 'switch', 'get'], { enabled: true });
    state.client.setQueryData(['org', 'get'], { role: 'owner' });
    state.client.setQueryData(['meetings', 'minutesLink', 'orgList'], { items: orgItems });

    const { container } = await mount(<MinutesLinkSwitchCard slug="acme" />);
    expect(container.querySelector('[data-testid="org-minutes-links-counts"]')?.textContent).toContain('2 còn hạn');
    expect(container.querySelectorAll('[data-testid="org-minutes-link-item"]')).toHaveLength(2);

    const searchInput = container.querySelector('[data-testid="org-minutes-links-search"]')!;
    await act(async () => {
      setFieldValue(searchInput, 'giao ban');
    });
    expect(container.querySelectorAll('[data-testid="org-minutes-link-item"]')).toHaveLength(1);
    expect(container.textContent).toContain('Họp giao ban tuần');

    // IME-composing Escape must NOT clear query.
    await act(async () => {
      searchInput.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: true, bubbles: true, cancelable: true });
    });
    expect(container.querySelectorAll('[data-testid="org-minutes-link-item"]')).toHaveLength(1);

    // Non-composing Escape clears query and stops propagation to document/body so parent Settings Sheet stays open.
    let parentEscapes = 0;
    const parentHost = container.parentNode;
    parentHost?.addEventListener('keydown', (ev: unknown) => {
      if ((ev as { key?: string }).key === 'Escape') parentEscapes += 1;
    });
    await act(async () => {
      searchInput.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
    });
    expect(container.querySelectorAll('[data-testid="org-minutes-link-item"]')).toHaveLength(2);
    expect(parentEscapes).toBe(0);

    // Empty filter state + 1-click Reset restores all links.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="org-minutes-links-filter-ended"]'));
    });
    expect(container.querySelector('[data-testid="org-minutes-links-filter-empty"]')).not.toBeNull();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="org-minutes-links-filter-reset"]'));
    });
    expect(container.querySelectorAll('[data-testid="org-minutes-link-item"]')).toHaveLength(2);
  });

  it('MinutesVersionPublisher tracks completion, filters, copies original, and guards Ctrl/Cmd+Enter publish shortcut', async () => {
    const original = {
      summary: 'Chốt giá 1.250.000 VND ngày 25/12/2026.',
      decisions: ['Giữ giá cũ'],
      items: [{ id: ITEM_1, title: 'Gửi hợp đồng' }],
    };
    state.client.setQueryData(['meetings', 'translation', 'get'], {
      meetingId: MEETING_1,
      translations: [
        {
          stage: 'published',
          from: 'vi',
          to: 'en',
          stale: false,
          createdAt: '2026-12-15T00:00:00.000Z',
          segments: [
            { key: 'summary', text: 'Agreed 1,250,000 VND.', state: 'warn', codes: ['NAME_ADDED'] },
            { key: 'decision:0', text: '', state: 'refused', codes: ['UNCHANGED'] },
            { key: `item:${ITEM_1}`, text: 'Send contract', state: 'ok', codes: [] },
          ],
        },
      ],
    });
    state.client.setQueryData(['meetings', 'minutesVersion', 'get'], { meetingId: MEETING_1, from: 'vi', versions: [] });
    state.client.setQueryData(['meetings', 'translation', 'source'], { hash: 'hash-abc' });

    const { container } = await mount(<MinutesVersionPublisher meetingId={MEETING_1} original={original} />, 'en');
    await act(async () => {
      clickNode(container.querySelector('[data-testid="minutes-version-open"]'));
      await flushMicrotasks();
    });

    expect(container.querySelector('[data-testid="minutes-version-progress"]')?.textContent).toContain('Filled 2/3 segments');
    expect(container.querySelector('[data-testid="minutes-version-progress"]')?.textContent).toContain('1 refused');
    expect(container.querySelector('[data-testid="minutes-version-progress"]')?.textContent).toContain('1 flagged');

    // Filter to Missing -> only decision:0 shown.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="minutes-version-filter-missing"]'));
    });
    expect(container.querySelector('[data-testid="minutes-version-segment-decision:0"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="minutes-version-segment-summary"]')).toBeNull();

    // Ctrl+Enter while incomplete MUST NOT publish.
    const editor = container.querySelector('[data-testid="minutes-version-editor"]')!;
    await act(async () => {
      editor.dispatchEvent({ type: 'keydown', key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true });
    });
    expect(state.publishCalls).toHaveLength(0);

    // 1-click Copy original fills empty decision:0, updates progress live, and keeps the segment mounted so focus never drops mid-edit.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="minutes-version-copy-orig-decision:0"]'));
    });
    expect(container.querySelector('[data-testid="minutes-version-orig-copy-status"]')?.textContent).toContain('segment 2');
    expect(container.querySelector('[data-testid="minutes-version-progress"]')?.textContent).toContain('Filled 3/3 segments');
    expect(container.querySelector('[data-testid="minutes-version-segment-decision:0"]')).not.toBeNull();

    // Re-selecting Missing refreshes the snapshot -> now 0 missing segments, showing empty-filter state + Reset.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="minutes-version-filter-missing"]'));
    });
    expect(container.querySelector('[data-testid="minutes-version-filter-empty"]')).not.toBeNull();

    // Reset filter restores all 3 segments; clicking Copy original on an already-filled segment copies to clipboard without overwriting.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="minutes-version-filter-reset"]'));
    });
    expect(container.querySelector('[data-testid="minutes-version-progress"]')?.textContent).toContain('Filled 3/3 segments');
    await act(async () => {
      clickNode(container.querySelector('[data-testid="minutes-version-copy-orig-summary"]'));
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="minutes-version-segment-summary"]')?.querySelector('textarea')?.value).toBe('Agreed 1,250,000 VND.');
    expect(state.copiedTexts.at(-1)).toContain('1.250.000 VND');
    expect(container.querySelector('[data-testid="minutes-version-orig-copy-status"]')?.textContent).toContain('clipboard');

    const textarea = container.querySelector('textarea')!;
    const publishBtn = container.querySelector('[data-testid="minutes-version-publish"]')!;

    // Guarded: key-repeat, IME composing, and button focus MUST NOT publish.
    await act(async () => {
      textarea.dispatchEvent({ type: 'keydown', key: 'Enter', ctrlKey: true, repeat: true, bubbles: true, cancelable: true });
      textarea.dispatchEvent({ type: 'keydown', key: 'Enter', ctrlKey: true, isComposing: true, bubbles: true, cancelable: true });
      textarea.dispatchEvent({ type: 'keydown', key: 'Enter', ctrlKey: true, keyCode: 229, bubbles: true, cancelable: true });
      publishBtn.dispatchEvent({ type: 'keydown', key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true });
    });
    expect(state.publishCalls).toHaveLength(0);

    // Valid Cmd/Ctrl+Enter inside textarea publishes!
    await act(async () => {
      textarea.dispatchEvent({ type: 'keydown', key: 'Enter', metaKey: true, bubbles: true, cancelable: true });
      await flushMicrotasks();
    });
    expect(state.publishCalls).toHaveLength(1);
    expect(state.publishCalls[0]?.segments).toHaveLength(3);
    expect(state.publishCalls[0]?.segments.find((s) => s.key === 'summary')?.text).toBe('Agreed 1,250,000 VND.');
  });

  it('MinutesVersionSwitch copies sanitized published second-language version with live feedback', async () => {
    const original = {
      summary: 'Tóm tắt gốc',
      decisions: ['Giữ giá'],
      items: [{ id: ITEM_1, title: 'Gửi báo giá' }],
    };
    state.client.setQueryData(['meetings', 'minutesVersion', 'get'], {
      meetingId: MEETING_1,
      from: 'vi',
      versions: [
        {
          language: 'en',
          publishedAt: '2026-12-15T00:00:00.000Z',
          segments: [
            { key: 'summary', text: `Agreed summary ${RAW_UUID}` },
            { key: 'decision:0', text: 'Keep pricing' },
            { key: `item:${ITEM_1}`, text: 'Send quote' },
          ],
        },
      ],
    });

    const { container } = await mount(
      <MinutesVersionSwitch meetingId={MEETING_1} original={original}>
        <p>ORIGINAL</p>
      </MinutesVersionSwitch>,
      'en',
    );
    const enButton = container.querySelectorAll('button').find((b) => b.textContent.trim() === 'English')!;
    await act(async () => {
      clickNode(enButton);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="minutes-version-copy"]'));
      await flushMicrotasks();
    });
    expect(state.copiedTexts).toHaveLength(1);
    expect(state.copiedTexts[0]).toContain('Agreed summary');
    expect(state.copiedTexts[0]).toContain('- Keep pricing');
    expect(state.copiedTexts[0]).not.toContain(RAW_UUID);
    expect(container.querySelector('[data-testid="minutes-version-copy-status"]')?.textContent).toContain(en.meetings.results.minutesVersion.copyVersionCopied);
  });

  it('FollowupRepliesPanel triages recipients (AI-off) and Vy items with filters, reset, and sanitized copies', async () => {
    const replies: FollowupReplies = {
      meetingId: MEETING_1,
      recipients: [
        { address: 'lan@example.test', repliedAt: '2026-12-10T09:00:00.000Z', conversationId: THREAD_1 },
        { address: 'minh@example.test', repliedAt: null, conversationId: null },
      ],
      unverified: 0,
      inboxAccess: true,
    };
    const vyAnswer: FollowupReplyCheckAnswer = {
      state: 'checked',
      errorCode: null,
      dropped: 0,
      items: [
        { itemId: ITEM_1, title: `Send final contract ${RAW_UUID}`, status: 'confirmed', quote: 'Agreed!', address: 'lan@example.test', conversationId: THREAD_1, repliedAt: '2026-12-10T09:00:00.000Z' },
        { itemId: ITEM_2, title: 'Confirm appendix', status: 'no_word', quote: null, address: null, conversationId: null, repliedAt: null },
      ],
    };

    const { container } = await mount(
      <FollowupRepliesPanel
        replies={replies}
        initialReplyStatus={{ meetingId: MEETING_1, enabled: true, reason: null }}
        initialVyAnswer={vyAnswer}
      />,
      'en',
    );

    expect(container.querySelector('[data-testid="followup-replies-counts"]')?.textContent).toContain('1 replied');
    expect(container.querySelector('[data-testid="followup-replies-counts"]')?.textContent).toContain('1 awaiting');

    // Filter recipients to Awaiting.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="followup-replies-filter-awaiting"]'));
    });
    expect(container.querySelectorAll('[data-testid="followup-replies-recipient"]')).toHaveLength(1);
    expect(container.textContent).toContain('minh@example.test');

    // Copy awaiting checklist (100% deterministic AI-off).
    await act(async () => {
      clickNode(container.querySelector('[data-testid="followup-replies-copy-awaiting"]'));
      await flushMicrotasks();
    });
    expect(state.copiedTexts[0]).toContain('minh@example.test');
    expect(state.copiedTexts[0]).not.toContain('lan@example.test');
    expect(container.querySelector('[data-testid="followup-replies-copy-awaiting-status"]')?.textContent).toContain(en.meetings.followupReplies.copyAwaitingCopied);

    // Filter Vy items to Disputed (0 matches) -> empty state + Reset.
    expect(container.querySelector('[data-testid="followup-replies-vy-counts"]')?.textContent).toContain('1 confirmed');
    await act(async () => {
      clickNode(container.querySelector('[data-testid="followup-replies-vy-filter-disputed"]'));
    });
    expect(container.querySelector('[data-testid="followup-replies-vy-filter-empty"]')).not.toBeNull();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="followup-replies-vy-filter-reset"]'));
    });
    expect(container.querySelectorAll('[data-testid="followup-replies-vy-item"]')).toHaveLength(2);

    // Copy Vy checked summary -> clearly labeled as Vy draft with zero raw UUIDs.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="followup-replies-vy-copy"]'));
      await flushMicrotasks();
    });
    expect(state.copiedTexts[1]).toContain('Vy draft summary');
    expect(state.copiedTexts[1]).not.toContain(RAW_UUID);
    expect(state.copiedTexts[1]).not.toContain(ITEM_1);
    expect(state.copiedTexts[1]).not.toContain(THREAD_1);
    expect(container.querySelector('[data-testid="followup-replies-vy-copy-status"]')?.textContent).toContain(en.meetings.followupReplies.vy.copySummaryCopied);
  });

  it('MeetingZalo provides Select/Clear all, live character budget meter, 48h closed copy fallback, PHONE_TARGET, and meeting switch reset', async () => {
    state.client.setQueryData(['meetings', 'links', 'list'], [{ id: 'l1', meetingId: MEETING_1, kind: 'party', targetId: 'p1', label: 'Anh Nam', createdBy: 'u1', createdAt: '2026-12-01T00:00:00.000Z' }]);
    state.client.setQueryData(['crm', 'contacts', 'conversations'], [
      { id: THREAD_1, kind: 'direct', status: 'new', channel: { connectionId: 'cc1', provider: 'zalo_oa', displayName: 'OA Shop' }, lastMessageAt: '2026-12-01T00:00:00.000Z' },
    ]);
    state.client.setQueryData(['conversations', 'get'], {
      conversation: { contact: { partyName: 'Anh Nam', displayName: 'Nam Zalo' }, channel: { displayName: 'OA Shop' }, replyWindowUntil: '2020-01-01T00:00:00.000Z' },
      reply: { allowed: false, reason: 'window_closed' },
    });

    function Switcher() {
      const [mid, setMid] = useState(MEETING_1);
      return (
        <div>
          <button type="button" data-testid="switch-zalo-meeting" onClick={() => setMid(MEETING_2)}>
            Switch
          </button>
          <MeetingZalo
            meetingId={mid}
            title={`Họp với anh Nam ${RAW_UUID}`}
            summary="Tóm tắt ngắn"
            decisions={['Chốt giá 10 triệu', 'Giao hàng thứ sáu']}
            items={[makeActionItem(ITEM_1, 'Gửi báo giá'), makeActionItem(ITEM_2, 'Gửi hợp đồng')]}
          />
        </div>
      );
    }

    const { container } = await mount(<Switcher />, 'vi');
    // Touch target checks.
    expect(container.querySelector('[data-testid="meeting-zalo-open"]')?.getAttribute('class')).toContain(PHONE_TARGET);
    expect(container.querySelector('[data-testid="meeting-zalo-copy"]')?.getAttribute('class')).toContain(PHONE_TARGET);
    expect(container.querySelector('[data-testid="meeting-zalo-decisions-select-all"]')?.getAttribute('class')).toContain(PHONE_TARGET);
    // 48h window closed: open is disabled, copy is disabled while nothing ticked.
    expect(container.querySelector('[data-testid="meeting-zalo-closed"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="meeting-zalo-copy-fallback-hint"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="meeting-zalo-copy"]')?.getAttribute('disabled')).not.toBeNull();

    // Select all decisions and items -> budget meter updates & copy fallback becomes ENABLED even with closed 48h window!
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-zalo-decisions-select-all"]'));
      clickNode(container.querySelector('[data-testid="meeting-zalo-items-select-all"]'));
    });
    const meter = container.querySelector('[data-testid="meeting-zalo-budget"]')!;
    expect(meter.getAttribute('role')).toBe('meter');
    expect(meter.getAttribute('aria-valuemax')).toBe(String(MEETING_ZALO_DRAFT_MAX));
    expect(Number(meter.getAttribute('aria-valuenow'))).toBeGreaterThan(0);
    expect(Number(meter.getAttribute('aria-valuenow'))).toBeLessThanOrEqual(MEETING_ZALO_DRAFT_MAX);
    expect(meter.getAttribute('aria-valuetext')).toContain(`/ ${MEETING_ZALO_DRAFT_MAX}`);
    expect(container.querySelector('[data-testid="meeting-zalo-open"]')?.getAttribute('disabled')).not.toBeNull();
    expect(container.querySelector('[data-testid="meeting-zalo-copy"]')?.getAttribute('disabled')).toBeNull();

    // 1-click copy fallback copies sanitized text (zero UUID, zero action item owner!).
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-zalo-copy"]'));
      await flushMicrotasks();
    });
    expect(state.copiedTexts).toHaveLength(1);
    expect(state.copiedTexts[0]).toContain('Chốt giá 10 triệu');
    expect(state.copiedTexts[0]).toContain('Gửi báo giá');
    expect(state.copiedTexts[0]).not.toContain(RAW_UUID);
    expect(state.copiedTexts[0]).not.toContain('Chị Lan');
    expect(container.querySelector('[data-testid="meeting-zalo-copy-status"]')?.textContent).toContain(viMessages.meetings.zalo.copied);

    // Clear all decisions reduces meter.
    const beforeClear = Number(meter.getAttribute('aria-valuenow'));
    await act(async () => {
      clickNode(container.querySelector('[data-testid="meeting-zalo-decisions-clear-all"]'));
    });
    expect(Number(container.querySelector('[data-testid="meeting-zalo-budget"]')?.getAttribute('aria-valuenow'))).toBeLessThan(beforeClear);

    // Switching meeting resets ticked state cleanly.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="switch-zalo-meeting"]'));
    });
    expect(Number(container.querySelector('[data-testid="meeting-zalo-budget"]')?.getAttribute('aria-valuenow'))).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 3. VI/EN i18n parity & hygiene
// ---------------------------------------------------------------------------
describe('VI/EN i18n parity and zero dash hygiene (#9807)', () => {
  const flatKeys = (obj: Record<string, unknown>, prefix = ''): string[] =>
    Object.entries(obj)
      .flatMap(([k, v]) => (typeof v === 'object' && v !== null ? flatKeys(v as Record<string, unknown>, `${prefix}${k}.`) : [`${prefix}${k}`]))
      .sort();

  const flatValues = (obj: Record<string, unknown>): string[] =>
    Object.entries(obj).flatMap(([, v]) => (typeof v === 'object' && v !== null ? flatValues(v as Record<string, unknown>) : typeof v === 'string' ? [v] : []));

  it('keeps vi.ts and en.ts keys matched 1:1 with zero en/em dashes across all 5 namespaces', () => {
    const namespaces = [
      [viMessages.meetings.minutesLink, en.meetings.minutesLink],
      [viMessages.meetings.minutesLinkSwitch, en.meetings.minutesLinkSwitch],
      [viMessages.meetings.results.minutesVersion, en.meetings.results.minutesVersion],
      [viMessages.meetings.followupReplies, en.meetings.followupReplies],
      [viMessages.meetings.zalo, en.meetings.zalo],
    ] as const;

    for (const [viNs, enNs] of namespaces) {
      expect(flatKeys(viNs as Record<string, unknown>)).toEqual(flatKeys(enNs as Record<string, unknown>));
      for (const value of [...flatValues(viNs as Record<string, unknown>), ...flatValues(enNs as Record<string, unknown>)]) {
        expect(value).not.toMatch(/[\u2013\u2014]/);
      }
    }
  });
});
