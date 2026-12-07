// SPDX-License-Identifier: AGPL-3.0-only
// SSR, i18n, and helper tests for HR Stage 11E Payroll VietQR Panel (#7023).
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HrPayrollVietQrList } from '@ludy/kernel-contract';
import { vietQrForBank } from '@ludy/l10n-vn';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { KERNEL_ERROR_CODES } from '../src/lib/kernel-errors.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const vietqrListMock = vi.hoisted(() => vi.fn());
const hookDriver = vi.hoisted(() => ({
  inTargetComponent: false,
  states: [] as unknown[],
  stateCursor: 0,
  refs: [] as Array<{ current: unknown }>,
  refCursor: 0,
  mutations: [] as Array<{ isPending: boolean; error: unknown; variables: unknown; inFlight: Promise<void> | null }>,
  mutationCursor: 0,
  effects: [] as Array<{ deps: unknown[] | undefined; cleanup?: () => void }>,
  effectCursor: 0,
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: (<S,>(initialState?: S | (() => S)) => {
      if (!hookDriver.inTargetComponent) return actual.useState(initialState as S);
      const idx = hookDriver.stateCursor++;
      if (idx >= hookDriver.states.length) {
        hookDriver.states.push(typeof initialState === 'function' ? (initialState as () => S)() : initialState);
      }
      const setState = (action: S | ((prev: S) => S)) => {
        const prev = hookDriver.states[idx] as S;
        hookDriver.states[idx] = typeof action === 'function' ? (action as (p: S) => S)(prev) : action;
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
    useEffect: ((effect: () => void | (() => void), deps?: unknown[]) => {
      if (!hookDriver.inTargetComponent) return actual.useEffect(effect, deps);
      const idx = hookDriver.effectCursor++;
      const prev = hookDriver.effects[idx];
      const changed =
        !prev ||
        !deps ||
        !prev.deps ||
        deps.length !== prev.deps.length ||
        deps.some((d, i) => !Object.is(d, prev.deps![i]));
      if (changed) {
        prev?.cleanup?.();
        const cleanup = effect();
        hookDriver.effects[idx] = { deps, ...(typeof cleanup === 'function' ? { cleanup } : {}) };
      }
    }) as typeof actual.useEffect,
  };
});

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useMutation: ((options: {
      mutationFn?: (variables: unknown) => Promise<unknown>;
      onSuccess?: (data: unknown, variables: unknown) => Promise<unknown> | unknown;
    }) => {
      if (!hookDriver.inTargetComponent) {
        return actual.useMutation(options as Parameters<typeof actual.useMutation>[0]);
      }
      const idx = hookDriver.mutationCursor++;
      if (idx >= hookDriver.mutations.length) {
        hookDriver.mutations.push({ isPending: false, error: null, variables: undefined, inFlight: null });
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
          vietqrList: vietqrListMock,
        },
      },
    },
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    queryClient: cache.current,
  };
});

const { HrPayrollVietQrPanel, filterVietQrItems } = await import('../src/components/hr-payroll-vietqr-panel.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const RUN_ID = '00000000-0000-7000-8000-000000000201';
const EMP_READY = '00000000-0000-7000-8000-000000000211';
const EMP_CAKE = '00000000-0000-7000-8000-000000000212';
const EMP_NO_ACCT = '00000000-0000-7000-8000-000000000213';

function sampleList(): HrPayrollVietQrList {
  const qrPayload = vietQrForBank('VCB', {
    accountNumber: '1020304050',
    amount: '15000000',
    memo: 'LUONG032026',
  });
  return {
    runId: RUN_ID,
    month: '2026-03',
    memo: 'LUONG032026',
    total: '24500000',
    readyTotal: '15000000',
    readyCount: 1,
    skippedCount: 2,
    items: [
      {
        employeeId: EMP_READY,
        displayName: 'Nguyễn Văn An',
        bankCode: 'VCB',
        bankShortName: 'Vietcombank',
        napasBin: '970436',
        maskedAccount: '******4050',
        accountNumber: '1020304050',
        amount: '15000000',
        memo: 'LUONG032026',
        status: 'ready',
        qrPayload,
      },
      {
        employeeId: EMP_CAKE,
        displayName: 'Trần Thị Bình',
        bankCode: 'CAKE',
        bankShortName: 'Cake by VPBank',
        napasBin: null,
        maskedAccount: '******4567',
        accountNumber: '0901234567',
        amount: '9500000',
        memo: 'LUONG032026',
        status: 'unsupported_bank_bin',
        qrPayload: null,
      },
      {
        employeeId: EMP_NO_ACCT,
        displayName: 'Lê Văn Cường',
        bankCode: 'TCB',
        bankShortName: 'Techcombank',
        napasBin: '970407',
        maskedAccount: null,
        accountNumber: null,
        amount: '8000000',
        memo: 'LUONG032026',
        status: 'missing_account',
        qrPayload: null,
      },
    ],
  };
}

describe('HR Stage 11E Payroll VietQR Panel UI & i18n (#7023)', () => {
  beforeEach(() => {
    hookDriver.inTargetComponent = false;
    hookDriver.states = [];
    hookDriver.stateCursor = 0;
    hookDriver.refs = [];
    hookDriver.refCursor = 0;
    hookDriver.mutations = [];
    hookDriver.mutationCursor = 0;
    hookDriver.effects = [];
    hookDriver.effectCursor = 0;
    cache.current.clear();
    vietqrListMock.mockReset();
  });

  it('has complete vi and en translations, command labels, and error codes without em/en dashes', () => {
    expect(Object.keys(viMessages.hrPayroll.vietqr).sort()).toEqual(Object.keys(en.hrPayroll.vietqr).sort());
    expect(Object.keys(viMessages.hrPayroll.vietqr.status).sort()).toEqual(
      Object.keys(en.hrPayroll.vietqr.status).sort(),
    );
    expect(Object.keys(viMessages.hrPayroll.vietqr.fallbackHint).sort()).toEqual(
      Object.keys(en.hrPayroll.vietqr.fallbackHint).sort(),
    );
    expect(viMessages.commands.hr.payroll.vietqr.list).toBeTruthy();
    expect(en.commands.hr.payroll.vietqr.list).toBeTruthy();
    expect(KERNEL_ERROR_CODES).toContain('HR_VIETQR_TOO_MANY_PEOPLE');
    expect(viMessages.kernelErrors.codes.HR_VIETQR_TOO_MANY_PEOPLE).toBeTruthy();
    expect(en.kernelErrors.codes.HR_VIETQR_TOO_MANY_PEOPLE).toBeTruthy();

    const combined = `${JSON.stringify(viMessages.hrPayroll.vietqr)} ${JSON.stringify(en.hrPayroll.vietqr)} ${viMessages.commands.hr.payroll.vietqr.list} ${en.commands.hr.payroll.vietqr.list}`;
    expect(combined).not.toMatch(/[\u2013\u2014]/);
  });

  it('renders trigger button and disclaimer on mount without calling sealed vietqrList query automatically', () => {
    setActiveLocale('vi');
    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrPayrollVietQrPanel runId={RUN_ID} month="2026-03" />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(vietqrListMock).not.toHaveBeenCalled();
    expect(html).toContain('data-testid="hr-payroll-vietqr-panel"');
    expect(html).toContain('data-testid="hr-vietqr-generate"');
    expect(html).toContain('data-testid="hr-vietqr-disclaimer"');
    expect(html).toContain('max-md:min-h-11');
    expect(html).not.toContain('data-testid="hr-vietqr-results"');
  });

  it('renders VietQR SVGs, masked accounts by default, and fallback hints in vi and en', () => {
    const sample = sampleList();
    setActiveLocale('vi');
    const htmlVi = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrPayrollVietQrPanel runId={RUN_ID} month="2026-03" dataOverride={sample} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(htmlVi).toContain('data-testid="hr-vietqr-summary"');
    expect(htmlVi).toContain('LUONG032026');
    expect(htmlVi).toContain(`data-testid="hr-vietqr-svg-${EMP_READY}"`);
    expect(htmlVi).toContain('role="img"');
    expect(htmlVi).toContain('******4050');
    expect(htmlVi).not.toContain('1020304050');
    expect(htmlVi).toContain(`data-testid="hr-vietqr-fallback-${EMP_CAKE}"`);
    expect(htmlVi).toContain(`data-testid="hr-vietqr-fallback-${EMP_NO_ACCT}"`);
    expect(htmlVi).toContain('min-w-0 flex-col');
    expect(htmlVi).toContain('min-w-0 break-all');

    setActiveLocale('en');
    const htmlEn = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrPayrollVietQrPanel runId={RUN_ID} month="2026-03" dataOverride={sample} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(htmlEn).toContain(en.hrPayroll.vietqr.title);
    expect(htmlEn).toContain(en.hrPayroll.vietqr.status.unsupported_bank_bin);
    expect(htmlEn).toContain(en.hrPayroll.vietqr.status.missing_account);
  });

  it('filters items by status and bank code', () => {
    const { items } = sampleList();
    expect(filterVietQrItems(items, 'all', '')).toHaveLength(3);
    expect(filterVietQrItems(items, 'ready', '').map((i) => i.employeeId)).toEqual([EMP_READY]);
    expect(filterVietQrItems(items, 'attention', '').map((i) => i.employeeId)).toEqual([EMP_CAKE, EMP_NO_ACCT]);
    expect(filterVietQrItems(items, 'all', 'CAKE').map((i) => i.employeeId)).toEqual([EMP_CAKE]);
  });

  it('guards in-flight vietqrList responses when runId changes before resolution', async () => {
    let resolveDeferred!: (res: HrPayrollVietQrList) => void;
    vietqrListMock.mockImplementationOnce(
      () =>
        new Promise<HrPayrollVietQrList>((resolve) => {
          resolveDeferred = resolve;
        }),
    );

    let capturedTree: ReactNode = null;
    function Probe({ runId, month }: { runId: string; month: string }) {
      hookDriver.inTargetComponent = true;
      hookDriver.stateCursor = 0;
      hookDriver.refCursor = 0;
      hookDriver.mutationCursor = 0;
      hookDriver.effectCursor = 0;
      try {
        capturedTree = HrPayrollVietQrPanel({ runId, month });
        return capturedTree;
      } finally {
        hookDriver.inTargetComponent = false;
      }
    }

    const findGenerate = (node: ReactNode): ReactElement<Record<string, unknown>> | null => {
      if (!node || typeof node !== 'object') return null;
      if (Array.isArray(node)) {
        for (const item of node) {
          const hit = findGenerate(item);
          if (hit) return hit;
        }
        return null;
      }
      if (isValidElement(node)) {
        const el = node as ReactElement<Record<string, unknown>>;
        if (el.props['data-testid'] === 'hr-vietqr-generate') return el;
        return findGenerate(el.props.children as ReactNode);
      }
      return null;
    };

    const runA = RUN_ID;
    const runB = '00000000-0000-7000-8000-000000000299';
    setActiveLocale('vi');
    renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe runId={runA} month="2026-03" />
        </I18nProvider>
      </QueryClientProvider>,
    );

    const generateBtn = findGenerate(capturedTree)!;
    (generateBtn.props.onClick as () => void)();
    const inFlightA = hookDriver.mutations[0]?.inFlight;

    // Switch runId before the in-flight response resolves.
    renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe runId={runB} month="2026-04" />
        </I18nProvider>
      </QueryClientProvider>,
    );

    resolveDeferred(sampleList());
    await inFlightA;

    const htmlAfterStaleResolve = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <Probe runId={runB} month="2026-04" />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(htmlAfterStaleResolve).not.toContain('data-testid="hr-vietqr-results"');
    expect(htmlAfterStaleResolve).not.toContain('Nguyễn Văn An');
  });
});
