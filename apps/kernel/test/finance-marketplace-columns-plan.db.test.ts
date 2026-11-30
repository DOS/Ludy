// SPDX-License-Identifier: AGPL-3.0-only
// Query plan and index verification for finance.marketplace.columns_files (#4216) on PostgreSQL 17:
// extraction_org_unrecognised_idx on ludy_kernel.extraction (org_id, file_id, version DESC)
// WHERE method = 'unsupported' AND coalesce(result ->> 'kind', '') NOT IN ('bank_statement', 'marketplace_orders', 'marketplace_income')
// prevents scanning thousands of recognised spreadsheet and invoice extractions when polling unrecognised spreadsheets.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { MARKETPLACE_COLUMN_FILES_LIMIT, type MarketplaceColumnsFile } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { buildMarketplaceColumnsFilesQuery, financeCommands, financeQueries } from '@ludy/mod-finance';
import { contextToken, enterUser } from './context-token.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const RECOGNISED_COUNT = 5_000;
const UNRECOGNISED_COUNT = 15;
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

interface ExplainNode {
  'Node Type': string;
  'Parent Relationship'?: string;
  'Relation Name'?: string;
  Alias?: string;
  'Index Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: ExplainNode[];
}

interface ExplainEntry {
  Plan: ExplainNode;
  'Planning Time'?: number;
  'Execution Time'?: number;
}

interface PlanSummary {
  actualRows: number;
  extractionRowsRead: number;
  extractionIndexScanRowsRead: number;
  extractionRowsRemoved: number;
  fileActualRows: number;
  fileRowsRead: number;
  sharedHitBlocks: number;
  sharedReadBlocks: number;
  totalBlocks: number;
  planningTimeMs: number;
  executionTimeMs: number;
  usedIndexes: string[];
  usedExtractionIndexes: string[];
  usedFileIndexes: string[];
  extractionSeqScans: number;
  fileSeqScans: number;
  sortNodes: number;
  planNodes: Array<{
    nodeType: string;
    relation: string | null;
    index: string | null;
    actualRows: number | null;
    actualLoops: number | null;
    rowsRemovedByFilter: number | null;
    sharedHitBlocks: number | null;
    sharedReadBlocks: number | null;
  }>;
}

function nodeRowsRead(node: ExplainNode): number {
  return ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0)) * (node['Actual Loops'] ?? 1);
}

function summarizePlan(entry: ExplainEntry): PlanSummary {
  const nodes: ExplainNode[] = [];
  const walk = (node: ExplainNode) => {
    nodes.push(node);
    for (const child of node.Plans ?? []) walk(child);
  };
  walk(entry.Plan);

  const extractionNodes = nodes.filter((n) => n['Relation Name'] === 'extraction');
  const fileNodes = nodes.filter((n) => n['Relation Name'] === 'file');
  const extractionRowsRead = extractionNodes.reduce((sum, n) => sum + nodeRowsRead(n), 0);
  const extractionIndexScanRowsRead = nodes
    .filter((n) => n['Index Name'] === 'extraction_org_unrecognised_idx')
    .reduce((sum, n) => sum + nodeRowsRead(n), 0);
  const extractionRowsRemoved = extractionNodes.reduce(
    (sum, n) => sum + ((n['Rows Removed by Filter'] ?? 0) + (n['Rows Removed by Index Recheck'] ?? 0)) * (n['Actual Loops'] ?? 1),
    0,
  );
  const fileActualRows = fileNodes.reduce((sum, n) => sum + (n['Actual Rows'] ?? 0) * (n['Actual Loops'] ?? 1), 0);
  const fileRowsRead = fileNodes.reduce((sum, n) => sum + nodeRowsRead(n), 0);
  const usedIndexes = [...new Set(nodes.flatMap((n) => (typeof n['Index Name'] === 'string' ? [n['Index Name']] : [])))].sort();
  const usedExtractionIndexes = [
    ...new Set(
      nodes
        .filter((n) => n['Relation Name'] === 'extraction' || (typeof n['Index Name'] === 'string' && n['Index Name'].startsWith('extraction_')))
        .flatMap((n) => (typeof n['Index Name'] === 'string' ? [n['Index Name']] : [])),
    ),
  ].sort();
  const usedFileIndexes = [...new Set(fileNodes.flatMap((n) => (typeof n['Index Name'] === 'string' ? [n['Index Name']] : [])))].sort();
  const sharedHitBlocks = entry.Plan['Shared Hit Blocks'] ?? 0;
  const sharedReadBlocks = entry.Plan['Shared Read Blocks'] ?? 0;

  return {
    actualRows: entry.Plan['Actual Rows'] ?? 0,
    extractionRowsRead,
    extractionIndexScanRowsRead,
    extractionRowsRemoved,
    fileActualRows,
    fileRowsRead,
    sharedHitBlocks,
    sharedReadBlocks,
    totalBlocks: sharedHitBlocks + sharedReadBlocks,
    planningTimeMs: entry['Planning Time'] ?? 0,
    executionTimeMs: entry['Execution Time'] ?? 0,
    usedIndexes,
    usedExtractionIndexes,
    usedFileIndexes,
    extractionSeqScans: extractionNodes.filter((n) => n['Node Type'] === 'Seq Scan').length,
    fileSeqScans: fileNodes.filter((n) => n['Node Type'] === 'Seq Scan').length,
    sortNodes: nodes.filter((n) => n['Node Type'] === 'Sort' || n['Node Type'] === 'Incremental Sort').length,
    planNodes: nodes.map((n) => ({
      nodeType: n['Node Type'],
      relation: n['Relation Name'] ?? null,
      index: n['Index Name'] ?? null,
      actualRows: n['Actual Rows'] ?? null,
      actualLoops: n['Actual Loops'] ?? null,
      rowsRemovedByFilter: n['Rows Removed by Filter'] ?? null,
      sharedHitBlocks: n['Shared Hit Blocks'] ?? null,
      sharedReadBlocks: n['Shared Read Blocks'] ?? null,
    })),
  };
}

suite('finance.marketplace.columns_files query plan (#4216)', () => {
  const dbName = `ludy_test_file_cols_plan_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const rows = <T extends pg.QueryResultRow = Record<string, unknown>>(text: string, values: unknown[] = []) =>
    admin(async (c) => (await c.query<T>(text, values)).rows);

  const identity = (name: string) =>
    upsertIdentity(db, { issuer: 'test', subject: randomUUID(), email: `${name}-${randomUUID().slice(0, 8)}@file-cols.test`, name: null });

  type Org = { orgId: string; owner: string; member: string };

  async function makeOrg(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Công ty Sàn ${randomUUID().slice(0, 6)}`);
    const member = await identity('member');
    await rows("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member')", [orgId, member]);
    return { orgId, owner, member };
  }

  async function seedRecognised(c: pg.Client, orgId: string, createdBy: string, count: number, startIso: string, prefix: string): Promise<void> {
    await c.query(
      `WITH rows_to_insert AS (
         SELECT
           g,
           pg_catalog.encode(pg_catalog.sha256(($1::text || ':' || $5::text || ':' || g::text)::bytea), 'hex') AS sha256,
           $3::timestamptz + (g * interval '1 second') AS ts
         FROM pg_catalog.generate_series(1, $4::int) AS g
       ), inserted AS (
         INSERT INTO ludy_kernel.file (
           org_id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by, created_at
         )
         SELECT
           $1::uuid,
           r.sha256,
           'org/' || $1::text || '/' || r.sha256,
           'content:' || r.sha256,
           $5::text || '-' || r.g || '.xlsx',
           CASE (r.g % 3)
             WHEN 0 THEN 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
             WHEN 1 THEN 'application/zip'
             ELSE 'text/csv'
           END,
           1024,
           'upload',
           $2::uuid,
           r.ts
         FROM rows_to_insert r
         RETURNING id, created_at
       )
       INSERT INTO ludy_kernel.extraction (
         org_id, file_id, version, method, status, result, checks, completed_at, created_at
       )
       SELECT
         $1::uuid,
         inserted.id,
         1,
         'unsupported',
         'done',
         CASE ((pg_catalog.row_number() OVER (ORDER BY inserted.created_at, inserted.id)) % 3)
           WHEN 0 THEN '{"kind":"marketplace_orders","summary":{"state":"imported"}}'::jsonb
           WHEN 1 THEN '{"kind":"marketplace_income","summary":{"state":"staged"}}'::jsonb
           ELSE '{"kind":"bank_statement","summary":{"state":"imported"}}'::jsonb
         END,
         '[]'::jsonb,
         inserted.created_at,
         inserted.created_at
       FROM inserted`,
      [orgId, createdBy, startIso, count, prefix],
    );
  }

  async function seedUnrecognised(
    c: pg.Client,
    orgId: string,
    createdBy: string,
    count: number,
    startIso: string,
    prefix: string,
  ): Promise<Array<{ id: string; filename: string; created_at: Date }>> {
    const { rows: inserted } = await c.query<{ id: string; filename: string; created_at: Date }>(
      `WITH rows_to_insert AS (
         SELECT
           g,
           pg_catalog.encode(pg_catalog.sha256(($1::text || ':' || $5::text || ':' || g::text)::bytea), 'hex') AS sha256,
           -- Keep two rows on the same timestamp to exercise the (created_at DESC, id DESC) tie-breaker.
           $3::timestamptz + ((CASE WHEN g = $4::int THEN g - 1 ELSE g END) * interval '1 second') AS ts
         FROM pg_catalog.generate_series(1, $4::int) AS g
       ), files AS (
         INSERT INTO ludy_kernel.file (
           org_id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by, created_at
         )
         SELECT
           $1::uuid,
           r.sha256,
           'org/' || $1::text || '/' || r.sha256,
           'content:' || r.sha256,
           $5::text || '-' || r.g || '.xlsx',
           CASE (r.g % 3)
             WHEN 0 THEN 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
             WHEN 1 THEN 'application/zip'
             ELSE 'text/csv'
           END,
           1024,
           'upload',
           $2::uuid,
           r.ts
         FROM rows_to_insert r
         RETURNING id, filename, created_at
       ), runs AS (
         INSERT INTO ludy_kernel.extraction (
           org_id, file_id, version, method, status, result, checks, completed_at, created_at
         )
         SELECT
           $1::uuid,
           f.id,
           1,
           'unsupported',
           'failed',
           NULL,
           '[]'::jsonb,
           f.created_at,
           f.created_at
         FROM files f
       )
       SELECT id::text AS id, filename, created_at FROM files ORDER BY created_at DESC, id DESC`,
      [orgId, createdBy, startIso, count, prefix],
    );
    return inserted;
  }

  async function explainAsTenant(orgId: string, userId: string, options: { dropNewIndex?: boolean } = {}): Promise<PlanSummary> {
    const compiled = buildMarketplaceColumnsFilesQuery(orgId).compile(db);
    return admin(async (c) => {
      await c.query('BEGIN');
      try {
        if (options.dropNewIndex) {
          await c.query('DROP INDEX ludy_kernel.extraction_org_unrecognised_idx');
        }
        await c.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
        await c.query('SET LOCAL ROLE ludy_tenant');
        const roleRow = (
          await c.query<{ cur: string; rls: string }>("SELECT current_user AS cur, pg_catalog.current_setting('row_security') AS rls")
        ).rows[0];
        expect(roleRow).toEqual({ cur: 'ludy_tenant', rls: 'on' });
        const explainRes = await c.query<{ 'QUERY PLAN': ExplainEntry[] }>(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${compiled.sql}`,
          [...compiled.parameters],
        );
        const entry = explainRes.rows[0]?.['QUERY PLAN']?.[0];
        expect(entry).toBeDefined();
        return summarizePlan(entry!);
      } finally {
        await c.query('ROLLBACK').catch(() => undefined);
      }
    });
  }

  async function explainAsApp(orgId: string, userId: string): Promise<PlanSummary> {
    const compiled = buildMarketplaceColumnsFilesQuery(orgId).compile(db);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await enterUser(c, userId, orgId);
      const roleRow = (
        await c.query<{ cur: string; sess: string; rls: string }>(
          "SELECT current_user AS cur, session_user AS sess, pg_catalog.current_setting('row_security') AS rls",
        )
      ).rows[0];
      expect(roleRow).toEqual({ cur: 'ludy_app', sess: 'ludy_app', rls: 'on' });
      const explainRes = await c.query<{ 'QUERY PLAN': ExplainEntry[] }>(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${compiled.sql}`,
        [...compiled.parameters],
      );
      const entry = explainRes.rows[0]?.['QUERY PLAN']?.[0];
      expect(entry).toBeDefined();
      return summarizePlan(entry!);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
    }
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
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('has a valid partial btree index extraction_org_unrecognised_idx on ludy_kernel.extraction (org_id, file_id, version DESC)', async () => {
    const found = await rows<{ def: string; partial: boolean; unique: boolean; valid: boolean; ready: boolean }>(
      `SELECT pg_catalog.pg_get_indexdef(i.indexrelid) AS def,
              i.indpred IS NOT NULL AS partial,
              i.indisunique AS "unique",
              i.indisvalid AS valid,
              i.indisready AS ready
         FROM pg_catalog.pg_index i
         JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'ludy_kernel' AND c.relname = 'extraction_org_unrecognised_idx'`,
    );
    expect(found).toHaveLength(1);
    expect(found[0]?.valid).toBe(true);
    expect(found[0]?.ready).toBe(true);
    expect(found[0]?.partial).toBe(true);
    expect(found[0]?.unique).toBe(false);
    expect(found[0]?.def).toContain('USING btree (org_id, file_id, version DESC)');
    expect(found[0]?.def).toMatch(/WHERE .*method = 'unsupported'.*bank_statement.*marketplace_orders.*marketplace_income/is);
  });

  it('uses extraction_org_unrecognised_idx without Seq Scan on extraction or file on 5,000 older recognised + 15 newer unrecognised files while preserving exact LIMIT 10 parity', async () => {
    const o = await makeOrg();
    const other = await makeOrg();

    const unrecognised = await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');

      await seedRecognised(c, o.orgId, o.owner, RECOGNISED_COUNT, '2026-01-01T00:00:00Z', 'rec');
      const unrec = await seedUnrecognised(c, o.orgId, o.owner, UNRECOGNISED_COUNT, '2026-02-01T00:00:00Z', 'unrec');

      // One check row on the newest unrecognised file to exercise the LEFT JOIN in the query plan.
      const newest = unrec[0];
      if (!newest) throw new Error('expected seeded unrecognised files');
      await c.query(
        `INSERT INTO ludy_finance.marketplace_column_check (org_id, file_id, state, requested_by, requested_at, finished_at)
         VALUES ($1::uuid, $2::uuid, 'done', $3::uuid, '2026-02-01T01:00:00Z', '2026-02-01T01:01:00Z')`,
        [o.orgId, newest.id, o.owner],
      );

      // Give the second unrecognised file a version 2 extraction that is also unrecognised (with non-matching kind).
      const second = unrec[1];
      if (!second) throw new Error('expected second unrecognised file');
      await c.query(
        `INSERT INTO ludy_kernel.extraction (org_id, file_id, version, method, status, result, checks, completed_at, created_at)
         VALUES ($1::uuid, $2::uuid, 2, 'unsupported', 'done', '{"kind":"other"}'::jsonb, '[]'::jsonb, '2026-02-01T01:05:00Z', '2026-02-01T01:05:00Z')`,
        [o.orgId, second.id],
      );

      // Newest noise that MUST be filtered out ahead of the 10 expected rows:
      // 1) Deleted-original unrecognised spreadsheet (excluded by the query filter f.original_deleted_at IS NULL on ludy_kernel.file; extraction_org_unrecognised_idx indexes ludy_kernel.extraction by method and result kind).
      const delSha = 'a'.repeat(64);
      const delFile = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.file (org_id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by, created_at, original_deleted_at)
           VALUES ($1::uuid, $2, 'org/' || $1::text || '/' || $2, 'content:' || $2, 'deleted-original.xlsx', $3, 512, 'upload', $4::uuid, '2026-02-02T00:01:00Z', '2026-02-02T00:02:00Z')
           RETURNING id`,
          [o.orgId, delSha, XLSX, o.owner],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_kernel.extraction (org_id, file_id, version, method, status, result, checks, completed_at, created_at)
         VALUES ($1::uuid, $2::uuid, 1, 'unsupported', 'failed', NULL, '[]'::jsonb, '2026-02-02T00:01:00Z', '2026-02-02T00:01:00Z')`,
        [o.orgId, delFile],
      );

      // 2) Unsupported PDF (excluded by content_type = ANY(SHEET_TYPES)).
      const pdfSha = 'b'.repeat(64);
      const pdfFile = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.file (org_id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by, created_at)
           VALUES ($1::uuid, $2, 'org/' || $1::text || '/' || $2, 'content:' || $2, 'ignored.pdf', 'application/pdf', 512, 'upload', $3::uuid, '2026-02-02T00:02:00Z')
           RETURNING id`,
          [o.orgId, pdfSha, o.owner],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_kernel.extraction (org_id, file_id, version, method, status, result, checks, completed_at, created_at)
         VALUES ($1::uuid, $2::uuid, 1, 'unsupported', 'failed', NULL, '[]'::jsonb, '2026-02-02T00:02:00Z', '2026-02-02T00:02:00Z')`,
        [o.orgId, pdfFile],
      );

      // 3) Re-extracted spreadsheet whose v1 was unrecognised but latest v2 is recognised (excluded by max(v.version)).
      const reSha = 'c'.repeat(64);
      const reFile = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.file (org_id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by, created_at)
           VALUES ($1::uuid, $2, 'org/' || $1::text || '/' || $2, 'content:' || $2, 'reextracted-recognised.xlsx', $3, 512, 'upload', $4::uuid, '2026-02-02T00:03:00Z')
           RETURNING id`,
          [o.orgId, reSha, XLSX, o.owner],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_kernel.extraction (org_id, file_id, version, method, status, result, checks, completed_at, created_at)
         VALUES ($1::uuid, $2::uuid, 1, 'unsupported', 'failed', NULL, '[]'::jsonb, '2026-02-02T00:03:00Z', '2026-02-02T00:03:00Z'),
                ($1::uuid, $2::uuid, 2, 'unsupported', 'done', '{"kind":"marketplace_orders","summary":{"state":"staged"}}'::jsonb, '[]'::jsonb, '2026-02-02T00:03:10Z', '2026-02-02T00:03:10Z')`,
        [o.orgId, reFile],
      );

      // 4) Unrecognised files in another org (must never leak across RLS / org_id).
      await seedUnrecognised(c, other.orgId, other.owner, 25, '2026-02-03T00:00:00Z', 'other-unrec');

      await c.query('COMMIT');
      return unrec;
    });

    await rows('ANALYZE ludy_kernel.file');
    await rows('ANALYZE ludy_kernel.extraction');
    await rows('ANALYZE ludy_finance.marketplace_column_check');

    // Warm buffer pool and verify exact query output through the real runtime path.
    const actual = await rt.query<MarketplaceColumnsFile[]>('finance.marketplace.columns_files', {}, { actor: asUser(o.member), orgId: o.orgId });
    const expected = unrecognised.slice(0, MARKETPLACE_COLUMN_FILES_LIMIT).map((r, i) => ({
      fileId: r.id,
      filename: r.filename,
      createdAt: r.created_at.toISOString(),
      state: i === 0 ? 'done' : 'none',
    }));
    expect(actual).toEqual(expected);

    const baseline = await explainAsTenant(o.orgId, o.owner, { dropNewIndex: true });
    const indexedTenant = await explainAsTenant(o.orgId, o.owner);
    const indexedApp = await explainAsApp(o.orgId, o.owner);

    console.info(
      '[4216 EXPLAIN]',
      JSON.stringify({
        scenario: '5000_older_recognised_15_newer_unrecognised',
        baseline,
        indexedTenant,
        indexedApp,
      }),
    );

    expect(baseline.actualRows).toBe(MARKETPLACE_COLUMN_FILES_LIMIT);
    expect(baseline.usedExtractionIndexes).not.toContain('extraction_org_unrecognised_idx');
    expect(baseline.extractionRowsRemoved).toBeGreaterThanOrEqual(RECOGNISED_COUNT);

    for (const plan of [indexedTenant, indexedApp]) {
      expect(plan.actualRows).toBe(MARKETPLACE_COLUMN_FILES_LIMIT);
      expect(plan.extractionSeqScans).toBe(0);
      expect(plan.fileSeqScans).toBe(0);
      expect(plan.usedExtractionIndexes).toContain('extraction_org_unrecognised_idx');
      // Only the 19 unrecognised extraction rows (15 live + 1 prior version + 3 newest excluded files) are scanned; the 5,000 recognised extractions are skipped.
      expect(plan.extractionRowsRemoved).toBeLessThanOrEqual(5);
      expect(plan.extractionIndexScanRowsRead).toBeLessThanOrEqual(25);
      expect(plan.extractionRowsRead).toBeLessThanOrEqual(50);
      expect(plan.extractionRowsRead).toBeLessThan(baseline.extractionRowsRead / 50);
      expect(plan.fileRowsRead).toBeLessThanOrEqual(25);
      expect(plan.totalBlocks).toBeLessThan(baseline.totalBlocks);
    }
  }, 60_000);

  it('uses extraction_org_unrecognised_idx in worst-case ordering when 5,000 newer recognised spreadsheets precede 12 older unrecognised ones', async () => {
    const worst = await makeOrg();
    const olderUnrecognised = await admin(async (c) => {
      await c.query('BEGIN');
      await c.query('SET LOCAL session_replication_role = replica');
      const unrec = await seedUnrecognised(c, worst.orgId, worst.owner, 12, '2026-01-01T00:00:00Z', 'old-unrec');
      await seedRecognised(c, worst.orgId, worst.owner, RECOGNISED_COUNT, '2026-01-10T00:00:00Z', 'new-rec');
      await c.query('COMMIT');
      return unrec;
    });

    await rows('ANALYZE ludy_kernel.file');
    await rows('ANALYZE ludy_kernel.extraction');

    const actual = await rt.query<MarketplaceColumnsFile[]>('finance.marketplace.columns_files', {}, { actor: asUser(worst.member), orgId: worst.orgId });
    expect(actual).toEqual(
      olderUnrecognised.slice(0, MARKETPLACE_COLUMN_FILES_LIMIT).map((r) => ({
        fileId: r.id,
        filename: r.filename,
        createdAt: r.created_at.toISOString(),
        state: 'none',
      })),
    );

    const baseline = await explainAsTenant(worst.orgId, worst.owner, { dropNewIndex: true });
    const indexedTenant = await explainAsTenant(worst.orgId, worst.owner);

    console.info(
      '[4216 EXPLAIN worst-case]',
      JSON.stringify({
        scenario: '5000_newer_recognised_12_older_unrecognised',
        baseline,
        indexedTenant,
      }),
    );

    expect(baseline.actualRows).toBe(MARKETPLACE_COLUMN_FILES_LIMIT);
    expect(baseline.usedExtractionIndexes).not.toContain('extraction_org_unrecognised_idx');
    expect(baseline.extractionRowsRemoved).toBeGreaterThanOrEqual(RECOGNISED_COUNT);

    expect(indexedTenant.actualRows).toBe(MARKETPLACE_COLUMN_FILES_LIMIT);
    expect(indexedTenant.extractionSeqScans).toBe(0);
    expect(indexedTenant.fileSeqScans).toBe(0);
    expect(indexedTenant.usedExtractionIndexes).toContain('extraction_org_unrecognised_idx');
    expect(indexedTenant.extractionRowsRemoved).toBeLessThanOrEqual(5);
    expect(indexedTenant.extractionIndexScanRowsRead).toBeLessThanOrEqual(25);
    expect(indexedTenant.extractionRowsRead).toBeLessThanOrEqual(50);
    expect(indexedTenant.extractionRowsRead).toBeLessThan(baseline.extractionRowsRead / 50);
    expect(indexedTenant.fileRowsRead).toBeLessThanOrEqual(25);
    expect(indexedTenant.totalBlocks).toBeLessThan(baseline.totalBlocks);
  }, 60_000);
});
