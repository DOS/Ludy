// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for Wave 29-2 (Refs #13187):
// - Optional cost_object_* columns on journal_line, cash_voucher, expense_claim_line, purchase_line.
// - Backwards-compatible post_journal_entry() (camelCase & snake_case JSONB, replay conflict guard,
//   invalid kind/code refusal, untagged posting & replay unchanged).
// - finance.costing.project_pnl across VN TT133, VN TT99 (521 deduction, 154 WIP, 911 exclusion),
//   and Global US GAAP (4000/4100/5000/1220/6100/6200/6300, 8900 exclusion).
// - Month, Quarter, YTD ranges, exact Unassigned tie-out, reversal mirroring, and Org A/B RLS isolation.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { z } from 'zod';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createPiiShield } from '@ludy/agent';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  CostingProjectPnlReportOut,
  CostingTargetListOutput,
  CostingTargetSetOutput,
} from '@ludy/kernel-contract';
import { Runtime, defineCommand } from '@ludy/kernel-runtime';
import { executeLyFinanceTool, financeCommands, financeManifest, financeQueries } from '../src/index.ts';
import { costObjectError } from '../src/ledger.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('Project/Contract Costing & P&L Engine (Wave 29-2, #13187)', () => {
  const dbName = `ludy_test_costing_pnl_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
      issuer: 'costing-pnl-test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@costing-pnl.test`,
      name: null,
    });

  type OrgCtx = { orgId: string; owner: string; viewer: string; entity: string };
  async function makeOrg(label: string): Promise<OrgCtx> {
    const owner = await identity(`owner-${label}`);
    const { orgId } = await createOrg(rt, asUser(owner), `Cong ty Du An ${label}`);
    const viewer = await identity(`viewer-${label}`);
    await adminQuery(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'viewer')",
      [orgId, viewer],
    );
    const entities = await adminQuery<{ id: string }>(
      'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1::uuid AND is_default',
      [orgId],
    );
    const entity = entities[0]?.id;
    if (!entity) throw new Error('default legal entity missing');
    return { orgId, owner, viewer, entity };
  }

  const postEntryTestCmd = defineCommand({
    name: 'finance.test.post_costing_entry',
    input: z.object({
      date: z.string(),
      description: z.string(),
      sourceType: z.string(),
      sourceId: z.string(),
      linesJson: z.string(),
      reversesEntryId: z.string().nullable(),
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
            ${input.reversesEntryId}::uuid,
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

  async function postEntryViaDefiner(
    org: OrgCtx,
    opts: {
      date: string;
      description: string;
      sourceType?: string;
      sourceId?: string;
      reversesEntryId?: string | null;
      lines: Array<{
        line_no: number;
        account_code: string;
        debit: string;
        credit: string;
        party_id?: string | null;
        memo?: string | null;
        costObjectKind?: string | null;
        costObjectCode?: string | null;
        costObjectId?: string | null;
        cost_object_kind?: string | null;
        cost_object_code?: string | null;
        cost_object_id?: string | null;
      }>;
    },
  ): Promise<string> {
    const res = await rt.execute<{ id: string }>(
      'finance.test.post_costing_entry',
      {
        date: opts.date,
        description: opts.description,
        sourceType: opts.sourceType ?? 'finance.journal_voucher',
        sourceId: opts.sourceId ?? randomUUID(),
        linesJson: JSON.stringify(opts.lines),
        reversesEntryId: opts.reversesEntryId ?? null,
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

  it('persists optional cost object tags via post_journal_entry, stays backwards compatible, and rejects invalid tags or mutated replays', async () => {
    const org = await makeOrg('Compat');
    const untaggedSourceId = randomUUID();
    const untaggedEntryId = await postEntryViaDefiner(org, {
      date: '2026-04-10',
      description: 'Untagged sale',
      sourceId: untaggedSourceId,
      lines: [
        { line_no: 1, account_code: '111', debit: '1000000', credit: '0' },
        { line_no: 2, account_code: '511', debit: '0', credit: '1000000' },
      ],
    });
    // Replay untagged entry identically.
    const replayId = await postEntryViaDefiner(org, {
      date: '2026-04-10',
      description: 'Untagged sale',
      sourceId: untaggedSourceId,
      lines: [
        { line_no: 1, account_code: '111', debit: '1000000', credit: '0' },
        { line_no: 2, account_code: '511', debit: '0', credit: '1000000' },
      ],
    });
    expect(replayId).toBe(untaggedEntryId);

    // Mutating cost object on replay must raise IDEMPOTENCY_CONFLICT (23505 -> DomainError CONFLICT).
    await expect(
      postEntryViaDefiner(org, {
        date: '2026-04-10',
        description: 'Untagged sale',
        sourceId: untaggedSourceId,
        lines: [
          { line_no: 1, account_code: '111', debit: '1000000', credit: '0' },
          { line_no: 2, account_code: '511', debit: '0', credit: '1000000', costObjectKind: 'project', costObjectCode: 'prj-x' },
        ],
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    // Invalid costObjectKind must raise COST_OBJECT_INVALID.
    await expect(
      postEntryViaDefiner(org, {
        date: '2026-04-11',
        description: 'Bad tag',
        lines: [
          { line_no: 1, account_code: '111', debit: '100000', credit: '0' },
          { line_no: 2, account_code: '511', debit: '0', credit: '100000', costObjectKind: 'region', costObjectCode: 'NORTH' },
        ],
      }),
    ).rejects.toMatchObject({ code: 'COST_OBJECT_INVALID' });

    // Tagged entry with lowercase camelCase normalizes to uppercase in journal_line.
    const taggedId = await postEntryViaDefiner(org, {
      date: '2026-04-12',
      description: 'Tagged sale',
      lines: [
        { line_no: 1, account_code: '111', debit: '2500000', credit: '0' },
        { line_no: 2, account_code: '511', debit: '0', credit: '2500000', costObjectKind: 'project', costObjectCode: '  prj-alpha ' },
      ],
    });
    const stored = await adminQuery<{ cost_object_kind: string | null; cost_object_code: string | null }>(
      'SELECT cost_object_kind, cost_object_code FROM ludy_finance.journal_line WHERE org_id = $1::uuid AND entry_id = $2::uuid ORDER BY line_no',
      [org.orgId, taggedId],
    );
    expect(stored[0]).toEqual({ cost_object_kind: null, cost_object_code: null });
    expect(stored[1]).toEqual({ cost_object_kind: 'project', cost_object_code: 'PRJ-ALPHA' });
  });

  it('reconciles VN TT99 Project P&L across month/quarter/ytd, excludes 911 closing, and isolates Org A vs Org B', async () => {
    const orgA = await makeOrg('VN-A');
    const orgB = await makeOrg('VN-B');
    await configureBooksRegime(orgA, 'tt99', '2026-01-01');
    await configureBooksRegime(orgB, 'tt99', '2026-01-01');

    // Org A: PRJ-ALPHA revenue 100m, deduction (521) 10m, COGS (632) 30m, WIP (154) 5m, OpEx (641) 15m -> net 40m
    await postEntryViaDefiner(orgA, {
      date: '2026-05-05',
      description: 'PRJ-ALPHA revenue',
      lines: [
        { line_no: 1, account_code: '111', debit: '100000000', credit: '0' },
        { line_no: 2, account_code: '511', debit: '0', credit: '100000000', costObjectKind: 'project', costObjectCode: 'prj-alpha' },
      ],
    });
    await postEntryViaDefiner(orgA, {
      date: '2026-05-06',
      description: 'PRJ-ALPHA discount',
      lines: [
        { line_no: 1, account_code: '521', debit: '10000000', credit: '0', costObjectKind: 'project', costObjectCode: 'PRJ-ALPHA' },
        { line_no: 2, account_code: '111', debit: '0', credit: '10000000' },
      ],
    });
    await postEntryViaDefiner(orgA, {
      date: '2026-05-10',
      description: 'PRJ-ALPHA direct cost & opex',
      lines: [
        { line_no: 1, account_code: '632', debit: '30000000', credit: '0', costObjectKind: 'project', costObjectCode: 'PRJ-ALPHA' },
        { line_no: 2, account_code: '154', debit: '5000000', credit: '0', costObjectKind: 'project', costObjectCode: 'PRJ-ALPHA' },
        { line_no: 3, account_code: '641', debit: '15000000', credit: '0', costObjectKind: 'project', costObjectCode: 'PRJ-ALPHA' },
        { line_no: 4, account_code: '112', debit: '0', credit: '50000000' },
      ],
    });
    // Unassigned overhead 642: 8m
    await postEntryViaDefiner(orgA, {
      date: '2026-05-15',
      description: 'Office rent',
      lines: [
        { line_no: 1, account_code: '642', debit: '8000000', credit: '0' },
        { line_no: 2, account_code: '112', debit: '0', credit: '8000000' },
      ],
    });
    // Prior month entry for YTD check (April)
    await postEntryViaDefiner(orgA, {
      date: '2026-04-20',
      description: 'April contract revenue',
      lines: [
        { line_no: 1, account_code: '112', debit: '20000000', credit: '0' },
        { line_no: 2, account_code: '511', debit: '0', credit: '20000000', costObjectKind: 'contract', costObjectCode: 'CTR-01' },
      ],
    });
    // Closing entry touching 911 must be excluded.
    await postEntryViaDefiner(orgA, {
      date: '2026-05-31',
      description: 'Close 511 to 911',
      lines: [
        { line_no: 1, account_code: '511', debit: '90000000', credit: '0' },
        { line_no: 2, account_code: '911', debit: '0', credit: '90000000' },
      ],
    });
    // Org B noise must never leak into Org A.
    await postEntryViaDefiner(orgB, {
      date: '2026-05-05',
      description: 'Org B secret project',
      lines: [
        { line_no: 1, account_code: '111', debit: '777000000', credit: '0' },
        { line_no: 2, account_code: '511', debit: '0', credit: '777000000', costObjectKind: 'project', costObjectCode: 'PRJ-ALPHA' },
      ],
    });

    const may = await rt.query<CostingProjectPnlReportOut>(
      'finance.costing.project_pnl',
      { periodKind: 'month', period: '2026-05' },
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );
    expect(may.regime).toBe('tt99');
    expect(may.tieOut.reconciled).toBe(true);
    expect(may.projects).toHaveLength(1);
    expect(may.projects[0]).toMatchObject({
      costObjectKind: 'project',
      costObjectCode: 'PRJ-ALPHA',
      revenue: '90000000',
      directCost: '35000000',
      grossProfit: '55000000',
      opex: '15000000',
      netProfit: '40000000',
      netMarginPct: '44.44',
      status: 'healthy',
    });
    expect(may.unassigned).toMatchObject({
      revenue: '0',
      directCost: '0',
      opex: '8000000',
      netProfit: '-8000000',
    });
    expect(may.totals).toMatchObject({
      revenue: '90000000',
      directCost: '35000000',
      opex: '23000000',
      netProfit: '32000000',
    });

    const ytd = await rt.query<CostingProjectPnlReportOut>(
      'finance.costing.project_pnl',
      { periodKind: 'ytd', period: '2026-05' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(ytd.from).toBe('2026-01-01');
    expect(ytd.to).toBe('2026-05-31');
    expect(ytd.tieOut.reconciled).toBe(true);
    expect(ytd.totals.revenue).toBe('110000000');
    expect(ytd.projects.map((p) => p.costObjectCode)).toEqual(['PRJ-ALPHA', 'CTR-01']);

    const q2 = await rt.query<CostingProjectPnlReportOut>(
      'finance.costing.project_pnl',
      { periodKind: 'quarter', period: '2026-Q2' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(q2.tieOut.reconciled).toBe(true);
    expect(q2.totals.revenue).toBe('110000000');
  });

  it('reconciles Global US GAAP Project P&L (4000/4100/5000/1220/6100-6300, excludes 8900 closing)', async () => {
    const org = await makeOrg('US-GAAP');
    await configureBooksRegime(org, 'us_gaap', '2026-01-01');

    await postEntryViaDefiner(org, {
      date: '2026-06-05',
      description: 'US SaaS project revenue',
      lines: [
        { line_no: 1, account_code: '1010', debit: '1000.50', credit: '0' },
        { line_no: 2, account_code: '4000', debit: '0', credit: '1000.50', costObjectKind: 'project', costObjectCode: 'US-PRJ1' },
      ],
    });
    await postEntryViaDefiner(org, {
      date: '2026-06-06',
      description: 'US refund + COGS + WIP + OpEx',
      lines: [
        { line_no: 1, account_code: '4100', debit: '100.50', credit: '0', costObjectKind: 'project', costObjectCode: 'US-PRJ1' },
        { line_no: 2, account_code: '5000', debit: '200.00', credit: '0', costObjectKind: 'project', costObjectCode: 'US-PRJ1' },
        { line_no: 3, account_code: '1220', debit: '50.00', credit: '0', costObjectKind: 'project', costObjectCode: 'US-PRJ1' },
        { line_no: 4, account_code: '6100', debit: '150.00', credit: '0', costObjectKind: 'project', costObjectCode: 'US-PRJ1' },
        { line_no: 5, account_code: '1010', debit: '0', credit: '500.50' },
      ],
    });
    // Closing entry touching 8900 must be excluded.
    await postEntryViaDefiner(org, {
      date: '2026-06-30',
      description: 'Close 4000 to 8900',
      lines: [
        { line_no: 1, account_code: '4000', debit: '900.00', credit: '0' },
        { line_no: 2, account_code: '8900', debit: '0', credit: '900.00' },
      ],
    });
    // Unassigned admin expense (6200)
    await postEntryViaDefiner(org, {
      date: '2026-06-15',
      description: 'Unassigned admin',
      lines: [
        { line_no: 1, account_code: '6200', debit: '100.00', credit: '0' },
        { line_no: 2, account_code: '1010', debit: '0', credit: '100.00' },
      ],
    });

    const jun = await rt.query<CostingProjectPnlReportOut>(
      'finance.costing.project_pnl',
      { periodKind: 'month', period: '2026-06' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(jun.regime).toBe('us_gaap');
    expect(jun.tieOut.reconciled).toBe(true);
    expect(jun.projects[0]).toMatchObject({
      costObjectCode: 'US-PRJ1',
      revenue: '900',
      directCost: '250',
      grossProfit: '650',
      opex: '150',
      netProfit: '500',
      netMarginPct: '55.56',
      status: 'healthy',
    });
    expect(jun.unassigned.opex).toBe('100');
    expect(jun.totals.netProfit).toBe('400');
  });

  it('keeps distinct buckets for same code under different kinds and refuses unpaired cost object tags', async () => {
    const org = await makeOrg('Kinds');
    await configureBooksRegime(org, 'tt99', '2026-01-01');

    // Unpaired costObjectKind without costObjectCode must fail with COST_OBJECT_INVALID.
    await expect(
      postEntryViaDefiner(org, {
        date: '2026-07-02',
        description: 'Unpaired tag',
        lines: [
          { line_no: 1, account_code: '111', debit: '100000', credit: '0' },
          { line_no: 2, account_code: '511', debit: '0', credit: '100000', costObjectKind: 'project', costObjectCode: null },
        ],
      }),
    ).rejects.toMatchObject({ code: 'COST_OBJECT_INVALID' });

    await postEntryViaDefiner(org, {
      date: '2026-07-05',
      description: 'Project A01 revenue',
      lines: [
        { line_no: 1, account_code: '111', debit: '50000000', credit: '0' },
        { line_no: 2, account_code: '511', debit: '0', credit: '50000000', costObjectKind: 'project', costObjectCode: 'A01' },
      ],
    });
    await postEntryViaDefiner(org, {
      date: '2026-07-06',
      description: 'Contract A01 revenue',
      lines: [
        { line_no: 1, account_code: '111', debit: '20000000', credit: '0' },
        { line_no: 2, account_code: '511', debit: '0', credit: '20000000', costObjectKind: 'contract', costObjectCode: 'A01' },
      ],
    });

    const july = await rt.query<CostingProjectPnlReportOut>(
      'finance.costing.project_pnl',
      { periodKind: 'month', period: '2026-07' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(july.tieOut.reconciled).toBe(true);
    expect(july.projects).toHaveLength(2);
    expect(july.projects.find((p) => p.costObjectKind === 'project')?.revenue).toBe('50000000');
    expect(july.projects.find((p) => p.costObjectKind === 'contract')?.revenue).toBe('20000000');

    const onlyContract = await rt.query<CostingProjectPnlReportOut>(
      'finance.costing.project_pnl',
      { periodKind: 'month', period: '2026-07', kind: 'contract', code: 'a01' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(onlyContract.projects).toHaveLength(1);
    expect(onlyContract.projects[0]?.revenue).toBe('20000000');
  });

  it('propagates costObject tags through cash voucher, journal voucher, expense claim, and reversal commands', async () => {
    const org = await makeOrg('CmdFlow');
    await configureBooksRegime(org, 'tt99', '2026-01-01');
    const member = await identity('member-cmdflow');
    await adminQuery(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'member')",
      [org.orgId, member],
    );
    const partyId = randomUUID();
    await adminQuery(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name)
       VALUES ($1::uuid, $2::uuid, 'person', 'Nguyen Van A')`,
      [org.orgId, partyId],
    );

    // 1. Cash voucher where header tag PRJ-HDR is overridden on EVERY line (header stays NULL, lines keep PRJ-L1 / CTR-L2).
    const cvReq = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.voucher.record',
        input: {
          type: 'cash_payment',
          date: '2026-08-10',
          cashAccount: '111',
          description: 'Split project expenses',
          costObject: { kind: 'project', code: 'prj-hdr' },
          lines: [
            { account: '642', amount: '300000', costObject: { kind: 'project', code: 'prj-l1' } },
            { account: '642', amount: '200000', costObject: { kind: 'contract', code: 'ctr-l2' } },
          ],
        },
      },
      { actor: asUser(member), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const cvApproved = await rt.execute<{ voucherId: string; journalEntryId: string }>(
      'kernel.proposal.approve',
      { id: cvReq.proposalId, revision: 1 },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const cvRows = await adminQuery<{ cost_object_code: string | null }>(
      'SELECT cost_object_code FROM ludy_finance.cash_voucher WHERE org_id = $1::uuid AND id = $2::uuid',
      [org.orgId, cvApproved.voucherId],
    );
    expect(cvRows[0]?.cost_object_code).toBeNull();
    const cvJournalLines = await adminQuery<{ account_code: string; cost_object_kind: string | null; cost_object_code: string | null }>(
      'SELECT account_code, cost_object_kind, cost_object_code FROM ludy_finance.journal_line WHERE org_id = $1::uuid AND entry_id = $2::uuid ORDER BY line_no',
      [org.orgId, cvApproved.journalEntryId],
    );
    expect(cvJournalLines.some((l) => l.cost_object_kind === 'project' && l.cost_object_code === 'PRJ-L1')).toBe(true);
    expect(cvJournalLines.some((l) => l.cost_object_kind === 'contract' && l.cost_object_code === 'CTR-L2')).toBe(true);

    // The entry view gives each tagged line its tag, and the cash line none, so a copy of the voucher keeps them (#13204).
    const cvEntry = await rt.query<{ lines: Array<{ accountCode: string; costObject?: unknown }> }>(
      'finance.journal.get',
      { id: cvApproved.journalEntryId },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(cvEntry.lines.map((l) => [l.accountCode, l.costObject])).toEqual(
      expect.arrayContaining([
        ['642', { kind: 'project', code: 'PRJ-L1' }],
        ['642', { kind: 'contract', code: 'CTR-L2' }],
        ['111', undefined],
      ]),
    );

    // 2. Journal voucher with costObject tags.
    const jvReq = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.journal_voucher.record',
        input: {
          date: '2026-08-12',
          description: 'Project revenue accrual',
          lines: [
            { account: '112', debit: '1000000', credit: '0' },
            { account: '511', debit: '0', credit: '1000000', costObject: { kind: 'project', code: 'prj-l1' } },
          ],
        },
      },
      { actor: asUser(member), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const jvApproved = await rt.execute<{ journalEntryId: string }>(
      'kernel.proposal.approve',
      { id: jvReq.proposalId, revision: 1 },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    // 3. Reversing the journal voucher mirrors its costObject tag and nets PRJ-L1 revenue back to 0.
    const revReq = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.journal.reverse',
        input: { entryId: jvApproved.journalEntryId, entryDate: '2026-08-15', reason: 'test reversal' },
      },
      { actor: asUser(member), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const revApproved = await rt.execute<{ journalEntryId: string }>(
      'kernel.proposal.approve',
      { id: revReq.proposalId, revision: 1 },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const revLines = await adminQuery<{ account_code: string; cost_object_kind: string | null; cost_object_code: string | null }>(
      "SELECT account_code, cost_object_kind, cost_object_code FROM ludy_finance.journal_line WHERE org_id = $1::uuid AND entry_id = $2::uuid AND account_code = '511'",
      [org.orgId, revApproved.journalEntryId],
    );
    expect(revLines[0]).toEqual({ account_code: '511', cost_object_kind: 'project', cost_object_code: 'PRJ-L1' });

    // 4. Direct reimbursement expense claim propagates costObject to expense_claim_line and journal_line.
    const claim = await rt.execute<{ id: string }>(
      'finance.expense_claim.create',
      {
        partyId,
        kind: 'direct_reimbursement',
        claimDate: '2026-08-20',
        title: 'Field travel',
        payoutAccount: '112',
        lines: [
          {
            expenseDate: '2026-08-19',
            description: 'Taxi for PRJ-L1',
            expenseAccount: '642',
            amountNet: '150000',
            vatAmount: '0',
            vatDeductible: false,
            paymentMethod: 'bank',
            costObject: { kind: 'project', code: 'prj-l1' },
          },
        ],
      },
      { actor: asUser(member), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const claimReq = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      {
        command: 'finance.expense_claim.approve',
        input: { claimId: claim.id, acknowledgeNonCashVatRisk: false },
      },
      { actor: asUser(member), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const claimApproved = await rt.execute<{ settlementJournalEntryId: string }>(
      'kernel.proposal.approve',
      { id: claimReq.proposalId, revision: 1 },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    const eclRows = await adminQuery<{ cost_object_kind: string | null; cost_object_code: string | null }>(
      'SELECT cost_object_kind, cost_object_code FROM ludy_finance.expense_claim_line WHERE org_id = $1::uuid AND claim_id = $2::uuid',
      [org.orgId, claim.id],
    );
    expect(eclRows[0]).toEqual({ cost_object_kind: 'project', cost_object_code: 'PRJ-L1' });
    const claimJl = await adminQuery<{ cost_object_code: string | null }>(
      "SELECT cost_object_code FROM ludy_finance.journal_line WHERE org_id = $1::uuid AND entry_id = $2::uuid AND account_code = '642'",
      [org.orgId, claimApproved.settlementJournalEntryId],
    );
    expect(claimJl[0]?.cost_object_code).toBe('PRJ-L1');

    const aug = await rt.query<CostingProjectPnlReportOut>(
      'finance.costing.project_pnl',
      { periodKind: 'month', period: '2026-08' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(aug.tieOut.reconciled).toBe(true);
    const prjL1 = aug.projects.find((p) => p.costObjectKind === 'project' && p.costObjectCode === 'PRJ-L1');
    expect(prjL1).toMatchObject({ revenue: '0', opex: '450000', netProfit: '-450000' });
    const ctrL2 = aug.projects.find((p) => p.costObjectKind === 'contract' && p.costObjectCode === 'CTR-L2');
    expect(ctrL2).toMatchObject({ revenue: '0', opex: '200000', netProfit: '-200000' });
  });

  it('edits costObject on a pending purchase proposal via kernel.proposal.edit and posts tags to purchase_line and journal_line', async () => {
    const org = await makeOrg('PurchaseTag');
    await configureBooksRegime(org, 'tt99', '2026-01-01');
    const member = await identity('member-purchasetag');
    await adminQuery(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'member')",
      [org.orgId, member],
    );
    await adminQuery(
      "UPDATE ludy_kernel.tenant SET tax_code = '0109998887' WHERE org_id = $1::uuid",
      [org.orgId],
    );
    const fileId = randomUUID();
    const sha = '0'.repeat(64);
    await adminQuery(
      `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source, upload_entity_id, created_by)
       VALUES ($1::uuid, $2::uuid, $3, $4, $5, 'inv.xml', 'application/xml', 100, 'upload', $6::uuid, $7::uuid)`,
      [org.orgId, fileId, sha, `org/${org.orgId}/${sha}`, `content:${sha}`, org.entity, member],
    );
    const proposalId = randomUUID();
    const initialPayload = {
      regime: 'tt99',
      chartVersion: '2026.1',
      seller: { name: 'Nha cung cap A', taxCode: '0301112223', address: null, email: null, phone: null },
      buyer: { name: 'Cong ty Du An PurchaseTag', taxCode: '0109998887', address: null, email: null, phone: null },
      invoice: {
        template: '1',
        series: 'C26TAA',
        number: '00000123',
        issueDate: '2026-09-05',
        currency: 'VND',
        paymentMethod: 'TM/CK',
        taxAuthorityCode: null,
        subtotal: '1000000',
        vatTotal: '100000',
        total: '1100000',
      },
      lines: [
        { lineNo: 1, description: 'Service A', unit: 'goi', quantity: '1', unitPrice: '400000', amount: '400000', vatRate: '10%', reason: 'default', account: '642' },
        { lineNo: 2, description: 'Service B', unit: 'goi', quantity: '1', unitPrice: '600000', amount: '600000', vatRate: '10%', reason: 'default', account: '642' },
      ],
      journal: [
        { lineNo: 1, accountCode: '642', debit: '1000000', credit: '0', memo: 'HD C26TAA/00000123' },
        { lineNo: 2, accountCode: '1331', debit: '100000', credit: '0', memo: 'Thue GTGT HD C26TAA/00000123' },
        { lineNo: 3, accountCode: '331', debit: '0', credit: '1100000', memo: 'HD C26TAA/00000123' },
      ],
      checks: [],
      sourceFileId: fileId,
      extractionMethod: 'einvoice_xml',
      legalEntityId: org.entity,
    };
    await adminQuery(
      `INSERT INTO ludy_kernel.proposal (org_id, id, kind, command, title, payload, status, revision, source_file_id, eligible_approvers, authors, legal_entity_id)
       VALUES ($1::uuid, $2::uuid, 'finance.purchase', 'finance.purchase.record', 'HD 123', $3::jsonb, 'pending', 1, $4::uuid, ARRAY[$5::uuid], $6::jsonb, $7::uuid)`,
      [org.orgId, proposalId, JSON.stringify(initialPayload), fileId, org.owner, JSON.stringify([{ type: 'user', id: member }]), org.entity],
    );

    // Edit costObject tags only (same account '642') via kernel.proposal.edit.
    const edited = await rt.execute<{ revision: number; changed: boolean }>(
      'kernel.proposal.edit',
      {
        id: proposalId,
        revision: 1,
        lineAccounts: [
          { lineNo: 1, account: '642', costObject: { kind: 'project', code: 'prj-inv-1' } },
          { lineNo: 2, account: '642', costObject: { kind: 'department', code: 'dept-ops' } },
        ],
      },
      { actor: asUser(member), orgId: org.orgId, idempotencyKey: randomUUID() },
    );
    expect(edited).toEqual({ revision: 2, changed: true });

    const approved = await rt.execute<{ documentId: string; journalEntryId: string }>(
      'kernel.proposal.approve',
      { id: proposalId, revision: 2, acceptUnverifiedSignature: true },
      { actor: asUser(org.owner), orgId: org.orgId, idempotencyKey: randomUUID() },
    );

    const pLines = await adminQuery<{ line_no: number; cost_object_kind: string | null; cost_object_code: string | null }>(
      'SELECT line_no, cost_object_kind, cost_object_code FROM ludy_finance.purchase_line WHERE org_id = $1::uuid AND document_id = $2::uuid ORDER BY line_no',
      [org.orgId, approved.documentId],
    );
    expect(pLines).toEqual([
      { line_no: 1, cost_object_kind: 'project', cost_object_code: 'PRJ-INV-1' },
      { line_no: 2, cost_object_kind: 'department', cost_object_code: 'DEPT-OPS' },
    ]);

    const jLines = await adminQuery<{ account_code: string; debit: string; cost_object_kind: string | null; cost_object_code: string | null }>(
      "SELECT account_code, debit::text, cost_object_kind, cost_object_code FROM ludy_finance.journal_line WHERE org_id = $1::uuid AND entry_id = $2::uuid AND account_code = '642' ORDER BY debit",
      [org.orgId, approved.journalEntryId],
    );
    expect(jLines).toHaveLength(2);
    expect(jLines[0]).toMatchObject({ cost_object_kind: 'project', cost_object_code: 'PRJ-INV-1' });
    expect(jLines[1]).toMatchObject({ cost_object_kind: 'department', cost_object_code: 'DEPT-OPS' });

    const sep = await rt.query<CostingProjectPnlReportOut>(
      'finance.costing.project_pnl',
      { periodKind: 'month', period: '2026-09' },
      { actor: asUser(org.owner), orgId: org.orgId },
    );
    expect(sep.tieOut.reconciled).toBe(true);
    expect(sep.projects.find((p) => p.costObjectCode === 'PRJ-INV-1')?.opex).toBe('400000');
    expect(sep.projects.find((p) => p.costObjectCode === 'DEPT-OPS')?.opex).toBe('600000');
  });

  it('persists per-project targets with RBAC, cross-org/LE isolation, decimal.js alerts, and ly_project_pnl PII safety', async () => {
    const orgA = await makeOrg('TargetOrgA');
    const orgB = await makeOrg('TargetOrgB');
    const adminA = await identity('admin-target-a');
    const memberA = await identity('member-target-a');
    const entityA2 = randomUUID();
    await adminQuery(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'admin'), ($1::uuid, $3::uuid, 'member')",
      [orgA.orgId, adminA, memberA],
    );
    await adminQuery(
      "INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1::uuid, $2::uuid, 'Branch 2', 'company', $3::uuid)",
      [orgA.orgId, entityA2, orgA.owner],
    );

    // Configure Global US GAAP on Org A default entity (USD, 2 decimal places).
    await configureBooksRegime(orgA, 'us_gaap', '2026-01-01');

    // RBAC: member and viewer cannot write targets; agent actor refused.
    await expect(
      rt.execute(
        'finance.costing.target.set',
        { kind: 'project', code: 'PRJ-USD', targetBudget: '1000.00', minGrossMarginPct: '25.00' },
        { actor: asUser(memberA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      rt.execute(
        'finance.costing.target.set',
        { kind: 'project', code: 'PRJ-USD', targetBudget: '1000.00', minGrossMarginPct: '25.00' },
        { actor: asUser(orgA.viewer), orgId: orgA.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      rt.execute(
        'finance.costing.target.set',
        { kind: 'project', code: 'PRJ-USD', targetBudget: '1000.00', minGrossMarginPct: '25.00' },
        {
          actor: { type: 'agent', agentId: randomUUID(), runId: randomUUID() },
          orgId: orgA.orgId,
          idempotencyKey: randomUUID(),
        },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Owner inserts over-budget target; admin inserts low-margin target; owner inserts ok target.
    const saved1 = await rt.execute<CostingTargetSetOutput>(
      'finance.costing.target.set',
      { kind: 'project', code: 'prj-over', targetBudget: '800.50', minGrossMarginPct: '15.00' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(saved1).toMatchObject({ kind: 'project', code: 'PRJ-OVER', targetBudget: '800.5', minGrossMarginPct: '15.00', deleted: false });

    await rt.execute<CostingTargetSetOutput>(
      'finance.costing.target.set',
      { kind: 'contract', code: 'CTR-LOW', targetBudget: '900.00', minGrossMarginPct: '40.00' },
      { actor: asUser(adminA), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    await rt.execute<CostingTargetSetOutput>(
      'finance.costing.target.set',
      { kind: 'department', code: 'DEPT-OK', targetBudget: '500.00', minGrossMarginPct: '30.00' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );

    // Post US GAAP entries in 2026-10 (exact decimal cents, cash account 1010).
    await postEntryViaDefiner(orgA, {
      date: '2026-10-05',
      description: 'US GAAP project P&L test',
      lines: [
        { line_no: 1, account_code: '1010', debit: '3000.00', credit: '0' },
        { line_no: 2, account_code: '4000', debit: '0', credit: '1000.00', costObjectKind: 'project', costObjectCode: 'PRJ-OVER' },
        { line_no: 3, account_code: '4000', debit: '0', credit: '1000.00', costObjectKind: 'contract', costObjectCode: 'CTR-LOW' },
        { line_no: 4, account_code: '4000', debit: '0', credit: '500.00', costObjectKind: 'department', costObjectCode: 'DEPT-OK' },
        { line_no: 5, account_code: '4000', debit: '0', credit: '500.00', costObjectKind: 'project', costObjectCode: 'PRJ-NONE' },
        // Direct costs (5000): PRJ-OVER = 700.51, CTR-LOW = 650.00 (35% gross margin < 40%), DEPT-OK = 200.00 (60%), PRJ-NONE = 100.00
        { line_no: 6, account_code: '5000', debit: '700.51', credit: '0', costObjectKind: 'project', costObjectCode: 'PRJ-OVER' },
        { line_no: 7, account_code: '5000', debit: '650.00', credit: '0', costObjectKind: 'contract', costObjectCode: 'CTR-LOW' },
        { line_no: 8, account_code: '5000', debit: '200.00', credit: '0', costObjectKind: 'department', costObjectCode: 'DEPT-OK' },
        { line_no: 9, account_code: '5000', debit: '100.00', credit: '0', costObjectKind: 'project', costObjectCode: 'PRJ-NONE' },
        // OpEx (6200): PRJ-OVER = 100.00 -> total spend = 800.51 (> 800.50 by 0.01!)
        { line_no: 10, account_code: '6200', debit: '100.00', credit: '0', costObjectKind: 'project', costObjectCode: 'PRJ-OVER' },
        { line_no: 11, account_code: '1010', debit: '0', credit: '1750.51' },
      ],
    });

    const pnl = await rt.query<CostingProjectPnlReportOut>(
      'finance.costing.project_pnl',
      { periodKind: 'month', period: '2026-10' },
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );
    expect(pnl.regime).toBe('us_gaap');
    expect(pnl.tieOut.reconciled).toBe(true);
    expect(pnl.targetAlertCounts).toEqual({
      overBudgetCount: 1,
      lowMarginCount: 1,
      okCount: 1,
      unconfiguredCount: 1,
    });
    expect(pnl.projects.find((p) => p.costObjectCode === 'PRJ-OVER')).toMatchObject({
      grossMarginPct: '29.95',
      budgetVariance: '0.01',
      overBudget: true,
      lowMargin: false,
      targetStatus: 'over_budget',
    });
    expect(pnl.projects.find((p) => p.costObjectCode === 'CTR-LOW')).toMatchObject({
      grossMarginPct: '35.00',
      marginVariancePct: '-5.00',
      overBudget: false,
      lowMargin: true,
      targetStatus: 'low_margin',
    });
    expect(pnl.projects.find((p) => p.costObjectCode === 'DEPT-OK')).toMatchObject({
      grossMarginPct: '60.00',
      overBudget: false,
      lowMargin: false,
      targetStatus: 'ok',
    });
    expect(pnl.projects.find((p) => p.costObjectCode === 'PRJ-NONE')).toMatchObject({
      targetStatus: 'unconfigured',
    });

    // Execute ly_project_pnl through the real read-only Runtime runner without passing actorCtx.currency.
    const lyRes = await executeLyFinanceTool(
      rt,
      'ly_project_pnl',
      { periodKind: 'month', period: '2026-10', limit: 10 },
      { actor: asUser(orgA.viewer), orgId: orgA.orgId, legalEntityId: orgA.entity, shield: createPiiShield() },
    );
    expect(lyRes.traceChip).toMatchObject({ tool: 'ly_project_pnl', status: 'done', rowCount: 4 });
    const lyJson = JSON.stringify(lyRes.maskedPayload);
    expect(lyJson).not.toContain('"label"');
    expect(lyJson).not.toContain('PRJ-OVER');
    expect(lyJson).toContain('[COST_OBJECT_1]');
    expect(lyRes.maskedPayload).toMatchObject({
      regime: 'us_gaap',
      currency: 'USD',
      tieOut: { reconciled: true },
      targetAlertCounts: { overBudgetCount: 1, lowMarginCount: 1, okCount: 1, unconfiguredCount: 1 },
    });

    // Reject fractional budget scale on zero-decimal VND books (assertBookAmount).
    await expect(
      rt.execute(
        'finance.costing.target.set',
        { kind: 'project', code: 'PRJ-VND', targetBudget: '100.50', minGrossMarginPct: null },
        { actor: asUser(orgB.owner), orgId: orgB.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'AMOUNT_SCALE' });

    // Cross-org and cross-legal-entity isolation.
    const listOrgB = await rt.query<CostingTargetListOutput>(
      'finance.costing.target.list',
      {},
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(listOrgB.items).toEqual([]);
    const listEntity2 = await rt.query<CostingTargetListOutput>(
      'finance.costing.target.list',
      { legalEntityId: entityA2 },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(listEntity2.items).toEqual([]);

    // Setting both targetBudget and minGrossMarginPct to null deletes the row and audits it.
    const cleared = await rt.execute<CostingTargetSetOutput>(
      'finance.costing.target.set',
      { kind: 'project', code: 'PRJ-OVER', targetBudget: null, minGrossMarginPct: null },
      { actor: asUser(orgA.owner), orgId: orgA.orgId, idempotencyKey: randomUUID() },
    );
    expect(cleared.deleted).toBe(true);
    const listAfterClear = await rt.query<CostingTargetListOutput>(
      'finance.costing.target.list',
      { kind: 'project', code: 'PRJ-OVER' },
      { actor: asUser(orgA.owner), orgId: orgA.orgId },
    );
    expect(listAfterClear.items).toEqual([]);

    // Audit rows recorded ok mutations without raw cost_object_code (ADR-0017), and denied attempts separately.
    const audits = await adminQuery<{ detail: Record<string, unknown> }>(
      "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1::uuid AND command = 'finance.costing.target.set' AND outcome = 'ok' ORDER BY occurred_at",
      [orgA.orgId],
    );
    expect(audits.length).toBe(4);
    for (const row of audits) {
      expect(row.detail).not.toHaveProperty('cost_object_code');
    }
    expect(audits[3]?.detail).toMatchObject({
      cost_object_kind: 'project',
      previous_target_budget: '800.50',
      deleted: true,
    });
    const deniedAudits = await adminQuery<{ n: string }>(
      "SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1::uuid AND command = 'finance.costing.target.set' AND outcome = 'denied'",
      [orgA.orgId],
    );
    expect(Number(deniedAudits[0]?.n)).toBeGreaterThanOrEqual(2);
  });
});
