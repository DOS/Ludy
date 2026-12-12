// SPDX-License-Identifier: AGPL-3.0-only
// Wave 17B Slice 2 (Refs #8347, Refs #8338): 1-click unbilled time -> Finance draft sales invoice handoff:
//   - projects.time.invoice_handoff exact decimal.js aggregation (excluding non-billable, running, already-billed)
//   - projects.time.mark_billed anti-double-billing (409 TIME_ENTRY_ALREADY_BILLED), 422 TIME_ENTRY_NOT_BILLABLE, 404 TIME_ENTRY_NOT_FOUND
//   - billed mutation/delete guards on projects.time.update & projects.time.delete
//   - projects.time.unmark_billed restoring unbilled totals and editability
//   - RBAC (member/viewer refused 403), org_id tenancy isolation, and #2604 private-project RLS.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectTimeInvoiceHandoffResult,
  zProjectTimeMarkBilledResult,
  zProjectTimeSummaryResult,
  zProjectTimeUnmarkBilledResult,
  type PersonalDataErasure,
  type PersonalDataResult,
  type ProjectTimeInvoiceHandoffResult,
  type ProjectTimeMarkBilledResult,
  type ProjectTimeMutateResult,
  type ProjectTimeStartResult,
  type ProjectTimeSummaryResult,
  type ProjectTimeUnmarkBilledResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Wave 17B Slice 2: unbilled time -> Finance draft invoice handoff (Refs #8347, #8338)', () => {
  const dbName = `ludy_test_proj_billing_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const, sessionId: randomUUID() });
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
    const email = `${tag}-${randomUUID().slice(0, 8)}@proj-billing.test`;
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

  async function seedParty(orgId: string, name: string): Promise<string> {
    return withAdmin(async (c) => {
      const res = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, kind, name) VALUES ($1, 'organization', $2) RETURNING id`,
        [orgId, name],
      );
      return res.rows[0]!.id;
    });
  }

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

  it('aggregates exact decimal.js unbilled time, enforces anti-double-billing & billed guards, and unmarks cleanly', async () => {
    const owner = await person('owner-billing');
    const org = await createOrg(rt, asUser(owner.userId), 'Billing Studio');
    const clientPartyId = await seedParty(org.orgId, 'Khách hàng Alpha');

    const { projectId } = await exec<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
      name: 'Triển khai ERP',
      billingMode: 'time_and_materials',
      budgetAmount: '5000000.00',
      budgetCurrency: 'VND',
      clientPartyId,
    });

    // Non-billable completed entry (must be excluded from handoff and rejected by mark_billed).
    const nonBillable = await exec<ProjectTimeMutateResult>(org.orgId, owner.userId, 'projects.time.log', {
      projectId,
      startedAt: '2026-11-10T01:00:00.000Z',
      durationMinutes: 60,
      billable: false,
      hourlyRate: '500000.00',
      note: 'Họp nội bộ',
    });

    // Running billable timer (must be excluded from handoff and rejected by mark_billed).
    const running = await exec<ProjectTimeStartResult>(org.orgId, owner.userId, 'projects.time.start', {
      projectId,
      billable: true,
      hourlyRate: '500000.00',
    });

    // Fractional completed billable entries: 20m + 40m at 100000.00/h -> 33333.33 + 66666.67 = 100000.00 (1.00 h).
    const billable1 = await exec<ProjectTimeMutateResult>(org.orgId, owner.userId, 'projects.time.log', {
      projectId,
      startedAt: '2026-11-10T03:00:00.000Z',
      durationMinutes: 20,
      billable: true,
      hourlyRate: '100000.00',
      note: 'Phân tích yêu cầu',
    });
    const billable2 = await exec<ProjectTimeMutateResult>(org.orgId, owner.userId, 'projects.time.log', {
      projectId,
      startedAt: '2026-11-10T04:00:00.000Z',
      durationMinutes: 40,
      billable: true,
      hourlyRate: '100000.00',
      note: 'Cấu hình phân hệ',
    });

    // Query handoff without entryIds: picks only completed unbilled billable entries.
    const handoff = zProjectTimeInvoiceHandoffResult.parse(
      await query<ProjectTimeInvoiceHandoffResult>(org.orgId, owner.userId, 'projects.time.invoice_handoff', {
        projectId,
      }),
    );
    expect(handoff.projectId).toBe(projectId);
    expect(handoff.projectName).toBe('Triển khai ERP');
    expect(handoff.clientPartyId).toBe(clientPartyId);
    expect(handoff.budgetCurrency).toBe('VND');
    expect(handoff.entryCount).toBe(2);
    expect(handoff.entryIds).toEqual([billable1.entry.id, billable2.entry.id]);
    expect(handoff.totalMinutes).toBe(60);
    expect(handoff.totalHours).toBe('1.00');
    expect(handoff.totalAmount).toBe('100000.00');
    expect(handoff.effectiveUnitPrice).toBe('100000.00');
    expect(handoff.suggestedRef).toMatch(/^TIME-[A-F0-9]{8}-\d{8}$/);
    expect(handoff.truncated).toBe(false);

    // Subset entryIds filter works cleanly.
    const subsetHandoff = await query<ProjectTimeInvoiceHandoffResult>(
      org.orgId,
      owner.userId,
      'projects.time.invoice_handoff',
      { projectId, entryIds: [billable1.entry.id] },
    );
    expect(subsetHandoff.entryCount).toBe(1);
    expect(subsetHandoff.totalMinutes).toBe(20);
    expect(subsetHandoff.totalHours).toBe('0.33');
    expect(subsetHandoff.totalAmount).toBe('33333.33');

    // Summary reflects unbilled totals before marking billed.
    const summaryBefore = zProjectTimeSummaryResult.parse(
      await query<ProjectTimeSummaryResult>(org.orgId, owner.userId, 'projects.time.summary', { projectId }),
    );
    expect(summaryBefore.totals.unbilledBillableMinutes).toBe(60);
    expect(summaryBefore.totals.unbilledBillableAmount).toBe('100000.00');
    expect(summaryBefore.budgetSummary?.unbilledAmount).toBe('100000.00');

    // Non-billable and running entries are rejected with 422 TIME_ENTRY_NOT_BILLABLE.
    await expect(
      exec(org.orgId, owner.userId, 'projects.time.mark_billed', {
        projectId,
        entryIds: [nonBillable.entry.id],
        invoiceRef: 'HD-2026-001',
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_NOT_BILLABLE', status: 422 });
    await expect(
      exec(org.orgId, owner.userId, 'projects.time.mark_billed', {
        projectId,
        entryIds: [running.entry.id],
        invoiceRef: 'HD-2026-001',
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_NOT_BILLABLE', status: 422 });

    // Unknown entry ID is rejected with 404 TIME_ENTRY_NOT_FOUND.
    await expect(
      exec(org.orgId, owner.userId, 'projects.time.mark_billed', {
        projectId,
        entryIds: [randomUUID()],
        invoiceRef: 'HD-2026-001',
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_NOT_FOUND', status: 404 });

    // Mark both billable entries as billed.
    const marked = zProjectTimeMarkBilledResult.parse(
      await exec<ProjectTimeMarkBilledResult>(org.orgId, owner.userId, 'projects.time.mark_billed', {
        projectId,
        entryIds: [billable1.entry.id, billable2.entry.id],
        invoiceRef: 'HD-2026-001',
      }),
    );
    expect(marked.markedCount).toBe(2);
    expect(marked.invoiceRef).toBe('HD-2026-001');
    expect(marked.billedAt).toBeTruthy();

    // Anti-double-billing: re-marking any already-billed entry fails with 409 TIME_ENTRY_ALREADY_BILLED.
    await expect(
      exec(org.orgId, owner.userId, 'projects.time.mark_billed', {
        projectId,
        entryIds: [billable1.entry.id],
        invoiceRef: 'HD-2026-002',
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_ALREADY_BILLED', status: 409 });

    // Handoff now returns 0 unbilled entries; summary unbilled drops to 0.00.
    const handoffAfter = await query<ProjectTimeInvoiceHandoffResult>(
      org.orgId,
      owner.userId,
      'projects.time.invoice_handoff',
      { projectId },
    );
    expect(handoffAfter.entryCount).toBe(0);
    expect(handoffAfter.totalAmount).toBe('0.00');

    const summaryAfter = await query<ProjectTimeSummaryResult>(org.orgId, owner.userId, 'projects.time.summary', {
      projectId,
    });
    expect(summaryAfter.totals.unbilledBillableMinutes).toBe(0);
    expect(summaryAfter.totals.unbilledBillableAmount).toBe('0.00');
    expect(summaryAfter.budgetSummary?.unbilledAmount).toBe('0.00');
    const billedRow = summaryAfter.entries.find((e) => e.id === billable1.entry.id);
    expect(billedRow?.invoiceRef).toBe('HD-2026-001');
    expect(billedRow?.billedAt).not.toBeNull();

    // Billed mutation & delete guards: changing billable/hourlyRate/duration or deleting must fail 409.
    await expect(
      exec(org.orgId, owner.userId, 'projects.time.update', {
        projectId,
        entryId: billable1.entry.id,
        billable: false,
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_ALREADY_BILLED', status: 409 });
    await expect(
      exec(org.orgId, owner.userId, 'projects.time.update', {
        projectId,
        entryId: billable1.entry.id,
        hourlyRate: '200000.00',
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_ALREADY_BILLED', status: 409 });
    await expect(
      exec(org.orgId, owner.userId, 'projects.time.update', {
        projectId,
        entryId: billable1.entry.id,
        durationMinutes: 30,
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_ALREADY_BILLED', status: 409 });
    await expect(
      exec(org.orgId, owner.userId, 'projects.time.delete', {
        projectId,
        entryId: billable1.entry.id,
      }),
    ).rejects.toMatchObject({ code: 'TIME_ENTRY_ALREADY_BILLED', status: 409 });

    // Non-billing note edit on a billed entry remains allowed and preserves billed state.
    const noteUpdated = await exec<ProjectTimeMutateResult>(org.orgId, owner.userId, 'projects.time.update', {
      projectId,
      entryId: billable1.entry.id,
      note: 'Ghi chú bổ sung sau khi lập nháp',
    });
    expect(noteUpdated.entry.invoiceRef).toBe('HD-2026-001');
    expect(noteUpdated.entry.note).toBe('Ghi chú bổ sung sau khi lập nháp');

    // Unmark billable1: restores unbilled totals and allows editing again.
    const unmarked = zProjectTimeUnmarkBilledResult.parse(
      await exec<ProjectTimeUnmarkBilledResult>(org.orgId, owner.userId, 'projects.time.unmark_billed', {
        projectId,
        entryIds: [billable1.entry.id],
      }),
    );
    expect(unmarked.unmarkedCount).toBe(1);
    expect(unmarked.entryIds).toEqual([billable1.entry.id]);

    const summaryRestored = await query<ProjectTimeSummaryResult>(org.orgId, owner.userId, 'projects.time.summary', {
      projectId,
    });
    expect(summaryRestored.totals.unbilledBillableMinutes).toBe(20);
    expect(summaryRestored.totals.unbilledBillableAmount).toBe('33333.33');
    expect(summaryRestored.budgetSummary?.unbilledAmount).toBe('33333.33');

    // Now editing hourlyRate on unmarked entry succeeds cleanly.
    const rateUpdated = await exec<ProjectTimeMutateResult>(org.orgId, owner.userId, 'projects.time.update', {
      projectId,
      entryId: billable1.entry.id,
      hourlyRate: '150000.00',
    });
    expect(rateUpdated.entry.hourlyRate).toBe('150000.00');
    expect(rateUpdated.entry.billedAt).toBeNull();
  });

  it('enforces RBAC, org_id tenancy isolation, and #2604 private-project RLS on billing handoff commands', async () => {
    const ownerA = await person('owner-a');
    const memberA = await person('member-a');
    const viewerA = await person('viewer-a');
    const ownerB = await person('owner-b');

    const orgA = await createOrg(rt, asUser(ownerA.userId), 'Org A Billing');
    const orgB = await createOrg(rt, asUser(ownerB.userId), 'Org B Billing');

    await inviteAndJoin(orgA.orgId, ownerA.userId, memberA, 'member');
    await inviteAndJoin(orgA.orgId, ownerA.userId, viewerA, 'viewer');

    // Shared org project owned by ownerA.
    const { projectId: orgProjId } = await exec<{ projectId: string }>(orgA.orgId, ownerA.userId, 'projects.project.create', {
      name: 'Shared Retainer',
    });
    const entryA = await exec<ProjectTimeMutateResult>(orgA.orgId, ownerA.userId, 'projects.time.log', {
      projectId: orgProjId,
      startedAt: '2026-11-11T02:00:00.000Z',
      durationMinutes: 60,
      billable: true,
      hourlyRate: '500000.00',
    });

    // Plain member (non-owner) and viewer are refused 403 FORBIDDEN on mark_billed and unmark_billed.
    await expect(
      exec(orgA.orgId, memberA.userId, 'projects.time.mark_billed', {
        projectId: orgProjId,
        entryIds: [entryA.entry.id],
        invoiceRef: 'HD-FORBIDDEN',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      exec(orgA.orgId, viewerA.userId, 'projects.time.mark_billed', {
        projectId: orgProjId,
        entryIds: [entryA.entry.id],
        invoiceRef: 'HD-VIEWER',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Owner marks billed; plain member and viewer still refused 403 on unmark_billed.
    await exec(orgA.orgId, ownerA.userId, 'projects.time.mark_billed', {
      projectId: orgProjId,
      entryIds: [entryA.entry.id],
      invoiceRef: 'HD-OK-1',
    });
    await expect(
      exec(orgA.orgId, memberA.userId, 'projects.time.unmark_billed', {
        projectId: orgProjId,
        entryIds: [entryA.entry.id],
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Private project owned by ownerA (memberA is NOT a member -> #2604 RLS hides it as 404).
    const { projectId: privProjId } = await exec<{ projectId: string }>(orgA.orgId, ownerA.userId, 'projects.project.create', {
      name: 'Confidential Advisory',
      visibility: 'private',
    });
    const privEntry = await exec<ProjectTimeMutateResult>(orgA.orgId, ownerA.userId, 'projects.time.log', {
      projectId: privProjId,
      startedAt: '2026-11-11T04:00:00.000Z',
      durationMinutes: 90,
      billable: true,
      hourlyRate: '400000.00',
    });

    await expect(
      query(orgA.orgId, memberA.userId, 'projects.time.invoice_handoff', { projectId: privProjId }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });
    await expect(
      exec(orgA.orgId, memberA.userId, 'projects.time.mark_billed', {
        projectId: privProjId,
        entryIds: [privEntry.entry.id],
        invoiceRef: 'HD-LEAK',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });

    // Cross-org isolation: Org B cannot read or mutate Org A's project billing.
    await expect(
      query(orgB.orgId, ownerB.userId, 'projects.time.invoice_handoff', { projectId: orgProjId }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });
    await expect(
      exec(orgB.orgId, ownerB.userId, 'projects.time.mark_billed', {
        projectId: orgProjId,
        entryIds: [entryA.entry.id],
        invoiceRef: 'HD-CROSS-ORG',
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });
    await expect(
      exec(orgB.orgId, ownerB.userId, 'projects.time.unmark_billed', {
        projectId: orgProjId,
        entryIds: [entryA.entry.id],
      }),
    ).rejects.toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });
  });

  it('accepts Vietnamese spaced invoiceRef without leaking raw text to audit_event/outbox_event and supports PDPL erase', async () => {
    const owner = await person('owner-pdpl-ref');
    const org = await createOrg(rt, asUser(owner.userId), 'PDPL Ref Org');
    const { projectId } = await exec<{ projectId: string }>(org.orgId, owner.userId, 'projects.project.create', {
      name: 'Dự án Tư vấn Thuế',
    });

    const logged = await exec<ProjectTimeMutateResult>(org.orgId, owner.userId, 'projects.time.log', {
      projectId,
      startedAt: '2026-11-12T02:00:00.000Z',
      durationMinutes: 60,
      billable: true,
      hourlyRate: '300000.00',
      note: 'Tư vấn trực tiếp',
    });

    const vietnameseRef = 'Hóa đơn tháng 12 - 0909123456';
    const marked = zProjectTimeMarkBilledResult.parse(
      await exec<ProjectTimeMarkBilledResult>(org.orgId, owner.userId, 'projects.time.mark_billed', {
        projectId,
        entryIds: [logged.entry.id],
        invoiceRef: vietnameseRef,
      }),
    );
    expect(marked.markedCount).toBe(1);
    expect(marked.invoiceRef).toBe(vietnameseRef);

    // Neither audit_event.detail nor outbox_event.payload may contain the raw invoiceRef.
    await withAdmin(async (c) => {
      const audits = await c.query<{ detail: string }>(
        `SELECT detail::text AS detail
           FROM ludy_kernel.audit_event
          WHERE org_id = $1 AND command = 'projects.time.mark_billed'`,
        [org.orgId],
      );
      expect(audits.rows.length).toBeGreaterThanOrEqual(1);
      for (const row of audits.rows) {
        expect(row.detail).not.toContain('Hóa đơn tháng 12');
        expect(row.detail).not.toContain('0909123456');
        expect(row.detail).not.toContain('invoiceRef');
      }

      const events = await c.query<{ payload: string }>(
        `SELECT payload::text AS payload
           FROM ludy_kernel.outbox_event
          WHERE org_id = $1 AND type = 'projects.time.marked_billed'`,
        [org.orgId],
      );
      expect(events.rows.length).toBeGreaterThanOrEqual(1);
      for (const row of events.rows) {
        expect(row.payload).not.toContain('Hóa đơn tháng 12');
        expect(row.payload).not.toContain('0909123456');
        expect(row.payload).not.toContain('invoiceRef');
      }
    });

    // PDPL find + erase redacts mentions in ludy_projects.time_entry.invoice_ref while preserving billed_at pair constraint.
    const foundPd = await rt.execute<PersonalDataResult>(
      'kernel.personal_data.find',
      { value: '0909123456' },
      { actor: asUser(owner.userId), orgId: org.orgId },
    );
    expect(
      foundPd.matches.some((m) => m.column === 'ludy_projects.time_entry.invoice_ref' && m.rowId === logged.entry.id),
    ).toBe(true);

    const erasedPd = await rt.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: '0909123456' },
      { actor: asMfa(owner.userId), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(erasedPd.erased.find((e) => e.column === 'ludy_projects.time_entry.invoice_ref')?.rows).toBe(1);

    const afterErase = await query<ProjectTimeSummaryResult>(org.orgId, owner.userId, 'projects.time.summary', {
      projectId,
    });
    const entryAfter = afterErase.entries.find((e) => e.id === logged.entry.id);
    expect(entryAfter?.billedAt).not.toBeNull();
    expect(entryAfter?.invoiceRef).toContain('[đã xóa]');
    expect(entryAfter?.invoiceRef).not.toContain('0909123456');
  });
});
