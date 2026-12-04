// The nightly period balance reconciliation (issue #1284, incremental in #1415, plan §13 Phase 2a:
// `period_balance` is writable only by the posting definer, and reconciled nightly).
// ludy_finance.post_journal_entry() appends one delta row per entry and account to ludy_finance.period_balance_delta.
// Each night runs an incremental pass checking journal entries created since the last clean cursor (plus a short
// overlap window in the worker for in-flight transactions), and runs the full pass (ludy_finance.period_balance_differences)
// on the first run, at least once every 7 days, or when forced. The cursor advances only when a pass is clean; any
// difference fails the job without a retry, pg-boss keeps it as a dead letter, and the prober alerts as the WORM
// verifier does. The job reports references only (org, account, month, entry and what differs), never amounts.
import { sql } from 'kysely';
import type { Db } from '@ludy/db';

// 03:40 in Vietnam, after the retention run (02:30) and the WORM verifier (03:10).
export const PERIOD_BALANCE_VERIFY_CRON = '40 3 * * *';
// Days between periodic full-ledger passes.
export const PERIOD_BALANCE_FULL_PASS_DAYS = 7;
// Differences one run reads at most; the error names the first few.
const MAX_DIFFERENCES = 100;
const NAMED_IN_ERROR = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

export type PeriodBalanceVerifyMode = 'incremental' | 'full';

export interface PeriodBalanceDifference {
  orgId: string;
  accountCode: string;
  // YYYY-MM-DD, the first day of the month.
  periodMonth: string;
  entryId: string;
  // 'missing' (lines without a delta), 'extra' (a delta without lines), 'debit', 'credit', 'lines' or 'legal_entity'.
  mismatch: string[];
}

export interface PeriodBalanceCursor {
  lastCleanAt: Date;
  lastFullPassAt: Date;
  lastCheckedEntryCreatedAt: string | null;
  lastCheckedEntryId: string | null;
  lastMode: PeriodBalanceVerifyMode;
  lastCheckedEntries: number;
}

export interface PeriodBalanceReconciliationOptions {
  forceFull?: boolean;
  fullPassIntervalDays?: number;
  overlapSeconds?: number;
  limit?: number;
  now?: () => Date;
}

export interface PeriodBalanceReconciliationResult {
  mode: PeriodBalanceVerifyMode;
  checkedEntries: number;
  durationMs: number;
}

export class PeriodBalanceMismatchError extends Error {
  readonly differences: PeriodBalanceDifference[];
  constructor(differences: PeriodBalanceDifference[]) {
    const named = differences
      .slice(0, NAMED_IN_ERROR)
      .map((d) => `org ${d.orgId} account ${d.accountCode} month ${d.periodMonth.slice(0, 7)} entry ${d.entryId} (${d.mismatch.join(', ')})`)
      .join('; ');
    const more = differences.length > NAMED_IN_ERROR ? `; and ${differences.length - NAMED_IN_ERROR} more` : '';
    const count = differences.length >= MAX_DIFFERENCES ? `at least ${MAX_DIFFERENCES}` : String(differences.length);
    super(`PERIOD_BALANCE_MISMATCH: ${count} difference(s) between period_balance_delta and journal_line: ${named}${more}`);
    this.name = 'PeriodBalanceMismatchError';
    this.differences = differences;
  }
}

interface DifferenceRow {
  org_id: string;
  account_code: string;
  period_month: string;
  entry_id: string;
  mismatch: string[];
}

const mapDifference = (r: DifferenceRow): PeriodBalanceDifference => ({
  orgId: r.org_id,
  accountCode: r.account_code,
  periodMonth: r.period_month,
  entryId: r.entry_id,
  mismatch: r.mismatch,
});

// Reads the worker-only period balance cursor, or null before the first clean run.
export async function getPeriodBalanceCursor(db: Db): Promise<PeriodBalanceCursor | null> {
  const { rows } = await sql<{
    last_clean_at: Date;
    last_full_pass_at: Date;
    last_checked_entry_created_at: string | null;
    last_checked_entry_id: string | null;
    last_mode: PeriodBalanceVerifyMode;
    last_checked_entries: string;
  }>`
    SELECT last_clean_at, last_full_pass_at, last_checked_entry_created_at::text AS last_checked_entry_created_at, last_checked_entry_id, last_mode, last_checked_entries
    FROM ludy_finance.period_balance_cursor_get()`.execute(db);
  const row = rows[0];
  if (!row) return null;
  return {
    lastCleanAt: row.last_clean_at,
    lastFullPassAt: row.last_full_pass_at,
    lastCheckedEntryCreatedAt: row.last_checked_entry_created_at,
    lastCheckedEntryId: row.last_checked_entry_id,
    lastMode: row.last_mode,
    lastCheckedEntries: Number(row.last_checked_entries),
  };
}

// Every difference across the whole ledger, at most `limit` (1 to 1000). Runs as the worker login.
export async function findPeriodBalanceDifferences(db: Db, limit = MAX_DIFFERENCES): Promise<PeriodBalanceDifference[]> {
  const { rows } = await sql<DifferenceRow>`
    SELECT org_id, account_code, period_month::text AS period_month, entry_id, mismatch
    FROM ludy_finance.period_balance_differences(${limit}::int)`.execute(db);
  return rows.map(mapDifference);
}

// Differences for entries posted since the cursor (with optional overlapSeconds), at most `limit` (1 to 1000).
export async function findIncrementalPeriodBalanceDifferences(
  db: Db,
  since: { createdAt: string | null; entryId: string | null; overlapSeconds?: number; limit?: number },
): Promise<PeriodBalanceDifference[]> {
  const overlap = since.overlapSeconds ?? 0;
  const limit = since.limit ?? MAX_DIFFERENCES;
  const { rows } = await sql<DifferenceRow>`
    SELECT org_id, account_code, period_month::text AS period_month, entry_id, mismatch
    FROM ludy_finance.period_balance_incremental_differences(
      ${since.createdAt}::timestamptz,
      ${since.entryId}::uuid,
      ${overlap}::int,
      ${limit}::int
    )`.execute(db);
  return rows.map(mapDifference);
}

// Runs either an incremental pass (from the stored cursor) or a full pass (initial run, >= 7 days since last full pass,
// or forced) on the caller's handle (which should be a REPEATABLE READ transaction). Advances the cursor only when zero
// differences are found; throws PeriodBalanceMismatchError otherwise.
export async function runPeriodBalanceReconciliation(
  db: Db,
  options: PeriodBalanceReconciliationOptions = {},
): Promise<PeriodBalanceReconciliationResult> {
  const started = Date.now();
  const limit = options.limit ?? MAX_DIFFERENCES;
  const overlapSeconds = options.overlapSeconds ?? 0;
  const fullPassIntervalDays = options.fullPassIntervalDays ?? PERIOD_BALANCE_FULL_PASS_DAYS;
  const now = options.now ? options.now() : new Date();

  const cursor = await getPeriodBalanceCursor(db);
  const fullPassDue = cursor !== null && now.getTime() - cursor.lastFullPassAt.getTime() >= fullPassIntervalDays * DAY_MS;
  const incrementalCursor = !options.forceFull && !fullPassDue ? cursor : null;
  const mode: PeriodBalanceVerifyMode = incrementalCursor !== null ? 'incremental' : 'full';

  const sinceCreatedAt = incrementalCursor?.lastCheckedEntryCreatedAt ?? null;
  const sinceEntryId = incrementalCursor?.lastCheckedEntryId ?? null;
  const windowOverlap = incrementalCursor !== null ? overlapSeconds : 0;

  const { rows: watermarkRows } = await sql<{
    checked_entries: string;
    max_created_at: string | null;
    max_entry_id: string | null;
  }>`
    SELECT checked_entries, max_created_at::text AS max_created_at, max_entry_id
    FROM ludy_finance.period_balance_entry_watermark(
      ${sinceCreatedAt}::timestamptz,
      ${sinceEntryId}::uuid,
      ${windowOverlap}::int
    )`.execute(db);
  const watermark = watermarkRows[0];
  const checkedEntries = Number(watermark?.checked_entries ?? 0);

  const differences =
    mode === 'full'
      ? await findPeriodBalanceDifferences(db, limit)
      : await findIncrementalPeriodBalanceDifferences(db, {
          createdAt: sinceCreatedAt,
          entryId: sinceEntryId,
          overlapSeconds: windowOverlap,
          limit,
        });
  if (differences.length > 0) throw new PeriodBalanceMismatchError(differences);

  const maxCreatedAt = watermark?.max_created_at ?? null;
  const maxEntryId = watermark?.max_entry_id ?? null;
  const nowIso = now.toISOString();
  await sql`
    SELECT ludy_finance.period_balance_cursor_advance(
      ${mode}::text,
      ${checkedEntries}::bigint,
      ${maxCreatedAt}::timestamptz,
      ${maxEntryId}::uuid,
      ${nowIso}::timestamptz
    )`.execute(db);

  return {
    mode,
    checkedEntries,
    durationMs: Math.max(0, Date.now() - started),
  };
}
