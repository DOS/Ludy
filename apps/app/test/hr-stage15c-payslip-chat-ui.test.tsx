// SPDX-License-Identifier: AGPL-3.0-only
// Stage 15 (S15-3, #7128): UI unit & i18n parity tests for HrPayslipPublishPanel Telegram link-only notify button.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HrPayslipChatStatusResult, HrPayslipReceiptView } from '@ludy/kernel-contract';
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
            queryFn: () => Promise.reject(new Error('not fetched in SSR')),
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
            publish: vi.fn(),
            chatNotify: vi.fn(),
            resolveDispute: vi.fn(),
          },
        },
      },
    },
    getCurrentOrg: () => 'demo-org',
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
  };
});

const { HrPayslipPublishPanel } = await import('../src/components/hr-stage7e-payroll-panels.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const RUN_ID = '00000000-0000-7000-8000-000000001503';
const LE_ID = '00000000-0000-7000-8000-000000001504';
const EMP_ID = '00000000-0000-7000-8000-000000001505';

function wrap(node: React.ReactNode, locale: 'vi' | 'en'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}

describe('HR Stage 15C payslip publish Telegram notify UI (#7128)', () => {
  beforeEach(() => cache.current.clear());

  it('maintains vi/en i18n parity for stage7e chatNotify keys and commands.hr.payslip', () => {
    expect(Object.keys(viMessages.hrPayroll.stage7e).sort()).toEqual(
      Object.keys(enMessages.hrPayroll.stage7e).sort(),
    );
    expect(Object.keys(viMessages.commands.hr.payslip).sort()).toEqual(
      Object.keys(enMessages.commands.hr.payslip).sort(),
    );
    expect(viMessages.commands.hr.payslip.chat_notify).toBeTruthy();
    expect(enMessages.commands.hr.payslip.chat_notify).toBeTruthy();
    expect(viMessages.commands.hr.payslip.chat_status).toBeTruthy();
    expect(enMessages.commands.hr.payslip.chat_status).toBeTruthy();
  });

  it('renders chat-notify button disabled on draft, enabled on approved/published, hidden when canManage=false, in vi and en', () => {
    const receipts: HrPayslipReceiptView[] = [
      {
        id: '00000000-0000-7000-8000-000000001506',
        legalEntityId: LE_ID,
        runId: RUN_ID,
        lineId: '00000000-0000-7000-8000-000000001507',
        employeeId: EMP_ID,
        employeeName: 'Nguyễn Văn An',
        status: 'published',
        publishedAt: '2026-12-01T08:00:00.000Z',
        viewedAt: null,
        confirmedAt: null,
        disputedAt: null,
        disputeReason: null,
        resolvedBy: null,
        resolvedAt: null,
        resolutionNote: null,
      },
    ];
    const chatStatus: HrPayslipChatStatusResult = {
      runId: RUN_ID,
      month: '2026-12',
      runStatus: 'approved',
      enabledTelegramChannelsCount: 1,
      eligibleEmployeesCount: 3,
      optedInCount: 2,
      notifiedCount: 1,
    };

    cache.current.setQueryData(['hr', 'payroll', 'payslips', 'receipts', { runId: RUN_ID }], receipts);
    cache.current.setQueryData(['hr', 'payroll', 'payslips', 'chatStatus', { runId: RUN_ID }], chatStatus);

    // Approved / paid / closed runs: button is enabled and shows PDPL note + readiness badge + PHONE_TARGET
    const approvedVi = wrap(<HrPayslipPublishPanel runId={RUN_ID} runStatus="approved" canManage={true} />, 'vi');
    const notifyBtnViMatch = /<button[^>]*data-testid="hr-payslips-chat-notify-btn"[^>]*>/.exec(approvedVi);
    expect(notifyBtnViMatch).not.toBeNull();
    expect(notifyBtnViMatch![0]).not.toMatch(/\bdisabled(?:=|(?=>|\s))/);
    expect(approvedVi).toContain(viMessages.hrPayroll.stage7e.chatNotifyBtn);
    expect(approvedVi).toContain('Chỉ gửi liên kết (PDPL)');
    expect(approvedVi).toContain('2/3 nhân sự đã bật Telegram (đã xếp hàng: 1)');
    expect(approvedVi).toContain('max-md:min-h-11');

    const paidEn = wrap(<HrPayslipPublishPanel runId={RUN_ID} runStatus="paid" canManage={true} />, 'en');
    const notifyBtnEnMatch = /<button[^>]*data-testid="hr-payslips-chat-notify-btn"[^>]*>/.exec(paidEn);
    expect(notifyBtnEnMatch).not.toBeNull();
    expect(notifyBtnEnMatch![0]).not.toMatch(/\bdisabled(?:=|(?=>|\s))/);
    expect(paidEn).toContain(enMessages.hrPayroll.stage7e.chatNotifyBtn);
    expect(paidEn).toContain('Link-only (PDPL)');
    expect(paidEn).toContain('2/3 opted in on Telegram (queued/sent: 1)');

    const closedVi = wrap(<HrPayslipPublishPanel runId={RUN_ID} runStatus="closed" canManage={true} />, 'vi');
    const closedBtnMatch = /<button[^>]*data-testid="hr-payslips-chat-notify-btn"[^>]*>/.exec(closedVi);
    expect(closedBtnMatch).not.toBeNull();
    expect(closedBtnMatch![0]).not.toMatch(/\bdisabled(?:=|(?=>|\s))/);

    // Non-approved statuses (draft, open, calculating): button is rendered disabled
    for (const nonApprovedStatus of ['draft', 'open', 'calculating']) {
      const blockedVi = wrap(
        <HrPayslipPublishPanel runId={RUN_ID} runStatus={nonApprovedStatus} canManage={true} />,
        'vi',
      );
      const blockedBtnMatch = /<button[^>]*data-testid="hr-payslips-chat-notify-btn"[^>]*>/.exec(blockedVi);
      expect(blockedBtnMatch).not.toBeNull();
      expect(blockedBtnMatch![0]).toContain('disabled');
    }

    // Non-manager: chat-notify button & PDPL meta hidden
    const nonManagerVi = wrap(<HrPayslipPublishPanel runId={RUN_ID} runStatus="approved" canManage={false} />, 'vi');
    expect(nonManagerVi).not.toContain('data-testid="hr-payslips-chat-notify-btn"');
    expect(nonManagerVi).not.toContain('data-testid="hr-payslips-chat-notify-meta"');
  });
});
