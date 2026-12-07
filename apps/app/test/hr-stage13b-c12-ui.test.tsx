// SPDX-License-Identifier: AGPL-3.0-only
// UI & i18n tests for Stage 13B (#6741, #7049): BHXH C12 stale preview guard,
// history/entities LoadError rendering, >100 row truncation banner, and VI/EN parity.
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HrC12DiscrepancyRow, HrC12PreviewResult, HrC12SummaryResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

interface DrivenMutationSlot {
  isPending: boolean;
  error: unknown;
  variables: unknown;
  inFlight: Promise<void> | null;
}

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const c12Api = vi.hoisted(() => ({
  preview: vi.fn(),
  save: vi.fn(),
  confirm: vi.fn(),
  archive: vi.fn(),
  summary: vi.fn(),
  list: vi.fn(),
  legalEntitiesList: vi.fn(),
}));

const hookDriver = vi.hoisted(() => ({
  inTargetComponent: false,
  states: [] as unknown[],
  stateCursor: 0,
  refs: [] as Array<{ current: unknown }>,
  refCursor: 0,
  mutations: [] as DrivenMutationSlot[],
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
  };
});

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useMutation: ((options: {
      mutationFn?: (variables: unknown) => Promise<unknown>;
      onSuccess?: (data: unknown, variables: unknown) => Promise<unknown> | unknown;
      onError?: (err: unknown, variables: unknown) => Promise<unknown> | unknown;
    }) => {
      if (!hookDriver.inTargetComponent) {
        return actual.useMutation(options as Parameters<typeof actual.useMutation>[0]);
      }
      const idx = hookDriver.mutationCursor++;
      if (idx >= hookDriver.mutations.length) {
        hookDriver.mutations.push({ isPending: false, error: null, variables: undefined, inFlight: null });
      }
      const slot = hookDriver.mutations[idx] as DrivenMutationSlot;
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
              await options.onError?.(err, variables);
            }
          })();
        },
      };
    }) as typeof actual.useMutation,
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC({ defaultOptions: { queries: { retryOnMount: false } } });
  const api = {
    legalEntities: { list: c12Api.legalEntitiesList },
    hr: {
      payroll: {
        c12: {
          preview: c12Api.preview,
          save: c12Api.save,
          confirm: c12Api.confirm,
          archive: c12Api.archive,
          summary: c12Api.summary,
          list: c12Api.list,
        },
      },
    },
  };
  return {
    client: api,
    clientForOrg: () => api,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    queryClient: cache.current,
  };
});

const { HrBhxhC12ReconcilePanel } = await import('../src/components/hr-bhxh-c12-panel.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const ENTITY_A = '00000000-0000-7000-8000-000000000101';
const ENTITY_B = '00000000-0000-7000-8000-000000000102';

function makeRow(index: number): HrC12DiscrepancyRow {
  return {
    alias: `E${index}`,
    rowNumber: index,
    employeeId: null,
    employeeName: `Nhân viên ${index}`,
    matchedBy: 'employee_code',
    status: 'matched',
    c12Wage: '10000000',
    ludyWage: '10000000',
    wageDiff: '0',
    c12EmployeeContrib: '1050000',
    ludyEmployeeContrib: '1050000',
    employeeContribDiff: '0',
    c12EmployerContrib: '2150000',
    ludyEmployerContrib: '2150000',
    employerContribDiff: '0',
    note: null,
  };
}

function makePreview(rowCount: number, over: Partial<HrC12PreviewResult> = {}): HrC12PreviewResult {
  const rows = Array.from({ length: rowCount }, (_v, idx) => makeRow(idx + 1));
  return {
    legalEntityId: ENTITY_A,
    periodMonth: '2026-11',
    payrollRunId: null,
    payrollRunStatus: null,
    sourceFilename: 'c12.csv',
    fileSha256: 'a'.repeat(64),
    duplicateRecordId: null,
    usedInsuranceNumberMatch: false,
    counts: {
      totalC12Rows: rowCount,
      matchedCount: rowCount,
      baseMismatchCount: 0,
      missingOnLudyCount: 0,
      missingOnC12Count: 0,
    },
    totals: {
      c12TotalWage: '10000000',
      ludyTotalWage: '10000000',
      wageDiff: '0',
      c12TotalEmployeeContrib: '1050000',
      ludyTotalEmployeeContrib: '1050000',
      employeeContribDiff: '0',
      c12TotalEmployerContrib: '2150000',
      ludyTotalEmployerContrib: '2150000',
      employerContribDiff: '0',
    },
    rows,
    deterministicSummary: 'Khớp hoàn toàn.',
    ...over,
  };
}

const sampleLySummary: HrC12SummaryResult = {
  reconcileId: null,
  periodMonth: '2026-11',
  aiState: 'off',
  summary: 'Tóm tắt xác định: khớp toàn bộ.',
  deterministicSummary: 'Khớp hoàn toàn.',
  counts: {
    totalC12Rows: 105,
    matchedCount: 105,
    baseMismatchCount: 0,
    missingOnLudyCount: 0,
    missingOnC12Count: 0,
  },
  totals: {
    c12TotalWage: '10000000',
    ludyTotalWage: '10000000',
    wageDiff: '0',
    c12TotalEmployeeContrib: '1050000',
    ludyTotalEmployeeContrib: '1050000',
    employeeContribDiff: '0',
    c12TotalEmployerContrib: '2150000',
    ludyTotalEmployerContrib: '2150000',
    employerContribDiff: '0',
  },
};

function resetHooks() {
  hookDriver.inTargetComponent = false;
  hookDriver.states = [];
  hookDriver.stateCursor = 0;
  hookDriver.refs = [];
  hookDriver.refCursor = 0;
  hookDriver.mutations = [];
  hookDriver.mutationCursor = 0;
}

function wrap(ui: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

function findElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>>[] {
  const matches: ReactElement<Record<string, unknown>>[] = [];
  const walk = (n: ReactNode): void => {
    if (!n || typeof n === 'boolean' || typeof n === 'string' || typeof n === 'number') return;
    if (Array.isArray(n)) {
      for (const item of n) walk(item);
      return;
    }
    if (isValidElement(n)) {
      const el = n as ReactElement<Record<string, unknown>>;
      if (predicate(el)) matches.push(el);
      if (el.props && 'children' in el.props) walk(el.props.children as ReactNode);
    }
  };
  walk(node);
  return matches;
}

describe('HR Stage 13B BHXH C12 UI & i18n (#6741, #7049)', () => {
  beforeEach(() => {
    resetHooks();
    cache.current.clear();
    c12Api.preview.mockReset();
    c12Api.save.mockReset();
    c12Api.confirm.mockReset();
    c12Api.archive.mockReset();
    c12Api.summary.mockReset();
    c12Api.list.mockReset();
    c12Api.legalEntitiesList.mockReset();
  });

  it('keeps strict VI/EN key parity for hrDeclarations, c12, and pitFinalization without em/en dashes', () => {
    expect(Object.keys(viMessages.hrDeclarations).sort()).toEqual(Object.keys(en.hrDeclarations).sort());
    expect(Object.keys(viMessages.hrDeclarations.c12).sort()).toEqual(Object.keys(en.hrDeclarations.c12).sort());
    expect(Object.keys(viMessages.hrDeclarations.pitFinalization).sort()).toEqual(
      Object.keys(en.hrDeclarations.pitFinalization).sort(),
    );
    const combined = `${JSON.stringify(viMessages.hrDeclarations)} ${JSON.stringify(en.hrDeclarations)}`;
    expect(combined).not.toMatch(/[\u2013\u2014]/);
  });

  it('renders LoadError when historyQ or entitiesQ fails instead of false historyEmpty', () => {
    const histMsg = 'Không tải được lịch sử đối chiếu C12.';
    const histQuery = cache.current.getQueryCache().build(cache.current, {
      queryKey: ['hr', 'c12', 'list', 'org-a', ''],
      queryFn: () => Promise.reject(new Error(histMsg)),
    });
    histQuery.setState({
      ...histQuery.state,
      status: 'error',
      fetchStatus: 'idle',
      error: new Error(histMsg),
      errorUpdateCount: 1,
    });

    const htmlVi = wrap(<HrBhxhC12ReconcilePanel orgSlug="org-a" />, 'vi');
    expect(htmlVi).toContain('data-testid="load-error"');
    expect(htmlVi).toContain('data-testid="load-error-retry"');
    expect(htmlVi).toContain(histMsg);
    expect(htmlVi).not.toContain(viMessages.hrDeclarations.c12.historyEmpty);

    cache.current.clear();
    const entMsg = 'Không tải được danh sách pháp nhân.';
    const entQuery = cache.current.getQueryCache().build(cache.current, {
      queryKey: ['legalEntities', 'list', 'org-b'],
      queryFn: () => Promise.reject(new Error(entMsg)),
    });
    entQuery.setState({
      ...entQuery.state,
      status: 'error',
      fetchStatus: 'idle',
      error: new Error(entMsg),
      errorUpdateCount: 1,
    });

    const htmlEn = wrap(<HrBhxhC12ReconcilePanel orgSlug="org-b" />, 'en');
    expect(htmlEn).toContain('data-testid="load-error"');
    expect(htmlEn).toContain(entMsg);
  });

  it('clears stale preview and lySummary when entity, month, or insurance match changes, and renders >100 row truncation notice', async () => {
    cache.current.setQueryData(['legalEntities', 'list', 'org-a'], [
      { id: ENTITY_A, name: 'Công ty A' },
      { id: ENTITY_B, name: 'Công ty B' },
    ]);
    cache.current.setQueryData(['hr', 'c12', 'list', 'org-a', ''], { records: [] });

    c12Api.preview.mockResolvedValue(makePreview(105));
    c12Api.summary.mockResolvedValue(sampleLySummary);

    let capturedTree: ReactNode = null;
    function Probe({ orgSlug }: { orgSlug: string }) {
      hookDriver.inTargetComponent = true;
      hookDriver.stateCursor = 0;
      hookDriver.refCursor = 0;
      hookDriver.mutationCursor = 0;
      try {
        capturedTree = HrBhxhC12ReconcilePanel({ orgSlug });
        return capturedTree;
      } finally {
        hookDriver.inTargetComponent = false;
      }
    }

    const renderProbe = (locale: 'vi' | 'en' = 'vi') => wrap(<Probe orgSlug="org-a" />, locale);

    renderProbe('vi');
    const fileInput = findElements(capturedTree, (el) => el.props['data-testid'] === 'hr-c12-file')[0]!;
    const csvPayload = new TextEncoder().encode('Ho ten,Muc dong\nNguyen Van A,10000000').buffer;
    await (
      fileInput.props.onChange as (e: {
        target: { files: Array<{ name: string; size: number; arrayBuffer: () => Promise<ArrayBuffer> }>; value: string };
      }) => Promise<void>
    )({
      target: {
        files: [{ name: 'c12.csv', size: csvPayload.byteLength, arrayBuffer: async () => csvPayload }],
        value: 'c12.csv',
      },
    });
    await hookDriver.mutations[0]?.inFlight;

    let html = renderProbe('vi');
    expect(html).toContain('data-testid="hr-c12-save-btn"');
    expect(html).toContain('data-testid="hr-c12-ask-ly"');
    expect(html).toContain('data-testid="hr-c12-truncation-notice"');
    expect(html).toContain('100');
    expect(html).toContain('105');
    expect(html.match(/data-testid="hr-c12-row-/g)?.length).toBe(100);
    expect(html).not.toContain('data-testid="hr-c12-stale-preview-notice"');

    // Ask Ly so lySummary is populated, then change periodMonth -> both preview & lySummary must clear.
    const askLyBtn = findElements(capturedTree, (el) => el.props['data-testid'] === 'hr-c12-ask-ly')[0]!;
    (askLyBtn.props.onClick as () => void)();
    await hookDriver.mutations[4]?.inFlight;
    html = renderProbe('vi');
    expect(html).toContain('data-testid="hr-c12-ly-summary"');

    const monthInput = findElements(capturedTree, (el) => el.props['data-testid'] === 'hr-c12-month')[0]!;
    (monthInput.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '2026-10' } });
    html = renderProbe('vi');
    expect(html).toContain('data-testid="hr-c12-stale-preview-notice"');
    expect(html).not.toContain('data-testid="hr-c12-save-btn"');
    expect(html).not.toContain('data-testid="hr-c12-ask-ly"');
    expect(html).not.toContain('data-testid="hr-c12-ly-summary"');

    // Re-preview restores preview and clears stale notice.
    const repreviewBtn = findElements(capturedTree, (el) => el.props['data-testid'] === 'hr-c12-repreview')[0]!;
    (repreviewBtn.props.onClick as () => void)();
    await hookDriver.mutations[0]?.inFlight;
    html = renderProbe('en');
    expect(html).not.toContain('data-testid="hr-c12-stale-preview-notice"');
    expect(html).toContain('data-testid="hr-c12-save-btn"');
    expect(html).toContain('Showing the first 100 of 105 reconciliation rows.');

    // Toggling matchByInsuranceNumber clears preview and shows stale notice again.
    const matchCheckbox = findElements(capturedTree, (el) => el.props['data-testid'] === 'hr-c12-match-ins')[0]!;
    (matchCheckbox.props.onChange as (e: { target: { checked: boolean } }) => void)({ target: { checked: true } });
    html = renderProbe('en');
    expect(html).toContain('data-testid="hr-c12-stale-preview-notice"');
    expect(html).not.toContain('data-testid="hr-c12-save-btn"');

    // Re-preview, then changing legalEntityId clears preview as well.
    (findElements(capturedTree, (el) => el.props['data-testid'] === 'hr-c12-repreview')[0]!.props.onClick as () => void)();
    await hookDriver.mutations[0]?.inFlight;
    renderProbe('en');
    const entitySelect = findElements(capturedTree, (el) => el.props['data-testid'] === 'hr-c12-entity')[0]!;
    (entitySelect.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: ENTITY_B } });
    html = renderProbe('en');
    expect(html).toContain('data-testid="hr-c12-stale-preview-notice"');
    expect(html).not.toContain('data-testid="hr-c12-save-btn"');
  });
});
