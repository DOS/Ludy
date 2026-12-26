// SPDX-License-Identifier: AGPL-3.0-only
// SSR, helper, and VI/EN i18n parity tests for Stage 28A Step 2 Contract Conversion Hub UI (#8749).
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrContractConversionAiAuditResult,
  HrContractConversionHubResult,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { describeError } from '../src/lib/errors.ts';
import { translatorFor } from '../src/i18n/runtime.ts';

const cache = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC({ defaultOptions: { queries: { retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      hr: {
        contract: {
          conversionAiAudit: vi.fn(),
          oneClickConvert: vi.fn(),
        },
      },
    },
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    queryClient: cache.current,
  };
});

const {
  HrContractConversionHubPanel,
  buildOneClickConvertPayload,
  buildOneClickSheetState,
  getOneClickSheetValidation,
} = await import('../src/components/hr/HrContractConversionHubPanel.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const ENTITY_ID = '00000000-0000-7000-8000-000000000101';
const EMP_PAST30 = '00000000-0000-7000-8000-000000002801';
const EMP_PROB = '00000000-0000-7000-8000-000000002802';
const EMP_FINAL = '00000000-0000-7000-8000-000000002803';

function sampleHubData(): HrContractConversionHubResult {
  return {
    asOf: '2026-05-15',
    horizonDays: 30,
    legalEntityId: ENTITY_ID,
    hasOverdueViolations: true,
    summary: {
      totalActionable: 3,
      returnedCount: 3,
      probationOverdueCount: 1,
      probationEndingCount: 0,
      fixedTermPast30dAutoIndefiniteCount: 1,
      fixedTermWithin30dDeadlineCount: 0,
      fixedTermExpiringCount: 0,
      finalFixedTermMustIndefiniteCount: 1,
      art20AutoIndefiniteCount: 1,
      mustConvertToIndefiniteCount: 2,
      probationExceedsCapCount: 0,
      draftAddendumCount: 0,
      hasOverdueViolations: true,
    },
    items: [
      {
        employeeId: EMP_PAST30,
        employeeCode: 'NV-002801',
        displayName: 'Nguyễn Văn Quá Hạn',
        legalEntityId: ENTITY_ID,
        departmentId: null,
        departmentName: 'Kế toán',
        jobTitle: 'Kế toán viên',
        employmentId: '00000000-0000-7000-8000-000000003801',
        effectiveFrom: '2025-04-10',
        contractType: 'fixed_term',
        contractForm: 'electronic',
        termMonths: 12,
        contractEndOn: '2026-04-09',
        bucket: 'fixed_term_past_30d_auto_indefinite',
        urgencyRank: 0,
        daysDelta: -36,
        probationRoleTier: null,
        probationEndOn: null,
        probationCapDays: null,
        probationUsedDays: null,
        probationRemainingCapDays: null,
        maxProbationExtendedUntil: null,
        probationExceedsCap: false,
        latestProbationReviewId: null,
        latestProbationDecision: null,
        fixedTermSequence: 1,
        consecutiveFixedTermCount: 1,
        daysPastContractExpiry: 36,
        conversionDeadlineOn: '2026-05-09',
        art20AutoIndefiniteTriggered: true,
        mustConvertToIndefinite: true,
        recommendedAction: 'convert_to_indefinite',
        latestAddendumId: null,
        latestAddendumNumber: null,
        latestAddendumStatus: null,
        latestAddendumEsignStatus: null,
        statutoryReason: 'Hợp đồng hết hạn 36 ngày; mặc nhiên chuyển không xác định thời hạn theo Điều 20(2)(b).',
      },
      {
        employeeId: EMP_PROB,
        employeeCode: 'NV-002802',
        displayName: 'Trần Thị Thử Việc',
        legalEntityId: ENTITY_ID,
        departmentId: null,
        departmentName: 'Kinh doanh',
        jobTitle: 'Chuyên viên',
        employmentId: '00000000-0000-7000-8000-000000003802',
        effectiveFrom: '2026-03-27',
        contractType: 'fixed_term',
        contractForm: 'electronic',
        termMonths: 12,
        contractEndOn: '2027-03-26',
        bucket: 'probation_overdue',
        urgencyRank: 1,
        daysDelta: -5,
        probationRoleTier: 'college_or_above',
        probationEndOn: '2026-05-10',
        probationCapDays: 60,
        probationUsedDays: 45,
        probationRemainingCapDays: 15,
        maxProbationExtendedUntil: '2026-05-25',
        probationExceedsCap: false,
        latestProbationReviewId: null,
        latestProbationDecision: null,
        fixedTermSequence: 1,
        consecutiveFixedTermCount: 1,
        daysPastContractExpiry: null,
        conversionDeadlineOn: null,
        art20AutoIndefiniteTriggered: false,
        mustConvertToIndefinite: false,
        recommendedAction: 'review_probation',
        latestAddendumId: null,
        latestAddendumNumber: null,
        latestAddendumStatus: null,
        latestAddendumEsignStatus: null,
        statutoryReason: 'Quá hạn kết thúc thử việc 5 ngày; còn tối đa 15 ngày trong trần Điều 25.',
      },
      {
        employeeId: EMP_FINAL,
        employeeCode: 'NV-002803',
        displayName: 'Lê Văn Lần Hai',
        legalEntityId: ENTITY_ID,
        departmentId: null,
        departmentName: 'Kỹ thuật',
        jobTitle: 'Kỹ sư',
        employmentId: '00000000-0000-7000-8000-000000003803',
        effectiveFrom: '2025-05-26',
        contractType: 'fixed_term',
        contractForm: 'electronic',
        termMonths: 12,
        contractEndOn: '2026-05-25',
        bucket: 'final_fixed_term_must_indefinite',
        urgencyRank: 3,
        daysDelta: 10,
        probationRoleTier: null,
        probationEndOn: null,
        probationCapDays: null,
        probationUsedDays: null,
        probationRemainingCapDays: null,
        maxProbationExtendedUntil: null,
        probationExceedsCap: false,
        latestProbationReviewId: null,
        latestProbationDecision: null,
        fixedTermSequence: 2,
        consecutiveFixedTermCount: 2,
        daysPastContractExpiry: -10,
        conversionDeadlineOn: '2026-06-24',
        art20AutoIndefiniteTriggered: false,
        mustConvertToIndefinite: true,
        recommendedAction: 'convert_to_indefinite',
        latestAddendumId: null,
        latestAddendumNumber: null,
        latestAddendumStatus: null,
        latestAddendumEsignStatus: null,
        statutoryReason: 'Hợp đồng xác định thời hạn lần thứ 2 sắp hết hạn sau 10 ngày.',
      },
    ],
  };
}

function sampleAudit(): HrContractConversionAiAuditResult {
  return {
    ai: 'used',
    tainted: true,
    asOf: '2026-05-15',
    legalEntityId: ENTITY_ID,
    hasOverdueViolations: true,
    summary: 'Tại ngày 2026-05-15: có 1 hồ sơ quá hạn trên 30 ngày Điều 20 và 1 hồ sơ thử việc quá hạn.',
    highlights: ['Quá hạn trên 30 ngày Điều 20(2)(b): 1 hồ sơ.'],
    nextActions: ['Chuyển ngay hợp đồng quá hạn 30 ngày sang không xác định thời hạn.'],
    deterministicSummary: 'Tại ngày 2026-05-15: có 1 hồ sơ quá hạn trên 30 ngày Điều 20 và 1 hồ sơ thử việc quá hạn.',
  };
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

describe('HR Stage 28A S28-2 Contract Conversion Hub UI (#8749)', () => {
  beforeEach(() => {
    setActiveLocale('vi');
  });

  it('renders KPI cards, statutory Art. 20/25 badges, 1-click actions with min-h-11, and inline Ly banner', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrContractConversionHubPanel
            entities={[{ id: ENTITY_ID, name: 'Công ty Mẫu' }]}
            dataOverride={sampleHubData()}
            initialAuditOverride={sampleAudit()}
            onInspectEmployee={() => {}}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('id="hr-contract-conversion-hub"');
    expect(html).toContain('data-testid="hr-contract-conversion-hub-panel"');
    expect(html).toContain('data-testid="hr-contract-conversion-kpi-past30"');
    expect(html).toContain('data-testid="hr-contract-conversion-kpi-must-indefinite"');
    expect(html).toContain('data-testid="hr-contract-conversion-kpi-probation"');
    expect(html).toContain('data-testid="hr-contract-conversion-kpi-expiring"');
    expect(html).toContain('data-testid="hr-contract-conversion-art20-badge"');
    expect(html).toContain('data-testid="hr-contract-conversion-art25-badge"');
    expect(html).toContain(`data-testid="hr-contract-conversion-convert-indefinite-${EMP_PAST30}"`);
    expect(html).toContain(`data-testid="hr-contract-conversion-extend-probation-${EMP_PROB}"`);
    expect(html).toContain(`data-testid="hr-contract-conversion-convert-probation-${EMP_PROB}"`);
    expect(html).toContain('data-testid="hr-contract-conversion-hub-ai-box"');
    expect(html).toContain('min-h-11');
    expect(html).not.toMatch(/[\u2013\u2014]/);
  });

  it('renders Extend probation action and hides VN Art. 25 badge for Global uncapped probation rows (#13078)', () => {
    setActiveLocale('en');
    const globalItem = {
      ...sampleHubData().items[1]!,
      displayName: 'Alex Global Probation',
      probationRoleTier: null,
      probationCapDays: null,
      probationUsedDays: null,
      probationRemainingCapDays: null,
      maxProbationExtendedUntil: null,
      probationExceedsCap: false,
      statutoryReason: 'Probation ended 5 day(s) ago (2026-05-10); review probation outcome or extend probation.',
    };
    const globalHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrContractConversionHubPanel
            entities={[{ id: ENTITY_ID, name: 'Acme Global Inc.' }]}
            dataOverride={{
              ...sampleHubData(),
              summary: {
                ...sampleHubData().summary,
                totalActionable: 1,
                returnedCount: 1,
                probationOverdueCount: 1,
                fixedTermPast30dAutoIndefiniteCount: 0,
                finalFixedTermMustIndefiniteCount: 0,
                art20AutoIndefiniteCount: 0,
                mustConvertToIndefiniteCount: 0,
              },
              items: [globalItem],
            }}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );

    expect(globalHtml).toContain(`data-testid="hr-contract-conversion-extend-probation-${EMP_PROB}"`);
    expect(globalHtml).toContain(`data-testid="hr-contract-conversion-convert-probation-${EMP_PROB}"`);
    expect(globalHtml).not.toContain('data-testid="hr-contract-conversion-art25-badge"');

    const globalExtendSheet = buildOneClickSheetState(globalItem, 'extend_probation', '2026-05-15');
    expect(globalExtendSheet.effectiveFrom).toBe('2026-05-15');
    expect(globalExtendSheet.extendedUntil).toBe('2026-05-22');
    expect(getOneClickSheetValidation(globalExtendSheet).confirmDisabled).toBe(false);

    // Overdue by >7 days: uncapped Global rows must anchor extendedUntil from today, never backdating effectiveFrom.
    const longOverdueGlobalItem = {
      ...globalItem,
      effectiveFrom: '2026-01-01',
      probationEndOn: '2026-03-31',
      daysDelta: -45,
    };
    const longOverdueSheet = buildOneClickSheetState(longOverdueGlobalItem, 'extend_probation', '2026-05-15');
    expect(longOverdueSheet.effectiveFrom).toBe('2026-05-15');
    expect(longOverdueSheet.extendedUntil).toBe('2026-05-22');
    expect(longOverdueSheet.extendedUntil > '2026-05-15').toBe(true);
    expect(getOneClickSheetValidation(longOverdueSheet).confirmDisabled).toBe(false);
  });

  it('builds compliant sheet state and oneClickConvert payloads across modes', () => {
    const data = sampleHubData();
    const past30Item = data.items[0]!;
    const probItem = data.items[1]!;

    const extendSheet = buildOneClickSheetState(probItem, 'extend_probation', '2026-05-15');
    expect(extendSheet.extendedUntil).toBe('2026-05-25');
    expect(buildOneClickConvertPayload(extendSheet)).toMatchObject({
      employeeId: EMP_PROB,
      mode: 'extend_probation',
      extendedUntil: '2026-05-25',
    });

    const convertProbSheet = buildOneClickSheetState(probItem, 'convert_probation', '2026-05-15');
    expect(convertProbSheet.effectiveFrom).toBe('2026-05-11');
    expect(convertProbSheet.contractType).toBe('fixed_term');
    expect(convertProbSheet.contractEndOn).toBe('2027-03-26');
    expect(buildOneClickConvertPayload(convertProbSheet)).toMatchObject({
      employeeId: EMP_PROB,
      mode: 'convert_probation',
      contractType: 'fixed_term',
      contractEndOn: '2027-03-26',
    });

    const convertContractSheet = buildOneClickSheetState(past30Item, 'convert_contract', '2026-05-15');
    expect(convertContractSheet.contractType).toBe('indefinite');
    expect(buildOneClickConvertPayload(convertContractSheet)).toMatchObject({
      employeeId: EMP_PAST30,
      mode: 'convert_contract',
      contractType: 'indefinite',
    });

    expect(getOneClickSheetValidation(extendSheet).confirmDisabled).toBe(false);
    expect(
      getOneClickSheetValidation({ ...extendSheet, extendedUntil: '' }),
    ).toMatchObject({
      confirmDisabled: true,
      missingExtendedUntil: true,
    });

    const art20SheetMissingBasis = {
      ...convertContractSheet,
      contractType: 'fixed_term' as const,
      useArt20Exception: true,
      art20ExceptionCode: '' as const,
      art20ExceptionNote: 'abc',
    };
    expect(getOneClickSheetValidation(art20SheetMissingBasis)).toMatchObject({
      confirmDisabled: true,
      missingArt20ExceptionCode: true,
      shortArt20ExceptionNote: true,
    });

    const art20SheetShortNote = {
      ...art20SheetMissingBasis,
      art20ExceptionCode: 'foreign_employee' as const,
      art20ExceptionNote: '  abcd ',
    };
    expect(getOneClickSheetValidation(art20SheetShortNote)).toMatchObject({
      confirmDisabled: true,
      missingArt20ExceptionCode: false,
      shortArt20ExceptionNote: true,
    });

    expect(
      getOneClickSheetValidation({
        ...art20SheetShortNote,
        art20ExceptionNote: 'GP-2026-001',
      }).confirmDisabled,
    ).toBe(false);
  });

  it('renders empty state and error fallback cleanly', () => {
    const emptyHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrContractConversionHubPanel
            dataOverride={{
              ...sampleHubData(),
              hasOverdueViolations: false,
              summary: {
                ...sampleHubData().summary,
                totalActionable: 0,
                returnedCount: 0,
                probationOverdueCount: 0,
                fixedTermPast30dAutoIndefiniteCount: 0,
                finalFixedTermMustIndefiniteCount: 0,
                hasOverdueViolations: false,
              },
              items: [],
            }}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(emptyHtml).toContain('Không có hồ sơ thử việc hay hợp đồng cần xử lý');

    const errHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <HrContractConversionHubPanel errorOverride={new Error('Không thể tải dữ liệu')} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(errHtml).toContain('Không thể tải dữ liệu');
  });

  it('keeps full VI/EN i18n parity with zero em/en dashes, zero raw < >, and zero assistant wording', () => {
    expect(collectLeafKeys(viMessages.hrEmployees.contractConversionHub)).toEqual(
      collectLeafKeys(en.hrEmployees.contractConversionHub),
    );
    expect(viMessages.commands.hr.contract.one_click_convert).toBeTruthy();
    expect(en.commands.hr.contract.one_click_convert).toBeTruthy();

    const err = {
      code: 'HR_PROBATION_CAP_EXCEEDED',
      status: 422,
      message: viMessages.kernelErrors.codes.HR_PROBATION_CAP_EXCEEDED,
    };
    expect(describeError(err, translatorFor('vi'), 'vi')).toBe(
      viMessages.kernelErrors.codes.HR_PROBATION_CAP_EXCEEDED,
    );
    expect(describeError(err, translatorFor('en'), 'en')).toBe(
      en.kernelErrors.codes.HR_PROBATION_CAP_EXCEEDED,
    );

    const texts = [
      ...collectLeafValues(viMessages.hrEmployees.contractConversionHub),
      ...collectLeafValues(en.hrEmployees.contractConversionHub),
      viMessages.commands.hr.contract.one_click_convert,
      en.commands.hr.contract.one_click_convert,
      viMessages.kernelErrors.codes.HR_PROBATION_CAP_EXCEEDED,
      en.kernelErrors.codes.HR_PROBATION_CAP_EXCEEDED,
    ];
    for (const s of texts) {
      expect(s).not.toMatch(/[\u2013\u2014<>]/);
      expect(s.normalize('NFC')).not.toMatch(/assistant|trợ lý/i);
    }
  });
});
