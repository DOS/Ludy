// SPDX-License-Identifier: AGPL-3.0-only
// Stage 32 S32-1 UI/UX craft tests for /hr/recruiting (#9450):
// SegmentedControl + startTransition, shape-matched zero-CLS skeletons (aria-busy="true", never role="status"),
// DataTable stacked + scrollFade + density parity, optimistic UI + cross-org rollback safety + toast()
// (HrPreboardingPanel approve/reject/revoke, toggleOpening, CandidateDetailPanel move/erase incl. STEP_UP_REQUIRED),
// row/button-scoped loading, flattened cards, touch targets, aria-expanded/aria-pressed, containment, and VI/EN i18n parity.
import { QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HR_CANDIDATE_STAGES,
  HR_MINUTES_COPY_NOTICE_VERSION,
  type HrCandidateHirePreviewResult,
  type HrCandidateView,
  type HrDepartmentView,
  type HrInterviewerOption,
  type HrJobOfferView,
  type HrMinutesCopyListResult,
  type HrOpeningView,
  type HrPreboardingInviteActionResult,
  type HrPreboardingInviteApproveResult,
  type HrPreboardingInviteSummary,
  type HrRecruitingAnalyticsResult,
  type HrRecruitingFollowUpQueueView,
  type HrScorecardView,
  type LegalEntity,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  toastSpy: vi.fn(),
  holdSubqueriesPending: true,
  openingsListImpl: null as null | (() => Promise<HrOpeningView[]>),
  openingsCloseImpl: null as null | ((input: { openingId: string; reopen: boolean }) => Promise<unknown>),
  candidatesListImpl: null as null | ((cursor?: string) => Promise<HrCandidateView[]>),
  candidatesGetImpl: null as null | ((input: { candidateId: string }) => Promise<HrCandidateView>),
  candidatesMoveStageImpl: null as null | ((input: { candidateId: string; toStage: string; allowReopen?: boolean }) => Promise<unknown>),
  candidatesEraseImpl: null as null | ((input: { candidateId: string }) => Promise<unknown>),
  preboardingListImpl: null as null | ((input?: { status?: string }) => Promise<HrPreboardingInviteSummary[]>),
  preboardingApproveImpl: null as null | ((input: { inviteId: string }) => Promise<HrPreboardingInviteApproveResult>),
  preboardingRejectImpl: null as null | ((input: { inviteId: string }) => Promise<HrPreboardingInviteActionResult>),
  preboardingRevokeImpl: null as null | ((input: { inviteId: string }) => Promise<HrPreboardingInviteActionResult>),
}));

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    Sheet: ({ open = false, children }: { open?: boolean; children?: ReactNode }) =>
      h('div', { 'data-slot': 'sheet', 'data-open': open ? 'true' : 'false' }, open ? children : null),
    SheetContent: ({
      children,
      closeLabel,
      side = 'right',
      showCloseButton: _showCloseButton,
      finalFocus: _finalFocus,
      ...rest
    }: {
      children?: ReactNode;
      closeLabel?: string;
      side?: string;
      showCloseButton?: boolean;
      finalFocus?: unknown;
      [k: string]: unknown;
    }) => h('section', { role: 'dialog', 'data-slot': 'sheet-content', 'data-side': side, 'data-close-label': closeLabel, ...rest }, children),
    SheetHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('header', { 'data-slot': 'sheet-header', ...rest }, children),
    SheetTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('h2', { 'data-slot': 'sheet-title', ...rest }, children),
    SheetDescription: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('p', { 'data-slot': 'sheet-description', ...rest }, children),
    SheetBody: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', { 'data-slot': 'sheet-body', ...rest }, children),
    SheetFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('footer', { 'data-slot': 'sheet-footer', ...rest }, children),
    SheetClose: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('button', { type: 'button', 'data-slot': 'sheet-close', ...rest }, children),
  };
});

vi.mock('../src/lib/auth.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/auth.ts')>()),
  getConfig: () => ({ modules: ['hr', 'finance', 'sign', 'meetings'], aiEnabled: false }),
  oauthSignInConfig: () => null,
  auth: () => ({ mfa: { listFactors: () => new Promise(() => undefined) } }) as never,
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['hr', 'finance', 'sign', 'meetings'],
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, ...rest }: { children?: React.ReactNode; to?: string } & Record<string, unknown>) => (
    <a href={typeof to === 'string' ? to : '#'} {...rest}>
      {children}
    </a>
  ),
  useParams: () => ({ slug: 'demo-org' }),
  useLocation: () => ({
    searchStr: typeof window !== 'undefined' ? (window.location?.search ?? '') : '',
    href: typeof window !== 'undefined' ? (window.location?.search ?? '') : '',
    state: {},
  }),
  useNavigate: () => vi.fn(),
  useSearch: () => ({}),
  useRouter: () => ({ history: { push: vi.fn() } }),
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

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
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
            if (joined === 'org.get') {
              return {
                queryKey,
                queryFn: async () => ({
                  id: 'org-1',
                  slug: 'demo-org',
                  name: 'Công ty Mẫu',
                  role: 'owner',
                  taxCode: null,
                  address: null,
                  members: [],
                }),
              };
            }
            if (joined === 'legalEntities.list') {
              return {
                queryKey,
                queryFn: async () => [],
              };
            }
            if (joined === 'hr.departments.list') {
              return {
                queryKey,
                queryFn: async () => [],
              };
            }
            if (joined === 'hr.recruiting.openings.list') {
              return {
                queryKey,
                queryFn: async () => {
                  if (testState.openingsListImpl) return testState.openingsListImpl();
                  return new Promise<HrOpeningView[]>(() => undefined);
                },
              };
            }
            if (joined === 'hr.recruiting.candidates.get') {
              return {
                queryKey,
                queryFn: async () => {
                  if (testState.candidatesGetImpl) {
                    return testState.candidatesGetImpl((opts?.input ?? { candidateId: '' }) as { candidateId: string });
                  }
                  return new Promise<HrCandidateView>(() => undefined);
                },
              };
            }
            if (joined === 'hr.preboarding.list') {
              return {
                queryKey,
                queryFn: async () => {
                  if (testState.preboardingListImpl) {
                    return testState.preboardingListImpl(opts?.input as { status?: string } | undefined);
                  }
                  if (!testState.holdSubqueriesPending) return [];
                  return new Promise<HrPreboardingInviteSummary[]>(() => undefined);
                },
              };
            }
            if (!testState.holdSubqueriesPending) {
              if (joined === 'me.get') {
                return { queryKey, queryFn: async () => ({ userId: OWNER_ID, role: 'owner' }) };
              }
              if (joined === 'hr.recruiting.analytics') {
                return { queryKey, queryFn: async () => makeAnalytics() };
              }
              if (joined === 'hr.recruiting.followUpQueue') {
                return { queryKey, queryFn: async () => makeFollowUpQueue() };
              }
              if (joined === 'hr.recruiting.pipeline.aiStatus') {
                return {
                  queryKey,
                  queryFn: async () => ({
                    orgContext: {
                      localizationPack: 'vn',
                      isGlobalPack: false,
                      orgTimezone: 'Asia/Ho_Chi_Minh',
                      baseCurrency: 'VND',
                      localToday: '2026-07-01',
                    },
                    aiStopped: true,
                    aiBudgetSpent: false,
                    llmCost: 0,
                    checks: [],
                  }),
                };
              }
              if (joined === 'hr.recruiting.pipeline.board') {
                return {
                  queryKey,
                  queryFn: async () => ({
                    orgContext: {
                      localizationPack: 'vn',
                      isGlobalPack: false,
                      orgTimezone: 'Asia/Ho_Chi_Minh',
                      baseCurrency: 'VND',
                      localToday: '2026-07-01',
                    },
                    focus: 'all',
                    summary: {
                      totalActive: 0,
                      bottleneckCount: 0,
                      offerReadyCount: 0,
                      missingOnboardingCount: 0,
                      truncated: false,
                    },
                    columns: [],
                  }),
                };
              }
              if (joined === 'hr.recruiting.candidates.detail360') {
                return {
                  queryKey,
                  queryFn: async () => null,
                };
              }
              if (joined === 'hr.recruiting.interviewers.list') {
                return { queryKey, queryFn: async () => INTERVIEWERS };
              }
              if (joined === 'hr.recruiting.candidates.returningHistory') {
                return {
                  queryKey,
                  queryFn: async () => ({ returningCount: 0, previousApplications: [] }),
                };
              }
              if (
                joined === 'hr.recruiting.scorecards.list' ||
                joined === 'hr.recruiting.offers.list' ||
                joined === 'hr.recruiting.interviewBookings.list' ||
                joined === 'hr.recruiting.email.list' ||
                joined === 'hr.payroll.employees.list'
              ) {
                return { queryKey, queryFn: async () => [] };
              }
              if (joined === 'hr.recruiting.candidates.hirePreview') {
                return {
                  queryKey,
                  queryFn: async () => ({
                    candidateId: CAND_1_ID,
                    legalEntityId: LE_ID,
                    acceptedOffer: null,
                    preboarding: null,
                  }),
                };
              }
              if (joined === 'hr.minutesCopy.list') {
                return { queryKey, queryFn: async () => ({ items: [] }) };
              }
              if (joined === 'hr.budget.headcount.slots') {
                return {
                  queryKey,
                  queryFn: async () => ({
                    legalEntityId: LE_ID,
                    fiscalYear: 2026,
                    scopeRole: 'admin',
                    slots: [],
                  }),
                };
              }
            }
            return {
              queryKey,
              queryFn: () => new Promise(() => undefined),
            };
          };
        }
        if (prop === 'infiniteOptions') {
          return (opts: {
            input: (pageParam: string | undefined) => unknown;
            initialPageParam: string | undefined;
            getNextPageParam: (lastPage: HrCandidateView[], allPages: HrCandidateView[][]) => string | undefined;
          }) => {
            const joined = path.join('.');
            return {
              queryKey: [...path, 'infinite', opts.input(opts.initialPageParam)],
              initialPageParam: opts.initialPageParam,
              queryFn: async ({ pageParam }: { pageParam?: string }) => {
                if (joined === 'hr.recruiting.candidates.list' && testState.candidatesListImpl) {
                  return testState.candidatesListImpl(pageParam);
                }
                return new Promise<HrCandidateView[]>(() => undefined);
              },
              getNextPageParam: opts.getNextPageParam,
            };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      hr: {
        recruiting: {
          openings: {
            add: vi.fn(),
            edit: vi.fn(),
            close: async (input: { openingId: string; reopen: boolean }) => {
              if (!testState.openingsCloseImpl) throw new Error('openingsCloseImpl not configured');
              return testState.openingsCloseImpl(input);
            },
          },
          candidates: {
            add: vi.fn(),
            edit: vi.fn(),
            moveStage: async (input: { candidateId: string; toStage: string; allowReopen?: boolean }) => {
              if (!testState.candidatesMoveStageImpl) throw new Error('candidatesMoveStageImpl not configured');
              return testState.candidatesMoveStageImpl(input);
            },
            scheduleInterview: vi.fn(),
            cancelInterview: vi.fn(),
            hire: vi.fn(),
            erase: async (input: { candidateId: string }) => {
              if (!testState.candidatesEraseImpl) throw new Error('candidatesEraseImpl not configured');
              return testState.candidatesEraseImpl(input);
            },
            cvDownload: vi.fn(),
            returningHistory: vi.fn(),
          },
          brief: vi.fn(),
          screenDraft: vi.fn(),
          inviteDraft: vi.fn(),
          jdDraft: vi.fn(),
          sendFollowUpReminders: vi.fn(),
          scorecards: { create: vi.fn(), update: vi.fn(), summary: vi.fn() },
          offers: { create: vi.fn(), update: vi.fn(), approve: vi.fn(), markStatus: vi.fn(), pdf: vi.fn() },
          interviewBookings: { create: vi.fn(), cancel: vi.fn() },
          email: { draft: vi.fn(), send: vi.fn() },
        },
        preboarding: {
          create: vi.fn(),
          approve: async (input: { inviteId: string }) => {
            if (!testState.preboardingApproveImpl) throw new Error('preboardingApproveImpl not configured');
            return testState.preboardingApproveImpl(input);
          },
          reject: async (input: { inviteId: string }) => {
            if (!testState.preboardingRejectImpl) throw new Error('preboardingRejectImpl not configured');
            return testState.preboardingRejectImpl(input);
          },
          revoke: async (input: { inviteId: string }) => {
            if (!testState.preboardingRevokeImpl) throw new Error('preboardingRevokeImpl not configured');
            return testState.preboardingRevokeImpl(input);
          },
          aiReadiness: vi.fn(),
        },
      },
    },
    extractRecruitingCv: vi.fn(),
    queryClient: testState.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: (e: unknown) => e instanceof Error && e.message.includes('STEP_UP_REQUIRED'),
  };
});

// Bootstrap scoped DOM once before importing react-dom/client so React 19 binds FakeDomNode cleanly.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  CandidateDetailPanel,
  FunnelAnalyticsSection,
  HrRecruitingContent,
  HrRecruitingPage,
  InterviewSchedulePanel,
  extractStageFilterFromQueryKey,
} = await import('../src/routes/hr-recruiting.tsx');
const { HrRecruitingFollowUpPanel } = await import('../src/components/hr-recruiting-followup-panel.tsx');
const { HrPreboardingPanel } = await import('../src/components/hr-preboarding-panel.tsx');
const { HrHireHandoverPanel } = await import('../src/components/hr-hire-handover-panel.tsx');
const { HrRecordMinutesPanel } = await import('../src/components/hr-record-minutes-panel.tsx');
const {
  InterviewScorecardsPanel,
  JobOffersPanel,
  PublicCareersLinkBar,
} = await import('../src/components/hr-recruiting-stage7f.tsx');
const {
  InterviewBookingLinksPanel,
  ReturningApplicantHistoryPanel,
} = await import('../src/components/hr-recruiting-stage9d.tsx');
const { CandidateEmailPanel } = await import('../src/components/hr-recruiting-stage12c.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { currentToasts, dismissToast } = await import('../src/lib/toast.ts');

const LE_ID = '00000000-0000-7000-8000-000000003201';
const DEPT_ID = '00000000-0000-7000-8000-000000003202';
const OPENING_1_ID = '00000000-0000-7000-8000-000000003211';
const OPENING_2_ID = '00000000-0000-7000-8000-000000003212';
const CAND_1_ID = '00000000-0000-7000-8000-000000003221';
const CAND_2_ID = '00000000-0000-7000-8000-000000003222';
const INVITE_1_ID = '00000000-0000-7000-8000-000000003231';
const INVITE_2_ID = '00000000-0000-7000-8000-000000003232';
const INVITE_PENDING_ID = '00000000-0000-7000-8000-000000003233';
const EMP_ID = '00000000-0000-7000-8000-000000003241';
const OWNER_ID = '00000000-0000-7000-8000-000000003251';
const OFFER_ID = '00000000-0000-7000-8000-000000003261';
const COPY_ID = '00000000-0000-7000-8000-000000003281';
const MEETING_ID = '00000000-0000-7000-8000-000000003291';
const NOW_ISO = '2026-12-16T08:00:00.000Z';

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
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

const ENTITIES: LegalEntity[] = [
  {
    id: LE_ID,
    name: 'Công ty Mẫu Tuyển Dụng',
    kind: 'company',
    taxCode: '0100000001',
    parentId: null,
    isDefault: true,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  },
];

const DEPARTMENTS: HrDepartmentView[] = [
  {
    id: DEPT_ID,
    legalEntityId: LE_ID,
    name: 'Phòng Kế toán',
    code: 'FIN',
    payFunction: 'admin',
    managerUserId: OWNER_ID,
    managerName: 'Lê Chủ Sở Hữu',
    archivedAt: null,
    activeEmployees: 3,
    activeBaseWageTotal: '54000000',
  },
];

const INTERVIEWERS: HrInterviewerOption[] = [
  { userId: OWNER_ID, displayName: 'Lê Chủ Sở Hữu', role: 'owner' },
];

function makeOpening(overrides: Partial<HrOpeningView> = {}): HrOpeningView {
  return {
    id: OPENING_1_ID,
    legalEntityId: LE_ID,
    departmentId: DEPT_ID,
    title: 'Kế toán tổng hợp',
    departmentName: 'Phòng Kế toán',
    contractType: 'fixed_term',
    region: 'I',
    payFunction: 'admin',
    budgetMinWage: '15000000',
    budgetMaxWage: '22000000',
    requiredSkills: ['MISA', 'Thuế GTGT'],
    publicEnabled: true,
    publicDescription: 'Phụ trách kế toán tổng hợp.',
    workLocation: 'TP.HCM',
    status: 'open',
    closedAt: null,
    candidateCount: 1,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function makeCandidate(overrides: Partial<HrCandidateView> = {}): HrCandidateView {
  return {
    id: CAND_1_ID,
    legalEntityId: LE_ID,
    openingId: OPENING_1_ID,
    openingTitle: 'Kế toán tổng hợp',
    departmentId: DEPT_ID,
    departmentName: 'Phòng Kế toán',
    displayName: 'Nguyễn Thị Ứng Viên',
    email: 'ungvien@example.com',
    phone: '0000000101',
    stage: 'screening',
    source: 'direct',
    sourceChannel: null,
    referredByEmployeeId: null,
    referredByEmployeeName: null,
    appliedViaCareers: false,
    pdplConsentedAt: NOW_ISO,
    hasCv: false,
    cvFilename: null,
    cvSizeBytes: null,
    yearsExperience: 4,
    matchedSkills: ['MISA'],
    expectedWage: '18000000',
    agreedWage: '19000000',
    plannedStartOn: '2027-01-05',
    notes: 'Sẵn sàng nhận việc sớm.',
    interviewEventId: null,
    interviewStartsAt: null,
    interviewEndsAt: null,
    interviewerUserId: OWNER_ID,
    interviewerName: 'Lê Chủ Sở Hữu',
    hiredEmployeeId: null,
    hiredAt: null,
    erasedAt: null,
    returningCount: 2,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function makeInvite(overrides: Partial<HrPreboardingInviteSummary> = {}): HrPreboardingInviteSummary {
  return {
    id: INVITE_1_ID,
    legalEntityId: LE_ID,
    candidateId: CAND_1_ID,
    jobOfferId: OFFER_ID,
    employeeId: null,
    status: 'submitted',
    displayName: 'Trần Tiếp Nhận',
    email: 'tiepnhan@example.com',
    phone: '0000000102',
    jobTitle: 'Kế toán tổng hợp',
    expectedStartDate: '2027-01-05',
    welcomeNote: null,
    bankCode: 'VCB',
    hasNationalId: true,
    hasTaxCode: true,
    hasInsuranceNumber: true,
    hasBankAccount: true,
    dependentsCount: 0,
    pdplConsentAt: NOW_ISO,
    pdplNoticeVersion: '2026-pdpl-v1',
    expiresAt: '2027-02-01T00:00:00.000Z',
    submittedAt: NOW_ISO,
    reviewedAt: null,
    createdAt: NOW_ISO,
    ...overrides,
  };
}

function makeFollowUpQueue(): HrRecruitingFollowUpQueueView {
  return {
    totalPending: 2,
    interviewUpcomingCount: 1,
    scorecardOverdueCount: 1,
    offerReadyToHireCount: 0,
    adminChannelReady: true,
    items: [
      {
        candidateId: CAND_1_ID,
        candidateCode: 'UV-3221',
        displayName: 'Nguyễn Sắp Phỏng Vấn',
        legalEntityId: LE_ID,
        openingId: OPENING_1_ID,
        openingTitle: 'Kế toán tổng hợp',
        departmentId: DEPT_ID,
        departmentName: 'Phòng Kế toán',
        stage: 'interview',
        milestone: 'interview_upcoming',
        interviewStartsAt: '2026-12-18T02:00:00.000Z',
        interviewerUserId: OWNER_ID,
        interviewerName: 'Lê Chủ Sở Hữu',
        hasAcceptedOffer: false,
        hasSubmittedPreboarding: false,
        milestoneAt: '2026-12-18T02:00:00.000Z',
        hoursDelta: 12,
        managerUserId: OWNER_ID,
        hasManagerChatOptIn: true,
      },
      {
        candidateId: CAND_2_ID,
        candidateCode: 'UV-3222',
        displayName: 'Phạm Quá Hạn Chấm Phiếu',
        legalEntityId: LE_ID,
        openingId: OPENING_1_ID,
        openingTitle: 'Kế toán tổng hợp',
        departmentId: DEPT_ID,
        departmentName: 'Phòng Kế toán',
        stage: 'interview',
        milestone: 'scorecard_overdue',
        interviewStartsAt: '2026-12-14T02:00:00.000Z',
        interviewerUserId: OWNER_ID,
        interviewerName: 'Lê Chủ Sở Hữu',
        hasAcceptedOffer: false,
        hasSubmittedPreboarding: false,
        milestoneAt: '2026-12-14T02:00:00.000Z',
        hoursDelta: 36,
        managerUserId: OWNER_ID,
        hasManagerChatOptIn: false,
      },
    ],
  };
}

function makeAnalytics(): HrRecruitingAnalyticsResult {
  return {
    legalEntityId: LE_ID,
    openingId: null,
    from: null,
    to: null,
    llmCost: 0,
    totalCandidates: 10,
    activeCandidates: 5,
    hiredCount: 3,
    rejectedCount: 2,
    erasedExcludedCount: 0,
    timeToHire: { sampleSize: 3, avgDays: '7.0', medianDays: '6.0' },
    stages: HR_CANDIDATE_STAGES.map((stage) => ({ stage, count: 1, sharePct: '10.0' })),
    funnel: [
      {
        fromStage: 'applied',
        toStage: 'screening',
        enteredFromCount: 10,
        reachedToCount: 7,
        conversionPct: '70.0',
        dropOffPct: '30.0',
      },
    ],
    sources: [
      {
        source: 'job_board',
        totalCount: 6,
        activeCount: 3,
        hiredCount: 2,
        rejectedCount: 1,
        hireRatePct: '33.3',
        avgTimeToHireDays: '7.0',
      },
    ],
    channelMetrics: [
      {
        channel: 'topcv',
        count: 4,
        sharePct: '40.0',
        interviewCount: 3,
        offerCount: 2,
        hiredCount: 2,
        hireRatePct: '50.0',
      },
    ],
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

const domHarness = createScopedDomHarness();

describe('Stage 32 S32-1 /hr/recruiting UI/UX craft and optimistic updates (#9450)', () => {
  beforeEach(() => {
    setActiveLocale('vi');
    setCurrentOrg('demo-org');
    testState.queryClient.clear();
    testState.toastSpy.mockReset();
    testState.holdSubqueriesPending = true;
    testState.openingsListImpl = null;
    testState.openingsCloseImpl = null;
    testState.candidatesListImpl = null;
    testState.candidatesGetImpl = null;
    testState.candidatesMoveStageImpl = null;
    testState.candidatesEraseImpl = null;
    testState.preboardingListImpl = null;
    testState.preboardingApproveImpl = null;
    testState.preboardingRejectImpl = null;
    testState.preboardingRevokeImpl = null;
    for (const id of currentToasts().map((item) => item.id)) dismissToast(id);
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    vi.unstubAllGlobals();
    setCurrentOrg('demo-org');
    for (const id of currentToasts().map((item) => item.id)) dismissToast(id);
  });

  it('uses SegmentedControl with WAI-ARIA radiogroup semantics and startTransition filtering on HrRecruitingFollowUpPanel', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrRecruitingFollowUpPanel queueOverride={makeFollowUpQueue()} entities={ENTITIES} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const filters = container.querySelector('[data-testid="hr-recruiting-followup-filters"]');
    expect(filters?.getAttribute('role')).toBe('radiogroup');

    const allRadio = container.querySelector('[data-testid="hr-recruiting-followup-filter-all"]');
    const upcomingRadio = container.querySelector('[data-testid="hr-recruiting-followup-filter-interview_upcoming"]');
    const overdueRadio = container.querySelector('[data-testid="hr-recruiting-followup-filter-scorecard_overdue"]');
    expect(allRadio?.getAttribute('role')).toBe('radio');
    expect(allRadio?.getAttribute('aria-checked')).toBe('true');
    expect(upcomingRadio?.getAttribute('aria-checked')).toBe('false');
    expect(allRadio?.className).toContain('max-md:min-h-11');

    await act(async () => {
      clickNode(upcomingRadio!);
    });
    expect(container.querySelector('[data-testid="hr-recruiting-followup-filter-interview_upcoming"]')?.getAttribute('aria-checked')).toBe('true');
    expect(container.textContent).toContain('Nguyễn Sắp Phỏng Vấn');
    expect(container.textContent).not.toContain('Phạm Quá Hạn Chấm Phiếu');

    await act(async () => {
      clickNode(overdueRadio!);
    });
    expect(container.querySelector('[data-testid="hr-recruiting-followup-filter-scorecard_overdue"]')?.getAttribute('aria-checked')).toBe('true');
    expect(container.textContent).toContain('Phạm Quá Hạn Chấm Phiếu');
    expect(container.textContent).not.toContain('Nguyễn Sắp Phỏng Vấn');
  });

  it('renders shape-matched zero-CLS skeletons (aria-busy="true", never role="status") across all recruiting loader sites', async () => {
    testState.queryClient.setQueryData(['org', 'get'], { role: 'owner', slug: 'demo-org' });
    testState.queryClient.setQueryData(['legalEntities', 'list'], ENTITIES);

    const pageHtml = renderSsr(<HrRecruitingPage />);
    for (const id of [
      'hr-recruiting-analytics-skeleton',
      'hr-preboarding-skeleton',
      'hr-recruiting-followup-skeleton',
      'hr-openings-skeleton',
      'hr-candidates-skeleton',
    ]) {
      expect(pageHtml, id).toContain(`data-testid="${id}"`);
    }
    expect(pageHtml).toContain('aria-busy="true"');
    expect(pageHtml).not.toContain('role="status"');

    // Deep-link candidate skeleton
    vi.stubGlobal('window', { location: { search: `?candidateId=${CAND_1_ID}` } });
    const deepLinkHtml = renderSsr(<HrRecruitingContent />);
    expect(deepLinkHtml).toContain('data-testid="hr-candidate-detail-skeleton"');
    expect(deepLinkHtml).toContain('aria-busy="true"');
    expect(deepLinkHtml).not.toContain('role="status"');
    vi.unstubAllGlobals();

    const handoverHtml = renderSsr(
      <HrHireHandoverPanel
        preview={null}
        isLoading={true}
        syncPreboarding={true}
        onSyncPreboardingChange={() => undefined}
      />,
    );
    expect(handoverHtml).toContain('data-testid="hr-hire-handover-loading"');
    expect(handoverHtml).toContain('aria-busy="true"');
    expect(handoverHtml).not.toContain('role="status"');

    const cand = makeCandidate();
    const interviewHtml = renderSsr(<InterviewSchedulePanel candidate={cand} initialOpen={true} />);
    expect(interviewHtml).toContain('data-testid="hr-interview-slots-skeleton"');
    expect(interviewHtml).toContain('aria-busy="true"');

    const scorecardsHtml = renderSsr(<InterviewScorecardsPanel candidate={cand} interviewers={INTERVIEWERS} />);
    expect(scorecardsHtml).toContain('data-testid="hr-scorecards-skeleton"');
    expect(scorecardsHtml).toContain('aria-busy="true"');

    const offersHtml = renderSsr(<JobOffersPanel candidate={cand} opening={makeOpening()} />);
    expect(offersHtml).toContain('data-testid="hr-offers-skeleton"');
    expect(offersHtml).toContain('aria-busy="true"');

    const minutesHtml = renderSsr(<HrRecordMinutesPanel candidateId={CAND_1_ID} />);
    expect(minutesHtml).toContain('data-testid="hr-record-minutes-skeleton"');
    expect(minutesHtml).toContain('aria-busy="true"');

    const returningHtml = renderSsr(<ReturningApplicantHistoryPanel candidate={cand} />);
    expect(returningHtml).toContain('data-testid="hr-returning-history-skeleton"');
    expect(returningHtml).toContain('aria-busy="true"');

    const emailHtml = renderSsr(<CandidateEmailPanel candidate={cand} opening={makeOpening()} initialOpen={true} />);
    expect(emailHtml).toContain('data-testid="hr-candidate-email-log-skeleton"');
    expect(emailHtml).toContain('aria-busy="true"');

    // Interactive toggle reveals InterviewBookingLinksPanel slot skeleton & HrPreboardingPanel detail skeleton
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <InterviewBookingLinksPanel candidate={cand} interviewers={INTERVIEWERS} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    const bookingToggle = container.querySelector('[data-testid="hr-interview-booking-toggle"]')!;
    expect(bookingToggle.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      clickNode(bookingToggle);
    });
    expect(bookingToggle.getAttribute('aria-expanded')).toBe('true');
    const bookingSlotsSkel = container.querySelector('[data-testid="hr-interview-booking-slots-skeleton"]');
    expect(bookingSlotsSkel?.getAttribute('aria-busy')).toBe('true');

    const submittedRow = makeInvite({ id: INVITE_1_ID, status: 'submitted' });
    testState.preboardingListImpl = async () => [submittedRow];
    testState.queryClient.setQueryData(['hr', 'preboarding', 'list', {}], [submittedRow]);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrPreboardingPanel candidates={[]} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(
      () => container.querySelector(`[data-testid="hr-preboarding-reveal-${INVITE_1_ID}"]`) !== null,
      'preboarding reveal button ready',
    );
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="hr-preboarding-reveal-${INVITE_1_ID}"]`)!);
    });
    const detailSkel = container.querySelector('[data-testid="hr-preboarding-detail-skeleton"]');
    expect(detailSkel?.getAttribute('aria-busy')).toBe('true');
  });

  it('enables DataTable scrollFade on analytics and stacked + data-label on openings, candidates, and follow-up tables', async () => {
    const analyticsHtml = renderSsr(<FunnelAnalyticsSection analyticsOverride={makeAnalytics()} />);
    expect(analyticsHtml.match(/data-slot="table-container"/g)).toHaveLength(3);
    expect(analyticsHtml).not.toContain('scroll-fade-x');
    expect(analyticsHtml).not.toContain('animation-timeline');

    const rootDir = join(import.meta.dirname, '..');
    const stage5dSrc = readFileSync(join(rootDir, 'src/components/hr-recruiting-stage5d.tsx'), 'utf8');
    expect(stage5dSrc.match(/<DataTable\b/g)).toHaveLength(3);
    expect(stage5dSrc.match(/\bscrollFade\b/g)).toHaveLength(3);

    // Mounted overflow check: DataTable scrollFade applies accounting-table-scroll-fade and tabIndex=0 on horizontal overflow
    const body = domHarness.installScopedDom();
    const analyticsContainer = new FakeDomNode(1, 'div');
    body.appendChild(analyticsContainer);
    const analyticsRoot = createRoot(analyticsContainer as unknown as Element);
    domHarness.setMountedRoot(analyticsRoot);
    await act(async () => {
      analyticsRoot.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <FunnelAnalyticsSection analyticsOverride={makeAnalytics()} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    const firstScroller = analyticsContainer.querySelector('[data-slot="table-container"]');
    expect(firstScroller).not.toBeNull();
    firstScroller!.scrollWidth = 900;
    firstScroller!.clientWidth = 400;
    firstScroller!.scrollLeft = 0;
    await act(async () => {
      firstScroller!.dispatchEvent({ type: 'scroll', bubbles: false, cancelable: false });
    });
    expect(firstScroller!.className).toContain('accounting-table-scroll-fade');
    expect(firstScroller!.getAttribute('tabindex')).toBe('0');

    const opening = makeOpening();
    const cand = makeCandidate();
    testState.queryClient.setQueryData(['org', 'get'], { role: 'owner', slug: 'demo-org' });
    testState.queryClient.setQueryData(['hr', 'recruiting', 'openings', 'list', { status: 'all', limit: 200 }], [
      opening,
    ]);
    testState.queryClient.setQueryData(['hr', 'recruiting', 'candidates', 'list', 'infinite', { limit: 200 }], {
      pages: [[cand]],
      pageParams: [undefined],
    });
    const pageHtml = renderSsr(<HrRecruitingPage />);
    expect(pageHtml).toContain('max-sm:[&amp;_tr]:block');
    expect(pageHtml).toContain(`data-label="${viMessages.hrRecruiting.fields.openingTitle}"`);
    expect(pageHtml).toContain(`data-label="${viMessages.hrRecruiting.fields.candidateName}"`);
    expect(pageHtml).toContain(
      `data-label="${viMessages.hrRecruiting.fields.expectedWage.replace('{currency}', 'VND')}"`,
    );

    const followUpHtml = renderSsr(
      <HrRecruitingFollowUpPanel queueOverride={makeFollowUpQueue()} entities={ENTITIES} />,
    );
    expect(followUpHtml).toContain('max-sm:[&amp;_tr]:block');
    expect(followUpHtml).toContain(`data-label="${viMessages.hrRecruiting.followUpQueue.colCandidate}"`);

    for (const rel of [
      'src/routes/hr-recruiting.tsx',
      'src/components/hr-recruiting-stage5d.tsx',
      'src/components/hr-recruiting-followup-panel.tsx',
    ]) {
      const src = readFileSync(join(rootDir, rel), 'utf8');
      expect(src, rel).not.toMatch(/<TableCell[^>]*\b(px-[34]|py-2)\b/);
      expect(src, rel).not.toMatch(/const NUM = ['"][^'"]*\b(px-[34]|py-3)\b/);
    }
  });

  it('optimistically updates HrPreboardingPanel (approve/reject/revoke) with toast(), error rollback, and cross-org guard', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    setCurrentOrg('org-a');
    const submittedRow = makeInvite({ id: INVITE_1_ID, status: 'submitted', displayName: 'Trần Tiếp Nhận' });
    const pendingRow = makeInvite({ id: INVITE_PENDING_ID, status: 'pending', displayName: 'Lê Chờ Nộp' });
    let listData: HrPreboardingInviteSummary[] = [submittedRow, pendingRow];
    testState.preboardingListImpl = async (input) => {
      if (input?.status) return listData.filter((item) => item.status === input.status);
      return listData;
    };

    let resolveApprove!: (res: HrPreboardingInviteApproveResult) => void;
    testState.preboardingApproveImpl = () =>
      new Promise<HrPreboardingInviteApproveResult>((resolve) => {
        resolveApprove = resolve;
      });
    let rejectReject!: (err: Error) => void;
    testState.preboardingRejectImpl = () =>
      new Promise<HrPreboardingInviteActionResult>((_resolve, reject) => {
        rejectReject = reject;
      });

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrPreboardingPanel candidates={[]} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(
      () => container.querySelector(`[data-testid="hr-preboarding-approve-${INVITE_1_ID}"]`) !== null,
      'preboarding submitted row loaded',
    );

    // 1. Filter to submitted, approve -> row hides optimistically while pending, then toast on success
    await act(async () => {
      selectOption(container.querySelector('[data-testid="hr-preboarding-status-filter"]')!, 'submitted');
    });
    await waitUntil(
      () => container.querySelector(`[data-testid="hr-preboarding-item-${INVITE_PENDING_ID}"]`) === null,
      'preboarding filtered to submitted',
    );
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="hr-preboarding-approve-${INVITE_1_ID}"]`)!);
    });
    expect(container.querySelector(`[data-testid="hr-preboarding-item-${INVITE_1_ID}"]`)).toBeNull();

    listData = [pendingRow];
    await act(async () => {
      resolveApprove({
        inviteId: INVITE_1_ID,
        employeeId: EMP_ID,
        status: 'approved',
        createdEmployee: true,
      });
    });
    expect(testState.toastSpy).toHaveBeenCalledWith(viMessages.hrPreboarding.toast.approved, 'success');

    // 2. Switch back to All with submittedRow, trigger reject -> optimistic transition + error rollback
    const submittedAgain = makeInvite({ id: INVITE_1_ID, status: 'submitted', displayName: 'Trần Tiếp Nhận' });
    listData = [submittedAgain, pendingRow];
    testState.queryClient.setQueryData(['hr', 'preboarding', 'list', {}], listData);
    await act(async () => {
      selectOption(container.querySelector('[data-testid="hr-preboarding-status-filter"]')!, '');
    });
    await waitUntil(
      () => container.querySelector(`[data-testid="hr-preboarding-item-${INVITE_1_ID}"]`) !== null,
      'all invites visible',
    );

    const rejectBtn = container
      .querySelector(`[data-testid="hr-preboarding-item-${INVITE_1_ID}"]`)!
      .querySelectorAll('button')
      .find((b) => b.textContent === viMessages.hrPreboarding.rejectButton)!;
    await act(async () => {
      clickNode(rejectBtn);
    });
    expect(container.querySelector(`[data-testid="hr-preboarding-approve-${INVITE_1_ID}"]`)).toBeNull();

    await act(async () => {
      rejectReject(new Error('Preboard failure'));
    });
    await waitUntil(
      () => container.querySelector(`[data-testid="hr-preboarding-approve-${INVITE_1_ID}"]`) !== null,
      'preboarding reject rolled back',
    );
    expect(testState.toastSpy).toHaveBeenLastCalledWith(
      viMessages.hrRecruiting.toast.rollbackFailed.replace('{message}', 'Preboard failure'),
      'error',
    );

    // 3. Cross-org race guard: start revoke in org-a, switch to org-b, fail org-a -> org-b cache & UI stay untouched
    let rejectOrgARevoke!: (err: Error) => void;
    testState.preboardingRevokeImpl = () =>
      new Promise<HrPreboardingInviteActionResult>((_resolve, reject) => {
        rejectOrgARevoke = reject;
      });
    const revokeBtn = container
      .querySelector(`[data-testid="hr-preboarding-item-${INVITE_PENDING_ID}"]`)!
      .querySelectorAll('button')
      .find((b) => b.textContent === viMessages.hrPreboarding.revokeButton)!;
    await act(async () => {
      clickNode(revokeBtn);
    });

    const orgBInvite = makeInvite({ id: INVITE_2_ID, status: 'pending', displayName: 'Ứng viên Org B' });
    setCurrentOrg('org-b');
    listData = [orgBInvite];
    testState.queryClient.clear();
    testState.queryClient.setQueryData(['hr', 'preboarding', 'list', {}], [orgBInvite]);
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrPreboardingPanel key="org-b" candidates={[]} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    testState.toastSpy.mockReset();

    await act(async () => {
      rejectOrgARevoke(new Error('Org A revoke timeout'));
    });
    expect(testState.queryClient.getQueryData<HrPreboardingInviteSummary[]>(['hr', 'preboarding', 'list', {}])).toEqual([
      orgBInvite,
    ]);
    expect(container.textContent).toContain('Ứng viên Org B');
    expect(container.textContent).not.toContain('Lê Chờ Nộp');
    expect(testState.toastSpy).not.toHaveBeenCalled();
  });

  it('optimistically updates toggleOpening and CandidateDetailPanel (move/erase) with row-scoped loading, STEP_UP rollback, and cross-org guard', async () => {
    testState.holdSubqueriesPending = false;
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    setCurrentOrg('org-a');
    const opening1 = makeOpening({ id: OPENING_1_ID, title: 'Kế toán tổng hợp', status: 'open' });
    const opening2 = makeOpening({ id: OPENING_2_ID, title: 'Nhân viên Kinh doanh', status: 'open' });
    let openingsData: HrOpeningView[] = [opening1, opening2];
    const candA = makeCandidate({ id: CAND_1_ID, displayName: 'Nguyễn Thị Ứng Viên', stage: 'applied' });
    let candidatesData: HrCandidateView[] = [candA];

    testState.openingsListImpl = async () => openingsData;
    testState.candidatesListImpl = async () => candidatesData;

    const openingsKey = ['hr', 'recruiting', 'openings', 'list', { status: 'all', limit: 200 }];
    const candListKey = ['hr', 'recruiting', 'candidates', 'list', 'infinite', { limit: 200 }];
    const candDetailKey = ['hr', 'recruiting', 'candidates', 'get', { candidateId: CAND_1_ID }];

    testState.queryClient.setQueryData(['org', 'get'], { role: 'owner', slug: 'demo-org' });
    testState.queryClient.setQueryData(['legalEntities', 'list'], ENTITIES);
    testState.queryClient.setQueryData(['hr', 'departments', 'list', { includeArchived: false }], DEPARTMENTS);
    testState.queryClient.setQueryData(openingsKey, openingsData);
    testState.queryClient.setQueryData(candListKey, { pages: [candidatesData], pageParams: [undefined] });

    let rejectClose!: (err: Error) => void;
    testState.openingsCloseImpl = () =>
      new Promise((_resolve, reject) => {
        rejectClose = reject;
      });
    let resolveMove!: (res: unknown) => void;
    let rejectMove!: (err: Error) => void;
    let moveShouldReject = false;
    testState.candidatesMoveStageImpl = () =>
      new Promise((resolve, reject) => {
        if (moveShouldReject) rejectMove = reject;
        else resolveMove = resolve;
      });
    let rejectErase!: (err: Error) => void;
    let resolveErase!: (res: unknown) => void;
    let eraseMode: 'reject' | 'resolve' = 'reject';
    testState.candidatesEraseImpl = () =>
      new Promise((resolve, reject) => {
        if (eraseMode === 'reject') rejectErase = reject;
        else resolveErase = resolve;
      });

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrRecruitingContent key="org-a" />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await waitUntil(
      () => container.querySelectorAll('[data-testid="hr-opening-row"]').length === 2,
      'openings rendered',
    );

    // 1. Toggle showClosed on so row stays rendered with loading spinner while toggleOpening is in flight, then rollback on error
    const showClosedLabel = container
      .querySelectorAll('label')
      .find((el) => el.textContent.includes(viMessages.hrRecruiting.showClosedOpenings));
    const showClosedInput = showClosedLabel?.querySelectorAll('input').find((el) => el.type === 'checkbox');
    if (!showClosedInput) throw new Error('Expected showClosed checkbox input');
    await act(async () => {
      showClosedInput.checked = true;
      showClosedInput.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(showClosedLabel?.querySelector('[role="checkbox"]')?.getAttribute('aria-checked')).toBe('true');

    const closeBtns = () =>
      container
        .querySelectorAll('[data-testid="hr-opening-row"]')
        .map((row) =>
          row
            .querySelectorAll('button')
            .find((b) => b.textContent === viMessages.hrRecruiting.closeOpening || b.textContent === viMessages.hrRecruiting.reopenOpening),
        );

    await act(async () => {
      clickNode(closeBtns()[0]!);
    });
    // Row 0 is closed optimistically (label becomes reopenOpening, loading attribute set), Row 1 disabled without loading spinner
    const btnsWhilePending = closeBtns();
    expect(btnsWhilePending[0]?.getAttribute('data-loading')).toBe('');
    expect(btnsWhilePending[1]?.getAttribute('data-loading')).toBeNull();
    expect(btnsWhilePending[1]?.disabled).toBe(true);
    expect(container.textContent).toContain(viMessages.hrRecruiting.openingStatus.closed);

    await act(async () => {
      rejectClose(new Error('Close opening blocked'));
    });
    await waitUntil(
      () => closeBtns()[0]?.textContent === viMessages.hrRecruiting.closeOpening && closeBtns()[0]?.getAttribute('data-loading') === null,
      'toggleOpening rolled back',
    );
    expect(testState.toastSpy).toHaveBeenLastCalledWith(
      viMessages.hrRecruiting.toast.rollbackFailed.replace('{message}', 'Close opening blocked'),
      'error',
    );

    // 2. Open candidate detail, moveStage applied -> screening optimistically (loading on button, header/row badge updates), then resolve
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-candidate-open"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-candidate-detail"]') !== null,
      'candidate detail open',
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-stage-screening"]')!);
    });
    // Header, table row cache, & detail reflect screening optimistically while hr-stage-screening stays mounted with data-loading
    expect(container.querySelector('[data-testid="hr-candidate-detail"]')?.textContent).toContain(
      viMessages.hrRecruiting.stages.screening,
    );
    expect(container.querySelector('[data-testid="hr-stage-screening"]')?.getAttribute('data-loading')).toBe('');
    expect(container.querySelector('[data-testid="hr-stage-interview"]')?.disabled).toBe(true);
    expect(
      (testState.queryClient.getQueryData<{ pages: HrCandidateView[][] }>(candListKey)?.pages[0]?.[0])?.stage,
    ).toBe('screening');

    const candAScreening = makeCandidate({ id: CAND_1_ID, displayName: 'Nguyễn Thị Ứng Viên', stage: 'screening' });
    candidatesData = [candAScreening];
    await act(async () => {
      resolveMove({ candidateId: CAND_1_ID, stage: 'screening' });
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-stage-screening"]') === null,
      'moveStage settled',
    );
    expect(testState.toastSpy).toHaveBeenCalledWith(viMessages.hrRecruiting.toast.candidateStageMoved, 'success');

    // Verify stage filter extraction supports both real @orpc/tanstack-query infinite keys and mock keys
    expect(
      extractStageFilterFromQueryKey([
        ['hr', 'recruiting', 'candidates', 'list'],
        { input: { stage: 'applied', limit: 200 }, type: 'infinite' },
      ]),
    ).toBe('applied');
    expect(
      extractStageFilterFromQueryKey([
        ['hr', 'recruiting', 'candidates', 'list'],
        { input: { limit: 200 }, type: 'infinite' },
      ]),
    ).toBe('');
    expect(
      extractStageFilterFromQueryKey([
        'hr',
        'recruiting',
        'candidates',
        'list',
        'infinite',
        { stage: 'screening', limit: 200 },
      ]),
    ).toBe('screening');

    // 3. Reject transition while filtered cache exists -> removes from filtered list & seeds detailKey, blocks premature canErase while pending, rolls back both caches on error
    const screeningFilteredKey = [
      'hr',
      'recruiting',
      'candidates',
      'list',
      'infinite',
      { stage: 'screening', limit: 200 },
    ];
    testState.queryClient.setQueryData(screeningFilteredKey, {
      pages: [[candAScreening]],
      pageParams: [undefined],
    });
    moveShouldReject = true;
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-stage-rejected"]')!);
    });
    expect(container.querySelector('[data-testid="hr-stage-rejected"]')?.getAttribute('data-loading')).toBe('');
    expect(container.querySelector('[data-testid="hr-candidate-erase-ask"]')).toBeNull();
    expect(
      testState.queryClient.getQueryData<{ pages: HrCandidateView[][] }>(screeningFilteredKey)?.pages[0],
    ).toEqual([]);
    expect(testState.queryClient.getQueryData<HrCandidateView>(candDetailKey)?.stage).toBe('rejected');

    await act(async () => {
      rejectMove(new Error('Stage rule error'));
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-stage-rejected"]')?.getAttribute('data-loading') === null,
      'moveStage rolled back on error',
    );
    expect(
      testState.queryClient.getQueryData<{ pages: HrCandidateView[][] }>(screeningFilteredKey)?.pages[0],
    ).toEqual([candAScreening]);
    expect(testState.queryClient.getQueryData<HrCandidateView>(candDetailKey)).toBeUndefined();
    expect(testState.toastSpy).toHaveBeenLastCalledWith(
      viMessages.hrRecruiting.toast.rollbackFailed.replace('{message}', 'Stage rule error'),
      'error',
    );

    // 4. Move to rejected, then test erase with STEP_UP_REQUIRED (no error toast) & non-step-up rollback & success toast
    moveShouldReject = false;
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-stage-rejected"]')!);
    });
    candidatesData = [makeCandidate({ id: CAND_1_ID, displayName: 'Nguyễn Thị Ứng Viên', stage: 'rejected' })];
    await act(async () => {
      resolveMove({ candidateId: CAND_1_ID, stage: 'rejected' });
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-candidate-erase-ask"]') !== null,
      'erase panel visible for rejected candidate',
    );

    const eraseAsk = container.querySelector('[data-testid="hr-candidate-erase-ask"]')!;
    expect(eraseAsk.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      clickNode(eraseAsk);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-candidate-erase-confirm"]') !== null,
      'erase confirm open',
    );

    // First erase fails with STEP_UP_REQUIRED -> rolls back cache cleanly without failure toast
    testState.toastSpy.mockReset();
    eraseMode = 'reject';
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-candidate-erase-confirm"]')!);
    });
    expect(container.querySelector('[data-testid="hr-candidate-erase-confirm"]')?.getAttribute('data-loading')).toBe('');
    expect(container.textContent).not.toContain('Thông tin cá nhân của ứng viên này đã được xóa lúc');
    expect(
      (testState.queryClient.getQueryData<{ pages: HrCandidateView[][] }>(candListKey)?.pages[0]?.[0])?.erasedAt,
    ).not.toBeNull();

    await act(async () => {
      rejectErase(new Error('STEP_UP_REQUIRED'));
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-candidate-erase-confirm"]')?.getAttribute('data-loading') === null,
      'step-up prompt rollback settled',
    );
    expect(
      (testState.queryClient.getQueryData<{ pages: HrCandidateView[][] }>(candListKey)?.pages[0]?.[0])?.erasedAt,
    ).toBeNull();
    expect(testState.toastSpy).not.toHaveBeenCalled();

    // Non-step-up erase error -> rolls back cache AND emits rollbackFailed toast
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-candidate-erase-confirm"]')!);
    });
    await act(async () => {
      rejectErase(new Error('Erase disk error'));
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-candidate-erase-confirm"]')?.getAttribute('data-loading') === null,
      'non-step-up erase rollback settled',
    );
    expect(
      (testState.queryClient.getQueryData<{ pages: HrCandidateView[][] }>(candListKey)?.pages[0]?.[0])?.erasedAt,
    ).toBeNull();
    expect(testState.toastSpy).toHaveBeenLastCalledWith(
      viMessages.hrRecruiting.toast.rollbackFailed.replace('{message}', 'Erase disk error'),
      'error',
    );

    // Erase resolves -> closes confirm, updates cache, emits success toast
    eraseMode = 'resolve';
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-candidate-erase-confirm"]')!);
    });
    const erasedAt = '2026-12-16T09:00:00.000Z';
    candidatesData = [makeCandidate({ id: CAND_1_ID, displayName: 'Đã xóa theo yêu cầu', stage: 'rejected', erasedAt })];
    testState.queryClient.setQueryData(candDetailKey, candidatesData[0]);
    await act(async () => {
      resolveErase({ candidateId: CAND_1_ID, erasedAt });
    });
    expect(testState.toastSpy).toHaveBeenCalledWith(viMessages.hrRecruiting.toast.candidateErased, 'success');

    // 5. Cross-org guard on toggleOpening: start close in org-a, switch to org-b, fail org-a -> org-b cache stays untouched
    let rejectOrgAClose!: (err: Error) => void;
    testState.openingsCloseImpl = () =>
      new Promise((_resolve, reject) => {
        rejectOrgAClose = reject;
      });
    await act(async () => {
      clickNode(closeBtns()[0]!);
    });

    const orgBOpening = makeOpening({ id: OPENING_2_ID, title: 'Vị trí Org B', status: 'open' });
    const orgBCand = makeCandidate({ id: CAND_2_ID, displayName: 'Ứng viên Org B', stage: 'applied' });
    setCurrentOrg('org-b');
    openingsData = [orgBOpening];
    candidatesData = [orgBCand];
    testState.queryClient.clear();
    testState.queryClient.setQueryData(['org', 'get'], { role: 'owner', slug: 'org-b' });
    testState.queryClient.setQueryData(['legalEntities', 'list'], ENTITIES);
    testState.queryClient.setQueryData(['hr', 'departments', 'list', { includeArchived: false }], DEPARTMENTS);
    testState.queryClient.setQueryData(openingsKey, [orgBOpening]);
    testState.queryClient.setQueryData(candListKey, { pages: [[orgBCand]], pageParams: [undefined] });
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrRecruitingContent key="org-b" />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    testState.toastSpy.mockReset();

    await act(async () => {
      rejectOrgAClose(new Error('Org A stale error'));
    });
    expect(testState.queryClient.getQueryData<HrOpeningView[]>(openingsKey)).toEqual([orgBOpening]);
    expect(container.textContent).toContain('Vị trí Org B');
    expect(testState.toastSpy).not.toHaveBeenCalled();

    // 6. Cross-org guard on CandidateDetailPanel (move): start moveStage in org-b, switch to org-c, fail org-b -> org-c cache & UI stay untouched
    await waitUntil(
      () => container.querySelector('[data-testid="hr-candidate-open"]') !== null,
      'org-b candidate row ready',
    );
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-candidate-open"]')!);
    });
    await waitUntil(
      () => container.querySelector('[data-testid="hr-stage-screening"]') !== null,
      'org-b candidate detail ready',
    );

    let rejectOrgBMove!: (err: Error) => void;
    testState.candidatesMoveStageImpl = () =>
      new Promise((_resolve, reject) => {
        rejectOrgBMove = reject;
      });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="hr-stage-screening"]')!);
    });

    const orgCCand = makeCandidate({ id: CAND_1_ID, displayName: 'Ứng viên Org C', stage: 'applied' });
    setCurrentOrg('org-c');
    candidatesData = [orgCCand];
    testState.queryClient.clear();
    testState.queryClient.setQueryData(['org', 'get'], { role: 'owner', slug: 'org-c' });
    testState.queryClient.setQueryData(['legalEntities', 'list'], ENTITIES);
    testState.queryClient.setQueryData(['hr', 'departments', 'list', { includeArchived: false }], DEPARTMENTS);
    testState.queryClient.setQueryData(openingsKey, []);
    testState.queryClient.setQueryData(candListKey, { pages: [[orgCCand]], pageParams: [undefined] });
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <HrRecruitingContent key="org-c" />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    testState.toastSpy.mockReset();

    await act(async () => {
      rejectOrgBMove(new Error('Org B stale move error'));
    });
    expect(testState.queryClient.getQueryData<{ pages: HrCandidateView[][] }>(candListKey)?.pages[0]).toEqual([orgCCand]);
    expect(container.textContent).toContain('Ứng viên Org C');
    expect(container.textContent).not.toContain('Ứng viên Org B');
    expect(testState.toastSpy).not.toHaveBeenCalled();
  });

  it('enforces touch targets, aria states, flattened hierarchy, containment wrappers, HrRecordMinutesPanel employee compatibility, and VI/EN i18n parity', () => {
    const rootDir = join(import.meta.dirname, '..');
    const ownedPaths = [
      'src/routes/hr-recruiting.tsx',
      'src/components/hr-recruiting-stage5d.tsx',
      'src/components/hr-recruiting-stage7f.tsx',
      'src/components/hr-recruiting-stage9d.tsx',
      'src/components/hr-recruiting-stage12c.tsx',
      'src/components/hr-recruiting-stage14b.tsx',
      'src/components/hr-recruiting-followup-panel.tsx',
      'src/components/hr-preboarding-panel.tsx',
      'src/components/hr-preboarding-ai-panel.tsx',
      'src/components/hr-hire-handover-panel.tsx',
      'src/components/hr-record-minutes-panel.tsx',
    ];
    for (const rel of ownedPaths) {
      const src = readFileSync(join(rootDir, rel), 'utf8');
      expect(src, rel).not.toContain('text-subtle-foreground');
      expect(src, rel).not.toMatch(/\b(TableSkeleton|ListSkeleton|RowsSkeleton)\b/);
      expect(src, rel).not.toContain('ludy-cv-auto');
      expect(src, rel).not.toContain('content-visibility');
      expect(src, rel).not.toMatch(/role=["']status["']/);
      expect(src, rel).not.toContain('scroll-fade-x');
      expect(src, rel).not.toContain('animation-timeline');
      expect(src, rel).not.toMatch(/[\u2013\u2014]/u);
    }

    // PublicCareersLinkBar >= 44px mobile touch target
    const linkBarHtml = renderSsr(<PublicCareersLinkBar orgSlug="demo-org" />);
    expect(linkBarHtml).toContain('inline-flex max-w-full max-md:min-h-11 items-center');
    expect(linkBarHtml).toContain('data-testid="hr-public-careers-copy"');

    // Containment wrappers on below-the-fold sections (no unmounted Tabs hiding content)
    testState.queryClient.setQueryData(['org', 'get'], { role: 'owner', slug: 'demo-org' });
    testState.queryClient.setQueryData(['hr', 'recruiting', 'openings', 'list', { status: 'all', limit: 200 }], [
      makeOpening(),
    ]);
    testState.queryClient.setQueryData(['hr', 'recruiting', 'candidates', 'list', 'infinite', { limit: 200 }], {
      pages: [[makeCandidate()]],
      pageParams: [undefined],
    });
    const pageHtml = renderSsr(<HrRecruitingPage />);
    expect(pageHtml.match(/\[contain:layout_style_paint\]/g)).toHaveLength(5);
    expect(pageHtml).toContain('aria-expanded="false"');
    expect(pageHtml).toContain('aria-pressed="false"');
    expect(pageHtml).toContain('data-testid="hr-recruiting-analytics"');
    expect(pageHtml).toContain('data-testid="hr-preboarding-panel"');
    expect(pageHtml).toContain('data-testid="hr-recruiting-followup-panel"');
    expect(pageHtml).toContain('data-testid="hr-opening-row"');
    expect(pageHtml).toContain('data-testid="hr-recruiting-candidates-card"');

    // CandidateDetailPanel flattened hierarchy, zero nested Card inside Card, and aria-expanded toggles
    const cand = makeCandidate({ stage: 'interview', interviewEventId: '00000000-0000-7000-8000-000000003299', interviewStartsAt: NOW_ISO });
    testState.queryClient.setQueryData(['hr', 'recruiting', 'interviewers', 'list'], INTERVIEWERS);
    testState.queryClient.setQueryData(['hr', 'recruiting', 'scorecards', 'list', { candidateId: CAND_1_ID }], [] as HrScorecardView[]);
    testState.queryClient.setQueryData(['hr', 'recruiting', 'offers', 'list', { candidateId: CAND_1_ID }], [] as HrJobOfferView[]);
    testState.queryClient.setQueryData(['hr', 'recruiting', 'candidates', 'returningHistory', { candidateId: CAND_1_ID }], { returningCount: 0, previousApplications: [] });
    testState.queryClient.setQueryData(['hr', 'recruiting', 'interviewBookings', 'list', { candidateId: CAND_1_ID }], []);
    testState.queryClient.setQueryData(['hr', 'recruiting', 'email', 'list', { candidateId: CAND_1_ID, limit: 50 }], []);
    const handoverPreview: HrCandidateHirePreviewResult = {
      candidateId: CAND_1_ID,
      legalEntityId: LE_ID,
      acceptedOffer: null,
      preboarding: null,
    };
    testState.queryClient.setQueryData(['hr', 'recruiting', 'candidates', 'hirePreview', { candidateId: CAND_1_ID }], handoverPreview);
    const detailHtml = renderSsr(
      <CandidateDetailPanel
        candidate={cand}
        openings={[makeOpening()]}
        departments={DEPARTMENTS}
        owner={true}
        onClose={() => undefined}
      />,
    );
    expect(detailHtml.match(/data-slot="card"/g)).toHaveLength(1);
    expect(detailHtml).toContain('data-testid="hr-interview-cancel-ask"');
    expect(detailHtml).toContain('aria-expanded="false"');

    // HrRecordMinutesPanel works seamlessly for both candidateId (/hr/recruiting) and employeeId (/hr/employees)
    const minutesData: HrMinutesCopyListResult = {
      items: [
        {
          id: COPY_ID,
          kind: 'interview',
          candidateId: null,
          employeeId: EMP_ID,
          meetingId: MEETING_ID,
          language: 'vi',
          minutesKey: 'a'.repeat(64),
          summary: 'Biên bản hội đồng lương',
          decisions: ['Thống nhất mức lương thử việc'],
          actionItems: [],
          feature: 'manual',
          consentMethod: 'told_at_start',
          consentConfirmedBy: OWNER_ID,
          consentConfirmedByName: 'Lê Chủ Sở Hữu',
          consentConfirmedAt: NOW_ISO,
          consentNoticeVersion: HR_MINUTES_COPY_NOTICE_VERSION,
          consentSubjectName: 'Nhân viên A',
          erasedAt: null,
          createdAt: NOW_ISO,
          updatedAt: NOW_ISO,
          sourceStatus: 'current',
        },
      ],
    };
    testState.queryClient.setQueryData(['org', 'get'], { role: 'owner', slug: 'demo-org' });
    testState.queryClient.setQueryData(['hr', 'minutesCopy', 'list', { employeeId: EMP_ID }], minutesData);
    const empMinutesHtml = renderSsr(<HrRecordMinutesPanel employeeId={EMP_ID} />);
    expect(empMinutesHtml).toContain('data-testid="hr-record-minutes-panel"');
    expect(empMinutesHtml).toContain('Biên bản hội đồng lương');

    // VI/EN i18n parity for new toast keys and coworker boundary (zero assistant/chatbot)
    expect(Object.keys(viMessages.hrRecruiting.toast).sort()).toEqual(
      Object.keys(enMessages.hrRecruiting.toast).sort(),
    );
    expect(Object.keys(viMessages.hrPreboarding.toast).sort()).toEqual(
      Object.keys(enMessages.hrPreboarding.toast).sort(),
    );
    expect(Object.keys(viMessages.hrMinutesCopy).sort()).toEqual(
      Object.keys(enMessages.hrMinutesCopy).sort(),
    );
    const allToastValues = [
      ...Object.values(viMessages.hrRecruiting.toast),
      ...Object.values(enMessages.hrRecruiting.toast),
      ...Object.values(viMessages.hrPreboarding.toast),
      ...Object.values(enMessages.hrPreboarding.toast),
      viMessages.hrMinutesCopy.removeFailed,
      enMessages.hrMinutesCopy.removeFailed,
    ];
    for (const val of allToastValues) {
      expect(val.trim().length).toBeGreaterThan(0);
      expect(val).not.toMatch(/[\u2013\u2014<>]/u);
      expect(val.normalize('NFC')).not.toMatch(/assistant|trợ lý|chatbot/i);
    }
  });
});
