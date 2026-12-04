// SPDX-License-Identifier: AGPL-3.0-only
// SSR UI and i18n parity tests for HR Stage 10A (#2539 S10-1) payslip email notification panel and every aiStates key.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COWORKER_ROSTER,
  HR_PAYSLIP_DELIVERY_AI_STATES,
  type HrPayslipDeliverySummaryResult,
  type HrPayslipEmailListResult,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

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
    client: {
      hr: {
        payroll: {
          payslips: {
            emailSend: vi.fn(),
            emailDeliverySummary: vi.fn(),
          },
        },
      },
    },
    getCurrentOrg: () => 'demo-org',
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
  };
});

const { HrPayslipEmailPanel, PayslipDeliveryLyCard } = await import(
  '../src/components/hr-stage10a-payslip-email-panel.tsx'
);
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const RUN_ID = '00000000-0000-7000-8000-000000000901';
const LE_ID = '00000000-0000-7000-8000-000000000902';
const EMP_1 = '00000000-0000-7000-8000-000000000903';
const EMP_2 = '00000000-0000-7000-8000-000000000904';
const EMP_3 = '00000000-0000-7000-8000-000000000905';
const EMP_4 = '00000000-0000-7000-8000-000000000906';
const EMP_5 = '00000000-0000-7000-8000-000000000907';

const wrap = (node: React.ReactNode, locale: 'vi' | 'en') => {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
};

describe('HR Stage 10A payslip email UI (#2539)', () => {
  beforeEach(() => cache.current.clear());

  it('renders Send payslip notifications button, PHONE_TARGET, and ready/queued/sent/failed/missing_email status rows in vi and en', () => {
    const listResult: HrPayslipEmailListResult = {
      runId: RUN_ID,
      month: '2026-11',
      runStatus: 'approved',
      summary: {
        totalEligible: 5,
        readyToSend: 1,
        queued: 1,
        sent: 1,
        failed: 1,
        skippedNoEmail: 1,
      },
      rows: [
        {
          id: null,
          legalEntityId: LE_ID,
          runId: RUN_ID,
          employeeId: EMP_4,
          employeeName: 'Phạm Thị Dung',
          noticeKind: 'payslip',
          status: 'ready',
          mailMessageId: null,
          recipientHint: 'du***@company.vn',
          providerMessageId: null,
          errorCode: null,
          queuedAt: null,
          sentAt: null,
          failedAt: null,
          updatedAt: null,
        },
        {
          id: '00000000-0000-7000-8000-000000000914',
          legalEntityId: LE_ID,
          runId: RUN_ID,
          employeeId: EMP_5,
          employeeName: 'Hoàng Văn Em',
          noticeKind: 'payslip',
          status: 'queued',
          mailMessageId: '00000000-0000-7000-8000-000000000924',
          recipientHint: 'em***@company.vn',
          providerMessageId: null,
          errorCode: null,
          queuedAt: '2026-11-30T08:05:00.000Z',
          sentAt: null,
          failedAt: null,
          updatedAt: '2026-11-30T08:05:00.000Z',
        },
        {
          id: '00000000-0000-7000-8000-000000000911',
          legalEntityId: LE_ID,
          runId: RUN_ID,
          employeeId: EMP_1,
          employeeName: 'Nguyễn Văn An',
          noticeKind: 'payslip',
          status: 'sent',
          mailMessageId: '00000000-0000-7000-8000-000000000921',
          recipientHint: 'an***@company.vn',
          providerMessageId: 'msg_123',
          errorCode: null,
          queuedAt: '2026-11-30T08:00:00.000Z',
          sentAt: '2026-11-30T08:01:00.000Z',
          failedAt: null,
          updatedAt: '2026-11-30T08:01:00.000Z',
        },
        {
          id: '00000000-0000-7000-8000-000000000912',
          legalEntityId: LE_ID,
          runId: RUN_ID,
          employeeId: EMP_2,
          employeeName: 'Trần Thị Bình',
          noticeKind: 'payslip',
          status: 'failed',
          mailMessageId: '00000000-0000-7000-8000-000000000922',
          recipientHint: 'bi***@company.vn',
          providerMessageId: null,
          errorCode: 'MAIL_SUPPRESSED',
          queuedAt: null,
          sentAt: null,
          failedAt: '2026-11-30T08:00:00.000Z',
          updatedAt: '2026-11-30T08:00:00.000Z',
        },
        {
          id: '00000000-0000-7000-8000-000000000913',
          legalEntityId: LE_ID,
          runId: RUN_ID,
          employeeId: EMP_3,
          employeeName: 'Lê Văn Cường',
          noticeKind: 'payslip',
          status: 'skipped_no_email',
          mailMessageId: null,
          recipientHint: null,
          providerMessageId: null,
          errorCode: 'MISSING_EMAIL',
          queuedAt: null,
          sentAt: null,
          failedAt: null,
          updatedAt: '2026-11-30T08:00:00.000Z',
        },
      ],
    };

    cache.current.setQueryData(['hr', 'payroll', 'payslips', 'emailList', { runId: RUN_ID }], listResult);

    const htmlVi = wrap(<HrPayslipEmailPanel runId={RUN_ID} />, 'vi');
    expect(htmlVi).toContain('data-testid="hr-payslip-email-send-btn"');
    expect(htmlVi).toContain('data-testid="hr-payslip-email-resend-btn"');
    expect(htmlVi).toContain('min-h-11');
    expect(htmlVi).toContain(viMessages.hrPayroll.payslipEmail.sendBtn);
    expect(htmlVi).toContain(viMessages.hrPayroll.payslipEmail.status.ready);
    expect(htmlVi).toContain(viMessages.hrPayroll.payslipEmail.status.queued);
    expect(htmlVi).toContain(viMessages.hrPayroll.payslipEmail.status.sent);
    expect(htmlVi).toContain(viMessages.hrPayroll.payslipEmail.status.failed);
    expect(htmlVi).toContain(viMessages.hrPayroll.payslipEmail.status.skipped_no_email);
    expect(htmlVi).toContain('an***@company.vn');
    expect(htmlVi).toContain('MAIL_SUPPRESSED');

    const htmlEn = wrap(<HrPayslipEmailPanel runId={RUN_ID} />, 'en');
    expect(htmlEn).toContain(enMessages.hrPayroll.payslipEmail.sendBtn);
    expect(htmlEn).toContain(enMessages.hrPayroll.payslipEmail.status.ready);
    expect(htmlEn).toContain(enMessages.hrPayroll.payslipEmail.status.queued);
    expect(htmlEn).toContain(enMessages.hrPayroll.payslipEmail.status.sent);
    expect(htmlEn).toContain(enMessages.hrPayroll.payslipEmail.status.failed);
    expect(htmlEn).toContain(enMessages.hrPayroll.payslipEmail.status.skipped_no_email);
  });

  it('renders every hrPayroll.payslipEmail.aiStates key in both vi and en under I18nProvider', () => {
    for (const aiState of HR_PAYSLIP_DELIVERY_AI_STATES) {
      const sample: HrPayslipDeliverySummaryResult = {
        runId: RUN_ID,
        month: '2026-11',
        runStatus: 'approved',
        aiState,
        summary: `Summary (${aiState})`,
        deterministicSummary: 'Deterministic summary',
        counts: { totalEligible: 3, readyToSend: 1, queued: 0, sent: 1, failed: 1, skippedNoEmail: 0 },
      };

      const htmlVi = wrap(<PayslipDeliveryLyCard result={sample} />, 'vi');
      const expectedVi = viMessages.hrPayroll.payslipEmail.aiStates[aiState].replace(
        '{finance}',
        COWORKER_ROSTER.finance,
      );
      expect(htmlVi).toContain(expectedVi);

      const htmlEn = wrap(<PayslipDeliveryLyCard result={sample} />, 'en');
      const expectedEn = enMessages.hrPayroll.payslipEmail.aiStates[aiState].replace(
        '{finance}',
        COWORKER_ROSTER.finance,
      );
      expect(htmlEn).toContain(expectedEn);
    }
  });
});
