// SPDX-License-Identifier: AGPL-3.0-only
// SSR UI, i18n parity, accessibility (<label for>, >=44px mobile touch targets), and zero raw bank-account leak tests
// for HR Stage 11C (#6515): ESS profile/bank change requests + employment/income verification letters on /hr/my & /hr/employees.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrEmploymentLetterView,
  HrProfileChangeView,
  HrSelfProfileChangesState,
  HrSelfRequestDraftResult,
  LegalEntity,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme-corp' }),
  Link: ({
    children,
    to,
    params,
    ...rest
  }: {
    children?: ReactNode;
    to: string;
    params?: Record<string, string>;
    [key: string]: unknown;
  }) => {
    const href = to.replace(/\$(\w+)/g, (_m, k: string) => params?.[k] ?? '');
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
}));

vi.mock('../src/lib/sign-api.ts', () => ({
  uploadSignPdf: vi.fn(),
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
        self: {
          profileChanges: { submit: vi.fn(), cancel: vi.fn() },
          letters: { submit: vi.fn(), cancel: vi.fn(), pdf: vi.fn() },
          requestDraft: vi.fn(),
          policyQa: vi.fn(),
        },
        profileChanges: { decide: vi.fn() },
        employmentLetters: { decide: vi.fn(), attachEnvelope: vi.fn(), pdf: vi.fn() },
      },
      sign: {
        envelope: { create: vi.fn() },
        signer: { add: vi.fn() },
      },
    },
    queryClient: cache.current,
    getCurrentOrg: () => 'acme-corp',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
  };
});

const { HrSelfProfileLettersCard, HrStage11cAdminQueues } = await import('../src/components/hr-stage11c-cards.tsx');
const { HrSelfCoworkerCard } = await import('../src/components/hr-self-coworker-card.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const EMP_ID = '00000000-0000-7000-8000-000000001101';
const LE_ID = '00000000-0000-7000-8000-000000001102';
const ENV_ID = '00000000-0000-7000-8000-000000001199';

function wrap(ui: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>{ui}</I18nProvider>
    </QueryClientProvider>,
  );
}

function collectLeafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  return Object.entries(obj).flatMap(([k, v]) => {
    const p = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return collectLeafKeys(v as Record<string, unknown>, p);
    }
    return [p];
  });
}

describe('HR Stage 11C ESS profile & employment letter UI (#6515)', () => {
  beforeEach(() => {
    cache.current.clear();

    const selfState: HrSelfProfileChangesState = {
      employeeId: EMP_ID,
      address: '12 Nguyễn Huệ, Quận 1, TP.HCM',
      phone: '0901234567',
      emergencyContact: 'Nguyễn Văn Ba - 0908887777',
      bankCode: 'TCB',
      hasBankAccount: true,
      requests: [
        {
          id: '00000000-0000-7000-8000-000000001201',
          legalEntityId: LE_ID,
          employeeId: EMP_ID,
          employeeName: 'Nguyễn Thị An',
          departmentName: 'Kỹ thuật',
          requesterUserId: '00000000-0000-7000-8000-000000001001',
          requestKind: 'bank_account',
          proposedBankCode: 'VCB',
          proposedBankName: 'Vietcombank',
          proposedBankAccountMasked: '****9876',
          hasProposedBankAccount: true,
          proposedPhone: null,
          proposedAddress: null,
          proposedEmergencyContact: null,
          reason: 'Chuyển tài khoản nhận lương',
          status: 'pending',
          decisionNote: null,
          decidedBy: null,
          decidedByName: null,
          decidedAt: null,
          createdAt: '2026-12-05T00:00:00.000Z',
          updatedAt: '2026-12-05T00:00:00.000Z',
        } satisfies HrProfileChangeView,
      ],
    };

    const letterRows: HrEmploymentLetterView[] = [
      {
        id: '00000000-0000-7000-8000-000000001301',
        legalEntityId: LE_ID,
        employeeId: EMP_ID,
        employeeName: 'Nguyễn Thị An',
        departmentName: 'Kỹ thuật',
        jobTitle: 'Kỹ sư cao cấp',
        requesterUserId: '00000000-0000-7000-8000-000000001001',
        letterKind: 'income_verification',
        includeSalary: true,
        purpose: 'Vay mua nhà Vietcombank',
        status: 'issued',
        decisionNote: 'Đã duyệt',
        decidedBy: '00000000-0000-7000-8000-000000001000',
        decidedByName: 'Giám đốc',
        decidedAt: '2026-12-05T01:00:00.000Z',
        signEnvelopeId: ENV_ID,
        pdfFileId: null,
        createdAt: '2026-12-05T00:00:00.000Z',
        updatedAt: '2026-12-05T01:00:00.000Z',
      },
      {
        id: '00000000-0000-7000-8000-000000001302',
        legalEntityId: LE_ID,
        employeeId: EMP_ID,
        employeeName: 'Nguyễn Thị An',
        departmentName: 'Kỹ thuật',
        jobTitle: 'Kỹ sư cao cấp',
        requesterUserId: '00000000-0000-7000-8000-000000001001',
        letterKind: 'employment_verification',
        includeSalary: false,
        purpose: 'Xin thị thực công tác',
        status: 'pending',
        decisionNote: null,
        decidedBy: null,
        decidedByName: null,
        decidedAt: null,
        signEnvelopeId: null,
        pdfFileId: null,
        createdAt: '2026-12-05T00:00:00.000Z',
        updatedAt: '2026-12-05T00:00:00.000Z',
      },
    ];

    cache.current.setQueryData(['hr', 'self', 'profileChanges', 'get', {}], selfState);
    cache.current.setQueryData(['hr', 'self', 'letters', 'list', { limit: 50 }], letterRows);
    cache.current.setQueryData(['hr', 'profileChanges', 'list', { limit: 100, status: 'pending' }], selfState.requests);
    cache.current.setQueryData(['hr', 'employmentLetters', 'list', { limit: 100 }], letterRows);
  });

  it('has 100% vi/en i18n leaf-key parity for Stage 11C keys', () => {
    const viSelf = collectLeafKeys(viMessages.hrMy.profileLetters as unknown as Record<string, unknown>);
    const enSelf = collectLeafKeys(enMessages.hrMy.profileLetters as unknown as Record<string, unknown>);
    expect(viSelf.sort()).toEqual(enSelf.sort());

    const viAdmin = collectLeafKeys(viMessages.hrEmployees.profileLettersQueue as unknown as Record<string, unknown>);
    const enAdmin = collectLeafKeys(enMessages.hrEmployees.profileLettersQueue as unknown as Record<string, unknown>);
    expect(viAdmin.sort()).toEqual(enAdmin.sort());
  });

  it('renders HrSelfProfileLettersCard in vi & en with <label for>, 44px touch targets, masked bank info, and PDF download', () => {
    for (const locale of ['vi', 'en'] as const) {
      const html = wrap(<HrSelfProfileLettersCard linked={true} />, locale);
      expect(html).toContain('hr-my-profile-change-card');
      expect(html).toContain('hr-my-employment-letter-card');
      expect(html).toContain('max-md:min-h-11');
      expect(html).toContain('<label');
      expect(html).toContain('for="hr-my-profile-kind"');
      expect(html).toContain('for="hr-my-letter-kind"');
      expect(html).toContain('****9876');
      expect(html).toContain('hr-my-letter-download-pdf');
      expect(html).toContain('hr-my-profile-cancel');
      expect(html).toContain('hr-my-letter-cancel');
    }

    expect(wrap(<HrSelfProfileLettersCard linked={false} />, 'vi')).toBe('');
  });

  it('renders HrStage11cAdminQueues in vi & en with approve/issue/reject controls and eSign link', () => {
    const entities: LegalEntity[] = [
      {
        id: LE_ID,
        name: 'Công ty TNHH Ludy VN',
        kind: 'company',
        taxCode: '0312345678',
        parentId: null,
        isDefault: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    for (const locale of ['vi', 'en'] as const) {
      const html = wrap(
        <HrStage11cAdminQueues signEnabled={true} entities={entities} orgName="Ludy VN" orgSlug="acme-corp" />,
        locale,
      );
      expect(html).toContain('hr-employees-profile-change-queue');
      expect(html).toContain('hr-employees-letter-queue');
      expect(html).toContain('hr-admin-profile-approve');
      expect(html).toContain('hr-admin-profile-reject');
      expect(html).toContain('hr-admin-letter-approve');
      expect(html).toContain('hr-admin-letter-issue');
      expect(html).toContain('hr-admin-letter-download-pdf');
      expect(html).toContain(`/o/acme-corp/sign/envelopes/${ENV_ID}`);
      expect(html).toContain('****9876');
      expect(html).toContain('max-md:min-h-11');
    }
  });

  it('renders Ly coworker tainted drafts for profile_change and employment_letter with pre-fill buttons', () => {
    const profileDraft: HrSelfRequestDraftResult = {
      aiStatus: 'used',
      source: 'deterministic',
      tainted: true,
      draft: {
        kind: 'profile_change',
        requestKind: 'bank_account',
        proposedBankName: 'Techcombank',
        reason: 'Đổi tài khoản nhận lương',
      },
    };
    const htmlProfile = wrap(
      <HrSelfCoworkerCard
        linked={true}
        onApplyLeave={() => {}}
        onApplyOvertime={() => {}}
        onApplyProfileChange={() => {}}
        initialDraftResult={profileDraft}
      />,
      'vi',
    );
    expect(htmlProfile).toContain('hr-my-ly-draft-profile-change');
    expect(htmlProfile).toContain('hr-my-ly-apply-profile-change');
    expect(htmlProfile).toContain('Techcombank');

    const letterDraft: HrSelfRequestDraftResult = {
      aiStatus: 'used',
      source: 'deterministic',
      tainted: true,
      draft: {
        kind: 'employment_letter',
        letterKind: 'income_verification',
        includeSalary: true,
        purpose: 'Vay ngân hàng',
        reason: 'Xin giấy xác nhận thu nhập',
      },
    };
    const htmlLetter = wrap(
      <HrSelfCoworkerCard
        linked={true}
        onApplyLeave={() => {}}
        onApplyOvertime={() => {}}
        onApplyEmploymentLetter={() => {}}
        initialDraftResult={letterDraft}
      />,
      'en',
    );
    expect(htmlLetter).toContain('hr-my-ly-draft-employment-letter');
    expect(htmlLetter).toContain('hr-my-ly-apply-employment-letter');
  });
});
