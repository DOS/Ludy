// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33D Slice 1 (#10397): PG17 DB integration tests for Weekly Timesheet Matrix, Approval,
// Direct Finance E-Invoice Draft & Safe Unmark Recovery, and HR CTV Payout Engine:
//   - 3 runtimes: rtFull (kernel+projects+finance+hr), rtNoFinance (kernel+projects+hr), rtNoHr (kernel+projects+finance)
//   - Weekly grid: Mon-Sun VN bucketing, Monday validation (422), costRate redaction for non-managers,
//     cross-user RBAC (owner/admin vs project owner vs regular member 403), live Finance & HR handoff status
//   - Submit -> approve / reject-to-draft lifecycle (by entryIds & weekStartOn), lock guards on update/delete
//     (409 TIME_ENTRY_APPROVAL_LOCKED / TIME_ENTRY_HANDOFF_LOCKED), running timer rejection (409 TIME_ENTRY_RUNNING)
//   - Direct Finance e-invoice draft creation (VND + USD FX + 404 MODULE_OFF when Finance off),
//     legacy unmark_billed blocked on Finance-linked rows (409 TIME_ENTRY_FINANCE_DRAFT_LINKED),
//     safe wildcard-le_scope unmark_finance_draft recovery (active draft 409, restricted le_scope 409, deleted -> unmark -> rebill)
//   - HR CTV payout handoff (TT111/2013 PIT 0%/10%/20%, single-user batch 422 TIME_ENTRY_MIXED_USERS,
//     HR MANAGERS + hr.payroll.run RBAC 403 for project-owner member, 404 MODULE_OFF when HR off)
//   - Private-project visibility and multi-tenant RLS isolation.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectTimeBatchApproveResult,
  zProjectTimeBatchSubmitResult,
  zProjectTimeCreateFinanceInvoiceDraftResult,
  zProjectTimeHandoffHrContractorPayoutResult,
  zProjectTimeUnmarkFinanceDraftResult,
  zProjectTimeUnmarkHrPayoutResult,
  zProjectTimeWeeklyGridResult,
  type HrContractorPayoutSummary,
  type HrContractorWriteResult,
  type ProjectTimeBatchApproveResult,
  type ProjectTimeBatchSubmitResult,
  type ProjectTimeCreateFinanceInvoiceDraftResult,
  type ProjectTimeHandoffHrContractorPayoutResult,
  type ProjectTimeMutateResult,
  type ProjectTimeUnmarkFinanceDraftResult,
  type ProjectTimeUnmarkHrPayoutResult,
  type ProjectTimeWeeklyGridResult,
} from '@ludy/kernel-contract';
import {
  CredentialVault,
  Runtime,
  SUBJECT_WRAP_INFO,
  SubjectVault,
  parseVaultKey,
} from '@ludy/kernel-runtime';
import { financeCommands, financeManifest, financeQueries } from '@ludy/mod-finance';
import { hrCommands, hrManifest, hrQueries } from '@ludy/mod-hr';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { createSessionStatusSource } from '../src/sessions.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Wave 33D Slice 1: Weekly Timesheet Matrix, Approval, Finance Draft & HR CTV Payout Engine (#10397)', () => {
  const dbName = `ludy_test_w33d_s1_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rtFull: Runtime;
  let rtNoFinance: Runtime;
  let rtNoHr: Runtime;

  const rootKey = parseVaultKey(randomBytes(32).toString('base64'));
  const subjectVault = new SubjectVault(new CredentialVault([rootKey]).deriveKeys(SUBJECT_WRAP_INFO));

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@w33d-s1.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: `Person ${tag}`,
    });
    return { userId, email };
  }

  async function inviteAndJoin(
    orgId: string,
    ownerId: string,
    user: { email: string; userId: string },
    role: 'admin' | 'member' | 'viewer',
  ) {
    const inv = await rtFull.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: user.email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rtFull.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(user.userId) },
    );
  }

  const execFull = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rtFull.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const queryFull = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rtFull.query<T>(name, input, { actor: asUser(userId), orgId });

  const execNoFinance = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rtNoFinance.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const queryNoFinance = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rtNoFinance.query<T>(name, input, { actor: asUser(userId), orgId });

  const execNoHr = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rtNoHr.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const queryNoHr = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rtNoHr.query<T>(name, input, { actor: asUser(userId), orgId });

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 8 });
    db = createDb(pool);

    const commonOpts = {
      sessions: createSessionStatusSource('off'),
      subjectVault,
      readAuditKey: randomBytes(32),
      stepUp: 'required' as const,
    };

    const shippedFull = ['kernel', 'projects', 'finance', 'hr'] as const;
    rtFull = new Runtime(db, { manifests: TEST_MANIFESTS, ...commonOpts }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shippedFull }),
        ...projectsCommands,
        ...financeCommands,
        ...hrCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped: shippedFull, deployment: shippedFull, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
        ...financeQueries,
        ...hrQueries,
      ],
    });

    const shippedNoFinance = ['kernel', 'projects', 'hr'] as const;
    rtNoFinance = new Runtime(db, {
      manifests: TEST_MANIFESTS.filter((m) => m !== financeManifest.tables),
      ...commonOpts,
    }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shippedNoFinance }),
        ...projectsCommands,
        ...hrCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: {
            shipped: shippedNoFinance,
            deployment: shippedNoFinance,
            entitlements: async () => ['full'],
          },
        }),
        ...projectsQueries,
        ...hrQueries,
      ],
    });

    const shippedNoHr = ['kernel', 'projects', 'finance'] as const;
    rtNoHr = new Runtime(db, {
      manifests: TEST_MANIFESTS.filter((m) => m !== hrManifest.tables),
      ...commonOpts,
    }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shippedNoHr }),
        ...projectsCommands,
        ...financeCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: {
            shipped: shippedNoHr,
            deployment: shippedNoHr,
            entitlements: async () => ['full'],
          },
        }),
        ...projectsQueries,
        ...financeQueries,
      ],
    });
  }, 90_000);

  afterAll(async () => {
    await pool?.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  });

  async function seedOrg(tag: string) {
    const owner = await person(`${tag}-owner`);
    const admin = await person(`${tag}-admin`);
    const projLead = await person(`${tag}-lead`);
    const member = await person(`${tag}-member`);
    const member2 = await person(`${tag}-member2`);
    const viewer = await person(`${tag}-viewer`);

    const { orgId } = await createOrg(rtFull, asUser(owner.userId), `Org ${tag}`);
    await inviteAndJoin(orgId, owner.userId, admin, 'admin');
    await inviteAndJoin(orgId, owner.userId, projLead, 'member');
    await inviteAndJoin(orgId, owner.userId, member, 'member');
    await inviteAndJoin(orgId, owner.userId, member2, 'member');
    await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

    const clientParty = await execFull<{ partyId: string }>(orgId, owner.userId, 'kernel.party.create', {
      kind: 'organization',
      name: 'Công ty CP Khách Hàng Timesheet',
      taxCode: '0312223334',
      address: '100 Nguyễn Thị Minh Khai, Q3, TP.HCM',
      email: 'billing@client.test',
    });

    return {
      orgId,
      owner,
      admin,
      projLead,
      member,
      member2,
      viewer,
      clientPartyId: clientParty.partyId,
    };
  }

  it('runs weekly grid, submit/reject/approve lifecycle, lock guards, and RBAC cleanly', async () => {
    const env = await seedOrg('lifecycle');

    const proj = await execFull<{ projectId: string }>(env.orgId, env.owner.userId, 'projects.project.create', {
      name: 'Portal Khách Hàng',
      ownerUserId: env.projLead.userId,
      budgetCurrency: 'VND',
      defaultHourlyCostRate: '200000.0000',
      clientPartyId: env.clientPartyId,
    });
    const task = await execFull<{ taskId: string }>(env.orgId, env.owner.userId, 'projects.task.create', {
      projectId: proj.projectId,
      title: 'Xây dựng API thanh toán',
      assigneePositionId: null,
    });

    // Log 2 entries for member in week starting Mon 2026-06-01 (VN timezone +07:00)
    // Entry 1: Mon 2026-06-01 09:00+07:00 (2h = 120m), billable @ 600,000 VND/h
    const e1 = await execFull<ProjectTimeMutateResult>(env.orgId, env.member.userId, 'projects.time.log', {
      projectId: proj.projectId,
      taskId: task.taskId,
      startedAt: '2026-06-01T09:00:00+07:00',
      durationMinutes: 120,
      billable: true,
      hourlyRate: '600000.00',
      note: 'API design',
    });
    expect(e1.entry.approvalStatus).toBe('draft');

    // Entry 2: Sun 2026-06-07 22:00+07:00 (1h = 60m), non-billable (also checks VN Sunday boundary!)
    const e2 = await execFull<ProjectTimeMutateResult>(env.orgId, env.member.userId, 'projects.time.log', {
      projectId: proj.projectId,
      taskId: null,
      startedAt: '2026-06-07T22:00:00+07:00',
      durationMinutes: 60,
      billable: false,
      note: 'Internal review',
    });

    // Project manager sets internal costRate on e1
    await execFull(env.orgId, env.projLead.userId, 'projects.time.update', {
      projectId: proj.projectId,
      entryId: e1.entry.id,
      costRate: '250000.0000',
    });

    // Weekly grid rejects non-Monday weekStartOn
    await expect(
      queryFull(env.orgId, env.member.userId, 'projects.time.weekly_grid', {
        weekStartOn: '2026-06-02',
      }),
    ).rejects.toMatchObject({ code: 'TIMESHEET_INVALID_WEEK_START', status: 422 });

    // Regular member viewing own grid: costRate & laborCostAmount redacted to null!
    const memberGrid = await queryFull<ProjectTimeWeeklyGridResult>(
      env.orgId,
      env.member.userId,
      'projects.time.weekly_grid',
      { weekStartOn: '2026-06-01' },
    );
    expect(() => zProjectTimeWeeklyGridResult.parse(memberGrid)).not.toThrow();
    expect(memberGrid.days).toEqual([
      '2026-06-01',
      '2026-06-02',
      '2026-06-03',
      '2026-06-04',
      '2026-06-05',
      '2026-06-06',
      '2026-06-07',
    ]);
    expect(memberGrid.rows).toHaveLength(2);
    expect(memberGrid.totals).toMatchObject({
      entryCount: 2,
      draftCount: 2,
      totalMinutes: 180,
      billableMinutes: 120,
      nonBillableMinutes: 60,
      billableAmount: '1200000.00',
      laborCostAmount: null,
    });
    for (const row of memberGrid.rows) {
      expect(row.canManageProject).toBe(false);
      expect(row.laborCostAmount).toBeNull();
      for (const cell of row.days) {
        for (const entry of cell.entries) {
          expect(entry.costRate).toBeNull();
          expect(entry.laborCostAmount).toBeNull();
        }
      }
    }

    // Cross-user RBAC: member2 cannot view member's grid (403); projLead without projectId is 403;
    // projLead WITH projectId succeeds and sees costRate/laborCostAmount!
    await expect(
      queryFull(env.orgId, env.member2.userId, 'projects.time.weekly_grid', {
        weekStartOn: '2026-06-01',
        userId: env.member.userId,
        projectId: proj.projectId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      queryFull(env.orgId, env.projLead.userId, 'projects.time.weekly_grid', {
        weekStartOn: '2026-06-01',
        userId: env.member.userId,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    const leadGrid = await queryFull<ProjectTimeWeeklyGridResult>(
      env.orgId,
      env.projLead.userId,
      'projects.time.weekly_grid',
      { weekStartOn: '2026-06-01', userId: env.member.userId, projectId: proj.projectId },
    );
    expect(leadGrid.totals.laborCostAmount).toBe('700000.0000'); // 2h*250k + 1h*200k default

    // Start a running timer in another week/same week -> submitting running timer fails 409 TIME_ENTRY_RUNNING
    const running = await execFull<{ entry: { id: string } }>(
      env.orgId,
      env.member.userId,
      'projects.time.start',
      { projectId: proj.projectId, billable: true },
    );
    await expect(
      execFull(env.orgId, env.member.userId, 'projects.time.batch_submit', {
        entryIds: [running.entry.id],
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_RUNNING', status: 409 });
    await execFull(env.orgId, env.member.userId, 'projects.time.delete', {
      projectId: proj.projectId,
      entryId: running.entry.id,
    });

    // Other user cannot submit member's entries (403)
    await expect(
      execFull(env.orgId, env.member2.userId, 'projects.time.batch_submit', {
        entryIds: [e1.entry.id],
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Archived project draft does NOT block org-wide weekStartOn submit, while explicit entryIds rejects 409 PROJECT_ARCHIVED
    const archivedProj = await execFull<{ projectId: string }>(
      env.orgId,
      env.owner.userId,
      'projects.project.create',
      { name: 'Dự án cũ sẽ lưu trữ' },
    );
    const archivedEntry = await execFull<ProjectTimeMutateResult>(
      env.orgId,
      env.member.userId,
      'projects.time.log',
      {
        projectId: archivedProj.projectId,
        startedAt: '2026-06-03T10:00:00+07:00',
        durationMinutes: 30,
        billable: false,
      },
    );
    await execFull(env.orgId, env.owner.userId, 'projects.project.archive', {
      projectId: archivedProj.projectId,
    });
    await expect(
      execFull(env.orgId, env.member.userId, 'projects.time.batch_submit', {
        entryIds: [archivedEntry.entry.id],
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_ARCHIVED', status: 409 });

    // Member submits the week via weekStartOn (skips archived project cleanly and submits e1 + e2)
    const submitted = await execFull<ProjectTimeBatchSubmitResult>(
      env.orgId,
      env.member.userId,
      'projects.time.batch_submit',
      { weekStartOn: '2026-06-01' },
    );
    expect(() => zProjectTimeBatchSubmitResult.parse(submitted)).not.toThrow();
    expect(submitted.submittedCount).toBe(2);
    expect(submitted.entryIds.sort()).toEqual([e1.entry.id, e2.entry.id].sort());

    // Lock guards: update & delete blocked while submitted (409 TIME_ENTRY_APPROVAL_LOCKED)
    await expect(
      execFull(env.orgId, env.member.userId, 'projects.time.update', {
        projectId: proj.projectId,
        entryId: e1.entry.id,
        note: 'Trying to edit after submit',
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_APPROVAL_LOCKED', status: 409 });

    await expect(
      execFull(env.orgId, env.member.userId, 'projects.time.delete', {
        projectId: proj.projectId,
        entryId: e1.entry.id,
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_APPROVAL_LOCKED', status: 409 });

    // Non-manager cannot approve (403)
    await expect(
      execFull(env.orgId, env.member.userId, 'projects.time.batch_approve', {
        entryIds: [e1.entry.id],
        decision: 'approve',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Reject requires non-empty note (422 TIME_ENTRY_REJECTION_NOTE_REQUIRED)
    await expect(
      execFull(env.orgId, env.projLead.userId, 'projects.time.batch_approve', {
        entryIds: [e2.entry.id],
        decision: 'reject_to_draft',
        note: '   ',
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_REJECTION_NOTE_REQUIRED', status: 422 });

    // Project owner rejects e2 back to draft with note -> clears submitted_at/submitted_by and unlocks edit
    const rejected = await execFull<ProjectTimeBatchApproveResult>(
      env.orgId,
      env.projLead.userId,
      'projects.time.batch_approve',
      {
        entryIds: [e2.entry.id],
        decision: 'reject_to_draft',
        note: 'Vui lòng bổ sung mô tả công việc cụ thể',
      },
    );
    expect(() => zProjectTimeBatchApproveResult.parse(rejected)).not.toThrow();
    expect(rejected.updatedCount).toBe(1);

    const editedAfterReject = await execFull<ProjectTimeMutateResult>(
      env.orgId,
      env.member.userId,
      'projects.time.update',
      {
        projectId: proj.projectId,
        entryId: e2.entry.id,
        note: 'Review API schema & error codes',
      },
    );
    expect(editedAfterReject.entry.approvalStatus).toBe('draft');
    expect(editedAfterReject.entry.submittedAt).toBeNull();
    expect(editedAfterReject.entry.submittedBy).toBeNull();
    expect(editedAfterReject.entry.rejectionNote).toBe('Vui lòng bổ sung mô tả công việc cụ thể');

    // Re-submit e2 and approve both e1 & e2
    await execFull(env.orgId, env.member.userId, 'projects.time.batch_submit', {
      entryIds: [e2.entry.id],
    });
    const approved = await execFull<ProjectTimeBatchApproveResult>(
      env.orgId,
      env.projLead.userId,
      'projects.time.batch_approve',
      {
        entryIds: [e1.entry.id, e2.entry.id],
        decision: 'approve',
      },
    );
    expect(approved.updatedCount).toBe(2);

    // Update & delete still blocked once approved (409 TIME_ENTRY_APPROVAL_LOCKED)
    await expect(
      execFull(env.orgId, env.projLead.userId, 'projects.time.update', {
        projectId: proj.projectId,
        entryId: e1.entry.id,
        note: 'Cannot edit approved',
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_APPROVAL_LOCKED', status: 409 });

    // Project owner (member role) cannot self-approve their own submitted hours (403 FORBIDDEN);
    // owner/admin can still approve them (and OPC owner can approve their own).
    const leadEntry = await execFull<ProjectTimeMutateResult>(env.orgId, env.projLead.userId, 'projects.time.log', {
      projectId: proj.projectId,
      startedAt: '2026-06-04T09:00:00+07:00',
      durationMinutes: 60,
      billable: true,
      hourlyRate: '500000.00',
    });
    await execFull(env.orgId, env.projLead.userId, 'projects.time.batch_submit', {
      entryIds: [leadEntry.entry.id],
    });
    await expect(
      execFull(env.orgId, env.projLead.userId, 'projects.time.batch_approve', {
        entryIds: [leadEntry.entry.id],
        decision: 'approve',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    const ownerApprovedLead = await execFull<ProjectTimeBatchApproveResult>(
      env.orgId,
      env.owner.userId,
      'projects.time.batch_approve',
      {
        entryIds: [leadEntry.entry.id],
        decision: 'approve',
      },
    );
    expect(ownerApprovedLead.updatedCount).toBe(1);
  });

  it('creates Finance e-invoice drafts (VND + USD FX + MODULE_OFF) and enforces wildcard le_scope unmark safety', async () => {
    const env = await seedOrg('finance');

    const vndProj = await execFull<{ projectId: string }>(env.orgId, env.owner.userId, 'projects.project.create', {
      name: 'Triển khai ERP',
      ownerUserId: env.projLead.userId,
      budgetCurrency: 'VND',
      clientPartyId: env.clientPartyId,
    });
    const taskA = await execFull<{ taskId: string }>(env.orgId, env.owner.userId, 'projects.task.create', {
      projectId: vndProj.projectId,
      title: 'Tư vấn quy trình',
      assigneePositionId: null,
    });

    const e1 = await execFull<ProjectTimeMutateResult>(env.orgId, env.member.userId, 'projects.time.log', {
      projectId: vndProj.projectId,
      taskId: taskA.taskId,
      startedAt: '2026-06-08T09:00:00+07:00',
      durationMinutes: 150, // 2.5h @ 800,000 = 2,000,000 VND
      billable: true,
      hourlyRate: '800000.00',
    });
    const e2 = await execFull<ProjectTimeMutateResult>(env.orgId, env.member.userId, 'projects.time.log', {
      projectId: vndProj.projectId,
      taskId: taskA.taskId,
      startedAt: '2026-06-09T14:00:00+07:00',
      durationMinutes: 90, // 1.5h @ 800,000 = 1,200,000 VND
      billable: true,
      hourlyRate: '800000.00',
    });

    // Draft entries cannot be handed off to Finance before approval (409 TIME_ENTRY_INVALID_APPROVAL_STATE)
    await expect(
      execFull(env.orgId, env.owner.userId, 'projects.time.create_finance_invoice_draft', {
        projectId: vndProj.projectId,
        entryIds: [e1.entry.id, e2.entry.id],
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_INVALID_APPROVAL_STATE', status: 409 });

    // Submit & approve
    await execFull(env.orgId, env.member.userId, 'projects.time.batch_submit', {
      entryIds: [e1.entry.id, e2.entry.id],
    });
    await execFull(env.orgId, env.owner.userId, 'projects.time.batch_approve', {
      entryIds: [e1.entry.id, e2.entry.id],
      decision: 'approve',
    });

    // Finance OFF runtime returns 404 MODULE_OFF cleanly
    await expect(
      execNoFinance(env.orgId, env.owner.userId, 'projects.time.create_finance_invoice_draft', {
        projectId: vndProj.projectId,
        entryIds: [e1.entry.id, e2.entry.id],
      }),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });

    // VND rejects unexpected exchangeRate (422 TIME_ENTRY_UNEXPECTED_RATE)
    await expect(
      execFull(env.orgId, env.owner.userId, 'projects.time.create_finance_invoice_draft', {
        projectId: vndProj.projectId,
        entryIds: [e1.entry.id, e2.entry.id],
        exchangeRate: '25000',
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_UNEXPECTED_RATE', status: 422 });

    // Create Finance e-invoice draft (grouped by task -> 1 line of 3,200,000 VND + 10% VAT = 3,520,000)
    const draftRes = await execFull<ProjectTimeCreateFinanceInvoiceDraftResult>(
      env.orgId,
      env.owner.userId,
      'projects.time.create_finance_invoice_draft',
      {
        projectId: vndProj.projectId,
        entryIds: [e1.entry.id, e2.entry.id],
        vatRate: '10%',
        groupBy: 'task',
      },
    );
    expect(() => zProjectTimeCreateFinanceInvoiceDraftResult.parse(draftRes)).not.toThrow();
    expect(draftRes).toMatchObject({
      financeDraftState: 'draft',
      financeDraftTotal: '3520000',
      entryCount: 2,
      totalMinutes: 240,
      totalHours: '4.00',
      totalNativeAmount: '3200000.00',
      totalVndAmount: '3200000',
      appliedExchangeRate: null,
      lineCount: 1,
    });

    // Weekly grid hydrates live Finance draft status
    const grid = await queryFull<ProjectTimeWeeklyGridResult>(
      env.orgId,
      env.owner.userId,
      'projects.time.weekly_grid',
      { weekStartOn: '2026-06-08', userId: env.member.userId, projectId: vndProj.projectId },
    );
    const monEntry = grid.rows[0]!.days[0]!.entries[0]!;
    expect(monEntry.financeDraftId).toBe(draftRes.financeDraftId);
    expect(monEntry.financeLiveStatus).toEqual({
      draftId: draftRes.financeDraftId,
      state: 'draft',
      total: '3520000',
      invoiceNumber: null,
    });

    // Legacy unmark_billed is blocked when finance_draft_id is linked (409 TIME_ENTRY_FINANCE_DRAFT_LINKED)
    await expect(
      execFull(env.orgId, env.owner.userId, 'projects.time.unmark_billed', {
        projectId: vndProj.projectId,
        entryIds: [e1.entry.id],
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_FINANCE_DRAFT_LINKED', status: 409 });

    // Rejecting back to draft is blocked once handed off to Finance (409 TIME_ENTRY_HANDOFF_LOCKED)
    await expect(
      execFull(env.orgId, env.owner.userId, 'projects.time.batch_approve', {
        entryIds: [e1.entry.id],
        decision: 'reject_to_draft',
        note: 'Cannot reject billed',
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_HANDOFF_LOCKED', status: 409 });

    // Active Finance draft refuses unmark_finance_draft (409 TIME_ENTRY_INVOICE_DRAFT_ACTIVE)
    await expect(
      execFull(env.orgId, env.owner.userId, 'projects.time.unmark_finance_draft', {
        projectId: vndProj.projectId,
        entryIds: [e1.entry.id, e2.entry.id],
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_INVOICE_DRAFT_ACTIVE', status: 409 });

    // Finance OFF refuses unmark_finance_draft (409 TIME_ENTRY_INVOICE_UNVERIFIED)
    await expect(
      execNoFinance(env.orgId, env.owner.userId, 'projects.time.unmark_finance_draft', {
        projectId: vndProj.projectId,
        entryIds: [e1.entry.id, e2.entry.id],
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_INVOICE_UNVERIFIED', status: 409 });

    // Restricted le_scope project owner cannot unmark even though finance.einvoice_draft.get returns 404 under RLS
    const branchBId = await withAdmin(async (c) => {
      const r = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhánh B', 'branch', $2) RETURNING id`,
        [env.orgId, env.owner.userId],
      );
      return r.rows[0]!.id;
    });
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [env.orgId, env.projLead.userId, branchBId, env.owner.userId],
      ),
    );
    await expect(
      execFull(env.orgId, env.projLead.userId, 'projects.time.unmark_finance_draft', {
        projectId: vndProj.projectId,
        entryIds: [e1.entry.id],
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_INVOICE_UNVERIFIED', status: 409 });

    // Owner deletes Finance draft -> grid shows 'deleted' -> unmark_finance_draft succeeds -> re-bill works!
    await execFull(env.orgId, env.owner.userId, 'finance.einvoice_draft.delete', {
      draftId: draftRes.financeDraftId,
    });
    const gridAfterDelete = await queryFull<ProjectTimeWeeklyGridResult>(
      env.orgId,
      env.owner.userId,
      'projects.time.weekly_grid',
      { weekStartOn: '2026-06-08', userId: env.member.userId, projectId: vndProj.projectId },
    );
    expect(gridAfterDelete.rows[0]!.days[0]!.entries[0]!.financeLiveStatus?.state).toBe('deleted');

    const unmarked = await execFull<ProjectTimeUnmarkFinanceDraftResult>(
      env.orgId,
      env.owner.userId,
      'projects.time.unmark_finance_draft',
      {
        projectId: vndProj.projectId,
        entryIds: [e1.entry.id, e2.entry.id],
      },
    );
    expect(() => zProjectTimeUnmarkFinanceDraftResult.parse(unmarked)).not.toThrow();
    expect(unmarked.unmarkedCount).toBe(2);
    expect(unmarked.unlinkedDraftIds).toEqual([draftRes.financeDraftId]);

    // USD FX project: requires exchangeRate and converts exact decimal.js line totals
    const usdProj = await execFull<{ projectId: string }>(env.orgId, env.owner.userId, 'projects.project.create', {
      name: 'Global Consulting USD',
      budgetCurrency: 'USD',
      clientPartyId: env.clientPartyId,
    });
    const u1 = await execFull<ProjectTimeMutateResult>(env.orgId, env.member.userId, 'projects.time.log', {
      projectId: usdProj.projectId,
      startedAt: '2026-06-10T10:00:00+07:00',
      durationMinutes: 90, // 1.5h @ 100 USD = 150 USD * 25,400 = 3,810,000 VND
      billable: true,
      hourlyRate: '100.00',
    });
    await execFull(env.orgId, env.member.userId, 'projects.time.batch_submit', { entryIds: [u1.entry.id] });
    await execFull(env.orgId, env.owner.userId, 'projects.time.batch_approve', {
      entryIds: [u1.entry.id],
      decision: 'approve',
    });

    // Multi-currency weekly grid (VND + USD in same week) marks totals.mixedCurrency=true and nulls combined totals
    const mixedGrid = await queryFull<ProjectTimeWeeklyGridResult>(
      env.orgId,
      env.owner.userId,
      'projects.time.weekly_grid',
      { weekStartOn: '2026-06-08', userId: env.member.userId },
    );
    expect(mixedGrid.totals.mixedCurrency).toBe(true);
    expect(mixedGrid.totals.currency).toBeNull();
    expect(mixedGrid.totals.billableAmount).toBeNull();

    await expect(
      execFull(env.orgId, env.owner.userId, 'projects.time.create_finance_invoice_draft', {
        projectId: usdProj.projectId,
        entryIds: [u1.entry.id],
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_RATE_REQUIRED', status: 422 });

    const usdDraft = await execFull<ProjectTimeCreateFinanceInvoiceDraftResult>(
      env.orgId,
      env.owner.userId,
      'projects.time.create_finance_invoice_draft',
      {
        projectId: usdProj.projectId,
        entryIds: [u1.entry.id],
        exchangeRate: '25400',
        vatRate: '0%',
      },
    );
    expect(usdDraft).toMatchObject({
      currency: 'USD',
      totalNativeAmount: '150.00',
      totalVndAmount: '3810000',
      financeDraftTotal: '3810000',
      appliedExchangeRate: '25400',
    });

    // Double billing blocked (409 TIME_ENTRY_ALREADY_BILLED)
    await expect(
      execFull(env.orgId, env.owner.userId, 'projects.time.create_finance_invoice_draft', {
        projectId: usdProj.projectId,
        entryIds: [u1.entry.id],
        exchangeRate: '25400',
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_ALREADY_BILLED', status: 409 });

    // No-Finance grid reports financeEnabled=false cleanly
    const noFinGrid = await queryNoFinance<ProjectTimeWeeklyGridResult>(
      env.orgId,
      env.owner.userId,
      'projects.time.weekly_grid',
      { weekStartOn: '2026-06-08', userId: env.member.userId, projectId: usdProj.projectId },
    );
    expect(noFinGrid.financeEnabled).toBe(false);
    expect(noFinGrid.rows[0]!.days[2]!.entries[0]!.financeLiveStatus).toBeNull();
  });

  it('hands off approved CTV entries to HR payouts (TT111/2013 PIT 0%/10%/20%, HR RBAC, single-user guard, MODULE_OFF)', async () => {
    const env = await seedOrg('hr');

    const proj = await execFull<{ projectId: string }>(env.orgId, env.owner.userId, 'projects.project.create', {
      name: 'Sản xuất Video CTV',
      ownerUserId: env.projLead.userId,
      budgetCurrency: 'VND',
      defaultHourlyCostRate: '250000.0000',
    });

    // Seed 2 contractors in HR: resident (10% >= 2M, 0% < 2M) & non-resident (20% always)
    const residentCtv = await execFull<HrContractorWriteResult>(
      env.orgId,
      env.admin.userId,
      'hr.contractor.create',
      {
        displayName: 'Nguyễn Minh CTV',
        residencyStatus: 'resident',
        bankCode: 'VCB',
        taxCode: '8123456780',
        bankAccount: '1010202030',
      },
    );
    const nonResidentCtv = await execFull<HrContractorWriteResult>(
      env.orgId,
      env.admin.userId,
      'hr.contractor.create',
      {
        displayName: 'Alex Consultant',
        residencyStatus: 'non_resident',
        bankCode: 'TCB',
        taxCode: '8999888770',
        bankAccount: '190111222333',
      },
    );

    // Log 2 entries for member (10h total @ 250k = 2,500,000 VND >= 2M -> 10% PIT = 250,000)
    const m1 = await execFull<ProjectTimeMutateResult>(env.orgId, env.member.userId, 'projects.time.log', {
      projectId: proj.projectId,
      startedAt: '2026-06-15T09:00:00+07:00',
      durationMinutes: 360, // 6h
      billable: true,
      hourlyRate: '500000.00',
    });
    const m2 = await execFull<ProjectTimeMutateResult>(env.orgId, env.member.userId, 'projects.time.log', {
      projectId: proj.projectId,
      startedAt: '2026-06-16T09:00:00+07:00',
      durationMinutes: 240, // 4h
      billable: true,
      hourlyRate: '500000.00',
    });
    // Log 1 entry for member2 (4h @ 250k = 1,000,000 VND -> 20% non-resident PIT = 200,000)
    const m3 = await execFull<ProjectTimeMutateResult>(env.orgId, env.member2.userId, 'projects.time.log', {
      projectId: proj.projectId,
      startedAt: '2026-06-16T14:00:00+07:00',
      durationMinutes: 240,
      billable: false,
    });

    // Submit & approve all 3
    await execFull(env.orgId, env.member.userId, 'projects.time.batch_submit', {
      entryIds: [m1.entry.id, m2.entry.id],
    });
    await execFull(env.orgId, env.member2.userId, 'projects.time.batch_submit', {
      entryIds: [m3.entry.id],
    });
    await execFull(env.orgId, env.admin.userId, 'projects.time.batch_approve', {
      entryIds: [m1.entry.id, m2.entry.id, m3.entry.id],
      decision: 'approve',
    });

    // HR OFF returns 404 MODULE_OFF cleanly
    await expect(
      execNoHr(env.orgId, env.admin.userId, 'projects.time.handoff_hr_contractor_payout', {
        projectId: proj.projectId,
        entryIds: [m1.entry.id],
        contractorId: residentCtv.contractorId,
      }),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });

    // Mixed users rejected (422 TIME_ENTRY_MIXED_USERS)
    await expect(
      execFull(env.orgId, env.admin.userId, 'projects.time.handoff_hr_contractor_payout', {
        projectId: proj.projectId,
        entryIds: [m1.entry.id, m3.entry.id],
        contractorId: residentCtv.contractorId,
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_MIXED_USERS', status: 422 });

    // HR RBAC enforced: projLead is project owner (member role), NOT an HR manager -> 403 FORBIDDEN from HR!
    await expect(
      execFull(env.orgId, env.projLead.userId, 'projects.time.handoff_hr_contractor_payout', {
        projectId: proj.projectId,
        entryIds: [m1.entry.id, m2.entry.id],
        contractorId: residentCtv.contractorId,
      }),
    ).rejects.toMatchObject({ status: 403 });

    // Admin hands off member's 10h to resident CTV -> 2,500,000 gross, 10% PIT = 250,000, net = 2,250,000
    const payout1 = await execFull<ProjectTimeHandoffHrContractorPayoutResult>(
      env.orgId,
      env.admin.userId,
      'projects.time.handoff_hr_contractor_payout',
      {
        projectId: proj.projectId,
        entryIds: [m1.entry.id, m2.entry.id],
        contractorId: residentCtv.contractorId,
        payoutDate: '2026-06-20',
        costFunction: 'production',
        rateSource: 'cost_rate',
      },
    );
    expect(() => zProjectTimeHandoffHrContractorPayoutResult.parse(payout1)).not.toThrow();
    expect(payout1).toMatchObject({
      contractorId: residentCtv.contractorId,
      userId: env.member.userId,
      payoutStatus: 'draft',
      totalMinutes: 600,
      totalHours: '10.00',
      grossAmount: '2500000',
      pitRate: '0.1000',
      pitAmount: '250000',
      netAmount: '2250000',
    });

    // Admin hands off member2's 4h to non-resident CTV -> 1,000,000 gross, 20% PIT = 200,000, net = 800,000
    const payout2 = await execFull<ProjectTimeHandoffHrContractorPayoutResult>(
      env.orgId,
      env.admin.userId,
      'projects.time.handoff_hr_contractor_payout',
      {
        projectId: proj.projectId,
        entryIds: [m3.entry.id],
        contractorId: nonResidentCtv.contractorId,
        payoutDate: '2026-06-20',
        rateSource: 'cost_rate',
      },
    );
    expect(payout2).toMatchObject({
      grossAmount: '1000000',
      pitRate: '0.2000',
      pitAmount: '200000',
      netAmount: '800000',
    });

    // Double HR handoff blocked (409 TIME_ENTRY_ALREADY_HANDED_OFF_HR)
    await expect(
      execFull(env.orgId, env.admin.userId, 'projects.time.handoff_hr_contractor_payout', {
        projectId: proj.projectId,
        entryIds: [m1.entry.id],
        contractorId: residentCtv.contractorId,
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_ALREADY_HANDED_OFF_HR', status: 409 });

    // Update & delete blocked with TIME_ENTRY_HANDOFF_LOCKED (409)
    await expect(
      execFull(env.orgId, env.admin.userId, 'projects.time.update', {
        projectId: proj.projectId,
        entryId: m1.entry.id,
        note: 'Blocked after HR payout',
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_HANDOFF_LOCKED', status: 409 });

    await expect(
      execFull(env.orgId, env.admin.userId, 'projects.time.delete', {
        projectId: proj.projectId,
        entryId: m1.entry.id,
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_HANDOFF_LOCKED', status: 409 });

    // Weekly grid stamps hrContractorPayoutId and resolves live zero-PII status via hr.contractor.payout.statuses;
    // top-level sensitive HR query verifies the full contractor_payout record in HR.
    const grid = await queryFull<ProjectTimeWeeklyGridResult>(
      env.orgId,
      env.admin.userId,
      'projects.time.weekly_grid',
      { weekStartOn: '2026-06-15', userId: env.member.userId, projectId: proj.projectId },
    );
    const monEntry = grid.rows[0]!.days[0]!.entries[0]!;
    expect(grid.hrEnabled).toBe(true);
    expect(monEntry.hrContractorPayoutId).toBe(payout1.hrContractorPayoutId);
    expect(monEntry.hrPayoutHandoffAt).not.toBeNull();
    expect(monEntry.hrLiveStatus).toEqual({
      payoutId: payout1.hrContractorPayoutId,
      status: 'draft',
    });

    // Non-manager member viewing their own grid does not leak HR live status (graceful null degradation)
    const memberGrid = await queryFull<ProjectTimeWeeklyGridResult>(
      env.orgId,
      env.member.userId,
      'projects.time.weekly_grid',
      { weekStartOn: '2026-06-15', projectId: proj.projectId },
    );
    expect(memberGrid.rows[0]!.days[0]!.entries[0]!.hrLiveStatus).toBeNull();

    const hrPayouts = await queryFull<HrContractorPayoutSummary[]>(
      env.orgId,
      env.admin.userId,
      'hr.contractor.payout.list',
      { status: 'all', limit: 20 },
    );
    const createdPayout = hrPayouts.find((p) => p.id === payout1.hrContractorPayoutId);
    expect(createdPayout).toMatchObject({
      contractorId: residentCtv.contractorId,
      status: 'draft',
      grossAmount: '2500000',
      pitAmount: '250000',
      netAmount: '2250000',
    });

    // Safe unmark_hr_payout recovery:
    // 1) Refuses active 'draft' payout with 409 TIME_ENTRY_HR_PAYOUT_ACTIVE
    await expect(
      execFull(env.orgId, env.admin.userId, 'projects.time.unmark_hr_payout', {
        projectId: proj.projectId,
        entryIds: [m1.entry.id],
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_HR_PAYOUT_ACTIVE', status: 409 });

    // 2) Refuses when HR module is OFF with 409 TIME_ENTRY_HR_PAYOUT_UNVERIFIED
    await expect(
      execNoHr(env.orgId, env.admin.userId, 'projects.time.unmark_hr_payout', {
        projectId: proj.projectId,
        entryIds: [m1.entry.id],
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_HR_PAYOUT_UNVERIFIED', status: 409 });

    // 3) Project-owner member without HR manager access cannot verify/unmark (409 TIME_ENTRY_HR_PAYOUT_UNVERIFIED)
    await expect(
      execFull(env.orgId, env.projLead.userId, 'projects.time.unmark_hr_payout', {
        projectId: proj.projectId,
        entryIds: [m1.entry.id],
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_HR_PAYOUT_UNVERIFIED', status: 409 });

    // 3b) Fail-closed test: if hr.contractor.payout.statuses returns [] (for example RLS / mcp_sealed_closed /
    // hidden payout ID), even a wildcard-le_scope owner MUST receive 409 TIME_ENTRY_HR_PAYOUT_UNVERIFIED
    // (never treat a missing append-only HR payout as deleted), and weekly_grid reports status='unknown'.
    const hiddenEntry = await execFull<ProjectTimeMutateResult>(env.orgId, env.member.userId, 'projects.time.log', {
      projectId: proj.projectId,
      startedAt: '2026-06-18T09:00:00+07:00',
      durationMinutes: 60,
      billable: true,
      hourlyRate: '500000.00',
    });
    await execFull(env.orgId, env.member.userId, 'projects.time.batch_submit', {
      entryIds: [hiddenEntry.entry.id],
    });
    await execFull(env.orgId, env.admin.userId, 'projects.time.batch_approve', {
      entryIds: [hiddenEntry.entry.id],
      decision: 'approve',
    });
    const hiddenPayoutId = randomUUID();
    await withAdmin((c) =>
      c.query(
        `UPDATE ludy_projects.time_entry
            SET hr_contractor_payout_id = $1::uuid,
                hr_payout_handoff_at = now()
          WHERE org_id = $2::uuid
            AND id = $3::uuid`,
        [hiddenPayoutId, env.orgId, hiddenEntry.entry.id],
      ),
    );
    await expect(
      execFull(env.orgId, env.owner.userId, 'projects.time.unmark_hr_payout', {
        projectId: proj.projectId,
        entryIds: [hiddenEntry.entry.id],
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_HR_PAYOUT_UNVERIFIED', status: 409 });
    const hiddenGrid = await queryFull<ProjectTimeWeeklyGridResult>(
      env.orgId,
      env.owner.userId,
      'projects.time.weekly_grid',
      { weekStartOn: '2026-06-15', userId: env.member.userId, projectId: proj.projectId },
    );
    const thuEntry = hiddenGrid.rows[0]!.days[3]!.entries.find((e) => e.id === hiddenEntry.entry.id);
    expect(thuEntry?.hrLiveStatus).toEqual({
      payoutId: hiddenPayoutId,
      status: 'unknown',
    });

    // 4) Void the HR contractor payout -> weekly_grid reflects 'void', then unmark_hr_payout succeeds
    await execFull(env.orgId, env.admin.userId, 'hr.contractor.payout.void', {
      payoutId: payout1.hrContractorPayoutId,
      notes: 'Hủy để sửa số giờ CTV',
    });

    const voidGrid = await queryFull<ProjectTimeWeeklyGridResult>(
      env.orgId,
      env.admin.userId,
      'projects.time.weekly_grid',
      { weekStartOn: '2026-06-15', userId: env.member.userId, projectId: proj.projectId },
    );
    expect(voidGrid.rows[0]!.days[0]!.entries[0]!.hrLiveStatus).toEqual({
      payoutId: payout1.hrContractorPayoutId,
      status: 'void',
    });

    const unmarkedHr = await execFull<ProjectTimeUnmarkHrPayoutResult>(
      env.orgId,
      env.admin.userId,
      'projects.time.unmark_hr_payout',
      {
        projectId: proj.projectId,
        entryIds: [m1.entry.id, m2.entry.id],
      },
    );
    expect(() => zProjectTimeUnmarkHrPayoutResult.parse(unmarkedHr)).not.toThrow();
    expect(unmarkedHr.unmarkedCount).toBe(2);
    expect(unmarkedHr.unlinkedPayoutIds).toEqual([payout1.hrContractorPayoutId]);

    // After unmarking the voided payout, m2 can be rejected back to draft and edited,
    // and m1 can be re-handed off cleanly to a replacement HR payout.
    await execFull(env.orgId, env.admin.userId, 'projects.time.batch_approve', {
      entryIds: [m2.entry.id],
      decision: 'reject_to_draft',
      note: 'Điều chỉnh lại giờ sau khi hủy phiếu chi CTV',
    });
    const editedM2 = await execFull<ProjectTimeMutateResult>(
      env.orgId,
      env.member.userId,
      'projects.time.update',
      {
        projectId: proj.projectId,
        entryId: m2.entry.id,
        note: 'Đã sửa sau khi hủy phiếu chi CTV',
      },
    );
    expect(editedM2.entry.note).toBe('Đã sửa sau khi hủy phiếu chi CTV');

    const replacementPayout = await execFull<ProjectTimeHandoffHrContractorPayoutResult>(
      env.orgId,
      env.admin.userId,
      'projects.time.handoff_hr_contractor_payout',
      {
        projectId: proj.projectId,
        entryIds: [m1.entry.id],
        contractorId: residentCtv.contractorId,
        payoutDate: '2026-06-21',
        rateSource: 'cost_rate',
      },
    );
    expect(replacementPayout.hrContractorPayoutId).not.toBe(payout1.hrContractorPayoutId);

    // No-HR grid reports hrEnabled=false cleanly
    const noHrGrid = await queryNoHr<ProjectTimeWeeklyGridResult>(
      env.orgId,
      env.admin.userId,
      'projects.time.weekly_grid',
      { weekStartOn: '2026-06-15', userId: env.member.userId, projectId: proj.projectId },
    );
    expect(noHrGrid.hrEnabled).toBe(false);
    expect(noHrGrid.rows[0]!.days[0]!.entries[0]!.hrLiveStatus).toBeNull();
  });

  it('enforces private-project visibility and cross-org tenant RLS isolation', async () => {
    const orgA = await seedOrg('rls-a');
    const orgB = await seedOrg('rls-b');

    const privateProj = await execFull<{ projectId: string }>(
      orgA.orgId,
      orgA.owner.userId,
      'projects.project.create',
      {
        name: 'Dự án bảo mật M&A',
        visibility: 'private',
        memberUserIds: [orgA.owner.userId, orgA.member.userId],
      },
    );
    const privEntry = await execFull<ProjectTimeMutateResult>(
      orgA.orgId,
      orgA.member.userId,
      'projects.time.log',
      {
        projectId: privateProj.projectId,
        startedAt: '2026-06-22T10:00:00+07:00',
        durationMinutes: 60,
        billable: true,
        hourlyRate: '1000000.00',
      },
    );

    // Non-member admin/member2 cannot see private project in weekly_grid or approve its entries
    await expect(
      queryFull(orgA.orgId, orgA.member2.userId, 'projects.time.weekly_grid', {
        weekStartOn: '2026-06-22',
        userId: orgA.member.userId,
        projectId: privateProj.projectId,
      }),
    ).rejects.toMatchObject({ status: 404 });

    // Owner of Org B cannot see or touch Org A's entries (404 under tenant RLS)
    await expect(
      execFull(orgB.orgId, orgB.owner.userId, 'projects.time.batch_approve', {
        entryIds: [privEntry.entry.id],
        decision: 'approve',
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_NOT_FOUND', status: 404 });

    await expect(
      queryFull(orgB.orgId, orgB.owner.userId, 'projects.time.weekly_grid', {
        weekStartOn: '2026-06-22',
        userId: orgA.member.userId,
        projectId: privateProj.projectId,
      }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('defaults timesheet Finance invoice draft VAT to 8% on 2026-12-31 VN and 10% on 2027-01-01 VN when omitted (#14177)', async () => {
    const env = await seedOrg('vat-2027');
    const vndProj = await execFull<{ projectId: string }>(
      env.orgId,
      env.owner.userId,
      'projects.project.create',
      {
        name: 'Dự án giờ công VAT 2027',
        billingMode: 'time_and_materials',
        budgetCurrency: 'VND',
        budgetAmount: '10000000.00',
      },
    );
    const eDec = await execFull<ProjectTimeMutateResult>(env.orgId, env.member.userId, 'projects.time.log', {
      projectId: vndProj.projectId,
      startedAt: '2026-06-08T09:00:00+07:00',
      durationMinutes: 60,
      billable: true,
      hourlyRate: '1000000.00',
    });
    const eJan = await execFull<ProjectTimeMutateResult>(env.orgId, env.member.userId, 'projects.time.log', {
      projectId: vndProj.projectId,
      startedAt: '2026-06-09T09:00:00+07:00',
      durationMinutes: 60,
      billable: true,
      hourlyRate: '1000000.00',
    });
    await execFull(env.orgId, env.member.userId, 'projects.time.batch_submit', {
      entryIds: [eDec.entry.id, eJan.entry.id],
    });
    await execFull(env.orgId, env.owner.userId, 'projects.time.batch_approve', {
      entryIds: [eDec.entry.id, eJan.entry.id],
      decision: 'approve',
    });

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-31T16:59:59Z')); // 2026-12-31 23:59:59 VN
      const decDraft = await execFull<ProjectTimeCreateFinanceInvoiceDraftResult>(
        env.orgId,
        env.owner.userId,
        'projects.time.create_finance_invoice_draft',
        { projectId: vndProj.projectId, entryIds: [eDec.entry.id] },
      );
      expect(decDraft.financeDraftTotal).toBe('1080000');

      vi.setSystemTime(new Date('2026-12-31T17:00:00Z')); // 2027-01-01 00:00:00 VN
      await expect(
        execFull(env.orgId, env.owner.userId, 'projects.time.create_finance_invoice_draft', {
          projectId: vndProj.projectId,
          entryIds: [eJan.entry.id],
          vatRate: '8%',
        }),
      ).rejects.toMatchObject({ code: 'TIME_ENTRY_VAT_OUTSIDE_REDUCED_PERIOD', status: 422 });

      const janDraft = await execFull<ProjectTimeCreateFinanceInvoiceDraftResult>(
        env.orgId,
        env.owner.userId,
        'projects.time.create_finance_invoice_draft',
        { projectId: vndProj.projectId, entryIds: [eJan.entry.id] },
      );
      expect(janDraft.financeDraftTotal).toBe('1100000');
    } finally {
      vi.useRealTimers();
    }
  });
});
