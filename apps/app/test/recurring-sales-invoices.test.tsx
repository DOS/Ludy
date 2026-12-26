// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Recurring Sales Invoices tab (/$slug/sales-invoices/recurring; Wave 5C-A2, #10101; Refs #10099):
// Decimal money helpers, form validation, entity/tab routing, 1:1 VI/EN i18n parity, #1210 no-Ly-chat guard,
// and SSR rendering of KPIs, read-only Ly billing brief, and responsive schedule list.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  RecurringSalesBriefExplanation,
  RecurringSalesInvoice,
  RecurringSalesInvoiceList,
  RecurringSalesInvoiceSummary,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { tabGroupOfPath } from '../src/lib/apps.ts';
import { isEntityPath } from '../src/lib/legal-entity-choice.ts';
import {
  blankRecurringForm,
  buildCreateSchedulePayload,
  buildUpdateSchedulePayload,
  computeLineDraftTotals,
  computeMonthlyEstimatedVnd,
  filterRecurringSchedules,
  recurringFormFromSchedule,
  validateRecurringScheduleForm,
} from '../src/lib/recurring-sales-invoices.ts';

const qcHolder = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, className, 'data-testid': testId }: { children?: ReactNode; to?: string; className?: string; 'data-testid'?: string }) => (
    <a href={to ?? '#'} className={className} data-testid={testId}>
      {children}
    </a>
  ),
  useParams: () => ({ slug: 'acme' }),
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({
    ready: true,
    legalEntityId: '0195a1b2-c3d4-7000-8000-000000000010',
    entities: [],
    chosen: null,
  }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  qcHolder.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    client: node([]),
    orpc: node([]),
    queryClient: qcHolder.current,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { DecimalInput } = await import('../src/components/decimal-input.tsx');
const { RecurringSalesInvoicesPage } = await import('../src/routes/recurring-sales-invoices.tsx');

const ENTITY_ID = '0195a1b2-c3d4-7000-8000-000000000010';

function makeSchedule(overrides: Partial<RecurringSalesInvoice> = {}): RecurringSalesInvoice {
  return {
    id: '0195a1b2-c3d4-7000-8000-000000000101',
    legalEntityId: ENTITY_ID,
    name: 'Phí dịch vụ kế toán tháng - An Khang',
    status: 'active',
    cadence: 'monthly',
    dayOfMonth: 5,
    startDate: '2026-01-01',
    endDate: null,
    nextRunOn: '2026-12-05',
    lastRunOn: '2026-11-05',
    seriesId: null,
    currency: 'VND',
    buyer: {
      kind: 'business',
      partyId: '0195a1b2-c3d4-7000-8000-000000000201',
      taxCode: '0312345678',
      name: 'Công ty TNHH An Khang',
      address: '123 Lê Lợi, Q.1, TP.HCM',
      email: 'billing@example.com',
    },
    lines: [
      {
        lineNo: 1,
        description: 'Dịch vụ kế toán trọn gói',
        unit: 'Tháng',
        quantity: '1',
        unitPrice: '5000000',
        amount: '5000000',
        vatRate: '10%',
        vatAmount: '500000',
      },
    ],
    subtotal: '5000000',
    vatAmount: '500000',
    total: '5500000',
    note: 'HĐ-2026-01',
    attachPaymentLink: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-11-05T00:00:00.000Z',
    ...overrides,
  };
}

function collectStrings(obj: Record<string, unknown>, prefix = ''): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') out.push([path, v]);
    else if (v && typeof v === 'object') out.push(...collectStrings(v as Record<string, unknown>, path));
  }
  return out;
}

function renderPage(locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  try {
    return renderToStaticMarkup(
      <QueryClientProvider client={qcHolder.current}>
        <I18nProvider>
          <RecurringSalesInvoicesPage />
        </I18nProvider>
      </QueryClientProvider>,
    );
  } finally {
    setActiveLocale('vi');
  }
}

describe('recurring-sales-invoices helpers (Wave 5C-A2, #10101)', () => {
  it('computes monthly estimated VND using Decimal across active cadences only', () => {
    const items: RecurringSalesInvoice[] = [
      makeSchedule({ id: '0195a1b2-c3d4-7000-8000-000000000101', cadence: 'monthly', status: 'active', total: '5500000' }),
      makeSchedule({ id: '0195a1b2-c3d4-7000-8000-000000000102', cadence: 'quarterly', status: 'active', total: '9000000' }),
      makeSchedule({ id: '0195a1b2-c3d4-7000-8000-000000000103', cadence: 'yearly', status: 'active', total: '12000000' }),
      makeSchedule({ id: '0195a1b2-c3d4-7000-8000-000000000104', cadence: 'monthly', status: 'paused', total: '99999999' }),
      makeSchedule({ id: '0195a1b2-c3d4-7000-8000-000000000105', cadence: 'monthly', status: 'ended', total: '88888888' }),
    ];
    // 5,500,000 + 3,000,000 + 1,000,000 = 9,500,000
    expect(computeMonthlyEstimatedVnd(items)).toBe('9500000');
  });

  it('computes live line preview totals in Vietnamese and English decimal formats without float drift', () => {
    const viTotals = computeLineDraftTotals(
      [
        { quantity: '1,5', unitPrice: '2.000.000', vatRate: '10%' },
        { quantity: '2', unitPrice: '500.000', vatRate: 'KCT' },
      ],
      'vi',
    );
    expect(viTotals).toEqual({ subtotal: '4000000', vatAmount: '300000', total: '4300000' });

    const enTotals = computeLineDraftTotals(
      [{ quantity: '2.5', unitPrice: '1,200,000', vatRate: '8%' }],
      'en',
    );
    expect(enTotals).toEqual({ subtotal: '3000000', vatAmount: '240000', total: '3240000' });
  });

  it('validates form fields and builds canonical decimal-string payloads', () => {
    const invalid = blankRecurringForm();
    const errs = validateRecurringScheduleForm(invalid, 'vi');
    expect(errs.name).toBe('required');
    expect(errs.buyerName).toBe('required');
    expect(errs.lines).toBe('invalid');

    const schedule = makeSchedule();
    const validForm = recurringFormFromSchedule(schedule, 'vi');
    expect(validateRecurringScheduleForm(validForm, 'vi')).toEqual({});

    const payload = buildCreateSchedulePayload(validForm, 'vi', ENTITY_ID);
    expect(payload.legalEntityId).toBe(ENTITY_ID);
    expect(payload.currency).toBe('VND');
    expect(payload.lines[0]?.quantity).toBe('1');
    expect(payload.lines[0]?.unitPrice).toBe('5000000');
    expect(payload.buyer.taxCode).toBe('0312345678');
  });

  it('builds Global USD schedule payloads and decimal previews without hardcoding VND (#11618)', () => {
    const usdBlank = blankRecurringForm('', 'USD');
    expect(usdBlank.currency).toBe('USD');

    const usdSchedule = makeSchedule({
      currency: 'USD',
      lines: [
        {
          lineNo: 1,
          description: 'Monthly SaaS seat',
          unit: 'Seat',
          quantity: '2',
          unitPrice: '12.34',
          amount: '24.68',
          vatRate: '10%',
          vatAmount: '2.47',
        },
      ],
      subtotal: '24.68',
      vatAmount: '2.47',
      total: '27.15',
    });
    const usdForm = recurringFormFromSchedule(usdSchedule, 'en');
    expect(usdForm.currency).toBe('USD');

    const createUsd = buildCreateSchedulePayload(usdForm, 'en', ENTITY_ID, 'USD');
    expect(createUsd.currency).toBe('USD');
    expect(createUsd.lines[0]?.unitPrice).toBe('12.34');

    const updateUsd = buildUpdateSchedulePayload(usdSchedule.id, usdForm, 'en', ENTITY_ID, 'USD');
    expect(updateUsd.currency).toBe('USD');

    // Omitting currency defaults to VND when form has no currency set.
    const legacyForm = { ...usdForm };
    delete legacyForm.currency;
    expect(buildCreateSchedulePayload(legacyForm, 'vi', ENTITY_ID).currency).toBe('VND');

    // Live decimal preview preserves 2 minor units for USD instead of rounding to integer.
    expect(
      computeLineDraftTotals([{ quantity: '2', unitPrice: '12.34', vatRate: '10%' }], 'en', 'USD'),
    ).toEqual({ subtotal: '24.68', vatAmount: '2.47', total: '27.15' });
    expect(computeMonthlyEstimatedVnd([usdSchedule], 'USD')).toBe('27.15');
  });

  it('filters schedules by status and search term', () => {
    const active = makeSchedule({ id: '0195a1b2-c3d4-7000-8000-000000000101', status: 'active' });
    const paused = makeSchedule({
      id: '0195a1b2-c3d4-7000-8000-000000000102',
      name: 'Thuê máy chủ quý',
      status: 'paused',
      buyer: { ...active.buyer, name: 'Công ty Bình Minh', taxCode: '0109998888' },
    });
    expect(filterRecurringSchedules([active, paused], 'paused', '')).toHaveLength(1);
    expect(filterRecurringSchedules([active, paused], 'all', '0109998888')).toEqual([paused]);
  });

  it('scopes /$slug/sales-invoices/recurring to legal entity and registers as 4th Sales tab', () => {
    expect(isEntityPath('/acme/sales-invoices/recurring')).toBe(true);
    const group = tabGroupOfPath('/acme/sales-invoices/recurring');
    expect(group?.menu).toBe('sales-invoices');
    expect(group?.tabs.map((tab) => tab.path)).toEqual([
      'sales-invoices',
      'customers',
      'payment-reminders',
      'sales-invoices/recurring',
    ]);
  });
});

describe('recurringSalesInvoices i18n & #1210 no-Ly-chat guard', () => {
  it('keeps 1:1 VI/EN keys with zero em/en dashes and zero assistant wording', () => {
    const viEntries = collectStrings(viMessages.recurringSalesInvoices as Record<string, unknown>);
    const enEntries = collectStrings(en.recurringSalesInvoices as Record<string, unknown>);
    expect(viEntries.map(([k]) => k)).toEqual(enEntries.map(([k]) => k));
    for (const [k, text] of [...viEntries, ...enEntries]) {
      expect(text, k).not.toMatch(/[—–]/);
      expect(text, k).not.toMatch(/assistant|trợ lý/i);
      expect(text, k).not.toMatch(/hỏi ly|ask ly/i);
    }
  });

  it('enforces #1210 read-only ProposalSurface + CoworkerAttribution with zero Ly chat UI', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(resolve(here, '../src/routes/recurring-sales-invoices.tsx'), 'utf8');
    expect(src).toContain('<ProposalSurface');
    expect(src).toContain('coworker="finance"');
    expect(src).not.toMatch(/hỏi ly|ask ly|ly chat|chat drawer/i);
    // Audit R9-2: fieldErrorId ARIA linkage, focusFirstInvalid, in-sheet saveMutation.error, seriesQuery gating, 360px KPI wrap
    expect(src).toContain('fieldErrorId(nameErrId)');
    expect(src).toContain('fieldErrorId(dayOfMonthErrId)');
    expect(src).toContain('fieldErrorId(startDateErrId)');
    expect(src).toContain('fieldErrorId(endDateErrId)');
    expect(src).toContain('fieldErrorId(buyerNameErrId)');
    expect(src).toContain('fieldErrorId(buyerEmailErrId)');
    expect(src).toContain('fieldErrorId(linesErrId)');
    expect(src).toContain('focusFirstInvalid(formRef.current)');
    expect(src).toContain('data-testid="recurring-sales-form-error"');
    expect(src).toContain('whitespace-normal break-words sm:whitespace-nowrap');
    expect(src).toContain("t('form.vatExempt')");
    expect(src).toContain("t('form.vatUndeclared')");
    expect(src).toContain('history.draftStates.');
  });
});

describe('DecimalInput aria-describedby merging (Audit R9-2, #10239)', () => {
  it('preserves caller aria-describedby when no note is shown and merges with noteId when a note is rendered', () => {
    setActiveLocale('vi');
    try {
      const noNoteHtml = renderToStaticMarkup(
        <I18nProvider>
          <DecimalInput id="qty-1" value="10" onChange={() => undefined} aria-describedby="lines-error" aria-invalid={true} />
        </I18nProvider>,
      );
      expect(noNoteHtml).toContain('aria-describedby="lines-error"');
      expect(noNoteHtml).toContain('aria-invalid="true"');
      expect(noNoteHtml).not.toContain('data-testid="decimal-input-note"');

      const withNoteHtml = renderToStaticMarkup(
        <I18nProvider>
          <DecimalInput id="qty-2" value="1.5" onChange={() => undefined} aria-describedby="lines-error" aria-invalid={true} />
        </I18nProvider>,
      );
      expect(withNoteHtml).toContain('data-testid="decimal-input-note"');
      const noteIdMatch = /<p id="([^"]+)" data-testid="decimal-input-note"/.exec(withNoteHtml);
      expect(noteIdMatch?.[1]).toBeTruthy();
      expect(withNoteHtml).toContain(`aria-describedby="lines-error ${noteIdMatch![1]}"`);
    } finally {
      setActiveLocale('vi');
    }
  });
});

describe('RecurringSalesInvoicesPage SSR rendering', () => {
  beforeEach(() => {
    qcHolder.current.clear();
    qcHolder.current.setDefaultOptions({});
    qcHolder.current.setQueryData(['org', 'get'], { role: 'owner' });
    qcHolder.current.setQueryData(['einvoice', 'series', 'list'], [
      { id: '0195a1b2-c3d4-7000-8000-000000000301', symbol: '1C26TAA', isDefault: true },
    ]);
  });

  it('renders KPIs, read-only Ly brief (AI mode), and schedule list with 44px mobile controls', () => {
    const schedule = makeSchedule();
    const listData: RecurringSalesInvoiceList = { legalEntityId: ENTITY_ID, limit: 200, items: [schedule] };
    const summaryData: RecurringSalesInvoiceSummary = {
      legalEntityId: ENTITY_ID,
      asOfDate: '2026-12-01',
      horizonDays: 7,
      activeScheduleCount: 1,
      pausedScheduleCount: 0,
      endedScheduleCount: 0,
      dueTodayCount: 0,
      dueWithinHorizonCount: 1,
      dueWithinHorizonTotal: '5500000',
      unissuedDraftCount: 2,
      unissuedDraftTotal: '11000000',
      overdueUnissuedDraftCount: 1,
      failedRunCount: 0,
    };
    const briefData: RecurringSalesBriefExplanation = {
      ai: 'used',
      text: 'Trong 7 ngày tới có 1 lịch đến hạn với tổng ước tính 5.500.000 VND và 2 bản nháp chờ duyệt phát hành.',
      fallbackText: 'Fallback text',
    };

    qcHolder.current.setQueryData(['einvoice', 'recurringSales', 'list'], listData);
    qcHolder.current.setQueryData(['einvoice', 'recurringSales', 'summary'], summaryData);
    qcHolder.current.setQueryData(['einvoice', 'recurringSales', 'brief'], briefData);

    const html = renderPage('vi');
    expect(html).toContain('data-testid="recurring-sales-kpis"');
    expect(html).toContain('text-base sm:text-xl lg:text-2xl');
    expect(html).toContain('data-testid="recurring-sales-ly-brief"');
    expect(html).toContain('data-ai-mode="ai"');
    expect(html).toContain(briefData.text!);
    expect(html).toContain(schedule.name);
    expect(html).toContain('min-h-11');
    expect(html).not.toMatch(/hỏi ly|ask ly/i);
  });

  it('renders deterministic fallback brief cleanly when AI is off', () => {
    const listData: RecurringSalesInvoiceList = { legalEntityId: ENTITY_ID, limit: 200, items: [] };
    const summaryData: RecurringSalesInvoiceSummary = {
      legalEntityId: ENTITY_ID,
      asOfDate: '2026-12-01',
      horizonDays: 7,
      activeScheduleCount: 0,
      pausedScheduleCount: 0,
      endedScheduleCount: 0,
      dueTodayCount: 0,
      dueWithinHorizonCount: 0,
      dueWithinHorizonTotal: '0',
      unissuedDraftCount: 0,
      unissuedDraftTotal: '0',
      overdueUnissuedDraftCount: 0,
      failedRunCount: 0,
    };
    const briefData: RecurringSalesBriefExplanation = {
      ai: 'off',
      text: null,
      fallbackText: 'Deterministic fallback billing summary.',
    };

    qcHolder.current.setQueryData(['einvoice', 'recurringSales', 'list'], listData);
    qcHolder.current.setQueryData(['einvoice', 'recurringSales', 'summary'], summaryData);
    qcHolder.current.setQueryData(['einvoice', 'recurringSales', 'brief'], briefData);

    const html = renderPage('en');
    expect(html).toContain('data-ai-mode="fallback"');
    expect(html).toContain('Deterministic fallback billing summary.');
    expect(html).toContain(en.recurringSalesInvoices.empty.title);
  });

  it('gates Delete button on owner/admin (canDelete RBAC) so member never sees a 403 delete action', () => {
    const schedule = makeSchedule();
    const listData: RecurringSalesInvoiceList = { legalEntityId: ENTITY_ID, limit: 200, items: [schedule] };
    const summaryData: RecurringSalesInvoiceSummary = {
      legalEntityId: ENTITY_ID,
      asOfDate: '2026-12-01',
      horizonDays: 7,
      activeScheduleCount: 1,
      pausedScheduleCount: 0,
      endedScheduleCount: 0,
      dueTodayCount: 0,
      dueWithinHorizonCount: 1,
      dueWithinHorizonTotal: '5500000',
      unissuedDraftCount: 0,
      unissuedDraftTotal: '0',
      overdueUnissuedDraftCount: 0,
      failedRunCount: 0,
    };
    qcHolder.current.setQueryData(['einvoice', 'recurringSales', 'list'], listData);
    qcHolder.current.setQueryData(['einvoice', 'recurringSales', 'summary'], summaryData);

    // Owner sees Edit and Delete with row-scoped aria-label
    qcHolder.current.setQueryData(['org', 'get'], { role: 'owner' });
    const ownerHtml = renderPage('vi');
    expect(ownerHtml).toContain(`data-testid="recurring-sales-edit-${schedule.id}"`);
    expect(ownerHtml).toContain(`data-testid="recurring-sales-delete-${schedule.id}"`);
    expect(ownerHtml).toContain(`aria-label="Xóa: ${schedule.name}"`);
    expect(ownerHtml).toContain('whitespace-normal break-words sm:whitespace-nowrap');

    // Admin sees Delete
    qcHolder.current.setQueryData(['org', 'get'], { role: 'admin' });
    const adminHtml = renderPage('vi');
    expect(adminHtml).toContain(`data-testid="recurring-sales-delete-${schedule.id}"`);

    // Member sees Edit/Run/Toggle but NOT Delete
    qcHolder.current.setQueryData(['org', 'get'], { role: 'member' });
    const memberHtml = renderPage('vi');
    expect(memberHtml).toContain(`data-testid="recurring-sales-edit-${schedule.id}"`);
    expect(memberHtml).toContain(`data-testid="recurring-sales-run-${schedule.id}"`);
    expect(memberHtml).not.toContain(`data-testid="recurring-sales-delete-${schedule.id}"`);
    // Unified chosen-month generation toolbar is rendered for editors
    expect(memberHtml).toContain('data-testid="recurring-sales-generate-month"');
    expect(memberHtml).toContain('data-testid="recurring-sales-generate-for-month"');
  });

  it('renders payment-link badge on schedules with attachPaymentLink and removes duplicate panel from sales-invoices (#13038)', () => {
    const schedule = makeSchedule({ attachPaymentLink: true });
    qcHolder.current.setQueryData(['org', 'get'], { slug: 'acme', role: 'owner', localizationPack: 'vn' });
    qcHolder.current.setQueryData(['einvoice', 'recurringSales', 'list'], {
      legalEntityId: ENTITY_ID,
      limit: 200,
      items: [schedule],
    } satisfies RecurringSalesInvoiceList);
    qcHolder.current.setQueryData(['einvoice', 'recurringSales', 'summary'], {
      legalEntityId: ENTITY_ID,
      asOfDate: '2026-12-01',
      horizonDays: 7,
      activeScheduleCount: 1,
      pausedScheduleCount: 0,
      endedScheduleCount: 0,
      dueTodayCount: 0,
      dueWithinHorizonCount: 1,
      dueWithinHorizonTotal: '5500000',
      unissuedDraftCount: 0,
      unissuedDraftTotal: '0',
      overdueUnissuedDraftCount: 0,
      failedRunCount: 0,
    } satisfies RecurringSalesInvoiceSummary);

    const html = renderPage('vi');
    expect(html).toContain('data-testid="recurring-sales-payment-link-badge"');

    const here = dirname(fileURLToPath(import.meta.url));
    const salesInvoicesSource = readFileSync(resolve(here, '../src/routes/sales-invoices.tsx'), 'utf8');
    expect(salesInvoicesSource).not.toContain('RecurringInvoicesPanel');
    expect(salesInvoicesSource).toContain('/$slug/sales-invoices/recurring');
  });
});
