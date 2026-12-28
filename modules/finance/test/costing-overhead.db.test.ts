// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 30-3 (Refs #13358):
// - Overhead allocation preview & R3 PKT proposal creation for VN (TT133/TT99 641/642) and
//   Global US GAAP (6100-6300 USD 2dp).
// - All 3 methods (revenue_share, direct_cost_share, manual_pct), exact tie-out, zero-basis refusal.
// - Never auto-posts; human approval posts PKT voucher and zeroes unassigned opex in project_pnl.
// - Deterministic idempotency replay, duplicate refusal while pending/standing, re-allocation after reversal.
// - Locked period refusal and Org A/B tenancy isolation.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { z } from 'zod';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  CostingOverheadPreviewOut,
  CostingOverheadProposeOut,
  CostingProjectPnlReportOut,
} from '@ludy/kernel-contract';
import { Runtime, defineCommand } from '@ludy/kernel-runtime';
import { financeCommands, financeManifest, financeQueries } from '../src/index.ts';
import { costObjectError } from '../src/ledger.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('Overhead Allocation Engine (Wave 30-3, #13358)', () => {
  const dbName = `ludy_test_costing_oha_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle | undefined;
  let appPool: PoolHandle | undefined;
  let appDb: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function adminQuery<T = Record<string, unknown>>(text: string, values: unknown[] = []): Promise<T[]> {
    if (!adminPool) throw new Error('adminPool not initialized');
    const result = await adminPool.query(text, values);
    return result.rows as T[];
  }

  const identity = (name: string) =>
    upsertIdentity(appDb, {
      issuer: 'costing-oha-test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@costing-oha.test`,
      name: null,
    });

  type OrgCtx = { orgId: string; owner: string; requester: string; viewer: string; entity: string };
  async function makeOrg(label: string): Promise<OrgCtx> {
    const owner = await identity(`owner-${label}`);
    const { orgId } = await createOrg(rt, asUser(owner), `Cong ty Phan Bo ${label}`);
    const requester = await identity(`req-${label}`);
    const viewer = await identity(`viewer-${label}`);
    await adminQuery(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'member'), ($1::uuid, $3::uuid, 'viewer')",
      [orgId, requester, viewer],
    );
    const entities = await adminQuery<{ id: string }>(
      'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid AND is_default',
      [orgId],
    );
    const entity = entities[0]?.id;
    if (!entity) throw new Error('default legal entity missing');
    return { orgId, owner, requester, viewer, entity };
  }

  const postEntryTestCmd = defineCommand({
    name: 'finance.test.post_oha_entry',
    input: z.object({
      date: z.string(),
      description: z.string(),
      sourceType: z.string(),
      sourceId: z.string(),
      linesJson: z.string(),
      legalEntityId: z.string(),
    }),
    risk: 'R1',
    sideEffect: 'internal',
    access: ['owner'],
    handler: async (ctx, input): Promise<{ id: string }> => {
      try {
        const { rows } = await sql<{ id: string }>`
          SELECT ludy_finance.post_journal_entry(
            ${input.date}::date,
            ${input.description},
            ${input.sourceType},
            ${input.sourceId}::uuid,
            ${input.linesJson}::jsonb,
            NULL::uuid,
            1::int,
            ${input.legalEntityId}::uuid
          ) AS id`.execute(ctx.trx);
        return { id: rows[0]!.id };
      } catch (err) {
        const mapped = costObjectError(err);
        if (mapped) throw mapped;
        throw err;
      }
    },
  });

  async function postEntry(
    org: OrgCtx,
    opts: {
      date: string;
      description: string;
      lines: Array<{
        line_no: number;
        account_code: string;
        debit: string;
        credit: string;
        costObjectKind?: string | null;
        costObjectCode?: string | null;
      }>;
    },
  ): Promise<string> {
    const res = await rt.execute<{ id: string }>(
      'finance.test.post_oha_entry',
      {
        date: opts.date,
        description: opts.description,
        sourceType: 'finance.journal_voucher',
        sourceId: randomUUID(),
        linesJson: JSON.stringify(opts.lines),
        legalEntityId: org.entity,
      },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    return res.id;
  }

  async function configureBooksRegime(org: OrgCtx, regime: 'tt99' | 'us_gaap', effectiveFrom: string): Promise<void> {
    await adminQuery(
      `INSERT INTO ludy_finance.legal_entity_books (org_id, legal_entity_id, regime, chart_version, effective_from, created_by)
       VALUES ($1::uuid, $2::uuid, $3, '2026.1', $4::date, $5::uuid)
       ON CONFLICT DO NOTHING`,
      [org.orgId, org.entity, regime, effectiveFrom, org.owner],
    );
    if (regime === 'us_gaap') {
      await adminQuery(
        "UPDATE ludy_kernel.tenant SET base_currency = 'USD', localization_pack = 'global', country_code = 'US' WHERE org_id = $1::uuid",
        [org.orgId],
      );
    }
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    const appPassword = `app_${randomUUID().slice(0, 12)}`;
    await setRolePasswords(adminUrl, { ludy_app: appPassword, ludy_worker: `wrk_${randomUUID().slice(0, 12)}` });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = appPassword;

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    appDb = createDb(appPool);

    rt = new Runtime(appDb, { manifests: [kernelManifest.tables, financeManifest.tables] })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: [...financeCommands, postEntryTestCmd], queries: financeQueries });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1 });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('allocates TT99 641/642 overhead via draft PKT proposal, replays idempotently, blocks duplicates, posts on approval, and re-allocates after reversal', async () => {
    const org = await makeOrg('TT99');
    await configureBooksRegime(org, 'tt99', '2026-01-01');

    // Seed assigned revenue (511) and direct cost (632) for two projects plus unassigned 641/642 overhead.
    await postEntry(org, {
      date: '2026-10-05',
      description: 'Project revenues',
      lines: [
        { line_no: 1, account_code: '111', debit: '100000000', credit: '0' },
        { line_no: 2, account_code: '511', debit: '0', credit: '60000000', costObjectKind: 'project', costObjectCode: 'PRJ-A' },
        { line_no: 3, account_code: '511', debit: '0', credit: '40000000', costObjectKind: 'project', costObjectCode: 'PRJ-B' },
      ],
    });
    await postEntry(org, {
      date: '2026-10-10',
      description: 'Project direct costs',
      lines: [
        { line_no: 1, account_code: '632', debit: '10000000', credit: '0', costObjectKind: 'project', costObjectCode: 'PRJ-A' },
        { line_no: 2, account_code: '632', debit: '30000000', credit: '0', costObjectKind: 'project', costObjectCode: 'PRJ-B' },
        { line_no: 3, account_code: '111', debit: '0', credit: '40000000' },
      ],
    });
    await postEntry(org, {
      date: '2026-10-15',
      description: 'Unassigned overhead',
      lines: [
        { line_no: 1, account_code: '6418', debit: '10000001', credit: '0' },
        { line_no: 2, account_code: '6422', debit: '20000000', credit: '0' },
        { line_no: 3, account_code: '111', debit: '0', credit: '30000001' },
      ],
    });

    // 1. Preview by revenue_share (60/40) ties 100% down to 0 VND diff.
    const revPreview = await rt.query<CostingOverheadPreviewOut>(
      'finance.costing.overhead_preview',
      { month: '2026-10', method: 'revenue_share' },
      { actor: asUser(org.viewer), orgId: org.orgId },
    );
    expect(revPreview.reconciled).toBe(true);
    expect(revPreview.tieOutDiff).toBe('0');
    expect(revPreview.totalOverhead).toBe('30000001');
    expect(revPreview.totalAllocated).toBe('30000001');

    // 2. Preview by direct_cost_share (25/75) shifts allocation weights cleanly.
    const costPreview = await rt.query<CostingOverheadPreviewOut>(
      'finance.costing.overhead_preview',
      { month: '2026-10', method: 'direct_cost_share' },
      { actor: asUser(org.viewer), orgId: org.orgId },
    );
    expect(costPreview.reconciled).toBe(true);
    expect(costPreview.allocations.find((a) => a.costObjectCode === 'PRJ-A')?.weightPct).toBe('25.00');
    expect(costPreview.allocations.find((a) => a.costObjectCode === 'PRJ-B')?.weightPct).toBe('75.00');

    // 3. Propose creates an unposted R3 proposal (member requests, does NOT auto-post!).
    const proposed = await rt.execute<CostingOverheadProposeOut>(
      'finance.costing.overhead_propose',
      { month: '2026-10', method: 'revenue_share' },
      { actor: asUser(org.requester), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(proposed.replayed).toBe(false);
    expect(proposed.proposalId).toBeTruthy();

    // Verify unassigned opex is STILL 30000001 before approval.
    const pnlBefore = await rt.query<CostingProjectPnlReportOut>(
      'finance.costing.project_pnl',
      { periodKind: 'month', period: '2026-10' },
      { actor: asUser(org.viewer), orgId: org.orgId },
    );
    expect(pnlBefore.unassigned.opex).toBe('30000001');

    // 4. Exact replay returns the same proposalId with replayed=true.
    const replayed = await rt.execute<CostingOverheadProposeOut>(
      'finance.costing.overhead_propose',
      { month: '2026-10', method: 'revenue_share' },
      { actor: asUser(org.requester), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(replayed.replayed).toBe(true);
    expect(replayed.proposalId).toBe(proposed.proposalId);

    // 5. Different method while pending is refused (409 OVERHEAD_ALLOCATION_PENDING).
    await expect(
      rt.execute(
        'finance.costing.overhead_propose',
        { month: '2026-10', method: 'direct_cost_share' },
        { actor: asUser(org.requester), orgId: org.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'OVERHEAD_ALLOCATION_PENDING' });

    // 6. Human owner approves -> posts balanced PKT voucher -> unassigned opex drops to 0, tieOut stays reconciled.
    const approved = await rt.execute<{ voucherId: string; journalEntryId: string }>(
      'kernel.proposal.approve',
      { id: proposed.proposalId, revision: 1 },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(approved.journalEntryId).toBeTruthy();

    const pnlAfter = await rt.query<CostingProjectPnlReportOut>(
      'finance.costing.project_pnl',
      { periodKind: 'month', period: '2026-10' },
      { actor: asUser(org.viewer), orgId: org.orgId },
    );
    expect(pnlAfter.unassigned.opex).toBe('0');
    expect(pnlAfter.tieOut.reconciled).toBe(true);

    // 7. Re-proposing while standing entry exists is refused (409 OVERHEAD_ALLOCATION_EXISTS).
    await expect(
      rt.execute(
        'finance.costing.overhead_propose',
        { month: '2026-10', method: 'revenue_share' },
        { actor: asUser(org.requester), orgId: org.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'OVERHEAD_ALLOCATION_EXISTS' });

    // 8. Reversing the posted PKT entry restores unassigned opex and allows re-allocation.
    const revReq = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.journal.reverse',
        input: { entryId: approved.journalEntryId, entryDate: '2026-10-31', reason: 'Re-allocate by direct cost' },
      },
      { actor: asUser(org.requester), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: revReq.proposalId, revision: 1 },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    // Manual voucher with reserved [OHA:] (upper or lower case) must be refused.
    await expect(
      rt.execute(
        'kernel.proposal.request',
        {
          command: 'finance.journal_voucher.record',
          input: {
            date: '2026-10-31',
            description: 'Manual spoof [oha:2026-10:0123456789ab]',
            legalEntityId: org.entity,
            lines: [
              { account: '6422', debit: '1000', credit: '0' },
              { account: '111', debit: '0', credit: '1000' },
            ],
          },
        },
        { actor: asUser(org.requester), orgId: org.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'OVERHEAD_ALLOCATION_KEY_RESERVED' });

    const reProposed = await rt.execute<CostingOverheadProposeOut>(
      'finance.costing.overhead_propose',
      { month: '2026-10', method: 'direct_cost_share' },
      { actor: asUser(org.requester), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(reProposed.replayed).toBe(false);
    expect(reProposed.preview.totalOverhead).toBe('30000001');

    // 9. Changing unassigned overhead after proposing makes approval fail as OVERHEAD_ALLOCATION_STALE.
    await postEntry(org, {
      date: '2026-10-20',
      description: 'Late overhead entry',
      lines: [
        { line_no: 1, account_code: '6422', debit: '500000', credit: '0' },
        { line_no: 2, account_code: '111', debit: '0', credit: '500000' },
      ],
    });
    await expect(
      rt.execute(
        'kernel.proposal.approve',
        { id: reProposed.proposalId, revision: 1 },
        { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'OVERHEAD_ALLOCATION_STALE' });
  });

  it('supports Global US GAAP (6100-6300 USD 2dp), refuses locked periods, and isolates orgs', async () => {
    const usOrg = await makeOrg('USGAAP');
    await configureBooksRegime(usOrg, 'us_gaap', '2026-01-01');
    const otherOrg = await makeOrg('Other');

    await postEntry(usOrg, {
      date: '2026-09-10',
      description: 'US overhead',
      lines: [
        { line_no: 1, account_code: '6100', debit: '100.00', credit: '0' },
        { line_no: 2, account_code: '6200', debit: '200.00', credit: '0' },
        { line_no: 3, account_code: '6300', debit: '50.00', credit: '0' },
        { line_no: 4, account_code: '1000', debit: '0', credit: '350.00' },
      ],
    });

    // manual_pct ties to 0.01 USD.
    const preview = await rt.query<CostingOverheadPreviewOut>(
      'finance.costing.overhead_preview',
      {
        month: '2026-09',
        method: 'manual_pct',
        targets: [
          { kind: 'project', code: 'US-1', manualPct: '33.3333' },
          { kind: 'project', code: 'US-2', manualPct: '33.3333' },
          { kind: 'project', code: 'US-3', manualPct: '33.3334' },
        ],
      },
      { actor: asUser(usOrg.owner), orgId: usOrg.orgId },
    );
    expect(preview.regime).toBe('us_gaap');
    expect(preview.currency).toBe('USD');
    expect(preview.minorUnits).toBe(2);
    expect(preview.reconciled).toBe(true);
    expect(preview.totalOverhead).toBe('350');
    expect(preview.totalAllocated).toBe('350');

    // Cross-tenant isolation: otherOrg sees zero overhead in 2026-09.
    await expect(
      rt.query(
        'finance.costing.overhead_preview',
        { month: '2026-09', method: 'manual_pct', targets: [{ kind: 'project', code: 'US-1', manualPct: '100' }] },
        { actor: asUser(otherOrg.owner), orgId: otherOrg.orgId },
      ),
    ).rejects.toMatchObject({ code: 'NO_OVERHEAD_TO_ALLOCATE' });

    // Lock period 2026-09 -> preview reports periodLocked=true and propose throws PERIOD_LOCKED.
    await adminQuery(
      `INSERT INTO ludy_finance.period_lock (org_id, legal_entity_id, locked_from, locked_through, updated_by)
       VALUES ($1::uuid, $2::uuid, '2026-09-01'::date, '2026-09-30'::date, $3::uuid)
       ON CONFLICT (org_id, legal_entity_id) DO UPDATE
       SET locked_from = EXCLUDED.locked_from,
           locked_through = EXCLUDED.locked_through,
           updated_by = EXCLUDED.updated_by`,
      [usOrg.orgId, usOrg.entity, usOrg.owner],
    );
    const lockedPreview = await rt.query<CostingOverheadPreviewOut>(
      'finance.costing.overhead_preview',
      { month: '2026-09', method: 'manual_pct', targets: [{ kind: 'project', code: 'US-1', manualPct: '100' }] },
      { actor: asUser(usOrg.owner), orgId: usOrg.orgId },
    );
    expect(lockedPreview.periodLocked).toBe(true);

    await expect(
      rt.execute(
        'finance.costing.overhead_propose',
        { month: '2026-09', method: 'manual_pct', targets: [{ kind: 'project', code: 'US-1', manualPct: '100' }] },
        { actor: asUser(usOrg.requester), orgId: usOrg.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'PERIOD_LOCKED' });
  });
});
