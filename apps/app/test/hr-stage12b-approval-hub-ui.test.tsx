// SPDX-License-Identifier: AGPL-3.0-only
// Stage 12B (S12-2, #6671, #7048): SSR UI, operational vs MFA/payroll-excluded item gating,
// localized status labels, accessible batchNote label, L1 delegation form & table,
// canManage=false member scope, <LoadError> error state, stacked 375px tables,
// >=44px phone tap targets, and VI/EN i18n parity tests for HrApprovalHubPanel.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HR_APPROVAL_ATTENTION_FLAGS,
  HR_APPROVAL_HUB_KINDS,
  type HrApprovalDelegationListResult,
  type HrApprovalsInboxResult,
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
  cache.current = new QC({ defaultOptions: { queries: { retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched in SSR')),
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
    client: {
      hr: {
        approvals: {
          batchDecide: vi.fn(),
          triage: vi.fn(),
          delegation: {
            create: vi.fn(),
            revoke: vi.fn(),
          },
        },
      },
    },
    queryClient: cache.current,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
  };
});

const { HrApprovalHubPanel } = await import('../src/components/hr-approval-hub-panel.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const LE_ID = '00000000-0000-7000-8000-000000001201';
const EMP_ID_1 = '00000000-0000-7000-8000-000000001211';
const EMP_ID_2 = '00000000-0000-7000-8000-000000001212';
const EMP_ID_3 = '00000000-0000-7000-8000-000000001213';
const EMP_ID_4 = '00000000-0000-7000-8000-000000001214';
const USER_ID_MGR = '00000000-0000-7000-8000-000000001221';
const USER_ID_DEL = '00000000-0000-7000-8000-000000001222';
const ITEM_CLEAN_ID = '00000000-0000-7000-8000-000000001231';
const ITEM_MFA_ID = '00000000-0000-7000-8000-000000001232';
const ITEM_SALARY_ID = '00000000-0000-7000-8000-000000001233';
const ITEM_DELEGATED_ID = '00000000-0000-7000-8000-000000001234';
const DEL_ACTIVE_ID = '00000000-0000-7000-8000-000000001241';
const DEL_REVOKED_ID = '00000000-0000-7000-8000-000000001242';

function wrap(ui: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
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

function setQueryError(queryKey: readonly unknown[], message: string): void {
  const query = cache.current.getQueryCache().build(cache.current, {
    queryKey,
    queryFn: () => Promise.reject(new Error(message)),
  });
  query.setState({
    ...query.state,
    status: 'error',
    fetchStatus: 'idle',
    error: new Error(message),
    errorUpdateCount: 1,
    errorUpdatedAt: Date.now(),
  });
}

function seedHubQueries({
  legalEntityId = LE_ID,
  callerRole = 'admin',
  canApproveAll = true,
  managedEntities,
  omitInboxLegalEntity = false,
}: {
  legalEntityId?: string;
  callerRole?: 'owner' | 'admin' | 'member';
  canApproveAll?: boolean;
  managedEntities?: HrApprovalDelegationListResult['managedEntities'];
  omitInboxLegalEntity?: boolean;
} = {}): void {
  const inboxData: HrApprovalsInboxResult = {
    todayVn: '2026-12-07',
    callerRole,
    items: [
      {
        kind: 'leave_request',
        id: ITEM_CLEAN_ID,
        legalEntityId,
        employeeId: EMP_ID_1,
        employeeName: 'Nguyễn Thị An',
        departmentId: null,
        departmentName: 'Kỹ thuật',
        status: 'pending_l1',
        approvalStage: 'l1',
        canCallerApprove: true,
        viaDelegation: false,
        delegatorUserId: null,
        delegatorName: null,
        isBatchEligible: true,
        attentionFlags: [],
        subKind: 'annual_leave',
        summary: 'Nghỉ phép năm 2026-12-10 (1 ngày)',
        workDate: '2026-12-10',
        createdAt: '2026-12-07T02:00:00.000Z',
      },
      {
        kind: 'profile_change',
        id: ITEM_MFA_ID,
        legalEntityId,
        employeeId: EMP_ID_2,
        employeeName: 'Trần Văn Bình',
        departmentId: null,
        departmentName: 'Kinh doanh',
        status: 'pending',
        approvalStage: 'single',
        canCallerApprove: canApproveAll,
        viaDelegation: false,
        delegatorUserId: null,
        delegatorName: null,
        isBatchEligible: false,
        attentionFlags: ['mfa_bank_excluded'],
        subKind: 'bank_account',
        summary: 'Đổi tài khoản nhận lương VCB ****9876',
        workDate: null,
        createdAt: '2026-12-07T03:00:00.000Z',
      },
      {
        kind: 'employment_letter',
        id: ITEM_SALARY_ID,
        legalEntityId,
        employeeId: EMP_ID_3,
        employeeName: 'Lê Minh Châu',
        departmentId: null,
        departmentName: 'Nhân sự',
        status: 'pending_final',
        approvalStage: 'final',
        canCallerApprove: canApproveAll,
        viaDelegation: false,
        delegatorUserId: null,
        delegatorName: null,
        isBatchEligible: false,
        attentionFlags: ['income_salary_excluded'],
        subKind: 'income_verification',
        summary: 'Giấy xác nhận thu nhập vay ngân hàng',
        workDate: null,
        createdAt: '2026-12-07T04:00:00.000Z',
      },
      {
        kind: 'overtime_request',
        id: ITEM_DELEGATED_ID,
        legalEntityId,
        employeeId: EMP_ID_4,
        employeeName: 'Phạm Hoàng Dũng',
        departmentId: null,
        departmentName: 'Vận hành',
        status: 'custom_unknown_status',
        approvalStage: 'l1',
        canCallerApprove: false,
        viaDelegation: true,
        delegatorUserId: USER_ID_MGR,
        delegatorName: 'Võ Quản Lý',
        isBatchEligible: true,
        attentionFlags: [],
        subKind: 'weekend',
        summary: 'OT cuối tuần 3 giờ',
        workDate: '2026-12-06',
        createdAt: '2026-12-07T05:00:00.000Z',
      },
    ],
    counts: {
      total: 4,
      batchEligible: 2,
      needsReview: 2,
      mfaExcluded: 1,
      delegated: 1,
    },
    activeDelegationsAsDelegate: [],
  };

  const delegationsData: HrApprovalDelegationListResult = {
    todayVn: '2026-12-07',
    items: [
      {
        id: DEL_ACTIVE_ID,
        legalEntityId,
        delegatorUserId: USER_ID_MGR,
        delegatorName: 'Võ Quản Lý',
        delegateUserId: USER_ID_DEL,
        delegateName: 'Đặng Ủy Quyền',
        startsOn: '2026-12-07',
        endsOn: '2026-12-10',
        scope: 'hr_operational',
        note: 'Công tác miền Trung',
        status: 'active',
        isActiveToday: true,
        revokedBy: null,
        revokedAt: null,
        createdAt: '2026-12-06T09:00:00.000Z',
      },
      {
        id: DEL_REVOKED_ID,
        legalEntityId,
        delegatorUserId: USER_ID_MGR,
        delegatorName: 'Võ Quản Lý',
        delegateUserId: USER_ID_DEL,
        delegateName: 'Đặng Ủy Quyền',
        startsOn: '2026-12-01',
        endsOn: '2026-12-02',
        scope: 'hr_operational',
        note: null,
        status: 'revoked',
        isActiveToday: false,
        revokedBy: USER_ID_MGR,
        revokedAt: '2026-12-01T12:00:00.000Z',
        createdAt: '2026-12-01T08:00:00.000Z',
      },
    ],
    memberOptions: [
      { userId: USER_ID_MGR, displayName: 'Võ Quản Lý', role: 'admin' },
      { userId: USER_ID_DEL, displayName: 'Đặng Ủy Quyền', role: 'member' },
    ],
    ...(managedEntities !== undefined ? { managedEntities } : {}),
  };

  cache.current.setQueryData(
    ['hr', 'approvals', 'inbox', omitInboxLegalEntity ? { limit: 100 } : { legalEntityId, limit: 100 }],
    inboxData,
  );
  cache.current.setQueryData(
    ['hr', 'approvals', 'delegation', 'list', { status: 'all', limit: 100 }],
    delegationsData,
  );
}

describe('HR Stage 12B Approval Hub UI (#6671, #7048)', () => {
  beforeEach(() => {
    cache.current.clear();
    setActiveLocale('vi');
  });

  it('has strict VI/EN leaf-key parity, covers all kinds/flags/statuses, and contains zero em/en dashes', () => {
    const viHub = viMessages.hrAttendance.approvalHub;
    const enHub = enMessages.hrAttendance.approvalHub;

    expect(collectLeafKeys(viHub as unknown as Record<string, unknown>)).toEqual(
      collectLeafKeys(enHub as unknown as Record<string, unknown>),
    );

    for (const kind of HR_APPROVAL_HUB_KINDS) {
      expect(viHub.kinds[kind]).toBeTruthy();
      expect(enHub.kinds[kind]).toBeTruthy();
    }

    const expectedFlagKeys: Record<(typeof HR_APPROVAL_ATTENTION_FLAGS)[number], keyof typeof enHub.flags> = {
      near_annual_ot_cap: 'nearAnnualOtCap',
      exceeds_annual_ot_cap: 'exceedsAnnualOtCap',
      exceeds_monthly_ot_cap: 'exceedsMonthlyOtCap',
      exceeds_daily_ot_cap: 'exceedsDailyOtCap',
      team_overlap: 'teamOverlap',
      mfa_bank_excluded: 'mfaBankExcluded',
      income_salary_excluded: 'incomeSalaryExcluded',
      correction_unmatched: 'correctionUnmatched',
    };
    for (const flag of HR_APPROVAL_ATTENTION_FLAGS) {
      const k = expectedFlagKeys[flag];
      expect(viHub.flags[k]).toBeTruthy();
      expect(enHub.flags[k]).toBeTruthy();
    }

    for (const statusKey of ['pending', 'pending_l1', 'pending_final', 'submitted', 'approved', 'rejected', 'cancelled', 'issued'] as const) {
      expect(viHub.status[statusKey]).toBeTruthy();
      expect(enHub.status[statusKey]).toBeTruthy();
    }

    const serialized = JSON.stringify({
      viHub,
      enHub,
      viCmd: viMessages.commands.hr.approvals,
      enCmd: enMessages.commands.hr.approvals,
    });
    expect(serialized).not.toMatch(/[\u2013\u2014]/u);
  });

  it('renders operational vs MFA/salary-excluded items, localized statuses, accessible batchNote, stacked 375px tables, and >=44px targets in VI & EN', () => {
    seedHubQueries({ legalEntityId: LE_ID, callerRole: 'admin', canApproveAll: true });

    for (const locale of ['vi', 'en'] as const) {
      const msg = locale === 'vi' ? viMessages.hrAttendance.approvalHub : enMessages.hrAttendance.approvalHub;
      const html = wrap(<HrApprovalHubPanel legalEntityId={LE_ID} canManage={true} />, locale);

      expect(html).toContain('data-testid="hr-approval-hub-panel"');
      expect(html).toContain('data-testid="hr-hub-ly-triage-card"');
      expect(html).toContain('data-testid="hr-hub-delegation-card"');

      // Accessible batchNote label (<label for="hr-hub-batch-note" class="... sr-only"> + aria-label)
      expect(html).toMatch(/<label[^>]*for="hr-hub-batch-note"/);
      expect(html).toMatch(/<label[^>]*class="[^"]*\bsr-only\b/);
      expect(html).toMatch(/<input[^>]*(?:id="hr-hub-batch-note"[^>]*aria-label=|aria-label=[^>]*id="hr-hub-batch-note")/);

      const checkTag = (id: string): string =>
        html.match(new RegExp(`<[^>]*data-testid="hr-hub-check-${id}"[^>]*>`))?.[0] ?? '';

      // Clean operational row: enabled checkbox + clean badge + approve/reject buttons + localized pending_l1
      expect(html).toContain(`data-testid="hr-hub-row-leave_request-${ITEM_CLEAN_ID}"`);
      expect(html).toContain(msg.cleanBadge);
      expect(html).toContain(msg.status.pending_l1);
      expect(html).toContain(`data-testid="hr-hub-approve-${ITEM_CLEAN_ID}"`);
      expect(html).toContain(`data-testid="hr-hub-reject-${ITEM_CLEAN_ID}"`);
      expect(checkTag(ITEM_CLEAN_ID)).toBeTruthy();
      expect(checkTag(ITEM_CLEAN_ID)).not.toContain('aria-disabled="true"');

      // MFA bank item: checkbox disabled + mfaSingleHint + excluded badge + no single batch approve button
      expect(html).toContain(`data-testid="hr-hub-row-profile_change-${ITEM_MFA_ID}"`);
      expect(html).toContain(msg.flags.mfaBankExcluded);
      expect(html).toContain(msg.mfaSingleHint);
      expect(html).toContain(msg.status.pending);
      expect(checkTag(ITEM_MFA_ID)).toContain('aria-disabled="true"');
      expect(html).not.toContain(`data-testid="hr-hub-approve-${ITEM_MFA_ID}"`);

      // Income/salary excluded item: checkbox disabled + excluded badge + localized pending_final + single approve allowed
      expect(html).toContain(`data-testid="hr-hub-row-employment_letter-${ITEM_SALARY_ID}"`);
      expect(html).toContain(msg.flags.incomeSalaryExcluded);
      expect(html).toContain(msg.status.pending_final);
      expect(checkTag(ITEM_SALARY_ID)).toContain('aria-disabled="true"');
      expect(html).toContain(`data-testid="hr-hub-approve-${ITEM_SALARY_ID}"`);

      // Delegated item with unknown fallback status + noActionHint when canCallerApprove=false
      expect(html).toContain(`data-testid="hr-hub-row-overtime_request-${ITEM_DELEGATED_ID}"`);
      expect(html).toContain('Võ Quản Lý');
      expect(html).toContain('custom_unknown_status');
      expect(html).toContain(msg.noActionHint);

      // Raw known status codes should not leak unlocalized in status cells
      expect(html).not.toContain('>pending_l1<');
      expect(html).not.toContain('>pending_final<');
      expect(html).not.toContain('>pending<');

      // Delegator selector rendered for canManage=true + active/revoked rows in delegation table
      expect(html).toContain('data-testid="hr-del-delegator"');
      expect(html).toContain(`data-testid="hr-del-row-${DEL_ACTIVE_ID}"`);
      expect(html).toContain(`data-testid="hr-del-row-${DEL_REVOKED_ID}"`);
      expect(html).toContain(msg.statusActiveToday);
      expect(html).toContain(msg.statusRevoked);
      expect(html).toContain(`data-testid="hr-del-revoke-${DEL_ACTIVE_ID}"`);

      // Stacked 375px card table markup + data-label attributes + >=44px mobile touch targets
      expect(html).toContain('max-sm:[&amp;_tr]:block');
      expect(html).toContain(`data-label="${msg.colEmployee}"`);
      expect(html).toContain(`data-label="${msg.colDelegator}"`);
      expect(html).toContain('max-md:min-h-11');
    }
  });

  it('scopes out delegator picker when canManage=false (L1 manager view)', () => {
    seedHubQueries({ legalEntityId: LE_ID, callerRole: 'member', canApproveAll: false });
    const html = wrap(<HrApprovalHubPanel legalEntityId={LE_ID} canManage={false} />, 'vi');

    expect(html).toContain('data-testid="hr-approval-hub-panel"');
    expect(html).not.toContain('data-testid="hr-del-delegator"');
    expect(html).toContain('data-testid="hr-del-delegate"');
    expect(html).toContain('data-testid="hr-del-create-btn"');
    expect(html).toContain(`data-testid="hr-del-row-${DEL_ACTIVE_ID}"`);
    expect(html).not.toContain('data-testid="hr-del-entity"');
  });

  it('renders legal entity picker for multi-entity member managers when legalEntityId prop is omitted (#9245)', () => {
    const LE_B = '00000000-0000-7000-8000-000000001202';
    seedHubQueries({
      legalEntityId: LE_ID,
      callerRole: 'member',
      canApproveAll: false,
      omitInboxLegalEntity: true,
      managedEntities: [
        { id: LE_ID, name: 'Trụ sở chính' },
        { id: LE_B, name: 'Chi nhánh Miền Nam' },
      ],
    });
    const html = wrap(<HrApprovalHubPanel canManage={false} />, 'vi');

    expect(html).toContain('data-testid="hr-del-entity"');
    expect(html).toContain('Trụ sở chính');
    expect(html).toContain('Chi nhánh Miền Nam');
    expect(html).not.toContain('data-testid="hr-del-delegator"');
  });

  it('renders retryable <LoadError> instead of empty states when inboxQ or delegationQ fails', () => {
    setQueryError(['hr', 'approvals', 'inbox', { legalEntityId: LE_ID, limit: 100 }], 'Inbox read failed');
    setQueryError(['hr', 'approvals', 'delegation', 'list', { status: 'all', limit: 100 }], 'Delegations read failed');

    const html = wrap(<HrApprovalHubPanel legalEntityId={LE_ID} canManage={true} />, 'vi');
    const loadErrors = html.match(/data-testid="load-error"/g) ?? [];
    const retryButtons = html.match(/data-testid="load-error-retry"/g) ?? [];

    expect(loadErrors).toHaveLength(2);
    expect(retryButtons).toHaveLength(2);
    expect(html).toContain('Inbox read failed');
    expect(html).toContain('Delegations read failed');
    expect(html).not.toContain('data-testid="hr-hub-empty"');
    expect(html).not.toContain('data-testid="hr-del-empty"');
  });
});
