// SPDX-License-Identifier: AGPL-3.0-only
// Wave 31C Slice 1 (#10093): PG17 DB integration tests for:
//   - Deterministic handover pack aggregation with AI off (decimal.js hours vs budget, retainer cycle balance,
//     completed/signed milestones & eSign acceptance certificate codes, portal deliverable approvals)
//   - Non-manager redaction (internalMargin strictly null for non-managers on generate, list, get)
//   - Human edits, manager approval gate before Client Portal publish, re-approval on summary edits, published lock
//   - Zero internal labor cost, margin, expense, or retrospective leakage in published portal_update payload
//   - 1-click retrospective save to org Wiki (notes.note.create + notes.link.add), private project scoping, MODULE_OFF
//   - Multi-tenant org_id + #2604 private-project RLS isolation, unsealed session fail-closed, DB triggers,
//     member ON DELETE SET NULL, and PDPL find/erase redaction across text & JSONB columns.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  PROJECT_HANDOVER_PACK_WIKI_TAG,
  zProjectHandoverPackListResult,
  zProjectHandoverPackMutateResult,
  zProjectHandoverPackPublishToPortalResult,
  zProjectHandoverPackSaveRetroToWikiResult,
  type NoteRecordPanel,
  type ProjectHandoverPackListResult,
  type ProjectHandoverPackMutateResult,
  type ProjectHandoverPackPublishToPortalResult,
  type ProjectHandoverPackSaveRetroToWikiResult,
  type ProjectPortalLinkMutateResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { notesCommands, notesQueries } from '@ludy/mod-notes';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function vnToday(): string {
  const d = new Date(Date.now() + 7 * 60 * 60 * 1000);
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function vnMonthStart(): string {
  const d = new Date(Date.now() + 7 * 60 * 60 * 1000);
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

function tokenSha256(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

suite('Wave 31C Slice 1: client handover pack, deterministic aggregator, portal gate & wiki save (#10093)', () => {
  const dbName = `ludy_test_proj_handover_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;
  let rtNoNotes: Runtime;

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
    const email = `${tag}-${randomUUID().slice(0, 8)}@proj-handover.test`;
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

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    pool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });
    db = createDb(pool);
    const workerDb = createDb(workerPool);

    const shippedFull = ['kernel', 'projects', 'notes'] as const;
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [...buildKernelCommands({ shippedModules: shippedFull }), ...projectsCommands, ...notesCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped: shippedFull, deployment: shippedFull, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
        ...notesQueries,
      ],
    });

    workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [...buildKernelCommands({ shippedModules: shippedFull }), ...projectsCommands, ...notesCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped: shippedFull, deployment: shippedFull, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
        ...notesQueries,
      ],
    });

    const shippedNoNotes = ['kernel', 'projects'] as const;
    rtNoNotes = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [...buildKernelCommands({ shippedModules: shippedNoNotes }), ...projectsCommands],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped: shippedNoNotes, deployment: shippedNoNotes, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
      ],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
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

  it('aggregates deterministically with AI off, enforces non-manager redaction, approval gate, zero-leakage portal publish, and org Wiki save', async () => {
    const owner = await person('owner-hp');
    const member = await person('member-hp');
    const viewer = await person('viewer-hp');
    const org = await createOrg(rt, asUser(owner.userId), 'Handover Agency');
    await inviteAndJoin(org.orgId, owner.userId, member, 'member');
    await inviteAndJoin(org.orgId, owner.userId, viewer, 'viewer');

    const createdProj = await exec<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
      name: 'Website Redesign Q4',
      description: 'Redesign website for client',
      visibility: 'org',
      billingMode: 'retainer',
      budgetCurrency: 'VND',
      budgetAmount: '50000000',
      budgetHours: '40',
      defaultHourlyCostRate: '350000',
      memberUserIds: [owner.userId, member.userId, viewer.userId],
    });
    const projectId = createdProj.projectId;

    // Configure monthly retainer (40h cap, 50,000,000 VND).
    await exec(org.orgId, owner.userId, 'projects.retainer.update_config', {
      projectId,
      cadence: 'monthly',
      hoursCap: '40',
      feeAmount: '50000000',
      feeCurrency: 'VND',
      rolloverMode: 'none',
    });

    // Create 2 milestones: 1 completed with signed eSign certificate code, 1 open.
    const ms1 = await exec<{ milestone: { id: string } }>(org.orgId, owner.userId, 'projects.milestone.create', {
      projectId,
      name: 'Giai đoạn 1 - Thiết kế UI',
      targetOn: vnToday(),
    });
    await exec(org.orgId, owner.userId, 'projects.milestone.update', {
      projectId,
      milestoneId: ms1.milestone.id,
      status: 'completed',
    });
    const ms2 = await exec<{ milestone: { id: string } }>(org.orgId, owner.userId, 'projects.milestone.create', {
      projectId,
      name: 'Giai đoạn 2 - Lập trình & Go-live',
      targetOn: vnToday(),
    });

    // Seed signed eSign acceptance certificate on milestone 1 (simulating completed Wave 28A eSign link).
    const certCode = 'CERT-2026-W31C-9988';
    const fakeEnvelopeId = randomUUID();
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.project_milestone
            SET acceptance_envelope_id = $3,
                acceptance_certificate_code = $4,
                accepted_at = now()
          WHERE org_id = $1 AND id = $2`,
        [org.orgId, ms1.milestone.id, fakeEnvelopeId, certCode],
      );
    });

    // Create 2 tasks linked to milestones & shared on Client Portal.
    const t1 = await exec<{ taskId: string }>(org.orgId, owner.userId, 'projects.task.create', {
      projectId,
      title: 'Bàn giao Figma Design System',
      assigneePositionId: null,
    });
    const t2 = await exec<{ taskId: string }>(org.orgId, owner.userId, 'projects.task.create', {
      projectId,
      title: 'Triển khai Landing Page',
      assigneePositionId: null,
    });
    // Also create a meeting-derived task shared on portal WITHOUT client_title (ADR-0047: internal title must NEVER leak).
    const secretMeetingTitle = 'SECRET-MEETING-ONLY-TITLE-4747';
    const tMeeting = await exec<{ taskId: string }>(org.orgId, owner.userId, 'projects.task.create', {
      projectId,
      title: secretMeetingTitle,
      assigneePositionId: null,
    });
    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.task
            SET source_ref = '{"type":"meetings.meeting","id":"00000000-0000-0000-0000-000000000001"}'::jsonb
          WHERE org_id = $1 AND id = $2`,
        [org.orgId, tMeeting.taskId],
      );
    });
    await exec(org.orgId, owner.userId, 'projects.task.set_metadata', {
      projectId,
      taskId: t1.taskId,
      milestoneId: ms1.milestone.id,
    });
    await exec(org.orgId, owner.userId, 'projects.task.set_metadata', {
      projectId,
      taskId: t2.taskId,
      milestoneId: ms2.milestone.id,
    });

    // Log 25.5 billable hours (1530 min) @ 1,000,000 VND rate (350,000 cost rate)
    // and 4.5 non-billable hours (270 min) @ 400,000 cost rate -> total 30.00h logged inside current VN month.
    const monthStart = vnMonthStart();

    await exec(org.orgId, owner.userId, 'projects.time.log', {
      projectId,
      taskId: t1.taskId,
      startedAt: `${monthStart}T09:00:00+07:00`,
      durationMinutes: 1530,
      billable: true,
      hourlyRate: '1000000',
      costRate: '350000',
      note: 'Design system delivery',
    });
    await exec(org.orgId, owner.userId, 'projects.time.log', {
      projectId,
      taskId: t2.taskId,
      startedAt: `${monthStart}T10:00:00+07:00`,
      durationMinutes: 270,
      billable: false,
      costRate: '400000',
      note: 'Internal QA prep',
    });

    // Record an internal non-billable expense (must NEVER leak to non-managers or Client Portal).
    const secretVendor = 'SECRET-VENDOR-COST-ONLY-9911';
    await exec(org.orgId, owner.userId, 'projects.expense.create', {
      projectId,
      category: 'software',
      title: 'Internal Figma seat',
      vendorName: secretVendor,
      incurredOn: vnToday(),
      amount: '2500000',
      billable: false,
    });

    // Create active Client Portal link + 2 deliverables with client verdicts (1 approved, 1 changes_requested).
    const portalLink = await exec<ProjectPortalLinkMutateResult>(org.orgId, owner.userId, 'projects.portal.link.create', {
      projectId,
      label: 'Cổng bàn giao Website Q4',
      allowClientFeedback: true,
      showDueDate: true,
      tokenHash: tokenSha256('wave31c-portal-token'),
    });
    const pt1 = await exec<{ portalTask: { id: string } }>(org.orgId, owner.userId, 'projects.portal.task.add', {
      portalLinkId: portalLink.link.id,
      taskId: t1.taskId,
      clientTitle: 'Bộ UI Kit hoàn chỉnh',
      approvalRequired: true,
    });
    const pt2 = await exec<{ portalTask: { id: string } }>(org.orgId, owner.userId, 'projects.portal.task.add', {
      portalLinkId: portalLink.link.id,
      taskId: t2.taskId,
      clientTitle: 'Trang chủ Production',
      approvalRequired: true,
    });
    // Add meeting-derived task to portal with NULL client_title directly in SQL to verify ADR-0047 exclusion.
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.portal_task (org_id, portal_link_id, project_id, task_id, client_title, approval_required, sort_order)
         VALUES ($1, $2, $3, $4, NULL, false, 99)`,
        [org.orgId, portalLink.link.id, projectId, tMeeting.taskId],
      );
    });
    await withAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_projects.portal_feedback
           (org_id, portal_link_id, project_id, portal_task_id, verdict, author_name, body, created_at)
         VALUES
           ($1, $2, $3, $4, 'approved', 'Khách hàng A', 'Đã duyệt UI Kit', now() - interval '2 hours'),
           ($1, $2, $3, $5, 'changes_requested', 'Khách hàng A', 'Cần chỉnh màu nút CTA', now() - interval '1 hour')`,
        [org.orgId, portalLink.link.id, projectId, pt1.portalTask.id, pt2.portalTask.id],
      );
    });

    // 1) Manager generates deterministic draft (100% deterministic with AI off).
    const generated = zProjectHandoverPackMutateResult.parse(
      await exec<ProjectHandoverPackMutateResult>(org.orgId, owner.userId, 'projects.handover_pack.generate_draft', {
        projectId,
        kind: 'retainer_end',
      }),
    );
    expect(generated.canManage).toBe(true);
    expect(generated.pack.status).toBe('draft');
    expect(generated.pack.kind).toBe('retainer_end');
    expect(generated.pack.snapshot.hours.totalLoggedHours).toBe('30.00');
    expect(generated.pack.snapshot.hours.billableHours).toBe('25.50');
    expect(generated.pack.snapshot.hours.nonBillableHours).toBe('4.50');
    expect(generated.pack.snapshot.hours.budgetHours).toBe('40.00');
    expect(generated.pack.snapshot.retainer?.configured).toBe(true);
    expect(generated.pack.snapshot.retainer?.hoursCap).toBe('40.00');
    expect(generated.pack.snapshot.retainer?.usedBillableHours).toBe('25.50');
    expect(generated.pack.snapshot.retainer?.remainingHours).toBe('14.50');
    expect(generated.pack.snapshot.milestones.some((m) => m.acceptanceCertificateCode === certCode)).toBe(true);
    expect(generated.pack.snapshot.portal.deliverableCount).toBe(2);
    expect(generated.pack.snapshot.portal.approvalRequiredCount).toBe(2);
    expect(generated.pack.snapshot.portal.approvedDeliverableCount).toBe(1);
    expect(generated.pack.snapshot.portal.changesRequestedCount).toBe(1);
    // ADR-0047: meeting-derived task with NULL client_title is excluded from client handover snapshot & summary.
    expect(JSON.stringify(generated.pack.snapshot.portal)).not.toContain(secretMeetingTitle);
    expect(generated.pack.clientSummaryMd).not.toContain(secretMeetingTitle);

    // Manager sees exact internalMargin: laborCost = 25.5*350000 + 4.5*400000 = 8925000 + 1800000 = 10725000.0000;
    // expenses = 2500000.0000; totalActualCost = 13225000.0000; grossMargin = 50000000 - 13225000 = 36775000.0000.
    expect(generated.pack.snapshot.internalMargin).not.toBeNull();
    expect(generated.pack.snapshot.internalMargin?.laborCostAmount).toBe('10725000.0000');
    expect(generated.pack.snapshot.internalMargin?.expenseTotalAmount).toBe('2500000.0000');
    expect(generated.pack.snapshot.internalMargin?.totalActualCostAmount).toBe('13225000.0000');
    expect(generated.pack.snapshot.internalMargin?.grossMarginAmount).toBe('36775000.0000');

    // Client-facing summary contains eSign cert code & deliverable names, NEVER internal cost/margin/vendor.
    expect(generated.pack.clientSummaryMd).toContain(certCode);
    expect(generated.pack.clientSummaryMd).toContain('Bộ UI Kit hoàn chỉnh');
    expect(generated.pack.clientSummaryMd).not.toContain('10725000');
    expect(generated.pack.clientSummaryMd).not.toContain('13225000');
    expect(generated.pack.clientSummaryMd).not.toContain('36775000');
    expect(generated.pack.clientSummaryMd).not.toContain('2500000');
    expect(generated.pack.clientSummaryMd).not.toContain(secretVendor);

    // 2) Non-manager redaction: member & viewer see internalMargin === null on list and get.
    const memberList = zProjectHandoverPackListResult.parse(
      await query<ProjectHandoverPackListResult>(org.orgId, member.userId, 'projects.handover_pack.list', {
        projectId,
      }),
    );
    expect(memberList.canManage).toBe(false);
    expect(memberList.packs).toHaveLength(1);
    expect(memberList.packs[0]!.snapshot.internalMargin).toBeNull();

    const viewerGet = zProjectHandoverPackMutateResult.parse(
      await query<ProjectHandoverPackMutateResult>(org.orgId, viewer.userId, 'projects.handover_pack.get', {
        projectId,
        packId: generated.pack.id,
      }),
    );
    expect(viewerGet.canManage).toBe(false);
    expect(viewerGet.pack.snapshot.internalMargin).toBeNull();

    // Non-manager generating a draft also gets internalMargin === null.
    const memberDraft = zProjectHandoverPackMutateResult.parse(
      await exec<ProjectHandoverPackMutateResult>(org.orgId, member.userId, 'projects.handover_pack.generate_draft', {
        projectId,
        kind: 'completion',
      }),
    );
    expect(memberDraft.pack.snapshot.internalMargin).toBeNull();

    // 3) Human edit (member updates draft summary + internal retrospective with unique secret tokens).
    const secretRetroWell = 'INTERNAL-RETRO-WELL-DO-NOT-LEAK-7711';
    const secretRetroImprove = 'INTERNAL-RETRO-IMPROVE-CLIENT-DELAY-8822';
    const secretRetroAction = 'INTERNAL-SOP-ACTION-CHECKLIST-9933';
    const editedSummary = `${generated.pack.clientSummaryMd}\n\nCảm ơn anh chị đã đồng hành trong chu kỳ vừa qua!`;

    const updatedDraft = zProjectHandoverPackMutateResult.parse(
      await exec<ProjectHandoverPackMutateResult>(org.orgId, member.userId, 'projects.handover_pack.update', {
        projectId,
        packId: generated.pack.id,
        clientSummaryMd: editedSummary,
        retroWhatWentWell: secretRetroWell,
        retroWhatToImprove: secretRetroImprove,
        retroActionItems: [
          { title: secretRetroAction, owner: 'Lan PM', dueOn: vnToday(), createSop: true },
        ],
      }),
    );
    expect(updatedDraft.pack.status).toBe('draft');
    expect(updatedDraft.pack.snapshot.internalMargin).toBeNull();
    expect(updatedDraft.pack.retroWhatWentWell).toBe(secretRetroWell);
    expect(updatedDraft.pack.retroActionItems).toHaveLength(1);

    // 4) Approval gate: non-manager cannot approve or publish; manager cannot publish unapproved draft.
    await expect(
      exec(org.orgId, member.userId, 'projects.handover_pack.approve', {
        projectId,
        packId: generated.pack.id,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      exec(org.orgId, member.userId, 'projects.handover_pack.publish_to_portal', {
        projectId,
        packId: generated.pack.id,
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      exec(org.orgId, owner.userId, 'projects.handover_pack.publish_to_portal', {
        projectId,
        packId: generated.pack.id,
      }),
    ).rejects.toMatchObject({ code: 'HANDOVER_PACK_NOT_APPROVED', status: 409 });

    // Manager approves -> status becomes 'approved'.
    const approved = zProjectHandoverPackMutateResult.parse(
      await exec<ProjectHandoverPackMutateResult>(org.orgId, owner.userId, 'projects.handover_pack.approve', {
        projectId,
        packId: generated.pack.id,
      }),
    );
    expect(approved.pack.status).toBe('approved');
    expect(approved.pack.approvedBy).toBe(owner.userId);
    expect(approved.pack.approvedAt).not.toBeNull();

    // Member cannot edit clientSummaryMd once approved, but CAN edit internal retro.
    await expect(
      exec(org.orgId, member.userId, 'projects.handover_pack.update', {
        projectId,
        packId: generated.pack.id,
        clientSummaryMd: 'Unauthorized tamper',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Manager editing clientSummaryMd on approved pack resets status back to 'draft' requiring re-approval.
    const resetToDraft = zProjectHandoverPackMutateResult.parse(
      await exec<ProjectHandoverPackMutateResult>(org.orgId, owner.userId, 'projects.handover_pack.update', {
        projectId,
        packId: generated.pack.id,
        clientSummaryMd: `${editedSummary}\nBản chỉnh sửa cuối trước bàn giao.`,
      }),
    );
    expect(resetToDraft.pack.status).toBe('draft');
    expect(resetToDraft.pack.approvedBy).toBeNull();
    expect(resetToDraft.pack.approvedAt).toBeNull();

    // Must re-approve before publishing to portal.
    await expect(
      exec(org.orgId, owner.userId, 'projects.handover_pack.publish_to_portal', {
        projectId,
        packId: generated.pack.id,
      }),
    ).rejects.toMatchObject({ code: 'HANDOVER_PACK_NOT_APPROVED', status: 409 });

    // Reject publish if approved clientSummaryMd exceeds portal_update 8,000-char limit (never silently truncate).
    await exec(org.orgId, owner.userId, 'projects.handover_pack.update', {
      projectId,
      packId: generated.pack.id,
      clientSummaryMd: 'X'.repeat(8500),
    });
    await exec(org.orgId, owner.userId, 'projects.handover_pack.approve', {
      projectId,
      packId: generated.pack.id,
    });
    await expect(
      exec(org.orgId, owner.userId, 'projects.handover_pack.publish_to_portal', {
        projectId,
        packId: generated.pack.id,
      }),
    ).rejects.toMatchObject({ code: 'HANDOVER_PACK_SUMMARY_TOO_LONG', status: 422 });

    // Restore valid summary and re-approve before publishing to portal.
    await exec(org.orgId, owner.userId, 'projects.handover_pack.update', {
      projectId,
      packId: generated.pack.id,
      clientSummaryMd: `${editedSummary}\nBản chỉnh sửa cuối trước bàn giao.`,
    });
    await exec(org.orgId, owner.userId, 'projects.handover_pack.approve', {
      projectId,
      packId: generated.pack.id,
    });

    // 5) Publish approved pack to Client Portal -> verify ZERO internal cost/margin/retro leakage!
    const published = zProjectHandoverPackPublishToPortalResult.parse(
      await exec<ProjectHandoverPackPublishToPortalResult>(
        org.orgId,
        owner.userId,
        'projects.handover_pack.publish_to_portal',
        {
          projectId,
          packId: generated.pack.id,
        },
      ),
    );
    expect(published.pack.status).toBe('published_to_portal');
    expect(published.pack.portalUpdateId).toBe(published.portalUpdateId);
    expect(published.portalLinkId).toBe(portalLink.link.id);

    // Inspect actual persisted ludy_projects.portal_update row directly.
    await withAdmin(async (c) => {
      const pu = await c.query<{ title: string; body_md: string; status: string }>(
        `SELECT title, body_md, status FROM ludy_projects.portal_update WHERE org_id = $1 AND id = $2`,
        [org.orgId, published.portalUpdateId],
      );
      expect(pu.rows).toHaveLength(1);
      const row = pu.rows[0]!;
      expect(row.status).toBe('published');
      expect(row.body_md).toContain(certCode);
      expect(row.body_md).toContain('Bộ UI Kit hoàn chỉnh');
      // ZERO internal labor cost, margin, expenses, or retrospective strings in published portal payload.
      for (const forbidden of [
        '10725000',
        '13225000',
        '36775000',
        '2500000',
        '350000',
        '400000',
        secretVendor,
        secretRetroWell,
        secretRetroImprove,
        secretRetroAction,
      ]) {
        expect(row.title).not.toContain(forbidden);
        expect(row.body_md).not.toContain(forbidden);
      }
    });

    // Double publish rejected; editing clientSummaryMd on published pack locked; retro update stays allowed.
    await expect(
      exec(org.orgId, owner.userId, 'projects.handover_pack.publish_to_portal', {
        projectId,
        packId: generated.pack.id,
      }),
    ).rejects.toMatchObject({ code: 'HANDOVER_PACK_ALREADY_PUBLISHED', status: 409 });

    await expect(
      exec(org.orgId, owner.userId, 'projects.handover_pack.update', {
        projectId,
        packId: generated.pack.id,
        clientSummaryMd: 'Attempt to mutate published summary',
      }),
    ).rejects.toMatchObject({ code: 'HANDOVER_PACK_PUBLISHED_LOCKED', status: 409 });

    const retroUpdatedAfterPublish = zProjectHandoverPackMutateResult.parse(
      await exec<ProjectHandoverPackMutateResult>(org.orgId, member.userId, 'projects.handover_pack.update', {
        projectId,
        packId: generated.pack.id,
        retroWhatWentWell: `${secretRetroWell} + post-handover follow-up`,
      }),
    );
    expect(retroUpdatedAfterPublish.pack.status).toBe('published_to_portal');
    expect(retroUpdatedAfterPublish.pack.retroWhatWentWell).toContain('post-handover follow-up');

    // 6) 1-click Wiki save (notes.note.create + notes.link.add) on org project.
    const savedWiki = zProjectHandoverPackSaveRetroToWikiResult.parse(
      await exec<ProjectHandoverPackSaveRetroToWikiResult>(
        org.orgId,
        member.userId,
        'projects.handover_pack.save_retro_to_wiki',
        {
          projectId,
          packId: generated.pack.id,
          docKind: 'sop',
        },
      ),
    );
    expect(savedWiki.linkedToProject).toBe(true);
    expect(savedWiki.pack.savedWikiNoteId).toBe(savedWiki.noteId);

    // Verify Wiki note is shared with org, editableByOrg=true, tagged, linked to project, and has ZERO internal margin/cost numbers.
    const recordPanel = await query<NoteRecordPanel>(org.orgId, owner.userId, 'notes.record.panel', {
      targetType: 'projects.project',
      targetId: projectId,
    });
    expect([...recordPanel.pinned, ...recordPanel.latest].some((n) => n.id === savedWiki.noteId)).toBe(true);

    await withAdmin(async (c) => {
      const noteRes = await c.query<{
        visibility: string;
        editable_by_org: boolean;
        doc_kind: string;
        tags: string[];
        body: string;
      }>(
        `SELECT visibility, editable_by_org, doc_kind, tags, body FROM ludy_notes.note WHERE org_id = $1 AND id = $2`,
        [org.orgId, savedWiki.noteId],
      );
      expect(noteRes.rows).toHaveLength(1);
      const note = noteRes.rows[0]!;
      expect(note.visibility).toBe('org');
      expect(note.editable_by_org).toBe(true);
      expect(note.doc_kind).toBe('sop');
      expect(note.tags).toContain(PROJECT_HANDOVER_PACK_WIKI_TAG);
      expect(note.body).toContain(secretRetroWell);
      expect(note.body).toContain(secretRetroImprove);
      expect(note.body).toContain(`[SOP] ${secretRetroAction}`);
      // Internal labor cost/margin must NOT leak into shared org Wiki note.
      expect(note.body).not.toContain('10725000');
      expect(note.body).not.toContain('36775000');
    });

    // Re-calling save_retro_to_wiki updates the existing Wiki note in-place instead of creating an orphan duplicate.
    const resavedWiki = zProjectHandoverPackSaveRetroToWikiResult.parse(
      await exec<ProjectHandoverPackSaveRetroToWikiResult>(
        org.orgId,
        owner.userId,
        'projects.handover_pack.save_retro_to_wiki',
        {
          projectId,
          packId: generated.pack.id,
          title: 'Bài học kinh nghiệm - Cập nhật v2',
        },
      ),
    );
    expect(resavedWiki.noteId).toBe(savedWiki.noteId);
    expect(resavedWiki.revision).toBe(savedWiki.revision + 1);
    expect(resavedWiki.linkedToProject).toBe(true);

    // Org offboarding export preserves saved_wiki_note_id when it points to an org-visible note.
    const orgExportRows: Array<Record<string, unknown>> = [];
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'projects.project_handover_pack' },
      { actor: { type: 'system', component: 'org-export' }, orgId: org.orgId },
      async (raw) => {
        for (const line of (raw as { lines: string[] }).lines) orgExportRows.push(JSON.parse(line) as Record<string, unknown>);
      },
    );
    expect(orgExportRows.find((r) => r.id === generated.pack.id)?.saved_wiki_note_id).toBe(savedWiki.noteId);

    // Switching the project from org -> private MUST NOT write private retro into the previously shared org Wiki note!
    const secretAfterPrivate = 'PRIVATE-ONLY-RETRO-AFTER-SWITCH-9099';
    await exec(org.orgId, owner.userId, 'projects.project.update', {
      projectId,
      visibility: 'private',
    });
    await exec(org.orgId, owner.userId, 'projects.handover_pack.update', {
      projectId,
      packId: generated.pack.id,
      retroWhatToImprove: `${secretRetroImprove}\n${secretAfterPrivate}`,
    });
    const privateResavedWiki = zProjectHandoverPackSaveRetroToWikiResult.parse(
      await exec<ProjectHandoverPackSaveRetroToWikiResult>(
        org.orgId,
        owner.userId,
        'projects.handover_pack.save_retro_to_wiki',
        {
          projectId,
          packId: generated.pack.id,
        },
      ),
    );
    expect(privateResavedWiki.noteId).not.toBe(savedWiki.noteId);
    expect(privateResavedWiki.pack.savedWikiNoteId).toBe(privateResavedWiki.noteId);
    await withAdmin(async (c) => {
      const oldOrgNote = await c.query<{ body: string }>(
        `SELECT body FROM ludy_notes.note WHERE org_id = $1 AND id = $2`,
        [org.orgId, savedWiki.noteId],
      );
      expect(oldOrgNote.rows[0]?.body).not.toContain(secretAfterPrivate);
      const newPrivNote = await c.query<{ visibility: string; editable_by_org: boolean; body: string }>(
        `SELECT visibility, editable_by_org, body FROM ludy_notes.note WHERE org_id = $1 AND id = $2`,
        [org.orgId, privateResavedWiki.noteId],
      );
      expect(newPrivNote.rows[0]?.visibility).toBe('private');
      expect(newPrivNote.rows[0]?.editable_by_org).toBe(false);
      expect(newPrivNote.rows[0]?.body).toContain(secretAfterPrivate);
    });

    // Org offboarding export masks saved_wiki_note_id to null once it points to a private note.
    const privExportRows: Array<Record<string, unknown>> = [];
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'projects.project_handover_pack' },
      { actor: { type: 'system', component: 'org-export' }, orgId: org.orgId },
      async (raw) => {
        for (const line of (raw as { lines: string[] }).lines) privExportRows.push(JSON.parse(line) as Record<string, unknown>);
      },
    );
    expect(privExportRows.find((r) => r.id === generated.pack.id)?.saved_wiki_note_id).toBeNull();

    // When notes module is not installed, savedWikiNoteId is masked to null on reads and save_retro_to_wiki returns MODULE_OFF.
    const noNotesGet = zProjectHandoverPackMutateResult.parse(
      await rtNoNotes.query<ProjectHandoverPackMutateResult>(
        'projects.handover_pack.get',
        { projectId, packId: generated.pack.id },
        { actor: asUser(owner.userId), orgId: org.orgId },
      ),
    );
    expect(noNotesGet.pack.savedWikiNoteId).toBeNull();
    await expect(
      rtNoNotes.execute(
        'projects.handover_pack.save_retro_to_wiki',
        { projectId, packId: generated.pack.id },
        { actor: asUser(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });
  });

  it('enforces cross-org & private-project RLS isolation, DB triggers, member SET NULL, private Wiki scoping, and PDPL find/erase', async () => {
    const ownerA = await person('owner-hp-a');
    const creatorA = await person('creator-hp-a');
    const outsiderMemberA = await person('outsider-hp-a');
    const ownerB = await person('owner-hp-b');

    const orgA = await createOrg(rt, asUser(ownerA.userId), 'Handover Org A');
    const orgB = await createOrg(rt, asUser(ownerB.userId), 'Handover Org B');
    await inviteAndJoin(orgA.orgId, ownerA.userId, creatorA, 'member');
    await inviteAndJoin(orgA.orgId, ownerA.userId, outsiderMemberA, 'member');

    const piiEmail = `handover-pii-${randomUUID().slice(0, 8)}@example.com`;
    const privProj = await exec<{ projectId: string }>(orgA.orgId, ownerA.userId, 'projects.project.create', {
      name: `Private Audit for ${piiEmail}`,
      visibility: 'private',
      memberUserIds: [ownerA.userId, creatorA.userId],
    });
    const privId = privProj.projectId;

    // creatorA drafts a handover pack on the private project with PII in every text/JSONB field.
    const privDraft = zProjectHandoverPackMutateResult.parse(
      await exec<ProjectHandoverPackMutateResult>(orgA.orgId, creatorA.userId, 'projects.handover_pack.generate_draft', {
        projectId: privId,
        kind: 'completion',
      }),
    );
    await exec(orgA.orgId, creatorA.userId, 'projects.handover_pack.update', {
      projectId: privId,
      packId: privDraft.pack.id,
      clientSummaryMd: `Summary contacting ${piiEmail}`,
      retroWhatWentWell: `Well coordinated with ${piiEmail}`,
      retroWhatToImprove: `Follow up with ${piiEmail}`,
      retroActionItems: [{ title: `Email ${piiEmail}`, owner: piiEmail, createSop: false }],
    });

    // Private project Wiki save creates a private note (editableByOrg=false) so private project context never leaks to org Wiki.
    const privWiki = zProjectHandoverPackSaveRetroToWikiResult.parse(
      await exec<ProjectHandoverPackSaveRetroToWikiResult>(
        orgA.orgId,
        creatorA.userId,
        'projects.handover_pack.save_retro_to_wiki',
        { projectId: privId, packId: privDraft.pack.id },
      ),
    );
    await withAdmin(async (c) => {
      const noteRes = await c.query<{ visibility: string; editable_by_org: boolean }>(
        `SELECT visibility, editable_by_org FROM ludy_notes.note WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, privWiki.noteId],
      );
      expect(noteRes.rows[0]).toEqual({ visibility: 'private', editable_by_org: false });
      const auditRes = await c.query<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'projects.handover_pack.save_retro_to_wiki'
          ORDER BY occurred_at DESC, id DESC LIMIT 1`,
        [orgA.orgId],
      );
      expect(auditRes.rows[0]?.detail.noteId).toBeUndefined();
      expect(auditRes.rows[0]?.detail.savedNoteVisibility).toBe('private');
    });

    // Author (creatorA) sees their own private savedWikiNoteId; another private-project member (even org ownerA) sees null on get/list/update!
    const creatorGet = zProjectHandoverPackMutateResult.parse(
      await query<ProjectHandoverPackMutateResult>(orgA.orgId, creatorA.userId, 'projects.handover_pack.get', {
        projectId: privId,
        packId: privDraft.pack.id,
      }),
    );
    expect(creatorGet.pack.savedWikiNoteId).toBe(privWiki.noteId);

    const ownerGet = zProjectHandoverPackMutateResult.parse(
      await query<ProjectHandoverPackMutateResult>(orgA.orgId, ownerA.userId, 'projects.handover_pack.get', {
        projectId: privId,
        packId: privDraft.pack.id,
      }),
    );
    expect(ownerGet.pack.savedWikiNoteId).toBeNull();

    const ownerList = zProjectHandoverPackListResult.parse(
      await query<ProjectHandoverPackListResult>(orgA.orgId, ownerA.userId, 'projects.handover_pack.list', {
        projectId: privId,
      }),
    );
    expect(ownerList.packs.find((p) => p.id === privDraft.pack.id)?.savedWikiNoteId).toBeNull();

    const ownerUpdate = zProjectHandoverPackMutateResult.parse(
      await exec<ProjectHandoverPackMutateResult>(orgA.orgId, ownerA.userId, 'projects.handover_pack.update', {
        projectId: privId,
        packId: privDraft.pack.id,
        retroWhatWentWell: `Well coordinated with ${piiEmail}`,
      }),
    );
    expect(ownerUpdate.pack.savedWikiNoteId).toBeNull();

    // Org offboarding export under system context also masks saved_wiki_note_id pointing to creatorA's private note.
    const orgAExportRows: Array<Record<string, unknown>> = [];
    await workerRt.stream(
      'kernel.org.export.snapshot',
      { table: 'projects.project_handover_pack' },
      { actor: { type: 'system', component: 'org-export' }, orgId: orgA.orgId },
      async (raw) => {
        for (const line of (raw as { lines: string[] }).lines) orgAExportRows.push(JSON.parse(line) as Record<string, unknown>);
      },
    );
    expect(orgAExportRows.find((r) => r.id === privDraft.pack.id)?.saved_wiki_note_id).toBeNull();

    // Same-org non-member cannot read or mutate private project's handover packs (#2604 RLS).
    await expect(
      query(orgA.orgId, outsiderMemberA.userId, 'projects.handover_pack.list', { projectId: privId }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    // Cross-org user cannot read or mutate Org A's handover packs.
    await expect(
      query(orgB.orgId, ownerB.userId, 'projects.handover_pack.get', {
        projectId: privId,
        packId: privDraft.pack.id,
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    // Direct DB guards: unsealed ludy_app session fails fail-closed; template triggers & immutable/approval triggers fire.
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE ludy_app');
      const unsealed = await c.query(
        `SELECT id FROM ludy_projects.project_handover_pack WHERE id = $1`,
        [privDraft.pack.id],
      );
      expect(unsealed.rows).toEqual([]);
      await c.query('ROLLBACK');

      // 1) Template project rejects handover pack creation (404 at loadProject + 23514 at DB trigger).
      const tmplRes = await c.query<{ id: string }>(
        `INSERT INTO ludy_projects.project (org_id, name, is_template) VALUES ($1, 'Handover Template', true) RETURNING id`,
        [orgA.orgId],
      );
      const tmplId = tmplRes.rows[0]!.id;
      await expect(
        exec(orgA.orgId, ownerA.userId, 'projects.handover_pack.generate_draft', {
          projectId: tmplId,
          kind: 'completion',
        }),
      ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });
      await expect(
        c.query(
          `INSERT INTO ludy_projects.project_handover_pack (org_id, project_id, kind) VALUES ($1, $2, 'completion')`,
          [orgA.orgId, tmplId],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      // 2) Converting handover-pack-bearing project to template fails with 23514.
      await expect(
        c.query(`UPDATE ludy_projects.project SET is_template = true WHERE org_id = $1 AND id = $2`, [
          orgA.orgId,
          privId,
        ]),
      ).rejects.toMatchObject({ code: '23514' });

      // 3) Mutating immutable column `kind` fails with 42501.
      await expect(
        c.query(`UPDATE ludy_projects.project_handover_pack SET kind = 'retainer_end' WHERE org_id = $1 AND id = $2`, [
          orgA.orgId,
          privDraft.pack.id,
        ]),
      ).rejects.toMatchObject({ code: '42501' });
    });

    // Non-manager raw SQL attempts to self-approve or tamper with snapshot_json are blocked by DB trigger (42501).
    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE ludy_app');
      await enterUser(c, creatorA.userId, orgA.orgId);
      await expect(
        c.query(
          `UPDATE ludy_projects.project_handover_pack
              SET status = 'approved', approved_by = $3, approved_at = now()
            WHERE org_id = $1 AND id = $2`,
          [orgA.orgId, privDraft.pack.id, creatorA.userId],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await c.query('ROLLBACK');
    });

    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE ludy_app');
      await enterUser(c, creatorA.userId, orgA.orgId);
      await expect(
        c.query(
          `UPDATE ludy_projects.project_handover_pack
              SET snapshot_json = '{"tampered":true}'::jsonb
            WHERE org_id = $1 AND id = $2`,
          [orgA.orgId, privDraft.pack.id],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await c.query('ROLLBACK');
    });

    // Approve pack so we verify non-manager cannot clear approved_by or DELETE approved row, while PDPL erase succeeds.
    await exec(orgA.orgId, ownerA.userId, 'projects.handover_pack.approve', {
      projectId: privId,
      packId: privDraft.pack.id,
    });

    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE ludy_app');
      await enterUser(c, creatorA.userId, orgA.orgId);
      await expect(
        c.query(
          `UPDATE ludy_projects.project_handover_pack
              SET approved_by = NULL
            WHERE org_id = $1 AND id = $2`,
          [orgA.orgId, privDraft.pack.id],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await c.query('ROLLBACK');
    });

    await withAdmin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE ludy_app');
      await enterUser(c, creatorA.userId, orgA.orgId);
      await expect(
        c.query(
          `DELETE FROM ludy_projects.project_handover_pack
            WHERE org_id = $1 AND id = $2`,
          [orgA.orgId, privDraft.pack.id],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await c.query('ROLLBACK');
    });

    // Removing creatorA sets created_by = NULL cleanly via ON DELETE SET NULL without trigger refusal.
    await rt.execute(
      'kernel.member.remove',
      { userId: creatorA.userId },
      { actor: asMfa(ownerA.userId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await withAdmin(async (c) => {
      const row = await c.query<{ created_by: string | null }>(
        `SELECT created_by FROM ludy_projects.project_handover_pack WHERE org_id = $1 AND id = $2`,
        [orgA.orgId, privDraft.pack.id],
      );
      expect(row.rows[0]?.created_by).toBeNull();
    });

    // PDPL find detects all 5 PII columns on project_handover_pack.
    const found = await rt.execute<{ matches: Array<{ column: string; rows: number }> }>(
      'kernel.personal_data.find',
      { value: piiEmail },
      { actor: asMfa(ownerA.userId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const cols = found.matches.map((m) => m.column);
    expect(cols).toContain('ludy_projects.project_handover_pack.snapshot_json');
    expect(cols).toContain('ludy_projects.project_handover_pack.client_summary_md');
    expect(cols).toContain('ludy_projects.project_handover_pack.retro_what_went_well');
    expect(cols).toContain('ludy_projects.project_handover_pack.retro_what_to_improve');
    expect(cols).toContain('ludy_projects.project_handover_pack.retro_action_items');

    // PDPL erase redacts all 5 columns cleanly even on an approved pack.
    await rt.execute(
      'kernel.personal_data.erase',
      { value: piiEmail },
      { actor: asMfa(ownerA.userId), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    const afterErase = zProjectHandoverPackMutateResult.parse(
      await query<ProjectHandoverPackMutateResult>(orgA.orgId, ownerA.userId, 'projects.handover_pack.get', {
        projectId: privId,
        packId: privDraft.pack.id,
      }),
    );
    expect(afterErase.pack.clientSummaryMd).not.toContain(piiEmail);
    expect(afterErase.pack.retroWhatWentWell).not.toContain(piiEmail);
    expect(afterErase.pack.retroWhatToImprove).not.toContain(piiEmail);
    expect(JSON.stringify(afterErase.pack.retroActionItems)).not.toContain(piiEmail);
    expect(JSON.stringify(afterErase.pack.snapshot)).not.toContain(piiEmail);
  });
});
