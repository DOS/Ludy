// SPDX-License-Identifier: AGPL-3.0-only
// SSR, interaction, and i18n tests for HR Stage 20 S20-2 Ly Payroll Variance Digest AI Panel (#8138).
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HrPayrollVarianceDigestResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const cache = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
  lastDigestCall: null as unknown,
}));
const hookDriver = vi.hoisted(() => ({
  inTargetComponent: false,
  states: [] as unknown[],
  stateCursor: 0,
  refs: [] as Array<{ current: unknown }>,
  refCursor: 0,
  mutations: [] as Array<{
    isPending: boolean;
    error: unknown;
    variables: unknown;
    inFlight: Promise<void> | null;
  }>,
  mutationCursor: 0,
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: (<S,>(initialState?: S | (() => S)) => {
      if (!hookDriver.inTargetComponent) return actual.useState(initialState as S);
      const idx = hookDriver.stateCursor++;
      if (idx >= hookDriver.states.length) {
        hookDriver.states.push(
          typeof initialState === 'function' ? (initialState as () => S)() : initialState,
        );
      }
      const setState = (action: S | ((prev: S) => S)) => {
        const prev = hookDriver.states[idx] as S;
        hookDriver.states[idx] =
          typeof action === 'function' ? (action as (p: S) => S)(prev) : action;
      };
      return [hookDriver.states[idx] as S, setState];
    }) as typeof actual.useState,
    useRef: (<T,>(initialValue: T) => {
      if (!hookDriver.inTargetComponent) return actual.useRef(initialValue);
      const idx = hookDriver.refCursor++;
      if (idx >= hookDriver.refs.length) {
        hookDriver.refs.push({ current: initialValue });
      }
      return hookDriver.refs[idx] as { current: T };
    }) as typeof actual.useRef,
    useEffect: ((effect: () => void | (() => void), deps?: readonly unknown[]) => {
      if (!hookDriver.inTargetComponent) return actual.useEffect(effect, deps);
      effect();
    }) as typeof actual.useEffect,
  };
});

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useMutation: ((options: {
      onMutate?: (variables: unknown) => Promise<unknown> | unknown;
      mutationFn?: (variables: unknown) => Promise<unknown>;
      onSuccess?: (data: unknown, variables: unknown) => Promise<unknown> | unknown;
    }) => {
      if (!hookDriver.inTargetComponent) {
        return actual.useMutation(options as Parameters<typeof actual.useMutation>[0]);
      }
      const idx = hookDriver.mutationCursor++;
      if (idx >= hookDriver.mutations.length) {
        hookDriver.mutations.push({
          isPending: false,
          error: null,
          variables: undefined,
          inFlight: null,
        });
      }
      const slot = hookDriver.mutations[idx]!;
      return {
        isPending: slot.isPending,
        error: slot.error,
        variables: slot.variables,
        reset: () => {
          slot.isPending = false;
          slot.error = null;
          slot.variables = undefined;
        },
        mutate: (variables?: unknown) => {
          slot.isPending = true;
          slot.error = null;
          slot.variables = variables;
          slot.inFlight = (async () => {
            try {
              await options.onMutate?.(variables);
              const data = await options.mutationFn?.(variables);
              await options.onSuccess?.(data, variables);
              slot.isPending = false;
            } catch (err) {
              slot.error = err;
              slot.isPending = false;
            }
          })();
        },
      };
    }) as typeof actual.useMutation,
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr'] }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  return {
    client: {
      hr: {
        payroll: {
          runs: {
            varianceDigest: (input: unknown) => {
              cache.lastDigestCall = input;
              return Promise.resolve(sampleDigest());
            },
          },
        },
      },
    },
    errorMessage: (e: unknown) => String(e),
    orpc: {},
    queryClient: cache.current,
  };
});

const { HrPayrollVarianceAiPanel } = await import('../src/components/hr-payroll-variance-ai-panel.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const RUN_ID = '00000000-0000-7000-8000-000000000902';
const BASELINE_ID = '00000000-0000-7000-8000-000000000903';

function sampleDigest(
  over: Partial<HrPayrollVarianceDigestResult> = {},
): HrPayrollVarianceDigestResult {
  return {
    ai: 'off',
    tainted: true,
    currentRun: { id: RUN_ID, month: '2026-03', status: 'draft' },
    baselineRun: { id: BASELINE_ID, month: '2026-02', status: 'approved' },
    summary:
      'Đối chiếu kỳ 2026-03 với kỳ 2026-02: tổng thực nhận tăng 7.000.000 đồng (+13,5%), tổng thu nhập tăng 8.000.000 đồng (+13,3%).',
    highlights: [
      'D1: thực nhận +7.000.000 đồng (+25,0%), nhân sự 1 -> 2.',
      'E1 (D1): thực nhận +5.700.000 đồng (+36,1%), thu nhập +7.000.000 đồng - đổi lương cơ bản.',
    ],
    nextActions: [
      'Ly chỉ tóm tắt xu hướng; nhân sự và chủ doanh nghiệp kiểm tra số liệu chi tiết và phê duyệt bảng lương.',
    ],
    deterministicSummary:
      'Đối chiếu kỳ 2026-03 với kỳ 2026-02: tổng thực nhận tăng 7.000.000 đồng (+13,5%).',
    moverCount: 4,
    departmentCount: 2,
    truncated: false,
    ...over,
  };
}

function renderPanel(node: ReactElement): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}

function findElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') {
    return null;
  }
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (isValidElement(node)) {
    const el = node as ReactElement<Record<string, unknown>>;
    if (predicate(el)) return el;
    return findElement(el.props.children as ReactNode, predicate);
  }
  return null;
}

describe('HrPayrollVarianceAiPanel UI (#8138)', () => {
  beforeEach(() => {
    setActiveLocale('vi');
    cache.lastDigestCall = null;
    hookDriver.inTargetComponent = false;
    hookDriver.states = [];
    hookDriver.stateCursor = 0;
    hookDriver.refs = [];
    hookDriver.refCursor = 0;
    hookDriver.mutations = [];
    hookDriver.mutationCursor = 0;
  });

  it('renders idle prompt with min-h-11 button and baseline-aware subtitle in vi and en', () => {
    const viHtml = renderPanel(
      <HrPayrollVarianceAiPanel runId={RUN_ID} baselineRunId={BASELINE_ID} hasBaseline={true} />,
    );
    expect(viHtml).toContain('data-testid="hr-variance-ai-panel"');
    expect(viHtml).toContain('data-testid="hr-variance-ai-btn"');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).toContain('Tạo tóm tắt biến động');
    expect(viHtml).not.toContain('Hỏi Ly');
    expect(viHtml).not.toContain('data-testid="hr-variance-ai-result"');
    expect(viHtml).not.toMatch(/[\u2014\u2013]/);

    setActiveLocale('en');
    const enNoBaseline = renderPanel(
      <HrPayrollVarianceAiPanel runId={RUN_ID} baselineRunId={undefined} hasBaseline={false} />,
    );
    expect(enNoBaseline).toContain('Summarize variance');
    expect(enNoBaseline).not.toContain('Ask Ly');
    expect(enNoBaseline).toContain(en.hrPayroll.variance.ai.subtitleNoBaseline);
    expect(enNoBaseline).not.toMatch(/[\u2014\u2013]/);
  });

  it('renders off, over_budget, error, and used digest states cleanly with f.number counts and zero em/en dashes', () => {
    const offHtml = renderPanel(
      <HrPayrollVarianceAiPanel
        runId={RUN_ID}
        baselineRunId={BASELINE_ID}
        hasBaseline={true}
        initialResultOverride={sampleDigest({ ai: 'off' })}
      />,
    ).replaceAll('&amp;', '&');
    expect(offHtml).toContain('data-testid="hr-variance-ai-result"');
    expect(offHtml).toContain(viMessages.hrPayroll.variance.ai.status.off);
    expect(offHtml).toContain(viMessages.hrPayroll.variance.ai.fallbackCta.off);
    expect(offHtml).toContain(viMessages.hrPayroll.variance.ai.advisoryNote);
    expect(offHtml).toContain('2 phòng ban');
    expect(offHtml).toContain('4 nhân sự');
    expect(offHtml).not.toMatch(/[\u2014\u2013]/);

    setActiveLocale('en');
    const budgetHtml = renderPanel(
      <HrPayrollVarianceAiPanel
        runId={RUN_ID}
        baselineRunId={BASELINE_ID}
        hasBaseline={true}
        initialResultOverride={sampleDigest({ ai: 'over_budget' })}
      />,
    ).replaceAll('&amp;', '&');
    expect(budgetHtml).toContain(en.hrPayroll.variance.ai.status.over_budget);
    expect(budgetHtml).toContain(en.hrPayroll.variance.ai.fallbackCta.over_budget);
    expect(budgetHtml).toContain(en.hrPayroll.variance.ai.advisoryNote);
    expect(budgetHtml).not.toMatch(/[\u2014\u2013]/);

    const errHtml = renderPanel(
      <HrPayrollVarianceAiPanel
        runId={RUN_ID}
        baselineRunId={BASELINE_ID}
        hasBaseline={true}
        initialResultOverride={sampleDigest({ ai: 'error' })}
      />,
    ).replaceAll('&amp;', '&');
    expect(errHtml).toContain(en.hrPayroll.variance.ai.status.error);
    expect(errHtml).toContain(en.hrPayroll.variance.ai.fallbackCta.error);

    const usedHtml = renderPanel(
      <HrPayrollVarianceAiPanel
        runId={RUN_ID}
        baselineRunId={BASELINE_ID}
        hasBaseline={true}
        initialResultOverride={sampleDigest({
          ai: 'used',
          moverCount: 55,
          truncated: true,
        })}
      />,
    ).replaceAll('&amp;', '&');
    expect(usedHtml).toContain(en.hrPayroll.variance.ai.status.used);
    expect(usedHtml).not.toContain('data-testid="hr-variance-ai-fallback-note"');
    expect(usedHtml).toContain('data-testid="hr-variance-ai-truncated"');
    expect(usedHtml).toContain('top 40 movers');
    expect(usedHtml).toContain('55 employee(s)');
  });

  it('invokes varianceDigest mutation with runId, baselineRunId, and locale on click', async () => {
    let capturedTree: ReactNode = null;
    function Probe() {
      hookDriver.inTargetComponent = true;
      hookDriver.stateCursor = 0;
      hookDriver.refCursor = 0;
      hookDriver.mutationCursor = 0;
      try {
        capturedTree = HrPayrollVarianceAiPanel({
          runId: RUN_ID,
          baselineRunId: BASELINE_ID,
          hasBaseline: true,
        });
        return capturedTree;
      } finally {
        hookDriver.inTargetComponent = false;
      }
    }

    renderPanel(<Probe />);
    const btn = findElement(capturedTree, (el) => el.props['data-testid'] === 'hr-variance-ai-btn');
    expect(btn).not.toBeNull();
    (btn!.props.onClick as () => void)();
    await hookDriver.mutations[0]?.inFlight;

    expect(cache.lastDigestCall).toEqual({
      runId: RUN_ID,
      baselineRunId: BASELINE_ID,
      lang: 'vi',
    });

    const afterHtml = renderPanel(<Probe />);
    expect(afterHtml).toContain('data-testid="hr-variance-ai-result"');
    expect(afterHtml).toContain('Đối chiếu kỳ 2026-03 với kỳ 2026-02');
  });

  it('keeps vi/en i18n parity for all hrPayroll.variance.ai keys and status/fallback maps', () => {
    const viAi = viMessages.hrPayroll.variance.ai;
    const enAi = en.hrPayroll.variance.ai;
    expect(Object.keys(viAi).sort()).toEqual(Object.keys(enAi).sort());
    expect(Object.keys(viAi.status).sort()).toEqual(Object.keys(enAi.status).sort());
    expect(Object.keys(viAi.fallbackCta).sort()).toEqual(Object.keys(enAi.fallbackCta).sort());
    expect(viMessages.aiMeter.features.hr_payroll_variance_digest).toBeTruthy();
    expect(en.aiMeter.features.hr_payroll_variance_digest).toBeTruthy();
  });
});
