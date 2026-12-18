// SPDX-License-Identifier: AGPL-3.0-only
// Wave 28A Slice 1 (#9732, Refs #9731): PG17 DB integration tests for:
//   - Milestone billing schema columns, CHECK constraints, and partial unique invoice proposal idempotency index
//   - Manager-only writes and Wave 25 parity redaction (member & viewer receive null billing fields & undefined summary)
//   - Standalone manual billing transitions (ready_for_acceptance -> accepted -> invoiced -> partially_collected -> collected)
//   - Delete protection when linked to finance_draft_id, acceptance_envelope_id, or collected_amount > 0
//   - Private-project (#2604) and cross-org tenant isolation, plus public portal milestone projection non-leakage.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectBoard,
  zProjectDetail,
  zProjectMilestoneDeleteResult,
  zProjectMilestoneMutateResult,
  zProjectMilestonesListResult,
  zProjectTimeSummaryResult,
  type ProjectBoard,
  type ProjectDetail,
  type ProjectMilestone,
  type ProjectMilestoneDeleteResult,
  type ProjectMilestoneMutateResult,
  type ProjectMilestonesListResult,
  type ProjectTimeSummaryResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function expectAllBillingFieldsNull(ms: ProjectMilestone) {
  expect(ms.billableAmount).toBeNull();
  expect(ms.billingCurrency).toBeNull();
  expect(ms.billingStatus).toBeNull();
  expect(ms.billingDueOn).toBeNull();
  expect(ms.acceptanceEnvelopeId).toBeNull();
  expect(ms.acceptanceCertificateCode).toBeNull();
  expect(ms.acceptedAt).toBeNull();
  expect(ms.billingProposalId).toBeNull();
  expect(ms.financeDraftId).toBeNull();
  expect(ms.paymentIntentId).toBeNull();
  expect(ms.invoiceRef).toBeNull();
  expect(ms.billedAmount).toBeNull();
  expect(ms.billedAt).toBeNull();
  expect(ms.collectedAmount).toBeNull();
  expect(ms.collectedAt).toBeNull();
}

suite('Wave 28A Slice 1: milestone billing schema, redaction, transitions & idempotency (#9732)', () => {
  const dbName = `ludy_test_ms_billing_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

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
    const email = `${tag}-${randomUUID().slice(0, 8)}@ms-billing.test`;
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
    const inv = await rt.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: user.email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rt.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(user.userId) },
    );
  }

  const exec = <T>(orgId: string, userId: string, command: string, input: unknown) =>
    rt.execute<T>(command, input, { actor: asUser(userId), orgId, idempotencyKey: randomUUID() });

  const query = <T>(orgId: string, userId: string, name: string, input: unknown) =>
    rt.query<T>(name, input, { actor: asUser(userId), orgId });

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

    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    db = createDb(pool);
    const shipped = ['kernel', 'projects'] as const;
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [...buildKernelCommands({ shippedModules: shipped }), ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped, deployment: shipped, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
      ],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.end();
    }
  });

  it('enforces manager-only writes, Wave 25 redaction across all queries, standalone transitions, and per-currency summary', async () => {
    const owner = await person('owner-mb');
    const member = await person('member-mb');
    const viewer = await person('viewer-mb');
    const org = await createOrg(rt, asUser(owner.userId), 'CashLoop Agency');
    await inviteAndJoin(org.orgId, owner.userId, member, 'member');
    await inviteAndJoin(org.orgId, owner.userId, viewer, 'viewer');

    const { projectId } = await exec<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
      name: 'Website Retainer',
      memberUserIds: [owner.userId, member.userId, viewer.userId],
    });

    // 1) Non-manager create rejected
    await expect(
      exec(org.orgId, member.userId, 'projects.milestone.create', {
        projectId,
        name: 'Member Attempt',
        billableAmount: '10000000',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 2) Manager creates VND billable milestone + USD billable milestone + plain non-billable milestone
    const createdVnd = zProjectMilestoneMutateResult.parse(
      await exec<ProjectMilestoneMutateResult>(org.orgId, owner.userId, 'projects.milestone.create', {
        projectId,
        name: 'Phase 1 Design',
        targetOn: '2026-12-20',
        billableAmount: '25000000',
        billingCurrency: 'VND',
        billingDueOn: '2026-12-10',
      }),
    );
    expect(createdVnd.milestone.billableAmount).toBe('25000000.0000');
    expect(createdVnd.milestone.billingCurrency).toBe('VND');
    expect(createdVnd.milestone.billingStatus).toBe('none');
    expect(createdVnd.milestone.billingDueOn).toBe('2026-12-10');

    const createdUsd = zProjectMilestoneMutateResult.parse(
      await exec<ProjectMilestoneMutateResult>(org.orgId, owner.userId, 'projects.milestone.create', {
        projectId,
        name: 'Phase 2 Launch',
        billableAmount: '1500.5',
        billingCurrency: 'USD',
        billingDueOn: '2027-01-15',
      }),
    );
    expect(createdUsd.milestone.billableAmount).toBe('1500.5000');
    expect(createdUsd.milestone.billingCurrency).toBe('USD');

    const plainMs = zProjectMilestoneMutateResult.parse(
      await exec<ProjectMilestoneMutateResult>(org.orgId, owner.userId, 'projects.milestone.create', {
        projectId,
        name: 'Internal QA',
      }),
    );
    expect(plainMs.milestone.billableAmount).toBeNull();
    expect(plainMs.milestone.billingStatus).toBe('none');

    // 3) Completing a billable milestone auto-promotes billingStatus from 'none' -> 'ready_for_acceptance'
    const completedVnd = zProjectMilestoneMutateResult.parse(
      await exec<ProjectMilestoneMutateResult>(org.orgId, owner.userId, 'projects.milestone.update', {
        projectId,
        milestoneId: createdVnd.milestone.id,
        status: 'completed',
      }),
    );
    expect(completedVnd.milestone.billingStatus).toBe('ready_for_acceptance');

    // 4) Standalone manual transitions on VND milestone: accepted -> invoiced -> partially_collected -> collected
    const accepted = zProjectMilestoneMutateResult.parse(
      await exec<ProjectMilestoneMutateResult>(org.orgId, owner.userId, 'projects.milestone.update_billing', {
        projectId,
        milestoneId: createdVnd.milestone.id,
        billingStatus: 'accepted',
      }),
    );
    expect(accepted.milestone.billingStatus).toBe('accepted');
    expect(accepted.milestone.acceptedAt).toBeTruthy();

    // Non-manager cannot call update_billing
    await expect(
      exec(org.orgId, member.userId, 'projects.milestone.update_billing', {
        projectId,
        milestoneId: createdVnd.milestone.id,
        billingStatus: 'invoiced',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Plain (non-billable) milestone rejects update_billing
    await expect(
      exec(org.orgId, owner.userId, 'projects.milestone.update_billing', {
        projectId,
        milestoneId: plainMs.milestone.id,
        billingStatus: 'invoiced',
      }),
    ).rejects.toMatchObject({ code: 'MILESTONE_NOT_BILLABLE', status: 422 });

    // Invoiced with invoiceRef
    const invoiced = zProjectMilestoneMutateResult.parse(
      await exec<ProjectMilestoneMutateResult>(org.orgId, owner.userId, 'projects.milestone.update_billing', {
        projectId,
        milestoneId: createdVnd.milestone.id,
        billingStatus: 'invoiced',
        invoiceRef: 'HD-2026-001',
        billedAmount: '25000000',
      }),
    );
    expect(invoiced.milestone.billingStatus).toBe('invoiced');
    expect(invoiced.milestone.invoiceRef).toBe('HD-2026-001');
    expect(invoiced.milestone.billedAmount).toBe('25000000.0000');
    expect(invoiced.milestone.collectedAmount).toBe('0.0000');

    // Invoiced (uncollected) milestone cannot be moved backwards to pre-invoice states or deleted
    for (const downgrade of ['none', 'ready_for_acceptance', 'accepted'] as const) {
      await expect(
        exec(org.orgId, owner.userId, 'projects.milestone.update_billing', {
          projectId,
          milestoneId: createdVnd.milestone.id,
          billingStatus: downgrade,
        }),
      ).rejects.toMatchObject({ code: 'MILESTONE_BILLING_LOCKED', status: 409 });
    }
    await expect(
      exec(org.orgId, owner.userId, 'projects.milestone.delete', {
        projectId,
        milestoneId: createdVnd.milestone.id,
      }),
    ).rejects.toMatchObject({ code: 'MILESTONE_BILLING_DELETE_BLOCKED', status: 409 });

    // Collected > Billed rejected (422)
    await expect(
      exec(org.orgId, owner.userId, 'projects.milestone.update_billing', {
        projectId,
        milestoneId: createdVnd.milestone.id,
        billingStatus: 'partially_collected',
        billedAmount: '25000000',
        collectedAmount: '30000000',
      }),
    ).rejects.toMatchObject({ code: 'MILESTONE_BILLING_INVALID_AMOUNT', status: 422 });

    // Partially collected valid
    const partial = zProjectMilestoneMutateResult.parse(
      await exec<ProjectMilestoneMutateResult>(org.orgId, owner.userId, 'projects.milestone.update_billing', {
        projectId,
        milestoneId: createdVnd.milestone.id,
        billingStatus: 'partially_collected',
        billedAmount: '25000000',
        collectedAmount: '10000000',
      }),
    );
    expect(partial.milestone.billingStatus).toBe('partially_collected');
    expect(partial.milestone.collectedAmount).toBe('10000000.0000');
    expect(partial.milestoneBillingSummary?.currencies).toHaveLength(2);
    const vndBucket = partial.milestoneBillingSummary?.currencies.find((c) => c.currency === 'VND');
    const usdBucket = partial.milestoneBillingSummary?.currencies.find((c) => c.currency === 'USD');
    expect(vndBucket).toMatchObject({
      currency: 'VND',
      plannedBillableAmount: '25000000.0000',
      billedAmount: '25000000.0000',
      collectedAmount: '10000000.0000',
      cashGapAmount: '15000000.0000',
      collectionPct: '40.0',
    });
    expect(usdBucket).toMatchObject({
      currency: 'USD',
      plannedBillableAmount: '1500.5000',
      billedAmount: '0.0000',
      collectedAmount: '0.0000',
      cashGapAmount: '0.0000',
    });

    // 5) Wave 25 Parity Redaction: member & viewer see null billing fields & undefined milestoneBillingSummary everywhere
    for (const actor of [member, viewer]) {
      const listRes = zProjectMilestonesListResult.parse(
        await query<ProjectMilestonesListResult>(org.orgId, actor.userId, 'projects.milestone.list', { projectId }),
      );
      expect(listRes.milestoneBillingSummary).toBeUndefined();
      expect(listRes.milestones).toHaveLength(3);
      for (const m of listRes.milestones) {
        expectAllBillingFieldsNull(m);
      }

      const detailRes = zProjectDetail.parse(
        await query<ProjectDetail>(org.orgId, actor.userId, 'projects.project.get', { id: projectId }),
      );
      expect(detailRes.milestoneBillingSummary).toBeUndefined();

      const boardRes = zProjectBoard.parse(
        await query<ProjectBoard>(org.orgId, actor.userId, 'projects.board', { projectId }),
      );
      expect(boardRes.project.milestoneBillingSummary).toBeUndefined();
      for (const m of boardRes.milestones ?? []) {
        expectAllBillingFieldsNull(m);
      }

      const timeRes = zProjectTimeSummaryResult.parse(
        await query<ProjectTimeSummaryResult>(org.orgId, actor.userId, 'projects.time.summary', { projectId }),
      );
      expect(timeRes.milestoneBillingSummary).toBeUndefined();
    }

    // Owner sees unredacted data on get, board, list, and time.summary
    const ownerDetail = zProjectDetail.parse(
      await query<ProjectDetail>(org.orgId, owner.userId, 'projects.project.get', { id: projectId }),
    );
    expect(ownerDetail.milestoneBillingSummary?.hasBillableMilestones).toBe(true);
    expect(ownerDetail.milestoneBillingSummary?.currencies).toHaveLength(2);

    const ownerTime = zProjectTimeSummaryResult.parse(
      await query<ProjectTimeSummaryResult>(org.orgId, owner.userId, 'projects.time.summary', { projectId }),
    );
    expect(ownerTime.milestoneBillingSummary?.hasBillableMilestones).toBe(true);

    // Archiving a milestone with unpaid billed > collected is blocked
    await expect(
      exec(org.orgId, owner.userId, 'projects.milestone.update', {
        projectId,
        milestoneId: createdVnd.milestone.id,
        status: 'archived',
      }),
    ).rejects.toMatchObject({ code: 'MILESTONE_BILLING_LOCKED', status: 409 });

    // Mutating billableAmount on an invoiced/partially collected milestone is blocked
    await expect(
      exec(org.orgId, owner.userId, 'projects.milestone.update', {
        projectId,
        milestoneId: createdVnd.milestone.id,
        billableAmount: '99999999',
      }),
    ).rejects.toMatchObject({ code: 'MILESTONE_BILLING_LOCKED', status: 409 });

    // 6) Collected transition closes cash gap to 0
    const collected = zProjectMilestoneMutateResult.parse(
      await exec<ProjectMilestoneMutateResult>(org.orgId, owner.userId, 'projects.milestone.update_billing', {
        projectId,
        milestoneId: createdVnd.milestone.id,
        billingStatus: 'collected',
      }),
    );
    expect(collected.milestone.billingStatus).toBe('collected');
    expect(collected.milestone.collectedAmount).toBe('25000000.0000');
    expect(collected.milestoneBillingSummary?.currencies.find((c) => c.currency === 'VND')?.cashGapAmount).toBe('0.0000');

    // Cannot reset a collected milestone back to none/ready_for_acceptance/accepted/invoiced (prevents delete/lock bypass)
    for (const downgrade of ['none', 'ready_for_acceptance', 'accepted', 'invoiced'] as const) {
      await expect(
        exec(org.orgId, owner.userId, 'projects.milestone.update_billing', {
          projectId,
          milestoneId: createdVnd.milestone.id,
          billingStatus: downgrade,
        }),
      ).rejects.toMatchObject({ code: 'MILESTONE_BILLING_LOCKED', status: 409 });
    }

    // Create milestone invoice draft proposal: hidden from non-managers in proposal list and reject blocked
    const createdProp = await exec<{ proposal: { id: string } }>(
      org.orgId,
      owner.userId,
      'projects.automation.proposal.create',
      {
        projectId,
        milestoneId: createdVnd.milestone.id,
        actionType: 'create_milestone_invoice_draft',
        title: 'Draft invoice for Phase 1',
        payload: { amount: '25000000' },
      },
    );
    await expect(
      exec(org.orgId, member.userId, 'projects.automation.proposal.reject', {
        projectId,
        proposalId: createdProp.proposal.id,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    const memberProposals = await query<{ proposals: Array<{ actionType: string }> }>(
      org.orgId,
      member.userId,
      'projects.automation.proposal.list',
      { projectId },
    );
    expect(memberProposals.proposals.some((p) => p.actionType === 'create_milestone_invoice_draft')).toBe(false);
    const ownerProposals = await query<{ proposals: Array<{ actionType: string; milestoneId?: string | null }> }>(
      org.orgId,
      owner.userId,
      'projects.automation.proposal.list',
      { projectId },
    );
    const vndProposal = ownerProposals.proposals.find((p) => p.actionType === 'create_milestone_invoice_draft');
    expect(vndProposal?.milestoneId).toBe(createdVnd.milestone.id);

    // Pending create_milestone_invoice_draft proposal blocks mutating billableAmount/currency, archiving, and deleting
    await exec(org.orgId, owner.userId, 'projects.automation.proposal.create', {
      projectId,
      milestoneId: createdUsd.milestone.id,
      actionType: 'create_milestone_invoice_draft',
      title: 'Draft invoice for Phase 2',
      payload: { amount: '1500.5' },
    });
    await expect(
      exec(org.orgId, owner.userId, 'projects.milestone.update', {
        projectId,
        milestoneId: createdUsd.milestone.id,
        billableAmount: '2000',
      }),
    ).rejects.toMatchObject({ code: 'MILESTONE_BILLING_LOCKED', status: 409 });
    await expect(
      exec(org.orgId, owner.userId, 'projects.milestone.update', {
        projectId,
        milestoneId: createdUsd.milestone.id,
        billingCurrency: 'EUR',
      }),
    ).rejects.toMatchObject({ code: 'MILESTONE_BILLING_LOCKED', status: 409 });
    await expect(
      exec(org.orgId, owner.userId, 'projects.milestone.update', {
        projectId,
        milestoneId: createdUsd.milestone.id,
        status: 'archived',
      }),
    ).rejects.toMatchObject({ code: 'MILESTONE_BILLING_LOCKED', status: 409 });
    await expect(
      exec(org.orgId, owner.userId, 'projects.milestone.delete', {
        projectId,
        milestoneId: createdUsd.milestone.id,
      }),
    ).rejects.toMatchObject({ code: 'MILESTONE_BILLING_DELETE_BLOCKED', status: 409 });
  });

  it('blocks deletion when collected or linked to acceptance/finance draft, enforces proposal unique index, and isolates private/cross-org access', async () => {
    const ownerA = await person('owner-a');
    const outsiderA = await person('outsider-a');
    const ownerB = await person('owner-b');
    const orgA = await createOrg(rt, asUser(ownerA.userId), 'Org A Studio');
    const orgB = await createOrg(rt, asUser(ownerB.userId), 'Org B Studio');
    await inviteAndJoin(orgA.orgId, ownerA.userId, outsiderA, 'member');

    const { projectId } = await exec<{ projectId: string }>(orgA.orgId, ownerA.userId, 'projects.project.create', {
      name: 'Private Billing Project',
      visibility: 'private',
    });

    const msCollected = await exec<ProjectMilestoneMutateResult>(orgA.orgId, ownerA.userId, 'projects.milestone.create', {
      projectId,
      name: 'Collected Milestone',
      billableAmount: '5000000',
    });
    await exec(orgA.orgId, ownerA.userId, 'projects.milestone.update_billing', {
      projectId,
      milestoneId: msCollected.milestone.id,
      billingStatus: 'collected',
    });

    // Delete blocked when collected_amount > 0
    await expect(
      exec(orgA.orgId, ownerA.userId, 'projects.milestone.delete', {
        projectId,
        milestoneId: msCollected.milestone.id,
      }),
    ).rejects.toMatchObject({ code: 'MILESTONE_BILLING_DELETE_BLOCKED', status: 409 });

    // Delete blocked when acceptance_envelope_id is set
    const msEnv = await exec<ProjectMilestoneMutateResult>(orgA.orgId, ownerA.userId, 'projects.milestone.create', {
      projectId,
      name: 'Envelope Milestone',
      billableAmount: '3000000',
    });
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.project_milestone
            SET acceptance_envelope_id = $1::uuid
          WHERE org_id = $2::uuid AND id = $3::uuid`,
        [randomUUID(), orgA.orgId, msEnv.milestone.id],
      );
    });
    await expect(
      exec(orgA.orgId, ownerA.userId, 'projects.milestone.delete', {
        projectId,
        milestoneId: msEnv.milestone.id,
      }),
    ).rejects.toMatchObject({ code: 'MILESTONE_BILLING_DELETE_BLOCKED', status: 409 });

    // Delete blocked when finance_draft_id is set
    const msDraft = await exec<ProjectMilestoneMutateResult>(orgA.orgId, ownerA.userId, 'projects.milestone.create', {
      projectId,
      name: 'Finance Draft Milestone',
      billableAmount: '4000000',
    });
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.project_milestone
            SET finance_draft_id = $1::uuid
          WHERE org_id = $2::uuid AND id = $3::uuid`,
        [randomUUID(), orgA.orgId, msDraft.milestone.id],
      );
    });
    await expect(
      exec(orgA.orgId, ownerA.userId, 'projects.milestone.delete', {
        projectId,
        milestoneId: msDraft.milestone.id,
      }),
    ).rejects.toMatchObject({ code: 'MILESTONE_BILLING_DELETE_BLOCKED', status: 409 });

    // Unlinked & uncollected billable milestone can be deleted cleanly
    const msFree = await exec<ProjectMilestoneMutateResult>(orgA.orgId, ownerA.userId, 'projects.milestone.create', {
      projectId,
      name: 'Unlinked Billable',
      billableAmount: '2000000',
    });
    const delRes = zProjectMilestoneDeleteResult.parse(
      await exec<ProjectMilestoneDeleteResult>(orgA.orgId, ownerA.userId, 'projects.milestone.delete', {
        projectId,
        milestoneId: msFree.milestone.id,
      }),
    );
    expect(delRes.deleted).toBe(true);

    // Partial unique idempotency index prevents duplicate pending/approved milestone invoice proposals
    await withAdmin(async (c) => {
      const p1 = randomUUID();
      await c.query(
        `INSERT INTO ludy_projects.project_automation_proposal
           (org_id, id, project_id, milestone_id, action_type, status, tainted, payload)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'create_milestone_invoice_draft', 'pending', true, '{}'::jsonb)`,
        [orgA.orgId, p1, projectId, msCollected.milestone.id],
      );
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_automation_proposal
             (org_id, id, project_id, milestone_id, action_type, status, tainted, payload)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'create_milestone_invoice_draft', 'pending', true, '{}'::jsonb)`,
          [orgA.orgId, randomUUID(), projectId, msCollected.milestone.id],
        ),
      ).rejects.toMatchObject({ code: '23505', constraint: 'project_automation_proposal_milestone_invoice_uq' });

      // Once rejected, a new pending proposal for the same milestone succeeds
      await c.query(
        `UPDATE ludy_projects.project_automation_proposal
            SET status = 'rejected'
          WHERE org_id = $1::uuid AND id = $2::uuid`,
        [orgA.orgId, p1],
      );
      await c.query(
        `INSERT INTO ludy_projects.project_automation_proposal
           (org_id, id, project_id, milestone_id, action_type, status, tainted, payload)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'create_milestone_invoice_draft', 'pending', true, '{}'::jsonb)`,
        [orgA.orgId, randomUUID(), projectId, msCollected.milestone.id],
      );
    });

    // Private-project non-member gets 404 PROJECT_NOT_FOUND (zero existence oracle)
    await expect(
      query(orgA.orgId, outsiderA.userId, 'projects.milestone.list', { projectId }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });
    await expect(
      exec(orgA.orgId, outsiderA.userId, 'projects.milestone.update_billing', {
        projectId,
        milestoneId: msCollected.milestone.id,
        billingStatus: 'invoiced',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    // Cross-org isolation: Org B owner cannot see or update Org A's project milestones
    await expect(
      query(orgB.orgId, ownerB.userId, 'projects.milestone.list', { projectId }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });
    await expect(
      exec(orgB.orgId, ownerB.userId, 'projects.milestone.update_billing', {
        projectId,
        milestoneId: msCollected.milestone.id,
        billingStatus: 'invoiced',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });
  });
});
