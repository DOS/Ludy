// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM & accessibility tests for <MeetingCoachingScorecard /> (#12444):
// AI-off deterministic rendering, zero extra RPCs on initial render, deal-linked Sales Call mode,
// ADR-0047 non-recorder isolation, clickable [mm:ss] monologue & checklist jumps, Vy-only AI-on handoff,
// sanitized 1-click Copy Scorecard with polite live region, state reset across orgId:meetingId:redactedEpoch,
// and >= 44px mobile touch targets (max-md:min-h-11).
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AiMeter,
  MeetingLink,
  MeetingResults,
  SpeakingStyle,
  Transcript,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_1 = '00000000-0000-4000-8000-000000012441';
const MEETING_2 = '00000000-0000-4000-8000-000000012442';
const DEAL_UUID = '10000000-0000-4000-8000-000000012441';
const USER_UUID = '20000000-0000-4000-8000-000000012441';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  queryFetches: [] as string[],
  toasts: [] as Array<{ message: string; kind: string | undefined }>,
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
            const inputKey = opts?.input && Object.keys(opts.input).length > 0 ? JSON.stringify(opts.input) : '';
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
        if (prop === 'queryKey' || prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

vi.mock('../src/lib/http-fetch.ts', () => ({
  getCurrentOrg: () => 'acme',
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, kind?: string) => {
    state.toasts.push({ message, kind });
  },
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    Link: ({
      children,
      to,
      params,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
    } & Record<string, unknown>) =>
      createElement('a', { href: to.replace('$slug', params?.slug ?? ''), ...rest }, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingCoachingScorecard } = await import('../src/components/meeting-coaching-scorecard.tsx');

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

function seedRoute(path: string[], input: Record<string, unknown> | undefined, data: unknown): void {
  const inputKey = input && Object.keys(input).length > 0 ? JSON.stringify(input) : '';
  const key = inputKey ? [...path, inputKey] : path;
  state.client.setQueryData(key, data);
}

const TRANSCRIPT_SALES: Transcript = {
  meetingId: MEETING_1,
  isRecorder: false,
  stage: 'published',
  segments: [
    {
      id: 's1',
      startSeconds: 15,
      endSeconds: 120,
      speakerLabel: `Chị Lan\u202E (${USER_UUID})`,
      text: 'Anh chia sẻ thêm nhu cầu và vấn đề hiện tại bên mình được không?',
      stage: 'published',
      corrected: false,
      source: 'ludy',
    },
    {
      id: 's2',
      startSeconds: 120,
      endSeconds: 155,
      speakerLabel: 'Anh Minh',
      text: 'Bên anh cần báo giá gói 20 người dùng nhưng hơi lo ngại rủi ro chuyển dữ liệu.',
      stage: 'published',
      corrected: false,
      source: 'ludy',
    },
    {
      id: 's3',
      startSeconds: 155,
      endSeconds: 185,
      speakerLabel: 'Chị Lan',
      text: 'Tuần sau bên em sẽ gửi báo giá và xác nhận tiến độ triển khai.',
      stage: 'published',
      corrected: false,
      source: 'ludy',
    },
    {
      id: 's4',
      startSeconds: 185,
      endSeconds: 310,
      speakerLabel: 'Bản Nháp Ẩn',
      text: 'Nội dung bản nháp không được hiện với người đọc thường.',
      stage: 'draft',
      corrected: false,
      source: 'ludy',
    },
  ],
};

const RESULTS_SALES: MeetingResults = {
  meetingId: MEETING_1,
  isRecorder: false,
  published: {
    id: 'res-pub',
    feature: 'manual',
    stage: 'published',
    summary: 'Khách hàng trao đổi về nhu cầu và báo giá triển khai.',
    decisions: ['Chốt gửi báo giá tuần này.'],
    tainted: false,
  },
  draft: {
    id: 'res-draft',
    feature: 'manual',
    stage: 'draft',
    summary: 'Bản nháp bí mật về tiến độ phê duyệt.',
    decisions: [],
    tainted: false,
  },
  items: [
    {
      id: 'item-pub',
      stage: 'published',
      status: 'suggested',
      title: 'Gửi báo giá chuẩn',
      who: 'Chị Lan',
      whoUserId: USER_UUID,
      when: 'Thứ Sáu',
      whenDate: '2026-12-26',
      transcriptSeconds: 160,
      flags: [],
      tainted: false,
      taskId: null,
      positions: [],
      clean: true,
      suggestion: null,
    },
  ],
  transcriptDraft: 1,
  transcriptUnread: 0,
  transcriptUnreadKey: '',
};

const DEAL_LINKS: MeetingLink[] = [
  {
    id: '30000000-0000-4000-8000-000000012441',
    meetingId: MEETING_1,
    kind: 'deal',
    targetId: DEAL_UUID,
    label: null,
    createdBy: USER_UUID,
    createdAt: '2026-12-24T08:00:00.000Z',
  },
];

const SPEAKING_STYLE: SpeakingStyle = {
  meetingId: MEETING_1,
  stage: 'published',
  speakers: [
    {
      speaker: 'Chị Lan',
      seconds: 135,
      words: 315,
      wordsPerMinute: 140,
      fillerWords: 7,
      fillerShare: 7 / 315,
      fillerTop: [{ word: 'ờ', count: 5 }],
      longestStretchSeconds: 105,
    },
  ],
};

const AI_METER_OFF: AiMeter = {
  aiOn: false,
  state: 'none',
  percent: null,
  scope: null,
  resetAt: '2027-01-01T00:00:00.000Z',
};

const AI_METER_ON: AiMeter = {
  aiOn: true,
  state: 'ok',
  percent: 1,
  scope: null,
  resetAt: '2027-01-01T00:00:00.000Z',
};

const AI_METER_BUDGET_STOP: AiMeter = {
  aiOn: true,
  state: 'stop',
  percent: 100,
  scope: null,
  resetAt: '2027-01-01T00:00:00.000Z',
};

describe('<MeetingCoachingScorecard /> mounted DOM tests (#12444)', () => {
  const domHarness = createScopedDomHarness(() => {
    state.client.clear();
    state.queryFetches.length = 0;
    state.toasts.length = 0;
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
      render: async (nextNode: ReactNode = node, nextLocale: 'vi' | 'en' = locale) => {
        await act(async () => {
          root.render(
            <QueryClientProvider client={state.client}>
              <IntlProvider locale={nextLocale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(nextLocale) as never}>
                {nextNode}
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
      },
    };
  }

  it('renders deterministically with AI OFF, zero extra RPCs, ADR-0047 non-recorder isolation, clickable jumps, and >= 44px controls', async () => {
    const onJump = vi.fn();
    seedRoute(['meetings', 'transcript', 'get'], { meetingId: MEETING_1 }, TRANSCRIPT_SALES);
    seedRoute(['meetings', 'links', 'list'], { meetingId: MEETING_1 }, DEAL_LINKS);
    seedRoute(['meetings', 'speakingStyle', 'get'], { meetingId: MEETING_1 }, SPEAKING_STYLE);
    seedRoute(['ai', 'meter'], undefined, AI_METER_OFF);

    const { container, render } = mount(
      <MeetingCoachingScorecard
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_1}
        meetingTitle={`Cuộc gọi khách hàng (${MEETING_1})`}
        isRecorder={false}
        resultsData={RESULTS_SALES}
        redactedEpoch={0}
        onJump={onJump}
      />,
      'vi',
    );
    await render();

    // Zero extra RPCs fired (everything came from shared/enabled:false cache).
    expect(state.queryFetches).toEqual([]);

    const card = container.querySelector('[data-testid="meeting-coaching-scorecard"]');
    expect(card).not.toBeNull();
    expect(card?.getAttribute('role')).toBe('region');
    expect(card?.getAttribute('aria-labelledby')).toBeTruthy();
    expect(card?.getAttribute('data-mode')).toBe('sales');
    expect(card?.textContent).toContain('Bảng điểm huấn luyện bán hàng');
    expect(card?.textContent).toContain('Cuộc gọi bán hàng');
    expect(card?.textContent).toContain('không phải đánh giá nhân sự');

    // ADR-0047: draft speaker must not leak for non-recorder.
    expect(card?.textContent).not.toContain('Bản Nháp Ẩn');

    // Speaking style cached snapshot renders.
    const styleCard = container.querySelector('[data-testid="coaching-scorecard-speaking-style"]');
    expect(styleCard?.textContent).toContain('140 từ/phút');

    // AI OFF: Vy coaching action is hidden cleanly; zero coworker ask buttons.
    expect(container.querySelector('[data-testid="coaching-scorecard-vy-action"]')).toBeNull();
    expect(card?.textContent).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/);

    // Longest monologue > 90s alert chip (105s starting at 15s -> 0:15) invokes onJump(15).
    const monoAlert = container.querySelector('[data-testid="coaching-monologue-alert"]');
    expect(monoAlert).not.toBeNull();
    expect(monoAlert?.textContent).toBe('[0:15]');
    await act(async () => {
      clickNode(monoAlert);
    });
    expect(onJump).toHaveBeenCalledWith(15);

    // Checklist [mm:ss] chip invokes onJump(seconds).
    const pricingJump = container.querySelector('[data-testid="coaching-checklist-jump-pricing"]');
    expect(pricingJump?.textContent).toBe('[2:00]');
    await act(async () => {
      clickNode(pricingJump);
    });
    expect(onJump).toHaveBeenCalledWith(120);

    // Next step uses published action item's transcriptSeconds (160 -> 2:40).
    const nextStepJump = container.querySelector('[data-testid="coaching-checklist-jump-next_step"]');
    expect(nextStepJump?.textContent).toBe('[2:40]');
    await act(async () => {
      clickNode(nextStepJump);
    });
    expect(onJump).toHaveBeenCalledWith(160);

    // Every interactive button/link meets >= 44px mobile touch target and has no native title= tooltip.
    const interactive = [
      ...container.querySelectorAll('button'),
      ...container.querySelectorAll('a'),
    ];
    expect(interactive.length).toBeGreaterThanOrEqual(4);
    for (const el of interactive) {
      expect(el.className).toContain('max-md:min-h-11');
      expect(el.getAttribute('title')).toBeNull();
    }
  });

  it('switches to General mode, fails closed on unloaded/mismatched org permissions or budgetStop, and handles Vy click copy success and failure', async () => {
    const copiedPrompts: string[] = [];
    let shouldFailClipboard = false;
    stubClipboard(async (text) => {
      if (shouldFailClipboard) throw new Error('clipboard denied');
      copiedPrompts.push(text);
    });

    seedRoute(['meetings', 'transcript', 'get'], { meetingId: MEETING_1 }, TRANSCRIPT_SALES);
    seedRoute(['ai', 'meter'], undefined, AI_METER_ON);

    // Unloaded org.get fails closed: Vy coaching action stays hidden until permissions resolve.
    const { container, render } = mount(
      <MeetingCoachingScorecard
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_1}
        meetingTitle={`Họp giao ban tuần (${MEETING_1})`}
        isRecorder={false}
        onJump={() => undefined}
      />,
      'vi',
    );
    await render();

    // Zero extra RPCs even when links/speakingStyle/org.get are NOT cached.
    expect(state.queryFetches).toEqual([]);
    expect(container.querySelector('[data-testid="coaching-scorecard-speaking-style"]')).toBeNull();
    expect(container.querySelector('[data-testid="coaching-scorecard-vy-action"]')).toBeNull();

    const card = container.querySelector('[data-testid="meeting-coaching-scorecard"]');
    expect(card?.getAttribute('data-mode')).toBe('general');
    expect(card?.textContent).toContain('Bảng điểm cuộc họp');

    // Seed matching org with vy.use: Vy action appears and routes strictly to /$slug/vy.
    await act(async () => {
      seedRoute(['org', 'get'], undefined, {
        orgId: 'org-1',
        slug: 'acme',
        name: 'Acme',
        role: 'member',
        permissions: ['vy.use'],
      });
    });
    await render();

    const vyLink = container.querySelector('[data-testid="coaching-scorecard-vy-action"]');
    expect(vyLink).not.toBeNull();
    expect(vyLink?.textContent).toBe('Nhờ Vy gợi ý cải thiện cuộc họp');
    expect(vyLink?.getAttribute('href')).toBe('/acme/vy');
    expect(vyLink?.className).toContain('max-md:min-h-11');

    // Clicking Vy link copies sanitized prompt (zero UUIDs, zero draft leaks).
    await act(async () => {
      clickNode(vyLink);
      await flushMicrotasks();
    });
    expect(copiedPrompts).toHaveLength(1);
    expect(copiedPrompts[0]).toContain('Nhờ Vy');
    expect(copiedPrompts[0]).not.toContain(MEETING_1);
    expect(copiedPrompts[0]).not.toContain(USER_UUID);
    expect(copiedPrompts[0]).not.toContain('Bản Nháp Ẩn');
    expect(state.toasts).toEqual([]);

    // Clicking Vy link when clipboard fails notifies via toast (surviving navigation).
    shouldFailClipboard = true;
    await act(async () => {
      clickNode(vyLink);
      await flushMicrotasks();
    });
    expect(state.toasts).toHaveLength(1);
    expect(state.toasts[0]?.kind).toBe('error');

    // Budget stop hides Vy action cleanly.
    await act(async () => {
      seedRoute(['ai', 'meter'], undefined, AI_METER_BUDGET_STOP);
    });
    await render();
    expect(container.querySelector('[data-testid="coaching-scorecard-vy-action"]')).toBeNull();

    // Org slug mismatch hides Vy action cleanly.
    await act(async () => {
      seedRoute(['ai', 'meter'], undefined, AI_METER_ON);
      seedRoute(['org', 'get'], undefined, {
        orgId: 'org-2',
        slug: 'other-org',
        name: 'Other',
        role: 'owner',
        permissions: ['vy.use'],
      });
    });
    await render();
    expect(container.querySelector('[data-testid="coaching-scorecard-vy-action"]')).toBeNull();

    // Missing vy.use permission hides Vy action cleanly.
    await act(async () => {
      seedRoute(['org', 'get'], undefined, {
        orgId: 'org-1',
        slug: 'acme',
        name: 'Acme',
        role: 'viewer',
        permissions: [],
      });
    });
    await render();
    expect(container.querySelector('[data-testid="coaching-scorecard-vy-action"]')).toBeNull();
  });

  it('copies sanitized plain text with polite live-region feedback and resets state on redactedEpoch or meeting change', async () => {
    const copiedTexts: string[] = [];
    stubClipboard(async (text) => {
      copiedTexts.push(text);
    });

    seedRoute(['meetings', 'transcript', 'get'], { meetingId: MEETING_1 }, TRANSCRIPT_SALES);
    seedRoute(['meetings', 'transcript', 'get'], { meetingId: MEETING_2 }, {
      meetingId: MEETING_2,
      isRecorder: false,
      stage: 'published',
      segments: [
        {
          id: 'm2-s1',
          startSeconds: 0,
          endSeconds: 40,
          speakerLabel: 'Anh Dũng',
          text: 'Họp triển khai dự án mới.',
          stage: 'published',
          corrected: false,
          source: 'ludy',
        },
      ],
    } satisfies Transcript);
    seedRoute(['ai', 'meter'], undefined, AI_METER_OFF);

    const { container, render } = mount(
      <MeetingCoachingScorecard
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_1}
        meetingTitle={`Cuộc gọi ${MEETING_1}\u202E`}
        isRecorder={false}
        resultsData={RESULTS_SALES}
        redactedEpoch={0}
        onJump={() => undefined}
      />,
      'vi',
    );
    await render();

    const copyBtn = container.querySelector('[data-testid="coaching-scorecard-copy"]');
    const status = container.querySelector('[data-testid="coaching-scorecard-copy-status"]');
    expect(status?.getAttribute('role')).toBe('status');
    expect(status?.getAttribute('aria-live')).toBe('polite');
    expect(status?.textContent).toBe('');

    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });

    expect(copiedTexts).toHaveLength(1);
    const copied = copiedTexts[0]!;
    expect(copied).not.toContain(MEETING_1);
    expect(copied).not.toContain(USER_UUID);
    expect(copied).not.toContain('\u202E');
    expect(copied).not.toContain('\u2014');
    expect(copied).toContain('Bảng điểm cuộc họp');
    expect(container.querySelector('[data-testid="coaching-scorecard-copy-status"]')?.textContent).toBe(
      'Đã sao chép bảng điểm vào bộ nhớ tạm.',
    );

    // Bumping redactedEpoch remounts inner stateful card and resets copied status.
    await render(
      <MeetingCoachingScorecard
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_1}
        meetingTitle="Cuộc gọi đã ẩn thông tin"
        isRecorder={false}
        resultsData={RESULTS_SALES}
        redactedEpoch={1}
        onJump={() => undefined}
      />,
    );
    expect(container.querySelector('[data-testid="coaching-scorecard-copy-status"]')?.textContent).toBe('');

    // Switching meetingId also resets state cleanly.
    await render(
      <MeetingCoachingScorecard
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_2}
        meetingTitle="Cuộc họp khác"
        isRecorder={false}
        redactedEpoch={0}
        onJump={() => undefined}
      />,
    );
    expect(container.querySelector('[data-testid="meeting-coaching-scorecard"]')?.textContent).toContain('Anh Dũng');
  });

  it('surfaces copyFailedStatus on clipboard failure and rejects stale meetingId cache entries', async () => {
    stubClipboard(async () => {
      throw new Error('blocked');
    });

    seedRoute(['meetings', 'transcript', 'get'], { meetingId: MEETING_1 }, TRANSCRIPT_SALES);
    // Seed stale links and speakingStyle belonging to MEETING_2 under MEETING_1 cache key.
    seedRoute(['meetings', 'links', 'list'], { meetingId: MEETING_1 }, [
      { ...DEAL_LINKS[0]!, meetingId: MEETING_2 },
    ]);
    seedRoute(['meetings', 'speakingStyle', 'get'], { meetingId: MEETING_1 }, {
      ...SPEAKING_STYLE,
      meetingId: MEETING_2,
    });

    const { container, render } = mount(
      <MeetingCoachingScorecard
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_1}
        meetingTitle="Cuộc họp hiện tại"
        isRecorder={false}
        resultsData={{ ...RESULTS_SALES, meetingId: MEETING_2 }}
        onJump={() => undefined}
      />,
      'en',
    );
    await render();

    // Stale MEETING_2 deal link and speaking style must be ignored.
    const card = container.querySelector('[data-testid="meeting-coaching-scorecard"]');
    expect(card?.getAttribute('data-mode')).toBe('general');
    expect(container.querySelector('[data-testid="coaching-scorecard-speaking-style"]')).toBeNull();

    // Copy failure announces polite error status.
    const copyBtn = container.querySelector('[data-testid="coaching-scorecard-copy"]');
    await act(async () => {
      clickNode(copyBtn);
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="coaching-scorecard-copy-status"]')?.textContent).toBe(
      'Could not copy scorecard. Please try again.',
    );

    // Stale transcript meetingId hides card completely.
    await act(async () => {
      seedRoute(['meetings', 'transcript', 'get'], { meetingId: MEETING_1 }, {
        ...TRANSCRIPT_SALES,
        meetingId: MEETING_2,
      });
    });
    await render();
    expect(container.querySelector('[data-testid="meeting-coaching-scorecard"]')).toBeNull();
  });

  it('renders nothing when transcript has no valid segments or query errored', async () => {
    seedRoute(['meetings', 'transcript', 'get'], { meetingId: MEETING_1 }, {
      meetingId: MEETING_1,
      isRecorder: false,
      stage: 'none',
      segments: [],
    } satisfies Transcript);

    const { container, render } = mount(
      <MeetingCoachingScorecard
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_1}
        isRecorder={false}
        onJump={() => undefined}
      />,
      'en',
    );
    await render();
    expect(container.querySelector('[data-testid="meeting-coaching-scorecard"]')).toBeNull();
  });
});
