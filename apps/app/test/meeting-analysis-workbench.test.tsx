// SPDX-License-Identifier: AGPL-3.0-only
// Unit, mounted DOM, accessibility, and VI/EN parity tests for the Meeting Detail Post-Meeting AI Analysis Workbench (#9841):
// Commitments, Open Points (including atomic bulk carry-to-notes with basedOn optimistic concurrency & notesFull/partial cap),
// Agenda Adherence (coverage summary strip, filters, full report + uncovered-only next-agenda copy), and Sales Call Insights
// (section filter pills, counts, Sales Brief plain-text copy). Preserves recorder-only and AI-off visibility gates.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AdherenceAgenda,
  AdherenceAnswer,
  AdherenceStatus,
  CommitmentsAnswer,
  OpenPointsAnswer,
  SalesInsightAnswer,
  SalesInsightStatus,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { clock } from '../src/components/meeting-transcript.tsx';
import {
  copyAnalysisText,
  filterAdherenceItems,
  filterCommitments,
  filterOpenPoints,
  filterSalesInsightSections,
  formatAdherenceReportPlainText,
  formatCommitmentsPlainText,
  formatOpenPointsPlainText,
  formatSalesBriefPlainText,
  formatUncoveredAgendaPlainText,
  openPointKey,
  planCarryAllOpenPoints,
  summarizeAdherence,
  summarizeCommitments,
  summarizeOpenPoints,
  summarizeSalesInsight,
} from '../src/lib/meeting-analysis-workbench.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000009841';
const DEAL_ID = '10000000-0000-4000-8000-000000009841';
const LINE_1 = '20000000-0000-4000-8000-000000009841';
const LINE_2 = '20000000-0000-4000-8000-000000009842';
const LINE_3 = '20000000-0000-4000-8000-000000009843';
const LINE_4 = '20000000-0000-4000-8000-000000009844';
const RAW_UUID = '99999999-8888-4777-8666-555555555555';

const rpcState = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  notesGet: vi.fn(async (_input: { meetingId: string }) => ({ body: '', updatedAt: '2026-12-18T00:00:00.000Z' })),
  notesSave: vi.fn(async (input: { meetingId: string; body: string; basedOn: string | null }) => ({
    body: input.body,
    updatedAt: '2026-12-18T00:01:00.000Z',
  })),
  invalidatedKeys: [] as unknown[],
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcState.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const origInvalidate = rpcState.client.invalidateQueries.bind(rpcState.client);
  rpcState.client.invalidateQueries = ((filters?: { queryKey?: unknown }) => {
    rpcState.invalidatedKeys.push(filters?.queryKey);
    return origInvalidate(filters as never);
  }) as typeof rpcState.client.invalidateQueries;

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: () => {
              const cached = rpcState.client.getQueryData(path);
              if (cached !== undefined) return Promise.resolve(cached);
              return Promise.reject(new Error(`not fetched: ${path.join('.')}`));
            },
          });
        }
        if (prop === 'key') return () => path;
        if (prop === 'call') {
          const route = path.join('.');
          if (route === 'meetings.results.notesGet') return rpcState.notesGet;
          if (route === 'meetings.results.notesSave') return rpcState.notesSave;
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

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    aiAmount: (v: string) => v,
    number: (n: number) => String(n),
  }),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingCommitments, CommitmentsResult } = await import('../src/components/meeting-commitments.tsx');
const { MeetingOpenPoints, OpenPointsResult } = await import('../src/components/meeting-open-points.tsx');
const { MeetingAdherence, AdherenceResult } = await import('../src/components/meeting-adherence.tsx');
const { MeetingSalesInsight, SalesInsightResult } = await import('../src/components/meeting-sales-insight.tsx');

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

const COMMITMENTS_ANSWER: CommitmentsAnswer = {
  state: 'listed',
  errorCode: null,
  dropped: 0,
  speakers: [
    {
      label: 'Lan',
      lines: [
        { kind: 'decision', text: 'Giữ nguyên gói giá quý 4.', seconds: 65 },
        { kind: 'commitment', text: `Gửi bảng giá mới ${RAW_UUID}\u202E`, seconds: 125 },
      ],
    },
    {
      label: 'Nam',
      lines: [{ kind: 'commitment', text: 'Chốt lịch giao hàng với kho.', seconds: 3725 }],
    },
  ],
};

const OPEN_POINTS_ANSWER: OpenPointsAnswer = {
  state: 'listed',
  errorCode: null,
  dropped: 0,
  questions: [
    { text: 'Ai phụ trách nghiệm thu đợt 2?', seconds: 20 },
    { text: `Bao giờ chốt hợp đồng ${RAW_UUID}?`, seconds: 195 },
  ],
  decisions: [{ text: 'Có hỗ trợ trả góp 3 đợt hay không.', seconds: 3725 }],
};

const ADHERENCE_ANSWER: AdherenceAnswer = {
  state: 'checked',
  errorCode: null,
  reason: null,
  dropped: 1,
  items: [
    {
      n: 1,
      text: 'Chốt tiến độ bàn giao đợt 1',
      source: 'open_item',
      covered: true,
      cites: [{ n: 3, startSeconds: 125, text: 'Đợt 1 bàn giao ngày thứ Sáu.' }],
    },
    {
      n: 2,
      text: `Chốt giá gói bảo trì năm ${RAW_UUID}`,
      source: 'typed',
      covered: false,
      cites: [],
    },
    {
      n: 3,
      text: 'Thống nhất đầu mối hỗ trợ kỹ thuật',
      source: 'typed',
      covered: false,
      cites: [],
    },
  ],
};

const SALES_INSIGHT_ANSWER: SalesInsightAnswer = {
  state: 'ready',
  errorCode: null,
  deal: { id: DEAL_ID, title: 'Gói phần mềm kế toán SME', stage: 'Báo giá' },
  customerTalkShare: {
    customerPercent: 64,
    internalPercent: 36,
    customerSeconds: 192,
    totalSeconds: 300,
    customerSpeakers: ['Anh Minh'],
  },
  needs: [
    {
      text: 'Cần xuất hóa đơn điện tử ngay trên điện thoại.',
      citations: [{ lineId: LINE_1, seconds: 30, speakerLabel: 'Anh Minh' }],
    },
  ],
  concerns: [
    {
      text: `Lo ngại thời gian chuyển dữ liệu cũ ${RAW_UUID}\u202E.`,
      citations: [{ lineId: LINE_2, seconds: 95, speakerLabel: 'Anh Minh' }],
    },
  ],
  buyingSignals: [
    {
      text: 'Muốn triển khai trước kỳ quyết toán tháng 12.',
      citations: [{ lineId: LINE_3, seconds: 180, speakerLabel: 'Anh Minh' }],
    },
  ],
  nextSteps: [
    {
      text: 'Gửi bản dùng thử và báo giá 2 gói.',
      owner: 'Lan',
      citations: [{ lineId: LINE_4, seconds: 3725, speakerLabel: 'Lan' }],
    },
  ],
  dropped: 0,
};

describe('meeting-analysis-workbench pure helpers (#9841)', () => {
  it('summarizes, filters, and formats Commitments as clean plain text with [mm:ss] timestamps', () => {
    const counts = summarizeCommitments(COMMITMENTS_ANSWER.speakers);
    expect(counts).toEqual({
      all: 3,
      action: 2,
      decision: 1,
      speakers: [
        { label: 'Lan', count: 2 },
        { label: 'Nam', count: 1 },
      ],
    });

    expect(filterCommitments(COMMITMENTS_ANSWER.speakers, 'action', null)).toHaveLength(2);
    expect(filterCommitments(COMMITMENTS_ANSWER.speakers, 'decision', null)).toEqual([
      { label: 'Lan', lines: [{ kind: 'decision', text: 'Giữ nguyên gói giá quý 4.', seconds: 65 }] },
    ]);
    expect(filterCommitments(COMMITMENTS_ANSWER.speakers, 'decision', 'Nam')).toEqual([]);

    const text = formatCommitmentsPlainText(COMMITMENTS_ANSWER.speakers, clock, {
      title: 'Ai cam kết làm gì',
      commitment: 'Sẽ làm',
      decision: 'Đã quyết',
    });
    expect(text).toContain('Ai cam kết làm gì');
    expect(text).toContain('Lan');
    expect(text).toContain('- [Đã quyết] Giữ nguyên gói giá quý 4. [1:05]');
    expect(text).toContain('- [Sẽ làm] Gửi bảng giá mới [2:05]');
    expect(text).toContain('- [Sẽ làm] Chốt lịch giao hàng với kho. [1:02:05]');
    expect(text).not.toContain(RAW_UUID);
    expect(text).not.toContain('\u202E');
    expect(formatCommitmentsPlainText([], clock, { title: 'T', commitment: 'A', decision: 'D' })).toBe('');
  });

  it('summarizes, filters, formats Open Points and plans atomic bulk carry with dedup and cap stop', () => {
    expect(summarizeOpenPoints(OPEN_POINTS_ANSWER)).toEqual({ all: 3, question: 2, decision: 1 });

    const onlyDecisions = filterOpenPoints(OPEN_POINTS_ANSWER, 'decision');
    expect(onlyDecisions.questions).toEqual([]);
    expect(onlyDecisions.decisions).toHaveLength(1);
    expect(onlyDecisions.decisions[0]?.key).toBe(openPointKey('decision', 0));

    const allFiltered = filterOpenPoints(OPEN_POINTS_ANSWER, 'all');
    const plain = formatOpenPointsPlainText(allFiltered, clock, {
      title: 'Còn bỏ ngỏ',
      questions: 'Câu hỏi chưa thấy trả lời',
      decisions: 'Việc nêu ra nhưng chưa quyết',
    });
    expect(plain).toContain('- Ai phụ trách nghiệm thu đợt 2? [0:20]');
    expect(plain).toContain('- Có hỗ trợ trả góp 3 đợt hay không. [1:02:05]');
    expect(plain).not.toContain(RAW_UUID);

    const allEntries = [...allFiltered.questions, ...allFiltered.decisions];
    const existingLine = '- Not answered: Ai phụ trách nghiệm thu đợt 2? (0:20)';
    const fullPlan = planCarryAllOpenPoints(
      `Ghi chú đầu\n${existingLine}`,
      allEntries,
      (kind, text) => (kind === 'question' ? `Not answered: ${text}` : `Not decided: ${text}`),
      clock,
    );
    expect(fullPlan.hitLimit).toBe(false);
    expect(fullPlan.alreadyPresentKeys).toEqual(['question:0']);
    expect(fullPlan.addedKeys).toEqual(['question:1', 'decision:0']);
    expect(fullPlan.skippedKeys).toEqual([]);
    expect(fullPlan.nextBody).toContain('- Not answered: Bao giờ chốt hợp đồng ? (3:15)');
    expect(fullPlan.nextBody).toContain('- Not decided: Có hỗ trợ trả góp 3 đợt hay không. (1:02:05)');
    expect(fullPlan.nextBody).not.toContain(RAW_UUID);

    // Partial cap: only the first uncarried line fits before max is hit.
    const partialPlan = planCarryAllOpenPoints(
      '',
      allEntries,
      (kind, text) => (kind === 'question' ? `Not answered: ${text}` : `Not decided: ${text}`),
      clock,
      65,
    );
    expect(partialPlan.hitLimit).toBe(true);
    expect(partialPlan.addedKeys).toEqual(['question:0']);
    expect(partialPlan.skippedKeys).toEqual(['question:1', 'decision:0']);
    expect(Array.from(partialPlan.nextBody).length).toBeLessThanOrEqual(65);
  });

  it('summarizes, filters, and formats Agenda Adherence full report and uncovered-only next agenda', () => {
    expect(summarizeAdherence(ADHERENCE_ANSWER.items)).toEqual({ total: 3, covered: 1, notHeard: 2 });
    expect(filterAdherenceItems(ADHERENCE_ANSWER.items, 'covered')).toHaveLength(1);
    expect(filterAdherenceItems(ADHERENCE_ANSWER.items, 'notHeard')).toHaveLength(2);

    const report = formatAdherenceReportPlainText(ADHERENCE_ANSWER.items, clock, {
      title: 'Cuộc họp đã bàn đủ chưa?',
      summary: 'Tổng hợp đối chiếu: 1 mục đã được bàn trong tổng số 3 mục (2 chưa nghe thấy)',
      covered: 'Đã bàn',
      notHeard: 'Chưa nghe thấy',
    });
    expect(report).toContain('- [Đã bàn] Chốt tiến độ bàn giao đợt 1');
    expect(report).toContain('  - [2:05] Đợt 1 bàn giao ngày thứ Sáu.');
    expect(report).toContain('- [Chưa nghe thấy] Chốt giá gói bảo trì năm');
    expect(report).not.toContain(RAW_UUID);

    const uncovered = formatUncoveredAgendaPlainText(ADHERENCE_ANSWER.items, {
      title: 'Các mục chưa bàn (cho chương trình buổi họp sau)',
    });
    expect(uncovered).toContain('- [ ] Chốt giá gói bảo trì năm');
    expect(uncovered).toContain('- [ ] Thống nhất đầu mối hỗ trợ kỹ thuật');
    expect(uncovered).not.toContain('Chốt tiến độ bàn giao đợt 1');
    expect(uncovered).not.toContain(RAW_UUID);

    const noneUncovered = formatUncoveredAgendaPlainText(
      ADHERENCE_ANSWER.items.filter((i) => i.covered),
      { title: 'Next' },
    );
    expect(noneUncovered).toBe('');
  });

  it('summarizes, filters, and formats Sales Call Insights brief with deal, talk share, owners, and timestamps', () => {
    expect(summarizeSalesInsight(SALES_INSIGHT_ANSWER)).toEqual({
      all: 4,
      needs: 1,
      concerns: 1,
      buyingSignals: 1,
      nextSteps: 1,
    });
    const onlyNextSteps = filterSalesInsightSections(SALES_INSIGHT_ANSWER, 'nextSteps');
    expect(onlyNextSteps.needs).toEqual([]);
    expect(onlyNextSteps.concerns).toEqual([]);
    expect(onlyNextSteps.buyingSignals).toEqual([]);
    expect(onlyNextSteps.nextSteps).toHaveLength(1);

    const brief = formatSalesBriefPlainText(SALES_INSIGHT_ANSWER, 'all', clock, {
      title: 'Nhận định cuộc gọi bán hàng',
      dealLine: (dealTitle, stage) => `Cơ hội: ${dealTitle} (${stage})`,
      stageFallback: 'Đang mở',
      talkShareMapped: (customer, internal) => `Tỷ lệ thời gian nói: Khách hàng ${customer}%, Nội bộ ${internal}%.`,
      talkShareSpeakers: (speakers, duration, total) => `Phía khách (${speakers}): ${duration} trên tổng ${total}.`,
      talkShareUnmapped: 'Chưa tính được tỷ lệ nói.',
      sections: {
        needs: 'Nhu cầu của khách',
        concerns: 'Băn khoăn và phản đối của khách',
        buyingSignals: 'Tín hiệu mua hàng',
        nextSteps: 'Bước tiếp theo đã thống nhất',
      },
      ownerLabel: (owner) => `Phụ trách: ${owner}`,
    });
    expect(brief).toContain('Cơ hội: Gói phần mềm kế toán SME (Báo giá)');
    expect(brief).toContain('Khách hàng 64%, Nội bộ 36%');
    expect(brief).toContain('Phía khách (Anh Minh): 3:12 trên tổng 5:00.');
    expect(brief).toContain('- Cần xuất hóa đơn điện tử ngay trên điện thoại. [0:30]');
    expect(brief).toContain('- Gửi bản dùng thử và báo giá 2 gói. (Phụ trách: Lan) [1:02:05]');
    expect(brief).not.toContain(RAW_UUID);
    expect(brief).not.toContain('\u202E');
  });

  it('copyAnalysisText rejects empty text and falls back to execCommand when clipboard writeText fails', async () => {
    expect(await copyAnalysisText('   ')).toBe(false);

    const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const origDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
    try {
      const writeText = vi.fn().mockRejectedValue(new Error('denied'));
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText } } });
      const execCommand = vi.fn().mockReturnValue(true);
      const removed: unknown[] = [];
      const fakeArea = {
        value: '',
        style: {} as Record<string, string>,
        setAttribute: vi.fn(),
        focus: vi.fn(),
        select: vi.fn(),
      };
      Object.defineProperty(globalThis, 'document', {
        configurable: true,
        value: {
          createElement: () => fakeArea,
          body: { appendChild: vi.fn(), removeChild: (el: unknown) => removed.push(el) },
          execCommand,
        },
      });
      const ok = await copyAnalysisText('Plain text copy');
      expect(ok).toBe(true);
      expect(writeText).toHaveBeenCalledWith('Plain text copy');
      expect(execCommand).toHaveBeenCalledWith('copy');
      expect(fakeArea.value).toBe('Plain text copy');
      expect(removed).toEqual([fakeArea]);
    } finally {
      if (origNav) Object.defineProperty(globalThis, 'navigator', origNav);
      else Reflect.deleteProperty(globalThis, 'navigator');
      if (origDoc) Object.defineProperty(globalThis, 'document', origDoc);
      else Reflect.deleteProperty(globalThis, 'document');
    }
  });
});

describe('Post-Meeting Analysis Workbench mounted DOM, bulk carry & a11y flows (#9841)', () => {
  const domHarness = createScopedDomHarness(() => {
    rpcState.client.clear();
    rpcState.notesGet.mockReset();
    rpcState.notesSave.mockReset();
    rpcState.invalidatedKeys.length = 0;
  });

  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    vi.useRealTimers();
    rpcState.notesGet.mockResolvedValue({ body: '', updatedAt: '2026-12-18T00:00:00.000Z' });
    rpcState.notesSave.mockImplementation(async (input) => ({
      body: input.body,
      updatedAt: '2026-12-18T00:01:00.000Z',
    }));
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    vi.useRealTimers();
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
  });

  function stubClipboard(writeText: (text: string) => Promise<void>) {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });
  }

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
            <QueryClientProvider client={rpcState.client}>
              <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
                {nextNode}
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
      },
    };
  }

  it('Commitments: filters by kind and speaker, copies filtered plain text with polite status, and keeps jump focus-visible ring', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    stubClipboard(writeText);

    const { container, render } = mount(
      <CommitmentsResult answer={COMMITMENTS_ANSWER} onJump={() => undefined} />,
      'vi',
    );
    await render();

    expect(container.querySelector('[data-testid="commitments-summary"]')?.textContent).toContain('3');
    const actionBtn = container.querySelector('[data-commitments-filter="action"]');
    const decisionBtn = container.querySelector('[data-commitments-filter="decision"]');
    const namBtn = container.querySelector('[data-commitments-speaker="Nam"]');
    const copyBtn = container.querySelector('[data-commitments-copy="true"]');
    const jumpBtn = container.querySelector('[data-testid="commitments-jump"]');

    expect(actionBtn?.getAttribute('aria-pressed')).toBe('false');
    expect(actionBtn?.className).toContain('max-md:min-h-11');
    expect(jumpBtn?.className).toContain('focus-visible:ring-2');

    await act(async () => {
      clickNode(decisionBtn);
    });
    expect(decisionBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('[data-testid="commitments-line"]')).toHaveLength(1);

    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = (writeText.mock.calls[0] as unknown as [string])[0];
    expect(copied).toContain('Giữ nguyên gói giá quý 4. [1:05]');
    expect(copied).not.toContain('Chốt lịch giao hàng');
    const status = container.querySelector('[data-testid="commitments-copy-status"]');
    expect(status?.getAttribute('role')).toBe('status');
    expect(status?.getAttribute('aria-live')).toBe('polite');
    expect(status?.textContent).toBe(viMessages.meetings.commitments.workbench.copied);

    // Filter to Nam + decision -> empty filter state.
    await act(async () => {
      clickNode(namBtn);
    });
    expect(container.querySelector('[data-testid="commitments-empty-filter"]')).not.toBeNull();
  });

  it('Open Points: filters by kind, copies plain text, and executes atomic Carry All with basedOn + per-item sync + invalidation', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    stubClipboard(writeText);
    rpcState.notesGet.mockResolvedValueOnce({
      body: 'Ghi chú trước đó',
      updatedAt: '2026-12-18T08:00:00.000Z',
    });

    const { container, render } = mount(
      <OpenPointsResult answer={OPEN_POINTS_ANSWER} meetingId={MEETING_ID} onJump={() => undefined} />,
      'en',
    );
    await render();

    const questionBtn = container.querySelector('[data-open-points-filter="question"]');
    const allBtn = container.querySelector('[data-open-points-filter="all"]');
    const copyBtn = container.querySelector('[data-open-points-copy="true"]');
    const carryAllBtn = container.querySelector('[data-open-points-carry-all="true"]');

    expect(allBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(questionBtn?.className).toContain('max-md:min-h-11');
    expect(container.querySelectorAll('[data-testid="open-points-carry"]')).toHaveLength(3);

    // Filter to Questions only and copy.
    await act(async () => {
      clickNode(questionBtn);
    });
    expect(container.querySelectorAll('[data-testid="open-points-line"]')).toHaveLength(2);
    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect((writeText.mock.calls[0] as unknown as [string])[0]).not.toContain('trả góp 3 đợt');

    // Switch back to All and bulk Carry All in one atomic notesSave.
    await act(async () => {
      clickNode(allBtn);
    });
    await act(async () => {
      clickNode(carryAllBtn);
      await flushMicrotasks();
    });

    expect(rpcState.notesGet).toHaveBeenCalledTimes(1);
    expect(rpcState.notesSave).toHaveBeenCalledTimes(1);
    expect(rpcState.notesSave).toHaveBeenCalledWith({
      meetingId: MEETING_ID,
      basedOn: '2026-12-18T08:00:00.000Z',
      body: expect.stringContaining('Ghi chú trước đó\n- Not answered: Ai phụ trách nghiệm thu đợt 2? (0:20)'),
    });
    expect(rpcState.invalidatedKeys).toContainEqual(['meetings', 'results', 'notesGet']);
    // All 3 per-item carry buttons are now synced to carried!
    expect(container.querySelectorAll('[data-testid="open-points-carry"]')).toHaveLength(0);
    expect(container.querySelector('[data-testid="open-points-workbench-status"]')?.textContent).toContain(
      'Added 3 items to your notes.',
    );
  });

  it('Open Points: stops cleanly on notesFull without calling notesSave and surfaces stale/error cleanly', async () => {
    rpcState.notesGet.mockResolvedValueOnce({
      body: 'x'.repeat(5995),
      updatedAt: '2026-12-18T08:00:00.000Z',
    });

    const { container, render } = mount(
      <OpenPointsResult answer={OPEN_POINTS_ANSWER} meetingId={MEETING_ID} onJump={() => undefined} />,
      'en',
    );
    await render();

    await act(async () => {
      clickNode(container.querySelector('[data-open-points-carry-all="true"]'));
      await flushMicrotasks();
    });

    expect(rpcState.notesSave).not.toHaveBeenCalled();
    expect(container.textContent).toContain(en.meetings.openPoints.notesFull);
    expect(container.querySelectorAll('[data-testid="open-points-carry"]')).toHaveLength(3);

    // Retry when notes have space, but server rejects with stale conflict -> items stay uncarried.
    rpcState.notesGet.mockResolvedValueOnce({ body: '', updatedAt: '2026-12-18T08:02:00.000Z' });
    rpcState.notesSave.mockRejectedValueOnce(new Error('NOTES_STALE'));

    await act(async () => {
      clickNode(container.querySelector('[data-open-points-carry-all="true"]'));
      await flushMicrotasks();
    });

    expect(container.textContent).toContain('NOTES_STALE');
    expect(container.querySelectorAll('[data-testid="open-points-carry"]')).toHaveLength(3);
  });

  it('Agenda Adherence: renders coverage summary without score/percentage regex violation, filters, and copies full report or uncovered-only next agenda', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    stubClipboard(writeText);

    // Static HTML check matching existing meeting-adherence.test.tsx no-score invariant.
    const staticVi = renderToStaticMarkup(
      <QueryClientProvider client={rpcState.client}>
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi') as never}>
          <AdherenceResult answer={ADHERENCE_ANSWER} onJump={() => undefined} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(staticVi).not.toMatch(/\d+\s?%|\b\d+\s?\/\s?\d+\b|đã bàn\s*:?\s*\d/iu);

    const { container, render } = mount(
      <AdherenceResult answer={ADHERENCE_ANSWER} onJump={() => undefined} />,
      'vi',
    );
    await render();

    expect(container.querySelector('[data-testid="adherence-coverage-summary"]')?.textContent).toContain(
      '1 mục đã được bàn trong tổng số 3 mục (2 chưa nghe thấy)',
    );
    const notHeardBtn = container.querySelector('[data-testid="adherence-filter-notHeard"]');
    const copyReportBtn = container.querySelector('[data-testid="adherence-copy-report"]');
    const copyUncoveredBtn = container.querySelector('[data-testid="adherence-copy-uncovered"]');

    expect(notHeardBtn?.className).toContain('max-md:min-h-11');

    await act(async () => {
      clickNode(notHeardBtn);
    });
    expect(notHeardBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('[data-testid="adherence-item"]')).toHaveLength(2);

    await act(async () => {
      clickNode(copyUncoveredBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const uncoveredText = (writeText.mock.calls[0] as unknown as [string])[0];
    expect(uncoveredText).toContain('- [ ] Chốt giá gói bảo trì năm');
    expect(uncoveredText).toContain('- [ ] Thống nhất đầu mối hỗ trợ kỹ thuật');
    expect(uncoveredText).not.toContain('Chốt tiến độ bàn giao đợt 1');
    expect(container.querySelector('[data-testid="adherence-copy-status"]')?.textContent).toBe(
      viMessages.meetings.adherence.workbench.copiedUncovered,
    );

    await act(async () => {
      clickNode(copyReportBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[data-testid="adherence-copy-status"]')?.textContent).toBe(
      viMessages.meetings.adherence.workbench.copiedReport,
    );
  });

  it('Sales Call Insights: filters by section with counts and copies plain-text Sales Brief with fallback failure feedback', async () => {
    const writeText = vi
      .fn<(text: string) => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('denied'));
    stubClipboard(writeText);

    const { container, render } = mount(
      <SalesInsightResult answer={SALES_INSIGHT_ANSWER} onJump={() => undefined} />,
      'en',
    );
    await render();

    const nextStepsBtn = container.querySelector('[data-testid="sales-insight-filter-nextSteps"]');
    const copyBriefBtn = container.querySelector('[data-testid="sales-insight-copy-brief"]');
    expect(nextStepsBtn?.className).toContain('max-md:min-h-11');
    expect(nextStepsBtn?.textContent).toContain('1');

    await act(async () => {
      clickNode(nextStepsBtn);
    });
    expect(nextStepsBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="sales-insight-needs"]')).toBeNull();
    expect(container.querySelector('[data-testid="sales-insight-nextSteps"]')).not.toBeNull();

    await act(async () => {
      clickNode(copyBriefBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const brief = (writeText.mock.calls[0] as unknown as [string])[0];
    expect(brief).toContain('Deal: Gói phần mềm kế toán SME (Báo giá)');
    expect(brief).toContain('Owner: Lan');
    expect(brief).not.toContain('Cần xuất hóa đơn điện tử');
    expect(container.querySelector('[data-testid="sales-insight-copy-status"]')?.textContent).toBe(
      en.meetings.salesInsight.workbench.copied,
    );

    // Second copy fails (clipboard denied and fake-dom has no execCommand): shows polite copyFailed status.
    await act(async () => {
      clickNode(copyBriefBtn);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="sales-insight-copy-status"]')?.textContent).toBe(
      en.meetings.salesInsight.workbench.copyFailed,
    );
  });

  it('preserves recorder-only and AI-off visibility gates on all 4 cards', () => {
    const renderStatic = (node: ReactNode) =>
      renderToStaticMarkup(
        <QueryClientProvider client={rpcState.client}>
          <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi') as never}>
            {node}
          </IntlProvider>
        </QueryClientProvider>,
      );

    rpcState.client.clear();
    rpcState.client.setQueryData(['meetings', 'commitments', 'status'], { meetingId: MEETING_ID, enabled: false, reason: 'off' });
    expect(renderStatic(<MeetingCommitments meetingId={MEETING_ID} isRecorder hasTranscript onJump={() => undefined} />)).toBe('');
    rpcState.client.setQueryData(['meetings', 'commitments', 'status'], { meetingId: MEETING_ID, enabled: true, reason: null });
    expect(renderStatic(<MeetingCommitments meetingId={MEETING_ID} isRecorder={false} hasTranscript onJump={() => undefined} />)).toBe('');

    rpcState.client.setQueryData(['meetings', 'openPoints', 'status'], { meetingId: MEETING_ID, enabled: false, reason: 'off' });
    expect(renderStatic(<MeetingOpenPoints meetingId={MEETING_ID} isRecorder hasTranscript onJump={() => undefined} />)).toBe('');
    rpcState.client.setQueryData(['meetings', 'openPoints', 'status'], { meetingId: MEETING_ID, enabled: true, reason: null });
    expect(renderStatic(<MeetingOpenPoints meetingId={MEETING_ID} isRecorder={false} hasTranscript onJump={() => undefined} />)).toBe('');

    const agenda: AdherenceAgenda = {
      meetingId: MEETING_ID,
      previous: null,
      items: [{ text: 'Mục 1' }],
      transcriptLines: 20,
      transcriptFits: true,
    };
    const offAdherenceStatus: AdherenceStatus = { meetingId: MEETING_ID, enabled: false, reason: 'off', estimate: null };
    rpcState.client.setQueryData(['meetings', 'adherence', 'agenda'], agenda);
    rpcState.client.setQueryData(['meetings', 'adherence', 'status'], offAdherenceStatus);
    rpcState.client.setQueryData(['ai', 'meter'], { aiOn: false, state: 'off' });
    expect(renderStatic(<MeetingAdherence meetingId={MEETING_ID} isRecorder={false} onJump={() => undefined} />)).toBe('');
    const adherenceOffHtml = renderStatic(<MeetingAdherence meetingId={MEETING_ID} isRecorder onJump={() => undefined} />);
    expect(adherenceOffHtml).not.toContain('data-testid="adherence-check"');

    const salesStatus: SalesInsightStatus = {
      meetingId: MEETING_ID,
      available: true,
      enabled: false,
      reason: 'off',
      deal: { id: DEAL_ID, title: 'Gói SME', stage: 'Báo giá' },
    };
    rpcState.client.setQueryData(['meetings', 'salesInsight', 'status'], salesStatus);
    expect(renderStatic(<MeetingSalesInsight meetingId={MEETING_ID} isRecorder={false} hasTranscript onJump={() => undefined} />)).toBe('');
    const salesOffHtml = renderStatic(<MeetingSalesInsight meetingId={MEETING_ID} isRecorder hasTranscript onJump={() => undefined} />);
    expect(salesOffHtml).toContain('disabled=""');
  });
});

describe('VI/EN i18n parity and brand safety for Post-Meeting Analysis Workbench (#9841)', () => {
  function flattenStrings(node: unknown, prefix = ''): Array<[string, string]> {
    if (typeof node === 'string') return [[prefix, node]];
    return Object.entries(node as Record<string, unknown>).flatMap(([key, value]) =>
      flattenStrings(value, prefix ? `${prefix}.${key}` : key),
    );
  }

  function placeholdersOf(text: string): string[] {
    return [...text.matchAll(/\{([a-zA-Z0-9_]+)/g)].map((m) => m[1]!).sort();
  }

  it('has strict VI/EN key and placeholder parity with zero hardcoded brand/coworker names or em dashes', () => {
    const groups = ['adherence', 'commitments', 'openPoints', 'salesInsight'] as const;
    for (const group of groups) {
      const viEntries = flattenStrings(viMessages.meetings[group].workbench);
      const enEntries = flattenStrings(en.meetings[group].workbench);
      expect(viEntries.map(([k]) => k), group).toEqual(enEntries.map(([k]) => k));
      for (let i = 0; i < viEntries.length; i += 1) {
        const [key, viText] = viEntries[i]!;
        const [, enText] = enEntries[i]!;
        expect(placeholdersOf(viText), `${group}.${key}`).toEqual(placeholdersOf(enText));
        for (const text of [viText, enText]) {
          expect(text, `${group}.${key}`).not.toContain('\u2014');
          expect(text, `${group}.${key}`).not.toMatch(/\b(Ludy|Crove|assistant)\b/i);
          expect(text, `${group}.${key}`).not.toMatch(/\b(Vy|Ly|Uy|Dy|My|Ty)\b/);
          expect(text.normalize('NFC'), `${group}.${key}`).not.toMatch(/trợ lý/i);
        }
      }
    }
  });
});
