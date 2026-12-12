// SPDX-License-Identifier: AGPL-3.0-only
// Query plan and rollup parity verification for finance balance reads (issue #8171) on PostgreSQL 17:
// 1. On a 50,000-entry / 100,000-line org across 24 months, EXPLAIN (FORMAT JSON) as ludy_app confirms zero Seq Scan
//    on journal_entry, journal_line and period_balance_delta, using the period rollup and text_pattern_ops/entity-date indexes.
// 2. On a real post_journal_entry-posted org with normal entries, same-month and cross-month reversals, 911 closing
//    entries, 131/331 duplicate-party merges and mid-month asOf dates, statements.period, ledger.period, overview,
//    home_money and cash_forecast match raw journal_line reference sums bit-for-bit.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; the run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { CashForecast, FinanceHomeMoney, FinanceOverview } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { financeCommands, financeQueries, type FinancialStatements, type LedgerReport } from '@ludy/mod-finance';
import { contextToken } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const ENTRIES = 50_000;

interface ExplainNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Plans?: ExplainNode[];
}

interface PlanSummary {
  nodeType: string;
  relationName: string | null;
  indexName: string | null;
}

function collectPlanNodes(node: ExplainNode, out: PlanSummary[] = []): PlanSummary[] {
  out.push({
    nodeType: node['Node Type'],
    relationName: node['Relation Name'] ?? null,
    indexName: node['Index Name'] ?? null,
  });
  for (const child of node.Plans ?? []) collectPlanNodes(child, out);
  return out;
}

function canonical(value: DecimalValue): string {
  return value.isZero() ? '0' : value.toFixed();
}

suite('finance balance rollup plans and parity (#8171)', () => {
  const dbName = `ludy_test_balance_plans_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let owner = '';
  let perfOrgId = '';
  let perfEntityId = '';
  let parityOrgId = '';
  let parityEntityId = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function asApp<T>(orgId: string, userId: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await appPool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async function explainNodes(orgId: string, sqlText: string, params: unknown[]): Promise<PlanSummary[]> {
    return asApp(orgId, owner, async (c) => {
      const { rows } = await c.query<{ 'QUERY PLAN': Array<{ Plan: ExplainNode }> }>(`EXPLAIN (FORMAT JSON) ${sqlText}`, params);
      const root = rows[0]?.['QUERY PLAN']?.[0]?.Plan;
      if (!root) throw new Error('EXPLAIN returned no plan');
      return collectPlanNodes(root);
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

    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    appPool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(appPool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });

    owner = await upsertIdentity(db, {
      issuer: 'test',
      subject: `balance-plans-${randomUUID().slice(0, 8)}`,
      email: `balance-plans-${randomUUID().slice(0, 8)}@example.com`,
      name: null,
    });
    ({ orgId: perfOrgId } = await createOrg(rt, asUser(owner), 'Org 100k Balance Plans'));
    ({ orgId: parityOrgId } = await createOrg(rt, asUser(owner), 'Org Parity Rollup'));

    const entityOf = async (orgId: string) =>
      String((await admin((c) => c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 LIMIT 1', [orgId]))).rows[0]?.id);
    perfEntityId = await entityOf(perfOrgId);
    parityEntityId = await entityOf(parityOrgId);
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('uses rollup and new indexes with zero Seq Scan on a 100k-line seeded org', async () => {
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        const p1 = String((await c.query<{ id: string }>(`INSERT INTO ludy_kernel.party (org_id, name, tax_code) VALUES ($1, 'KH A', '0100000011') RETURNING id`, [perfOrgId])).rows[0]?.id);
        const p2 = String((await c.query<{ id: string }>(`INSERT INTO ludy_kernel.party (org_id, name, tax_code) VALUES ($1, 'KH B', '0100000012') RETURNING id`, [perfOrgId])).rows[0]?.id);
        const v1 = String((await c.query<{ id: string }>(`INSERT INTO ludy_kernel.party (org_id, name, tax_code) VALUES ($1, 'NCC A', '0300000011') RETURNING id`, [perfOrgId])).rows[0]?.id);
        const v2 = String((await c.query<{ id: string }>(`INSERT INTO ludy_kernel.party (org_id, name, tax_code) VALUES ($1, 'NCC B', '0300000012') RETURNING id`, [perfOrgId])).rows[0]?.id);

        await c.query('ALTER TABLE ludy_finance.journal_entry DISABLE TRIGGER USER');
        await c.query('ALTER TABLE ludy_finance.journal_line DISABLE TRIGGER USER');
        await c.query('ALTER TABLE ludy_finance.period_balance_delta DISABLE TRIGGER USER');

        await c.query(
          `CREATE TEMP TABLE seeded ON COMMIT DROP AS
           SELECT g,
                  ludy_kernel.uuid_v7() AS entry_id,
                  ludy_kernel.uuid_v7() AS source_id,
                  (DATE '2024-01-01' + ((g % 730)))::date AS entry_date,
                  (100000 + (g % 50000))::numeric AS amount,
                  CASE (g % 10)
                    WHEN 0 THEN '131'
                    WHEN 1 THEN '6422'
                    WHEN 2 THEN '1111'
                    WHEN 3 THEN '1121'
                    WHEN 4 THEN '6422'
                    WHEN 5 THEN '6422'
                    WHEN 6 THEN '6422'
                    WHEN 7 THEN '6422'
                    WHEN 8 THEN '1121'
                    ELSE '5111'
                  END AS dr_acct,
                  CASE (g % 10)
                    WHEN 0 THEN '5111'
                    WHEN 1 THEN '331'
                    WHEN 2 THEN '5111'
                    WHEN 3 THEN '5111'
                    WHEN 4 THEN '1111'
                    WHEN 5 THEN '1121'
                    WHEN 6 THEN '1121'
                    WHEN 7 THEN '1111'
                    WHEN 8 THEN '4111'
                    ELSE '911'
                  END AS cr_acct,
                  CASE WHEN (g % 10) = 0 THEN (CASE WHEN (g % 20) = 0 THEN $1::uuid ELSE $2::uuid END) ELSE NULL END AS dr_party,
                  CASE WHEN (g % 10) = 1 THEN (CASE WHEN (g % 20) = 1 THEN $3::uuid ELSE $4::uuid END) ELSE NULL END AS cr_party
           FROM pg_catalog.generate_series(1, $5::int) AS g`,
          [p1, p2, v1, v2, ENTRIES],
        );

        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, legal_entity_id, id, entry_date, description, source_type, source_id)
           SELECT $1::uuid, $2::uuid, entry_id, entry_date, 'Seed ' || g, 'test.seed', source_id
           FROM seeded`,
          [perfOrgId, perfEntityId],
        );

        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, legal_entity_id, entry_id, line_no, account_code, party_id, debit, credit)
           SELECT $1::uuid, $2::uuid, entry_id, 1, dr_acct, dr_party, amount, 0 FROM seeded
           UNION ALL
           SELECT $1::uuid, $2::uuid, entry_id, 2, cr_acct, cr_party, 0, amount FROM seeded`,
          [perfOrgId, perfEntityId],
        );

        await c.query(
          `INSERT INTO ludy_finance.period_balance_delta (org_id, legal_entity_id, entry_id, account_code, period_month, debit, credit, line_count)
           SELECT $1::uuid, $2::uuid, entry_id, account_code, pg_catalog.date_trunc('month', entry_date)::date,
                  pg_catalog.sum(debit), pg_catalog.sum(credit), pg_catalog.count(*)::int
           FROM (
             SELECT entry_id, entry_date, dr_acct AS account_code, amount AS debit, 0::numeric AS credit FROM seeded
             UNION ALL
             SELECT entry_id, entry_date, cr_acct AS account_code, 0::numeric AS debit, amount AS credit FROM seeded
           ) AS x
           GROUP BY entry_id, account_code, pg_catalog.date_trunc('month', entry_date)::date`,
          [perfOrgId, perfEntityId],
        );

        await c.query('ALTER TABLE ludy_finance.journal_entry ENABLE TRIGGER USER');
        await c.query('ALTER TABLE ludy_finance.journal_line ENABLE TRIGGER USER');
        await c.query('ALTER TABLE ludy_finance.period_balance_delta ENABLE TRIGGER USER');
        await c.query('COMMIT');
      } catch (error) {
        await c.query('ROLLBACK');
        throw error;
      }
      await c.query('VACUUM ANALYZE ludy_finance.journal_entry, ludy_finance.journal_line, ludy_finance.period_balance_delta');
    });

    const hotTables = new Set(['journal_entry', 'journal_line', 'period_balance_delta']);
    const assertNoSeqScan = (label: string, nodes: PlanSummary[]) => {
      const seqScans = nodes.filter((n) => n.nodeType === 'Seq Scan' && n.relationName !== null && hotTables.has(n.relationName));
      expect(seqScans, `${label}: unexpected Seq Scan in ${JSON.stringify(nodes)}`).toEqual([]);
    };

    // 1. Opening / B01 non-131/331 rollup from period_balance_delta.
    const b01RollupNodes = await explainNodes(
      perfOrgId,
      `SELECT d.account_code, NULL::uuid AS party_id, false AS reversal, sum(d.debit) AS debit, sum(d.credit) AS credit
       FROM ludy_finance.period_balance_delta AS d
       WHERE d.org_id = $1::uuid
         AND d.legal_entity_id = $2::uuid
         AND d.period_month <= $3::date
         AND d.account_code NOT LIKE '131%'
         AND d.account_code NOT LIKE '331%'
       GROUP BY d.account_code`,
      [perfOrgId, perfEntityId, '2025-03-01'],
    );
    assertNoSeqScan('B01 non-party rollup', b01RollupNodes);
    const deltaIndexes = new Set(['period_balance_delta_month_idx', 'period_balance_delta_acct_pat_idx', 'period_balance_delta_balance_idx']);
    expect(
      b01RollupNodes.some((n) => n.indexName !== null && deltaIndexes.has(n.indexName)),
      `B01 non-party rollup should use period_balance_delta index, got ${JSON.stringify(b01RollupNodes)}`,
    ).toBe(true);

    // 2. 111%/112% cash rollup from period_balance_delta using leakproof range predicates under RLS.
    const cashRollupNodes = await explainNodes(
      perfOrgId,
      `SELECT d.account_code, NULL::uuid AS party_id, false AS reversal, sum(d.debit) AS debit, sum(d.credit) AS credit
       FROM ludy_finance.period_balance_delta AS d
       WHERE d.org_id = $1::uuid
         AND d.legal_entity_id = $2::uuid
         AND d.period_month <= $3::date
         AND ((d.account_code >= '111' AND d.account_code < '112' AND d.account_code LIKE '111%')
           OR (d.account_code >= '112' AND d.account_code < '113' AND d.account_code LIKE '112%'))
       GROUP BY d.account_code`,
      [perfOrgId, perfEntityId, '2025-03-01'],
    );
    assertNoSeqScan('111%/112% cash rollup', cashRollupNodes);
    expect(
      cashRollupNodes.some((n) => n.indexName !== null && deltaIndexes.has(n.indexName)),
      `111%/112% cash rollup should use period_balance_delta index, got ${JSON.stringify(cashRollupNodes)}`,
    ).toBe(true);

    // 3. 131%/331% party read from journal_line using leakproof >=/< range predicates under RLS (Index Only Scan on journal_line_entity_acct_pat_idx).
    const partyNodes = await explainNodes(
      perfOrgId,
      `SELECT jl.account_code, COALESCE(dp.duplicate_of, jl.party_id) AS party_id,
              j.reverses_entry_id IS NOT NULL AS reversal, sum(jl.debit) AS debit, sum(jl.credit) AS credit
       FROM ludy_finance.journal_line AS jl
       INNER JOIN ludy_finance.journal_entry AS j ON j.org_id = jl.org_id AND j.id = jl.entry_id
       LEFT JOIN ludy_kernel.party AS dp ON dp.org_id = jl.org_id AND dp.id = jl.party_id
       WHERE jl.org_id = $1::uuid
         AND jl.legal_entity_id = $2::uuid
         AND jl.account_code >= '131' AND jl.account_code < '132' AND jl.account_code LIKE '131%'
         AND j.org_id = $1::uuid
         AND j.legal_entity_id = $2::uuid
         AND j.entry_date <= $3::date
       GROUP BY jl.account_code, COALESCE(dp.duplicate_of, jl.party_id), j.reverses_entry_id IS NOT NULL
       UNION ALL
       SELECT jl.account_code, COALESCE(dp.duplicate_of, jl.party_id) AS party_id,
              j.reverses_entry_id IS NOT NULL AS reversal, sum(jl.debit) AS debit, sum(jl.credit) AS credit
       FROM ludy_finance.journal_line AS jl
       INNER JOIN ludy_finance.journal_entry AS j ON j.org_id = jl.org_id AND j.id = jl.entry_id
       LEFT JOIN ludy_kernel.party AS dp ON dp.org_id = jl.org_id AND dp.id = jl.party_id
       WHERE jl.org_id = $1::uuid
         AND jl.legal_entity_id = $2::uuid
         AND jl.account_code >= '331' AND jl.account_code < '332' AND jl.account_code LIKE '331%'
         AND j.org_id = $1::uuid
         AND j.legal_entity_id = $2::uuid
         AND j.entry_date <= $3::date
       GROUP BY jl.account_code, COALESCE(dp.duplicate_of, jl.party_id), j.reverses_entry_id IS NOT NULL`,
      [perfOrgId, perfEntityId, '2025-03-31'],
    );
    assertNoSeqScan('131%/331% party read', partyNodes);
    expect(
      partyNodes.some((n) => n.indexName === 'journal_line_entity_acct_pat_idx'),
      `131%/331% read should use journal_line_entity_acct_pat_idx, got ${JSON.stringify(partyNodes)}`,
    ).toBe(true);

    // 4. Period [from, to] read (B02 / partial month) using journal_entry_entity_date_idx.
    const periodNodes = await explainNodes(
      perfOrgId,
      `SELECT l.account_code, COALESCE(dp.duplicate_of, l.party_id) AS party_id,
              j.reverses_entry_id IS NOT NULL AS reversal, sum(l.debit) AS debit, sum(l.credit) AS credit
       FROM ludy_finance.journal_line AS l
       INNER JOIN ludy_finance.journal_entry AS j ON j.org_id = l.org_id AND j.id = l.entry_id
       LEFT JOIN ludy_kernel.party AS dp ON dp.org_id = l.org_id AND dp.id = l.party_id
       WHERE l.org_id = $1::uuid
         AND l.legal_entity_id = $2::uuid
         AND j.org_id = $1::uuid
         AND j.legal_entity_id = $2::uuid
         AND j.entry_date >= $3::date
         AND j.entry_date <= $4::date
       GROUP BY l.account_code, COALESCE(dp.duplicate_of, l.party_id), j.reverses_entry_id IS NOT NULL`,
      [perfOrgId, perfEntityId, '2025-03-01', '2025-03-31'],
    );
    assertNoSeqScan('period [from, to] read', periodNodes);
    expect(
      periodNodes.some((n) => n.indexName === 'journal_entry_entity_date_idx' || n.indexName === 'journal_entry_date_idx'),
      `period [from, to] read should use journal_entry date index, got ${JSON.stringify(periodNodes)}`,
    ).toBe(true);
  }, 300_000);

  it('matches raw journal_line sums bit-for-bit across statements, ledger, overview, home_money and cash_forecast', async () => {
    const createParty = async (name: string, taxCode: string) =>
      String((await admin((c) => c.query<{ id: string }>(`INSERT INTO ludy_kernel.party (org_id, name, tax_code) VALUES ($1, $2, $3) RETURNING id`, [parityOrgId, name, taxCode]))).rows[0]?.id);
    const customerKept = await createParty('KH Chinh', '0101234561');
    const customerDup = await createParty('KH Trung', '0101234562');
    const vendor = await createParty('NCC Chinh', '0301234561');
    await admin((c) => c.query('UPDATE ludy_kernel.party SET duplicate_of = $1 WHERE org_id = $2 AND id = $3', [customerKept, parityOrgId, customerDup]));

    interface LineSpec {
      account: string;
      debit?: string;
      credit?: string;
      party?: string;
    }
    const post = (date: string, lines: LineSpec[], description: string, reversesEntryId: string | null = null) =>
      asApp(parityOrgId, owner, async (c) => {
        const { rows } = await c.query<{ id: string }>(
          `SELECT ludy_finance.post_journal_entry($1::date, $2, 'test.parity', $3::uuid, $4::jsonb, $5::uuid, 1, $6::uuid) AS id`,
          [
            date,
            description,
            randomUUID(),
            JSON.stringify(lines.map((l, i) => ({ line_no: i + 1, account_code: l.account, debit: l.debit ?? '0', credit: l.credit ?? '0', ...(l.party ? { party_id: l.party } : {}) }))),
            reversesEntryId,
            parityEntityId,
          ],
        );
        return String(rows[0]?.id);
      });

    // Month 1 (2025-01): normal entries, duplicate-party receivable, same-month reversal, and an entry reversed in Month 2.
    await post('2025-01-05', [{ account: '1121', debit: '50000000' }, { account: '4111', credit: '50000000' }], 'Gop von');
    await post('2025-01-10', [{ account: '1111', debit: '10000000' }, { account: '1121', credit: '10000000' }], 'Rut tien mat');
    await post('2025-01-15', [{ account: '131', debit: '12000000', party: customerKept }, { account: '5111', credit: '12000000' }], 'Ban hang KH chinh');
    await post('2025-01-18', [{ account: '131', debit: '4000000', party: customerDup }, { account: '5111', credit: '4000000' }], 'Ban hang KH trung');
    await post('2025-01-20', [{ account: '6422', debit: '3000000' }, { account: '331', credit: '3000000', party: vendor }], 'Chi phi NCC');
    const jan22 = await post('2025-01-22', [{ account: '6422', debit: '1500000' }, { account: '1111', credit: '1500000' }], 'Chi phi sai');
    await post('2025-01-25', [{ account: '1111', debit: '1500000' }, { account: '6422', credit: '1500000' }], 'Dao chi phi sai', jan22);
    const jan28 = await post('2025-01-28', [{ account: '6422', debit: '2000000' }, { account: '1121', credit: '2000000' }], 'Chi phi dao thang sau');

    // Month 2 (2025-02): cross-month reversal, duplicate-party receipt netting into customer advance, supplier payment, sale, and 911 closing.
    await post('2025-02-05', [{ account: '1121', debit: '2000000' }, { account: '6422', credit: '2000000' }], 'Dao chi phi thang 1', jan28);
    await post('2025-02-10', [{ account: '1121', debit: '17000000' }, { account: '131', credit: '17000000', party: customerKept }], 'Thu tien KH (gom ca KH trung va tra truoc)');
    await post('2025-02-12', [{ account: '331', debit: '1200000', party: vendor }, { account: '1121', credit: '1200000' }], 'Tra tien NCC');
    await post('2025-02-20', [{ account: '1111', debit: '5000000' }, { account: '5111', credit: '5000000' }], 'Ban hang tien mat');
    await post('2025-02-28', [{ account: '5111', debit: '21000000' }, { account: '911', credit: '21000000' }], 'Ket chuyen doanh thu');
    await post('2025-02-28', [{ account: '911', debit: '3000000' }, { account: '6422', credit: '3000000' }], 'Ket chuyen chi phi');
    await post('2025-02-28', [{ account: '911', debit: '18000000' }, { account: '4212', credit: '18000000' }], 'Ket chuyen lai');

    // Month 3 (2025-03): one entry on or before mid-month asOf (2025-03-15) and one after (2025-03-20).
    await post('2025-03-10', [{ account: '1111', debit: '2500000' }, { account: '5111', credit: '2500000' }], 'Ban hang dau thang 3');
    await post('2025-03-20', [{ account: '1121', debit: '7000000' }, { account: '5111', credit: '7000000' }], 'Ban hang cuoi thang 3');

    // Raw journal_line reference query (never reads period_balance_delta).
    const rawAsOf = async (asOf: string) =>
      asApp(parityOrgId, owner, async (c) => {
        const { rows } = await c.query<{ account_code: string; party_id: string | null; debit: string; credit: string }>(
          `SELECT l.account_code,
                  CASE WHEN l.account_code LIKE '131%' OR l.account_code LIKE '331%' THEN COALESCE(dp.duplicate_of, l.party_id) ELSE NULL END AS party_id,
                  sum(l.debit)::text AS debit,
                  sum(l.credit)::text AS credit
           FROM ludy_finance.journal_line AS l
           INNER JOIN ludy_finance.journal_entry AS j ON j.org_id = l.org_id AND j.id = l.entry_id
           LEFT JOIN ludy_kernel.party AS dp ON dp.org_id = l.org_id AND dp.id = l.party_id
           WHERE l.org_id = $1::uuid
             AND l.legal_entity_id = $2::uuid
             AND j.entry_date <= $3::date
           GROUP BY 1, 2`,
          [parityOrgId, parityEntityId, asOf],
        );
        return rows;
      });

    const netByPrefix = (rows: Array<{ account_code: string; party_id: string | null; debit: string; credit: string }>, prefixes: string[], side: 'debit' | 'credit', byParty = false) => {
      const buckets = new Map<string, DecimalValue>();
      for (const r of rows) {
        if (!prefixes.some((p) => r.account_code.startsWith(p))) continue;
        const key = byParty ? `${r.account_code}|${r.party_id ?? ''}` : r.account_code;
        const prev = buckets.get(key) ?? new Decimal(0);
        buckets.set(key, prev.plus(r.debit).minus(r.credit));
      }
      let total: DecimalValue = new Decimal(0);
      for (const net of buckets.values()) {
        if (side === 'debit' && net.greaterThan(0)) total = total.plus(net);
        if (side === 'credit' && net.lessThan(0)) total = total.plus(net.negated());
      }
      return canonical(total);
    };

    const rawFeb28 = await rawAsOf('2025-02-28');
    const rawMar15 = await rawAsOf('2025-03-15');
    const rawMar31 = await rawAsOf('2025-03-31');

    // 1. finance.statements.period (2025-02 with 911 closing + duplicate-party netting, and 2025-03).
    const stmtFeb = await rt.query<FinancialStatements>('finance.statements.period', { period: '2025-02', legalEntityId: parityEntityId }, { actor: asUser(owner), orgId: parityOrgId });
    const stmtMar = await rt.query<FinancialStatements>('finance.statements.period', { period: '2025-03', legalEntityId: parityEntityId }, { actor: asUser(owner), orgId: parityOrgId });
    const lineOf = (lines: Array<{ code: string; amount: string }>, code: string) => lines.find((l) => l.code === code)?.amount;

    expect(stmtFeb.b01.balanced).toBe(true);
    expect(lineOf(stmtFeb.b01.lines, '110')).toBe(netByPrefix(rawFeb28, ['111', '112'], 'debit'));
    expect(lineOf(stmtFeb.b01.lines, '131')).toBe(netByPrefix(rawFeb28, ['131'], 'debit', true));
    expect(lineOf(stmtFeb.b01.lines, '312')).toBe(netByPrefix(rawFeb28, ['131'], 'credit', true));
    expect(lineOf(stmtFeb.b01.lines, '311')).toBe(netByPrefix(rawFeb28, ['331'], 'credit', true));
    // Duplicate-party merge: 12M (kept) + 4M (dup) - 17M receipt = 1M customer advance (line 312), 0 receivable (line 131).
    expect(lineOf(stmtFeb.b01.lines, '131')).toBe('0');
    expect(lineOf(stmtFeb.b01.lines, '312')).toBe('1000000');

    expect(stmtMar.b01.balanced).toBe(true);
    expect(lineOf(stmtMar.b01.lines, '110')).toBe(netByPrefix(rawMar31, ['111', '112'], 'debit'));
    expect(lineOf(stmtMar.b01.lines, '311')).toBe(netByPrefix(rawMar31, ['331'], 'credit', true));

    // 2. finance.ledger.period (2025-02 opening reads 2025-01 rollup + 131/331 party; 2025-03 reads 2025-01..2025-02).
    const ledgerFeb = await rt.query<LedgerReport>('finance.ledger.period', { period: '2025-02', legalEntityId: parityEntityId }, { actor: asUser(owner), orgId: parityOrgId });
    const ledgerMar = await rt.query<LedgerReport>('finance.ledger.period', { period: '2025-03', legalEntityId: parityEntityId }, { actor: asUser(owner), orgId: parityOrgId });
    expect(ledgerFeb.trialBalance.balanced).toBe(true);
    expect(ledgerMar.trialBalance.balanced).toBe(true);
    const tbRow = (rep: LedgerReport, code: string) => rep.trialBalance.rows.find((r) => r.accountCode === code);
    expect(tbRow(ledgerMar, '1111')?.openingDebit).toBe(netByPrefix(rawFeb28, ['1111'], 'debit'));
    expect(tbRow(ledgerMar, '1121')?.openingDebit).toBe(netByPrefix(rawFeb28, ['1121'], 'debit'));
    expect(tbRow(ledgerMar, '131')?.openingCredit).toBe(netByPrefix(rawFeb28, ['131'], 'credit', true));
    expect(tbRow(ledgerMar, '331')?.openingCredit).toBe(netByPrefix(rawFeb28, ['331'], 'credit', true));
    // Duplicate-party opening in Feb receivables ledger: 12M + 4M = 16M under customerKept only.
    expect(ledgerFeb.receivables.rows).toHaveLength(1);
    expect(ledgerFeb.receivables.rows[0]?.opening).toBe('16000000');

    // 3. finance.overview with mid-month asOf = 2025-03-15 (period_balance_delta < 2025-03-01 UNION ALL partial month 2025-03-01..2025-03-15).
    const overview = await rt.query<FinanceOverview>('finance.overview', { range: 'last_30_days', asOf: '2025-03-15', legalEntityId: parityEntityId }, { actor: asUser(owner), orgId: parityOrgId });
    expect(overview.cash.amount).toBe(netByPrefix(rawMar15, ['111', '112'], 'debit'));
    expect(overview.receivables.amount).toBe(netByPrefix(rawMar15, ['131'], 'debit', true));
    expect(overview.payables.amount).toBe(netByPrefix(rawMar15, ['331'], 'credit', true));

    // 4. finance.home_money with mid-month (2025-03-15) and month-end (2025-02-28).
    const homeMar15 = await rt.query<FinanceHomeMoney>('finance.home_money', { asOf: '2025-03-15' }, { actor: asUser(owner), orgId: parityOrgId });
    const homeFeb28 = await rt.query<FinanceHomeMoney>('finance.home_money', { asOf: '2025-02-28' }, { actor: asUser(owner), orgId: parityOrgId });
    if (!homeMar15.available || !homeFeb28.available) throw new Error('home_money should be available for owner');
    expect(homeMar15.bank).toBe(netByPrefix(rawMar15, ['112'], 'debit'));
    expect(homeMar15.receivables).toBe(netByPrefix(rawMar15, ['131'], 'debit', true));
    expect(homeMar15.payables).toBe(netByPrefix(rawMar15, ['331'], 'credit', true));
    expect(homeFeb28.bank).toBe(netByPrefix(rawFeb28, ['112'], 'debit'));

    // 5. finance.cash_forecast with mid-month asOf = 2025-03-15.
    const forecast = await rt.query<CashForecast>('finance.cash_forecast', { asOf: '2025-03-15', legalEntityId: parityEntityId }, { actor: asUser(owner), orgId: parityOrgId });
    expect(forecast.openingCash).toBe(netByPrefix(rawMar15, ['111', '112'], 'debit'));
  }, 120_000);
});
