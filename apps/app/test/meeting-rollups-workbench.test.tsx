// SPDX-License-Identifier: AGPL-3.0-only
// Unit, mounted DOM, and accessibility tests for Cross-Meeting Rollups Copy & Filter Workbench (#9772):
// Customer Voice (Vy & Rules modes: counts strip, diacritic-insensitive quick-filter >= 2 items, clickable
// tracked-word pills, IME-safe Escape, empty-filter reset, sanitized 1-click report copy, fresh-answer reset)
// and Project Status (Vy & Rules modes: counts strip, section filter pills with live counts, diacritic-insensitive
// quick-filter >= 2 items, IME-safe Escape, empty-filter reset, sanitized 1-click report copy, projectId &
// fresh-answer resets, zero extra RPCs, >= 44px phone touch targets, and VI/EN message parity).
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  CustomerVoiceAnswer,
  CustomerVoiceTermsRow,
  CustomerVoiceTheme,
  ProjectStatusAnswer,
  ProjectStatusPoint,
  ProjectStatusRow,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  PROJECT_STATUS_RULES_SECTIONS,
  PROJECT_STATUS_VY_SECTIONS,
  countProjectStatusRowItems,
  customerVoiceTermSummary,
  customerVoiceTotalHits,
  filterCustomerVoiceTermRows,
  filterCustomerVoiceThemes,
  filterProjectStatusPoints,
  filterProjectStatusRows,
  formatCustomerVoiceReport,
  formatProjectStatusReport,
  projectStatusSearchableCount,
  sanitizeRollupText,
  type ProjectStatusSection,
} from '../src/lib/meeting-rollups-workbench.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_1 = '00000000-0000-4000-8000-000000009771';
const MEETING_2 = '00000000-0000-4000-8000-000000009772';
const MEETING_3 = '00000000-0000-4000-8000-000000009773';
const PROJECT_1 = '10000000-0000-4000-8000-000000009771';
const PROJECT_2 = '10000000-0000-4000-8000-000000009772';
const LEAK_UUID = 'deadbeef-1234-4000-8000-abcdef012345';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  queryFetches: [] as string[],
  mutationCalls: [] as Array<{ route: string; input: unknown }>,
  customerVoiceGatherImpl: null as (() => Promise<CustomerVoiceAnswer>) | null,
  projectStatusWriteImpl: null as ((input: unknown) => Promise<ProjectStatusAnswer>) | null,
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
            const route = path.join('.');
            const inputKey = opts?.input ? JSON.stringify(opts.input) : '';
            const key = inputKey ? [...path, inputKey] : path;
            return {
              queryKey: key,
              queryFn: async () => {
                state.queryFetches.push(route);
                const cached = state.client.getQueryData(key) ?? state.client.getQueryData(path);
                if (cached !== undefined) return cached;
                return Promise.reject(new Error(`not fetched: ${route}`));
              },
            };
          };
        }
        if (prop === 'call') {
          return async (input: unknown) => {
            const route = path.join('.');
            state.mutationCalls.push({ route, input });
            if (route === 'meetings.customerVoice.gather' && state.customerVoiceGatherImpl) {
              return state.customerVoiceGatherImpl();
            }
            if (route === 'meetings.projectStatus.write' && state.projectStatusWriteImpl) {
              return state.projectStatusWriteImpl(input);
            }
            return Promise.reject(new Error(`unexpected mutation: ${route}`));
          };
        }
        if (prop === 'queryKey' || prop === 'key') {
          return () => path;
        }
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
    number: (n: number) => String(n),
    aiAmount: (v: string) => `$${v}`,
  }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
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

const { MeetingCustomerVoice, CustomerVoiceResult } = await import('../src/components/meeting-customer-voice.tsx');
const { MeetingProjectStatus, ProjectStatusResult } = await import('../src/components/meeting-project-status.tsx');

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

function seedRoute(path: string[], input: Record<string, unknown>, data: unknown): void {
  state.client.setQueryData([...path, JSON.stringify(input)], data);
}

const meetingRef = (id: string, title: string, heldAt = '2026-12-10T02:00:00.000Z') => ({
  meetingId: id,
  title,
  heldAt,
});

const CV_VY_ANSWER: CustomerVoiceAnswer = {
  by: 'vy',
  why: null,
  themes: [
    {
      text: `Khách phản ánh báo giá Đợt 1 hơi cao\u202E (${LEAK_UUID}).`,
      meetings: [
        meetingRef(MEETING_1, `Họp khách Minh Anh ${MEETING_1}`, '2026-12-12T02:00:00.000Z'),
        meetingRef(MEETING_2, 'Họp khách Đại Phát', '2026-12-10T02:00:00.000Z'),
      ],
      count: 2,
    },
    {
      text: 'Khách lo tiến độ giao hàng dịp Tết.',
      meetings: [meetingRef(MEETING_3, 'Họp khách Hưng Thịnh', '2026-12-09T02:00:00.000Z')],
      count: 1,
    },
  ],
  terms: [],
  meetings: 3,
  facts: 12,
  offered: 12,
  cut: true,
  dropped: 1,
};

const CV_RULES_ANSWER: CustomerVoiceAnswer = {
  by: 'rules',
  why: 'off',
  themes: [],
  terms: [
    {
      ...meetingRef(MEETING_1, `Họp khách Minh Anh\u202E ${LEAK_UUID}`, '2026-12-12T02:00:00.000Z'),
      hits: [
        { term: 'báo giá', count: 3 },
        { term: 'đối thủ', count: 1 },
      ],
    },
    {
      ...meetingRef(MEETING_2, 'Họp khách Đại Phát', '2026-12-10T02:00:00.000Z'),
      hits: [
        { term: 'giao hàng', count: 2 },
        { term: 'báo giá', count: 1 },
      ],
    },
  ],
  meetings: 4,
  facts: 10,
  offered: 0,
  cut: true,
  dropped: 0,
};

const PS_VY_ANSWER: ProjectStatusAnswer = {
  by: 'vy',
  why: null,
  decided: [
    {
      text: `Đã chốt gói A trị giá 120.000.000 đồng\u202E ${LEAK_UUID}.`,
      meetings: [
        meetingRef(MEETING_1, `Họp triển khai Đợt 1 ${MEETING_1}`, '2026-12-12T02:00:00.000Z'),
        meetingRef(MEETING_2, 'Họp rà soát ngân sách', '2026-12-10T02:00:00.000Z'),
      ],
      count: 2,
    },
    {
      text: 'Giữ nguyên lịch bàn giao cuối tháng.',
      meetings: [meetingRef(MEETING_3, 'Họp khách Hưng Thịnh', '2026-12-09T02:00:00.000Z')],
      count: 1,
    },
  ],
  risks: [
    {
      text: 'Nhà cung cấp báo chậm vật tư kho Bắc.',
      meetings: [meetingRef(MEETING_2, 'Họp rà soát ngân sách', '2026-12-10T02:00:00.000Z')],
      count: 1,
    },
  ],
  open: [
    {
      ...meetingRef(MEETING_1, `Họp triển khai Đợt 1 ${LEAK_UUID}`, '2026-12-12T02:00:00.000Z'),
      texts: ['Gửi hợp đồng chính thức', 'Xác nhận lịch giao hàng'],
      more: 3,
    },
  ],
  timeline: [],
  meetings: 3,
  facts: 15,
  offered: 15,
  cut: true,
  dropped: 2,
};

const PS_RULES_ANSWER: ProjectStatusAnswer = {
  by: 'rules',
  why: 'off',
  decided: [],
  risks: [],
  timeline: [
    {
      ...meetingRef(MEETING_1, `Họp triển khai Đợt 1 ${LEAK_UUID}`, '2026-12-12T02:00:00.000Z'),
      texts: ['Chốt thiết kế giao diện mới', 'Tăng ngân sách vận chuyển'],
      more: 2,
    },
    {
      ...meetingRef(MEETING_2, 'Họp nghiệm thu kho Bắc', '2026-12-10T02:00:00.000Z'),
      texts: ['Giữ nguyên tiến độ kiểm thử'],
      more: 0,
    },
  ],
  open: [
    {
      ...meetingRef(MEETING_2, 'Họp nghiệm thu kho Bắc', '2026-12-10T02:00:00.000Z'),
      texts: ['Bổ sung biên bản bàn giao\u202E'],
      more: 1,
    },
  ],
  meetings: 2,
  facts: 8,
  offered: 0,
  cut: false,
  dropped: 0,
};

describe('meeting-rollups-workbench pure helpers (#9772)', () => {
  it('strips ASCII/C1 control chars, Unicode bidi overrides, and raw UUIDs in sanitizeRollupText', () => {
    const raw = `Báo cáo\u0000\u001b\u007f\u0085\u009f \u202E\u2066khách hàng\u2069\u200E\u200F\u061C (${LEAK_UUID}) id_${MEETING_1}\n\t00000000-\u202E0000-4000-8000-000000009771`;
    const cleaned = sanitizeRollupText(raw);
    expect(cleaned).toBe('Báo cáo khách hàng id_');
    expect(cleaned).not.toContain(LEAK_UUID);
    expect(cleaned).not.toContain(MEETING_1);
    expect(
      Array.from(cleaned).some((ch) => {
        const code = ch.codePointAt(0) ?? 0;
        return (
          code < 0x20 ||
          (code >= 0x7f && code <= 0x9f) ||
          code === 0x061c ||
          code === 0x200e ||
          code === 0x200f ||
          (code >= 0x202a && code <= 0x202e) ||
          (code >= 0x2066 && code <= 0x2069)
        );
      }),
    ).toBe(false);
    expect(sanitizeRollupText(null)).toBe('');
    expect(sanitizeRollupText(undefined)).toBe('');
  });

  it('filters Customer Voice Vy themes across text and cited meeting titles with Vietnamese diacritic folding', () => {
    const themes: CustomerVoiceTheme[] = CV_VY_ANSWER.themes;
    expect(filterCustomerVoiceThemes(themes, '')).toHaveLength(2);
    expect(filterCustomerVoiceThemes(themes, 'bao gia dot 1')).toHaveLength(1);
    expect(filterCustomerVoiceThemes(themes, 'dai phat')).toHaveLength(1);
    expect(filterCustomerVoiceThemes(themes, 'hung thinh giao hang')).toHaveLength(1);
    expect(filterCustomerVoiceThemes(themes, 'khong ton tai')).toEqual([]);
  });

  it('aggregates, counts, and filters Customer Voice Rules rows by term pill and diacritic-insensitive query', () => {
    const rows: CustomerVoiceTermsRow[] = CV_RULES_ANSWER.terms;
    expect(customerVoiceTermSummary(rows)).toEqual([
      { term: 'báo giá', totalHits: 4, meetingCount: 2 },
      { term: 'giao hàng', totalHits: 2, meetingCount: 1 },
      { term: 'đối thủ', totalHits: 1, meetingCount: 1 },
    ]);
    expect(customerVoiceTotalHits(rows)).toBe(7);

    // Term pill filter alone
    const byTerm = filterCustomerVoiceTermRows(rows, '', 'giao hàng');
    expect(byTerm).toHaveLength(1);
    expect(byTerm[0]?.meetingId).toBe(MEETING_2);
    expect(customerVoiceTotalHits(byTerm)).toBe(3);

    // Combined term pill + diacritic-insensitive query
    expect(filterCustomerVoiceTermRows(rows, 'dai phat', 'báo giá')).toHaveLength(1);
    expect(filterCustomerVoiceTermRows(rows, 'minh anh', 'giao hàng')).toEqual([]);

    // Diacritic query matching hit term
    expect(filterCustomerVoiceTermRows(rows, 'doi thu', null)).toHaveLength(1);
  });

  it('formats sanitized Customer Voice plain-text reports in Vy and Rules modes without UUIDs or bidi chars', () => {
    const vyReport = formatCustomerVoiceReport(CV_VY_ANSWER, {
      visibleThemes: CV_VY_ANSWER.themes,
      visibleTerms: [],
      formatDate: (iso) => iso.slice(0, 10),
      labels: {
        title: 'Khách nói gì tháng này',
        heading: 'Vy gom các ý khách hay nhắc',
        meetingsRead: '3 cuộc họp khách',
        meetingsCount: (count) => (count === 1 ? 'Mới có trong 1 cuộc họp' : `Có trong ${count} cuộc họp`),
        termHit: (term, count) => `${term}: ${count} lần`,
        cut: 'Chỉ xét phần đầu của các cuộc họp khách.',
        dropped: '1 ý không đạt kiểm tra nên đã bỏ.',
      },
    });
    expect(vyReport).toContain('1. Khách phản ánh báo giá Đợt 1 hơi cao .');
    expect(vyReport).toContain('Có trong 2 cuộc họp (Họp khách Minh Anh, Họp khách Đại Phát)');
    expect(vyReport).toContain('2. Khách lo tiến độ giao hàng dịp Tết.');
    expect(vyReport).toContain('Chỉ xét phần đầu của các cuộc họp khách.');
    expect(vyReport).toContain('1 ý không đạt kiểm tra nên đã bỏ.');
    expect(vyReport).not.toContain(LEAK_UUID);
    expect(vyReport).not.toContain(MEETING_1);
    expect(vyReport).not.toContain('\u202E');

    // Empty visible themes produces empty string so Copy button disables cleanly
    expect(
      formatCustomerVoiceReport(CV_VY_ANSWER, {
        visibleThemes: [],
        visibleTerms: [],
        formatDate: (iso) => iso.slice(0, 10),
        labels: {
          title: 'Khách nói gì',
          heading: 'Vy',
          meetingsRead: '3 cuộc họp khách',
          meetingsCount: (c) => String(c),
          termHit: (term, c) => `${term}: ${c}`,
        },
      }),
    ).toBe('');

    const rulesReport = formatCustomerVoiceReport(CV_RULES_ANSWER, {
      visibleThemes: [],
      visibleTerms: CV_RULES_ANSWER.terms,
      formatDate: (iso) => iso.slice(0, 10),
      labels: {
        title: 'Khách nói gì tháng này',
        heading: 'Từ khóa theo dõi trong các cuộc họp khách',
        meetingsRead: '4 cuộc họp khách',
        meetingsCount: (c) => String(c),
        termHit: (term, c) => `${term}: ${c} lần`,
        cut: 'Chỉ xét phần đầu.',
      },
    });
    expect(rulesReport).toContain('- Họp khách Minh Anh (2026-12-12): báo giá: 3 lần; đối thủ: 1 lần');
    expect(rulesReport).toContain('- Họp khách Đại Phát (2026-12-10): giao hàng: 2 lần; báo giá: 1 lần');
    expect(rulesReport).toContain('Chỉ xét phần đầu.');
    expect(rulesReport).not.toContain(LEAK_UUID);
    expect(rulesReport).not.toContain('\u202E');
  });

  it('computes Project Status item counts, searchable threshold, and diacritic-insensitive filters cleanly', () => {
    expect(PROJECT_STATUS_VY_SECTIONS).toEqual(['all', 'decided', 'risk', 'open']);
    expect(PROJECT_STATUS_RULES_SECTIONS).toEqual(['all', 'timeline', 'open']);
    const sampleSection: ProjectStatusSection = 'timeline';
    expect(sampleSection).toBe('timeline');

    // Counts include `more` overflow even when all texts are hidden
    const hiddenOnly: ProjectStatusRow[] = [{ ...meetingRef(MEETING_1, 'Họp ẩn'), texts: [], more: 3 }];
    expect(countProjectStatusRowItems(hiddenOnly)).toBe(3);
    expect(countProjectStatusRowItems(PS_VY_ANSWER.open)).toBe(5);

    expect(projectStatusSearchableCount(PS_VY_ANSWER)).toBe(5);
    expect(
      projectStatusSearchableCount({
        ...PS_RULES_ANSWER,
        timeline: [],
        open: hiddenOnly,
      }),
    ).toBe(1);

    // Vy points filtering
    const points: ProjectStatusPoint[] = PS_VY_ANSWER.decided;
    expect(filterProjectStatusPoints(points, 'goi a')).toHaveLength(1);
    expect(filterProjectStatusPoints(points, 'hung thinh')).toHaveLength(1);
    expect(filterProjectStatusPoints(points, 'khong co')).toEqual([]);

    // Row filtering: title match preserves full row + more; bullet-only match narrows texts with more: 0
    const titleMatched = filterProjectStatusRows(PS_VY_ANSWER.open, 'trien khai dot 1');
    expect(titleMatched).toHaveLength(1);
    expect(titleMatched[0]?.texts).toHaveLength(2);
    expect(titleMatched[0]?.more).toBe(3);

    const bulletMatched = filterProjectStatusRows(PS_VY_ANSWER.open, 'hop dong chinh thuc');
    expect(bulletMatched).toHaveLength(1);
    expect(bulletMatched[0]?.texts).toEqual(['Gửi hợp đồng chính thức']);
    expect(bulletMatched[0]?.more).toBe(0);

    // Cross-field title + bullet search
    const crossMatched = filterProjectStatusRows(PS_VY_ANSWER.open, 'dot 1 giao hang');
    expect(crossMatched).toHaveLength(1);
    expect(crossMatched[0]?.texts).toEqual(['Xác nhận lịch giao hàng']);
    expect(crossMatched[0]?.more).toBe(0);
  });

  it('formats sanitized Project Status plain-text reports in Vy and Rules modes with headings, dates, bullets, and +N overflow', () => {
    const vyReport = formatProjectStatusReport(PS_VY_ANSWER, {
      visibleDecided: PS_VY_ANSWER.decided,
      visibleRisks: PS_VY_ANSWER.risks,
      visibleTimeline: [],
      visibleOpen: PS_VY_ANSWER.open,
      formatDate: (iso) => iso.slice(0, 10),
      labels: {
        title: 'Tóm tắt tiến độ dự án',
        heading: 'Vy viết tiến độ',
        meetingsRead: '3 cuộc họp',
        decidedHeading: 'Đã quyết',
        riskHeading: 'Có thể rủi ro',
        timelineHeading: 'Quyết định theo cuộc họp',
        openHeading: 'Còn mở',
        meetingsCount: (count) => (count === 1 ? 'Mới có trong 1 cuộc họp' : `Có trong ${count} cuộc họp`),
        more: (count) => `+${count} mục chưa hiển thị`,
        cut: 'Mới đọc phần đầu.',
        dropped: '2 ý đã bỏ.',
      },
    });
    expect(vyReport).toContain('Đã quyết:\n1. Đã chốt gói A trị giá 120.000.000 đồng .');
    expect(vyReport).toContain('Họp triển khai Đợt 1 (2026-12-12)');
    expect(vyReport).toContain('Có thể rủi ro:\n1. Nhà cung cấp báo chậm vật tư kho Bắc.');
    expect(vyReport).toContain('Còn mở:\n- Họp triển khai Đợt 1 (2026-12-12)\n  * Gửi hợp đồng chính thức\n  * Xác nhận lịch giao hàng\n  * +3 mục chưa hiển thị');
    expect(vyReport).toContain('Mới đọc phần đầu.\n2 ý đã bỏ.');
    expect(vyReport).not.toContain(LEAK_UUID);
    expect(vyReport).not.toContain(MEETING_1);
    expect(vyReport).not.toContain('\u202E');

    const rulesReport = formatProjectStatusReport(PS_RULES_ANSWER, {
      visibleDecided: [],
      visibleRisks: [],
      visibleTimeline: PS_RULES_ANSWER.timeline,
      visibleOpen: PS_RULES_ANSWER.open,
      formatDate: (iso) => iso.slice(0, 10),
      labels: {
        title: 'Tóm tắt tiến độ dự án',
        heading: 'Quyết định của các cuộc họp dự án',
        meetingsRead: '2 cuộc họp',
        decidedHeading: 'Đã quyết',
        riskHeading: 'Có thể rủi ro',
        timelineHeading: 'Quyết định theo cuộc họp',
        openHeading: 'Còn mở',
        meetingsCount: (c) => String(c),
        more: (count) => `+${count} mục chưa hiển thị`,
      },
    });
    expect(rulesReport).toContain('Quyết định theo cuộc họp:\n- Họp triển khai Đợt 1 (2026-12-12)\n  * Chốt thiết kế giao diện mới\n  * Tăng ngân sách vận chuyển\n  * +2 mục chưa hiển thị');
    expect(rulesReport).toContain('Còn mở:\n- Họp nghiệm thu kho Bắc (2026-12-10)\n  * Bổ sung biên bản bàn giao\n  * +1 mục chưa hiển thị');
    expect(rulesReport).not.toContain(LEAK_UUID);
    expect(rulesReport).not.toContain('\u202E');
  });
});

describe('Cross-Meeting Rollups Workbench mounted DOM & a11y flows (#9772)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.client.clear();
    state.queryFetches.length = 0;
    state.mutationCalls.length = 0;
    state.customerVoiceGatherImpl = null;
    state.projectStatusWriteImpl = null;
  });

  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    vi.useRealTimers();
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

  it('supports Customer Voice Vy mode counts, quick-filter (>= 2), IME-safe Escape, empty reset, sanitized copy, and fresh-answer reset', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => undefined);
    stubClipboard(writeText);

    // Fewer than 2 themes hides the quick-filter input.
    const singleThemeAnswer: CustomerVoiceAnswer = { ...CV_VY_ANSWER, themes: [CV_VY_ANSWER.themes[0]!] };
    const { container, render, root } = mount(<CustomerVoiceResult slug="acme" answer={singleThemeAnswer} />, 'vi');
    await render();
    expect(container.querySelector('[data-testid="customer-voice-filter"]')).toBeNull();
    expect(container.querySelector('[data-testid="customer-voice-counts"]')?.textContent).toContain('1/1 chủ đề');

    // Now test full flow via MeetingCustomerVoice with fresh gather answers (0 extra RPCs).
    seedRoute(['meetings', 'customerVoice', 'status'], {}, { enabled: true, reason: null, estimate: null });
    let gatherCall = 0;
    state.customerVoiceGatherImpl = async () => {
      gatherCall += 1;
      return gatherCall === 1
        ? CV_VY_ANSWER
        : {
            ...CV_VY_ANSWER,
            themes: [
              { text: 'Khách khen hỗ trợ nhanh.', meetings: [meetingRef(MEETING_1, 'Họp mới')], count: 1 },
              { text: 'Khách hỏi gói năm.', meetings: [meetingRef(MEETING_2, 'Họp mới 2')], count: 1 },
            ],
          };
    };

    await render(<MeetingCustomerVoice slug="acme" />);
    state.queryFetches.length = 0;

    await act(async () => {
      clickNode(container.querySelector('[data-testid="customer-voice-run"]'));
      await flushMicrotasks();
    });
    expect(state.mutationCalls).toHaveLength(1);
    expect(container.querySelector('[data-testid="customer-voice-counts"]')?.textContent).toContain('3 cuộc họp khách');
    expect(container.querySelector('[data-testid="customer-voice-counts"]')?.textContent).toContain('2/2 chủ đề');

    const filterInput = container.querySelector('[data-testid="customer-voice-filter"]');
    expect(filterInput).not.toBeNull();
    expect(filterInput?.className).toContain('max-md:min-h-11');

    // Diacritic-insensitive filter narrows to 1 theme and updates counts strip.
    await act(async () => {
      setFieldValue(filterInput!, 'bao gia dot 1');
    });
    expect(container.querySelectorAll('[data-testid="customer-voice-theme"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="customer-voice-counts"]')?.textContent).toContain('1/2 chủ đề');

    // Copy filtered Vy report: copies only visible theme, scrubs UUIDs/bidi, announces in live region.
    const copyBtn = container.querySelector('[data-testid="customer-voice-copy"]');
    expect(copyBtn?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = (writeText.mock.calls[0] as unknown as [string])[0];
    expect(copied).toContain('Khách phản ánh báo giá Đợt 1');
    expect(copied).not.toContain('giao hàng dịp Tết');
    expect(copied).not.toContain(LEAK_UUID);
    expect(copied).not.toContain(MEETING_1);
    expect(copied).not.toContain('\u202E');
    const copyStatus = container.querySelector('[data-testid="customer-voice-copy-status"]');
    expect(copyStatus?.getAttribute('role')).toBe('status');
    expect(copyStatus?.getAttribute('aria-live')).toBe('polite');
    expect(copyStatus?.textContent).toBe(viMessages.meetings.customerVoice.copiedReportStatus);

    // IME-safe Escape: ignored during composition, clears after compositionend.
    await act(async () => {
      filterInput!.dispatchEvent({ type: 'compositionstart', bubbles: true });
      filterInput!.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: true, keyCode: 229, bubbles: true, cancelable: true });
    });
    expect(filterInput?.value).toBe('bao gia dot 1');

    await act(async () => {
      filterInput!.dispatchEvent({ type: 'compositionend', bubbles: true });
      filterInput!.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: false, bubbles: true, cancelable: true });
    });
    expect(filterInput?.value).toBe('');
    expect(container.querySelectorAll('[data-testid="customer-voice-theme"]')).toHaveLength(2);

    // Empty-filter state disables Copy and provides 1-click Reset button (>= 44px on phone).
    await act(async () => {
      setFieldValue(filterInput!, 'khong co trong chu de');
    });
    expect(container.querySelector('[data-testid="customer-voice-filter-empty"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="customer-voice-copy"]')?.getAttribute('disabled')).not.toBeNull();
    const resetBtn = container.querySelector('[data-testid="customer-voice-filter-reset"]');
    expect(resetBtn?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(resetBtn);
    });
    expect(container.querySelectorAll('[data-testid="customer-voice-theme"]')).toHaveLength(2);

    // Set a filter again, then trigger a fresh gather run: filter and copy status reset cleanly.
    // Filtering, copying, and resetting trigger zero extra RPCs (only gather settle invalidates customerVoice.status).
    await act(async () => {
      setFieldValue(container.querySelector('[data-testid="customer-voice-filter"]')!, 'bao gia');
    });
    expect(state.queryFetches).toEqual(['meetings.customerVoice.status']);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="customer-voice-run"]'));
      await flushMicrotasks();
    });
    expect(state.mutationCalls).toHaveLength(2);
    expect(container.querySelector('[data-testid="customer-voice-filter"]')?.value).toBe('');
    expect(container.querySelector('[data-testid="customer-voice-copy-status"]')?.textContent).toBe('');
    expect(container.querySelectorAll('[data-testid="customer-voice-theme"]')).toHaveLength(2);
    expect(state.queryFetches).toEqual(['meetings.customerVoice.status', 'meetings.customerVoice.status']);

    await act(async () => {
      root.unmount();
    });
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
  });

  it('supports Customer Voice Rules mode (AI off) clickable term pills, combined quick-filter, and sanitized report copy', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => undefined);
    stubClipboard(writeText);

    const { container, render, root } = mount(<CustomerVoiceResult slug="acme" answer={CV_RULES_ANSWER} />, 'vi');
    await render();

    // Counts strip in Rules mode
    const countsText = container.querySelector('[data-testid="customer-voice-counts"]')?.textContent ?? '';
    expect(countsText).toContain('4 cuộc họp khách');
    expect(countsText).toContain('2/2 cuộc họp khớp');
    expect(countsText).toContain('3 từ khóa');
    expect(countsText).toContain('7 lượt nhắc');

    // Clickable term pills group a11y + phone touch targets
    const pillsGroup = container.querySelector('[data-testid="customer-voice-term-pills"]');
    expect(pillsGroup?.getAttribute('role')).toBe('group');
    const allPill = container.querySelector('[data-testid="customer-voice-term-pill-all"]');
    expect(allPill?.getAttribute('aria-pressed')).toBe('true');
    expect(allPill?.className).toContain('max-md:min-h-11');

    const pills = container.querySelectorAll('[data-testid="customer-voice-term-pill"]');
    expect(pills).toHaveLength(3);
    for (const pill of pills) {
      expect(pill.className).toContain('max-md:min-h-11');
    }

    // 1-tap on 'giao hàng' isolates MEETING_2 and updates hits count
    const giaoHangPill = pills.find((p) => p.getAttribute('data-term') === 'giao hàng');
    expect(giaoHangPill).toBeDefined();
    await act(async () => {
      clickNode(giaoHangPill);
    });
    expect(giaoHangPill?.getAttribute('aria-pressed')).toBe('true');
    expect(allPill?.getAttribute('aria-pressed')).toBe('false');
    expect(container.querySelectorAll('[data-testid="customer-voice-term-row"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="customer-voice-counts"]')?.textContent).toContain('1/2 cuộc họp khớp');
    expect(container.querySelector('[data-testid="customer-voice-counts"]')?.textContent).toContain('3 lượt nhắc');

    // Copy filtered Rules report: includes date + term hits, excludes Minh Anh, scrubs UUIDs/bidi
    await act(async () => {
      clickNode(container.querySelector('[data-testid="customer-voice-copy"]'));
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const copiedRules = (writeText.mock.calls[0] as unknown as [string])[0];
    expect(copiedRules).toContain('Họp khách Đại Phát (2026-12-10): giao hàng: 2 lần; báo giá: 1 lần');
    expect(copiedRules).not.toContain('Minh Anh');
    expect(copiedRules).not.toContain(LEAK_UUID);
    expect(copiedRules).not.toContain('\u202E');

    // Tapping the active pill again toggles it off back to All
    await act(async () => {
      clickNode(giaoHangPill);
    });
    expect(allPill?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelectorAll('[data-testid="customer-voice-term-row"]')).toHaveLength(2);

    await act(async () => {
      root.unmount();
    });
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
  });

  it('supports Project Status Vy & Rules section pills, quick-filter, IME-safe Escape, sanitized copy, and projectId / fresh-answer resets', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => undefined);
    stubClipboard(writeText);

    seedRoute(['meetings', 'projectStatus', 'status'], {}, { enabled: true, reason: null, estimate: null });
    let writeCall = 0;
    state.projectStatusWriteImpl = async () => {
      writeCall += 1;
      return writeCall === 1 ? PS_VY_ANSWER : PS_RULES_ANSWER;
    };

    const { container, render, root } = mount(<MeetingProjectStatus projectId={PROJECT_1} slug="acme" />, 'vi');
    await render();
    state.queryFetches.length = 0;

    // Run 1: Vy mode
    await act(async () => {
      clickNode(container.querySelector('[data-testid="project-status-run"]'));
      await flushMicrotasks();
    });
    expect(state.mutationCalls).toHaveLength(1);

    const countsVy = container.querySelector('[data-testid="project-status-counts"]')?.textContent ?? '';
    expect(countsVy).toContain('3 cuộc họp');
    expect(countsVy).toContain('2 quyết định');
    expect(countsVy).toContain('1 rủi ro');
    expect(countsVy).toContain('5 việc còn mở');

    // Section filter pills (Vy mode: All, Decided, Risk, Open)
    const sectionGroup = container.querySelector('[data-testid="project-status-sections"]');
    expect(sectionGroup?.getAttribute('role')).toBe('group');
    const allBtn = container.querySelector('[data-testid="project-status-section-all"]');
    const decidedBtn = container.querySelector('[data-testid="project-status-section-decided"]');
    const riskBtn = container.querySelector('[data-testid="project-status-section-risk"]');
    const openBtn = container.querySelector('[data-testid="project-status-section-open"]');
    expect(allBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(allBtn?.textContent).toContain('(8)');
    expect(decidedBtn?.textContent).toContain('(2)');
    expect(riskBtn?.textContent).toContain('(1)');
    expect(openBtn?.textContent).toContain('(5)');
    for (const btn of [allBtn, decidedBtn, riskBtn, openBtn]) {
      expect(btn?.className).toContain('max-md:min-h-11');
    }

    // Scope to Risks only
    await act(async () => {
      clickNode(riskBtn);
    });
    expect(riskBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="project-status-block-decided"]')).toBeNull();
    expect(container.querySelector('[data-testid="project-status-block-risk"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="project-status-block-open"]')).toBeNull();

    // Copy active Risk-only view: copies only Risk section, zero UUIDs/bidi, announces in status region
    const copyBtn = container.querySelector('[data-testid="project-status-copy"]');
    expect(copyBtn?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    const copiedRisk = (writeText.mock.calls[0] as unknown as [string])[0];
    expect(copiedRisk).toContain('Có thể rủi ro:');
    expect(copiedRisk).toContain('Nhà cung cấp báo chậm vật tư kho Bắc.');
    expect(copiedRisk).not.toContain('Đã quyết:');
    expect(copiedRisk).not.toContain('Còn mở:');
    expect(copiedRisk).not.toContain(LEAK_UUID);
    expect(copiedRisk).not.toContain('\u202E');
    const copyStatus = container.querySelector('[data-testid="project-status-copy-status"]');
    expect(copyStatus?.getAttribute('role')).toBe('status');
    expect(copyStatus?.getAttribute('aria-live')).toBe('polite');
    expect(copyStatus?.textContent).toBe(viMessages.meetings.projectStatus.copiedReportStatus);

    // Filter query that matches nothing in Risk section shows empty-filter reset; Reset clears BOTH query and section
    const filterInput = container.querySelector('[data-testid="project-status-filter"]');
    expect(filterInput?.className).toContain('max-md:min-h-11');
    await act(async () => {
      setFieldValue(filterInput!, 'hop dong chinh thuc');
    });
    expect(container.querySelector('[data-testid="project-status-filter-empty"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="project-status-copy"]')?.getAttribute('disabled')).not.toBeNull();

    // IME-safe Escape does not clear during composition, and clears after compositionend
    await act(async () => {
      filterInput!.dispatchEvent({ type: 'compositionstart', bubbles: true });
      filterInput!.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: true, keyCode: 229, bubbles: true, cancelable: true });
    });
    expect(filterInput?.value).toBe('hop dong chinh thuc');

    await act(async () => {
      filterInput!.dispatchEvent({ type: 'compositionend', bubbles: true });
      filterInput!.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: false, bubbles: true, cancelable: true });
    });
    expect(filterInput?.value).toBe('');
    expect(container.querySelector('[data-testid="project-status-block-risk"]')).not.toBeNull();

    // Empty-filter Reset button restores All section + clears query
    await act(async () => {
      setFieldValue(filterInput!, 'hop dong chinh thuc');
    });
    const resetBtn = container.querySelector('[data-testid="project-status-filter-reset"]');
    expect(resetBtn?.className).toContain('max-md:min-h-11');
    await act(async () => {
      clickNode(resetBtn);
    });
    expect(container.querySelector('[data-testid="project-status-section-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="project-status-filter"]')?.value).toBe('');
    expect(container.querySelector('[data-testid="project-status-block-decided"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="project-status-block-open"]')).not.toBeNull();

    // Run 2 on same project returns Rules mode: active section, query, and copy status reset cleanly
    // Filtering, copying, and resetting trigger zero extra RPCs (only write settle invalidates projectStatus.status).
    await act(async () => {
      clickNode(container.querySelector('[data-testid="project-status-section-open"]'));
      setFieldValue(container.querySelector('[data-testid="project-status-filter"]')!, 'hop dong');
    });
    expect(state.queryFetches).toEqual(['meetings.projectStatus.status']);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="project-status-run"]'));
      await flushMicrotasks();
    });
    expect(state.mutationCalls).toHaveLength(2);
    expect(container.querySelector('[data-testid="project-status-panel"]')?.getAttribute('data-by')).toBe('rules');
    expect(container.querySelector('[data-testid="project-status-section-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(container.querySelector('[data-testid="project-status-section-timeline"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="project-status-section-decided"]')).toBeNull();
    expect(container.querySelector('[data-testid="project-status-filter"]')?.value).toBe('');
    expect(container.querySelector('[data-testid="project-status-copy-status"]')?.textContent).toBe('');

    // Copy Rules report includes timeline + open with formatted dates and +N overflow
    await act(async () => {
      clickNode(container.querySelector('[data-testid="project-status-copy"]'));
      await flushMicrotasks();
    });
    expect(writeText).toHaveBeenCalledTimes(2);
    const copiedRules = (writeText.mock.calls[1] as unknown as [string])[0];
    expect(copiedRules).toContain('Quyết định theo cuộc họp:');
    expect(copiedRules).toContain('+2 mục chưa hiển thị');
    expect(copiedRules).toContain('Còn mở:');
    expect(copiedRules).toContain('+1 mục chưa hiển thị');
    expect(copiedRules).not.toContain(LEAK_UUID);
    expect(copiedRules).not.toContain('\u202E');

    // Switch projectId without parent key: clears stale answer panel, filters, and copy status with 0 extra RPCs
    // (only the 2 write settlements invalidated projectStatus.status).
    await render(<MeetingProjectStatus projectId={PROJECT_2} slug="acme" />);
    expect(container.querySelector('[data-testid="project-status-panel"]')).toBeNull();
    expect(state.queryFetches).toEqual(['meetings.projectStatus.status', 'meetings.projectStatus.status']);

    // Direct ProjectStatusResult prop change also resets filter cleanly
    await render(<ProjectStatusResult slug="acme" answer={PS_VY_ANSWER} />);
    await act(async () => {
      setFieldValue(container.querySelector('[data-testid="project-status-filter"]')!, 'goi a');
    });
    expect(container.querySelector('[data-testid="project-status-filter"]')?.value).toBe('goi a');
    await render(<ProjectStatusResult slug="acme" answer={PS_RULES_ANSWER} />);
    expect(container.querySelector('[data-testid="project-status-filter"]')?.value).toBe('');
    expect(container.querySelector('[data-testid="project-status-section-all"]')?.getAttribute('aria-pressed')).toBe('true');

    await act(async () => {
      root.unmount();
    });
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
  });

  it('keeps deep VI/EN message parity with zero em dashes across customerVoice and projectStatus', () => {
    const collectKeys = (obj: Record<string, unknown>, prefix = ''): string[] =>
      Object.entries(obj).flatMap(([k, v]) => {
        const next = prefix ? `${prefix}.${k}` : k;
        return typeof v === 'object' && v !== null ? collectKeys(v as Record<string, unknown>, next) : [next];
      });
    const collectValues = (obj: Record<string, unknown>): string[] =>
      Object.entries(obj).flatMap(([, v]) =>
        typeof v === 'object' && v !== null ? collectValues(v as Record<string, unknown>) : [String(v)],
      );

    for (const section of ['customerVoice', 'projectStatus'] as const) {
      const viSection = viMessages.meetings[section] as unknown as Record<string, unknown>;
      const enSection = en.meetings[section] as unknown as Record<string, unknown>;
      expect(collectKeys(viSection).sort()).toEqual(collectKeys(enSection).sort());
      for (const val of [...collectValues(viSection), ...collectValues(enSection)]) {
        expect(val).not.toContain('\u2014');
      }
    }
  });
});
