// The nightly period balance reconciliation and the backfill of the deltas (issue #1284) on a real PostgreSQL 17. The
// backfill migration gives every entry posted before the deltas existed its deltas, once, however often it runs; the
// worker job resolves while the deltas match the journal lines and fails with references, not amounts, when they do
// not. The database rules are in test/invariant/period-balance.db.test.ts.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; the run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import {
  PERIOD_BALANCE_VERIFY_CRON,
  PeriodBalanceMismatchError,
  findPeriodBalanceDifferences,
  getPeriodBalanceCursor,
  runPeriodBalanceReconciliation,
  type PeriodBalanceReconciliationOptions,
} from '../src/period-balance.ts';
import { QUEUES } from '../src/jobs-schema.ts';
import { TEST_MANIFESTS } from './manifests.ts';
import { contextToken } from './context-token.ts';
import { rewriteHistoricalCoreSql } from './pre-cutover-db.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const BACKFILL = rewriteHistoricalCoreSql(readFileSync(new URL('../../../supabase/migrations/20261101160100_crove_finance_period_balance_backfill.sql', import.meta.url), 'utf8'));

const suite = ADMIN ? describe : describe.skip;

suite('period balance reconciliation (#1284)', () => {
  const dbName = `ludy_test_period_reconcile_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let userId = '';
  let orgId = '';

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const post = async (date: string, debit: string) => {
    const c = new pg.Client({ connectionString: appUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
      const lines = [
        { line_no: 1, account_code: '6422', debit, credit: '0' },
        { line_no: 2, account_code: '331', debit: '0', credit: debit },
      ];
      const { rows } = await c.query<{ id: string }>(
        `SELECT ludy_finance.post_journal_entry($1::date, 'reconcile', 'test.reconcile', $2::uuid, $3::jsonb, NULL::uuid, 1) AS id`,
        [date, randomUUID(), JSON.stringify(lines)],
      );
      await c.query('COMMIT');
      return rows[0]?.id as string;
    } finally {
      await c.end();
    }
  };

  // An entry written by the database owner, as one posted before the deltas existed: lines, no deltas.
  const legacyEntry = (date: string, amount: string) =>
    withAdmin(async (a) => {
      await a.query('BEGIN');
      const { rows } = await a.query<{ id: string }>(
        `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id) VALUES ($1, $2, 'legacy', 'test.legacy', $3) RETURNING id`,
        [orgId, date, randomUUID()],
      );
      await a.query(`INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit) VALUES ($1, $2, 1, '1111', $3, 0), ($1, $2, 2, '5111', 0, $3)`, [
        orgId,
        rows[0]?.id,
        amount,
      ]);
      await a.query('COMMIT');
      return rows[0]?.id as string;
    });

  const deltaCount = () =>
    withAdmin(async (a) => Number((await a.query<{ n: string }>(`SELECT count(*) AS n FROM ludy_finance.period_balance_delta WHERE org_id = $1`, [orgId])).rows[0]?.n));

  const runVerify = (options?: PeriodBalanceReconciliationOptions) =>
    workerDb.transaction().setIsolationLevel('repeatable read').execute((trx) => runPeriodBalanceReconciliation(trx, options));

  const runBackfill = () =>
    withAdmin(async (a) => {
      await a.query('BEGIN');
      await a.query(BACKFILL);
      await a.query('COMMIT');
    });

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
    appUrl = app.toString();
    const worker = new URL(adminUrl);
    worker.username = 'ludy_worker';
    worker.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: worker.toString(), max: 1 });
    workerDb = createDb(workerPool);
    pool = createPool({ connectionString: appUrl, max: 1 });
    const db = createDb(pool);
    const runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: 'in.test' }) });
    userId = await upsertIdentity(db, { issuer: 'test', subject: 'period-reconcile', email: 'reconcile@period.test', name: null });
    orgId = (await createOrg(runtime, { type: 'user', userId, aal: 'aal1' }, 'Reconcile')).orgId;
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('has the queue the worker schedules nightly', async () => {
    expect(QUEUES.periodBalanceVerify).toBe('finance-period-balance-verify');
    expect(PERIOD_BALANCE_VERIFY_CRON).toBe('40 3 * * *');
    const queues = await withAdmin(async (a) => (await a.query<{ name: string }>(`SELECT name FROM ludy_jobs.queue WHERE name = $1`, [QUEUES.periodBalanceVerify])).rows);
    expect(queues).toEqual([{ name: QUEUES.periodBalanceVerify }]);
  });

  it('backfills the deltas of entries posted without them, once however often it runs', async () => {
    await post('2026-08-10', '400000');
    const legacy = [await legacyEntry('2026-07-31', '120000'), await legacyEntry('2026-08-01', '80000')];
    const before = await deltaCount();
    expect(await findPeriodBalanceDifferences(workerDb)).toHaveLength(4);
    await runBackfill();
    expect(await deltaCount()).toBe(before + 4);
    await runBackfill();
    expect(await deltaCount()).toBe(before + 4);
    const months = await withAdmin(async (a) =>
      (
        await a.query<{ entry: string; month: string; account: string; debit: string }>(
          `SELECT entry_id AS entry, period_month::text AS month, account_code AS account, debit::numeric(30,4)::text AS debit
           FROM ludy_finance.period_balance_delta WHERE org_id = $1 AND entry_id = ANY($2::uuid[]) ORDER BY month, account`,
          [orgId, legacy],
        )
      ).rows,
    );
    expect(months).toEqual([
      { entry: legacy[0], month: '2026-07-01', account: '1111', debit: '120000.0000' },
      { entry: legacy[0], month: '2026-07-01', account: '5111', debit: '0.0000' },
      { entry: legacy[1], month: '2026-08-01', account: '1111', debit: '80000.0000' },
      { entry: legacy[1], month: '2026-08-01', account: '5111', debit: '0.0000' },
    ]);
    await expect(runVerify()).resolves.toMatchObject({ mode: 'full', checkedEntries: 3 });
  });

  it('fails the run with references and no amounts when a delta and the ledger disagree', async () => {
    const entry = await post('2026-09-03', '777777');
    await expect(runVerify()).resolves.toMatchObject({ mode: 'incremental', checkedEntries: 1 });
    await withAdmin(async (a) => {
      await a.query('BEGIN');
      await a.query('SET LOCAL session_replication_role = replica');
      await a.query(`UPDATE ludy_finance.period_balance_delta SET credit = credit + 1 WHERE org_id = $1 AND entry_id = $2 AND account_code = '331'`, [orgId, entry]);
      await a.query('COMMIT');
    });
    const error = await runVerify({ forceFull: true }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(PeriodBalanceMismatchError);
    const mismatch = error as PeriodBalanceMismatchError;
    expect(mismatch.differences).toEqual([{ orgId, accountCode: '331', periodMonth: '2026-09-01', entryId: entry, mismatch: ['credit'] }]);
    expect(mismatch.message).toBe(
      `PERIOD_BALANCE_MISMATCH: 1 difference(s) between period_balance_delta and journal_line: org ${orgId} account 331 month 2026-09 entry ${entry} (credit)`,
    );
    expect(mismatch.message).not.toContain('777777');
  });
});

suite('incremental period balance reconciliation (#1415)', () => {
  const dbName = `ludy_test_period_inc_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let workerDb: Db;
  let userId = '';
  let orgId = '';

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const runVerify = (options?: PeriodBalanceReconciliationOptions) =>
    workerDb.transaction().setIsolationLevel('repeatable read').execute((trx) => runPeriodBalanceReconciliation(trx, options));

  const post = async (date: string, debit: string, reversesEntryId: string | null = null) => {
    const c = new pg.Client({ connectionString: appUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
      const lines = reversesEntryId
        ? [
            { line_no: 1, account_code: '6422', debit: '0', credit: debit },
            { line_no: 2, account_code: '331', debit, credit: '0' },
          ]
        : [
            { line_no: 1, account_code: '6422', debit, credit: '0' },
            { line_no: 2, account_code: '331', debit: '0', credit: debit },
          ];
      const { rows } = await c.query<{ id: string }>(
        `SELECT ludy_finance.post_journal_entry($1::date, 'incremental reconcile', 'test.reconcile', $2::uuid, $3::jsonb, $4::uuid, 1) AS id`,
        [date, randomUUID(), JSON.stringify(lines), reversesEntryId],
      );
      await c.query('COMMIT');
      return rows[0]?.id as string;
    } finally {
      await c.end();
    }
  };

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
    appUrl = app.toString();
    const worker = new URL(adminUrl);
    worker.username = 'ludy_worker';
    worker.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: worker.toString(), max: 1 });
    workerDb = createDb(workerPool);
    pool = createPool({ connectionString: appUrl, max: 1 });
    const db = createDb(pool);
    const runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: 'in.test' }) });
    userId = await upsertIdentity(db, { issuer: 'test', subject: 'period-reconcile-inc', email: 'inc@period.test', name: null });
    orgId = (await createOrg(runtime, { type: 'user', userId, aal: 'aal1' }, 'Incremental Reconcile')).orgId;
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('starts with a full pass, advances cursor cleanly across incremental runs and reversals, and handles empty windows', async () => {
    expect(await getPeriodBalanceCursor(workerDb)).toBeNull();
    const e1 = await post('2026-08-15', '500000');
    const day0 = new Date('2026-09-01T03:40:00.000Z');
    const first = await runVerify({ now: () => day0 });
    expect(first).toMatchObject({ mode: 'full', checkedEntries: 1 });

    const c1 = await getPeriodBalanceCursor(workerDb);
    expect(c1).not.toBeNull();
    expect(c1?.lastMode).toBe('full');
    expect(c1?.lastCheckedEntries).toBe(1);
    expect(c1?.lastCheckedEntryId).toBe(e1);
    expect(c1?.lastFullPassAt.toISOString()).toBe(day0.toISOString());
    expect(c1?.lastCleanAt.toISOString()).toBe(day0.toISOString());

    const day1 = new Date('2026-09-02T03:40:00.000Z');
    const emptyRun = await runVerify({ now: () => day1 });
    expect(emptyRun).toMatchObject({ mode: 'incremental', checkedEntries: 0 });
    const c2 = await getPeriodBalanceCursor(workerDb);
    expect(c2?.lastMode).toBe('incremental');
    expect(c2?.lastCheckedEntries).toBe(0);
    expect(c2?.lastCheckedEntryId).toBe(e1);
    expect(c2?.lastFullPassAt.toISOString()).toBe(day0.toISOString());
    expect(c2?.lastCleanAt.toISOString()).toBe(day1.toISOString());

    const e2 = await post('2026-09-02', '300000');
    const r2 = await post('2026-10-01', '300000', e2);
    const day2 = new Date('2026-09-03T03:40:00.000Z');
    const incRun = await runVerify({ now: () => day2 });
    expect(incRun).toMatchObject({ mode: 'incremental', checkedEntries: 2 });
    const c3 = await getPeriodBalanceCursor(workerDb);
    expect(c3?.lastMode).toBe('incremental');
    expect(c3?.lastCheckedEntries).toBe(2);
    expect(c3?.lastCheckedEntryId).toBe(r2);
    expect(c3?.lastFullPassAt.toISOString()).toBe(day0.toISOString());

    // Two entries posted in one transaction share the exact same created_at timestamp: cursor advances past both.
    const [tieA, tieB] = await (async () => {
      const c = new pg.Client({ connectionString: appUrl });
      await c.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
        const lines = JSON.stringify([
          { line_no: 1, account_code: '6422', debit: '100', credit: '0' },
          { line_no: 2, account_code: '331', debit: '0', credit: '100' },
        ]);
        const rA = await c.query<{ id: string }>(
          `SELECT ludy_finance.post_journal_entry('2026-10-02'::date, 'tie-a', 'test.tie', $1::uuid, $2::jsonb, NULL::uuid, 1) AS id`,
          [randomUUID(), lines],
        );
        const rB = await c.query<{ id: string }>(
          `SELECT ludy_finance.post_journal_entry('2026-10-02'::date, 'tie-b', 'test.tie', $1::uuid, $2::jsonb, NULL::uuid, 1) AS id`,
          [randomUUID(), lines],
        );
        await c.query('COMMIT');
        const a = rA.rows[0]?.id as string;
        const b = rB.rows[0]?.id as string;
        return (a < b ? [a, b] : [b, a]) as [string, string];
      } finally {
        await c.end();
      }
    })();
    const tieRun = await runVerify({ now: () => new Date('2026-09-03T04:00:00.000Z') });
    expect(tieRun).toMatchObject({ mode: 'incremental', checkedEntries: 2 });
    const c4 = await getPeriodBalanceCursor(workerDb);
    expect(c4?.lastCheckedEntryId).toBe(tieB);
    expect(tieA < tieB).toBe(true);

    // An overlap window re-checks entries within overlapSeconds before the cursor.
    const overlapRun = await runVerify({ overlapSeconds: 60, now: () => new Date('2026-09-03T05:00:00.000Z') });
    expect(overlapRun.mode).toBe('incremental');
    expect(overlapRun.checkedEntries).toBeGreaterThanOrEqual(2);
  });

  it('triggers a periodic full pass after 7 days and catches an older tampered delta without advancing cursor', async () => {
    const eOld = await post('2026-10-05', '400000');
    const day3 = new Date('2026-09-04T03:40:00.000Z');
    const fullBaseline = await runVerify({ forceFull: true, now: () => day3 });
    expect(fullBaseline.mode).toBe('full');

    await withAdmin(async (a) => {
      await a.query('BEGIN');
      await a.query('SET LOCAL session_replication_role = replica');
      await a.query(`UPDATE ludy_finance.period_balance_delta SET credit = credit + 1 WHERE org_id = $1 AND entry_id = $2 AND account_code = '331'`, [orgId, eOld]);
      await a.query('COMMIT');
    });

    const eNew = await post('2026-10-06', '150000');
    const day9 = new Date('2026-09-10T03:40:00.000Z');
    const incBeforeWeekly = await runVerify({ now: () => day9 });
    expect(incBeforeWeekly).toMatchObject({ mode: 'incremental', checkedEntries: 1 });
    const cursorBeforeFull = await getPeriodBalanceCursor(workerDb);
    expect(cursorBeforeFull?.lastCheckedEntryId).toBe(eNew);
    expect(cursorBeforeFull?.lastFullPassAt.toISOString()).toBe(day3.toISOString());

    const day10 = new Date('2026-09-11T03:40:00.000Z');
    const fullError = await runVerify({ now: () => day10 }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(fullError).toBeInstanceOf(PeriodBalanceMismatchError);
    expect((fullError as PeriodBalanceMismatchError).differences).toEqual([
      { orgId, accountCode: '331', periodMonth: '2026-10-01', entryId: eOld, mismatch: ['credit'] },
    ]);

    const cursorAfterFailedFull = await getPeriodBalanceCursor(workerDb);
    expect(cursorAfterFailedFull).toEqual(cursorBeforeFull);

    // Restore the tampered delta and confirm the full pass clears and advances last_full_pass_at.
    await withAdmin(async (a) => {
      await a.query('BEGIN');
      await a.query('SET LOCAL session_replication_role = replica');
      await a.query(`UPDATE ludy_finance.period_balance_delta SET credit = credit - 1 WHERE org_id = $1 AND entry_id = $2 AND account_code = '331'`, [orgId, eOld]);
      await a.query('COMMIT');
    });
    const recoveredFull = await runVerify({ now: () => day10 });
    expect(recoveredFull.mode).toBe('full');
    const cursorAfterRecovered = await getPeriodBalanceCursor(workerDb);
    expect(cursorAfterRecovered?.lastFullPassAt.toISOString()).toBe(day10.toISOString());
  });

  it('catches a mismatch on newly created entries in incremental mode and does not advance cursor', async () => {
    const beforeCursor = await getPeriodBalanceCursor(workerDb);
    expect(beforeCursor).not.toBeNull();

    const eBadDelta = await post('2026-10-15', '600000');
    const eMissingDelta = await withAdmin(async (a) => {
      await a.query('BEGIN');
      await a.query('SET LOCAL session_replication_role = replica');
      await a.query(`UPDATE ludy_finance.period_balance_delta SET debit = debit + 1 WHERE org_id = $1 AND entry_id = $2 AND account_code = '6422'`, [orgId, eBadDelta]);
      await a.query('COMMIT');
      await a.query(
        `INSERT INTO ludy_finance.period_balance_delta (org_id, entry_id, account_code, period_month, debit, credit, line_count)
         VALUES ($1, $2, '642', '2026-10-01', 1, 0, 1)`,
        [orgId, eBadDelta],
      );
      await a.query('BEGIN');
      const { rows } = await a.query<{ id: string }>(
        `INSERT INTO ludy_finance.journal_entry (org_id, entry_date, description, source_type, source_id)
         VALUES ($1, '2026-10-16', 'direct', 'test.direct', $2) RETURNING id`,
        [orgId, randomUUID()],
      );
      await a.query(
        `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit)
         VALUES ($1, $2, 1, '1111', 500, 0), ($1, $2, 2, '5111', 0, 500)`,
        [orgId, rows[0]?.id],
      );
      await a.query('COMMIT');
      return rows[0]?.id as string;
    });

    const day11 = new Date('2026-09-12T03:40:00.000Z');
    const err = await runVerify({ now: () => day11 }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(PeriodBalanceMismatchError);
    const differences = (err as PeriodBalanceMismatchError).differences;
    expect(differences).toContainEqual({ orgId, accountCode: '6422', periodMonth: '2026-10-01', entryId: eBadDelta, mismatch: ['debit'] });
    expect(differences).toContainEqual({ orgId, accountCode: '642', periodMonth: '2026-10-01', entryId: eBadDelta, mismatch: ['extra'] });
    expect(differences).toContainEqual({ orgId, accountCode: '1111', periodMonth: '2026-10-01', entryId: eMissingDelta, mismatch: ['missing'] });
    expect(differences).toContainEqual({ orgId, accountCode: '5111', periodMonth: '2026-10-01', entryId: eMissingDelta, mismatch: ['missing'] });

    const afterCursor = await getPeriodBalanceCursor(workerDb);
    expect(afterCursor).toEqual(beforeCursor);
  });
});
