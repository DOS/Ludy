// SPDX-License-Identifier: AGPL-3.0-only
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrPayslip,
  HrPayslipReceiptView,
  HrPolicyAcknowledgementView,
  HrPolicyNotesListResult,
  HrSelfPayslipReceiptView,
  HrSelfPolicyAcknowledgementView,
} from '@ludy/kernel-contract';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { en as enMessages } from '../src/i18n/messages/en.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'demo-org' }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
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
    client: {},
    getCurrentOrg: () => 'demo-org',
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
  };
});

const { HrPayslipPublishPanel, HrPolicyPublishPanel } = await import('../src/components/hr-stage7e-payroll-panels.tsx');
const { HrSelfPayslipReceiptBar, HrSelfPoliciesCard } = await import('../src/components/hr-stage7e-self-cards.tsx');
const { SelfPayslipDetail } = await import('../src/routes/hr-my.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const wrap = (node: React.ReactNode, locale: 'vi' | 'en' = 'vi') => {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
};

const RUN_ID = '00000000-0000-7000-8000-000000000701';
const LINE_ID = '00000000-0000-7000-8000-000000000702';
const EMP_ID = '00000000-0000-7000-8000-000000000703';
const LE_ID = '00000000-0000-7000-8000-000000000704';
const RECEIPT_ID = '00000000-0000-7000-8000-000000000705';
const NOTE_ID = '00000000-0000-7000-8000-000000000706';
const ACK_ID = '00000000-0000-7000-8000-000000000707';

describe('HR Stage 7E payslip publishing & policy acknowledgement UI (#5382)', () => {
  beforeEach(() => cache.current.clear());

  it('renders payroll payslip publishing and policy acknowledgement panels in vi and en', () => {
    const receipts: HrPayslipReceiptView[] = [
      {
        id: RECEIPT_ID,
        legalEntityId: LE_ID,
        runId: RUN_ID,
        lineId: LINE_ID,
        employeeId: EMP_ID,
        employeeName: 'Trần Thị Bình',
        status: 'disputed',
        publishedAt: '2026-11-01T08:00:00.000Z',
        viewedAt: '2026-11-01T09:00:00.000Z',
        confirmedAt: null,
        disputedAt: '2026-11-01T10:00:00.000Z',
        disputeReason: 'Cần kiểm tra phụ cấp ăn trưa',
        resolvedBy: null,
        resolvedAt: null,
        resolutionNote: null,
      },
    ];
    cache.current.setQueryData(['hr', 'payroll', 'payslips', 'receipts', { runId: RUN_ID }], receipts);

    const publishVi = wrap(<HrPayslipPublishPanel runId={RUN_ID} />, 'vi');
    expect(publishVi).toContain('data-testid="hr-payslips-publish-btn"');
    expect(publishVi).toContain('data-testid="hr-payslip-receipt-row"');
    expect(publishVi).toContain('Trần Thị Bình');
    expect(publishVi).toContain('Cần kiểm tra phụ cấp ăn trưa');
    expect(publishVi).toContain('data-testid="hr-payslip-dispute-resolve"');

    const publishEn = wrap(<HrPayslipPublishPanel runId={RUN_ID} />, 'en');
    expect(publishEn).toContain(enMessages.hrPayroll.stage7e.publishBtn);
    expect(publishEn).toContain(enMessages.hrPayroll.stage7e.resolveBtn);

    const notesResult: HrPolicyNotesListResult = {
      notesAvailable: true,
      notes: [{ id: NOTE_ID, title: 'Nội quy lao động 2026', updatedAt: '2026-11-01T08:00:00.000Z' }],
    };
    const acks: HrPolicyAcknowledgementView[] = [
      {
        id: ACK_ID,
        legalEntityId: LE_ID,
        employeeId: EMP_ID,
        employeeName: 'Nguyễn Văn An',
        noteId: NOTE_ID,
        policyTitle: 'Nội quy lao động 2026',
        policyVersion: 'v1',
        status: 'acknowledged',
        acknowledgedAt: '2026-11-01T12:00:00.000Z',
        createdAt: '2026-11-01T08:00:00.000Z',
      },
    ];
    cache.current.setQueryData(['hr', 'policies', 'notes', {}], notesResult);
    cache.current.setQueryData(['hr', 'policies', 'acknowledgements', { limit: 200 }], acks);

    const policyVi = wrap(<HrPolicyPublishPanel />, 'vi');
    expect(policyVi).toContain('data-testid="hr-policy-publish-btn"');
    expect(policyVi).toContain('Nội quy lao động 2026');
    expect(policyVi).toContain(viMessages.hrPayroll.stage7e.policyStatus.acknowledged);
  });

  it('renders self payslip receipt actions, Ly explain hook, and self policy acknowledgement cards', () => {
    const selfReceipt: HrSelfPayslipReceiptView = {
      id: RECEIPT_ID,
      runId: RUN_ID,
      lineId: LINE_ID,
      month: '2026-10',
      status: 'viewed',
      publishedAt: '2026-11-01T08:00:00.000Z',
      viewedAt: '2026-11-01T09:00:00.000Z',
      confirmedAt: null,
      disputedAt: null,
      disputeReason: null,
      resolvedAt: null,
      resolutionNote: null,
    };

    const barHtml = wrap(<HrSelfPayslipReceiptBar receipt={selfReceipt} />, 'vi');
    expect(barHtml).toContain('data-testid="hr-my-payslip-receipt-bar"');
    expect(barHtml).toContain('data-testid="hr-my-payslip-confirm"');
    expect(barHtml).toContain('data-testid="hr-my-payslip-dispute-toggle"');

    const payslip: HrPayslip = {
      lineId: LINE_ID,
      runId: RUN_ID,
      month: '2026-10',
      status: 'approved',
      employerName: 'Công ty TNHH Ludy',
      employeeName: 'Nguyễn Văn An',
      figures: {
        gross: '15000000',
        employeeInsurance: '1575000',
        employerInsurance: '3225000',
        unionFee: '150000',
        taxableIncome: '13425000',
        pit: '121250',
        net: '13303750',
        employerCost: '18375000',
      },
      breakdown: {
        pay: { baseWage: '15000000', allowances: [], overtime: [], nightWork: null, bonus: '0' },
        insurance: { base: '15000000', funds: [] },
        deductions: { advance: '0', damage: '0', other: '0' },
      },
      inputs: {},
    };
    cache.current.setQueryData(['hr', 'self', 'payslips', 'get', { lineId: LINE_ID }], payslip);

    const detailHtml = wrap(<SelfPayslipDetail lineId={LINE_ID} receipt={selfReceipt} onClose={() => undefined} initialExplained />, 'vi');
    expect(detailHtml).toContain('data-testid="hr-my-payslip-explanation"');
    expect(detailHtml).toContain('data-testid="hr-my-payslip-receipt-bar"');

    const selfPolicies: HrSelfPolicyAcknowledgementView[] = [
      {
        id: ACK_ID,
        noteId: NOTE_ID,
        policyTitle: 'Nội quy lao động 2026',
        policyVersion: 'v1',
        noteBody: 'Giờ làm việc tiêu chuẩn 8 tiếng/ngày.',
        noteAvailable: true,
        status: 'pending',
        acknowledgedAt: null,
        createdAt: '2026-11-01T08:00:00.000Z',
      },
    ];
    cache.current.setQueryData(['hr', 'self', 'policies', 'list', { limit: 100 }], selfPolicies);

    const policiesVi = wrap(<HrSelfPoliciesCard />, 'vi');
    expect(policiesVi).toContain('data-testid="hr-my-policies"');
    expect(policiesVi).toContain('data-testid="hr-my-policy-ack-btn"');
    expect(policiesVi).toContain('Giờ làm việc tiêu chuẩn 8 tiếng/ngày.');
    expect(policiesVi).toContain(viMessages.hrMy.policies.ackBtn);
  });
});
