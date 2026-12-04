// SPDX-License-Identifier: AGPL-3.0-only
// SSR UI & VI/EN i18n parity tests for HR Stage 9A attendance correction & comp-off panels (#6009).
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrAttendanceCorrectionView,
  HrCompOffListResult,
  HrSelfAttendanceCorrectionListResult,
  HrSelfRequestDraftResult,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'demo-org' }),
  Link: ({ children, ...rest }: Record<string, unknown>) => <a {...rest}>{children as never}</a>,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['hr'] }),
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
        if (prop === 'mutationOptions') {
          return () => ({ mutationFn: vi.fn() });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {},
    queryClient: cache.current,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

const { HrAttendanceCorrectionCard } = await import('../src/components/hr-attendance-correction-card.tsx');
const { HrSelfOvertimeCard } = await import('../src/components/hr-onboarding-ot-card.tsx');
const { HrSelfCoworkerCard } = await import('../src/components/hr-self-coworker-card.tsx');
const { HrAttendanceCorrectionsQueuePanel, HrCompOffLedgerPanel } = await import(
  '../src/components/hr-stage9a-attendance-panels.tsx'
);
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

function wrap(ui: React.ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

function collectLeafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...collectLeafKeys(v as Record<string, unknown>, next));
    } else {
      out.push(next);
    }
  }
  return out.sort();
}

beforeEach(() => {
  cache.current.clear();
  setActiveLocale('vi');
});

describe('HR Stage 9A attendance correction & comp-off UI (#6009)', () => {
  it('maintains strict VI/EN i18n leaf key parity for all Stage 9A namespaces and avoids em/en dashes', () => {
    const groups: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [enMessages.hrMy.attendance.corrections, viMessages.hrMy.attendance.corrections],
      [enMessages.hrMy.overtime, viMessages.hrMy.overtime],
      [enMessages.hrMy.coworker.draft, viMessages.hrMy.coworker.draft],
      [enMessages.hrAttendance.corrections, viMessages.hrAttendance.corrections],
      [enMessages.hrAttendance.compOff, viMessages.hrAttendance.compOff],
      [enMessages.commands.hr, viMessages.commands.hr],
      [enMessages.kernelErrors.codes, viMessages.kernelErrors.codes],
    ];
    for (const [enGroup, viGroup] of groups) {
      expect(collectLeafKeys(viGroup)).toEqual(collectLeafKeys(enGroup));
    }
    const serialized = JSON.stringify([
      enMessages.hrMy.attendance.corrections,
      viMessages.hrMy.attendance.corrections,
      enMessages.hrAttendance.corrections,
      viMessages.hrAttendance.corrections,
      enMessages.hrAttendance.compOff,
      viMessages.hrAttendance.compOff,
    ]);
    expect(serialized).not.toMatch(/[\u2013\u2014]/);
  });

  it('renders self-service correction form & team pending queue with cleanMatch badge', () => {
    const sampleCorr: HrAttendanceCorrectionView = {
      id: '00000000-0000-7000-8000-000000000001',
      legalEntityId: '00000000-0000-7000-8000-000000000010',
      employeeId: '00000000-0000-7000-8000-000000000020',
      employeeName: 'Nguyễn Minh Khôi',
      departmentId: null,
      departmentName: 'Kỹ thuật',
      attendanceLogId: null,
      kind: 'client_visit',
      attendanceDate: '2026-11-20',
      requestedCheckIn: '2026-11-20T01:30:00.000Z',
      requestedCheckOut: '2026-11-20T10:30:00.000Z',
      reason: 'Gặp khách hàng ngoài văn phòng',
      status: 'pending_l1',
      l1ApproverUserId: null,
      l1ActedAt: null,
      finalActedBy: null,
      finalActedAt: null,
      decisionNote: null,
      matchesApprovedShift: true,
      matchesApprovedTrip: true,
      cleanMatch: true,
      createdAt: '2026-11-20T11:00:00.000Z',
      updatedAt: '2026-11-20T11:00:00.000Z',
    };

    const cachedData: HrSelfAttendanceCorrectionListResult = {
      requests: [sampleCorr],
      teamPending: [sampleCorr],
    };
    cache.current.setQueryData(
      ['hr', 'self', 'attendance', 'corrections', 'list', { scope: 'all', limit: 100 }],
      cachedData,
    );

    const html = wrap(
      <HrAttendanceCorrectionCard
        linked={true}
        managesTeam={true}
        prefill={{
          version: 1,
          attendanceDate: '2026-11-20',
          kind: 'client_visit',
          requestedCheckIn: '08:30',
          requestedCheckOut: '17:30',
          reason: 'Gặp khách hàng',
          aiDrafted: true,
        }}
      />,
      'vi',
    );
    expect(html).toContain('hr-my-correction-form');
    expect(html).toContain('hr-my-correction-ai-draft-badge');
    expect(html).toContain('Nguyễn Minh Khôi');
    expect(html).toContain('Khớp ca / công tác đã duyệt');
    expect(html).toContain('hr-my-corr-approve-l1');
  });

  it('renders weekend OT comp-off toggle and Ly attendance_correction draft preview', () => {
    const otHtml = wrap(
      <HrSelfOvertimeCard
        linked={true}
        prefill={{
          version: 1,
          workDate: '2026-11-22',
          hours: '4',
          dayType: 'weekend',
          isNight: false,
          creditToCompOff: true,
          reason: 'Trực cuối tuần đổi nghỉ bù',
        }}
      />,
      'en',
    );
    expect(otHtml).toContain('hr-my-ot-credit-compoff');

    const draftResult: HrSelfRequestDraftResult = {
      aiStatus: 'used',
      source: 'ai',
      tainted: true,
      draft: {
        kind: 'attendance_correction',
        correctionKind: 'missed_checkout',
        attendanceDate: '2026-11-21',
        requestedCheckInTime: null,
        requestedCheckOutTime: '17:45',
        reason: 'Forgot to check out',
      },
    };
    const lyHtml = wrap(
      <HrSelfCoworkerCard
        linked={true}
        onApplyLeave={vi.fn()}
        onApplyOvertime={vi.fn()}
        onApplyCorrection={vi.fn()}
        initialDraftResult={draftResult}
      />,
      'en',
    );
    expect(lyHtml).toContain('hr-my-ly-draft-correction');
    expect(lyHtml).toContain('hr-my-ly-apply-correction');
    expect(lyHtml).toContain('17:45');
  });

  it('renders admin correction queue and comp-off ledger summary on /hr/attendance', () => {
    const compOffData: HrCompOffListResult = {
      legalEntityId: '00000000-0000-7000-8000-000000000010',
      balances: [
        {
          employeeId: '00000000-0000-7000-8000-000000000020',
          employeeName: 'Nguyễn Minh Khôi',
          legalEntityId: '00000000-0000-7000-8000-000000000010',
          balanceHours: '12.00',
          totalCreditedHours: '12.00',
          totalDebitedHours: '0.00',
          scheduledHoursPerDay: '8.00',
          availableLeaveDays: '1.50',
        },
      ],
      entries: [
        {
          id: '00000000-0000-7000-8000-000000000030',
          legalEntityId: '00000000-0000-7000-8000-000000000010',
          employeeId: '00000000-0000-7000-8000-000000000020',
          employeeName: 'Nguyễn Minh Khôi',
          hoursDelta: '8.00',
          sourceKind: 'overtime_credit',
          overtimeRequestId: '00000000-0000-7000-8000-000000000040',
          leaveRequestId: null,
          workDate: '2026-11-15',
          expiresOn: null,
          status: 'active',
          note: null,
          createdAt: '2026-11-15T12:00:00.000Z',
        },
      ],
    };
    cache.current.setQueryData(
      ['hr', 'attendance', 'compOff', 'list', { legalEntityId: '00000000-0000-7000-8000-000000000010', limit: 50 }],
      compOffData,
    );
    cache.current.setQueryData(
      ['hr', 'attendance', 'corrections', 'list', { month: '2026-11', legalEntityId: '00000000-0000-7000-8000-000000000010', limit: 100 }],
      [],
    );

    const html = wrap(
      <>
        <HrAttendanceCorrectionsQueuePanel
          month="2026-11"
          legalEntityId="00000000-0000-7000-8000-000000000010"
          onChanged={async () => undefined}
        />
        <HrCompOffLedgerPanel
          legalEntityId="00000000-0000-7000-8000-000000000010"
          employees={[]}
        />
      </>,
      'en',
    );
    expect(html).toContain('hr-attendance-corrections-card');
    expect(html).toContain('hr-attendance-compoff-card');
    expect(html).toContain('Nguyễn Minh Khôi');
    expect(html).toContain('12.00 h (1.50 d)');
  });
});
