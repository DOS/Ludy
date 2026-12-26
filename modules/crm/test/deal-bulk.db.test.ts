// SPDX-License-Identifier: AGPL-3.0-only
// Database tests for crm.deal.bulk_update (#11030):
// atomic move_stage (open/won/lost, lostReason, sort_key + rebalance, deal_stage_history, referral_won_at),
// reassign_owner, set_close_date, closeNextSteps per changed deal, deduplication & deadlock-safe ID lock ordering,
// viewer/MCP/system 403 guards, strict cross-org isolation (skippedIds), and single zero-PII audit row.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  DEAL_BULK_MAX,
  REBALANCE_AT,
  isSortKey,
  type Deal,
  type DealBulkUpdateResult,
  type PipelineStage,
  type Quote,
  type QuoteDecided,
  type QuoteSent,
  type SalesOrderSummary,
} from '@ludy/kernel-contract';
import { Runtime, type Actor } from '@ludy/kernel-runtime';
import { crmCommands, crmManifest, crmQueries } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('crm.deal.bulk_update on PostgreSQL (#11030)', () => {
  const dbName = `ludy_test_crm_deal_bulk_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let workerPool: PoolHandle;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const identity = (prefix: string, displayName: string | null = null) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${prefix}-${randomUUID().slice(0, 8)}@deal-bulk.example`,
      name: displayName,
    });

  async function createTestOrg() {
    const owner = await identity('owner', 'Nguyễn Chủ Doanh Nghiệp');
    const { orgId } = await createOrg(rt, asUser(owner), `Deal Bulk Org ${randomUUID().slice(0, 6)}`);
    const admin = await identity('admin', 'Phạm Quản Trị');
    const member = await identity('member', 'Trần Nhân Viên');
    const viewer = await identity('viewer', 'Lê Người Xem');
    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
      [orgId, admin, member, viewer],
    );
    const stages = await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(owner), orgId, idempotencyKey: randomUUID() });
    const { partyId } = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'organization', name: `Khách hàng ${randomUUID().slice(0, 6)}` },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    return { orgId, owner, admin, member, viewer, stages, partyId };
  }

  type OrgCtx = Awaited<ReturnType<typeof createTestOrg>>;

  const exec = <T>(o: OrgCtx, name: string, input: unknown, actor: Actor = asUser(o.owner)) =>
    rt.execute<T>(name, input, { actor, orgId: o.orgId, idempotencyKey: randomUUID() });

  async function makeDeal(
    o: OrgCtx,
    opts: { title: string; amount?: string; expectedClose?: string | null; ownerUserId?: string | null; referredByPartyId?: string | null },
  ): Promise<Deal> {
    return exec<Deal>(o, 'crm.deal.create', {
      partyId: o.partyId,
      title: opts.title,
      amount: opts.amount ?? '15000000',
      expectedClose: opts.expectedClose ?? null,
      ...(opts.ownerUserId !== undefined ? { ownerUserId: opts.ownerUserId } : {}),
      ...(opts.referredByPartyId !== undefined ? { referredByPartyId: opts.referredByPartyId } : {}),
    });
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    appPool = createPool({ connectionString: app.toString(), max: 6 });
    db = createDb(appPool);
    rt = new Runtime(db, { manifests: [kernelManifest.tables, crmManifest.tables] }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
    const worker = new URL(adminUrl);
    worker.username = 'ludy_worker';
    worker.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: worker.toString(), max: 2 });
    const workerDb = createDb(workerPool);
    workerRt = new Runtime(workerDb, { manifests: [kernelManifest.tables, crmManifest.tables] }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  });

  afterAll(async () => {
    await workerPool?.end();
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('atomically moves stages (open, won with referral_won_at, lost with reason), records stage history, closes moot Dy next steps, and writes 1 zero-PII audit row', async () => {
    const o = await createTestOrg();
    const referrer = await exec<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Người Giới Thiệu Canary',
    });
    const quoteStage = o.stages.find((s) => s.kind === 'open' && s.position === 3)!;
    const wonStage = o.stages.find((s) => s.kind === 'won')!;
    const lostStage = o.stages.find((s) => s.kind === 'lost')!;

    const canaryTitle = 'SecretDealTitleCanary991';
    const canaryLostReason = 'SecretLostReasonCanary882';
    const d1 = await makeDeal(o, { title: `${canaryTitle} A`, amount: '25000000', referredByPartyId: referrer.partyId });
    const d2 = await makeDeal(o, { title: `${canaryTitle} B`, amount: '35000000' });

    // Seed open Dy next steps for both deals to verify bulk move closes them inside the same transaction.
    await adminPool.query(
      `INSERT INTO ludy_crm.deal_next_step (org_id, deal_id, reason, assignee_user_id, since_on, raised_at, status)
       VALUES ($1, $2, 'no_activity', $4, '2026-12-01', now(), 'open'),
              ($1, $3, 'past_close', $4, '2026-12-02', now(), 'open')`,
      [o.orgId, d1.id, d2.id, o.owner],
    );

    // Send duplicate and unsorted IDs: handler deduplicates and sorts ascending.
    const unsortedWithDup = [d2.id, d1.id, d2.id];
    const moveRes = await exec<DealBulkUpdateResult>(o, 'crm.deal.bulk_update', {
      action: 'move_stage',
      dealIds: unsortedWithDup,
      stageId: quoteStage.id,
    });
    const expectedSorted = [d1.id, d2.id].sort();
    expect(moveRes).toEqual({ updatedIds: expectedSorted, skippedIds: [] });

    const { rows: afterMove } = await adminPool.query<{ id: string; stage_id: string; version: number; closed_at: Date | null; sort_key: string }>(
      `SELECT id, stage_id, version, closed_at, sort_key FROM ludy_crm.deal WHERE org_id = $1 AND id = ANY($2::uuid[]) ORDER BY id ASC`,
      [o.orgId, expectedSorted],
    );
    expect(afterMove).toHaveLength(2);
    for (const row of afterMove) {
      expect(row.stage_id).toBe(quoteStage.id);
      expect(row.version).toBe(2);
      expect(row.closed_at).toBeNull();
      expect(isSortKey(row.sort_key)).toBe(true);
    }
    expect(afterMove[0]!.sort_key < afterMove[1]!.sort_key).toBe(true);

    // Stage history recorded for both deals.
    const { rows: historyRows } = await adminPool.query<{ deal_id: string; from_stage_id: string; to_stage_id: string }>(
      `SELECT deal_id, from_stage_id, to_stage_id FROM ludy_crm.deal_stage_history WHERE org_id = $1 AND to_stage_id = $2 ORDER BY deal_id ASC`,
      [o.orgId, quoteStage.id],
    );
    expect(historyRows).toHaveLength(2);

    // Moot Dy next steps closed with deal_moved.
    const { rows: stepRows } = await adminPool.query<{ deal_id: string; status: string; closed_reason: string | null }>(
      `SELECT deal_id, status, closed_reason FROM ludy_crm.deal_next_step WHERE org_id = $1 ORDER BY deal_id ASC`,
      [o.orgId],
    );
    expect(stepRows.every((s) => s.status === 'closed' && s.closed_reason === 'deal_moved')).toBe(true);

    // Moving to lost with optional lostReason closes deals and stores lost_reason, while keeping zero PII in audit.
    const lostRes = await exec<DealBulkUpdateResult>(o, 'crm.deal.bulk_update', {
      action: 'move_stage',
      dealIds: [d1.id, d2.id],
      stageId: lostStage.id,
      lostReason: canaryLostReason,
    });
    expect(lostRes.updatedIds).toEqual(expectedSorted);

    const { rows: afterLost } = await adminPool.query<{ id: string; closed_at: Date | null; lost_reason: string | null; version: number }>(
      `SELECT id, closed_at, lost_reason, version FROM ludy_crm.deal WHERE org_id = $1 AND id = ANY($2::uuid[]) ORDER BY id ASC`,
      [o.orgId, expectedSorted],
    );
    for (const row of afterLost) {
      expect(row.closed_at).not.toBeNull();
      expect(row.lost_reason).toBe(canaryLostReason);
      expect(row.version).toBe(3);
    }

    // Re-running move_stage to the same lost stage with the same lostReason is idempotent (all skipped, zero duplicate history).
    const noopRes = await exec<DealBulkUpdateResult>(o, 'crm.deal.bulk_update', {
      action: 'move_stage',
      dealIds: [d1.id, d2.id],
      stageId: lostStage.id,
      lostReason: canaryLostReason,
    });
    expect(noopRes).toEqual({ updatedIds: [], skippedIds: expectedSorted });

    // Moving to won stamps referral_won_at on d1 and clears lost_reason.
    const wonRes = await exec<DealBulkUpdateResult>(o, 'crm.deal.bulk_update', {
      action: 'move_stage',
      dealIds: [d1.id],
      stageId: wonStage.id,
    });
    expect(wonRes).toEqual({ updatedIds: [d1.id], skippedIds: [] });
    const { rows: wonRows } = await adminPool.query<{ lost_reason: string | null; closed_at: Date | null; referral_won_at: Date | null }>(
      `SELECT lost_reason, closed_at, referral_won_at FROM ludy_crm.deal WHERE org_id = $1 AND id = $2`,
      [o.orgId, d1.id],
    );
    expect(wonRows[0]!.lost_reason).toBeNull();
    expect(wonRows[0]!.closed_at).not.toBeNull();
    expect(wonRows[0]!.referral_won_at).not.toBeNull();

    // Rejects lostReason when target stage is not lost.
    await expect(
      exec(o, 'crm.deal.bulk_update', {
        action: 'move_stage',
        dealIds: [d2.id],
        stageId: quoteStage.id,
        lostReason: 'Not allowed here',
      }),
    ).rejects.toMatchObject({ code: 'DEAL_LOST_REASON_INVALID', status: 422 });

    // Exactly 1 succeeded audit row per bulk command invocation, with zero PII/titles/amounts/lostReason across all audit rows.
    const { rows: audits } = await adminPool.query<{ outcome: string; detail: Record<string, unknown> }>(
      `SELECT outcome, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.deal.bulk_update' ORDER BY id ASC`,
      [o.orgId],
    );
    const okAudits = audits.filter((a) => a.outcome === 'ok');
    expect(okAudits).toHaveLength(4);
    expect(okAudits[0]!.detail).toMatchObject({
      action: 'move_stage',
      dealIds: expectedSorted,
      skippedIds: [],
      count: 2,
      toStageId: quoteStage.id,
    });
    const serializedAudits = JSON.stringify(audits);
    expect(serializedAudits).not.toContain(canaryTitle);
    expect(serializedAudits).not.toContain(canaryLostReason);
    expect(serializedAudits).not.toContain('25000000');
  });

  it('rebalances long sort_keys cleanly on move_stage when target stage keys exceed REBALANCE_AT', async () => {
    const o = await createTestOrg();
    const openStage2 = o.stages.find((s) => s.kind === 'open' && s.position === 2)!;
    const existing = await makeDeal(o, { title: 'Existing In Target' });
    await exec(o, 'crm.deal.move', { dealId: existing.id, version: existing.version, stageId: openStage2.id });
    // Force an overlong sort_key on the existing row in openStage2.
    await adminPool.query(
      `UPDATE ludy_crm.deal SET sort_key = $3 WHERE org_id = $1 AND id = $2`,
      [o.orgId, existing.id, 'z'.repeat(REBALANCE_AT + 4)],
    );

    const moving1 = await makeDeal(o, { title: 'Moving 1' });
    const moving2 = await makeDeal(o, { title: 'Moving 2' });
    const res = await exec<DealBulkUpdateResult>(o, 'crm.deal.bulk_update', {
      action: 'move_stage',
      dealIds: [moving1.id, moving2.id],
      stageId: openStage2.id,
    });
    expect(res.updatedIds).toEqual([moving1.id, moving2.id].sort());

    const { rows } = await adminPool.query<{ id: string; sort_key: string }>(
      `SELECT id, sort_key FROM ludy_crm.deal WHERE org_id = $1 AND stage_id = $2 ORDER BY sort_key ASC, id ASC`,
      [o.orgId, openStage2.id],
    );
    expect(rows).toHaveLength(3);
    expect(rows[0]!.id).toBe(existing.id);
    for (const r of rows) {
      expect(isSortKey(r.sort_key)).toBe(true);
      expect(r.sort_key.length).toBeLessThanOrEqual(4);
    }
    expect(rows[0]!.sort_key < rows[1]!.sort_key).toBe(true);
    expect(rows[1]!.sort_key < rows[2]!.sort_key).toBe(true);
  });

  it('reassigns owner (and unassigns to null), sets/clears expectedClose, and closes moot next steps', async () => {
    const o = await createTestOrg();
    const d1 = await makeDeal(o, { title: 'Deal Owner 1', ownerUserId: o.owner, expectedClose: '2026-12-15' });
    const d2 = await makeDeal(o, { title: 'Deal Owner 2', ownerUserId: o.owner, expectedClose: null });

    await adminPool.query(
      `INSERT INTO ludy_crm.deal_next_step (org_id, deal_id, reason, assignee_user_id, since_on, raised_at, status)
       VALUES ($1, $2, 'no_activity', $3, '2026-12-01', now(), 'open')`,
      [o.orgId, d1.id, o.owner],
    );

    // Member can run bulk reassign_owner.
    const reassignRes = await exec<DealBulkUpdateResult>(
      o,
      'crm.deal.bulk_update',
      { action: 'reassign_owner', dealIds: [d1.id, d2.id], ownerUserId: o.member },
      asUser(o.member),
    );
    expect(reassignRes).toEqual({ updatedIds: [d1.id, d2.id].sort(), skippedIds: [] });

    const { rows: afterReassign } = await adminPool.query<{ id: string; owner_user_id: string | null; version: number }>(
      `SELECT id, owner_user_id, version FROM ludy_crm.deal WHERE org_id = $1 AND id = ANY($2::uuid[]) ORDER BY id ASC`,
      [o.orgId, [d1.id, d2.id]],
    );
    expect(afterReassign.every((r) => r.owner_user_id === o.member && r.version === 2)).toBe(true);

    const { rows: closedStep } = await adminPool.query<{ status: string; closed_reason: string | null }>(
      `SELECT status, closed_reason FROM ludy_crm.deal_next_step WHERE org_id = $1 AND deal_id = $2`,
      [o.orgId, d1.id],
    );
    expect(closedStep[0]).toEqual({ status: 'closed', closed_reason: 'deal_edited' });

    // Unassign owner to null.
    const unassignRes = await exec<DealBulkUpdateResult>(o, 'crm.deal.bulk_update', {
      action: 'reassign_owner',
      dealIds: [d1.id],
      ownerUserId: null,
    });
    expect(unassignRes).toEqual({ updatedIds: [d1.id], skippedIds: [] });

    // Set expectedClose to 2027-01-31 on both deals.
    const setDateRes = await exec<DealBulkUpdateResult>(o, 'crm.deal.bulk_update', {
      action: 'set_close_date',
      dealIds: [d1.id, d2.id],
      expectedClose: '2027-01-31',
    });
    expect(setDateRes).toEqual({ updatedIds: [d1.id, d2.id].sort(), skippedIds: [] });

    // Clear expectedClose to null.
    const clearDateRes = await exec<DealBulkUpdateResult>(o, 'crm.deal.bulk_update', {
      action: 'set_close_date',
      dealIds: [d1.id],
      expectedClose: null,
    });
    expect(clearDateRes).toEqual({ updatedIds: [d1.id], skippedIds: [] });

    const { rows: finalDates } = await adminPool.query<{ id: string; expected_close: Date | string | null }>(
      `SELECT id, expected_close FROM ludy_crm.deal WHERE org_id = $1 AND id = ANY($2::uuid[])`,
      [o.orgId, [d1.id, d2.id]],
    );
    const byId = new Map(finalDates.map((r) => [r.id, r.expected_close]));
    expect(byId.get(d1.id)).toBeNull();
    expect(String(byId.get(d2.id)).slice(0, 10)).toBe('2027-01-31');
  });

  it('enforces viewer 403, non-browser actor 403, cross-org isolation (skippedIds), target org validation, and DEAL_BULK_MAX bounds', async () => {
    const orgA = await createTestOrg();
    const orgB = await createTestOrg();

    const dealA = await makeDeal(orgA, { title: 'Org A Deal' });
    const dealB = await makeDeal(orgB, { title: 'Org B Secret Deal', ownerUserId: orgB.owner });
    const missingId = randomUUID();
    const targetStageA = orgA.stages.find((s) => s.kind === 'open' && s.position === 2)!;
    const foreignStageB = orgB.stages.find((s) => s.kind === 'open' && s.position === 2)!;

    // Viewer gets 403.
    await expect(
      exec(orgA, 'crm.deal.bulk_update', { action: 'move_stage', dealIds: [dealA.id], stageId: targetStageA.id }, asUser(orgA.viewer)),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // System actor gets 403.
    await expect(
      workerRt.execute(
        'crm.deal.bulk_update',
        { action: 'set_close_date', dealIds: [dealA.id], expectedClose: '2027-02-01' },
        { actor: { type: 'system', component: 'test.system' }, orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // MCP user actor with live agent_grant gets 403 (human browser session required).
    const grantId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $4, 'Test Client', 'client.example.com', ARRAY['ludy.read'], $5, clock_timestamp(), now() + interval '30 days', $3, 'company', NULL)`,
      [orgA.orgId, grantId, orgA.owner, `client-${grantId}`, `oauth-${grantId}`],
    );
    await expect(
      exec(
        orgA,
        'crm.deal.bulk_update',
        { action: 'set_close_date', dealIds: [dealA.id], expectedClose: '2027-02-01' },
        {
          ...asUser(orgA.owner),
          mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Test Client', scopes: ['ludy.read'], kind: 'company' },
        },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Cross-org target stage is refused with 404.
    await expect(
      exec(orgA, 'crm.deal.bulk_update', { action: 'move_stage', dealIds: [dealA.id], stageId: foreignStageB.id }),
    ).rejects.toMatchObject({ code: 'STAGE_NOT_FOUND', status: 404 });

    // Cross-org target owner is refused with 422.
    await expect(
      exec(orgA, 'crm.deal.bulk_update', { action: 'reassign_owner', dealIds: [dealA.id], ownerUserId: orgB.owner }),
    ).rejects.toMatchObject({ code: 'DEAL_OWNER_INVALID', status: 422 });

    // Passing orgB's deal ID + a deleted/missing ID alongside dealA updates ONLY dealA; orgB deal is untouched and returned in skippedIds.
    const crossRes = await exec<DealBulkUpdateResult>(orgA, 'crm.deal.bulk_update', {
      action: 'set_close_date',
      dealIds: [dealB.id, missingId, dealA.id],
      expectedClose: '2027-03-15',
    });
    expect(crossRes.updatedIds).toEqual([dealA.id]);
    expect(crossRes.skippedIds).toEqual([dealB.id, missingId].sort());

    const { rows: orgBCheck } = await adminPool.query<{ expected_close: Date | null; version: number }>(
      `SELECT expected_close, version FROM ludy_crm.deal WHERE org_id = $1 AND id = $2`,
      [orgB.orgId, dealB.id],
    );
    expect(orgBCheck[0]).toEqual({ expected_close: null, version: 1 });

    // Over-limit batch (> DEAL_BULK_MAX = 50) rejected by input schema.
    const tooMany = Array.from({ length: DEAL_BULK_MAX + 1 }, () => randomUUID());
    await expect(
      exec(orgA, 'crm.deal.bulk_update', { action: 'set_close_date', dealIds: tooMany, expectedClose: null }),
    ).rejects.toBeDefined();
  });

  it('completes concurrent opposite-order bulk updates without deadlock', async () => {
    const o = await createTestOrg();
    const deals = await Promise.all([
      makeDeal(o, { title: 'Concurrent 1' }),
      makeDeal(o, { title: 'Concurrent 2' }),
      makeDeal(o, { title: 'Concurrent 3' }),
      makeDeal(o, { title: 'Concurrent 4' }),
    ]);
    const forward = deals.map((d) => d.id);
    const reverse = [...forward].reverse();
    const targetStage = o.stages.find((s) => s.kind === 'open' && s.position === 2)!;

    const [r1, r2] = await Promise.all([
      exec<DealBulkUpdateResult>(o, 'crm.deal.bulk_update', {
        action: 'move_stage',
        dealIds: forward,
        stageId: targetStage.id,
      }),
      exec<DealBulkUpdateResult>(o, 'crm.deal.bulk_update', {
        action: 'reassign_owner',
        dealIds: reverse,
        ownerUserId: o.member,
      }),
    ]);

    expect(r1.updatedIds).toHaveLength(4);
    expect(r2.updatedIds).toHaveLength(4);
  });

  it('does not drop a deal during reassign_owner when a concurrent transaction updates its stage_id while holding the row lock (#12026)', async () => {
    const o = await createTestOrg();
    const deal = await makeDeal(o, { title: 'Concurrent Stage Change Deal', ownerUserId: o.owner });
    const nextStage = o.stages.find((s) => s.kind === 'open' && s.id !== deal.stageId)!;

    // Hold the deal row lock in a separate transaction and change stage_id before committing,
    // exercising PostgreSQL READ COMMITTED EvalPlanQual recheck on lockDealsInOrder.
    const lockClient = await adminPool.connect();
    try {
      await lockClient.query('BEGIN');
      await lockClient.query(`UPDATE ludy_crm.deal SET stage_id = $3, version = version + 1 WHERE org_id = $1 AND id = $2`, [
        o.orgId,
        deal.id,
        nextStage.id,
      ]);

      const bulkPromise = exec<DealBulkUpdateResult>(o, 'crm.deal.bulk_update', {
        action: 'reassign_owner',
        dealIds: [deal.id],
        ownerUserId: o.member,
      });

      // Wait briefly so reassign_owner is waiting on the deal row lock before we commit the stage change.
      await new Promise((resolve) => setTimeout(resolve, 60));
      await lockClient.query('COMMIT');

      const res = await bulkPromise;
      expect(res).toEqual({ updatedIds: [deal.id], skippedIds: [] });
    } catch (err) {
      await lockClient.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      lockClient.release();
    }

    const { rows } = await adminPool.query<{ stage_id: string; owner_user_id: string | null }>(
      `SELECT stage_id, owner_user_id FROM ludy_crm.deal WHERE org_id = $1 AND id = $2`,
      [o.orgId, deal.id],
    );
    expect(rows[0]).toEqual({ stage_id: nextStage.id, owner_user_id: o.member });
  });

  it('enforces DEAL_OWNER_LOCKED_BY_ORDER for members on reassign_owner with atomic rollback, while allowing no-ops, non-confirmed orders, admins, and owners (#11073)', async () => {
    const o = await createTestOrg();
    const quoteLine = {
      kind: 'item' as const,
      description: 'Gói dịch vụ CRM',
      unit: 'gói',
      quantity: '1',
      unitPrice: '10000000',
      vatRate: '10%' as const,
    };

    const createConfirmedOrder = async (dealId: string): Promise<string> => {
      const draft = await exec<Quote>(o, 'crm.quote.save', { dealId, lines: [quoteLine] });
      const sent = await exec<QuoteSent>(o, 'crm.quote.send', { quoteId: draft.id, version: draft.version, via: 'link' });
      const accepted = await exec<QuoteDecided>(o, 'crm.quote.accept', {
        quoteId: sent.quote.id,
        version: sent.quote.version,
        acceptedVia: 'chat',
      });
      if (!accepted.orderId) throw new Error('Expected sales order id');
      return accepted.orderId;
    };

    const unlockedDeal = await makeDeal(o, { title: 'Unlocked No Order Deal', ownerUserId: o.owner });
    const draftQuoteDeal = await makeDeal(o, { title: 'Draft Quote Only Deal', ownerUserId: o.owner });
    const cancelledOrderDeal = await makeDeal(o, { title: 'Cancelled Order Deal', ownerUserId: o.owner });
    const confirmedOrderDeal = await makeDeal(o, { title: 'Confirmed Order Deal', ownerUserId: o.owner });
    const unassignedConfirmedDeal = await makeDeal(o, { title: 'Unassigned Confirmed Deal', ownerUserId: null });

    // Seed draft quote on draftQuoteDeal, cancelled order on cancelledOrderDeal, confirmed orders on the last two.
    await exec<Quote>(o, 'crm.quote.save', { dealId: draftQuoteDeal.id, lines: [quoteLine] });
    const cancelledOrderId = await createConfirmedOrder(cancelledOrderDeal.id);
    await exec<SalesOrderSummary>(o, 'crm.sales_order.cancel', {
      orderId: cancelledOrderId,
      version: 1,
      reason: 'Khách hủy đơn trước khi giao',
    });
    await createConfirmedOrder(confirmedOrderDeal.id);
    await createConfirmedOrder(unassignedConfirmedDeal.id);

    // Seed open Dy next step on unlockedDeal to verify atomic rollback does not close sibling next steps.
    await adminPool.query(
      `INSERT INTO ludy_crm.deal_next_step (org_id, deal_id, reason, assignee_user_id, since_on, raised_at, status)
       VALUES ($1, $2, 'no_activity', $3, '2026-12-01', now(), 'open')`,
      [o.orgId, unlockedDeal.id, o.owner],
    );

    // 1. Member bulk reassign_owner with 1 unlocked deal + 1 confirmed-order deal rejects 403 DEAL_OWNER_LOCKED_BY_ORDER
    // and rolls back atomically (unlocked sibling deal and its open next step stay completely untouched).
    await expect(
      exec(
        o,
        'crm.deal.bulk_update',
        { action: 'reassign_owner', dealIds: [unlockedDeal.id, confirmedOrderDeal.id], ownerUserId: o.member },
        asUser(o.member),
      ),
    ).rejects.toMatchObject({ code: 'DEAL_OWNER_LOCKED_BY_ORDER', status: 403 });

    const { rows: afterRejectedBatch } = await adminPool.query<{ id: string; owner_user_id: string | null; version: number }>(
      `SELECT id, owner_user_id, version FROM ludy_crm.deal WHERE org_id = $1 AND id = ANY($2::uuid[]) ORDER BY id ASC`,
      [o.orgId, [unlockedDeal.id, confirmedOrderDeal.id]],
    );
    expect(afterRejectedBatch).toHaveLength(2);
    for (const row of afterRejectedBatch) {
      expect(row.owner_user_id).toBe(o.owner);
      expect(row.version).toBe(1);
    }

    const { rows: siblingStepAfterRollback } = await adminPool.query<{ status: string }>(
      `SELECT status FROM ludy_crm.deal_next_step WHERE org_id = $1 AND deal_id = $2`,
      [o.orgId, unlockedDeal.id],
    );
    expect(siblingStepAfterRollback[0]?.status).toBe('open');

    // 2. Member cannot unassign (ownerUserId: null) a deal with a confirmed order, nor claim an unassigned confirmed-order deal.
    await expect(
      exec(
        o,
        'crm.deal.bulk_update',
        { action: 'reassign_owner', dealIds: [confirmedOrderDeal.id], ownerUserId: null },
        asUser(o.member),
      ),
    ).rejects.toMatchObject({ code: 'DEAL_OWNER_LOCKED_BY_ORDER', status: 403 });

    await expect(
      exec(
        o,
        'crm.deal.bulk_update',
        { action: 'reassign_owner', dealIds: [unassignedConfirmedDeal.id], ownerUserId: o.member },
        asUser(o.member),
      ),
    ).rejects.toMatchObject({ code: 'DEAL_OWNER_LOCKED_BY_ORDER', status: 403 });

    // 3. Member bulk reassign_owner when a confirmed-order deal already has the target owner is a no-op (matches crm.deal.update).
    const noopLockedRes = await exec<DealBulkUpdateResult>(
      o,
      'crm.deal.bulk_update',
      { action: 'reassign_owner', dealIds: [confirmedOrderDeal.id], ownerUserId: o.owner },
      asUser(o.member),
    );
    expect(noopLockedRes).toEqual({ updatedIds: [], skippedIds: [confirmedOrderDeal.id] });

    // 4. Member bulk reassign_owner succeeds on deals with no order, draft quote only, or cancelled order only.
    const unlockedBatchIds = [unlockedDeal.id, draftQuoteDeal.id, cancelledOrderDeal.id].sort();
    const memberUnlockedRes = await exec<DealBulkUpdateResult>(
      o,
      'crm.deal.bulk_update',
      { action: 'reassign_owner', dealIds: unlockedBatchIds, ownerUserId: o.member },
      asUser(o.member),
    );
    expect(memberUnlockedRes).toEqual({ updatedIds: unlockedBatchIds, skippedIds: [] });

    // 5. Mixed batch where the confirmed-order deal is already owned by target (no-op) updates only the changing unlocked deal.
    const mixedNoopRes = await exec<DealBulkUpdateResult>(
      o,
      'crm.deal.bulk_update',
      { action: 'reassign_owner', dealIds: [unlockedDeal.id, confirmedOrderDeal.id], ownerUserId: o.owner },
      asUser(o.member),
    );
    expect(mixedNoopRes).toEqual({ updatedIds: [unlockedDeal.id], skippedIds: [confirmedOrderDeal.id] });

    // 6. Admin can reassign a deal with a confirmed sales order.
    const adminRes = await exec<DealBulkUpdateResult>(
      o,
      'crm.deal.bulk_update',
      { action: 'reassign_owner', dealIds: [confirmedOrderDeal.id], ownerUserId: o.member },
      asUser(o.admin),
    );
    expect(adminRes).toEqual({ updatedIds: [confirmedOrderDeal.id], skippedIds: [] });

    // 7. Owner can reassign deals with confirmed sales orders (including previously unassigned).
    const ownerRes = await exec<DealBulkUpdateResult>(
      o,
      'crm.deal.bulk_update',
      { action: 'reassign_owner', dealIds: [confirmedOrderDeal.id, unassignedConfirmedDeal.id], ownerUserId: o.admin },
      asUser(o.owner),
    );
    expect(ownerRes).toEqual({ updatedIds: [confirmedOrderDeal.id, unassignedConfirmedDeal.id].sort(), skippedIds: [] });

    const { rows: finalLocked } = await adminPool.query<{ id: string; owner_user_id: string | null; version: number }>(
      `SELECT id, owner_user_id, version FROM ludy_crm.deal WHERE org_id = $1 AND id = ANY($2::uuid[]) ORDER BY id ASC`,
      [o.orgId, [confirmedOrderDeal.id, unassignedConfirmedDeal.id]],
    );
    const finalById = new Map(finalLocked.map((r) => [r.id, r]));
    expect(finalById.get(confirmedOrderDeal.id)).toEqual({ id: confirmedOrderDeal.id, owner_user_id: o.admin, version: 3 });
    expect(finalById.get(unassignedConfirmedDeal.id)).toEqual({ id: unassignedConfirmedDeal.id, owner_user_id: o.admin, version: 2 });
  });
});
