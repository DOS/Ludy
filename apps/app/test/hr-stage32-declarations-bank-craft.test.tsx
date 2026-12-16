// SPDX-License-Identifier: AGPL-3.0-only
// Stage 32 S32-2 UI/UX craft tests for /hr/declarations and /hr/bank-templates (#9451):
// shape-matched zero-CLS skeletons (aria-busy="true", never role="status"), row-scoped loading,
// optimistic UI + toast() + cross-org startedOrg/mountedRef rollback guards, DataTable scrollFade/stickyFirstCol/stacked,
// flattened nested cards/borders, 44x44px mobile targets, print:[contain:none], Ly copy & VI/EN i18n parity.
import { QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HR_VN_BANK_PRESETS,
  type HrBankTemplate,
  type HrBankTemplateWritten,
  type HrBhxhPackSummary,
  type HrC12ListResult,
  type HrC12ReconcileView,
  type HrDeclarationDocument,
  type HrFilingPackSummary,
  type HrLaborCheckResult,
  type HrPitAnnualPackSummary,
  type HrPitFinalizationActionResult,
  type HrPitFinalizationItemView,
  type HrPitFinalizationListResult,
  type HrPitFinalizationSummaryResult,
  type HrPitFinalizationSyncResult,
  type HrPitFinalizationSyncSignResult,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  toastSpy: vi.fn(),
  saveBase64FileSpy: vi.fn(),
  uploadSignPdfSpy: vi.fn(),
  apiFetchImpl: null as null | ((path: string) => Promise<Response>),
  laborCheckImpl: null as null | (() => Promise<HrLaborCheckResult>),
  bankListImpl: null as null | (() => Promise<HrBankTemplate[]>),
  bankCreateImpl: null as null | ((input: unknown) => Promise<HrBankTemplateWritten>),
  bankEditImpl: null as null | ((input: unknown) => Promise<HrBankTemplateWritten>),
  bankDeleteImpl: null as null | ((input: { templateId: string }) => Promise<HrBankTemplateWritten>),
  pitListImpl: null as null | ((input: unknown) => Promise<HrPitFinalizationListResult>),
  pitUpdateImpl: null as null | ((input: unknown) => Promise<HrPitFinalizationActionResult>),
  pitSyncImpl: null as null | (() => Promise<HrPitFinalizationSyncResult>),
  pitSyncSignImpl: null as null | (() => Promise<HrPitFinalizationSyncSignResult>),
  pitPdfImpl: null as null | ((input: unknown) => Promise<{
    filename: string;
    title: string;
    pdfBase64: string;
    employeeEmail: string | null;
  }>),
  pitSummaryImpl: null as null | (() => Promise<HrPitFinalizationSummaryResult>),
  pitAttachEnvelopeImpl: null as null | ((input: unknown) => Promise<HrPitFinalizationActionResult>),
  c12ListImpl: null as null | (() => Promise<HrC12ListResult>),
  c12PreviewImpl: null as null | (() => Promise<never>),
  c12ConfirmImpl: null as null | ((input: { reconcileId: string }) => Promise<HrC12ReconcileView>),
  c12ArchiveImpl: null as null | ((input: { reconcileId: string }) => Promise<HrC12ReconcileView>),
  filingPackSummaryImpl: null as null | (() => Promise<HrFilingPackSummary>),
  filingPackExportImpl: null as null | (() => Promise<{ filename: string; mimeType: string; xlsxBase64: string }>),
  bhxhPackSummaryImpl: null as null | (() => Promise<HrBhxhPackSummary>),
  bhxhPackExportImpl: null as null | (() => Promise<{ filename: string; mimeType: string; xlsxBase64: string }>),
  pitAnnualPackSummaryImpl: null as null | (() => Promise<HrPitAnnualPackSummary>),
  pitAnnualPackExportImpl: null as null | (() => Promise<{ filename: string; mimeType: string; xlsxBase64: string }>),
  batchIssue03Impl: null as null | (() => Promise<{ issuedCount: number; skippedCount: number }>),
  glReadImpl: null as null | (() => Promise<never>),
  bhxhReadImpl: null as null | (() => Promise<never>),
  pitAnnualReconcileImpl: null as null | (() => Promise<never>),
  routerSlug: 'org-a',
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr', 'finance', 'sign'], aiEnabled: false }),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['hr', 'finance', 'sign'],
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: testState.routerSlug }),
  Link: ({ children, to, params, ...rest }: Record<string, unknown>) => {
    const p = (params ?? {}) as Record<string, string>;
    const href = String(to ?? '').replace(/\$(\w+)/g, (_m, k: string) => p[k] ?? '');
    return (
      <a href={href} {...rest}>
        {children as never}
      </a>
    );
  },
}));

vi.mock('../src/lib/toast.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/toast.ts')>();
  return {
    ...actual,
    toast: (...args: Parameters<typeof actual.toast>) => {
      testState.toastSpy(...args);
      return actual.toast(...args);
    },
  };
});

vi.mock('../src/lib/save-file.ts', () => ({
  saveBase64File: (...args: unknown[]) => testState.saveBase64FileSpy(...args),
}));

vi.mock('../src/lib/sign-api.ts', () => ({
  uploadSignPdf: (...args: unknown[]) => testState.uploadSignPdfSpy(...args),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { getCurrentOrg } = await import('../src/lib/http-fetch.ts');
  testState.queryClient = new QC({
    defaultOptions: {
      queries: { retry: false, retryOnMount: false },
      mutations: { retry: false },
    },
  });

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const joined = path.join('.');
            const queryKey = opts?.input !== undefined ? [...path, opts.input] : path;
            if (joined === 'hr.payroll.bankTemplates.list') {
              return {
                queryKey,
                queryFn: async () => {
                  if (testState.bankListImpl) return testState.bankListImpl();
                  return new Promise<HrBankTemplate[]>(() => undefined);
                },
              };
            }
            if (joined === 'hr.declarations.pitFinalization.list') {
              return {
                queryKey,
                queryFn: async () => {
                  if (testState.pitListImpl) return testState.pitListImpl(opts?.input);
                  return new Promise<HrPitFinalizationListResult>(() => undefined);
                },
              };
            }
            if (joined === 'legalEntities.list') {
              return {
                queryKey,
                queryFn: async () => [{ id: LE_ID, name: 'Công ty Mẫu' }],
              };
            }
            return {
              queryKey,
              queryFn: () => new Promise(() => undefined),
            };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });

  const api = {
    legalEntities: {
      list: async () => [{ id: LE_ID, name: 'Công ty Mẫu' }],
    },
    sign: {
      envelope: {
        create: async () => ({ envelopeId: ENVELOPE_ID }),
      },
      signer: {
        add: async () => ({ signerId: '00000000-0000-7000-8000-000000009499' }),
      },
    },
    hr: {
      payroll: {
        bankTemplates: {
          create: async (input: unknown) => {
            if (!testState.bankCreateImpl) throw new Error('bankCreateImpl not set');
            return testState.bankCreateImpl(input);
          },
          edit: async (input: unknown) => {
            if (!testState.bankEditImpl) throw new Error('bankEditImpl not set');
            return testState.bankEditImpl(input);
          },
          delete: async (input: { templateId: string }) => {
            if (!testState.bankDeleteImpl) throw new Error('bankDeleteImpl not set');
            return testState.bankDeleteImpl(input);
          },
        },
        laborCheck: async () => {
          if (testState.laborCheckImpl) return testState.laborCheckImpl();
          return new Promise<HrLaborCheckResult>(() => undefined);
        },
        c12: {
          list: async () => {
            if (testState.c12ListImpl) return testState.c12ListImpl();
            return new Promise<HrC12ListResult>(() => undefined);
          },
          preview: async () => {
            if (testState.c12PreviewImpl) return testState.c12PreviewImpl();
            return new Promise(() => undefined);
          },
          save: vi.fn(),
          confirm: async (input: { reconcileId: string }) => {
            if (!testState.c12ConfirmImpl) throw new Error('c12ConfirmImpl not set');
            return testState.c12ConfirmImpl(input);
          },
          archive: async (input: { reconcileId: string }) => {
            if (!testState.c12ArchiveImpl) throw new Error('c12ArchiveImpl not set');
            return testState.c12ArchiveImpl(input);
          },
          summary: vi.fn(),
        },
        filingPack: {
          summary: async () => {
            if (testState.filingPackSummaryImpl) return testState.filingPackSummaryImpl();
            return new Promise<HrFilingPackSummary>(() => undefined);
          },
          export: async () => {
            if (!testState.filingPackExportImpl) throw new Error('filingPackExportImpl not set');
            return testState.filingPackExportImpl();
          },
        },
        bhxhPack: {
          summary: async () => {
            if (testState.bhxhPackSummaryImpl) return testState.bhxhPackSummaryImpl();
            return new Promise<HrBhxhPackSummary>(() => undefined);
          },
          export: async () => {
            if (!testState.bhxhPackExportImpl) throw new Error('bhxhPackExportImpl not set');
            return testState.bhxhPackExportImpl();
          },
        },
        pitAnnual: {
          summary: async () => {
            if (testState.pitAnnualPackSummaryImpl) return testState.pitAnnualPackSummaryImpl();
            return new Promise<HrPitAnnualPackSummary>(() => undefined);
          },
          export: async () => {
            if (!testState.pitAnnualPackExportImpl) throw new Error('pitAnnualPackExportImpl not set');
            return testState.pitAnnualPackExportImpl();
          },
          reconcile: async () => {
            if (testState.pitAnnualReconcileImpl) return testState.pitAnnualReconcileImpl();
            return new Promise(() => undefined);
          },
          explain: vi.fn(),
        },
        pitFinalization: {
          batchIssue03: async () => {
            if (!testState.batchIssue03Impl) throw new Error('batchIssue03Impl not set');
            return testState.batchIssue03Impl();
          },
        },
        glReconcile: {
          read: async () => {
            if (testState.glReadImpl) return testState.glReadImpl();
            return new Promise(() => undefined);
          },
          explain: vi.fn(),
        },
        bhxhReconcile: {
          read: async () => {
            if (testState.bhxhReadImpl) return testState.bhxhReadImpl();
            return new Promise(() => undefined);
          },
          explain: vi.fn(),
        },
      },
      declarations: {
        pitFinalization: {
          sync: async () => {
            if (!testState.pitSyncImpl) throw new Error('pitSyncImpl not set');
            return testState.pitSyncImpl();
          },
          syncSign: async () => {
            if (!testState.pitSyncSignImpl) throw new Error('pitSyncSignImpl not set');
            return testState.pitSyncSignImpl();
          },
          update: async (input: unknown) => {
            if (!testState.pitUpdateImpl) throw new Error('pitUpdateImpl not set');
            return testState.pitUpdateImpl(input);
          },
          pdf: async (input: unknown) => {
            if (!testState.pitPdfImpl) throw new Error('pitPdfImpl not set');
            return testState.pitPdfImpl(input);
          },
          summary: async () => {
            if (!testState.pitSummaryImpl) throw new Error('pitSummaryImpl not set');
            return testState.pitSummaryImpl();
          },
          attachEnvelope: async (input: unknown) => {
            if (!testState.pitAttachEnvelopeImpl) throw new Error('pitAttachEnvelopeImpl not set');
            return testState.pitAttachEnvelopeImpl(input);
          },
        },
      },
    },
  };

  return {
    orpc: node([]),
    client: api,
    clientForOrg: () => api,
    apiFetch: async (path: string) => {
      if (testState.apiFetchImpl) return testState.apiFetchImpl(path);
      return new Promise<Response>(() => undefined);
    },
    queryClient: testState.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    getCurrentOrg,
    isStepUpRequired: () => false,
  };
});

// Bootstrap scoped DOM once before importing react-dom/client so React 19 binds FakeDomNode cleanly.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { HrDeclarationsContent } = await import('../src/routes/hr-declarations.tsx');
const { HrBankTemplatesContent, HrBankTemplatesPage } = await import('../src/routes/hr-bank-templates.tsx');
const { HrBhxhC12ReconcilePanel } = await import('../src/components/hr-bhxh-c12-panel.tsx');
const { HrBhxhFundPackCard } = await import('../src/components/hr-bhxh-fund-pack-card.tsx');
const { HrFilingPackCard } = await import('../src/components/hr-filing-pack-card.tsx');
const { HrPitAnnualPackCard } = await import('../src/components/hr-pit-annual-pack-card.tsx');
const {
  HrPitFinalizationPanel,
  applyOptimisticPitUpdate,
  rollbackOptimisticPitUpdate,
} = await import('../src/components/hr-pit-finalization-panel.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { currentToasts, dismissToast } = await import('../src/lib/toast.ts');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') {
    node.type = 'text';
  }
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function selectOption(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

async function waitUntil(
  predicate: () => boolean,
  label: string,
  maxAttempts = 60,
): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const LE_ID = '00000000-0000-7000-8000-000000009401';
const TPL_1_ID = '00000000-0000-7000-8000-000000009411';
const TPL_2_ID = '00000000-0000-7000-8000-000000009412';
const TPL_NEW_ID = '00000000-0000-7000-8000-000000009413';
const PIT_1_ID = '00000000-0000-7000-8000-000000009421';
const PIT_2_ID = '00000000-0000-7000-8000-000000009422';
const PIT_3_ID = '00000000-0000-7000-8000-000000009423';
const EMP_1_ID = '00000000-0000-7000-8000-000000009431';
const EMP_2_ID = '00000000-0000-7000-8000-000000009432';
const EMP_3_ID = '00000000-0000-7000-8000-000000009433';
const ENVELOPE_ID = '00000000-0000-7000-8000-000000009441';
const C12_1_ID = '00000000-0000-7000-8000-000000009451';
const C12_2_ID = '00000000-0000-7000-8000-000000009452';
const C12_3_ID = '00000000-0000-7000-8000-000000009453';

function makeBankTemplate(over: Partial<HrBankTemplate> = {}): HrBankTemplate {
  return {
    id: TPL_1_ID,
    legalEntityId: LE_ID,
    name: 'Vietcombank',
    layout: HR_VN_BANK_PRESETS.VCB.layout,
    updatedAt: '2026-12-16T00:00:00.000Z',
    ...over,
  };
}

function makePitItem(over: Partial<HrPitFinalizationItemView> = {}): HrPitFinalizationItemView {
  return {
    id: PIT_1_ID,
    taxYear: 2026,
    employeeId: EMP_1_ID,
    employeeName: 'Nguyễn Thị An',
    legalEntityId: LE_ID,
    departmentName: 'Kế toán',
    employeeStatus: 'active',
    startedOn: '2024-01-01',
    endedOn: null,
    eligibilityStatus: 'eligible',
    authorizationStatus: 'pending_employee',
    singleIncomeAttested: true,
    continuous12m: true,
    employeeNote: null,
    hrNote: null,
    signEnvelopeId: null,
    signedPdfFileId: null,
    certificate03Issued: false,
    certificate03Ref: null,
    attestedAt: '2026-12-10T00:00:00.000Z',
    decidedBy: null,
    decidedByName: null,
    decidedAt: null,
    erased: false,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    ...over,
  };
}

function makePitListResult(items: HrPitFinalizationItemView[]): HrPitFinalizationListResult {
  return {
    taxYear: 2026,
    signEnabled: true,
    items,
    counts: {
      total: items.length,
      eligible: items.filter((i) => i.eligibilityStatus === 'eligible').length,
      ineligible: items.filter((i) => i.eligibilityStatus !== 'eligible').length,
      unverified: 0,
      authorized: items.filter((i) => i.authorizationStatus === 'authorized').length,
      pendingEmployee: items.filter((i) => i.authorizationStatus === 'pending_employee').length,
      pendingSign: items.filter((i) => i.authorizationStatus === 'pending_sign').length,
      notRequested: items.filter((i) => i.authorizationStatus === 'not_requested').length,
      declinedOrNotApplicable: items.filter(
        (i) => i.authorizationStatus === 'declined' || i.authorizationStatus === 'not_applicable',
      ).length,
      certificate03Issued: items.filter((i) => i.certificate03Issued).length,
    },
  };
}

function makeC12Record(over: Partial<HrC12ReconcileView> = {}): HrC12ReconcileView {
  return {
    id: C12_1_ID,
    legalEntityId: LE_ID,
    periodMonth: '2026-11',
    payrollRunId: null,
    sourceFilename: 'c12-thang-11.csv',
    fileSha256: 'a'.repeat(64),
    status: 'previewed',
    counts: {
      totalC12Rows: 10,
      matchedCount: 10,
      baseMismatchCount: 0,
      missingOnLudyCount: 0,
      missingOnC12Count: 0,
    },
    totals: {
      c12TotalWage: '100000000',
      ludyTotalWage: '100000000',
      wageDiff: '0',
      c12TotalEmployeeContrib: '10500000',
      ludyTotalEmployeeContrib: '10500000',
      employeeContribDiff: '0',
      c12TotalEmployerContrib: '21500000',
      ludyTotalEmployerContrib: '21500000',
      employerContribDiff: '0',
    },
    discrepancies: [],
    reconciledBy: null,
    confirmedAt: null,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    ...over,
  };
}

function sampleDeclarationDoc(): HrDeclarationDocument {
  return {
    kind: 'kk',
    notice: 'Bảng kê để khai báo',
    notSent: 'Ludy không nộp và không ký tờ khai.',
    layout: { form: '05/KK-TNCN', version: 'ludy-hr-05kk/1' },
    draft: null,
    title: 'Bảng kê 05/KK-TNCN',
    header: [{ label: 'Đơn vị', value: 'Công ty Mẫu' }],
    sheets: [
      {
        name: 's1',
        title: 'Chi tiết',
        columns: [
          { key: 'name', header: 'Họ tên', kind: 'text' },
          { key: 'tax', header: 'Thuế TNCN', kind: 'money' },
        ],
        rows: [{ name: 'Nguyễn Văn A', tax: '500000' }],
      },
    ],
    notes: ['Ghi chú'],
    used: { months: ['2026-01'] },
  };
}

function renderSsr(ui: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.queryClient}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

function collectLeafKeys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object') return [prefix];
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') out.push(key);
    else out.push(...collectLeafKeys(v, key));
  }
  return out.sort();
}

function collectLeafValues(obj: unknown): string[] {
  if (typeof obj === 'string') return [obj];
  if (!obj || typeof obj !== 'object') return [];
  const out: string[] = [];
  for (const v of Object.values(obj)) {
    out.push(...collectLeafValues(v));
  }
  return out;
}

const domHarness = createScopedDomHarness();

function installDownloadMocks() {
  const docObj = globalThis.document as unknown as {
    createElement: (tag: string) => FakeDomNode;
  };
  const origCreate = docObj.createElement;
  const createdLinks: Array<{ click: ReturnType<typeof vi.fn>; node: FakeDomNode }> = [];
  docObj.createElement = (tag: string) => {
    const node = origCreate(tag);
    if (tag.toLowerCase() === 'a') {
      const click = vi.fn();
      (node as unknown as { click: () => void; remove: () => void; download?: string; href?: string; rel?: string }).click = click;
      (node as unknown as { remove: () => void }).remove = () => {
        node.parentNode?.removeChild(node);
      };
      createdLinks.push({ click, node });
    }
    return node;
  };
  const origUrl = globalThis.URL;
  const fakeUrl = Object.assign(Object.create(origUrl), {
    createObjectURL: vi.fn(() => 'blob:mock-url'),
    revokeObjectURL: vi.fn(),
  });
  (globalThis as unknown as { URL: typeof URL }).URL = fakeUrl;
  const printSpy = vi.fn();
  const printGlobal = globalThis as unknown as { print?: (() => void) | undefined };
  const hasOwnPrint = Object.hasOwn(printGlobal, 'print');
  const origPrint = printGlobal.print;
  printGlobal.print = printSpy;
  return {
    createdLinks,
    printSpy,
    restore: () => {
      (globalThis as unknown as { URL: typeof URL }).URL = origUrl;
      if (hasOwnPrint) printGlobal.print = origPrint;
      else delete printGlobal.print;
    },
  };
}

describe('Stage 32 S32-2 /hr/declarations and /hr/bank-templates UI/UX craft (#9451)', () => {
  let restoreUrls: (() => void) | null = null;

  beforeEach(() => {
    setActiveLocale('vi');
    setCurrentOrg('org-a');
    testState.routerSlug = 'org-a';
    testState.queryClient.clear();
    testState.toastSpy.mockReset();
    testState.saveBase64FileSpy.mockReset();
    testState.uploadSignPdfSpy.mockReset();
    testState.apiFetchImpl = null;
    testState.laborCheckImpl = null;
    testState.bankListImpl = null;
    testState.bankCreateImpl = null;
    testState.bankEditImpl = null;
    testState.bankDeleteImpl = null;
    testState.pitListImpl = null;
    testState.pitUpdateImpl = null;
    testState.pitSyncImpl = null;
    testState.pitSyncSignImpl = null;
    testState.pitPdfImpl = null;
    testState.pitSummaryImpl = null;
    testState.pitAttachEnvelopeImpl = null;
    testState.c12ListImpl = null;
    testState.c12PreviewImpl = null;
    testState.c12ConfirmImpl = null;
    testState.c12ArchiveImpl = null;
    testState.filingPackSummaryImpl = null;
    testState.filingPackExportImpl = null;
    testState.bhxhPackSummaryImpl = null;
    testState.bhxhPackExportImpl = null;
    testState.pitAnnualPackSummaryImpl = null;
    testState.pitAnnualPackExportImpl = null;
    testState.batchIssue03Impl = null;
    testState.glReadImpl = null;
    testState.bhxhReadImpl = null;
    testState.pitAnnualReconcileImpl = null;
    for (const id of currentToasts().map((item) => item.id)) dismissToast(id);
  });

  afterEach(async () => {
    restoreUrls?.();
    restoreUrls = null;
    await domHarness.teardownScopedDom();
    setCurrentOrg('org-a');
    for (const id of currentToasts().map((item) => item.id)) dismissToast(id);
  });

  it('renders shape-matched zero-CLS skeletons (aria-busy="true", never role="status") across all 10 loader sites', async () => {
    // Static SSR pending sites (C12 history, PIT finalization, Bank templates)
    const c12Html = renderSsr(<HrBhxhC12ReconcilePanel orgSlug="org-a" />);
    expect(c12Html).toContain('data-testid="hr-c12-history-skeleton"');
    expect(c12Html).toContain('aria-busy="true"');
    expect(c12Html).not.toContain('role="status"');
    expect(c12Html).not.toContain(viMessages.hrDeclarations.c12.historyEmpty);

    const pitFinHtml = renderSsr(<HrPitFinalizationPanel orgSlug="org-a" />);
    expect(pitFinHtml).toContain('data-testid="hr-pit-finalization-skeleton"');
    expect(pitFinHtml).toContain('aria-busy="true"');
    expect(pitFinHtml).not.toContain('role="status"');

    const bankHtml = renderSsr(<HrBankTemplatesContent />);
    expect(bankHtml).toContain('data-testid="hr-bank-templates-skeleton"');
    expect(bankHtml).toContain('aria-busy="true"');
    expect(bankHtml).not.toContain('role="status"');

    // Interactive mounted pending sites (pack cards, reconcile panels, declarations view/Ly check)
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrDeclarationsContent orgSlug="org-a" />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const expectedSkeletonTestIds = [
      'hr-filing-pack-skeleton',
      'hr-bhxh-pack-skeleton',
      'hr-pit-annual-pack-skeleton',
      'hr-gl-reconcile-skeleton',
      'hr-bhxh-fund-reconcile-skeleton',
      'hr-pit-annual-reconcile-skeleton',
      'hr-c12-history-skeleton',
      'hr-pit-finalization-skeleton',
    ];
    for (const tid of expectedSkeletonTestIds) {
      const el = container.querySelector(`[data-testid="${tid}"]`);
      expect(el, tid).not.toBeNull();
      expect(el!.getAttribute('aria-busy'), tid).toBe('true');
      expect(el!.getAttribute('role'), tid).not.toBe('status');
    }
    expect(container.textContent).not.toContain(viMessages.hrDeclarations.filingPack.loading);
    expect(container.textContent).not.toContain(viMessages.hrDeclarations.bhxhPack.loading);
    expect(container.textContent).not.toContain(viMessages.hrDeclarations.pitAnnualPack.loading);

    // Declarations viewPending, laborCheckPending & C12 previewMut skeletons
    testState.apiFetchImpl = () => new Promise<Response>(() => undefined);
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-decl-view"]')!);
    });
    const declSkel = container.querySelector('[data-testid="hr-decl-skeleton"]');
    expect(declSkel).not.toBeNull();
    expect(declSkel!.getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      selectOption(container.querySelector('[data-testid="hr-decl-kind"]')!, 'labor_register');
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-decl-ly-check"]')!);
    });
    const lySkel = container.querySelector('[data-testid="hr-decl-ly-skeleton"]');
    expect(lySkel).not.toBeNull();
    expect(lySkel!.getAttribute('aria-busy')).toBe('true');

    const c12File = container.querySelector('[data-testid="hr-c12-file"]')! as FakeDomNode & {
      files?: Array<{ name: string; size: number; arrayBuffer: () => Promise<ArrayBuffer> }>;
    };
    const csvBuf = new TextEncoder().encode('Ho ten,Muc dong\nNguyen Van A,10000000').buffer;
    c12File.files = [{ name: 'c12.csv', size: csvBuf.byteLength, arrayBuffer: async () => csvBuf }];
    await act(async () => {
      c12File.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-c12-preview-skeleton"]') !== null,
      'C12 preview skeleton rendered',
    );
    const c12PreviewSkel = container.querySelector('[data-testid="hr-c12-preview-skeleton"]')!;
    expect(c12PreviewSkel.getAttribute('aria-busy')).toBe('true');
    expect(c12PreviewSkel.getAttribute('role')).not.toBe('status');
  });

  it('optimistically saves/removes bank templates with row-scoped loading, toast(), rollback, and cross-org safety', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    setCurrentOrg('org-a');
    testState.routerSlug = 'org-a';
    const tpl1 = makeBankTemplate({ id: TPL_1_ID, name: 'Vietcombank' });
    const tpl2 = makeBankTemplate({ id: TPL_2_ID, name: 'Techcombank' });
    let serverRows = [tpl1, tpl2];
    testState.bankListImpl = async () => serverRows;

    let resolveEdit!: (res: HrBankTemplateWritten) => void;
    testState.bankEditImpl = () =>
      new Promise<HrBankTemplateWritten>((resolve) => {
        resolveEdit = resolve;
      });
    let rejectCreate!: (err: Error) => void;
    testState.bankCreateImpl = () =>
      new Promise<HrBankTemplateWritten>((_resolve, reject) => {
        rejectCreate = reject;
      });

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrBankTemplatesPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(
      () => container.querySelectorAll('[data-testid="hr-bank-row"]').length === 2,
      'initial bank templates loaded',
    );

    // 1. Optimistic edit: row updates immediately before edit resolves, then toast.updated fires.
    const row1 = container.querySelectorAll('[data-testid="hr-bank-row"]')[0]!;
    await act(async () => {
      clickNode(row1.querySelector('[data-testid="hr-bank-edit"]')!);
    });
    await act(async () => {
      setInputValue(container.querySelector('[data-testid="hr-bank-name"]')!, 'VCB Pro');
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-bank-save"]')!);
    });
    expect(container.textContent).toContain('VCB Pro');

    serverRows = [{ ...tpl1, name: 'VCB Pro' }, tpl2];
    await act(async () => {
      resolveEdit({ templateId: TPL_1_ID });
    });
    await waitUntil(
      () => testState.toastSpy.mock.calls.some((c) => c[0] === viMessages.hrBankTemplates.toast.updated),
      'bank template updated toast',
    );
    await waitUntil(
      () => container.querySelector('[data-testid="hr-bank-template-form"]') === null,
      'editor closed after save',
    );

    // 2. Optimistic create fails: temporary row rolls back, error toast fires, and editor stays open with error.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-bank-new"]')!);
    });
    await act(async () => {
      setInputValue(container.querySelector('[data-testid="hr-bank-name"]')!, 'VCB Pro');
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-bank-save"]')!);
    });
    expect(container.querySelectorAll('[data-testid="hr-bank-row"]').length).toBe(3);

    await act(async () => {
      rejectCreate(new Error('Tên mẫu đã tồn tại'));
    });
    await waitUntil(
      () => container.querySelectorAll('[data-testid="hr-bank-row"]').length === 2,
      'optimistic create rolled back',
    );
    expect(container.querySelector('[data-testid="hr-bank-template-form"]')?.textContent).toContain('Tên mẫu đã tồn tại');
    expect(testState.toastSpy).toHaveBeenLastCalledWith(
      viMessages.hrBankTemplates.toast.rollbackFailed.replace('{message}', 'Tên mẫu đã tồn tại'),
      'error',
    );

    // Close editor via cancel
    const cancelBtn = container
      .querySelector('[data-testid="hr-bank-template-form"]')!
      .querySelectorAll('button')
      .find((b) => b.textContent === viMessages.hrBankTemplates.cancel)!;
    await act(async () => {
      clickNode(cancelBtn);
    });

    // 3. Optimistic remove: row removes immediately, rolls back on same-org error, and blocks cross-org rollback.
    let rejectDeleteA!: (err: Error) => void;
    testState.bankDeleteImpl = () =>
      new Promise<HrBankTemplateWritten>((_resolve, reject) => {
        rejectDeleteA = reject;
      });
    const deleteRow1 = container.querySelectorAll('[data-testid="hr-bank-row"]')[0]!;
    await act(async () => {
      clickNode(deleteRow1.querySelector('[data-testid="hr-bank-delete"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-bank-delete-confirm"]')!);
    });
    expect(container.querySelectorAll('[data-testid="hr-bank-row"]').length).toBe(1);

    await act(async () => {
      rejectDeleteA(new Error('Lỗi xóa mẫu'));
    });
    await waitUntil(
      () => container.querySelectorAll('[data-testid="hr-bank-row"]').length === 2,
      'deleted template restored on rollback',
    );
    expect(testState.toastSpy).toHaveBeenLastCalledWith(
      viMessages.hrBankTemplates.toast.rollbackFailed.replace('{message}', 'Lỗi xóa mẫu'),
      'error',
    );

    // Cross-org guard: delete in org-a, switch to org-b, reject org-a -> org-b untouched & zero toast
    let rejectCrossOrg!: (err: Error) => void;
    testState.bankDeleteImpl = () =>
      new Promise<HrBankTemplateWritten>((_resolve, reject) => {
        rejectCrossOrg = reject;
      });
    await act(async () => {
      clickNode(container.querySelectorAll('[data-testid="hr-bank-row"]')[0]!.querySelector('[data-testid="hr-bank-delete"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-bank-delete-confirm"]')!);
    });
    expect(container.querySelectorAll('[data-testid="hr-bank-row"]').length).toBe(1);

    const orgBRow = makeBankTemplate({ id: TPL_NEW_ID, name: 'BIDV Org B' });
    setCurrentOrg('org-b');
    testState.routerSlug = 'org-b';
    serverRows = [orgBRow];
    testState.queryClient.clear();
    const listKey = ['hr', 'payroll', 'bankTemplates', 'list', {}];
    testState.queryClient.setQueryData(listKey, [orgBRow]);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrBankTemplatesPage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    testState.toastSpy.mockReset();

    await act(async () => {
      rejectCrossOrg(new Error('Org A delete failed late'));
    });
    expect(testState.queryClient.getQueryData<HrBankTemplate[]>(listKey)).toEqual([orgBRow]);
    expect(container.textContent).toContain('BIDV Org B');
    expect(testState.toastSpy).not.toHaveBeenCalled();
  });

  it('optimistically updates HrPitFinalizationPanel, emits toast() on actions, preserves pdfNotice & open-envelope target, and guards cross-org rollback', async () => {
    const item1 = makePitItem({ id: PIT_1_ID, employeeName: 'Nguyễn Thị An', authorizationStatus: 'pending_employee' });
    const item2 = makePitItem({
      id: PIT_2_ID,
      employeeId: EMP_2_ID,
      employeeName: 'Trần Văn Bình',
      authorizationStatus: 'pending_sign',
      signEnvelopeId: ENVELOPE_ID,
    });
    const item3 = makePitItem({
      id: PIT_3_ID,
      employeeId: EMP_3_ID,
      employeeName: 'Lê Thị Cúc',
      authorizationStatus: 'pending_employee',
      certificate03Issued: true,
      certificate03Ref: 'CT-2026-001',
    });

    // Pure helper verification (counts, filter removal & per-row concurrent rollback preservation)
    const initialList = makePitListResult([item1, item2]);
    const filteredOptimistic = applyOptimisticPitUpdate(
      initialList,
      { itemId: PIT_1_ID, authorizationStatus: 'authorized' },
      'pending_employee',
    );
    expect(filteredOptimistic.items.map((i) => i.id)).toEqual([PIT_2_ID]);
    expect(filteredOptimistic.counts.authorized).toBe(1);
    expect(filteredOptimistic.counts.pendingEmployee).toBe(0);

    const step1 = applyOptimisticPitUpdate(initialList, { itemId: PIT_1_ID, authorizationStatus: 'authorized' }, '');
    const step2 = applyOptimisticPitUpdate(step1, { itemId: PIT_2_ID, authorizationStatus: 'declined' }, '');
    const rolledBackRow1 = rollbackOptimisticPitUpdate(step2, item1, 0, '', {
      itemId: PIT_1_ID,
      authorizationStatus: 'authorized',
    });
    expect(rolledBackRow1.items[0]!.authorizationStatus).toBe('pending_employee');
    expect(rolledBackRow1.items[1]!.authorizationStatus).toBe('declined');
    expect(rolledBackRow1.counts.pendingEmployee).toBe(1);
    expect(rolledBackRow1.counts.declinedOrNotApplicable).toBe(1);

    const body = domHarness.installScopedDom();
    const mocks = installDownloadMocks();
    restoreUrls = mocks.restore;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    setCurrentOrg('org-a');
    let pitData = makePitListResult([item1, item2, item3]);
    testState.pitListImpl = async () => pitData;

    let resolveConfirm!: (res: HrPitFinalizationActionResult) => void;
    let rejectCert!: (err: Error) => void;
    let rejectClearCert!: (err: Error) => void;
    let updateCall = 0;
    testState.pitUpdateImpl = () => {
      updateCall += 1;
      if (updateCall === 1) {
        return new Promise<HrPitFinalizationActionResult>((resolve) => {
          resolveConfirm = resolve;
        });
      }
      if (updateCall === 2) {
        return new Promise<HrPitFinalizationActionResult>((_resolve, reject) => {
          rejectCert = reject;
        });
      }
      return new Promise<HrPitFinalizationActionResult>((_resolve, reject) => {
        rejectClearCert = reject;
      });
    };
    testState.pitSyncImpl = async () => ({ taxYear: 2026, createdCount: 1, updatedCount: 0, totalCount: 3 });
    testState.pitSyncSignImpl = async () => ({ checkedCount: 1, authorizedCount: 1, declinedCount: 0 });
    testState.pitPdfImpl = async () => ({
      filename: '08-uq-qtt-tncn-2026.pdf',
      title: '08/UQ',
      pdfBase64: btoa('%PDF-1.4'),
      employeeEmail: 'an@example.com',
    });
    testState.uploadSignPdfSpy.mockResolvedValue({ fileId: '00000000-0000-7000-8000-000000009488' });
    testState.pitAttachEnvelopeImpl = async () => ({
      itemId: PIT_1_ID,
      employeeId: EMP_1_ID,
      taxYear: 2026,
      eligibilityStatus: 'eligible',
      authorizationStatus: 'pending_sign',
      signEnvelopeId: ENVELOPE_ID,
      signedPdfFileId: null,
      certificate03Issued: false,
      certificate03Ref: null,
    });

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrPitFinalizationPanel orgSlug="org-a" initialYear={2026} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(
      () => container.querySelectorAll('[data-testid="hr-pit-finalization-row"]').length === 3,
      'PIT finalization rows loaded',
    );

    // Verify hr-pit-open-envelope touch target classes
    const openEnvLink = container.querySelector('[data-testid="hr-pit-open-envelope"]')!;
    expect(openEnvLink.className).toContain('inline-flex');
    expect(openEnvLink.className).toContain('items-center');
    expect(openEnvLink.className).toContain('max-md:min-h-11');

    // Sync, SyncSign, PDF download, Send to sign -> toast() + preserved pdfNotice
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-pit-sync"]')!);
    });
    await waitUntil(() => testState.toastSpy.mock.calls.length >= 1, 'sync toast');
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-pit-sync-sign"]')!);
    });
    await waitUntil(() => testState.toastSpy.mock.calls.length >= 2, 'syncSign toast');
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-pit-download-pdf"]')!);
    });
    await waitUntil(() => container.querySelector('[data-testid="hr-pit-pdf-notice"]') !== null, 'pdf notice');
    expect(testState.toastSpy).toHaveBeenCalledWith(
      viMessages.hrDeclarations.pitFinalization.pdfDownloaded.replace('{filename}', '08-uq-qtt-tncn-2026.pdf'),
    );
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-pit-send-sign"]')!);
    });
    await waitUntil(
      () => testState.toastSpy.mock.calls.some((c) => c[0] === viMessages.hrDeclarations.pitFinalization.toast.sentToSign),
      'sendToSign toast',
    );

    // Optimistic confirm authorized -> row badge & counts update BEFORE resolution
    const rows = container.querySelectorAll('[data-testid="hr-pit-finalization-row"]');
    await act(async () => {
      clickNode(rows[0]!.querySelector('[data-testid="hr-pit-confirm-authorized"]')!);
    });
    expect(rows[0]!.querySelector('[data-testid="hr-pit-row-auth-status"]')!.textContent).toBe(
      viMessages.hrDeclarations.pitFinalization.authStatuses.authorized,
    );
    expect(container.querySelector('[data-testid="hr-pit-counts"]')!.textContent).toContain('Đã ủy quyền: 1');

    pitData = makePitListResult([{ ...item1, authorizationStatus: 'authorized' }, item2, item3]);
    await act(async () => {
      resolveConfirm({
        itemId: PIT_1_ID,
        employeeId: EMP_1_ID,
        taxYear: 2026,
        eligibilityStatus: 'eligible',
        authorizationStatus: 'authorized',
        signEnvelopeId: null,
        signedPdfFileId: null,
        certificate03Issued: false,
        certificate03Ref: null,
      });
    });
    await waitUntil(
      () => testState.toastSpy.mock.calls.some((c) => c[0] === viMessages.hrDeclarations.pitFinalization.toast.authorized),
      'pit authorized toast',
    );

    // Optimistic cert03 issue fails -> rolls back badge + emits error toast
    await act(async () => {
      setInputValue(
        container.querySelectorAll('[data-testid="hr-pit-finalization-row"]')[1]!.querySelector('[data-testid="hr-pit-cert03-ref-input"]')!,
        'CT-2026-999',
      );
    });
    await act(async () => {
      clickNode(
        container.querySelectorAll('[data-testid="hr-pit-finalization-row"]')[1]!.querySelector('[data-testid="hr-pit-toggle-cert03"]')!,
      );
    });
    expect(
      container.querySelectorAll('[data-testid="hr-pit-finalization-row"]')[1]!.querySelector('[data-testid="hr-pit-row-cert03-badge"]')!.textContent,
    ).toContain('CT-2026-999');

    await act(async () => {
      rejectCert(new Error('Lỗi cập nhật 03/TNCN'));
    });
    await waitUntil(
      () => container.querySelectorAll('[data-testid="hr-pit-finalization-row"]')[1]!.querySelector('[data-testid="hr-pit-row-cert03-badge"]') === null,
      'cert03 badge rolled back',
    );
    expect(container.textContent).toContain('Lỗi cập nhật 03/TNCN');
    expect(testState.toastSpy).toHaveBeenLastCalledWith(
      viMessages.hrDeclarations.pitFinalization.toast.rollbackFailed.replace('{message}', 'Lỗi cập nhật 03/TNCN'),
      'error',
    );

    // Clear cert03 fails on pristine item3 (hadPreviousCertRef === false) -> rolls back badge, error text, rollback toast, and restored cert ref input
    await act(async () => {
      clickNode(
        container
          .querySelectorAll('[data-testid="hr-pit-finalization-row"]')[2]!
          .querySelector('[data-testid="hr-pit-toggle-cert03"]')!,
      );
    });
    expect(
      container
        .querySelectorAll('[data-testid="hr-pit-finalization-row"]')[2]!
        .querySelector('[data-testid="hr-pit-row-cert03-badge"]'),
    ).toBeNull();
    await act(async () => {
      rejectClearCert(new Error('Lỗi xóa chứng từ 03/TNCN'));
    });
    await waitUntil(
      () =>
        container
          .querySelectorAll('[data-testid="hr-pit-finalization-row"]')[2]!
          .querySelector('[data-testid="hr-pit-row-cert03-badge"]') !== null,
      'cert03 badge restored on clear failure',
    );
    expect(
      (
        container
          .querySelectorAll('[data-testid="hr-pit-finalization-row"]')[2]!
          .querySelector('[data-testid="hr-pit-cert03-ref-input"]') as FakeDomNode
      ).value,
    ).toBe('CT-2026-001');
    expect(container.textContent).toContain('Lỗi xóa chứng từ 03/TNCN');
    expect(testState.toastSpy).toHaveBeenLastCalledWith(
      viMessages.hrDeclarations.pitFinalization.toast.rollbackFailed.replace('{message}', 'Lỗi xóa chứng từ 03/TNCN'),
      'error',
    );

    // Cross-org race guard
    let rejectCrossOrg!: (err: Error) => void;
    testState.pitUpdateImpl = () =>
      new Promise<HrPitFinalizationActionResult>((_resolve, reject) => {
        rejectCrossOrg = reject;
      });
    await act(async () => {
      clickNode(container.querySelectorAll('[data-testid="hr-pit-finalization-row"]')[1]!.querySelector('[data-testid="hr-pit-toggle-cert03"]')!);
    });
    setCurrentOrg('org-b');
    const orgBItem = makePitItem({ id: '00000000-0000-7000-8000-000000009429', employeeName: 'Nhân sự Org B' });
    const orgBList = makePitListResult([orgBItem]);
    pitData = orgBList;
    const listKey = ['hr', 'declarations', 'pitFinalization', 'list', { taxYear: 2026, limit: 200 }];
    testState.queryClient.clear();
    testState.queryClient.setQueryData(listKey, orgBList);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrPitFinalizationPanel key="org-b" orgSlug="org-b" initialYear={2026} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    testState.toastSpy.mockReset();

    await act(async () => {
      rejectCrossOrg(new Error('Org A stale fail'));
    });
    expect(testState.queryClient.getQueryData<HrPitFinalizationListResult>(listKey)).toEqual(orgBList);
    expect(container.textContent).toContain('Nhân sự Org B');
    expect(testState.toastSpy).not.toHaveBeenCalled();

    // Filter via startTransition
    await act(async () => {
      selectOption(container.querySelector('[data-testid="hr-pit-status-filter"]')!, 'authorized');
    });
    expect((container.querySelector('[data-testid="hr-pit-status-filter"]') as FakeDomNode).value).toBe('authorized');
  });

  it('optimistically confirms/archives in HrBhxhC12ReconcilePanel with row-scoped loading, toast(), and cross-org guard', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    setCurrentOrg('org-a');
    const rec1 = makeC12Record({ id: C12_1_ID, sourceFilename: 'c12-row-1.csv', status: 'previewed' });
    const rec2 = makeC12Record({ id: C12_2_ID, sourceFilename: 'c12-row-2.csv', status: 'previewed' });
    const rec3 = makeC12Record({ id: C12_3_ID, sourceFilename: 'c12-row-3.csv', status: 'previewed' });
    let c12List: HrC12ListResult = { legalEntityId: LE_ID, records: [rec1, rec2, rec3] };
    testState.c12ListImpl = async () => c12List;

    let resolveConfirm!: (res: HrC12ReconcileView) => void;
    testState.c12ConfirmImpl = () =>
      new Promise<HrC12ReconcileView>((resolve) => {
        resolveConfirm = resolve;
      });
    let rejectArchive!: (err: Error) => void;
    testState.c12ArchiveImpl = () =>
      new Promise<HrC12ReconcileView>((_resolve, reject) => {
        rejectArchive = reject;
      });

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrBhxhC12ReconcilePanel orgSlug="org-a" />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(
      () => container.querySelector(`[data-testid="hr-c12-record-${C12_1_ID}"]`) !== null,
      'C12 history rows loaded',
    );

    // 1. Confirm rec1 optimistically while rec2 actions remain enabled & non-loading
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="hr-c12-confirm-${C12_1_ID}"]`)!);
    });
    expect(container.querySelector(`[data-testid="hr-c12-record-${C12_1_ID}"]`)!.textContent).toContain(
      viMessages.hrDeclarations.c12.recordStatuses.confirmed,
    );
    const rec2ConfirmBtn = container.querySelector(`[data-testid="hr-c12-confirm-${C12_2_ID}"]`)!;
    expect(rec2ConfirmBtn.getAttribute('data-loading')).toBeNull();
    expect(rec2ConfirmBtn.disabled).toBe(false);

    const confirmed1 = { ...rec1, status: 'confirmed' as const };
    c12List = { legalEntityId: LE_ID, records: [confirmed1, rec2, rec3] };
    await act(async () => {
      resolveConfirm(confirmed1);
    });
    await waitUntil(
      () => testState.toastSpy.mock.calls.some((c) => c[0] === viMessages.hrDeclarations.c12.toast.confirmed),
      'c12 confirmed toast',
    );

    // 2. Concurrent confirm on rec3 succeeds while archive on rec2 rejects -> only rec2 rolls back; rec3 stays confirmed!
    const confirmed3 = { ...rec3, status: 'confirmed' as const };
    let resolveConfirm3!: (res: HrC12ReconcileView) => void;
    testState.c12ConfirmImpl = () =>
      new Promise<HrC12ReconcileView>((resolve) => {
        resolveConfirm3 = resolve;
      });
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="hr-c12-archive-${C12_2_ID}"]`)!);
      clickNode(container.querySelector(`[data-testid="hr-c12-confirm-${C12_3_ID}"]`)!);
    });
    expect(container.querySelector(`[data-testid="hr-c12-record-${C12_2_ID}"]`)!.textContent).toContain(
      viMessages.hrDeclarations.c12.recordStatuses.archived,
    );
    expect(container.querySelector(`[data-testid="hr-c12-record-${C12_3_ID}"]`)!.textContent).toContain(
      viMessages.hrDeclarations.c12.recordStatuses.confirmed,
    );
    c12List = { legalEntityId: LE_ID, records: [confirmed1, rec2, confirmed3] };
    await act(async () => {
      rejectArchive(new Error('Lỗi lưu trữ C12'));
    });
    await waitUntil(
      () =>
        container
          .querySelector(`[data-testid="hr-c12-record-${C12_2_ID}"]`)!
          .textContent.includes(viMessages.hrDeclarations.c12.recordStatuses.previewed),
      'C12 archive rolled back',
    );
    expect(container.querySelector(`[data-testid="hr-c12-record-${C12_3_ID}"]`)!.textContent).toContain(
      viMessages.hrDeclarations.c12.recordStatuses.confirmed,
    );
    expect(testState.toastSpy).toHaveBeenLastCalledWith(
      viMessages.hrDeclarations.c12.toast.rollbackFailed.replace('{message}', 'Lỗi lưu trữ C12'),
      'error',
    );
    await act(async () => {
      resolveConfirm3(confirmed3);
    });

    // 3. Cross-org guard
    let rejectCrossOrg!: (err: Error) => void;
    testState.c12ArchiveImpl = () =>
      new Promise<HrC12ReconcileView>((_resolve, reject) => {
        rejectCrossOrg = reject;
      });
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="hr-c12-archive-${C12_2_ID}"]`)!);
    });
    setCurrentOrg('org-b');
    const orgBRec = makeC12Record({ id: '00000000-0000-7000-8000-000000009459', sourceFilename: 'org-b-c12.csv' });
    const orgBKey = ['hr', 'c12', 'list', 'org-b', ''];
    c12List = { legalEntityId: LE_ID, records: [orgBRec] };
    testState.queryClient.clear();
    testState.queryClient.setQueryData(orgBKey, c12List);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrBhxhC12ReconcilePanel key="org-b" orgSlug="org-b" />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    testState.toastSpy.mockReset();

    await act(async () => {
      rejectCrossOrg(new Error('Org A C12 late failure'));
    });
    expect(testState.queryClient.getQueryData<HrC12ListResult>(orgBKey)).toEqual({ legalEntityId: LE_ID, records: [orgBRec] });
    expect(container.textContent).toContain('org-b-c12.csv');
    expect(testState.toastSpy).not.toHaveBeenCalled();
  });

  it('emits toast() on declarations/pack exports, print, and batch-issue while preserving actionNotice/downloadNotice elements', async () => {
    const body = domHarness.installScopedDom();
    const mocks = installDownloadMocks();
    restoreUrls = mocks.restore;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    testState.apiFetchImpl = async (path: string) => {
      if (path.includes('.json')) {
        return new Response(JSON.stringify(sampleDeclarationDoc()), { status: 200 });
      }
      return new Response(new Uint8Array([80, 75, 3, 4]), { status: 200 });
    };
    testState.filingPackExportImpl = async () => ({
      filename: 'ludy-ho-so-khai-thang-2026-08.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      xlsxBase64: 'UEsDBA==',
    });
    testState.bhxhPackExportImpl = async () => ({
      filename: 'ludy-ho-so-bhxh-2026-08.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      xlsxBase64: 'UEsDBA==',
    });
    testState.pitAnnualPackExportImpl = async () => ({
      filename: 'ludy-quyet-toan-tncn-2026.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      xlsxBase64: 'UEsDBA==',
    });
    testState.batchIssue03Impl = async () => ({ issuedCount: 3, skippedCount: 1 });

    const filingSummary: HrFilingPackSummary = {
      legalEntityId: LE_ID,
      legalEntityName: 'Cty Mẫu',
      month: '2026-08',
      quarter: '2026-Q3',
      regime: 'tt133',
      runCount: 1,
      approvedMonth: true,
      d02EmployeeCount: 1,
      d02ChangeCount: 0,
      kkQuarterMonths: ['2026-08'],
      kkTaxableTotal: '10000000',
      kkPitWithheldTotal: '500000',
      monthPitWithheldTotal: '500000',
      gl3335Credit: '500000',
      glQuarter3335Credit: '500000',
      glAvailable: true,
      pitMatchesGl: true,
      glAllMatched: true,
      glTieOut: [],
      ready: true,
      warnings: [],
    };
    const bhxhSummary: HrBhxhPackSummary = {
      legalEntityId: LE_ID,
      legalEntityName: 'Cty Mẫu',
      month: '2026-08',
      regime: 'tt99',
      ready: true,
      approvedRunCount: 1,
      glAvailable: true,
      glAllMatched: true,
      fundRows: [],
      expectedSocialTotal: '0',
      expectedHealthTotal: '0',
      expectedUnemploymentTotal: '0',
      expectedUnionTotal: '0',
      expected338xTotal: '0',
      expectedBhxhC12Total: '0',
      gl338xCreditTotal: '0',
      gl338xDebitTotal: '0',
      glVarianceTotal: '0',
      c12Imported: false,
      c12Status: 'none',
      c12RecordId: null,
      c12MatchedCount: 0,
      c12DiffCount: 0,
      c12TotalWage: '0',
      c12TotalEmployeeContrib: '0',
      c12TotalEmployerContrib: '0',
      ludyC12TotalWage: '0',
      ludyC12TotalEmployeeContrib: '0',
      ludyC12TotalEmployerContrib: '0',
      c12WageDiff: '0',
      c12EmployeeContribDiff: '0',
      c12EmployerContribDiff: '0',
      d02EmployeeCount: 1,
      d02MovementCount: 0,
      tk1tsTotalCount: 1,
      tk1tsReadyCount: 1,
      tk1tsMissingCount: 0,
      warnings: [],
    };
    const pitAnnualSummary: HrPitAnnualPackSummary = {
      legalEntityId: LE_ID,
      legalEntityName: 'Cty Mẫu',
      taxYear: 2026,
      ready: true,
      approvedMonths: ['2026-08'],
      contractorPayoutCount: 0,
      row051Count: 1,
      row052Count: 0,
      employeePitTotal: '500000',
      contractorPitTotal: '0',
      expectedTotalPit: '500000',
      glAvailable: true,
      gl3335AnnualCredit: '500000',
      gl3335AnnualDebit: '0',
      annualDelta: '0',
      pitMatchesGl: true,
      eligibleCount: 2,
      authorizedCount: 0,
      missing03TncnCount: 2,
      issued03TncnCount: 0,
      warnings: [],
    };

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrDeclarationsContent orgSlug="org-a" />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    // Declarations .xlsx download + view + print
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-decl-download"]')!);
    });
    await waitUntil(() => container.querySelector('[data-testid="hr-decl-action-notice"]') !== null, 'decl download notice');
    expect(mocks.createdLinks.length).toBeGreaterThanOrEqual(1);
    expect(testState.toastSpy).toHaveBeenCalledWith(expect.stringContaining('.xlsx'));

    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-decl-view"]')!);
    });
    await waitUntil(() => container.querySelector('[data-testid="hr-decl-print"]') !== null, 'print button visible');
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-decl-print"]')!);
    });
    expect(mocks.printSpy).toHaveBeenCalledTimes(1);
    expect(testState.toastSpy).toHaveBeenCalledWith(viMessages.hrDeclarations.printSuccess);
    expect(container.querySelector('[data-testid="hr-decl-action-notice"]')!.textContent).toBe(
      viMessages.hrDeclarations.printSuccess,
    );

    // Mount the 3 pack cards directly (avoiding duplicate HrFilingPackCard testids from HrDeclarationsContent)
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <div>
              <HrFilingPackCard orgSlug="org-a" summaryOverride={filingSummary} />
              <HrBhxhFundPackCard orgSlug="org-a" summaryOverride={bhxhSummary} />
              <HrPitAnnualPackCard orgSlug="org-a" summaryOverride={pitAnnualSummary} />
            </div>
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    // Filing pack export
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-filing-pack-download-btn"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-filing-pack-card"]')!.textContent.includes('ludy-ho-so-khai-thang-2026-08.xlsx'),
      'filing pack downloadNotice rendered',
    );
    expect(testState.toastSpy).toHaveBeenCalledWith(
      viMessages.hrDeclarations.filingPack.downloadSuccess.replace('{filename}', 'ludy-ho-so-khai-thang-2026-08.xlsx'),
    );

    // BHXH pack export
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-bhxh-pack-download-btn"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-bhxh-pack-action-notice"]') !== null,
      'bhxh pack actionNotice rendered',
    );
    expect(testState.toastSpy).toHaveBeenCalledWith(
      viMessages.hrDeclarations.bhxhPack.downloadSuccess.replace('{filename}', 'ludy-ho-so-bhxh-2026-08.xlsx'),
    );

    // PIT annual pack export + batch issue 03/TNCN
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-pit-annual-download-btn"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-pit-annual-action-notice"]') !== null,
      'pit annual download notice rendered',
    );
    expect(testState.toastSpy).toHaveBeenCalledWith(
      viMessages.hrDeclarations.pitAnnualPack.downloadSuccess.replace('{filename}', 'ludy-quyet-toan-tncn-2026.xlsx'),
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-pit-annual-batch-03-btn"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-pit-annual-action-notice"]')!.textContent.includes('3'),
      'pit annual batch issue notice rendered',
    );
    expect(testState.saveBase64FileSpy).toHaveBeenCalledTimes(3);
    expect(testState.toastSpy).toHaveBeenCalledWith(
      viMessages.hrDeclarations.pitAnnualPack.batchIssueSuccess.replace('{issued}', '3').replace('{skipped}', '1'),
    );
  });

  it('enforces craft invariants across all 10 files: zero subtle-foreground, flattened cards, scrollFade, touch targets, containment, and VI/EN i18n parity', () => {
    const rootDir = join(import.meta.dirname, '..');
    const ownedPaths = [
      'src/routes/hr-declarations.tsx',
      'src/routes/hr-bank-templates.tsx',
      'src/components/hr-bhxh-c12-panel.tsx',
      'src/components/hr-bhxh-fund-pack-card.tsx',
      'src/components/hr-bhxh-fund-reconcile-panel.tsx',
      'src/components/hr-filing-pack-card.tsx',
      'src/components/hr-payroll-gl-reconcile-panel.tsx',
      'src/components/hr-pit-annual-pack-card.tsx',
      'src/components/hr-pit-annual-reconcile-panel.tsx',
      'src/components/hr-pit-finalization-panel.tsx',
    ];
    for (const rel of ownedPaths) {
      const src = readFileSync(join(rootDir, rel), 'utf8');
      expect(src, rel).not.toContain('text-subtle-foreground');
      expect(src, rel).not.toMatch(/<TableSkeleton\b/);
      expect(src, rel).not.toMatch(/<RowsSkeleton\b/);
      expect(src, rel).not.toContain('ludy-cv-auto');
      expect(src, rel).not.toContain('scroll-fade-x');
      expect(src, rel).not.toContain('animation-timeline');
      expect(src, rel).not.toMatch(/[\u2013\u2014]/u);
    }

    const declSrc = readFileSync(join(rootDir, 'src/routes/hr-declarations.tsx'), 'utf8');
    expect(declSrc).toContain('stickyFirstCol');
    expect(declSrc).toContain('scrollFade');
    expect(declSrc).toContain('className="declaration-sheet"');
    expect(declSrc).toContain('[contain:layout_style_paint] print:[contain:none]');

    const glSrc = readFileSync(join(rootDir, 'src/components/hr-payroll-gl-reconcile-panel.tsx'), 'utf8');
    expect(glSrc).not.toMatch(/<Card[^>]*hr-gl-reconcile-pit-tieout/);
    expect(glSrc).toContain('data-testid="hr-gl-reconcile-pit-tieout"');
    expect(glSrc).toContain('scrollFade');

    const bankSrc = readFileSync(join(rootDir, 'src/routes/hr-bank-templates.tsx'), 'utf8');
    expect(bankSrc).toContain('stacked');
    expect(bankSrc).toContain('scrollFade');
    expect(bankSrc).toContain('data-label={t(\'name\')}');
    expect(bankSrc).toContain('max-md:min-w-11');
    expect(bankSrc).toContain('PHONE_TARGET');

    const c12Src = readFileSync(join(rootDir, 'src/components/hr-bhxh-c12-panel.tsx'), 'utf8');
    expect(c12Src).toContain('scrollFade');
    expect(c12Src).toContain('stickyFirstCol');
    expect(c12Src).toContain('stacked');
    expect(c12Src).toContain('data-label={t(\'historyCols.period\')}');

    const pitFinSrc = readFileSync(join(rootDir, 'src/components/hr-pit-finalization-panel.tsx'), 'utf8');
    expect(pitFinSrc).toContain('startTransition');
    expect(pitFinSrc).toContain('inline-flex items-center max-md:min-h-11');

    const bhxhSrc = readFileSync(join(rootDir, 'src/components/hr-bhxh-fund-reconcile-panel.tsx'), 'utf8');
    expect(bhxhSrc).toContain("data-label={t('cols.delta')}");
    expect(bhxhSrc).toContain("data-label={t('cols.unpaidRemaining')}");
    expect(viMessages.hrDeclarations.bhxhFundReconcile.cols.delta).toBe('Chênh lệch Có');
    expect(viMessages.hrDeclarations.bhxhFundReconcile.cols.unpaidRemaining).toBe('Còn phải nộp');

    // VI/EN i18n parity & clean Ly coworker copy
    expect(collectLeafKeys(viMessages.hrDeclarations)).toEqual(collectLeafKeys(enMessages.hrDeclarations));
    expect(collectLeafKeys(viMessages.hrBankTemplates)).toEqual(collectLeafKeys(enMessages.hrBankTemplates));
    const allCopy = [
      ...collectLeafValues(viMessages.hrDeclarations),
      ...collectLeafValues(enMessages.hrDeclarations),
      ...collectLeafValues(viMessages.hrBankTemplates),
      ...collectLeafValues(enMessages.hrBankTemplates),
    ];
    for (const s of allCopy) {
      expect(s).not.toMatch(/[\u2013\u2014<>]/u);
      expect(s.normalize('NFC')).not.toMatch(/assistant|trợ lý|chatbot/i);
    }
  });
});
