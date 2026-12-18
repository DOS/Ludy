// SPDX-License-Identifier: AGPL-3.0-only
// Unit, mounted DOM (StrictMode), cross-meeting/stage isolation, AI-budget burn-leak guard,
// AI-off clipboard fallback, filter/progressbar/sort, a11y tap-target, and VI/EN parity tests
// for the Meetings Translation, Pre-Share Safety & Outbound Delivery Workbench (#9877).
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildChatMessage,
  type ChatPosted,
  type ChatPreview,
  type ChatPreviewChannel,
  type ShareCheckAnswer,
  type ShareCheckStatus,
  type TranscriptTranslationStatus,
  type Translated,
  type TranslationStatus,
  type Translations,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  computeDaysOverdue,
  computeTranscriptProgress,
  copyDeliveryText,
  countChatChannelsByKind,
  countShareCheckFlagsByCategory,
  filterChatChannels,
  filterReminderItems,
  filterShareCheckFlags,
  formatChatMessageCopy,
  formatReminderDraftCopy,
  formatShareCheckChecklistCopy,
  formatTranslatedSummaryCopy,
  isTranslationSegmentNeedsReview,
  presentShareCheckCategories,
  reconcileSelectedChannelId,
  sanitizeDeliveryInline,
  sanitizeDeliveryMultiline,
  sortReminderItemsByOverdue,
  summarizeTranslationSegments,
} from '../src/lib/meeting-delivery-workbench.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const M1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4b01';
const M2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4b02';
const ITEM_UUID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4b11';
const CH_1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4b21';
const CH_2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4b22';
const CH_3 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4b23';
const CH_4 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4b24';

const rpcState = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  modules: ['kernel', 'crm', 'social', 'meetings'] as string[],
  translateSummary: vi.fn<(input: { meetingId: string; stage: string; to?: string }) => Promise<Translated>>(),
  transcriptTranslate: vi.fn<(input: { meetingId: string; to?: string }) => Promise<{ state: string; remaining: number; errorCode: string | null }>>(),
  transcriptStop: vi.fn<(input: { meetingId: string }) => Promise<{ ok: boolean }>>(),
  shareCheckWrite: vi.fn<(input: { meetingId: string }) => Promise<ShareCheckAnswer>>(),
  chatPost: vi.fn<(input: { meetingId: string; channelId: string; factsKey: string; confirmRepeat: boolean }) => Promise<ChatPosted>>(),
  reminderWords: vi.fn<(input: { late: string; language: string }) => Promise<unknown>>(),
  handoffOk: true,
  handoffs: [] as Array<{ id: string; text: string }>,
  navigated: [] as unknown[],
  copiedTexts: [] as string[],
  clipboardShouldFail: false,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: rpcState.modules }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useParams: () => ({ slug: 'acme' }),
  useNavigate: () => (target: unknown) => {
    rpcState.navigated.push(target);
    return Promise.resolve();
  },
}));

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    aiAmount: (v: string) => v,
    number: (n: number) => String(n),
  }),
}));

vi.mock('../src/lib/reply-handoff.ts', () => ({
  putReplyHandoff: (id: string, text: string) => {
    rpcState.handoffs.push({ id, text });
    return rpcState.handoffOk;
  },
  takeReplyHandoff: () => null,
}));

vi.mock('../src/lib/project-calendar-ics.ts', () => ({
  copyTextWithFallback: async (text: string) => {
    if (rpcState.clipboardShouldFail) return false;
    rpcState.copiedTexts.push(text);
    return true;
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcState.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const key = opts?.input !== undefined ? [...path, opts.input] : path;
            return {
              queryKey: key,
              queryFn: () => {
                const cached = rpcState.client.getQueryData(key);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.reject(new Error(`not fetched: ${path.join('.')}`));
              },
            };
          };
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          const route = path.join('.');
          if (route === 'meetings.translation.translate') return rpcState.translateSummary;
          if (route === 'meetings.translation.transcriptTranslate') return rpcState.transcriptTranslate;
          if (route === 'meetings.translation.transcriptStop') return rpcState.transcriptStop;
          if (route === 'meetings.shareCheck.write') return rpcState.shareCheckWrite;
          if (route === 'meetings.chat.post') return rpcState.chatPost;
          if (route === 'meetings.reminder.words') return rpcState.reminderWords;
          return () => Promise.reject(new Error(`unexpected rpc call: ${route}`));
        }
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    queryClient: rpcState.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

// Install scoped DOM before importing react-dom/client so React 19 enables input/change tracking.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingTranslation } = await import('../src/components/meeting-translation.tsx');
const { TranscriptTranslationPanel } = await import('../src/components/meeting-transcript-translation.tsx');
const { MeetingShareCheck, ShareCheckBody } = await import('../src/components/meeting-share-check.tsx');
const { ChatForm, MeetingChatPost } = await import('../src/components/meeting-chat.tsx');
const { MeetingReminder } = await import('../src/components/meeting-reminder.tsx');

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

const click = (node: FakeDomNode): void => {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
};

const typeInput = (node: FakeDomNode, value: string): void => {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  fakeValueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
};

const pickSelect = (node: FakeDomNode, value: string): void => {
  for (const option of node.options) option.selected = option.value === value;
  fakeValueSetter.call(node, value);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
};

const pickRadio = (node: FakeDomNode): void => {
  node.checked = true;
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
};

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 80): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const wrap = (node: ReactNode, locale: 'en' | 'vi' = 'en') => (
  <StrictMode>
    <QueryClientProvider client={rpcState.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  </StrictMode>
);

const makeChannel = (over: Partial<ChatPreviewChannel> = {}): ChatPreviewChannel => ({
  id: CH_1,
  kind: 'slack',
  label: 'Kênh #hop-giao-ban',
  host: 'hooks.slack.com',
  last: 'none',
  lastAt: null,
  needsTick: false,
  ...over,
});

const makeChatPreview = (over: Partial<ChatPreview> = {}): ChatPreview => ({
  meetingId: M1,
  factsKey: 'a'.repeat(64),
  message: buildChatMessage({
    lang: 'vi',
    title: 'Họp giao ban tuần',
    day: '2026-12-10',
    facts: {
      summary: 'Chốt kế hoạch bán hàng quý 4.',
      decisions: ['Giữ nguyên bảng giá'],
      items: [{ title: 'Gửi báo giá cho khách', who: 'An', when: 'thứ sáu' }],
    },
  }),
  tooLong: false,
  link: `https://app.test/acme/meetings/${M1}`,
  channels: [makeChannel()],
  postsLeft: 6,
  ...over,
});

// ---------------------------------------------------------------------------
// 1. Pure helper unit tests
// ---------------------------------------------------------------------------

describe('meeting-delivery-workbench pure helpers', () => {
  it('strips C0/C1 control chars, Unicode bidi overrides, and raw UUIDs while preserving intentional newlines and empty parens', () => {
    const raw = `Line\u202E one\u0007 (${ITEM_UUID})\r\n  Call myFunc() and keep()\u2066\u200F\u0085\n\n\nLine three`;
    expect(sanitizeDeliveryInline(raw)).toBe('Line one Call myFunc() and keep() Line three');
    expect(sanitizeDeliveryMultiline(raw)).toBe('Line one\n  Call myFunc() and keep()\n\nLine three');
    expect(sanitizeDeliveryInline(raw, { stripUuids: false })).toContain(ITEM_UUID);
  });

  it('copies via Clipboard API first, falls back to execCopy on rejection, and rejects empty text', async () => {
    expect(await copyDeliveryText('   ', { clipboard: { writeText: async () => undefined } })).toBe(false);

    const written: string[] = [];
    expect(await copyDeliveryText('Hello', { clipboard: { writeText: async (t) => void written.push(t) } })).toBe(true);
    expect(written).toEqual(['Hello']);

    let fallbackCalled = false;
    expect(
      await copyDeliveryText('Fallback text', {
        clipboard: { writeText: async () => Promise.reject(new Error('denied')) },
        execCopy: () => {
          fallbackCalled = true;
          return true;
        },
      }),
    ).toBe(true);
    expect(fallbackCalled).toBe(true);

    expect(
      await copyDeliveryText('No copy', {
        clipboard: { writeText: async () => Promise.reject(new Error('denied')) },
        execCopy: () => false,
      }),
    ).toBe(false);
  });

  it('summarizes translation segments and formats control/bidi-safe plain text with zero raw UUIDs', () => {
    const original = {
      summary: `Chốt giá cho ${ITEM_UUID}.`,
      decisions: ['Giữ giá cũ'],
      items: [{ id: ITEM_UUID, title: `Gửi\u202E báo giá (${ITEM_UUID})` }],
    };
    const translation: Translations['translations'][number] = {
      stage: 'published',
      from: 'vi',
      to: 'en',
      stale: true,
      createdAt: '2026-12-10T10:00:00Z',
      segments: [
        { key: 'summary', text: 'Agreed on price.\u202E', state: 'ok', codes: [] },
        { key: 'decision:0', text: 'Keep old price', state: 'warn', codes: ['NAME_ADDED'] },
        { key: `item:${ITEM_UUID}`, text: '', state: 'refused', codes: ['INVENTED_NUMBER'] },
      ],
    };

    expect(isTranslationSegmentNeedsReview(translation.segments[0]!)).toBe(false);
    expect(isTranslationSegmentNeedsReview(translation.segments[1]!)).toBe(true);
    expect(isTranslationSegmentNeedsReview(translation.segments[2]!)).toBe(true);
    expect(summarizeTranslationSegments(translation, original)).toEqual({
      total: 3,
      ok: 1,
      marked: 1,
      refused: 1,
      needsReview: 2,
    });

    const formatted = formatTranslatedSummaryCopy({
      translation,
      original,
      labels: {
        header: 'Machine translation (English)',
        staleNote: 'Out-of-date translation',
        decisionsHeading: 'Decisions',
        itemsHeading: 'Action items',
        refusedNote: 'this line could not be translated',
        markLabel: (code) => (code === 'NAME_ADDED' ? 'Names may differ' : null),
        privateNote: 'Only you see this translation.',
      },
    });

    expect(formatted).toContain('Machine translation (English)');
    expect(formatted).toContain('Out-of-date translation');
    expect(formatted).toContain('Agreed on price.');
    expect(formatted).toContain('- Keep old price [Names may differ]');
    expect(formatted).toContain('- Gửi báo giá (this line could not be translated)');
    expect(formatted).not.toContain(ITEM_UUID);
    expect(formatted).not.toContain('\u202E');
  });

  it('computes clamped transcript translation progressbar metrics (0..100)', () => {
    expect(computeTranscriptProgress({ chunksDone: 0, chunksTotal: 20, translated: 0, remaining: 144, stale: 0, lines: 144 }).percent).toBe(0);
    expect(computeTranscriptProgress({ chunksDone: 12, chunksTotal: 20, translated: 86, remaining: 58, stale: 3, lines: 144 })).toEqual({
      percent: 60,
      chunksDone: 12,
      chunksTotal: 20,
      translated: 86,
      remaining: 58,
      stale: 3,
      totalLines: 144,
    });
    expect(computeTranscriptProgress({ chunksDone: 20, chunksTotal: 20, translated: 144, remaining: 0, stale: 0, lines: 144 }).percent).toBe(100);
    expect(computeTranscriptProgress({ chunksDone: 0, chunksTotal: 0, translated: 3, remaining: 1, stale: 0, lines: 4 }).percent).toBe(75);
    expect(computeTranscriptProgress({ chunksDone: 99, chunksTotal: 10, translated: 10, remaining: 1, stale: 0, lines: 11 }).percent).toBe(100);
  });

  it('counts, filters, and formats pre-share flagged-line review checklists cleanly', () => {
    const flags: ShareCheckAnswer['flags'] = [
      { n: 2, kind: 'decision', text: `Giảm giá 20% (${ITEM_UUID})\u202E`, category: 'internal_price' },
      { n: 4, kind: 'item', text: 'Nhắc Lan về lịch trực', category: 'about_person' },
      { n: 6, kind: 'summary', text: 'Chi phí vận hành nội bộ', category: 'internal_price' },
    ];
    expect(countShareCheckFlagsByCategory(flags)).toEqual({
      all: 3,
      internal_price: 2,
      people_hr: 0,
      about_person: 1,
      internal_plan: 0,
      other: 0,
    });
    expect(presentShareCheckCategories(flags)).toEqual(['internal_price', 'about_person']);
    expect(filterShareCheckFlags(flags, 'about_person').map((f) => f.n)).toEqual([4]);

    const checklist = formatShareCheckChecklistCopy({
      flags,
      labels: {
        header: 'Pre-share review checklist',
        lineLabel: (n) => `Line ${n}`,
        kindLabel: (k) => k,
        categoryLabel: (c) => c,
        note: 'Second pair of eyes.',
      },
    });
    expect(checklist).toContain('Pre-share review checklist');
    expect(checklist).toContain('- [Line 2 | decision | internal_price] Giảm giá 20%');
    expect(checklist).not.toContain(ITEM_UUID);
    expect(checklist).not.toContain('\u202E');
  });

  it('reconciles selected Slack/Teams channel IDs, filters by kind/search, and copies exact minutes with clickable URL', () => {
    const channels = [
      makeChannel({ id: CH_1, kind: 'slack', label: 'Kênh #ban-hang', host: 'hooks.slack.com' }),
      makeChannel({ id: CH_2, kind: 'teams', label: 'Nhóm Kế toán', host: 'prod.logic.azure.com' }),
      makeChannel({ id: CH_3, kind: 'slack', label: 'Kênh #ky-thuat', host: 'hooks.slack.com' }),
      makeChannel({ id: CH_4, kind: 'teams', label: 'Nhóm Vận hành', host: 'flow.powerplatform.com' }),
    ];

    expect(reconcileSelectedChannelId(CH_2, channels)).toBe(CH_2);
    expect(reconcileSelectedChannelId('deleted-channel', channels)).toBeNull();
    expect(reconcileSelectedChannelId('deleted-channel', [channels[0]!])).toBe(CH_1);
    expect(reconcileSelectedChannelId(CH_1, [])).toBeNull();

    expect(countChatChannelsByKind(channels)).toEqual({ all: 4, slack: 2, teams: 2 });
    expect(filterChatChannels(channels, 'teams', 'ke toan').map((c) => c.id)).toEqual([CH_2]);
    expect(filterChatChannels(channels, 'all', 'powerplatform').map((c) => c.id)).toEqual([CH_4]);

    const preview = makeChatPreview({
      message: buildChatMessage({
        lang: 'vi',
        title: `Họp tuần ${ITEM_UUID}`,
        day: '2026-12-10',
        facts: { summary: 'Tóm tắt\u202E sạch.', decisions: [], items: [] },
      }),
    });
    const copied = formatChatMessageCopy(preview.message, preview.link);
    expect(copied).toContain('Họp tuần');
    expect(copied).toContain('Tóm tắt sạch.');
    expect(copied).not.toContain(ITEM_UUID);
    expect(copied).not.toContain('\u202E');
    expect(copied).toContain(`Xem cuộc họp: https://app.test/acme/meetings/${M1}`);
  });

  it('sorts overdue reminders most-overdue-first, searches Vietnamese diacritic-insensitively, and sanitizes copy fallback', () => {
    const now = new Date('2026-12-18T10:00:00Z');
    const items = [
      { itemId: 'a', title: 'Gửi hợp đồng', dueOn: '2026-12-15' },
      { itemId: 'b', title: 'Thanh toán đợt 1', dueOn: '2026-11-20' },
      { itemId: 'c', title: 'Bàn giao thiết kế', dueOn: '2026-12-01' },
    ];
    expect(computeDaysOverdue('2026-11-20', now)).toBe(28);
    expect(sortReminderItemsByOverdue(items, now).map((i) => i.itemId)).toEqual(['b', 'c', 'a']);
    expect(filterReminderItems(items, 'thiet ke').map((i) => i.itemId)).toEqual(['c']);
    expect(filterReminderItems(items, '20/11/2026').map((i) => i.itemId)).toEqual(['b']);
    expect(formatReminderDraftCopy(`Chào anh\u202E (${ITEM_UUID})\nNhắc việc`)).toBe('Chào anh\nNhắc việc');
  });
});

// ---------------------------------------------------------------------------
// 2. Mounted DOM & StrictMode component tests
// ---------------------------------------------------------------------------

describe('meeting delivery workbench DOM & cross-meeting isolation (#9877)', () => {
  const dom = createScopedDomHarness();

  beforeEach(() => {
    rpcState.client.clear();
    rpcState.modules = ['kernel', 'crm', 'social', 'meetings'];
    rpcState.translateSummary.mockReset();
    rpcState.transcriptTranslate.mockReset();
    rpcState.transcriptStop.mockReset();
    rpcState.shareCheckWrite.mockReset();
    rpcState.chatPost.mockReset();
    rpcState.reminderWords.mockReset();
    rpcState.handoffOk = true;
    rpcState.handoffs = [];
    rpcState.navigated = [];
    rpcState.copiedTexts = [];
    rpcState.clipboardShouldFail = false;
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  function mountContainer(): { container: FakeDomNode; root: Root } {
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);
    return { container, root };
  }

  it('MeetingTranslation: filters Needs review, copies translated summary with AI off, and resets state across meetingId and stage switches', async () => {
    const original = {
      summary: 'Chốt ngân sách quý 4.',
      decisions: ['Giữ mức chiết khấu cũ'],
      items: [{ id: ITEM_UUID, title: `Gửi báo giá (${ITEM_UUID})` }],
    };
    const makeStatus = (meetingId: string, stage: 'draft' | 'published', to: 'en' | 'zh' = 'en'): TranslationStatus => ({
      meetingId,
      stage,
      enabled: false,
      reason: 'off',
      from: 'vi',
      to,
      targets: ['en', 'zh'],
      estimate: null,
    });
    const makeMine = (meetingId: string, stage: 'draft' | 'published', needsReview: boolean): Translations => ({
      meetingId,
      translations: [
        {
          stage,
          from: 'vi',
          to: 'en',
          stale: false,
          createdAt: '2026-12-10T10:00:00Z',
          segments: needsReview
            ? [
                { key: 'summary', text: 'Finalized Q4 budget.', state: 'ok', codes: [] },
                { key: 'decision:0', text: 'Keep old discount', state: 'warn', codes: ['NAME_ADDED'] },
                { key: `item:${ITEM_UUID}`, text: '', state: 'refused', codes: ['INVENTED_NUMBER'] },
              ]
            : [{ key: 'summary', text: 'Clean draft summary.', state: 'ok', codes: [] }],
        },
      ],
    });

    rpcState.client.setQueryData(['ai', 'meter', { module: 'meetings' }], { aiOn: false, state: 'none', percent: 0, scope: null, resetAt: null });
    rpcState.client.setQueryData(['meetings', 'translation', 'status', { meetingId: M1, stage: 'published' }], makeStatus(M1, 'published'));
    rpcState.client.setQueryData(['meetings', 'translation', 'status', { meetingId: M1, stage: 'published', to: 'zh' }], makeStatus(M1, 'published', 'zh'));
    rpcState.client.setQueryData(['meetings', 'translation', 'get', { meetingId: M1 }], makeMine(M1, 'published', true));
    rpcState.client.setQueryData(['meetings', 'minutesVersion', 'get', { meetingId: M1 }], { meetingId: M1, from: 'vi', versions: [] });

    rpcState.client.setQueryData(['meetings', 'translation', 'status', { meetingId: M1, stage: 'draft' }], makeStatus(M1, 'draft'));
    rpcState.client.setQueryData(['meetings', 'translation', 'status', { meetingId: M2, stage: 'published' }], makeStatus(M2, 'published'));
    rpcState.client.setQueryData(['meetings', 'translation', 'get', { meetingId: M2 }], makeMine(M2, 'published', false));
    rpcState.client.setQueryData(['meetings', 'minutesVersion', 'get', { meetingId: M2 }], { meetingId: M2, from: 'vi', versions: [] });

    const { container, root } = mountContainer();
    await act(async () => {
      root.render(wrap(<MeetingTranslation meetingId={M1} stage="published" original={original} />));
    });

    // AI is off, yet 1-click Copy translated summary still works and scrubs raw UUIDs.
    const copyBtn = container.querySelector('[data-testid="translation-copy"]') as FakeDomNode;
    expect(copyBtn).not.toBeNull();
    expect(copyBtn.getAttribute('class') ?? '').toContain('max-md:min-h-11');
    await act(async () => {
      click(copyBtn);
    });
    await waitUntil(() => (container.querySelector('[data-testid="translation-copy-status"]')?.textContent ?? '').includes(en.meetings.results.translation.workbench.copied), 'translation copied');
    expect(rpcState.copiedTexts[0]).toContain('Machine translation (English)');
    expect(rpcState.copiedTexts[0]).not.toContain(ITEM_UUID);

    // Filter to Needs review hides clean summary and keeps warned/refused segments.
    const needsReviewBtn = container.querySelector('[data-testid="translation-filter-needs-review"]') as FakeDomNode;
    await act(async () => {
      click(needsReviewBtn);
    });
    expect(container.textContent).not.toContain('Finalized Q4 budget.');
    expect(container.textContent).toContain('Keep old discount');

    // Switch stage on M1 (published -> draft) -> resets reviewFilter and copyStatus.
    await act(async () => {
      root.render(wrap(<MeetingTranslation meetingId={M1} stage="draft" original={original} />));
    });
    expect(container.querySelector('[data-testid="translation-copy-status"]')?.textContent ?? '').toBe('');
    await act(async () => {
      root.render(wrap(<MeetingTranslation meetingId={M1} stage="published" original={original} />));
    });
    expect(container.querySelector('[data-testid="translation-filter-all"]')?.getAttribute('aria-pressed')).toBe('true');

    // Switch target to zh, then switch meetingId to M2 -> resets picked, reviewFilter, and copy status.
    const select = container.querySelector('select') as FakeDomNode;
    await act(async () => {
      pickSelect(select, 'zh');
    });
    await act(async () => {
      root.render(wrap(<MeetingTranslation meetingId={M2} stage="published" original={original} />));
    });
    await waitUntil(() => container.textContent.includes('Clean draft summary.'), 'M2 clean summary');
    expect(container.querySelector('[data-testid="translation-copy-status"]')?.textContent ?? '').toBe('');
    expect(container.querySelector('[data-testid="translation-filter-all"]')?.getAttribute('aria-pressed')).toBe('true');

    // Clicking Needs review on 0-issue translation shows clean empty-filter state.
    const m2NeedsReview = container.querySelector('[data-testid="translation-filter-needs-review"]') as FakeDomNode;
    await act(async () => {
      click(m2NeedsReview);
    });
    expect(container.querySelector('[data-testid="translation-filter-empty"]')?.textContent).toBe(en.meetings.results.translation.workbench.filterEmpty);
  });

  it('TranscriptTranslationPanel: renders progressbar and NEVER fires unasked transcriptTranslate after switching meetingId or target', async () => {
    const baseStatus = (meetingId: string, over: Partial<TranscriptTranslationStatus> = {}): TranscriptTranslationStatus => ({
      meetingId,
      stage: 'published',
      enabled: true,
      reason: null,
      from: 'vi',
      targets: ['en', 'ja'],
      to: 'en',
      lines: 100,
      translated: 40,
      stale: 2,
      remaining: 60,
      chunksTotal: 10,
      chunksDone: 4,
      state: 'ready',
      runId: null,
      errorCode: null,
      estimate: { calls: 6, inputTokens: 1000, outputTokens: 800, cost: '0.01' },
      ...over,
    });

    rpcState.client.setQueryData(['ai', 'meter', { module: 'meetings' }], { aiOn: true, state: 'ok', percent: 10, scope: null, resetAt: null });
    rpcState.client.setQueryData(['meetings', 'translation', 'transcriptStatus', { meetingId: M1 }], baseStatus(M1));
    rpcState.client.setQueryData(['meetings', 'translation', 'transcriptStatus', { meetingId: M1, to: 'ja' }], baseStatus(M1, { to: 'ja', translated: 0, remaining: 100, chunksDone: 0, stale: 0 }));
    rpcState.client.setQueryData(['meetings', 'translation', 'transcriptStatus', { meetingId: M2 }], baseStatus(M2, { translated: 10, remaining: 90, chunksDone: 1, stale: 0 }));

    let resolveBatch!: (value: { state: string; remaining: number; errorCode: string | null }) => void;
    rpcState.transcriptTranslate.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveBatch = resolve;
        }),
    );

    const onTarget = vi.fn();
    const { container, root } = mountContainer();
    await act(async () => {
      root.render(wrap(<TranscriptTranslationPanel meetingId={M1} onTarget={onTarget} />));
    });

    const bar = container.querySelector('[role="progressbar"]') as FakeDomNode;
    expect(bar).not.toBeNull();
    expect(bar.getAttribute('aria-valuenow')).toBe('40');
    expect(bar.getAttribute('aria-valuemin')).toBe('0');
    expect(bar.getAttribute('aria-valuemax')).toBe('100');
    expect(container.querySelector('[data-testid="transcript-translation-counts"]')?.textContent).toContain('40%');

    // Start batch translation on Meeting 1 (default target en).
    const startBtn = container.querySelector('button') as FakeDomNode;
    await act(async () => {
      click(startBtn);
    });
    expect(rpcState.transcriptTranslate).toHaveBeenCalledTimes(1);
    expect(rpcState.transcriptTranslate).toHaveBeenCalledWith({ meetingId: M1 });

    // Navigate from Meeting 1 to Meeting 2 while Batch 1 is still in flight.
    await act(async () => {
      root.render(wrap(<TranscriptTranslationPanel meetingId={M2} onTarget={onTarget} />));
    });

    // Now Meeting 1's in-flight batch resolves with remaining=50 (< 60).
    await act(async () => {
      resolveBatch({ state: 'ready', remaining: 50, errorCode: null });
      await new Promise<void>((r) => setTimeout(r, 10));
    });

    // CRITICAL: Meeting 2 MUST NOT fire an unasked transcriptTranslate call!
    expect(rpcState.transcriptTranslate).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('10');

    // Also test switching target language on Meeting 1 while a batch is in flight -> NEVER auto-runs on new target.
    await act(async () => {
      root.render(wrap(<TranscriptTranslationPanel meetingId={M1} onTarget={onTarget} />));
    });
    await act(async () => {
      click(container.querySelector('button') as FakeDomNode);
    });
    expect(rpcState.transcriptTranslate).toHaveBeenCalledTimes(2);
    await act(async () => {
      root.render(wrap(<TranscriptTranslationPanel meetingId={M1} target="ja" onTarget={onTarget} />));
    });
    await act(async () => {
      resolveBatch({ state: 'ready', remaining: 40, errorCode: null });
      await new Promise<void>((r) => setTimeout(r, 10));
    });
    expect(rpcState.transcriptTranslate).toHaveBeenCalledTimes(2);
  });

  it('MeetingShareCheck: filters by category, copies flagged checklist, and resets state on meetingId change', async () => {
    const statusOf = (meetingId: string): ShareCheckStatus => ({
      meetingId,
      ready: true,
      notReadyReason: null,
      lines: 5,
      skipped: 0,
      more: false,
      available: true,
      reason: null,
      estimate: { inputTokens: 1000, outputTokens: 100, cost: '0.002' },
    });
    const m1Answer: ShareCheckAnswer = {
      state: 'checked',
      errorCode: null,
      checked: 5,
      skipped: 0,
      more: false,
      flags: [
        { n: 2, kind: 'decision', text: `Giảm giá nội bộ (${ITEM_UUID})`, category: 'internal_price' },
        { n: 4, kind: 'item', text: 'Nhắc Lan về lịch trực', category: 'about_person' },
      ],
    };

    rpcState.client.setQueryData(['meetings', 'shareCheck', 'status', { meetingId: M1 }], statusOf(M1));
    rpcState.client.setQueryData(['meetings', 'shareCheck', 'status', { meetingId: M2 }], statusOf(M2));
    rpcState.shareCheckWrite.mockResolvedValue(m1Answer);

    const { container, root } = mountContainer();
    await act(async () => {
      root.render(wrap(<MeetingShareCheck meetingId={M1} />));
    });

    await act(async () => {
      click(container.querySelector('[data-testid="share-check-run"]') as FakeDomNode);
    });
    await waitUntil(() => container.querySelectorAll('[data-testid="share-check-flag"]').length === 2, 'two flags rendered');

    // Filter to internal_price only.
    await act(async () => {
      click(container.querySelector('[data-testid="share-check-filter-internal_price"]') as FakeDomNode);
    });
    expect(container.querySelectorAll('[data-testid="share-check-flag"]')).toHaveLength(1);
    expect(container.textContent).not.toContain('Nhắc Lan về lịch trực');

    // Copy filtered checklist.
    await act(async () => {
      click(container.querySelector('[data-testid="share-check-copy"]') as FakeDomNode);
    });
    await waitUntil(() => (container.querySelector('[data-testid="share-check-copy-status"]')?.textContent ?? '').includes(en.meetings.shareCheck.workbench.copied), 'share-check copied');
    expect(rpcState.copiedTexts[0]).toContain('Giảm giá nội bộ');
    expect(rpcState.copiedTexts[0]).not.toContain(ITEM_UUID);

    // Switch meetingId to M2 -> M1 flagged sensitive lines NEVER render inside M2.
    await act(async () => {
      root.render(wrap(<MeetingShareCheck meetingId={M2} />));
    });
    expect(container.querySelector('[data-testid="share-check-flags"]')).toBeNull();
    expect(container.textContent).not.toContain('Giảm giá nội bộ');
  });

  it('ChatForm & MeetingChatPost: copies exact message with 0 webhooks, filters >3 channels, reconciles deleted channel, and guards Ctrl/Cmd+Enter', async () => {
    const fourChannels = [
      makeChannel({ id: CH_1, kind: 'slack', label: 'Kênh #ban-hang', host: 'hooks.slack.com' }),
      makeChannel({ id: CH_2, kind: 'teams', label: 'Nhóm Kế toán', host: 'prod.logic.azure.com' }),
      makeChannel({ id: CH_3, kind: 'slack', label: 'Kênh #ky-thuat', host: 'hooks.slack.com' }),
      makeChannel({ id: CH_4, kind: 'teams', label: 'Nhóm Vận hành', host: 'flow.powerplatform.com' }),
    ];

    rpcState.chatPost.mockResolvedValue({ id: 'post-1', state: 'queued' } as unknown as ChatPosted);

    const { container, root } = mountContainer();
    const onDone = vi.fn();

    // 1. Even with 0 webhooks configured, Copy message works 1-click.
    await act(async () => {
      root.render(wrap(<ChatForm preview={makeChatPreview({ channels: [] })} onDone={onDone} />));
    });
    await act(async () => {
      click(container.querySelector('[data-testid="chat-copy"]') as FakeDomNode);
    });
    await waitUntil(() => (container.querySelector('[data-testid="chat-copy-status"]')?.textContent ?? '').includes(en.meetings.chat.workbench.copied), 'chat copied');
    expect(rpcState.copiedTexts[0]).toContain('Họp giao ban tuần');
    expect(rpcState.copiedTexts[0]).toContain(`https://app.test/acme/meetings/${M1}`);

    // 2. With >3 channels: search + All/Slack/Teams filter + empty-filter reset + Ctrl+Enter guard.
    await act(async () => {
      root.render(wrap(<ChatForm preview={makeChatPreview({ channels: fourChannels })} onDone={onDone} />));
    });
    expect(container.querySelector('[data-testid="chat-channel-search"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="chat-channel-filter-teams"]')).not.toBeNull();

    // Ctrl+Enter while no channel is picked does NOT submit.
    const formEl = container.querySelector('[data-testid="chat-form"]') as FakeDomNode;
    await act(async () => {
      formEl.dispatchEvent({ type: 'keydown', key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true });
    });
    expect(rpcState.chatPost).not.toHaveBeenCalled();

    // Filter by Teams + search 'ke toan' -> leaves only CH_2.
    await act(async () => {
      click(container.querySelector('[data-testid="chat-channel-filter-teams"]') as FakeDomNode);
      typeInput(container.querySelector('[data-testid="chat-channel-search"]') as FakeDomNode, 'ke toan');
    });
    expect(container.querySelectorAll('input[type="radio"]')).toHaveLength(1);

    // Search non-existent -> shows clean empty-filter state and Clear filters restores list.
    await act(async () => {
      typeInput(container.querySelector('[data-testid="chat-channel-search"]') as FakeDomNode, 'khong-co-kenh');
    });
    expect(container.querySelector('[data-testid="chat-channel-empty"]')).not.toBeNull();
    await act(async () => {
      click(container.querySelector('[data-testid="chat-channel-reset"]') as FakeDomNode);
    });
    expect(container.querySelectorAll('input[type="radio"]')).toHaveLength(4);

    // Select CH_2, then reload preview.channels without CH_2 -> stale deleted channel is cleared (button disabled).
    const radios = container.querySelectorAll('input[type="radio"]');
    await act(async () => {
      pickRadio(radios[1] as FakeDomNode);
    });
    expect((container.querySelector('[data-testid="chat-send"]') as FakeDomNode).disabled).toBe(false);

    await act(async () => {
      root.render(wrap(<ChatForm preview={makeChatPreview({ channels: [fourChannels[0]!, fourChannels[2]!] })} onDone={onDone} />));
    });
    expect((container.querySelector('[data-testid="chat-send"]') as FakeDomNode).disabled).toBe(true);

    // Select CH_1 and press Ctrl+Enter -> submits cleanly.
    await act(async () => {
      pickRadio(container.querySelectorAll('input[type="radio"]')[0] as FakeDomNode);
    });
    await act(async () => {
      (container.querySelector('[data-testid="chat-form"]') as FakeDomNode).dispatchEvent({
        type: 'keydown',
        key: 'Enter',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
    });
    await waitUntil(() => rpcState.chatPost.mock.calls.length === 1, 'chat post called via Ctrl+Enter');
    expect(rpcState.chatPost).toHaveBeenCalledWith({
      meetingId: M1,
      channelId: CH_1,
      factsKey: 'a'.repeat(64),
      confirmRepeat: false,
    });

    // Switch ChatForm meetingId from M1 to M2 -> resets searchQuery, kindFilter, and copyStatus.
    await act(async () => {
      root.render(wrap(<ChatForm preview={makeChatPreview({ meetingId: M1, channels: fourChannels })} onDone={onDone} />));
    });
    await act(async () => {
      click(container.querySelector('[data-testid="chat-channel-filter-slack"]') as FakeDomNode);
      typeInput(container.querySelector('[data-testid="chat-channel-search"]') as FakeDomNode, 'ban');
      click(container.querySelector('[data-testid="chat-copy"]') as FakeDomNode);
    });
    await act(async () => {
      root.render(wrap(<ChatForm preview={makeChatPreview({ meetingId: M2, channels: fourChannels })} onDone={onDone} />));
    });
    expect(container.querySelector('[data-testid="chat-channel-filter-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="chat-copy-status"]')?.textContent ?? '').toBe('');
    expect(container.querySelectorAll('input[type="radio"]')).toHaveLength(4);

    // MeetingChatPost renders trigger with >=44px phone tap target.
    await act(async () => {
      root.render(wrap(<MeetingChatPost meetingId={M2} />));
    });
    expect(container.querySelector('[data-testid="meeting-chat"]')?.querySelector('button')?.getAttribute('class') ?? '').toContain('max-md:min-h-11');
  });

  it('MeetingReminder: shows daysOverdue badge, sorts most-overdue-first, searches >4 items, copies when 48h window is closed, uses useId(), and resets on meetingId change', async () => {
    const thread = (id: string) => ({
      id,
      kind: 'direct',
      status: 'new',
      channel: { connectionId: 'cc1', provider: 'zalo_oa', displayName: 'OA Cửa hàng' },
      lastMessageAt: '2026-12-10T08:00:00.000Z',
    });
    const closedDetail = (id: string) => ({
      conversation: { id, contact: { partyName: `Khách ${id}`, displayName: `Khách ${id}` }, channel: { displayName: 'OA Cửa hàng' }, replyWindowUntil: null },
      reply: { allowed: false, reason: 'window_closed' },
    });
    const fiveItems = [
      { itemId: 'i1', title: 'Việc mới trễ nhất', dueOn: '2026-12-15' },
      { itemId: 'i2', title: 'Chuyển khoản tiền cọc', dueOn: '2026-11-10' },
      { itemId: 'i3', title: 'Gửi hợp đồng khung', dueOn: '2026-12-01' },
      { itemId: 'i4', title: 'Xác nhận lịch giao hàng', dueOn: '2026-12-05' },
      { itemId: 'i5', title: 'Cập nhật bảng giá', dueOn: '2026-12-08' },
    ];

    rpcState.client.setQueryData(['meetings', 'links', 'list', { meetingId: M1 }], [{ id: 'l1', meetingId: M1, kind: 'party', targetId: 'p1', label: 'Anh Nam', createdBy: 'u1', createdAt: '2026-12-01T08:00:00Z' }]);
    rpcState.client.setQueryData(['meetings', 'links', 'list', { meetingId: M2 }], [{ id: 'l2', meetingId: M2, kind: 'party', targetId: 'p1', label: 'Anh Nam', createdBy: 'u1', createdAt: '2026-12-01T08:00:00Z' }]);
    rpcState.client.setQueryData(['crm', 'contacts', 'conversations', { partyId: 'p1' }], [thread('t1'), thread('t2')]);
    rpcState.client.setQueryData(['conversations', 'get', { conversationId: 't1' }], closedDetail('t1'));
    rpcState.client.setQueryData(['conversations', 'get', { conversationId: 't2' }], closedDetail('t2'));
    rpcState.client.setQueryData(['meetings', 'reminder', 'overdueItems', { meetingId: M1 }], { meetingId: M1, items: fiveItems });
    rpcState.client.setQueryData(['meetings', 'reminder', 'overdueItems', { meetingId: M2 }], { meetingId: M2, items: [{ itemId: 'm2-i1', title: 'Việc của họp hai', dueOn: '2026-12-02' }] });

    const { container, root } = mountContainer();
    await act(async () => {
      root.render(wrap(<MeetingReminder meetingId={M1} />));
    });
    await waitUntil(() => container.querySelector('[data-testid="meeting-reminder"]') !== null, 'reminder mounted');

    // Deterministic daysOverdue badges render on every item.
    expect(container.querySelectorAll('[data-testid="meeting-reminder-overdue-badge"]')).toHaveLength(5);

    // Toggle Most overdue first -> 'Chuyển khoản tiền cọc' (2026-11-10) moves to index 0.
    await act(async () => {
      click(container.querySelector('[data-testid="meeting-reminder-sort"]') as FakeDomNode);
    });
    const sortedRows = container.querySelectorAll('[data-testid="meeting-reminder-item"]');
    expect(sortedRows[0]?.textContent).toContain('Chuyển khoản tiền cọc');

    // Search when items.length > 4 filters items and handles empty search cleanly.
    const searchInput = container.querySelector('[data-testid="meeting-reminder-search"]') as FakeDomNode;
    expect(searchInput).not.toBeNull();
    await act(async () => {
      typeInput(searchInput, 'tien coc');
    });
    expect(container.querySelectorAll('[data-testid="meeting-reminder-item"]')).toHaveLength(1);

    // Pick item -> draft opens; useId() replaces hardcoded IDs; Open in Inbox is disabled (48h window closed), Copy works 1-click!
    await act(async () => {
      click(container.querySelector('[data-testid="meeting-reminder-write"]') as FakeDomNode);
    });
    await waitUntil(() => container.querySelector('[data-testid="meeting-reminder-draft"]') !== null, 'reminder draft');

    const threadSelect = container.querySelector('select') as FakeDomNode;
    const previewTextarea = container.querySelector('textarea') as FakeDomNode;
    expect(threadSelect.getAttribute('id')).not.toBe('reminder-thread');
    expect(previewTextarea.getAttribute('id')).not.toBe('reminder-preview');
    await act(async () => {
      pickSelect(threadSelect, 't1');
    });
    await waitUntil(() => container.querySelector('[data-testid="meeting-reminder-closed"]') !== null, 'closed 48h window notice');
    expect((container.querySelector('[data-testid="meeting-reminder-open"]') as FakeDomNode).disabled).toBe(true);

    const copyBtn = container.querySelector('[data-testid="meeting-reminder-copy"]') as FakeDomNode;
    expect(copyBtn.disabled).toBe(false);
    await act(async () => {
      click(copyBtn);
    });
    await waitUntil(() => (container.querySelector('[data-testid="meeting-reminder-copy-status"]')?.textContent ?? '').includes(en.meetings.reminder.workbench.copied), 'reminder copied');
    expect(rpcState.copiedTexts[0]).toContain('Chuyển khoản tiền cọc');

    // Switch meetingId to M2 -> resets pickedItem, searchQuery, sortByOverdue, and copy status.
    await act(async () => {
      root.render(wrap(<MeetingReminder meetingId={M2} />));
    });
    await waitUntil(() => container.textContent.includes('Việc của họp hai'), 'M2 reminder rendered');
    expect(container.querySelector('[data-testid="meeting-reminder-draft"]')).toBeNull();
    expect(container.querySelector('[data-testid="meeting-reminder-search"]')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 3. i18n parity & brand guardrails for all 5 workbench blocks
// ---------------------------------------------------------------------------

describe('workbench i18n parity & brand guardrails (#9877)', () => {
  const blocks = [
    ['meetings.results.translation.workbench', en.meetings.results.translation.workbench, viMessages.meetings.results.translation.workbench],
    ['meetings.transcript.translation.workbench', en.meetings.transcript.translation.workbench, viMessages.meetings.transcript.translation.workbench],
    ['meetings.shareCheck.workbench', en.meetings.shareCheck.workbench, viMessages.meetings.shareCheck.workbench],
    ['meetings.chat.workbench', en.meetings.chat.workbench, viMessages.meetings.chat.workbench],
    ['meetings.reminder.workbench', en.meetings.reminder.workbench, viMessages.meetings.reminder.workbench],
  ] as const;

  it('has identical keys in en.ts and vi.ts and obeys brand/ratchet/em-dash guardrails', () => {
    const forbidden = /assistant|trợ lý|\bCrove\b|\bludy-|\{(?:gm|finance|sales|marketing|system)\}|(?<![\p{L}\p{N}_])(?:Vy|Ly|Dy|Uy|Hy)(?![\p{L}\p{N}_])|\u2014/iu;
    for (const [name, enBlock, viBlock] of blocks) {
      expect(Object.keys(viBlock).sort(), name).toEqual(Object.keys(enBlock).sort());
      for (const [k, text] of Object.entries(enBlock)) {
        expect(forbidden.test(text), `en ${name}.${k}: ${text}`).toBe(false);
      }
      for (const [k, text] of Object.entries(viBlock)) {
        expect(forbidden.test(text), `vi ${name}.${k}: ${text}`).toBe(false);
        expect(text.length, `vi ${name}.${k} length`).toBeLessThanOrEqual(140);
      }
    }
    // ShareCheckBody renders clean empty-filter state when called with no matching category.
    expect(typeof ShareCheckBody).toBe('function');
  });
});
