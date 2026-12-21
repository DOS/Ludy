// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for modules/projects/src/today.ts (#2596): deterministic projection rules, deduplication,
// Vietnam calendar day boundaries, vacant vs unassigned seat semantics, and TODAY_ITEMS_MAX capping.
import { describe, expect, it } from 'vitest';
import { TODAY_ITEMS_MAX, todayCoworkerKey, zTodayItems } from '@ludy/kernel-contract';
import {
  CHANGE_ORDER_PENDING_CLIENT_STALE_DAYS,
  ESIGN_UNSIGNED_OVERDUE_DAYS,
  EXPENSE_MISSING_VOUCHER_STALE_DAYS,
  MANAGER_ONLY_PROJECT_TODAY_KEYS,
  projectsTodayItemsOf,
  STUCK_WAITING_DAYS,
  TIME_UNBILLED_STALE_DAYS,
  TIMESHEET_PENDING_APPROVAL_STALE_DAYS,
  type ProjectTodayBudgetRow,
  type ProjectTodayChangeOrderRow,
  type ProjectTodayEsignRow,
  type ProjectTodayExpenseRow,
  type ProjectTodayPortalCsatRow,
  type ProjectTodayPortalDocRequestRow,
  type ProjectTodayProfitabilityRow,
  type ProjectTodayRow,
  type ProjectTodayTimesheetRow,
} from '../src/today.ts';

const ME = '0190c4a1-0000-7000-8000-000000000001';
const OTHER = '0190c4a1-0000-7000-8000-000000000002';
const AGENT = '0190c4a1-0000-7000-8000-000000000003';
const PROJECT_ID = '0190c4a1-0000-7000-8000-000000000100';
const PROJECT_2 = '0190c4a1-0000-7000-8000-000000000101';
const SEAT_ME = '0190c4a1-0000-7000-8000-000000000201';
const SEAT_VACANT = '0190c4a1-0000-7000-8000-000000000202';
const SEAT_AGENT = '0190c4a1-0000-7000-8000-000000000203';

// 2026-11-10 10:00:00+07:00
const NOW = new Date('2026-11-10T03:00:00.000Z');
const taskId = (n: number) => `0190c4a1-0000-7000-8000-${String(n).padStart(12, '0')}`;

const row = (over: Partial<ProjectTodayRow> = {}): ProjectTodayRow => ({
  taskId: taskId(1),
  projectId: PROJECT_ID,
  ownerUserId: OTHER,
  status: 'todo',
  due: null,
  updatedAt: new Date(NOW.getTime() - 3_600_000),
  createdAt: new Date(NOW.getTime() - 86_400_000),
  assigneePositionId: SEAT_ME,
  holderUserId: ME,
  holderAgentId: null,
  positionStatus: 'active',
  ...over,
});

describe('projects.today pure projection (#2596)', () => {
  it('routes app "projects" to Vy ("gm") with zero model usage', () => {
    expect(todayCoworkerKey('projects')).toBe('gm');
    expect(STUCK_WAITING_DAYS).toBe(3);
  });

  it('emits warn flags for overdue tasks on the member seat and deduplicates when also project owner', () => {
    const twoDaysLate = new Date(NOW.getTime() - 2 * 86_400_000 - 3_600_000);
    const twoHoursLate = new Date(NOW.getTime() - 2 * 3_600_000);
    const items = projectsTodayItemsOf(
      [
        row({ taskId: taskId(1), due: twoDaysLate, ownerUserId: ME }),
        row({ taskId: taskId(2), due: twoHoursLate, ownerUserId: OTHER }),
      ],
      { userId: ME, role: 'member', now: NOW },
    );

    expect(items).toEqual([
      {
        kind: 'flag',
        app: 'projects',
        id: `overdue:${taskId(1)}`,
        title: { key: 'projects.taskOverdueDays', params: { days: 2 } },
        severity: 'warn',
        dueAt: twoDaysLate.toISOString(),
        href: `/projects/${PROJECT_ID}`,
      },
      {
        kind: 'flag',
        app: 'projects',
        id: `overdue:${taskId(2)}`,
        title: { key: 'projects.taskOverdue', params: {} },
        severity: 'warn',
        dueAt: twoHoursLate.toISOString(),
        href: `/projects/${PROJECT_ID}`,
      },
    ]);
    expect(zTodayItems.safeParse(items).success).toBe(true);
  });

  it('emits deadlines for due-today tasks using Vietnam calendar day (UTC+7)', () => {
    // 2026-11-10 02:00:00+07:00 = 2026-11-09 19:00:00 UTC (differs in UTC, same VN day)
    const vnMorning = new Date('2026-11-09T19:00:00.000Z');
    // 2026-11-10 23:30:00+07:00 = 2026-11-10 16:30:00 UTC
    const dueTonightVn = new Date('2026-11-10T16:30:00.000Z');
    // 2026-11-11 08:00:00+07:00 (tomorrow in VN)
    const dueTomorrowVn = new Date('2026-11-11T01:00:00.000Z');

    const memberItems = projectsTodayItemsOf(
      [
        row({ taskId: taskId(1), due: dueTonightVn }),
        row({ taskId: taskId(2), due: dueTomorrowVn }),
        // Unassigned root task owned by a member project owner is not on a member seat -> not a member deadline
        row({
          taskId: taskId(3),
          ownerUserId: ME,
          assigneePositionId: null,
          holderUserId: null,
          positionStatus: null,
          due: dueTonightVn,
        }),
      ],
      { userId: ME, role: 'member', now: vnMorning },
    );

    expect(memberItems).toEqual([
      {
        kind: 'deadline',
        app: 'projects',
        id: `due:${taskId(1)}`,
        title: { key: 'projects.taskDueToday', params: {} },
        dueAt: dueTonightVn.toISOString(),
        href: `/projects/${PROJECT_ID}`,
      },
    ]);

    // Solo org owner with no seats sees unassigned due-today tasks without triggering vacantSeat.
    const soloOwnerItems = projectsTodayItemsOf(
      [
        row({
          taskId: taskId(3),
          ownerUserId: ME,
          assigneePositionId: null,
          holderUserId: null,
          positionStatus: null,
          due: dueTonightVn,
        }),
      ],
      { userId: ME, role: 'owner', now: vnMorning },
    );

    expect(soloOwnerItems).toEqual([
      {
        kind: 'deadline',
        app: 'projects',
        id: `due:${taskId(3)}`,
        title: { key: 'projects.taskDueToday', params: {} },
        dueAt: dueTonightVn.toISOString(),
        href: `/projects/${PROJECT_ID}`,
      },
    ]);
  });

  it('emits owner flags for overdue, vacant seat, and 3-day waiting without counting unassigned or agent-held seats', () => {
    const waiting3Days = new Date(NOW.getTime() - 3 * 86_400_000);
    const waitingUnder3Days = new Date(NOW.getTime() - 3 * 86_400_000 + 60_000);
    const lateOther = new Date(NOW.getTime() - 86_400_000);

    const items = projectsTodayItemsOf(
      [
        // Owner's overdue task held by someone else
        row({ taskId: taskId(1), ownerUserId: ME, assigneePositionId: SEAT_AGENT, holderUserId: OTHER, due: lateOther }),
        // Owner's task waiting exactly 3 days
        row({
          taskId: taskId(2),
          ownerUserId: ME,
          status: 'waiting',
          updatedAt: waiting3Days,
          assigneePositionId: SEAT_AGENT,
          holderUserId: OTHER,
        }),
        // Owner's task waiting 2 days 23h59m -> NOT included
        row({
          taskId: taskId(3),
          ownerUserId: ME,
          status: 'waiting',
          updatedAt: waitingUnder3Days,
          assigneePositionId: SEAT_AGENT,
          holderUserId: OTHER,
        }),
        // Vacant seat -> included
        row({
          taskId: taskId(4),
          ownerUserId: ME,
          assigneePositionId: SEAT_VACANT,
          holderUserId: null,
          holderAgentId: null,
        }),
        // Agent-held seat -> NOT vacant
        row({
          taskId: taskId(5),
          ownerUserId: ME,
          assigneePositionId: SEAT_AGENT,
          holderUserId: null,
          holderAgentId: AGENT,
        }),
        // Unassigned solo-owner task (assignee_position_id IS NULL) -> NOT vacant
        row({
          taskId: taskId(6),
          ownerUserId: ME,
          assigneePositionId: null,
          holderUserId: null,
          holderAgentId: null,
          positionStatus: null,
        }),
        // Closed task -> excluded
        row({
          taskId: taskId(7),
          ownerUserId: ME,
          status: 'done',
          assigneePositionId: SEAT_VACANT,
          holderUserId: null,
          holderAgentId: null,
        }),
        // Archived seat held by user -> excluded for member seat check
        row({
          taskId: taskId(8),
          ownerUserId: OTHER,
          positionStatus: 'archived',
          due: lateOther,
        }),
        // Archived unheld seat -> NOT a vacant seat
        row({
          taskId: taskId(9),
          ownerUserId: ME,
          assigneePositionId: SEAT_VACANT,
          holderUserId: null,
          holderAgentId: null,
          positionStatus: 'archived',
        }),
      ],
      { userId: ME, role: 'member', now: NOW },
    );

    expect(items.map((i) => `${i.id}:${i.title.key}`)).toEqual([
      `overdue:${taskId(1)}:projects.ownerTaskOverdueDays`,
      `waiting:${taskId(2)}:projects.waitingStuck`,
      `vacant:${taskId(4)}:projects.vacantSeat`,
    ]);
    expect(items.find((i) => i.id === `waiting:${taskId(2)}`)?.title.params).toEqual({ days: 3 });
  });

  it('falls back to org owners when project owner_user_id is null and returns [] for viewers', () => {
    const late = new Date(NOW.getTime() - 2 * 86_400_000);
    const waiting3Days = new Date(NOW.getTime() - 3 * 86_400_000);
    const orphanedRows = [
      row({
        taskId: taskId(1),
        ownerUserId: null,
        assigneePositionId: SEAT_AGENT,
        holderUserId: OTHER,
        due: late,
      }),
      row({
        taskId: taskId(2),
        ownerUserId: null,
        status: 'waiting',
        updatedAt: waiting3Days,
        assigneePositionId: SEAT_AGENT,
        holderUserId: OTHER,
      }),
      row({
        taskId: taskId(3),
        ownerUserId: null,
        assigneePositionId: SEAT_VACANT,
        holderUserId: null,
        holderAgentId: null,
      }),
    ];

    expect(projectsTodayItemsOf(orphanedRows, { userId: ME, role: 'owner', now: NOW }).map((i) => i.id)).toEqual([
      `overdue:${taskId(1)}`,
      `waiting:${taskId(2)}`,
      `vacant:${taskId(3)}`,
    ]);
    expect(projectsTodayItemsOf(orphanedRows, { userId: ME, role: 'admin', now: NOW })).toEqual([]);
    expect(projectsTodayItemsOf(orphanedRows, { userId: ME, role: 'member', now: NOW })).toEqual([]);

    // Even if a demoted viewer still owns a project or holds a seat, projects.today emits nothing actionable.
    const viewerRows = [
      row({ taskId: taskId(4), ownerUserId: ME, due: late }),
      row({ taskId: taskId(5), ownerUserId: ME, status: 'waiting', updatedAt: waiting3Days }),
    ];
    expect(projectsTodayItemsOf(viewerRows, { userId: ME, role: 'viewer', now: NOW })).toEqual([]);
  });

  it('emits at most one highest-urgency item per task and caps at TODAY_ITEMS_MAX with exact task count in projects.more', () => {
    const late = new Date(NOW.getTime() - 2 * 86_400_000);
    const waiting4Days = new Date(NOW.getTime() - 4 * 86_400_000);
    const dueTonightVn = new Date('2026-11-10T16:30:00.000Z'); // 23:30+07:00

    // A single task meeting all flag conditions yields one item (overdue > waiting > vacant > dueToday).
    const multiFlagItems = projectsTodayItemsOf(
      [
        row({
          taskId: taskId(1),
          ownerUserId: ME,
          status: 'waiting',
          due: late,
          updatedAt: waiting4Days,
          assigneePositionId: SEAT_VACANT,
          holderUserId: null,
          holderAgentId: null,
        }),
        row({
          taskId: taskId(2),
          ownerUserId: ME,
          status: 'waiting',
          due: dueTonightVn,
          updatedAt: waiting4Days,
          assigneePositionId: SEAT_VACANT,
          holderUserId: null,
          holderAgentId: null,
        }),
        // Duplicate taskId across two projects emits once.
        row({ taskId: taskId(3), projectId: '0190c4a1-0000-7000-8000-000000000101', ownerUserId: ME, due: late }),
        row({ taskId: taskId(3), projectId: '0190c4a1-0000-7000-8000-000000000102', ownerUserId: ME, due: late }),
      ],
      { userId: ME, role: 'member', now: NOW },
    );
    expect(multiFlagItems.map((i) => i.id)).toEqual([
      `overdue:${taskId(1)}`,
      `overdue:${taskId(3)}`,
      `waiting:${taskId(2)}`,
    ]);

    // 100 multi-flag tasks must stay 100 items without overflowing into a spurious projects.more row.
    const hundredMultiFlag = Array.from({ length: 100 }, (_, idx) =>
      row({
        taskId: taskId(idx + 1),
        ownerUserId: ME,
        status: 'waiting',
        due: new Date(NOW.getTime() - (idx + 1) * 3_600_000),
        updatedAt: waiting4Days,
        assigneePositionId: SEAT_VACANT,
        holderUserId: null,
        holderAgentId: null,
      }),
    );
    expect(projectsTodayItemsOf(hundredMultiFlag, { userId: ME, role: 'member', now: NOW })).toHaveLength(100);

    // TODAY_ITEMS_MAX + 5 multi-flag tasks still report exactly 6 remaining tasks in projects.more.
    const overflowRows = Array.from({ length: TODAY_ITEMS_MAX + 5 }, (_, idx) =>
      row({
        taskId: taskId(idx + 1),
        ownerUserId: ME,
        status: 'waiting',
        due: new Date(NOW.getTime() - (idx + 1) * 3_600_000),
        updatedAt: waiting4Days,
        assigneePositionId: SEAT_VACANT,
        holderUserId: null,
        holderAgentId: null,
      }),
    );

    const items = projectsTodayItemsOf(overflowRows, { userId: ME, role: 'member', now: NOW });
    expect(items).toHaveLength(TODAY_ITEMS_MAX);
    expect(items.at(-1)).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'more',
      title: { key: 'projects.more', params: { count: 6 } },
      count: 6,
      severity: 'warn',
      href: '/projects',
    });
    expect(zTodayItems.safeParse(items).success).toBe(true);

    // When SQL caps candidate rows at 500 out of 600 matching tasks, totalCount drives the true remaining count (600 - 199 = 401).
    const cappedItems = projectsTodayItemsOf(overflowRows, {
      userId: ME,
      role: 'member',
      now: NOW,
      totalCount: 600,
    });
    expect(cappedItems).toHaveLength(TODAY_ITEMS_MAX);
    expect(cappedItems.at(-1)).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'more',
      title: { key: 'projects.more', params: { count: 600 - (TODAY_ITEMS_MAX - 1) } },
      count: 600 - (TODAY_ITEMS_MAX - 1),
      severity: 'warn',
      href: '/projects',
    });
  });

  it('surfaces open bottleneck blockers sorted by descending blockedCount after overdue (#2601)', () => {
    const overdueDue = new Date(NOW.getTime() - 86_400_000);
    const items = projectsTodayItemsOf(
      [
        row({ taskId: taskId(1), status: 'in_progress', blockedCount: 1 }),
        row({ taskId: taskId(2), status: 'todo', blockedCount: 4 }),
        row({ taskId: taskId(3), status: 'todo', due: overdueDue }),
      ],
      { userId: ME, role: 'member', now: NOW },
    );
    expect(items.map((i) => i.id)).toEqual([
      `overdue:${taskId(3)}`,
      `bottleneck:${taskId(2)}`,
      `bottleneck:${taskId(1)}`,
    ]);
    expect(items[1]).toMatchObject({
      kind: 'flag',
      app: 'projects',
      id: `bottleneck:${taskId(2)}`,
      title: { key: 'projects.blockingTasks', params: { count: 4 } },
      severity: 'warn',
    });
  });

  it('emits manager-only overdue expense missing-voucher and unbilled pass-through alerts (#10298)', () => {
    expect(EXPENSE_MISSING_VOUCHER_STALE_DAYS).toBe(7);
    const PROJECT_2 = '0190c4a1-0000-7000-8000-000000000102';
    const expRow = (over: Partial<ProjectTodayExpenseRow> = {}): ProjectTodayExpenseRow => ({
      expenseId: taskId(500),
      projectId: PROJECT_ID,
      ownerUserId: ME,
      amount: '1500000.0000',
      currency: 'VND',
      billable: true,
      billedAt: null,
      incurredOn: '2026-11-03', // exactly 7 days before NOW (2026-11-10 VN)
      voucherHandoffStatus: 'none',
      financeVoucherProposalId: null,
      financeInvoiceDraftId: null,
      ...over,
    });

    // Single project, single currency, Finance ON -> both alerts link to /projects/:id?view=time with decimal.js total
    const singleItems = projectsTodayItemsOf([], {
      userId: ME,
      role: 'member', // project owner (ownerUserId === ME)
      now: NOW,
      financeActive: true,
      expenseRows: [
        expRow({ expenseId: taskId(501), amount: '1500000.5000', billable: true }),
        expRow({ expenseId: taskId(502), amount: '500000.2500', billable: false }),
        // 6 days old (2026-11-04) -> NOT stale yet
        expRow({ expenseId: taskId(503), incurredOn: '2026-11-04', amount: '9000000.0000', billable: true }),
        // Already proposed -> excluded from missingVoucher, still counted in unbilledPassthrough
        expRow({
          expenseId: taskId(504),
          amount: '250000.0000',
          billable: true,
          voucherHandoffStatus: 'proposed',
          financeVoucherProposalId: taskId(901),
        }),
        // Already billed -> excluded from unbilledPassthrough, still missing voucher
        expRow({
          expenseId: taskId(505),
          amount: '100000.0000',
          billable: true,
          billedAt: '2026-11-05T00:00:00.000Z',
        }),
      ],
    });

    expect(zTodayItems.safeParse(singleItems).success).toBe(true);
    const missingVoucher = singleItems.find((i) => i.id === 'expenses-missing-voucher');
    const unbilledPassthrough = singleItems.find((i) => i.id === 'expenses-unbilled-passthrough');
    expect(missingVoucher).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'expenses-missing-voucher',
      title: { key: 'projects.expensesMissingVoucher', params: { count: 3 } },
      count: 3,
      severity: 'warn',
      amount: '2100000.75',
      currency: 'VND',
      href: `/projects/${PROJECT_ID}?view=time`,
    });
    expect(unbilledPassthrough).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'expenses-unbilled-passthrough',
      title: { key: 'projects.expensesUnbilledPassthrough', params: { count: 2 } },
      count: 2,
      severity: 'warn',
      amount: '1750000.50',
      currency: 'VND',
      href: `/projects/${PROJECT_ID}?view=time`,
    });

    // Finance OFF -> missingVoucher suppressed, unbilledPassthrough remains active
    const financeOffItems = projectsTodayItemsOf([], {
      userId: ME,
      role: 'owner',
      now: NOW,
      financeActive: false,
      expenseRows: [expRow({ expenseId: taskId(501), billable: true })],
    });
    expect(financeOffItems.find((i) => i.id === 'expenses-missing-voucher')).toBeUndefined();
    expect(financeOffItems.find((i) => i.id === 'expenses-unbilled-passthrough')).toMatchObject({
      count: 1,
      amount: '1500000.00',
      currency: 'VND',
      href: `/projects/${PROJECT_ID}?view=time`,
    });

    // Multi-project + multi-currency -> omits amount/currency and links to /projects?view=portfolio
    const multiItems = projectsTodayItemsOf([], {
      userId: ME,
      role: 'admin',
      now: NOW,
      financeActive: true,
      expenseRows: [
        expRow({ expenseId: taskId(501), projectId: PROJECT_ID, currency: 'VND', amount: '1000000.0000' }),
        expRow({ expenseId: taskId(502), projectId: PROJECT_2, currency: 'USD', amount: '100.0000' }),
      ],
    });
    const multiMissing = multiItems.find((i) => i.id === 'expenses-missing-voucher');
    expect(multiMissing).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'expenses-missing-voucher',
      title: { key: 'projects.expensesMissingVoucher', params: { count: 2 } },
      count: 2,
      severity: 'warn',
      href: '/projects?view=portfolio',
    });
    expect(multiMissing?.amount).toBeUndefined();
    expect(multiMissing?.currency).toBeUndefined();

    // Ordinary non-managing member and viewer receive ZERO expense alerts
    const nonManagerMemberItems = projectsTodayItemsOf([], {
      userId: OTHER,
      role: 'member',
      now: NOW,
      financeActive: true,
      expenseRows: [expRow({ ownerUserId: ME })],
    });
    expect(nonManagerMemberItems).toEqual([]);

    const viewerItems = projectsTodayItemsOf([], {
      userId: ME,
      role: 'viewer',
      now: NOW,
      financeActive: true,
      expenseRows: [expRow({ ownerUserId: ME })],
    });
    expect(viewerItems).toEqual([]);
  });

  it('emits PII-free overdue client portal document request alerts with role and creator scoping (#10331)', () => {
    const PROJECT_2 = '0190c4a1-0000-7000-8000-000000000102';
    const docRow = (over: Partial<ProjectTodayPortalDocRequestRow> = {}): ProjectTodayPortalDocRequestRow => ({
      requestId: taskId(700),
      projectId: PROJECT_ID,
      ownerUserId: ME,
      linkCreatedBy: OTHER,
      status: 'requested',
      dueOn: '2026-11-09', // strictly before NOW (2026-11-10 VN)
      ...over,
    });

    // Single project -> links to /projects/:id?view=portal, excludes dueOn === todayVn, deduplicates requestId
    const singleItems = projectsTodayItemsOf([], {
      userId: ME,
      role: 'member',
      now: NOW,
      portalDocRequestRows: [
        docRow({ requestId: taskId(701), status: 'requested', dueOn: '2026-11-08' }),
        docRow({ requestId: taskId(701), status: 'requested', dueOn: '2026-11-08' }),
        docRow({ requestId: taskId(702), status: 'reupload_requested', dueOn: '2026-11-09' }),
        docRow({ requestId: taskId(703), status: 'requested', dueOn: '2026-11-10' }), // due today -> NOT overdue
        docRow({ requestId: taskId(704), status: 'requested', dueOn: '2026-11-12' }), // future -> NOT overdue
      ],
    });
    expect(zTodayItems.safeParse(singleItems).success).toBe(true);
    expect(singleItems).toEqual([
      {
        kind: 'flag',
        app: 'projects',
        id: 'portal-doc-requests-overdue',
        title: { key: 'projects.portalDocRequestsOverdue', params: { count: 2 } },
        count: 2,
        severity: 'warn',
        href: `/projects/${PROJECT_ID}?view=portal`,
      },
    ]);

    // Link creator (non-owner member) sees alerts for links they created, not unrelated projects
    const linkCreatorItems = projectsTodayItemsOf([], {
      userId: OTHER,
      role: 'member',
      now: NOW,
      portalDocRequestRows: [
        docRow({ requestId: taskId(705), ownerUserId: ME, linkCreatedBy: OTHER }),
        docRow({ requestId: taskId(706), projectId: PROJECT_2, ownerUserId: ME, linkCreatedBy: ME }),
      ],
    });
    expect(linkCreatorItems).toEqual([
      {
        kind: 'flag',
        app: 'projects',
        id: 'portal-doc-requests-overdue',
        title: { key: 'projects.portalDocRequestsOverdue', params: { count: 1 } },
        count: 1,
        severity: 'warn',
        href: `/projects/${PROJECT_ID}?view=portal`,
      },
    ]);

    // Multi-project visible to admin -> links to /projects?view=portfolio
    const adminMultiItems = projectsTodayItemsOf([], {
      userId: AGENT,
      role: 'admin',
      now: NOW,
      portalDocRequestRows: [
        docRow({ requestId: taskId(707), projectId: PROJECT_ID }),
        docRow({ requestId: taskId(708), projectId: PROJECT_2, status: 'reupload_requested' }),
      ],
    });
    expect(adminMultiItems).toEqual([
      {
        kind: 'flag',
        app: 'projects',
        id: 'portal-doc-requests-overdue',
        title: { key: 'projects.portalDocRequestsOverdue', params: { count: 2 } },
        count: 2,
        severity: 'warn',
        href: '/projects?view=portfolio',
      },
    ]);

    // Unrelated member and viewer receive ZERO alerts
    const unrelatedMemberItems = projectsTodayItemsOf([], {
      userId: AGENT,
      role: 'member',
      now: NOW,
      portalDocRequestRows: [docRow({ ownerUserId: ME, linkCreatedBy: OTHER })],
    });
    expect(unrelatedMemberItems).toEqual([]);

    const viewerDocItems = projectsTodayItemsOf([], {
      userId: ME,
      role: 'viewer',
      now: NOW,
      portalDocRequestRows: [docRow({ ownerUserId: ME, linkCreatedBy: ME })],
    });
    expect(viewerDocItems).toEqual([]);
  });

  it('emits PII-free timesheet draft, pending approval, and stale unbilled time alerts with role scoping (#10494)', () => {
    expect(TIMESHEET_PENDING_APPROVAL_STALE_DAYS).toBe(3);
    expect(TIME_UNBILLED_STALE_DAYS).toBe(7);

    // NOW = 2026-11-10 10:00+07:00 (Tuesday); current VN week starts 2026-11-09 00:00+07:00 = 2026-11-08T17:00:00.000Z.
    const PROJECT_2 = '0190c4a1-0000-7000-8000-000000000102';
    const priorWeekStart = new Date('2026-11-06T02:00:00.000Z'); // Friday prior VN week
    const thisWeekStart = new Date('2026-11-09T02:00:00.000Z'); // Monday current VN week
    const submittedOver3d = new Date(NOW.getTime() - 3 * 86_400_000 - 60_000);
    const submittedUnder3d = new Date(NOW.getTime() - 3 * 86_400_000 + 60_000);
    const approvedOver7d = new Date(NOW.getTime() - 7 * 86_400_000 - 60_000);
    const approvedUnder7d = new Date(NOW.getTime() - 7 * 86_400_000 + 60_000);

    const tsRow = (over: Partial<ProjectTodayTimesheetRow> = {}): ProjectTodayTimesheetRow => ({
      entryId: taskId(800),
      projectId: PROJECT_ID,
      ownerUserId: ME,
      userId: OTHER,
      approvalStatus: 'draft',
      startedAt: priorWeekStart,
      submittedAt: null,
      approvedAt: null,
      billable: true,
      billedAt: null,
      financeDraftId: null,
      durationMinutes: 120,
      hourlyRate: '500000.0000',
      currency: 'VND',
      ...over,
    });

    // Manager who also has own prior-week draft sees all 3 alerts on single project -> /projects/:id?view=time
    const managerItems = projectsTodayItemsOf([], {
      userId: ME,
      role: 'owner',
      now: NOW,
      timesheetRows: [
        // Own prior-week draft (counted) + duplicate entryId (deduped)
        tsRow({ entryId: taskId(801), userId: ME, approvalStatus: 'draft', startedAt: priorWeekStart }),
        tsRow({ entryId: taskId(801), userId: ME, approvalStatus: 'draft', startedAt: priorWeekStart }),
        // Own current-week draft -> NOT counted
        tsRow({ entryId: taskId(802), userId: ME, approvalStatus: 'draft', startedAt: thisWeekStart }),
        // Another user's prior-week draft -> NOT counted for ME's personal draft alert
        tsRow({ entryId: taskId(803), userId: OTHER, approvalStatus: 'draft', startedAt: priorWeekStart }),
        // Submitted > 3d (counted) vs < 3d (not counted)
        tsRow({ entryId: taskId(804), approvalStatus: 'submitted', submittedAt: submittedOver3d }),
        tsRow({ entryId: taskId(805), approvalStatus: 'submitted', submittedAt: submittedUnder3d }),
        // Approved billable unbilled > 7d (counted: 120m * 500000/h = 1,000,000 + 90m * 600000/h = 900,000 => 1,900,000.00 VND)
        tsRow({
          entryId: taskId(806),
          approvalStatus: 'approved',
          approvedAt: approvedOver7d,
          durationMinutes: 120,
          hourlyRate: '500000.0000',
        }),
        tsRow({
          entryId: taskId(807),
          approvalStatus: 'approved',
          approvedAt: approvedOver7d,
          durationMinutes: 90,
          hourlyRate: '600000.0000',
        }),
        // Approved < 7d -> NOT counted
        tsRow({ entryId: taskId(808), approvalStatus: 'approved', approvedAt: approvedUnder7d }),
        // Approved non-billable -> NOT counted
        tsRow({ entryId: taskId(809), approvalStatus: 'approved', approvedAt: approvedOver7d, billable: false }),
        // Approved already billed / linked to finance draft -> NOT counted
        tsRow({
          entryId: taskId(810),
          approvalStatus: 'approved',
          approvedAt: approvedOver7d,
          billedAt: NOW,
          financeDraftId: taskId(950),
        }),
      ],
    });

    expect(zTodayItems.safeParse(managerItems).success).toBe(true);
    expect(managerItems.find((i) => i.id === 'timesheet-unsubmitted-drafts')).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'timesheet-unsubmitted-drafts',
      title: { key: 'projects.timesheetUnsubmittedDrafts', params: { count: 1 } },
      count: 1,
      severity: 'warn',
      href: `/projects/${PROJECT_ID}?view=time`,
    });
    expect(managerItems.find((i) => i.id === 'timesheet-pending-approval')).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'timesheet-pending-approval',
      title: { key: 'projects.timesheetPendingApproval', params: { count: 1 } },
      count: 1,
      severity: 'warn',
      href: `/projects/${PROJECT_ID}?view=time`,
    });
    expect(managerItems.find((i) => i.id === 'time-unbilled-stale')).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'time-unbilled-stale',
      title: { key: 'projects.timeUnbilledStale', params: { count: 2 } },
      count: 2,
      severity: 'warn',
      amount: '1900000.00',
      currency: 'VND',
      href: `/projects/${PROJECT_ID}?view=time`,
    });

    // Multi-project + mixed currency omits amount/currency and links to /projects?view=portfolio
    const multiItems = projectsTodayItemsOf([], {
      userId: ME,
      role: 'admin',
      now: NOW,
      timesheetRows: [
        tsRow({
          entryId: taskId(811),
          projectId: PROJECT_ID,
          approvalStatus: 'approved',
          approvedAt: approvedOver7d,
          currency: 'VND',
          hourlyRate: '500000.0000',
        }),
        tsRow({
          entryId: taskId(812),
          projectId: PROJECT_2,
          approvalStatus: 'approved',
          approvedAt: approvedOver7d,
          currency: 'USD',
          hourlyRate: '80.0000',
        }),
      ],
    });
    const multiUnbilled = multiItems.find((i) => i.id === 'time-unbilled-stale');
    expect(multiUnbilled).toEqual({
      kind: 'flag',
      app: 'projects',
      id: 'time-unbilled-stale',
      title: { key: 'projects.timeUnbilledStale', params: { count: 2 } },
      count: 2,
      severity: 'warn',
      href: '/projects?view=portfolio',
    });
    expect(multiUnbilled?.amount).toBeUndefined();
    expect(multiUnbilled?.currency).toBeUndefined();

    // Non-managing member sees ONLY own unsubmitted drafts, NEVER manager approval/unbilled alerts
    const memberItems = projectsTodayItemsOf([], {
      userId: OTHER,
      role: 'member',
      now: NOW,
      timesheetRows: [
        tsRow({ entryId: taskId(820), ownerUserId: ME, userId: OTHER, approvalStatus: 'draft', startedAt: priorWeekStart }),
        tsRow({ entryId: taskId(821), ownerUserId: ME, userId: OTHER, approvalStatus: 'submitted', submittedAt: submittedOver3d }),
        tsRow({ entryId: taskId(822), ownerUserId: ME, userId: OTHER, approvalStatus: 'approved', approvedAt: approvedOver7d }),
      ],
    });
    expect(memberItems.map((i) => i.id)).toEqual(['timesheet-unsubmitted-drafts']);

    // Viewer receives ZERO timesheet alerts
    const viewerTsItems = projectsTodayItemsOf([], {
      userId: ME,
      role: 'viewer',
      now: NOW,
      timesheetRows: [
        tsRow({ entryId: taskId(830), userId: ME, approvalStatus: 'draft', startedAt: priorWeekStart }),
        tsRow({ entryId: taskId(831), approvalStatus: 'approved', approvedAt: approvedOver7d }),
      ],
    });
    expect(viewerTsItems).toEqual([]);
  });

  it('emits manager-only projects.changeOrdersPendingClient alert for sent change orders older than 3 days (Wave 33B Slice 2, #10493)', () => {
    const DAY_MS = 86_400_000;
    const staleDate = new Date(NOW.getTime() - (CHANGE_ORDER_PENDING_CLIENT_STALE_DAYS * DAY_MS + 60_000)).toISOString();
    const exactBoundaryDate = new Date(NOW.getTime() - CHANGE_ORDER_PENDING_CLIENT_STALE_DAYS * DAY_MS).toISOString();
    const recentDate = new Date(NOW.getTime() - 2 * DAY_MS).toISOString();

    const coRow = (over: Partial<ProjectTodayChangeOrderRow> = {}): ProjectTodayChangeOrderRow => ({
      changeOrderId: taskId(801),
      projectId: PROJECT_ID,
      ownerUserId: ME,
      status: 'sent',
      updatedAt: staleDate,
      ...over,
    });

    // Single project -> links to /projects/:id?view=time, ignores <= 3d boundary and deduplicates changeOrderId
    const singleItems = projectsTodayItemsOf([], {
      userId: ME,
      role: 'member',
      now: NOW,
      changeOrderRows: [
        coRow({ changeOrderId: taskId(801), updatedAt: staleDate }),
        coRow({ changeOrderId: taskId(801), updatedAt: staleDate }),
        coRow({ changeOrderId: taskId(802), updatedAt: exactBoundaryDate }),
        coRow({ changeOrderId: taskId(803), updatedAt: recentDate }),
      ],
    });
    expect(zTodayItems.safeParse(singleItems).success).toBe(true);
    expect(singleItems).toEqual([
      {
        kind: 'flag',
        app: 'projects',
        id: 'change-orders-pending-client',
        title: { key: 'projects.changeOrdersPendingClient', params: { count: 1 } },
        count: 1,
        severity: 'warn',
        href: `/projects/${PROJECT_ID}?view=time`,
      },
    ]);

    // Multi-project visible to admin -> links to /projects?view=portfolio
    const adminMultiItems = projectsTodayItemsOf([], {
      userId: AGENT,
      role: 'admin',
      now: NOW,
      changeOrderRows: [
        coRow({ changeOrderId: taskId(804), projectId: PROJECT_ID, ownerUserId: ME }),
        coRow({ changeOrderId: taskId(805), projectId: PROJECT_2, ownerUserId: OTHER }),
      ],
    });
    expect(zTodayItems.safeParse(adminMultiItems).success).toBe(true);
    expect(adminMultiItems).toEqual([
      {
        kind: 'flag',
        app: 'projects',
        id: 'change-orders-pending-client',
        title: { key: 'projects.changeOrdersPendingClient', params: { count: 2 } },
        count: 2,
        severity: 'warn',
        href: '/projects?view=portfolio',
      },
    ]);

    // Non-owning member and viewer receive ZERO alerts
    const ordinaryMemberItems = projectsTodayItemsOf([], {
      userId: OTHER,
      role: 'member',
      now: NOW,
      changeOrderRows: [coRow({ changeOrderId: taskId(806), ownerUserId: ME })],
    });
    expect(ordinaryMemberItems).toEqual([]);

    const viewerItems = projectsTodayItemsOf([], {
      userId: ME,
      role: 'viewer',
      now: NOW,
      changeOrderRows: [coRow({ changeOrderId: taskId(807), ownerUserId: ME })],
    });
    expect(viewerItems).toEqual([]);
  });

  it('exports MANAGER_ONLY_PROJECT_TODAY_KEYS and emits manager-only projects.marginThin without duplicating marginNegative (Wave 34B S2, #10648)', () => {
    expect(MANAGER_ONLY_PROJECT_TODAY_KEYS.has('projects.marginThin')).toBe(true);
    expect(MANAGER_ONLY_PROJECT_TODAY_KEYS.has('projects.marginNegative')).toBe(true);
    expect(MANAGER_ONLY_PROJECT_TODAY_KEYS.has('projects.taskOverdueDays')).toBe(false);

    const profRow = (over: Partial<ProjectTodayProfitabilityRow> = {}): ProjectTodayProfitabilityRow => ({
      projectId: PROJECT_ID,
      ownerUserId: ME,
      marginHealth: 'thin',
      recognizedRevenueAmount: '10000000.0000',
      ...over,
    });
    const budgetRow = (over: Partial<ProjectTodayBudgetRow> = {}): ProjectTodayBudgetRow => ({
      projectId: PROJECT_ID,
      ownerUserId: ME,
      billingMode: 'fixed_fee',
      budgetAmount: '10000000',
      budgetCurrency: 'VND',
      budgetHours: null,
      billableMinutes: 0,
      spentAmount: '0',
      defaultHourlyCostRate: '500000',
      laborMinutesTotal: 1020,
      laborCostAmount: '8500000.0000',
      expenseTotalAmount: '0',
      expenseCount: 0,
      hasExplicitCostRate: false,
      ...over,
    });

    // Deduplicates thin margin from both profitability and budget rows into count=1 with href /projects?view=profitability.
    const thinOwnerItems = projectsTodayItemsOf([], {
      userId: ME,
      role: 'member',
      now: NOW,
      budgetRows: [budgetRow()],
      profitabilityRows: [profRow()],
    });
    expect(zTodayItems.safeParse(thinOwnerItems).success).toBe(true);
    expect(thinOwnerItems).toContainEqual({
      kind: 'flag',
      app: 'projects',
      id: 'margin-thin',
      title: { key: 'projects.marginThin', params: { count: 1 } },
      count: 1,
      severity: 'warn',
      href: '/projects?view=profitability',
    });

    // Never emits projects.marginThin for a project already emitting projects.marginNegative.
    const negativeOnlyItems = projectsTodayItemsOf([], {
      userId: ME,
      role: 'owner',
      now: NOW,
      budgetRows: [
        budgetRow({
          projectId: PROJECT_ID,
          laborCostAmount: '12000000.0000',
        }),
      ],
      profitabilityRows: [profRow({ projectId: PROJECT_ID, marginHealth: 'thin' })],
    });
    expect(negativeOnlyItems.some((item) => item.title.key === 'projects.marginNegative')).toBe(true);
    expect(negativeOnlyItems.some((item) => item.title.key === 'projects.marginThin')).toBe(false);

    // Multi-project admin sees aggregated count=2; ordinary non-managing member and viewer see zero.
    const adminMultiItems = projectsTodayItemsOf([], {
      userId: AGENT,
      role: 'admin',
      now: NOW,
      profitabilityRows: [
        profRow({ projectId: PROJECT_ID, ownerUserId: ME, marginHealth: 'thin' }),
        profRow({ projectId: PROJECT_2, ownerUserId: OTHER, marginHealth: 'thin' }),
      ],
    });
    expect(adminMultiItems).toEqual([
      {
        kind: 'flag',
        app: 'projects',
        id: 'margin-thin',
        title: { key: 'projects.marginThin', params: { count: 2 } },
        count: 2,
        severity: 'warn',
        href: '/projects?view=profitability',
      },
    ]);

    const ordinaryMemberItems = projectsTodayItemsOf([], {
      userId: OTHER,
      role: 'member',
      now: NOW,
      profitabilityRows: [profRow({ projectId: PROJECT_ID, ownerUserId: ME, marginHealth: 'thin' })],
    });
    expect(ordinaryMemberItems).toEqual([]);

    const viewerThinItems = projectsTodayItemsOf([], {
      userId: ME,
      role: 'viewer',
      now: NOW,
      profitabilityRows: [profRow({ projectId: PROJECT_ID, ownerUserId: ME, marginHealth: 'thin' })],
    });
    expect(viewerThinItems).toEqual([]);
  });

  it('emits manager-only projects.esignUnsignedOverdue alert for sent/in_progress envelopes older than 3 days (Wave 34A Slice 2, #10676)', () => {
    expect(MANAGER_ONLY_PROJECT_TODAY_KEYS.has('projects.esignUnsignedOverdue')).toBe(true);
    const DAY_MS = 86_400_000;
    expect(ESIGN_UNSIGNED_OVERDUE_DAYS).toBe(3);
    const staleDate = new Date(NOW.getTime() - (ESIGN_UNSIGNED_OVERDUE_DAYS * DAY_MS + 60_000)).toISOString();
    const exactBoundaryDate = new Date(NOW.getTime() - ESIGN_UNSIGNED_OVERDUE_DAYS * DAY_MS).toISOString();
    const recentDate = new Date(NOW.getTime() - 2 * DAY_MS).toISOString();

    const esRow = (over: Partial<ProjectTodayEsignRow> = {}): ProjectTodayEsignRow => ({
      envelopeId: taskId(901),
      projectId: PROJECT_ID,
      ownerUserId: ME,
      status: 'sent',
      sentAt: staleDate,
      updatedAt: recentDate,
      ...over,
    });

    // Single project -> links to /projects/:id, uses sentAt (falls back to updatedAt), ignores <= 3d boundary, deduplicates envelopeId
    const singleItems = projectsTodayItemsOf([], {
      userId: ME,
      role: 'member',
      now: NOW,
      esignUnsignedRows: [
        esRow({ envelopeId: taskId(901), status: 'sent', sentAt: staleDate }),
        esRow({ envelopeId: taskId(901), status: 'sent', sentAt: staleDate }),
        esRow({ envelopeId: taskId(902), status: 'in_progress', sentAt: null, updatedAt: staleDate }),
        esRow({ envelopeId: taskId(903), status: 'sent', sentAt: exactBoundaryDate }),
        esRow({ envelopeId: taskId(904), status: 'in_progress', sentAt: recentDate }),
      ],
    });
    expect(zTodayItems.safeParse(singleItems).success).toBe(true);
    expect(singleItems).toEqual([
      {
        kind: 'flag',
        app: 'projects',
        id: 'esign-unsigned-overdue',
        title: { key: 'projects.esignUnsignedOverdue', params: { count: 2 } },
        count: 2,
        severity: 'warn',
        href: `/projects/${PROJECT_ID}`,
      },
    ]);

    // Multi-project visible to admin -> links to /projects?view=portfolio with strictly numeric params
    const adminMultiItems = projectsTodayItemsOf([], {
      userId: AGENT,
      role: 'admin',
      now: NOW,
      esignUnsignedRows: [
        esRow({ envelopeId: taskId(905), projectId: PROJECT_ID, ownerUserId: ME }),
        esRow({ envelopeId: taskId(906), projectId: PROJECT_2, ownerUserId: OTHER, status: 'in_progress' }),
      ],
    });
    expect(zTodayItems.safeParse(adminMultiItems).success).toBe(true);
    expect(adminMultiItems).toEqual([
      {
        kind: 'flag',
        app: 'projects',
        id: 'esign-unsigned-overdue',
        title: { key: 'projects.esignUnsignedOverdue', params: { count: 2 } },
        count: 2,
        severity: 'warn',
        href: '/projects?view=portfolio',
      },
    ]);

    // Non-owning member and viewer receive ZERO alerts
    const ordinaryMemberItems = projectsTodayItemsOf([], {
      userId: OTHER,
      role: 'member',
      now: NOW,
      esignUnsignedRows: [esRow({ envelopeId: taskId(907), ownerUserId: ME })],
    });
    expect(ordinaryMemberItems).toEqual([]);

    const viewerItems = projectsTodayItemsOf([], {
      userId: ME,
      role: 'viewer',
      now: NOW,
      esignUnsignedRows: [esRow({ envelopeId: taskId(908), ownerUserId: ME })],
    });
    expect(viewerItems).toEqual([]);
  });

  it('emits projects.triageReadyToNotify for owners/admins/triagers/assignees and suppresses for unrelated members and viewers (#10805)', () => {
    const triRow = (overrides: {
      triageItemId: string;
      projectId?: string;
      ownerUserId?: string | null;
      triagedBy?: string | null;
      assigneeHolderUserId?: string | null;
    }) => ({
      triageItemId: overrides.triageItemId,
      projectId: overrides.projectId ?? PROJECT_ID,
      ownerUserId: overrides.ownerUserId ?? OTHER,
      triagedBy: overrides.triagedBy ?? null,
      assigneeHolderUserId: overrides.assigneeHolderUserId ?? null,
    });

    // Member who triaged one item and was assigned another (plus duplicate id and an out-of-scope item) sees count = 2.
    const memberScoped = projectsTodayItemsOf([], {
      userId: ME,
      role: 'member',
      now: NOW,
      triageNotifyRows: [
        triRow({ triageItemId: taskId(951), triagedBy: ME }),
        triRow({ triageItemId: taskId(951), triagedBy: ME }),
        triRow({ triageItemId: taskId(952), assigneeHolderUserId: ME }),
        triRow({ triageItemId: taskId(953), ownerUserId: OTHER, triagedBy: OTHER, assigneeHolderUserId: OTHER }),
      ],
    });
    expect(zTodayItems.safeParse(memberScoped).success).toBe(true);
    expect(memberScoped).toEqual([
      {
        kind: 'flag',
        app: 'projects',
        id: 'triage-ready-to-notify',
        title: { key: 'projects.triageReadyToNotify', params: { count: 2 } },
        count: 2,
        severity: 'warn',
        href: '/projects?tab=triage&notify=pending',
      },
    ]);

    // Org admin sees all visible ready-to-notify rows.
    const adminItems = projectsTodayItemsOf([], {
      userId: AGENT,
      role: 'admin',
      now: NOW,
      triageNotifyRows: [
        triRow({ triageItemId: taskId(954), ownerUserId: OTHER }),
        triRow({ triageItemId: taskId(955), projectId: PROJECT_2, ownerUserId: ME }),
      ],
    });
    expect(adminItems).toEqual([
      {
        kind: 'flag',
        app: 'projects',
        id: 'triage-ready-to-notify',
        title: { key: 'projects.triageReadyToNotify', params: { count: 2 } },
        count: 2,
        severity: 'warn',
        href: '/projects?tab=triage&notify=pending',
      },
    ]);

    // Unrelated ordinary member and viewer receive zero alerts.
    expect(
      projectsTodayItemsOf([], {
        userId: ME,
        role: 'member',
        now: NOW,
        triageNotifyRows: [triRow({ triageItemId: taskId(956), ownerUserId: OTHER, triagedBy: OTHER })],
      }),
    ).toEqual([]);
    expect(
      projectsTodayItemsOf([], {
        userId: ME,
        role: 'viewer',
        now: NOW,
        triageNotifyRows: [triRow({ triageItemId: taskId(957), ownerUserId: ME, triagedBy: ME, assigneeHolderUserId: ME })],
      }),
    ).toEqual([]);
  });

  it('emits manager-only PII-free portalCsatRecoveryNeeded for <= 3-star needs_recovery ratings (#10870)', () => {
    expect(MANAGER_ONLY_PROJECT_TODAY_KEYS.has('projects.portalCsatRecoveryNeeded')).toBe(true);

    const csatRow = (overrides: Partial<ProjectTodayPortalCsatRow> = {}): ProjectTodayPortalCsatRow => ({
      ratingId: overrides.ratingId ?? taskId(961),
      projectId: overrides.projectId ?? PROJECT_ID,
      ownerUserId: overrides.ownerUserId === undefined ? ME : overrides.ownerUserId,
      rating: overrides.rating ?? 2,
      recoveryStatus: overrides.recoveryStatus ?? 'needs_recovery',
    });

    // Single managed project with 2 open <= 3-star ratings (plus duplicate, resolved, acknowledged, and 4-star rows excluded)
    const singleProject = projectsTodayItemsOf([], {
      userId: ME,
      role: 'member',
      now: NOW,
      portalCsatRows: [
        csatRow({ ratingId: taskId(961), rating: 1, recoveryStatus: 'needs_recovery' }),
        csatRow({ ratingId: taskId(961), rating: 1, recoveryStatus: 'needs_recovery' }),
        csatRow({ ratingId: taskId(962), rating: 3, recoveryStatus: 'needs_recovery' }),
        csatRow({ ratingId: taskId(963), rating: 2, recoveryStatus: 'acknowledged' }),
        csatRow({ ratingId: taskId(964), rating: 2, recoveryStatus: 'resolved' }),
        csatRow({ ratingId: taskId(965), rating: 4, recoveryStatus: 'none' }),
        csatRow({ ratingId: taskId(966), projectId: PROJECT_2, ownerUserId: OTHER, rating: 1, recoveryStatus: 'needs_recovery' }),
      ],
    });
    expect(zTodayItems.safeParse(singleProject).success).toBe(true);
    expect(singleProject).toEqual([
      {
        kind: 'flag',
        app: 'projects',
        id: 'portal-csat-recovery-needed',
        title: { key: 'projects.portalCsatRecoveryNeeded', params: { count: 2 } },
        count: 2,
        severity: 'warn',
        href: `/projects/${PROJECT_ID}?view=portal`,
      },
    ]);

    // Org owner/admin across multiple projects links to /projects?view=portfolio.
    const multiProject = projectsTodayItemsOf([], {
      userId: AGENT,
      role: 'admin',
      now: NOW,
      portalCsatRows: [
        csatRow({ ratingId: taskId(967), projectId: PROJECT_ID, ownerUserId: ME, rating: 2 }),
        csatRow({ ratingId: taskId(968), projectId: PROJECT_2, ownerUserId: OTHER, rating: 3 }),
      ],
    });
    expect(multiProject).toEqual([
      {
        kind: 'flag',
        app: 'projects',
        id: 'portal-csat-recovery-needed',
        title: { key: 'projects.portalCsatRecoveryNeeded', params: { count: 2 } },
        count: 2,
        severity: 'warn',
        href: '/projects?view=portfolio',
      },
    ]);

    // Non-managing member and viewer never receive portalCsatRecoveryNeeded.
    expect(
      projectsTodayItemsOf([], {
        userId: ME,
        role: 'member',
        now: NOW,
        portalCsatRows: [csatRow({ ratingId: taskId(969), ownerUserId: OTHER, rating: 1 })],
      }),
    ).toEqual([]);
    expect(
      projectsTodayItemsOf([], {
        userId: ME,
        role: 'viewer',
        now: NOW,
        portalCsatRows: [csatRow({ ratingId: taskId(970), ownerUserId: ME, rating: 1 })],
      }),
    ).toEqual([]);
  });
});
