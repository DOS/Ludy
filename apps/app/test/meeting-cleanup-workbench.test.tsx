// SPDX-License-Identifier: AGPL-3.0-only
// Unit, mounted DOM, and accessibility tests for Pre-Publish Transcript Cleanup, PII Redaction & Export Workbench (#9774):
// Redaction nudge & dialog (kind/surface breakdown counts, kind/surface filter pills with aria-pressed & PHONE_TARGET,
// diacritic-insensitive search + IME-safe Escape + empty-filter reset, filtered Select/Clear strictly capped at
// REDACTION_SELECTIONS_MAX with aria-live status, meeting switch reset), bulk draft Word-Fix (inline highlighted
// from -> to preview without dangerouslySetInnerHTML, Select all / Clear all, lines & occurrences summary,
// > 5 lines diacritic-insensitive filter + reset, scoped Ctrl/Cmd+Enter apply shortcut), Transcript Export
// (TXT/SRT/DOCX format hints, PHONE_TARGET, audited meetings.transcript.download, aria-live status), and VI/EN parity.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, useState, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REDACTION_MARK_BY_KIND,
  REDACTION_SELECTIONS_MAX,
  type ActionItemView,
  type RedactionCandidate,
  type RedactionSurface,
  type TranscriptRedactCandidates,
  type TranscriptSegment,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  WORD_FIX_FILTER_THRESHOLD,
  applyWordFixBulkSelection,
  clearFilteredRedactionKeys,
  countRedactionKinds,
  countRedactionSurfaceBuckets,
  filterRedactionItems,
  filterWordFixMatches,
  redactionSurfaceBucket,
  selectFilteredRedactionKeys,
  splitWordFixPreview,
  summarizeWordFixSelection,
  type RedactionSurfaceBucket,
  type WordFixTextPart,
} from '../src/lib/meeting-cleanup-workbench.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_1 = '00000000-0000-4000-8000-000000009774';
const MEETING_2 = '00000000-0000-4000-8000-000000009775';
const SEG_1 = '10000000-0000-4000-8000-000000009701';
const SEG_2 = '10000000-0000-4000-8000-000000009702';
const RES_1 = '20000000-0000-4000-8000-000000009701';
const ITEM_1 = '30000000-0000-4000-8000-000000009701';
const NOTE_1 = '40000000-0000-4000-8000-000000009701';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  downloadCalls: [] as Array<{ meetingId: string; format: string }>,
  downloadImpl: null as ((input: { meetingId: string; format: string }) => Promise<{ filename: string; mimeType: string; contentBase64: string }>) | null,
  savedFiles: [] as Array<{ filename: string; mimeType: string; contentBase64: string }>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const key = opts?.input ? [...path, JSON.stringify(opts.input)] : path;
            return {
              queryKey: key,
              queryFn: async () => state.client.getQueryData(key) ?? state.client.getQueryData(path) ?? {},
            };
          };
        }
        if (prop === 'call') {
          return async (input: unknown) => {
            const route = path.join('.');
            if (route === 'meetings.transcript.download') {
              const payload = input as { meetingId: string; format: string };
              state.downloadCalls.push(payload);
              if (state.downloadImpl) return state.downloadImpl(payload);
              return {
                filename: `meeting-${payload.format}.${payload.format}`,
                mimeType: 'text/plain; charset=utf-8',
                contentBase64: Buffer.from('sample', 'utf8').toString('base64'),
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

vi.mock('../src/lib/save-file.ts', () => ({
  saveBase64File: (file: { filename: string; mimeType: string; contentBase64: string }) => {
    state.savedFiles.push(file);
  },
}));

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => v.slice(0, 10),
    number: (n: number) => String(n),
    aiAmount: (v: string) => `$${v}`,
  }),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  RedactionNudge,
  RedactionReviewContent,
  candidateKey,
  toggleCandidateSelection,
} = await import('../src/components/meeting-redaction.tsx');
const { WordFixList } = await import('../src/components/meeting-transcript-word-fix.tsx');
const { TranscriptExport } = await import('../src/components/meeting-transcript-export.tsx');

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
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

function makeCandidate(overrides: Partial<RedactionCandidate> = {}): RedactionCandidate {
  const kind = overrides.kind ?? 'phone';
  return {
    surface: 'transcript_segment.text',
    targetId: SEG_1,
    decisionIndex: null,
    kind,
    startPos: 5,
    endPos: 17,
    matchText: '0912 345 678',
    mark: REDACTION_MARK_BY_KIND[kind],
    version: 'v1',
    startSeconds: 15,
    ...overrides,
  };
}

function makeSegment(id: string, startSeconds: number, speakerLabel: string, text: string): TranscriptSegment {
  return {
    id,
    startSeconds,
    endSeconds: startSeconds + 8,
    speakerLabel,
    text,
    stage: 'draft',
    corrected: false,
    source: 'ludy',
  };
}

const SAMPLE_CANDIDATES: RedactionCandidate[] = [
  makeCandidate({
    surface: 'transcript_segment.text',
    targetId: SEG_1,
    kind: 'phone',
    startPos: 5,
    endPos: 17,
    matchText: '0912 345 678',
    startSeconds: 15,
  }),
  makeCandidate({
    surface: 'transcript_segment.text',
    targetId: SEG_2,
    kind: 'email',
    startPos: 9,
    endPos: 25,
    matchText: 'linh@example.org',
    startSeconds: 75,
  }),
  makeCandidate({
    surface: 'meeting_result.summary',
    targetId: RES_1,
    kind: 'bank_account',
    startPos: 12,
    endPos: 26,
    matchText: '12345678901234',
    startSeconds: null,
  }),
  makeCandidate({
    surface: 'meeting_result.decision',
    targetId: RES_1,
    decisionIndex: 0,
    kind: 'tax_code',
    startPos: 5,
    endPos: 15,
    matchText: '5900000018',
    startSeconds: null,
  }),
  makeCandidate({
    surface: 'action_item.title',
    targetId: ITEM_1,
    kind: 'national_id',
    startPos: 6,
    endPos: 18,
    matchText: '001090000001',
    startSeconds: null,
  }),
  makeCandidate({
    surface: 'meeting_note.body',
    targetId: NOTE_1,
    kind: 'phone',
    startPos: 1,
    endPos: 13,
    matchText: '0900 000 000',
    startSeconds: null,
  }),
];

const SAMPLE_SOURCES = {
  meetingTitle: 'Họp giao ban tuần',
  segments: [
    makeSegment(SEG_1, 15, 'Anh Tuấn', 'Gọi 0912 345 678 cho kế toán'),
    makeSegment(SEG_2, 75, 'Chị Linh', 'Gửi qua linh@example.org nhé'),
  ],
  draftResult: {
    id: RES_1,
    feature: 'manual' as const,
    stage: 'draft' as const,
    summary: 'Chuyển STK 12345678901234',
    decisions: ['MST 5900000018 cho hợp đồng'],
    tainted: false,
  },
  items: [
    {
      id: ITEM_1,
      title: 'CCCD 001090000001 đối chiếu',
      who: 'Anh Minh',
      whoUserId: null,
      when: 'Thứ Sáu',
      whenDate: null,
      status: 'suggested' as const,
      stage: 'draft' as const,
      transcriptSeconds: null,
      flags: [],
      taskId: null,
      tainted: false,
      positions: [],
      clean: false,
      suggestion: null,
    } satisfies ActionItemView,
  ],
};

describe('Pre-Publish Cleanup Workbench pure helpers (#9774)', () => {
  it('maps every RedactionSurface into its high-level bucket and counts kinds/buckets in canonical order', () => {
    const expected: Record<RedactionSurface, RedactionSurfaceBucket> = {
      'transcript_segment.text': 'transcript',
      'transcript_segment.speaker_label': 'transcript',
      'meeting_result.summary': 'summary',
      'meeting_result.decision': 'decisions',
      'action_item.title': 'actions',
      'action_item.who_drafted': 'actions',
      'action_item.when_drafted': 'actions',
      'meeting_note.body': 'notes',
      'meeting.title': 'details',
      'meeting.place': 'details',
      'meeting_chapter.title': 'details',
      'meeting_label.label': 'details',
    };
    for (const [surface, bucket] of Object.entries(expected)) {
      expect(redactionSurfaceBucket(surface as RedactionSurface)).toBe(bucket);
    }

    expect(countRedactionKinds(SAMPLE_CANDIDATES)).toEqual([
      { kind: 'email', count: 1 },
      { kind: 'phone', count: 2 },
      { kind: 'national_id', count: 1 },
      { kind: 'tax_code', count: 1 },
      { kind: 'bank_account', count: 1 },
    ]);

    expect(countRedactionSurfaceBuckets(SAMPLE_CANDIDATES)).toEqual([
      { bucket: 'transcript', count: 2 },
      { bucket: 'summary', count: 1 },
      { bucket: 'decisions', count: 1 },
      { bucket: 'actions', count: 1 },
      { bucket: 'notes', count: 1 },
    ]);
  });

  it('filters redaction items by kind, surface bucket, and Vietnamese diacritic-insensitive query', () => {
    const items = [
      {
        key: 'k1',
        candidate: SAMPLE_CANDIDATES[0]!,
        speaker: 'Anh Tuấn',
        excerptText: 'Gọi 0912 345 678 cho kế toán',
        surfaceLabel: 'Bản ghi lời nói',
        kindLabel: 'Số điện thoại',
      },
      {
        key: 'k2',
        candidate: SAMPLE_CANDIDATES[1]!,
        speaker: 'Chị Linh',
        excerptText: 'Gửi qua linh@example.org nhé',
        surfaceLabel: 'Bản ghi lời nói',
        kindLabel: 'Email',
      },
      {
        key: 'k3',
        candidate: SAMPLE_CANDIDATES[2]!,
        speaker: undefined,
        excerptText: 'Chuyển STK 12345678901234',
        surfaceLabel: 'Tóm tắt (bản nháp)',
        kindLabel: 'Số tài khoản / thẻ',
      },
    ];

    expect(filterRedactionItems(items, { kind: 'phone', bucket: null, query: '' }).map((i) => i.key)).toEqual(['k1']);
    expect(filterRedactionItems(items, { kind: null, bucket: 'summary', query: '' }).map((i) => i.key)).toEqual(['k3']);
    // Diacritic-insensitive speaker + excerpt multi-word query ("tuan ke toan" -> "Anh Tuấn ... kế toán")
    expect(filterRedactionItems(items, { kind: null, bucket: null, query: 'tuan ke toan' }).map((i) => i.key)).toEqual(['k1']);
    expect(filterRedactionItems(items, { kind: 'email', bucket: 'transcript', query: 'chi linh' }).map((i) => i.key)).toEqual(['k2']);
    expect(filterRedactionItems(items, { kind: null, bucket: null, query: 'khong ton tai' })).toEqual([]);
  });

  it('enforces REDACTION_SELECTIONS_MAX strictly on filtered Select all and preserves hidden selections on Clear', () => {
    const initial = new Set(['hidden-1', 'hidden-2']);
    const visible = ['v1', 'v2', 'v3', 'v4'];
    const capped = selectFilteredRedactionKeys(initial, visible, 4);
    expect(capped.selected.size).toBe(4);
    expect(capped.added).toBe(2);
    expect(capped.hitCap).toBe(true);
    expect(capped.skippedForCap).toBe(2);
    expect(Array.from(capped.selected)).toEqual(['hidden-1', 'hidden-2', 'v1', 'v2']);

    const cleared = clearFilteredRedactionKeys(capped.selected, visible);
    expect(cleared.removed).toBe(2);
    expect(Array.from(cleared.selected)).toEqual(['hidden-1', 'hidden-2']);

    // Default max uses REDACTION_SELECTIONS_MAX (500)
    const many = Array.from({ length: REDACTION_SELECTIONS_MAX + 5 }, (_, i) => `k-${i}`);
    const maxRes = selectFilteredRedactionKeys(new Set(), many);
    expect(maxRes.selected.size).toBe(REDACTION_SELECTIONS_MAX);
    expect(maxRes.hitCap).toBe(true);
    expect(maxRes.skippedForCap).toBe(5);
  });

  it('splits inline word-fix preview parts safely with NFC whole-word matching and redaction-mark skipping', () => {
    const parts: WordFixTextPart[] = splitWordFixPreview('Anh Thanh nói về Crôp, CrôpPlus và Crôp!', 'Crôp');
    expect(parts).toEqual([
      { kind: 'text', text: 'Anh Thanh nói về ' },
      { kind: 'match', text: 'Crôp' },
      { kind: 'text', text: ', CrôpPlus và ' },
      { kind: 'match', text: 'Crôp' },
      { kind: 'text', text: '!' },
    ]);

    // NFD combining diacritics match NFC needle
    const nfdText = 'Nói về Cro\u0302p hôm nay';
    expect(splitWordFixPreview(nfdText, 'Crôp')).toEqual([
      { kind: 'text', text: 'Nói về ' },
      { kind: 'match', text: 'Crôp' },
      { kind: 'text', text: ' hôm nay' },
    ]);

    // Exact case & tone marks required
    expect(splitWordFixPreview('crôp và Crop không khớp', 'Crôp')).toEqual([
      { kind: 'text', text: 'crôp và Crop không khớp' },
    ]);

    // Skips tokens inside exact redaction markers, while matching outside them
    const withMark = `Liên hệ ${REDACTION_MARK_BY_KIND.email} về email dự án`;
    expect(splitWordFixPreview(withMark, 'email')).toEqual([
      { kind: 'text', text: `Liên hệ ${REDACTION_MARK_BY_KIND.email} về ` },
      { kind: 'match', text: 'email' },
      { kind: 'text', text: ' dự án' },
    ]);

    // Regex metacharacters handled literally (ReDoS-safe, no RegExp construction)
    expect(splitWordFixPreview('Dùng gói (A+B) ngay', '(A+B)')).toEqual([
      { kind: 'text', text: 'Dùng gói ' },
      { kind: 'match', text: '(A+B)' },
      { kind: 'text', text: ' ngay' },
    ]);
  });

  it('filters word-fix lines diacritic-insensitively, summarizes lines/occurrences, and toggles bulk visible IDs', () => {
    expect(WORD_FIX_FILTER_THRESHOLD).toBe(5);
    const segmentsById = new Map<string, Pick<TranscriptSegment, 'text' | 'speakerLabel'>>([
      ['s1', { speakerLabel: 'Anh Tuấn', text: 'Crôp giao đợt một' }],
      ['s2', { speakerLabel: 'Chị Hương', text: 'Crôp báo giá và Crôp xác nhận' }],
      ['s3', { speakerLabel: 'Anh Nam', text: 'Crôp hẹn tuần sau' }],
    ]);
    const allMatches = [
      { segmentId: 's1', occurrences: 1 },
      { segmentId: 's2', occurrences: 2 },
      { segmentId: 's3', occurrences: 1 },
    ];

    const filtered = filterWordFixMatches(allMatches, segmentsById, 'huong bao gia');
    expect(filtered.map((m) => m.segmentId)).toEqual(['s2']);

    const stats = summarizeWordFixSelection(allMatches, filtered, new Set(['s3']));
    expect(stats).toEqual({
      selectedLines: 2,
      selectedOccurrences: 3,
      totalLines: 3,
      totalOccurrences: 4,
      visibleLines: 1,
      visibleSelectedLines: 1,
    });

    const clearedVisible = applyWordFixBulkSelection(new Set(['s3']), ['s2'], false);
    expect(Array.from(clearedVisible).sort()).toEqual(['s2', 's3']);

    const selectedVisible = applyWordFixBulkSelection(clearedVisible, ['s2'], true);
    expect(Array.from(selectedVisible)).toEqual(['s3']);
  });

  it('keeps full VI/EN i18n parity with zero em/en dashes and inline VI copy <= 140 chars', () => {
    const newRedactionKeys = [
      'selectVisible',
      'clearVisible',
      'filteredCount',
      'kindCount',
      'filterKindsLabel',
      'filterSurfacesLabel',
      'filterAll',
      'filterItem',
      'searchLabel',
      'searchPlaceholder',
      'searchClear',
      'filterEmpty',
      'filterReset',
      'capReached',
      'capAtMax',
      'selectedFilteredStatus',
      'clearedFilteredStatus',
    ] as const;

    for (const key of newRedactionKeys) {
      const viVal = viMessages.meetings.redaction[key];
      const enVal = en.meetings.redaction[key];
      expect(viVal.length).toBeGreaterThan(0);
      expect(enVal.length).toBeGreaterThan(0);
      expect(viVal.length).toBeLessThanOrEqual(140);
      expect(viVal).not.toMatch(/[\u2013\u2014]/);
      expect(enVal).not.toMatch(/[\u2013\u2014]/);
    }

    const bucketKeys = ['transcript', 'summary', 'decisions', 'actions', 'notes', 'details'] as const;
    for (const key of bucketKeys) {
      expect(viMessages.meetings.redaction.surfaceBuckets[key].length).toBeGreaterThan(0);
      expect(en.meetings.redaction.surfaceBuckets[key].length).toBeGreaterThan(0);
      expect(viMessages.meetings.redaction.surfaceBuckets[key]).not.toMatch(/[\u2013\u2014]/);
      expect(en.meetings.redaction.surfaceBuckets[key]).not.toMatch(/[\u2013\u2014]/);
    }

    const wordFixKeys = [
      'selectAll',
      'clearAll',
      'selectionSummary',
      'filterLabel',
      'filterPlaceholder',
      'filterClear',
      'filterEmpty',
      'filterReset',
      'shortcutHint',
    ] as const;
    for (const key of wordFixKeys) {
      const viVal = viMessages.meetings.transcript.wordFix[key];
      const enVal = en.meetings.transcript.wordFix[key];
      expect(viVal.length).toBeGreaterThan(0);
      expect(enVal.length).toBeGreaterThan(0);
      expect(viVal.length).toBeLessThanOrEqual(140);
      expect(viVal).not.toMatch(/[\u2013\u2014]/);
      expect(enVal).not.toMatch(/[\u2013\u2014]/);
    }

    const exportKeys = ['formatHints', 'downloading', 'downloaded'] as const;
    for (const key of exportKeys) {
      const viVal = viMessages.meetings.transcript.export[key];
      const enVal = en.meetings.transcript.export[key];
      expect(viVal.length).toBeGreaterThan(0);
      expect(enVal.length).toBeGreaterThan(0);
      expect(viVal.length).toBeLessThanOrEqual(140);
      expect(viVal).not.toMatch(/[\u2013\u2014]/);
      expect(enVal).not.toMatch(/[\u2013\u2014]/);
    }
  });
});

describe('Pre-Publish Cleanup Workbench mounted DOM & a11y flows (#9774)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.client.clear();
    state.downloadCalls.length = 0;
    state.downloadImpl = null;
    state.savedFiles.length = 0;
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
      render: async (nextNode: ReactNode = node) => {
        await act(async () => {
          root.render(
            <QueryClientProvider client={state.client}>
              <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
                {nextNode}
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
      },
    };
  }

  it('renders PII kind-breakdown strip and >= 44px phone CTA target in RedactionNudge', async () => {
    const onOpen = vi.fn();
    const { container, render } = mount(
      <RedactionNudge
        count={SAMPLE_CANDIDATES.length}
        truncated={false}
        candidates={SAMPLE_CANDIDATES}
        onOpen={onOpen}
        testId="redaction-prepublish-nudge"
      />,
      'vi',
    );
    await render();

    const kindsStrip = container.querySelector('[data-testid="redaction-prepublish-nudge-kinds"]');
    expect(kindsStrip).not.toBeNull();
    expect(kindsStrip?.textContent).toContain('Số điện thoại: 2');
    expect(kindsStrip?.textContent).toContain('Email: 1');
    expect(kindsStrip?.textContent).toContain('Số tài khoản / thẻ: 1');
    expect(kindsStrip?.textContent).toContain('CCCD / CMND: 1');

    const cta = container.querySelector('[data-testid="redaction-prepublish-nudge-open"]');
    expect(cta?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(cta);
    });
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('supports RedactionReviewContent kind/surface pills, diacritic search, IME-safe Escape, empty reset, filtered Select/Clear, cap status, and meeting switch reset', async () => {
    function StatefulRedactionHarness({ data }: { data: TranscriptRedactCandidates }) {
      const [selected, setSelected] = useState<Set<string>>(() => new Set(data.candidates.slice(0, 2).map(candidateKey)));
      return (
        <RedactionReviewContent
          data={data}
          isLoading={false}
          queryError={null}
          sources={SAMPLE_SOURCES}
          selectedKeys={selected}
          onToggleKey={(key, checked) => setSelected((prev) => toggleCandidateSelection(prev, key, checked))}
          onSelectAll={() => setSelected(new Set(data.candidates.slice(0, REDACTION_SELECTIONS_MAX).map(candidateKey)))}
          onClearAll={() => setSelected(new Set())}
          onSelectKeys={(keys) => setSelected((prev) => selectFilteredRedactionKeys(prev, keys, REDACTION_SELECTIONS_MAX).selected)}
          onClearKeys={(keys) => setSelected((prev) => clearFilteredRedactionKeys(prev, keys).selected)}
          onRescan={() => undefined}
          onConfirm={() => undefined}
          onCancel={() => undefined}
          onReload={() => undefined}
          isSubmitting={false}
          submitError={null}
        />
      );
    }

    const data1: TranscriptRedactCandidates = {
      meetingId: MEETING_1,
      titleEditable: true,
      candidates: SAMPLE_CANDIDATES,
      truncated: false,
    };

    const { container, render } = mount(<StatefulRedactionHarness data={data1} />, 'vi');
    await render();

    // Header kind breakdown strip and pill groups with role="group", aria-pressed, and PHONE_TARGET
    expect(container.querySelector('[data-testid="redaction-kind-breakdown"]')?.textContent).toContain('Số điện thoại: 2');
    const kindGroup = container.querySelector('[data-testid="redaction-kind-filters"]');
    const surfaceGroup = container.querySelector('[data-testid="redaction-surface-filters"]');
    expect(kindGroup?.getAttribute('role')).toBe('group');
    expect(surfaceGroup?.getAttribute('role')).toBe('group');

    const phonePill = container.querySelector('[data-testid="redaction-kind-filter-phone"]');
    expect(phonePill?.getAttribute('aria-pressed')).toBe('false');
    expect(phonePill?.className).toContain('max-md:min-h-11');
    expect(container.querySelector('[data-testid="redaction-select-all"]')?.className).toContain('max-md:min-h-11');
    expect(container.querySelector('[data-testid="redaction-confirm"]')?.className).toContain('max-md:min-h-11');

    // Filter by phone kind -> 2 visible items
    await act(async () => {
      clickNode(phonePill);
    });
    expect(phonePill?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('[data-testid="redaction-candidate"]')).toHaveLength(2);

    // Filtered Select visible adds only the missing phone item without losing email selection
    await act(async () => {
      clickNode(container.querySelector('[data-testid="redaction-select-all"]'));
    });
    expect(container.querySelector('[data-testid="redaction-selected-count"]')?.textContent).toContain('3 / 6');
    expect(container.querySelector('[data-testid="redaction-selection-status"]')?.getAttribute('aria-live')).toBe('polite');

    // Filtered Clear visible removes only the 2 visible phone items, keeping email selected (1 / 6)
    await act(async () => {
      clickNode(container.querySelector('[data-testid="redaction-clear-all"]'));
    });
    expect(container.querySelector('[data-testid="redaction-selected-count"]')?.textContent).toContain('1 / 6');

    // Reset kind filter to All, then filter by surface bucket "transcript" + diacritic-insensitive query
    await act(async () => {
      clickNode(container.querySelector('[data-testid="redaction-kind-filter-all"]'));
      clickNode(container.querySelector('[data-testid="redaction-surface-filter-transcript"]'));
    });
    expect(container.querySelectorAll('[data-testid="redaction-candidate"]')).toHaveLength(2);

    const searchInput = container.querySelector('[data-testid="redaction-search"]');
    expect(searchInput?.className).toContain('max-md:min-h-11');
    await act(async () => {
      setFieldValue(searchInput!, 'anh tuan');
    });
    expect(container.querySelectorAll('[data-testid="redaction-candidate"]')).toHaveLength(1);

    // IME composition guards Escape from clearing
    await act(async () => {
      searchInput!.dispatchEvent({ type: 'compositionstart', bubbles: true });
      searchInput!.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: true, bubbles: true, cancelable: true });
      searchInput!.dispatchEvent({ type: 'compositionend', bubbles: true });
    });
    expect(searchInput?.value).toBe('anh tuan');

    // Non-composing Escape clears search query
    await act(async () => {
      searchInput!.dispatchEvent({ type: 'keydown', key: 'Escape', bubbles: true, cancelable: true });
    });
    expect(searchInput?.value).toBe('');
    expect(container.querySelectorAll('[data-testid="redaction-candidate"]')).toHaveLength(2);

    // Unmatched search shows empty-filter state + 1-click Reset button
    await act(async () => {
      setFieldValue(searchInput!, 'khong khop gi het');
    });
    expect(container.querySelector('[data-testid="redaction-filter-empty"]')).not.toBeNull();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="redaction-filter-reset"]'));
    });
    expect(container.querySelectorAll('[data-testid="redaction-candidate"]')).toHaveLength(6);

    // Switching meeting resets active filters cleanly
    await act(async () => {
      clickNode(container.querySelector('[data-testid="redaction-kind-filter-email"]'));
    });
    expect(container.querySelectorAll('[data-testid="redaction-candidate"]')).toHaveLength(1);
    await render(
      <StatefulRedactionHarness
        data={{
          ...data1,
          meetingId: MEETING_2,
        }}
      />,
    );
    expect(container.querySelectorAll('[data-testid="redaction-candidate"]')).toHaveLength(6);
  });

  it('announces REDACTION_SELECTIONS_MAX cap feedback in aria-live status when Select all exceeds 500 candidates', async () => {
    const manyCandidates: RedactionCandidate[] = Array.from({ length: REDACTION_SELECTIONS_MAX + 3 }, (_, idx) =>
      makeCandidate({
        surface: 'meeting_note.body',
        targetId: NOTE_1,
        kind: 'phone',
        startPos: idx * 20 + 1,
        endPos: idx * 20 + 13,
        matchText: '0900 000 000',
        startSeconds: null,
      }),
    );

    function CapHarness() {
      const [selected, setSelected] = useState<Set<string>>(() => new Set());
      return (
        <RedactionReviewContent
          data={{ meetingId: MEETING_1, titleEditable: true, candidates: manyCandidates, truncated: false }}
          isLoading={false}
          queryError={null}
          sources={{}}
          selectedKeys={selected}
          onToggleKey={(key, checked) => setSelected((prev) => toggleCandidateSelection(prev, key, checked))}
          onSelectAll={() => setSelected(new Set(manyCandidates.slice(0, REDACTION_SELECTIONS_MAX).map(candidateKey)))}
          onClearAll={() => setSelected(new Set())}
          onSelectKeys={(keys) => setSelected((prev) => selectFilteredRedactionKeys(prev, keys, REDACTION_SELECTIONS_MAX).selected)}
          onClearKeys={(keys) => setSelected((prev) => clearFilteredRedactionKeys(prev, keys).selected)}
          onRescan={() => undefined}
          onConfirm={() => undefined}
          onCancel={() => undefined}
          onReload={() => undefined}
          isSubmitting={false}
          submitError={null}
        />
      );
    }

    const { container, render } = mount(<CapHarness />, 'en');
    await render();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="redaction-select-all"]'));
    });

    expect(container.querySelector('[data-testid="redaction-selected-count"]')?.textContent).toContain(`${REDACTION_SELECTIONS_MAX} of ${REDACTION_SELECTIONS_MAX + 3}`);
    const status = container.querySelector('[data-testid="redaction-selection-status"]');
    expect(status?.getAttribute('role')).toBe('status');
    expect(status?.getAttribute('aria-live')).toBe('polite');
    expect(status?.textContent).toContain('500');
    expect(status?.textContent).toContain('3');
  });

  it('supports WordFixList inline highlighted preview, Select all/Clear all, > 5 line filter + reset, and scoped Ctrl/Cmd+Enter', async () => {
    const sixSegments = Array.from({ length: 6 }, (_, idx) =>
      makeSegment(
        `s${idx + 1}`,
        (idx + 1) * 10,
        idx === 4 ? 'Chị Thảo' : `Người nói ${idx + 1}`,
        idx === 4 ? 'Crôp xác nhận Crôp giao hàng' : `Dòng ${idx + 1} nhắc tới Crôp hôm nay`,
      ),
    );
    const sixMatches = sixSegments.map((seg, idx) => ({ segmentId: seg.id, occurrences: idx === 4 ? 2 : 1 }));
    const onApply = vi.fn();

    function StatefulWordFixHarness({ initialUnticked, busy = false }: { initialUnticked: string[]; busy?: boolean }) {
      const [unticked, setUnticked] = useState<ReadonlySet<string>>(() => new Set(initialUnticked));
      return (
        <WordFixList
          from="Crôp"
          to="Ludy"
          segments={sixSegments}
          matches={sixMatches}
          capped={false}
          unticked={unticked}
          busy={busy}
          error={null}
          onToggle={(id, ticked) =>
            setUnticked((prev) => applyWordFixBulkSelection(prev, [id], ticked))
          }
          onToggleMany={(ids, ticked) =>
            setUnticked((prev) => applyWordFixBulkSelection(prev, ids, ticked))
          }
          onApply={onApply}
          onSkip={() => undefined}
        />
      );
    }

    // Start all unticked (like Vy look-alike suggestions)
    const { container, render } = mount(
      <StatefulWordFixHarness initialUnticked={sixMatches.map((m) => m.segmentId)} />,
      'vi',
    );
    await render();

    // Inline highlighted preview shows <mark>Crôp</mark> -> <strong>Ludy</strong>
    const previews = container.querySelectorAll('[data-testid="word-fix-match-preview"]');
    expect(previews).toHaveLength(7);
    expect(previews[0]?.textContent).toBe('Crôp -> Ludy');

    // Summary shows 0/6 lines · 0/7 matches
    expect(container.querySelector('[data-testid="word-fix-summary"]')?.textContent).toBe('0/6 dòng · 0/7 lượt khớp');

    // Ctrl+Enter does NOT fire when 0 lines selected
    const section = container.querySelector('[data-testid="word-fix"]')!;
    await act(async () => {
      section.dispatchEvent({ type: 'keydown', key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true });
    });
    expect(onApply).toHaveBeenCalledTimes(0);

    // Filter is shown because 6 > 5; diacritic-insensitive search narrows to 1 line ("chi thao" -> "Chị Thảo")
    const filterInput = container.querySelector('[data-testid="word-fix-filter"]')!;
    expect(filterInput).not.toBeNull();
    expect(filterInput.className).toContain('max-md:min-h-11');
    await act(async () => {
      setFieldValue(filterInput, 'chi thao');
    });
    expect(container.querySelectorAll('[data-testid="word-fix-line"]')).toHaveLength(1);

    // Select all ticks the visible filtered line (1/6 lines · 2/7 matches)
    await act(async () => {
      clickNode(container.querySelector('[data-testid="word-fix-select-all"]'));
    });
    expect(container.querySelector('[data-testid="word-fix-summary"]')?.textContent).toBe('1/6 dòng · 2/7 lượt khớp');

    // Empty-filter state + 1-click Reset restores all 6 lines
    await act(async () => {
      setFieldValue(filterInput, 'khong thay gi');
    });
    expect(container.querySelector('[data-testid="word-fix-filter-empty"]')).not.toBeNull();
    await act(async () => {
      clickNode(container.querySelector('[data-testid="word-fix-filter-reset"]'));
    });
    expect(container.querySelectorAll('[data-testid="word-fix-line"]')).toHaveLength(6);

    // Select all selects all 6 lines (6/6 · 7/7) and Cmd+Enter applies
    await act(async () => {
      clickNode(container.querySelector('[data-testid="word-fix-select-all"]'));
    });
    expect(container.querySelector('[data-testid="word-fix-summary"]')?.textContent).toBe('6/6 dòng · 7/7 lượt khớp');

    await act(async () => {
      section.dispatchEvent({ type: 'keydown', key: 'Enter', metaKey: true, bubbles: true, cancelable: true });
    });
    expect(onApply).toHaveBeenCalledTimes(1);

    // Key repeat and button-focused Ctrl+Enter do not double-trigger apply
    await act(async () => {
      section.dispatchEvent({ type: 'keydown', key: 'Enter', metaKey: true, repeat: true, bubbles: true, cancelable: true });
      container.querySelector('[data-testid="word-fix-clear-all"]')!.dispatchEvent({
        type: 'keydown',
        key: 'Enter',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(onApply).toHaveBeenCalledTimes(1);

    // Busy disables Ctrl+Enter
    await render(<StatefulWordFixHarness initialUnticked={[]} busy />);
    await act(async () => {
      container.querySelector('[data-testid="word-fix"]')!.dispatchEvent({
        type: 'keydown',
        key: 'Enter',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
    });
    expect(onApply).toHaveBeenCalledTimes(1);

    // <= 5 lines hides the quick-filter input
    await render(
      <WordFixList
        from="Crôp"
        to="Ludy"
        segments={sixSegments.slice(0, 5)}
        matches={sixMatches.slice(0, 5)}
        capped={false}
        unticked={new Set()}
        busy={false}
        error={null}
        onToggle={() => undefined}
        onApply={onApply}
        onSkip={() => undefined}
      />,
    );
    expect(container.querySelector('[data-testid="word-fix-filter"]')).toBeNull();
  });

  it('renders TranscriptExport TXT/SRT/DOCX format hints, >= 44px targets, audited download RPC, and aria-live completion status', async () => {
    state.downloadImpl = async ({ format }) => ({
      filename: `bien-ban.${format}`,
      mimeType: format === 'srt' ? 'application/x-subrip; charset=utf-8' : 'text/plain; charset=utf-8',
      contentBase64: Buffer.from('1\n00:00:00,000 --> 00:00:05,000\nXin chao\n', 'utf8').toString('base64'),
    });

    const { container, render } = mount(<TranscriptExport meetingId={MEETING_1} />, 'vi');
    await render();

    const hints = container.querySelector('[data-testid="transcript-export-hints"]');
    expect(hints?.textContent).toContain('TXT:');
    expect(hints?.textContent).toContain('SRT:');
    expect(hints?.textContent).toContain('DOCX:');

    const srtBtn = container.querySelector('[data-testid="transcript-export-srt"]');
    expect(srtBtn?.className).toContain('max-md:min-h-11');

    const status = container.querySelector('[data-testid="transcript-export-status"]');
    expect(status?.getAttribute('role')).toBe('status');
    expect(status?.getAttribute('aria-live')).toBe('polite');
    expect(status?.textContent).toBe('');

    await act(async () => {
      clickNode(srtBtn);
      await flushMicrotasks();
    });

    expect(state.downloadCalls).toEqual([{ meetingId: MEETING_1, format: 'srt' }]);
    expect(state.savedFiles).toHaveLength(1);
    expect(state.savedFiles[0]?.filename).toBe('bien-ban.srt');
    expect(status?.textContent).toContain('Phụ đề (.srt)');
    expect(status?.textContent).toContain('bien-ban.srt');

    // Switching meeting clears previous download announcement
    await render(<TranscriptExport meetingId={MEETING_2} />);
    expect(container.querySelector('[data-testid="transcript-export-status"]')?.textContent).toBe('');

    // Stale download error from MEETING_2 never leaks onto MEETING_1 after switching meetings
    let rejectDownload: ((err: Error) => void) | null = null;
    state.downloadImpl = () =>
      new Promise((_resolve, reject) => {
        rejectDownload = reject;
      });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="transcript-export-txt"]'));
      await flushMicrotasks();
    });
    await render(<TranscriptExport meetingId={MEETING_1} />);
    expect(container.querySelector('[data-testid="transcript-export-txt"]')?.hasAttribute('disabled')).toBe(false);
    await act(async () => {
      rejectDownload?.(new Error('network boom'));
      await flushMicrotasks();
    });
    expect(container.textContent).not.toContain('network boom');
  });
});
