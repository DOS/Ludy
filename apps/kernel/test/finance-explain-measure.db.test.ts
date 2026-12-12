// SPDX-License-Identifier: AGPL-3.0-only
// A measurement, not a rule (#8226): how much the report behind each finance `explain` costs on a busy ledger, so the PO can decide from numbers whether reading it a second time for a note is worth more work. It seeds
// 30,000 entries (60,000 lines) over the last 400 days in one entity, runs each report 15 times after a warm-up and prints, to the log of the run, the median and the 95th percentile of its time and the number of statements one
// call sends (the runtime's own context statements included). It asserts only that each report answers; it never asserts a time.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const ago = (months: number): Date => {
  const d = new Date();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - months);
  return d;
};
const ENDED_MONTH = `${ago(2).getUTCFullYear()}-${String(ago(2).getUTCMonth() + 1).padStart(2, '0')}`;
const ENDED_QUARTER = `${ago(4).getUTCFullYear()}-Q${Math.floor(ago(4).getUTCMonth() / 3) + 1}`;
const REPORTS = [
  { name: 'finance.overview', input: { range: 'last_30_days' } },
  { name: 'finance.cash_forecast', input: {} },
  { name: 'finance.expense_variance', input: { month: ENDED_MONTH } },
  { name: 'finance.unusual_entries.list', input: { month: ENDED_MONTH } },
  { name: 'finance.quarter_summary', input: { quarter: ENDED_QUARTER } },
] as const;
const RUNS = 15;

suite('the cost of the reports behind the finance explain notes (#8226, measurement)', () => {
  const dbName = `ludy_test_explain_measure_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let rt: Runtime;
  let orgId = '';
  let owner = '';
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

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
    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    pool = createPool({ connectionString: url.toString(), max: 4 });
    const db: Db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    owner = await upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `owner-${randomUUID().slice(0, 8)}@measure.test`, name: null });
    orgId = (await createOrg(rt, asUser(owner), `Sổ lớn ${randomUUID().slice(0, 6)}`)).orgId;
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      const entity = (await c.query<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId])).rows[0]?.id as string;
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      await c.query(
        `CREATE TEMP TABLE bulk ON COMMIT DROP AS
         SELECT g, ludy_kernel.uuid_v7() AS entry_id, ludy_kernel.uuid_v7() AS source_id, CURRENT_DATE - (g % 400) AS entry_date, g % 5 AS kind FROM pg_catalog.generate_series(1, 30000) g`,
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         SELECT $1, entry_id, entry_date, 'Lô ' || g, 'finance.journal_voucher', source_id, $2 FROM bulk`,
        [orgId, entity],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         SELECT $1::uuid, entry_id, 1, CASE kind WHEN 0 THEN '111' WHEN 1 THEN '112' WHEN 2 THEN '131' WHEN 3 THEN '156' ELSE '642' END, 1000 + g % 500, 0, $2::uuid FROM bulk
         UNION ALL
         SELECT $1::uuid, entry_id, 2, CASE kind WHEN 3 THEN '331' WHEN 4 THEN '112' ELSE '511' END, 0, 1000 + g % 500, $2::uuid FROM bulk`,
        [orgId, entity],
      );
      await c.query('COMMIT');
      await c.query('ANALYZE ludy_finance.journal_entry, ludy_finance.journal_line');
    } finally {
      await c.end();
    }
  }, 300_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('prints the time and the statements of each report on 60,000 lines', async () => {
    // Every statement a pg client sends while one call runs: the prototype's query is wrapped for the length of the measurement only.
    const proto = pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown };
    const original = proto.query;
    let statements = 0;
    proto.query = function (this: unknown, ...args: unknown[]) {
      statements++;
      return original.apply(this, args);
    };
    const lines: string[] = [];
    try {
      for (const report of REPORTS) {
        const ask = () => rt.query(report.name, report.input, { actor: asUser(owner), orgId });
        await ask();
        await ask();
        const times: number[] = [];
        let perCall = 0;
        for (let i = 0; i < RUNS; i++) {
          const before = statements;
          const start = performance.now();
          const answer = await ask();
          times.push(performance.now() - start);
          perCall = statements - before;
          expect(answer).toBeDefined();
        }
        times.sort((a, b) => a - b);
        const p50 = times[Math.ceil(0.5 * RUNS) - 1] as number;
        const p95 = times[Math.ceil(0.95 * RUNS) - 1] as number;
        lines.push(`[explain-measure] ${report.name}: p50 ${p50.toFixed(0)} ms, p95 ${p95.toFixed(0)} ms, ${perCall} statements per call (${RUNS} runs, 30000 entries)`);
      }
    } finally {
      proto.query = original;
    }
    console.info(lines.join('\n'));
  }, 600_000);
});
