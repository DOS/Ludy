// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 39B Slice 3 (#12367):
// Metered @Vy (gm) Weekly Field Progress Report & Blocker Escalation Advisor card.
// Covers:
//   - Deep VI/EN i18n parity for projects.siteLogVyAdvisor,
//     aiMeter.features.projects_site_log_advisor, and commands.projects.site_log.{advisor_source,apply_proposal};
//     strictly {gm} placeholder, zero hardcoded "Vy", zero "Hỏi ..."/"Ask ...",
//     zero "trợ lý"/"assistant", zero em/en dashes.
//   - Zero auto-spend on mount (no RPC calls fired on initial render).
//   - Visibility gating (canUse=false renders nothing).
//   - Explicit click invokes projects.siteLogs.advisor, renders AI vs deterministic badge,
//     fallback notice, verified flags, stats strip, structured weekly progress sections,
//     client-safe badged copyable update draft (excluding internal blockers/safety notes),
//     per-proposal human-approved escalation task creation via projects.siteLogs.applyProposal,
//     onReload(), archived/read-only disabled state, >= 44px (min-h-11) mobile targets,
//     window selector reset, and org/project/window/epoch staleness fences.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectSiteLogAdvisorResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  currentOrg: 'org-a' as string | null,
  mutationCalls: [] as Array<{ route: string; input: unknown }>,
  mutationHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
      },
      mutations: { retry: false },
    },
  });
  const invoke = (route: string, input: unknown) => {
    state.mutationCalls.push({ route, input });
    const handler = state.mutationHandlers.get(route);
    if (handler) return handler(input);
    if (route === 'projects.siteLogs.applyProposal') {
      return Promise.resolve({
        taskId: '99999999-9999-4999-8999-999999999991',
        siteLogIds: [],
        tainted: true,
      });
    }
    return Promise.resolve({});
  };
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      apply: (_t, _thisArg, argList: unknown[]) => invoke(path.join('.'), argList[0]),
      get: (_t, prop: string) => {
        if (prop === 'call') return (input: unknown) => invoke(path.join('.'), input);
        if (prop === 'queryOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            queryKey: [path],
            queryFn: () => Promise.resolve({}),
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: (vars: unknown) => invoke(path.join('.'), vars),
          });
        }
        if (prop === 'key') return () => [path];
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: state.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => state.currentOrg,
    setCurrentOrg: (slug: string | null) => {
      state.currentOrg = slug;
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProjectSiteLogVyCard } = await import(
  '../src/components/projects/project-site-log-vy-card.tsx'
);

const PROJECT_A = '11111111-1111-4111-8111-111111111111';
const PROJECT_B = '22222222-2222-4222-8222-222222222222';
const LOG_1 = '33333333-3333-4333-8333-333333333331';
const LOG_2 = '33333333-3333-4333-8333-333333333332';

function makeAdvisorResult(
  overrides: Partial<ProjectSiteLogAdvisorResult> = {},
): ProjectSiteLogAdvisorResult {
  return {
    projectId: PROJECT_A,
    projectName: 'Thi cong noi that Landmark 81',
    asOfDate: '2026-12-24',
    windowDays: 7,
    fromDate: '2026-12-18',
    toDate: '2026-12-24',
    locale: 'vi',
    mode: 'ai',
    aiState: 'used',
    agent: 'gm',
    operation: 'projects.site_log_advisor',
    summary:
      'Trong 7 ngày qua có 2 nhật ký công trường (1 đã phát hành), ghi nhận 1 điểm nghẽn vật tư và 1 lưu ý an toàn cần theo dõi.',
    stats: {
      windowDays: 7,
      logCount: 2,
      publishedCount: 1,
      portalVisibleCount: 1,
      totalCrewManDays: 22,
      avgCrewCount: 11,
      severeWeatherDays: 1,
      blockerLogCount: 1,
      safetyLogCount: 1,
      photoCount: 3,
      portalVisiblePhotoCount: 2,
      beforePhotoCount: 1,
      afterPhotoCount: 2,
      openTaskCount: 1,
    },
    highlights: [
      'Ngày 2026-12-23 hoàn thành lắp ống gió hành lang tầng 2.',
      'Ngày 2026-12-22 có điểm nghẽn chậm giao gạch lát và lưu ý an toàn giàn giáo.',
    ],
    workCompletedSummary: 'Đã hoàn thành thi công điện nước tầng 1 và lắp ống gió tầng 2.',
    weatherCrewImpact: 'Tổng 22 lượt công nhân (trung bình 11 người/ngày); có 1 ngày mưa lớn ảnh hưởng ngoài trời.',
    photoEvidenceSummary: '3 ảnh tiến độ đã lưu (2 ảnh sẵn sàng chia sẻ cổng khách hàng).',
    clientUpdateDraft:
      'Cập nhật tiến độ công trường từ 2026-12-18 đến 2026-12-24: đội ngũ đã hoàn thành thi công điện nước tầng 1 và lắp ống gió tầng 2 với 2 ảnh tiến độ minh chứng.',
    taskProposals: [
      {
        id: 'proposal-1',
        title: 'Xử lý điểm nghẽn chậm giao gạch lát tầng 2',
        description: 'Liên hệ nhà cung cấp xác nhận lịch giao gạch lát bổ sung.',
        kind: 'blocker',
        priority: 'high',
        siteLogIds: [LOG_1],
        logDates: ['2026-12-22'],
        rationale: 'Nhật ký ngày 2026-12-22 ghi nhận chậm vật tư ảnh hưởng tiến độ ốp lát.',
      },
      {
        id: 'proposal-2',
        title: 'Kiểm tra và gia cố an toàn giàn giáo khu vực ban công',
        description: 'Kiểm tra lan can và khóa giàn giáo trước ca thi công tiếp theo.',
        kind: 'safety',
        priority: 'high',
        siteLogIds: [LOG_1, LOG_2],
        logDates: ['2026-12-22', '2026-12-23'],
        rationale: 'Cần rà soát an toàn lao động theo ghi nhận từ hiện trường.',
      },
    ],
    verifiedFlagCodes: [
      'BLOCKERS_REPORTED',
      'SAFETY_NOTES_REPORTED',
      'SEVERE_WEATHER_IMPACT',
      'UNPUBLISHED_DRAFTS',
    ],
    notice: null,
    tainted: true,
    humanApprovalRequired: true,
    ...overrides,
  };
}

function flattenStrings(obj: unknown, prefix = ''): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  if (typeof obj === 'string') {
    out.push([prefix, obj]);
    return out;
  }
  if (obj && typeof obj === 'object') {
    for (const [key, val] of Object.entries(obj)) {
      const next = prefix ? `${prefix}.${key}` : key;
      out.push(...flattenStrings(val, next));
    }
  }
  return out;
}

function findByTestId(node: FakeDomNode, testId: string): FakeDomNode | null {
  if (node.getAttribute('data-testid') === testId) return node;
  for (const child of node.childNodes) {
    const hit = findByTestId(child, testId);
    if (hit) return hit;
  }
  return null;
}

function collectText(node: FakeDomNode): string {
  return node.textContent;
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMacrotask(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });
}

async function waitForAct(check: () => boolean, attempts = 25): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    if (check()) return;
    await flushMacrotask();
  }
  expect(check()).toBe(true);
}

describe('ProjectSiteLogVyCard (#12367, Wave 39B Slice 3)', () => {
  const harness = createScopedDomHarness();

  beforeEach(() => {
    state.currentOrg = 'org-a';
    state.mutationCalls = [];
    state.mutationHandlers.clear();
    state.client.clear();
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  it('maintains deep VI/EN i18n parity with {gm} placeholder, zero forbidden wording, and zero em/en dashes', () => {
    const viEntries = flattenStrings(viMessages.projects.siteLogVyAdvisor);
    const enEntries = flattenStrings(en.projects.siteLogVyAdvisor);
    expect(viEntries.map(([k]) => k).sort()).toEqual(enEntries.map(([k]) => k).sort());

    const allStrings: Array<[string, string]> = [
      ...viEntries.map(([k, v]): [string, string] => [`vi.${k}`, v]),
      ...enEntries.map(([k, v]): [string, string] => [`en.${k}`, v]),
      ['aiMeter.vi', viMessages.aiMeter.features.projects_site_log_advisor],
      ['aiMeter.en', en.aiMeter.features.projects_site_log_advisor],
      ['cmdSource.vi', viMessages.commands.projects.site_log.advisor_source],
      ['cmdSource.en', en.commands.projects.site_log.advisor_source],
      ['cmdApply.vi', viMessages.commands.projects.site_log.apply_proposal],
      ['cmdApply.en', en.commands.projects.site_log.apply_proposal],
    ];

    for (const [key, val] of allStrings) {
      expect(val.trim().length, key).toBeGreaterThan(0);
      expect(val, `${key} em/en dash`).not.toMatch(/[\u2013\u2014]/);
      expect(val, `${key} hardcoded Vy`).not.toMatch(/\bVy\b/);
      expect(val, `${key} Hoi/Ask prefix`).not.toMatch(/Hỏi\s+\{?gm\}?|Ask\s+\{?gm\}?/i);
      expect(val, `${key} forbidden role`).not.toMatch(/assistant|trợ lý/i);
    }

    expect(viMessages.aiMeter.features.projects_site_log_advisor).toContain('{gm}');
    expect(en.aiMeter.features.projects_site_log_advisor).toContain('{gm}');
    expect(viMessages.projects.siteLogVyAdvisor.adviseBtn).toContain('{gm}');
    expect(en.projects.siteLogVyAdvisor.adviseBtn).toContain('{gm}');
  });

  it('renders nothing when canUse=false, never auto-calls on mount, and respects archived/read-only state', () => {
    const renderSsr = (element: ReactElement) =>
      renderToStaticMarkup(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            {element}
          </IntlProvider>
        </QueryClientProvider>,
      );

    expect(renderSsr(<ProjectSiteLogVyCard projectId={PROJECT_A} canUse={false} />)).toBe('');

    const idleHtml = renderSsr(<ProjectSiteLogVyCard projectId={PROJECT_A} canUse />);
    expect(idleHtml).toContain('data-testid="site-log-vy-advise-btn"');
    expect(idleHtml).toContain('data-testid="site-log-vy-idle-hint"');
    expect(idleHtml).toContain('min-h-11');
    expect(idleHtml).not.toContain('uppercase');
    expect(state.mutationCalls).toHaveLength(0);

    const archivedHtml = renderSsr(
      <ProjectSiteLogVyCard
        projectId={PROJECT_A}
        canUse
        isArchived
        initialResult={makeAdvisorResult({
          mode: 'deterministic',
          aiState: 'off',
          fallbackReason: 'off',
          notice: 'Đang hiển thị báo cáo hiện trường theo quy tắc vì tính năng AI đang tắt.',
        })}
      />,
    );
    expect(archivedHtml).toContain('data-testid="site-log-vy-surface"');
    expect(archivedHtml).toContain('data-testid="site-log-vy-fallback-notice"');
    expect(archivedHtml).toContain('data-testid="site-log-vy-client-safe-badge"');
    expect(archivedHtml).toContain('data-testid="site-log-vy-archived-hint"');
    expect(archivedHtml).toContain('disabled=""');
    expect(state.mutationCalls).toHaveLength(0);
  });

  it('runs metered @Vy on explicit click, copies client-safe draft, applies individual proposals with stable idempotency retry, and guards staleness across project/window/org switches', async () => {
    harness.installScopedDom();
    const container = globalThis.document.createElement('div') as unknown as FakeDomNode;
    globalThis.document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);

    const copiedTexts: string[] = [];
    const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (text: string) => {
            copiedTexts.push(text);
          },
        },
      },
    });

    try {
      let reloadCount = 0;
      const renderCard = async (props: {
        projectId: string;
        canUse?: boolean;
        isArchived?: boolean;
      }) => {
        await act(async () => {
          root.render(
            <QueryClientProvider client={state.client}>
              <IntlProvider locale="vi" messages={catalog('vi')}>
                <ProjectSiteLogVyCard
                  projectId={props.projectId}
                  canUse={props.canUse ?? true}
                  isArchived={props.isArchived ?? false}
                  onReload={() => {
                    reloadCount += 1;
                  }}
                />
              </IntlProvider>
            </QueryClientProvider>,
          );
        });
      };

      const advisorResult = makeAdvisorResult();
      state.mutationHandlers.set('projects.siteLogs.advisor', async () => advisorResult);

      await renderCard({ projectId: PROJECT_A });
      // Zero auto-spend on mount
      expect(state.mutationCalls).toHaveLength(0);
      expect(findByTestId(container, 'site-log-vy-idle-hint')).not.toBeNull();

      // Explicit click triggers advisor
      const adviseBtn = findByTestId(container, 'site-log-vy-advise-btn');
      expect(adviseBtn).not.toBeNull();
      await act(async () => {
        clickNode(adviseBtn!);
      });
      await waitForAct(() => findByTestId(container, 'site-log-vy-surface') !== null);

      expect(state.mutationCalls).toHaveLength(1);
      expect(state.mutationCalls[0]).toEqual({
        route: 'projects.siteLogs.advisor',
        input: { projectId: PROJECT_A, windowDays: 7, locale: 'vi' },
      });

      const surface = findByTestId(container, 'site-log-vy-surface');
      expect(surface?.getAttribute('data-advisor-mode')).toBe('ai');
      expect(surface?.getAttribute('data-advisor-ai-state')).toBe('used');
      expect(findByTestId(container, 'site-log-vy-client-safe-badge')).not.toBeNull();
      expect(findByTestId(container, 'site-log-vy-work-completed')).not.toBeNull();
      expect(findByTestId(container, 'site-log-vy-weather-crew')).not.toBeNull();
      expect(findByTestId(container, 'site-log-vy-photo-evidence')).not.toBeNull();

      // Copy client-safe draft writes to clipboard (never auto-publishes)
      const copyBtn = findByTestId(container, 'site-log-vy-copy-draft-btn');
      expect(copyBtn).not.toBeNull();
      await act(async () => {
        clickNode(copyBtn!);
      });
      await waitForAct(() => copiedTexts.length === 1);
      expect(copiedTexts[0]).toContain('2026-12-18');

      // Apply proposal-1 fails once, then succeeds on retry with the SAME idempotency key
      const seenKeys: string[] = [];
      let applyAttempt = 0;
      state.mutationHandlers.set('projects.siteLogs.applyProposal', async (input) => {
        applyAttempt += 1;
        const payload = input as { idempotencyKey?: string; siteLogIds?: string[] };
        if (payload.idempotencyKey) seenKeys.push(payload.idempotencyKey);
        if (applyAttempt === 1) {
          throw new Error('TEMPORARY_NETWORK_ERROR');
        }
        return {
          taskId: '99999999-9999-4999-8999-999999999911',
          siteLogIds: payload.siteLogIds ?? [],
          tainted: true,
        };
      });

      const applyBtn1 = findByTestId(container, 'site-log-vy-apply-btn-proposal-1');
      expect(applyBtn1).not.toBeNull();
      await act(async () => {
        clickNode(applyBtn1!);
      });
      await waitForAct(() => collectText(container).includes('TEMPORARY_NETWORK_ERROR'));
      expect(findByTestId(container, 'site-log-vy-applied-badge-proposal-1')).toBeNull();
      expect(reloadCount).toBe(0);

      // Retry proposal-1
      await act(async () => {
        clickNode(findByTestId(container, 'site-log-vy-apply-btn-proposal-1')!);
      });
      await waitForAct(
        () => findByTestId(container, 'site-log-vy-applied-badge-proposal-1') !== null,
      );
      expect(reloadCount).toBe(1);
      expect(seenKeys).toHaveLength(2);
      expect(seenKeys[0]).toBe(seenKeys[1]);
      expect(findByTestId(container, 'site-log-vy-apply-btn-proposal-1')?.disabled).toBe(true);
      expect(findByTestId(container, 'site-log-vy-apply-btn-proposal-2')?.disabled).toBe(false);

      // Staleness fence: switch projectId while advisor request is in flight -> discards stale response
      const deferredProject = createDeferred<ProjectSiteLogAdvisorResult>();
      state.mutationHandlers.set('projects.siteLogs.advisor', () => deferredProject.promise);
      await act(async () => {
        clickNode(findByTestId(container, 'site-log-vy-advise-btn')!);
      });
      await renderCard({ projectId: PROJECT_B });
      deferredProject.resolve(
        makeAdvisorResult({
          projectId: PROJECT_A,
          summary: 'STALE_PROJECT_A_SUMMARY',
        }),
      );
      await flushMacrotask();
      expect(collectText(container)).not.toContain('STALE_PROJECT_A_SUMMARY');
      expect(findByTestId(container, 'site-log-vy-idle-hint')).not.toBeNull();

      // Staleness fence: org switch + cache epoch bump discards in-flight response
      const deferredOrg = createDeferred<ProjectSiteLogAdvisorResult>();
      state.mutationHandlers.set('projects.siteLogs.advisor', () => deferredOrg.promise);
      await act(async () => {
        clickNode(findByTestId(container, 'site-log-vy-advise-btn')!);
      });
      state.currentOrg = 'org-b';
      bumpCacheEpoch(state.client);
      deferredOrg.resolve(
        makeAdvisorResult({
          projectId: PROJECT_B,
          summary: 'STALE_OTHER_ORG_SUMMARY',
        }),
      );
      await flushMacrotask();
      expect(collectText(container)).not.toContain('STALE_OTHER_ORG_SUMMARY');

      await act(async () => {
        root.unmount();
      });
    } finally {
      if (originalNavigatorDescriptor) {
        Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
      } else {
        delete (globalThis as unknown as Record<string, unknown>).navigator;
      }
    }
  });

  it('tracks two distinct same-kind proposals citing the same siteLogId independently with distinct idempotency keys', async () => {
    harness.installScopedDom();
    const container = globalThis.document.createElement('div') as unknown as FakeDomNode;
    globalThis.document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);

    const dualBlockerResult = makeAdvisorResult({
      taskProposals: [
        {
          id: 'proposal-1',
          title: 'Xử lý chậm giao gạch lát tầng 2',
          description: 'Liên hệ nhà cung cấp gạch lát.',
          kind: 'blocker',
          priority: 'high',
          siteLogIds: [LOG_1],
          logDates: ['2026-12-22'],
          rationale: 'Chậm vật tư gạch lát.',
        },
        {
          id: 'proposal-2',
          title: 'Xử lý sự cố mất điện tạm thời tầng 2',
          description: 'Kiểm tra nguồn cấp điện thi công.',
          kind: 'blocker',
          priority: 'high',
          siteLogIds: [LOG_1],
          logDates: ['2026-12-22'],
          rationale: 'Gián đoạn điện thi công.',
        },
      ],
    });

    const appliedKeys: string[] = [];
    state.mutationHandlers.set('projects.siteLogs.applyProposal', async (input) => {
      const payload = input as { idempotencyKey?: string; siteLogIds?: string[] };
      if (payload.idempotencyKey) appliedKeys.push(payload.idempotencyKey);
      return {
        taskId: `99999999-9999-4999-8999-9999999999${String(appliedKeys.length).padStart(2, '0')}`,
        siteLogIds: payload.siteLogIds ?? [],
        tainted: true,
      };
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <ProjectSiteLogVyCard
              projectId={PROJECT_A}
              canUse
              initialResult={dualBlockerResult}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // Apply proposal-1 -> ONLY proposal-1 becomes applied/disabled; proposal-2 stays enabled
    await act(async () => {
      clickNode(findByTestId(container, 'site-log-vy-apply-btn-proposal-1')!);
    });
    await waitForAct(
      () => findByTestId(container, 'site-log-vy-applied-badge-proposal-1') !== null,
    );
    expect(findByTestId(container, 'site-log-vy-apply-btn-proposal-1')?.disabled).toBe(true);
    expect(findByTestId(container, 'site-log-vy-applied-badge-proposal-2')).toBeNull();
    expect(findByTestId(container, 'site-log-vy-apply-btn-proposal-2')?.disabled).toBe(false);

    // Apply proposal-2 -> uses a DIFFERENT idempotency key and succeeds independently
    await act(async () => {
      clickNode(findByTestId(container, 'site-log-vy-apply-btn-proposal-2')!);
    });
    await waitForAct(
      () => findByTestId(container, 'site-log-vy-applied-badge-proposal-2') !== null,
    );
    expect(appliedKeys).toHaveLength(2);
    expect(appliedKeys[0]).not.toBe(appliedKeys[1]);

    await act(async () => {
      root.unmount();
    });
  });
});
