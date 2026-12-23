// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for mobile Project Alerts (issue #10128):
// role/manager gating & redaction, encrypted offline alert cache scoping/wipe,
// 1-tap jump to Approvals with MFA step-up preservation, VI/EN i18n parity, and zero em dashes.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MESSAGES, createTranslator } from '../src/i18n.ts';
import { disconnectDeviceAndWipe, wipeLocalMobileData } from '../src/screens/account/model.ts';
import { isPositiveMoney } from '../src/screens/approvals/format.ts';
import {
  MANAGER_ONLY_PROJECT_TODAY_KEYS,
  createTeamworkCache,
  isManagerOnlyProjectTodayKey,
  sanitizeProjectAlertsSnapshot,
  type CachedMyWorkSnapshot,
  type CachedProjectAlertsSnapshot,
} from '../src/screens/teamwork/cache.ts';
import { TEAMWORK_MESSAGES_EN, TEAMWORK_MESSAGES_VI } from '../src/screens/teamwork/i18n-teamwork.ts';
import {
  MAX_PORTAL_ALERT_PROJECTS,
  countProjectAlerts,
  formatProjectTodayAlertTitle,
  isOrgManagerRole,
  loadProjectAlertsFromServer,
  type PortalLinkListApiResult,
  type PortfolioOverviewApiResult,
  type ProjectAlertsClient,
  type TodayListApiResult,
} from '../src/screens/teamwork/model.ts';
import { SERVER, memoryStore } from './helpers.ts';

const ORG_A_ID = '01950000-0000-7000-8000-00000000000a';
const ORG_B_ID = '01950000-0000-7000-8000-00000000000b';
const USER_1_ID = '01950000-0000-7000-8000-000000000011';
const USER_2_ID = '01950000-0000-7000-8000-000000000022';
const PROJECT_1_ID = '01950000-0000-7000-8000-000000000501';
const PROJECT_2_ID = '01950000-0000-7000-8000-000000000502';
const LINK_1_ID = '01950000-0000-7000-8000-000000000901';

function makeTodayResult(items: TodayListApiResult['items']): TodayListApiResult {
  return {
    items,
    coworkers: {
      gm: 'Vy',
      finance: 'Ly',
      sales: 'Dy',
      marketing: 'Uy',
    },
    dropped: 0,
    truncated: 0,
    failed: 0,
  };
}

function makePortfolioProject(
  overrides: Partial<PortfolioOverviewApiResult['projects'][number]> & {
    id: string;
    name: string;
    canManage: boolean;
  },
): PortfolioOverviewApiResult['projects'][number] {
  return {
    description: null,
    ownerUserId: USER_1_ID,
    ownerName: 'Minh Nguyen',
    status: 'active',
    visibility: 'org',
    startOn: '2026-11-01',
    targetOn: '2027-01-31',
    derivedStartOn: null,
    derivedTargetOn: null,
    healthStatus: 'at_risk',
    totalTasks: 12,
    completedTasks: 4,
    inProgressTasks: 6,
    overdueTasks: 2,
    completionPct: 33,
    milestones: [],
    budgetSummary: null,
    marginSummary: null,
    milestoneBillingSummary: null,
    retainerSummary: null,
    canWrite: true,
    updatedAt: '2026-12-19T00:00:00.000Z',
    ...overrides,
  };
}

function makePortalLinkList(
  projectId: string,
  canManage: boolean,
  overrides: Partial<PortalLinkListApiResult['links'][number]> = {},
): PortalLinkListApiResult {
  return {
    projectId,
    canWrite: true,
    canManage,
    links: [
      {
        id: LINK_1_ID,
        projectId,
        label: 'Client Portal Q4',
        brand: null,
        wikiNotebookId: null,
        showPaymentStrip: false,
        paymentBankAccountId: null,
        showRetainerStatement: false,
        allowHandoverCsat: false,
        allowedEmails: null,
        allowClientFeedback: true,
        showDueDate: true,
        state: 'live',
        expiresAt: '2027-02-01T00:00:00.000Z',
        revokedAt: null,
        createdBy: USER_1_ID,
        createdByName: 'Minh Nguyen',
        canManage,
        approvalSummary: {
          total: 3,
          approved: 1,
          changesRequested: 1,
          pending: 1,
        },
        tasks: [],
        feedback: [
          {
            id: '01950000-0000-7000-8000-000000000951',
            portalLinkId: LINK_1_ID,
            projectId,
            portalTaskId: null,
            verdict: 'changes_requested',
            authorName: 'Lan Client',
            body: 'Please adjust header spacing',
            tainted: true,
            replyBody: null,
            repliedBy: null,
            repliedByName: null,
            repliedAt: null,
            replyCount: 0,
            replyUpdatedAt: null,
            resolutionStatus: 'open',
            resolvedBy: null,
            resolvedByName: null,
            resolvedAt: null,
            resolutionNote: null,
            linkedTaskId: null,
            linkedTaskKey: null,
            createdAt: '2026-12-18T10:00:00.000Z',
          },
        ],
        updates: [],
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-18T10:00:00.000Z',
        ...overrides,
      },
    ],
  };
}

function makeAlertsSnapshot(
  overrides: Partial<Omit<CachedProjectAlertsSnapshot, 'v'>> = {},
): Omit<CachedProjectAlertsSnapshot, 'v'> {
  return {
    serverUrl: SERVER,
    orgId: ORG_A_ID,
    orgSlug: 'acme-co',
    userId: USER_1_ID,
    savedAt: 1_760_000_000_000,
    isManagerScoped: true,
    alertsAvailable: true,
    truncated: false,
    todayAlerts: [
      {
        id: 'proj-overdue-1',
        kind: 'deadline',
        urgency: 'urgent',
        titleKey: 'projects.taskOverdueDays',
        titleParams: { days: 3 },
        count: 1,
        amount: null,
        currency: null,
        dueAt: '2026-12-16T17:00:00+07:00',
        href: '/projects/p1',
        managerOnly: false,
      },
      {
        id: 'proj-cash-gap-1',
        kind: 'flag',
        urgency: 'urgent',
        titleKey: 'projects.milestoneBillingOverdue',
        titleParams: { count: 2 },
        count: 2,
        amount: '45000000',
        currency: 'VND',
        dueAt: null,
        href: '/projects',
        managerOnly: true,
      },
    ],
    deliverableAlerts: [
      {
        id: `portal:${PROJECT_1_ID}:${LINK_1_ID}`,
        projectId: PROJECT_1_ID,
        projectName: 'Q4 Launch',
        portalLinkId: LINK_1_ID,
        portalLabel: 'Client Portal Q4',
        pendingCount: 1,
        changesRequestedCount: 1,
        openFeedbackCount: 1,
        latestAuthorName: 'Lan Client',
        latestCreatedAt: '2026-12-18T10:00:00.000Z',
      },
    ],
    retainerAlerts: [
      {
        id: `retainer:${PROJECT_1_ID}:2026-12`,
        projectId: PROJECT_1_ID,
        projectName: 'Q4 Launch',
        periodKey: '2026-12',
        cadence: 'monthly',
        burnStatus: 'over_100',
        burnPct: '115.0',
        usedBillableHours: '46.0',
        effectiveCapHours: '40.0',
        overageHours: '6.0',
        renewalStatus: 'urgent_7',
        renewalOn: '2026-12-24',
        daysUntilRenewal: 5,
        feeAmount: '25000000',
        feeCurrency: 'VND',
      },
    ],
    overloadAlerts: [
      {
        userId: USER_2_ID,
        displayName: 'An Tran',
        activeTaskCount: 10,
        overdueTaskCount: 3,
        projectCount: 3,
      },
    ],
    ...overrides,
  };
}

describe('Mobile Project Alerts role and manager gating (#10128)', () => {
  it('blocks viewers before making any RPC calls', async () => {
    const todayList = vi.fn();
    const portfolioOverview = vi.fn();
    const linkList = vi.fn();
    const client: ProjectAlertsClient = {
      today: { list: todayList },
      projects: { portfolioOverview, portal: { linkList } },
    };

    const outcome = await loadProjectAlertsFromServer({
      client,
      role: 'viewer',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.kind).toBe('forbidden');
    }
    expect(todayList).not.toHaveBeenCalled();
    expect(portfolioOverview).not.toHaveBeenCalled();
    expect(linkList).not.toHaveBeenCalled();
  });

  it('strictly redacts retainer fees, financial alerts, and portal deliverables for non-manager members', async () => {
    const linkList = vi.fn();
    const client: ProjectAlertsClient = {
      today: {
        list: vi.fn().mockResolvedValue(
          makeTodayResult([
            {
              id: 't-1',
              kind: 'deadline',
              app: 'projects',
              severity: 'block',
              title: { key: 'projects.taskOverdueDays', params: { days: 2 } },
              dueAt: '2026-12-17T17:00:00+07:00',
              href: '/projects/p1',
            },
            {
              id: 't-2',
              kind: 'flag',
              app: 'projects',
              severity: 'block',
              title: { key: 'projects.budgetExceeded', params: { pct: 120 } },
              amount: '120000000',
              currency: 'VND',
              href: '/projects/p1',
            },
            {
              id: 't-3',
              kind: 'flag',
              app: 'projects',
              severity: 'block',
              title: { key: 'projects.retainerHoursCapOver', params: { count: 1 } },
              count: 1,
              href: '/projects',
            },
            {
              id: 't-4',
              kind: 'deadline',
              app: 'finance',
              severity: 'warn',
              title: { key: 'finance.invoiceDue', params: {} },
              href: '/finance',
            },
          ]),
        ),
      },
      projects: {
        portfolioOverview: vi.fn().mockResolvedValue({
          asOfDate: '2026-12-19',
          projects: [
            makePortfolioProject({
              id: PROJECT_1_ID,
              name: 'Secret Retainer Project',
              canManage: false,
              // Even if a misconfigured server leaked retainerSummary on a non-managed project, client strips it.
              retainerSummary: {
                cadence: 'monthly',
                periodKey: '2026-12',
                hoursCap: '40',
                carryInHours: '0',
                effectiveCapHours: '40',
                usedBillableHours: '45',
                overageHours: '5',
                burnPct: '112.5',
                burnStatus: 'over_100',
                feeAmount: '30000000',
                feeCurrency: 'VND',
                renewalOn: '2026-12-25',
                daysUntilRenewal: 6,
                renewalStatus: 'urgent_7',
                autoRollover: false,
              },
            }),
          ],
          owners: [],
          workload: [
            {
              userId: USER_2_ID,
              displayName: 'An Tran',
              email: 'an@example.com',
              activeTaskCount: 9,
              overdueTaskCount: 2,
              projectCount: 2,
            },
          ],
          totals: {
            projectCount: 1,
            onTrackCount: 0,
            atRiskCount: 1,
            offTrackCount: 0,
            unsetHealthCount: 0,
            totalTasks: 12,
            completedTasks: 4,
            overdueTasks: 2,
          },
          canWrite: true,
          truncated: false,
        } satisfies PortfolioOverviewApiResult),
        portal: { linkList },
      },
    };

    const outcome = await loadProjectAlertsFromServer({
      client,
      role: 'member',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
      now: () => 1_760_000_000_000,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.isManagerScoped).toBe(false);
    expect(outcome.value.retainerAlerts).toEqual([]);
    expect(outcome.value.deliverableAlerts).toEqual([]);
    expect(outcome.value.overloadAlerts).toEqual([]);
    expect(outcome.value.todayAlerts.map((a) => a.titleKey)).toEqual(['projects.taskOverdueDays']);
    expect(linkList).not.toHaveBeenCalled();
  });

  it('loads manager-scoped deliverables, retainer fees, financial today signals, and caps portal fetches', async () => {
    const projects = Array.from({ length: MAX_PORTAL_ALERT_PROJECTS + 2 }, (_, idx) =>
      makePortfolioProject({
        id: `01950000-0000-7000-8000-00000000060${idx}`,
        name: `Managed Project ${idx + 1}`,
        canManage: true,
        overdueTasks: idx === 0 ? 5 : 1,
        retainerSummary:
          idx === 0
            ? {
                cadence: 'monthly',
                periodKey: '2026-12',
                hoursCap: '40',
                carryInHours: '0',
                effectiveCapHours: '40',
                usedBillableHours: '44',
                overageHours: '4',
                burnPct: '110.0',
                burnStatus: 'over_100',
                feeAmount: '25000000',
                feeCurrency: 'VND',
                renewalOn: '2026-12-23',
                daysUntilRenewal: 4,
                renewalStatus: 'urgent_7',
                autoRollover: false,
              }
            : null,
      }),
    );
    const linkList = vi.fn().mockImplementation(async ({ projectId }: { projectId: string }) =>
      makePortalLinkList(projectId, true),
    );
    const client: ProjectAlertsClient = {
      today: {
        list: vi.fn().mockResolvedValue(
          makeTodayResult([
            {
              id: 't-cash',
              kind: 'flag',
              app: 'projects',
              severity: 'block',
              title: { key: 'projects.milestoneBillingOverdue', params: { count: 2 } },
              count: 2,
              amount: '45000000',
              currency: 'VND',
              href: '/projects',
            },
          ]),
        ),
      },
      projects: {
        portfolioOverview: vi.fn().mockResolvedValue({
          asOfDate: '2026-12-19',
          projects,
          owners: [],
          workload: [
            {
              userId: USER_2_ID,
              displayName: 'An Tran',
              email: 'an@example.com',
              activeTaskCount: 9,
              overdueTaskCount: 2,
              projectCount: 2,
            },
          ],
          totals: {
            projectCount: projects.length,
            onTrackCount: 0,
            atRiskCount: projects.length,
            offTrackCount: 0,
            unsetHealthCount: 0,
            totalTasks: 50,
            completedTasks: 10,
            overdueTasks: 10,
          },
          canWrite: true,
          truncated: false,
        }),
        portal: { linkList },
      },
    };

    const outcome = await loadProjectAlertsFromServer({
      client,
      role: 'owner',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(isOrgManagerRole('owner')).toBe(true);
    expect(isOrgManagerRole('admin')).toBe(true);
    expect(isOrgManagerRole('member')).toBe(false);
    expect(outcome.value.isManagerScoped).toBe(true);
    expect(outcome.value.todayAlerts.map((a) => a.titleKey)).toEqual([
      'projects.milestoneBillingOverdue',
    ]);
    expect(outcome.value.retainerAlerts).toHaveLength(1);
    expect(outcome.value.retainerAlerts[0]?.feeAmount).toBe('25000000');
    expect(outcome.value.retainerAlerts[0]?.feeCurrency).toBe('VND');
    expect(outcome.value.overloadAlerts).toHaveLength(1);
    expect(outcome.value.overloadAlerts[0]?.displayName).toBe('An Tran');
    expect(linkList).toHaveBeenCalledTimes(MAX_PORTAL_ALERT_PROJECTS);
    expect(outcome.value.deliverableAlerts).toHaveLength(MAX_PORTAL_ALERT_PROJECTS);
    expect(outcome.value.truncated).toBe(true);
    expect(countProjectAlerts(outcome.value)).toBe(1 + 1 + 1 + MAX_PORTAL_ALERT_PROJECTS);
  });

  it('scopes member project-manager alerts strictly to projects where canManage is true', async () => {
    const linkList = vi.fn().mockImplementation(async ({ projectId }: { projectId: string }) =>
      makePortalLinkList(projectId, true),
    );
    const client: ProjectAlertsClient = {
      today: { list: vi.fn().mockResolvedValue(makeTodayResult([])) },
      projects: {
        portfolioOverview: vi.fn().mockResolvedValue({
          asOfDate: '2026-12-19',
          projects: [
            makePortfolioProject({
              id: PROJECT_1_ID,
              name: 'Managed by Member',
              canManage: true,
              retainerSummary: {
                cadence: 'monthly',
                periodKey: '2026-12',
                hoursCap: '20',
                carryInHours: '0',
                effectiveCapHours: '20',
                usedBillableHours: '18',
                overageHours: '0',
                burnPct: '90.0',
                burnStatus: 'warning_80',
                feeAmount: '12000000',
                feeCurrency: 'VND',
                renewalOn: null,
                daysUntilRenewal: null,
                renewalStatus: 'none',
                autoRollover: false,
              },
            }),
            makePortfolioProject({
              id: PROJECT_2_ID,
              name: 'Contributor Only Project',
              canManage: false,
              retainerSummary: {
                cadence: 'monthly',
                periodKey: '2026-12',
                hoursCap: '100',
                carryInHours: '0',
                effectiveCapHours: '100',
                usedBillableHours: '110',
                overageHours: '10',
                burnPct: '110.0',
                burnStatus: 'over_100',
                feeAmount: '99000000',
                feeCurrency: 'VND',
                renewalOn: '2026-12-21',
                daysUntilRenewal: 2,
                renewalStatus: 'urgent_7',
                autoRollover: false,
              },
            }),
          ],
          owners: [],
          workload: [],
          totals: {
            projectCount: 2,
            onTrackCount: 0,
            atRiskCount: 2,
            offTrackCount: 0,
            unsetHealthCount: 0,
            totalTasks: 24,
            completedTasks: 8,
            overdueTasks: 4,
          },
          canWrite: true,
          truncated: false,
        }),
        portal: { linkList },
      },
    };

    const outcome = await loadProjectAlertsFromServer({
      client,
      role: 'member',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.value.retainerAlerts.map((r) => r.projectId)).toEqual([PROJECT_1_ID]);
    expect(linkList).toHaveBeenCalledTimes(1);
    expect(linkList).toHaveBeenCalledWith({ projectId: PROJECT_1_ID });
  });

  it('propagates MFA/auth errors from portal.linkList instead of swallowing them', async () => {
    const mfaError = Object.assign(new Error('MFA required'), {
      code: 'MFA_REQUIRED',
      status: 403,
    });
    const onKernelError = vi.fn();
    const client: ProjectAlertsClient = {
      today: { list: vi.fn().mockResolvedValue(makeTodayResult([])) },
      projects: {
        portfolioOverview: vi.fn().mockResolvedValue({
          asOfDate: '2026-12-19',
          projects: [makePortfolioProject({ id: PROJECT_1_ID, name: 'Managed', canManage: true })],
          owners: [],
          workload: [],
          totals: {
            projectCount: 1,
            onTrackCount: 0,
            atRiskCount: 1,
            offTrackCount: 0,
            unsetHealthCount: 0,
            totalTasks: 5,
            completedTasks: 2,
            overdueTasks: 1,
          },
          canWrite: true,
          truncated: false,
        }),
        portal: { linkList: vi.fn().mockRejectedValue(mfaError) },
      },
    };

    const outcome = await loadProjectAlertsFromServer({
      client,
      role: 'owner',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
      onKernelError,
    });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.kind).toBe('mfa');
    }
    expect(onKernelError).toHaveBeenCalledWith(mfaError);
  });

  it('returns failure on portfolioOverview outage and marks partial=true on per-project portal failure', async () => {
    const failingClient: ProjectAlertsClient = {
      today: { list: vi.fn().mockResolvedValue(makeTodayResult([])) },
      projects: {
        portfolioOverview: vi.fn().mockRejectedValue(new TypeError('Network request failed')),
        portal: { linkList: vi.fn() },
      },
    };
    const failedOutcome = await loadProjectAlertsFromServer({
      client: failingClient,
      role: 'owner',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
    });
    expect(failedOutcome.ok).toBe(false);
    if (!failedOutcome.ok) {
      expect(failedOutcome.kind).toBe('offline');
    }

    const partialClient: ProjectAlertsClient = {
      today: { list: vi.fn().mockResolvedValue(makeTodayResult([])) },
      projects: {
        portfolioOverview: vi.fn().mockResolvedValue({
          asOfDate: '2026-12-19',
          projects: [makePortfolioProject({ id: PROJECT_1_ID, name: 'Managed', canManage: true })],
          owners: [],
          workload: [],
          totals: {
            projectCount: 1,
            onTrackCount: 0,
            atRiskCount: 1,
            offTrackCount: 0,
            unsetHealthCount: 0,
            totalTasks: 5,
            completedTasks: 2,
            overdueTasks: 1,
          },
          canWrite: true,
          truncated: false,
        }),
        portal: { linkList: vi.fn().mockRejectedValue(new Error('503 temporary')) },
      },
    };
    const partialOutcome = await loadProjectAlertsFromServer({
      client: partialClient,
      role: 'owner',
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
    });
    expect(partialOutcome.ok).toBe(true);
    if (partialOutcome.ok) {
      expect(partialOutcome.partial).toBe(true);
      expect(partialOutcome.value.truncated).toBe(true);
    }
  });
});

describe('Mobile Project Alerts encrypted cache scoping, sanitization, and wipe (#10128)', () => {
  it('enforces (serverUrl, orgId, userId) scoping, verified slug hydration, stale-epoch rejection, and complete wipe', async () => {
    const store = memoryStore();
    const cache = createTeamworkCache(store);
    const epochBeforeSave = cache.alertsEpoch();

    const saved = await cache.saveAlerts(makeAlertsSnapshot(), { expectedEpoch: epochBeforeSave });
    expect(saved).toBe(true);

    const exact = await cache.loadAlerts({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID });
    expect(exact).not.toBeNull();
    expect(exact?.todayAlerts).toHaveLength(2);
    expect(exact?.deliverableAlerts).toHaveLength(1);
    expect(exact?.retainerAlerts).toHaveLength(1);
    expect(exact?.overloadAlerts).toHaveLength(1);

    // Cross-org, cross-user, and cross-server loads are strictly rejected.
    expect(
      await cache.loadAlerts({ serverUrl: SERVER, orgId: ORG_B_ID, userId: USER_1_ID }),
    ).toBeNull();
    expect(
      await cache.loadAlerts({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_2_ID }),
    ).toBeNull();
    expect(
      await cache.loadAlerts({ serverUrl: 'https://other.ludy.vn', orgId: ORG_A_ID, userId: USER_1_ID }),
    ).toBeNull();

    // Verified slug offline hydration works for matching scope and rejects wrong org/user.
    const offline = await cache.loadAlertsByVerifiedSlug(SERVER, 'acme-co', USER_1_ID);
    expect(offline?.retainerAlerts[0]?.feeAmount).toBe('25000000');
    expect(await cache.loadAlertsByVerifiedSlug(SERVER, 'other-org', USER_1_ID)).toBeNull();
    expect(await cache.loadAlertsByVerifiedSlug(SERVER, 'acme-co', USER_2_ID)).toBeNull();

    // Full clear wipes all alerts keys and rejects stale-epoch writes.
    await cache.clear();
    expect(store.data.size).toBe(0);
    expect(
      await cache.saveAlerts(makeAlertsSnapshot(), { expectedEpoch: epochBeforeSave }),
    ).toBe(false);
    expect(store.data.size).toBe(0);
  });

  it('strips manager-only financial/retainer/deliverable alerts and malformed retainer decimals in sanitizeProjectAlertsSnapshot', () => {
    const sanitizedNonManager = sanitizeProjectAlertsSnapshot(
      makeAlertsSnapshot({
        isManagerScoped: false,
      }),
    );

    expect(sanitizedNonManager.isManagerScoped).toBe(false);
    expect(sanitizedNonManager.deliverableAlerts).toEqual([]);
    expect(sanitizedNonManager.retainerAlerts).toEqual([]);
    expect(sanitizedNonManager.overloadAlerts).toEqual([]);
    expect(sanitizedNonManager.todayAlerts.map((a) => a.titleKey)).toEqual([
      'projects.taskOverdueDays',
    ]);
    expect(sanitizedNonManager.todayAlerts[0]?.amount).toBeNull();

    const sanitizedMalformed = sanitizeProjectAlertsSnapshot(
      makeAlertsSnapshot({
        isManagerScoped: true,
        retainerAlerts: [
          {
            ...makeAlertsSnapshot().retainerAlerts[0]!,
            usedBillableHours: 'not-a-decimal',
          },
        ],
      }),
    );
    expect(sanitizedMalformed.retainerAlerts).toEqual([]);
    expect(isPositiveMoney('0.00')).toBe(false);
    expect(isPositiveMoney('2.50')).toBe(true);
  });

  it('clearAlertsScope removes persisted alerts without wiping My Work cache', async () => {
    const store = memoryStore();
    const cache = createTeamworkCache(store);
    const myWorkSnap: Omit<CachedMyWorkSnapshot, 'v'> = {
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
      timeZone: 'Asia/Ho_Chi_Minh',
      savedAt: 1_760_000_000_000,
      todos: [],
      tasks: [],
      tasksTruncated: false,
      projectsAvailable: true,
      noSeatHint: false,
    };

    await cache.save(myWorkSnap);
    const alertsEpochBeforeClear = cache.alertsEpoch();
    await cache.saveAlerts(makeAlertsSnapshot(), { expectedEpoch: alertsEpochBeforeClear });

    // Non-matching scope clear must NOT bump alertsEpoch or cancel in-flight saves for active org.
    await cache.clearAlertsScope({ serverUrl: SERVER, orgId: ORG_B_ID, userId: USER_1_ID });
    expect(cache.alertsEpoch()).toBe(alertsEpochBeforeClear);
    expect(
      await cache.saveAlerts(makeAlertsSnapshot(), { expectedEpoch: alertsEpochBeforeClear }),
    ).toBe(true);

    await cache.clearAlertsScope({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID });

    expect(
      await cache.loadAlerts({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID }),
    ).toBeNull();
    // Stale in-flight alert save after matching clearAlertsScope is rejected without affecting My Work cache.
    expect(
      await cache.saveAlerts(makeAlertsSnapshot(), { expectedEpoch: alertsEpochBeforeClear }),
    ).toBe(false);
    expect(
      await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID }),
    ).not.toBeNull();

    // Saving alerts for org B must NOT overwrite My Work verified-org slug hydration for org A.
    await cache.saveAlerts(makeAlertsSnapshot({ orgId: ORG_B_ID, orgSlug: 'beta-co' }));
    expect(await cache.loadByVerifiedSlug(SERVER, 'acme-co', USER_1_ID)).not.toBeNull();
    expect(await cache.loadAlertsByVerifiedSlug(SERVER, 'beta-co', USER_1_ID)).not.toBeNull();

    // countProjectAlerts respects role downgrade so tab badge never leaks hidden manager alerts.
    const mgrSnap = sanitizeProjectAlertsSnapshot(makeAlertsSnapshot({ isManagerScoped: true }));
    expect(countProjectAlerts(mgrSnap, { isManagerScoped: true })).toBe(5);
    expect(countProjectAlerts(mgrSnap, { isManagerScoped: false })).toBe(1);
  });

  it('wipes alerts cache during wipeLocalMobileData and disconnectDeviceAndWipe', async () => {
    const store = memoryStore();
    const cache = createTeamworkCache(store);
    await cache.saveAlerts(makeAlertsSnapshot());
    expect(store.data.size).toBeGreaterThan(0);

    const noopAsync = async () => undefined;
    const baseWipeDeps = {
      clearQueryCache: () => undefined,
      clearApprovalsCache: noopAsync,
      clearContactsCache: noopAsync,
      clearConversationsCache: noopAsync,
      clearMeetingsCache: noopAsync,
      clearCaptureQueue: noopAsync,
      clearDeploymentAi: () => undefined,
      clearTeamworkCache: () => cache.clear(),
    };

    await wipeLocalMobileData(baseWipeDeps);
    expect(store.data.size).toBe(0);

    await cache.saveAlerts(makeAlertsSnapshot());
    expect(store.data.size).toBeGreaterThan(0);

    await disconnectDeviceAndWipe({
      ...baseWipeDeps,
      signOut: noopAsync,
    });
    expect(store.data.size).toBe(0);
  });
});

describe('Mobile Project Alerts 1-tap Approvals wiring, i18n parity, and zero em dashes (#10128)', () => {
  it('maps all projects.today keys cleanly in VI and EN and enforces zero em/en dashes', () => {
    const allProjectTodayKeys = [
      'projects.taskOverdue',
      'projects.taskOverdueDays',
      'projects.taskDueToday',
      'projects.ownerTaskOverdue',
      'projects.ownerTaskOverdueDays',
      'projects.vacantSeat',
      'projects.waitingStuck',
      'projects.blockingTasks',
      'projects.budgetWarning',
      'projects.budgetExceeded',
      'projects.costBudgetWarning',
      'projects.costBudgetExceeded',
      'projects.marginNegative',
      'projects.marginThin',
      'projects.okrSlippingProjects',
      'projects.milestonePendingAcceptance',
      'projects.milestoneBillingOverdue',
      'projects.retainerHoursCapOver',
      'projects.retainerHoursCapWarning',
      'projects.retainerRenewalDue',
      'projects.expensesMissingVoucher',
      'projects.expensesUnbilledPassthrough',
      'projects.portalDocRequestsOverdue',
      'projects.timesheetUnsubmittedDrafts',
      'projects.timesheetPendingApproval',
      'projects.timeUnbilledStale',
      'projects.changeOrdersPendingClient',
      'projects.esignUnsignedOverdue',
      'projects.portalCsatRecoveryNeeded',
      'projects.retentionReleaseDueSoon',
      'projects.warrantyExpiringSoon',
      'projects.warrantyDefectSlaBreach',
      'projects.triageReadyToNotify',
      'projects.more',
    ];

    const tVi = createTranslator('vi');
    const tEn = createTranslator('en');
    for (const key of allProjectTodayKeys) {
      const viText = formatProjectTodayAlertTitle(key, { days: 3, count: 2, pct: 95 }, tVi);
      const enText = formatProjectTodayAlertTitle(key, { days: 3, count: 2, pct: 95 }, tEn);
      expect(viText).not.toBe(MESSAGES.vi['teamwork.alerts.today.fallback']);
      expect(enText).not.toBe(MESSAGES.en['teamwork.alerts.today.fallback']);
    }

    for (const managerKey of MANAGER_ONLY_PROJECT_TODAY_KEYS) {
      expect(isManagerOnlyProjectTodayKey(managerKey)).toBe(true);
    }
    expect(isManagerOnlyProjectTodayKey('projects.taskOverdueDays')).toBe(false);
    expect(isManagerOnlyProjectTodayKey('projects.portalDocRequestsOverdue')).toBe(false);
    expect(isManagerOnlyProjectTodayKey('projects.timesheetUnsubmittedDrafts')).toBe(false);
    expect(isManagerOnlyProjectTodayKey('projects.timesheetPendingApproval')).toBe(true);
    expect(isManagerOnlyProjectTodayKey('projects.timeUnbilledStale')).toBe(true);
    expect(isManagerOnlyProjectTodayKey('projects.changeOrdersPendingClient')).toBe(true);
    expect(isManagerOnlyProjectTodayKey('projects.marginThin')).toBe(true);
    expect(isManagerOnlyProjectTodayKey('projects.esignUnsignedOverdue')).toBe(true);
    expect(isManagerOnlyProjectTodayKey('projects.portalCsatRecoveryNeeded')).toBe(true);
    expect(isManagerOnlyProjectTodayKey('projects.retentionReleaseDueSoon')).toBe(true);
    expect(isManagerOnlyProjectTodayKey('projects.warrantyExpiringSoon')).toBe(true);
    expect(isManagerOnlyProjectTodayKey('projects.warrantyDefectSlaBreach')).toBe(true);
    expect(isManagerOnlyProjectTodayKey('projects.triageReadyToNotify')).toBe(false);

    const viKeys = Object.keys(TEAMWORK_MESSAGES_VI).sort();
    const enKeys = Object.keys(TEAMWORK_MESSAGES_EN).sort();
    expect(viKeys).toEqual(enKeys);
    for (const key of viKeys) {
      const viVal = TEAMWORK_MESSAGES_VI[key as keyof typeof TEAMWORK_MESSAGES_VI];
      const enVal = TEAMWORK_MESSAGES_EN[key as keyof typeof TEAMWORK_MESSAGES_EN];
      expect(viVal).not.toMatch(/[\u2013\u2014]/);
      expect(enVal).not.toMatch(/[\u2013\u2014]/);
      const viPlaceholders = [...viVal.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
      const enPlaceholders = [...enVal.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
      expect(viPlaceholders).toEqual(enPlaceholders);
    }
  });

  it('wires 1-tap Approvals navigation from screens.tsx through TeamworkWorkspaceScreen into ProjectsAlertsView', () => {
    const mobileRoot = join(import.meta.dirname, '..');
    const screensSrc = readFileSync(join(mobileRoot, 'src/ui/screens.tsx'), 'utf8');
    const workspaceSrc = readFileSync(
      join(mobileRoot, 'src/screens/teamwork/TeamworkWorkspaceScreen.tsx'),
      'utf8',
    );
    const alertsViewSrc = readFileSync(
      join(mobileRoot, 'src/screens/teamwork/ProjectsAlertsView.tsx'),
      'utf8',
    );
    const themeSrc = readFileSync(join(mobileRoot, 'src/ui/theme.ts'), 'utf8');

    expect(screensSrc).toContain("onOpenApprovals={() => setActiveTab('approvals')}");
    expect(workspaceSrc).toContain('<ProjectsAlertsView');
    expect(workspaceSrc).toContain("setSubTab('alerts')");
    expect(workspaceSrc).toContain('onOpenApprovals={onOpenApprovals}');
    expect(workspaceSrc).toContain('renderDailyBriefSlot');
    expect(alertsViewSrc).toContain('onOpenApprovals');
    expect(alertsViewSrc).toContain('canRenderManagerData');
    expect(alertsViewSrc).toContain('formatMoney(');
    expect(alertsViewSrc).toContain('teamwork.alerts.aiOffHint');
    expect(alertsViewSrc).not.toMatch(/[\u2013\u2014]/);
    // PrimaryButton and SecondaryButton in theme.ts enforce >= 48px touch targets (>= 44px floor).
    expect(themeSrc).toContain('button: { minHeight: 48');
    expect(themeSrc).toContain('secondaryButton: {\n    minHeight: 48');
  });
});
