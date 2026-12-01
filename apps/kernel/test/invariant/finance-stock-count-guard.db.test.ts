// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite (#2682, #5160): PostgreSQL 17 database guards on ludy_finance.stock_count,
// ludy_finance.stock_count_line, and ludy_finance.stock_move.
// Part of the invariant suite from base per AGENTS.md: self-contained under apps/kernel/test/invariant/
// (imports only workspace packages under test and local ./fixtures/*).
// Exercises all four stock count guards as real login roles (ludy_app / ludy_tenant, ludy_worker, and admin):
//   1. Raw ludy_tenant confirm-spoof refusal (forged status on INSERT, forged/null confirmed_by,
//      nonzero-difference or 0-line confirmation without a voucher, revoked column grants, viewer RLS,
//      and confirmed_at server clock stamping).
//   2. STOCK_COUNT_MOVE_DATE refusal for non-count stock moves dated on or before a confirmed count,
//      plus STOCK_COUNT_MOVE on mismatched count adjustment move_date and command-level floor checks.
//   3. STOCK_COUNT_ORDER refusal when creating, proposing, approving, confirming, or writing count moves
//      for an earlier-dated count that overlaps an already-confirmed later count.
//   4. STOCK_COUNT_ISOLATION refusal (25001) outside READ COMMITTED isolation, plus cross-legal-entity
//      and cross-org FK/RLS/guard isolation on stock_count, stock_count_line, and stock_move.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { enterUser } from './fixtures/context-token.ts';
import {
  createDbClient,
  createDbPool,
  createRawPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));

interface Org {
  orgId: string;
  owner: string;
  admin: string;
  member: string;
  viewer: string;
}

interface CountLineInput {
  itemId: string;
  countedQuantity: string;
  unitCost?: string;
}

type IsolationLevel = 'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE';

describe.skipIf(!ADMIN)('stock count database guards (#2682, #5160)', () => {
  const dbName = `ludy_test_stock_count_guard_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let workerUrl = '';
  let dbIds: DbIdentifiers;
  let appPool: pg.Pool;
  let runtimePool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const root = parseVaultKey(randomBytes(32).toString('base64'));
  const hashRoot = { id: 'k-inv-2682', key: randomBytes(32) };

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  const rows = <T extends pg.QueryResultRow = Record<string, unknown>>(text: string, values: unknown[] = []) =>
    admin(async (c) => (await c.query<T>(text, values)).rows);

  const unguarded = <T>(fn: (c: pg.Client) => Promise<T>) =>
    admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SET LOCAL session_replication_role = replica');
        const result = await fn(c);
        await c.query('COMMIT');
        return result;
      } catch (error) {
        await c.query('ROLLBACK');
        throw error;
      }
    });

  async function asTenantTx<T>(
    orgId: string,
    userId: string,
    fn: (c: pg.PoolClient) => Promise<T>,
    options: { isolation?: IsolationLevel; commit?: boolean } = {},
  ): Promise<T> {
    const c = await appPool.connect();
    try {
      const isolation = options.isolation;
      await c.query(isolation ? `BEGIN ISOLATION LEVEL ${isolation}` : 'BEGIN');
      await enterUser(c, userId, orgId);
      const result = await fn(c);
      if (options.commit ?? true) await c.query('COMMIT');
      else await c.query('ROLLBACK');
      return result;
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
    }
  }

  async function asWorkerTx<T>(
    orgId: string,
    fn: (c: pg.Client) => Promise<T>,
    options: { isolation?: IsolationLevel; commit?: boolean } = {},
  ): Promise<T> {
    const wc = createDbClient({ connectionString: workerUrl }, dbIds);
    await wc.connect();
    try {
      const isolation = options.isolation;
      await wc.query(isolation ? `BEGIN ISOLATION LEVEL ${isolation}` : 'BEGIN');
      await wc.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgId]);
      const result = await fn(wc);
      if (options.commit ?? true) await wc.query('COMMIT');
      else await wc.query('ROLLBACK');
      return result;
    } finally {
      await wc.query('ROLLBACK').catch(() => undefined);
      await wc.end();
    }
  }

  const identity = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@inv2682.test`,
      name: null,
    });

  async function org(): Promise<Org> {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Cong ty Kiem ke Guard ${randomUUID().slice(0, 6)}`);
    const [adminUser, member, viewer] = await Promise.all([identity('admin'), identity('member'), identity('viewer')]);
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
        [orgId, adminUser, member, viewer],
      ),
    );
    return { orgId, owner, admin: adminUser, member, viewer };
  }

  const execute = <T>(o: Org, name: string, input: unknown, actor = o.member) =>
    rt.execute<T>(name, input, { actor: asMfa(actor), orgId: o.orgId, idempotencyKey: randomUUID() });

  const makeItem = (o: Org, code: string, legalEntityId: string | null = null) =>
    execute<{ id: string }>(o, 'finance.stock_item.save', {
      itemId: null,
      legalEntityId,
      code,
      name: `Hang ${code}`,
      unit: 'cai',
      stockAccount: '156',
      trade: 'goods',
    }).then((r) => r.id);

  const move = async (o: Org, itemId: string, date: string, quantity: string): Promise<string> => {
    const inserted = await rows<{ id: string }>(
      "INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type) VALUES ($1, $2, $3, $4, 'manual') RETURNING id",
      [o.orgId, itemId, date, quantity],
    );
    const id = inserted[0]?.id;
    if (!id) throw new Error('expected inserted stock_move id');
    return id;
  };

  const entityOf = async (o: Org): Promise<string> => {
    const found = await rows<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [o.orgId]);
    const id = found[0]?.id;
    if (!id) throw new Error('expected default legal entity');
    return id;
  };

  async function seedClosed(o: Org, month: string, itemId: string): Promise<void> {
    const entity = await entityOf(o);
    const periodRows = await rows<{ id: string }>(
      'INSERT INTO ludy_finance.stock_period (org_id, legal_entity_id, period_month, total_cost) VALUES ($1, $2, $3, 0) RETURNING id',
      [o.orgId, entity, `${month}-01`],
    );
    const periodId = periodRows[0]?.id;
    if (!periodId) throw new Error('expected inserted stock_period id');
    await rows(
      `INSERT INTO ludy_finance.stock_period_item (org_id, period_id, item_id, opening_quantity, opening_value, in_quantity, in_value, out_quantity, out_value, closing_quantity, closing_value, unit_cost)
       VALUES ($1, $2, $3, 0, 0, 5, 500, 0, 0, 5, 500, 100)`,
      [o.orgId, periodId, itemId],
    );
  }

  const count = (o: Org, countDate: string, lines: CountLineInput[], extra: Record<string, unknown> = {}, actor = o.member) =>
    execute<{ id: string }>(o, 'finance.stock_count.create', { countDate, lossNormPercent: '10', lines, ...extra }, actor).then(
      (r) => r.id,
    );

  const ask = (o: Org, countId: string, actor = o.member) =>
    rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.stock.count_confirm', input: { countId } },
      { actor: asUser(actor), orgId: o.orgId, idempotencyKey: randomUUID() },
    );

  async function approve(o: Org, proposalId: string, actor = o.owner) {
    const detail = await rt.query<{ revision: number }>('kernel.inbox.get', { id: proposalId }, { actor: asUser(actor), orgId: o.orgId });
    return rt.execute<{ journalEntryId: string; voucherId: string; code: string; countId: string }>(
      'kernel.proposal.approve',
      { id: proposalId, revision: detail.revision },
      { actor: asMfa(actor), orgId: o.orgId },
    );
  }

  beforeAll(async () => {
    const rootClient = new pg.Client({ connectionString: ADMIN });
    await rootClient.connect();
    try {
      await rootClient.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await rootClient.end().catch(() => undefined);
    }

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const app = new URL(adminUrl);
    app.username = dbIds.roleName('ludy_app');
    app.password = 'test-app-pw';
    const worker = new URL(adminUrl);
    worker.username = dbIds.roleName('ludy_worker');
    worker.password = 'test-worker-pw';
    workerUrl = worker.toString();

    appPool = createRawPool({ connectionString: app.toString(), max: 4 }, dbIds);
    runtimePool = createDbPool({ connectionString: app.toString(), max: 4 }, dbIds);

    db = createDb(runtimePool);
    const subjectVault = new SubjectVault(new CredentialVault([root]).deriveKeys(SUBJECT_WRAP_INFO));
    rt = new Runtime(db, { manifests: TEST_MANIFESTS, subjectVault, keyedHashRoots: [hashRoot] }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end().catch(() => undefined);
    await runtimePool?.end().catch(() => undefined);
    if (!ADMIN) return;
    const rootClient = new pg.Client({ connectionString: ADMIN });
    await rootClient.connect();
    try {
      await rootClient.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await rootClient.end().catch(() => undefined);
    }
  });

  it('refuses raw ludy_tenant confirm-spoofs, forged confirmed_by, voucherless differences, 0-line counts, and revoked updates (#2682 N2/N3)', async () => {
    const o = await org();
    const item = await makeItem(o, 'N2A');
    await move(o, item, '2026-09-01', '5');
    const diffCount = await count(o, '2026-09-10', [{ itemId: item, countedQuantity: '3' }]);
    const zeroCount = await count(o, '2026-09-10', [{ itemId: item, countedQuantity: '5' }]);
    const entity = await entityOf(o);
    const lineRows = await rows<{ id: string }>('SELECT id FROM ludy_finance.stock_count_line WHERE org_id = $1 AND count_id = $2', [
      o.orgId,
      diffCount,
    ]);
    const diffLineId = lineRows[0]?.id;
    if (!diffLineId) throw new Error('expected diffCount line');

    // Direct INSERT with status = 'confirmed' as ludy_app fails immediately at stock_count_guard.
    await expect(
      asTenantTx(o.orgId, o.member, (c) =>
        c.query(
          `INSERT INTO ludy_finance.stock_count (org_id, legal_entity_id, count_date, status, confirmed_by, confirmed_at, created_by)
           VALUES ($1, $2, '2026-09-10', 'confirmed', $3, now(), $3)`,
          [o.orgId, entity, o.member],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514', message: 'STOCK_COUNT_STATE' });

    // Viewer role is refused by RLS on INSERT (WITH CHECK -> 42501) and updates 0 rows on UPDATE (USING filters out rows).
    await expect(
      asTenantTx(o.orgId, o.viewer, (c) =>
        c.query("INSERT INTO ludy_finance.stock_count (org_id, legal_entity_id, count_date, created_by) VALUES ($1, $2, '2026-09-10', $3)", [
          o.orgId,
          entity,
          o.viewer,
        ]),
      ),
    ).rejects.toMatchObject({ code: '42501' });
    const viewerUpdateRows = await asTenantTx(o.orgId, o.viewer, async (c) => {
      const res = await c.query(
        "UPDATE ludy_finance.stock_count SET status = 'confirmed', confirmed_by = $3, confirmed_at = now() WHERE org_id = $1 AND id = $2",
        [o.orgId, zeroCount, o.viewer],
      );
      return res.rowCount ?? 0;
    });
    expect(viewerUpdateRows).toBe(0);
    const afterViewerRows = await rows<{ status: string }>('SELECT status FROM ludy_finance.stock_count WHERE org_id = $1 AND id = $2', [
      o.orgId,
      zeroCount,
    ]);
    expect(afterViewerRows[0]?.status).toBe('draft');

    // Forging confirmed_by as another member or leaving it null fails immediately.
    await expect(
      asTenantTx(o.orgId, o.member, (c) =>
        c.query("UPDATE ludy_finance.stock_count SET status = 'confirmed', confirmed_by = $3, confirmed_at = now() WHERE org_id = $1 AND id = $2", [
          o.orgId,
          zeroCount,
          o.owner,
        ]),
      ),
    ).rejects.toMatchObject({ code: '23514', message: 'STOCK_COUNT_STATE' });
    await expect(
      asTenantTx(o.orgId, o.member, (c) =>
        c.query("UPDATE ludy_finance.stock_count SET status = 'confirmed', confirmed_at = now() WHERE org_id = $1 AND id = $2", [
          o.orgId,
          zeroCount,
        ]),
      ),
    ).rejects.toMatchObject({ code: '23514', message: 'STOCK_COUNT_STATE' });

    // System worker context cannot set confirmed_by either.
    await expect(
      asWorkerTx(o.orgId, (c) =>
        c.query("UPDATE ludy_finance.stock_count SET status = 'confirmed', confirmed_by = $3, confirmed_at = now() WHERE org_id = $1 AND id = $2", [
          o.orgId,
          zeroCount,
          o.owner,
        ]),
      ),
    ).rejects.toMatchObject({ code: '23514', message: 'STOCK_COUNT_STATE' });

    // Even with matching confirmed_by, confirming a nonzero-difference count without a voucher fails on commit.
    await expect(
      asTenantTx(o.orgId, o.member, (c) =>
        c.query("UPDATE ludy_finance.stock_count SET status = 'confirmed', confirmed_by = $3, confirmed_at = now() WHERE org_id = $1 AND id = $2", [
          o.orgId,
          diffCount,
          o.member,
        ]),
      ),
    ).rejects.toMatchObject({ code: '23514', message: 'STOCK_COUNT_VOUCHER' });

    // Confirming a 0-line draft header without a voucher fails on commit.
    await expect(
      asTenantTx(o.orgId, o.member, async (c) => {
        const empty = await c.query<{ id: string }>(
          "INSERT INTO ludy_finance.stock_count (org_id, legal_entity_id, count_date, created_by) VALUES ($1, $2, '2026-09-10', $3) RETURNING id",
          [o.orgId, entity, o.member],
        );
        const emptyId = empty.rows[0]?.id;
        if (!emptyId) throw new Error('expected empty count id');
        await c.query("UPDATE ludy_finance.stock_count SET status = 'confirmed', confirmed_by = $3, confirmed_at = now() WHERE org_id = $1 AND id = $2", [
          o.orgId,
          emptyId,
          o.member,
        ]);
      }),
    ).rejects.toMatchObject({ code: '23514', message: 'STOCK_COUNT_VOUCHER' });

    // Unused column UPDATE grants (note on stock_count, counted_quantity on stock_count_line) are revoked from ludy_tenant.
    await expect(
      asTenantTx(
        o.orgId,
        o.member,
        (c) => c.query('UPDATE ludy_finance.stock_count_line SET counted_quantity = 4 WHERE org_id = $1 AND id = $2', [o.orgId, diffLineId]),
        { commit: false },
      ),
    ).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('permission denied') });
    await expect(
      asTenantTx(
        o.orgId,
        o.member,
        (c) => c.query("UPDATE ludy_finance.stock_count SET note = 'x' WHERE org_id = $1 AND id = $2", [o.orgId, diffCount]),
        { commit: false },
      ),
    ).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('permission denied') });

    // Confirming a zero-difference count with valid caller identity succeeds and stamps confirmed_at from pg_catalog.now(),
    // then freezes the count against any subsequent update.
    await asTenantTx(o.orgId, o.member, (c) =>
      c.query(
        "UPDATE ludy_finance.stock_count SET status = 'confirmed', confirmed_by = $3, confirmed_at = '2020-01-01T00:00:00Z' WHERE org_id = $1 AND id = $2",
        [o.orgId, zeroCount, o.member],
      ),
    );
    const confirmedRows = await rows<{ status: string; confirmed_by: string | null; year: number }>(
      'SELECT status, confirmed_by::text AS confirmed_by, EXTRACT(YEAR FROM confirmed_at)::int AS year FROM ludy_finance.stock_count WHERE org_id = $1 AND id = $2',
      [o.orgId, zeroCount],
    );
    const confirmedZero = confirmedRows[0];
    expect(confirmedZero?.status).toBe('confirmed');
    expect(confirmedZero?.confirmed_by).toBe(o.member);
    expect(confirmedZero?.year).toBeGreaterThanOrEqual(2026);
    await expect(
      asTenantTx(o.orgId, o.member, (c) =>
        c.query("UPDATE ludy_finance.stock_count SET status = 'cancelled', confirmed_by = NULL, confirmed_at = NULL WHERE org_id = $1 AND id = $2", [
          o.orgId,
          zeroCount,
        ]),
      ),
    ).rejects.toMatchObject({ code: '23514', message: 'STOCK_COUNT_FROZEN' });
  });

  it('refuses non-count stock moves on or before a confirmed count date (STOCK_COUNT_MOVE_DATE) and mismatched count move dates (#2682 N1)', async () => {
    const o = await org();
    const item = await makeItem(o, 'MD1');
    const unrelated = await makeItem(o, 'MD2');
    const countId = await count(o, '2026-09-10', [{ itemId: item, countedQuantity: '10', unitCost: '100' }]);
    await approve(o, (await ask(o, countId)).proposalId);

    // Non-count moves for `item` before or on 2026-09-10 are refused with 23514 STOCK_COUNT_MOVE_DATE for both ludy_app and admin.
    await expect(
      asTenantTx(o.orgId, o.member, (c) =>
        c.query("INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type) VALUES ($1, $2, '2026-09-05', 5, 'manual')", [
          o.orgId,
          item,
        ]),
      ),
    ).rejects.toMatchObject({ code: '23514', message: 'STOCK_COUNT_MOVE_DATE' });
    await expect(
      asTenantTx(o.orgId, o.member, (c) =>
        c.query("INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type) VALUES ($1, $2, '2026-09-10', 5, 'manual')", [
          o.orgId,
          item,
        ]),
      ),
    ).rejects.toMatchObject({ code: '23514', message: 'STOCK_COUNT_MOVE_DATE' });
    await expect(
      rows("INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type) VALUES ($1, $2, '2026-09-10', 5, 'manual')", [
        o.orgId,
        item,
      ]),
    ).rejects.toMatchObject({ code: '23514', message: 'STOCK_COUNT_MOVE_DATE' });

    // Unrelated items on 2026-09-05 and `item` strictly after 2026-09-10 still write cleanly.
    await expect(
      asTenantTx(
        o.orgId,
        o.member,
        (c) =>
          c.query("INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type) VALUES ($1, $2, '2026-09-05', 2, 'manual')", [
            o.orgId,
            unrelated,
          ]),
        { commit: false },
      ),
    ).resolves.toMatchObject({ rowCount: 1 });
    await expect(
      asTenantTx(
        o.orgId,
        o.member,
        (c) =>
          c.query("INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type) VALUES ($1, $2, '2026-09-11', 2, 'manual')", [
            o.orgId,
            item,
          ]),
        { commit: false },
      ),
    ).resolves.toMatchObject({ rowCount: 1 });

    // A count adjustment move whose move_date does not match its confirmed count's count_date is refused with STOCK_COUNT_MOVE.
    const lineRows = await rows<{ id: string }>('SELECT id FROM ludy_finance.stock_count_line WHERE org_id = $1 AND count_id = $2', [
      o.orgId,
      countId,
    ]);
    const countLineId = lineRows[0]?.id;
    if (!countLineId) throw new Error('expected countLineId');
    await expect(
      asTenantTx(o.orgId, o.member, (c) =>
        c.query(
          "INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, count_line_id, amount) VALUES ($1, $2, '2026-09-11', 1, 'count', $3, 100)",
          [o.orgId, item, countLineId],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514', message: 'STOCK_COUNT_MOVE' });

    // When a count is confirmed on today (Vietnam date), assigning a purchase line is refused with 409 STOCK_COUNT_MOVE_DATE.
    const todayRows = await rows<{ today: string }>("SELECT (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS today");
    const today = todayRows[0]?.today;
    if (!today) throw new Error('expected database today');
    const todayItem = await makeItem(o, 'MDT');
    const todayCount = await count(o, today, [{ itemId: todayItem, countedQuantity: '1', unitCost: '100' }]);
    await approve(o, (await ask(o, todayCount)).proposalId);
    const entity = await entityOf(o);
    const partyRows = await rows<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, email) VALUES ($1, 'NCC', 'ncc@inv2682.test') RETURNING id", [
      o.orgId,
    ]);
    const partyId = partyRows[0]?.id;
    if (!partyId) throw new Error('expected partyId');
    const documentId = await unguarded(async (c) => {
      const doc = await c.query<{ id: string }>(
        `INSERT INTO ludy_finance.purchase_document (org_id, legal_entity_id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total, direction)
         VALUES ($1, $2, $3, 'AA', '000001', $4, 100, 0, 100, 'purchase') RETURNING id`,
        [o.orgId, entity, partyId, today],
      );
      const docId = doc.rows[0]?.id;
      if (!docId) throw new Error('expected purchase_document id');
      await c.query(
        "INSERT INTO ludy_finance.purchase_line (org_id, document_id, line_no, description, unit, quantity, amount, debit_account) VALUES ($1, $2, 1, 'Hang hom nay', 'cai', 1, 100, '156')",
        [o.orgId, docId],
      );
      return docId;
    });
    await expect(
      execute(o, 'finance.stock.assign', { documentId, lineNo: 1, itemId: todayItem, teach: false }),
    ).rejects.toMatchObject({ code: 'STOCK_COUNT_MOVE_DATE', status: 409 });
  });

  it('refuses earlier-dated counts and count moves when a later confirmed count covers an overlapping item (STOCK_COUNT_ORDER, #2682 N1)', async () => {
    const o = await org();
    const item = await makeItem(o, 'ORD1');
    const unrelated = await makeItem(o, 'ORD2');
    await move(o, item, '2026-08-05', '5');
    await seedClosed(o, '2026-08', item);

    const earlyDiff = await count(o, '2026-09-05', [{ itemId: item, countedQuantity: '3' }]);
    const earlyEmpty = await count(o, '2026-09-05', [{ itemId: item, countedQuantity: '5' }]);
    const earlyUnrelated = await count(o, '2026-09-05', [{ itemId: unrelated, countedQuantity: '0' }]);
    const earlyProposal = await ask(o, earlyDiff);

    const later = await count(o, '2026-09-20', [{ itemId: item, countedQuantity: '4' }]);
    const laterPosted = await approve(o, (await ask(o, later)).proposalId);

    // Command layer refuses creating, preparing, approving, or confirming an earlier overlapping count.
    await expect(count(o, '2026-09-10', [{ itemId: item, countedQuantity: '4' }])).rejects.toMatchObject({
      code: 'STOCK_COUNT_ORDER',
      status: 409,
    });
    await expect(ask(o, earlyDiff)).rejects.toMatchObject({ code: 'STOCK_COUNT_ORDER', status: 409 });
    await expect(approve(o, earlyProposal.proposalId)).rejects.toMatchObject({ code: 'STOCK_COUNT_ORDER', status: 409 });
    await expect(execute(o, 'finance.stock_count.confirm_empty', { countId: earlyEmpty })).rejects.toMatchObject({
      code: 'STOCK_COUNT_ORDER',
      status: 409,
    });

    // DB stock_count_guard refuses direct SQL confirmation for both ludy_app and admin.
    await expect(
      asTenantTx(o.orgId, o.member, (c) =>
        c.query("UPDATE ludy_finance.stock_count SET status = 'confirmed', confirmed_by = $3, confirmed_at = now() WHERE org_id = $1 AND id = $2", [
          o.orgId,
          earlyEmpty,
          o.member,
        ]),
      ),
    ).rejects.toMatchObject({ code: '23514', message: 'STOCK_COUNT_ORDER' });
    await expect(
      rows("UPDATE ludy_finance.stock_count SET status = 'confirmed', confirmed_at = now() WHERE org_id = $1 AND id = $2", [
        o.orgId,
        earlyEmpty,
      ]),
    ).rejects.toMatchObject({ code: '23514', message: 'STOCK_COUNT_ORDER' });

    // DB stock_move_count_guard also refuses a count move dated on an earlier count when a later confirmed count exists for that item.
    const earlyLineRows = await rows<{ id: string }>('SELECT id FROM ludy_finance.stock_count_line WHERE org_id = $1 AND count_id = $2', [
      o.orgId,
      earlyDiff,
    ]);
    const earlyLineId = earlyLineRows[0]?.id;
    if (!earlyLineId) throw new Error('expected earlyDiff line');
    await unguarded((c) =>
      c.query("UPDATE ludy_finance.stock_count SET status = 'confirmed', voucher_id = $3, confirmed_at = now() WHERE org_id = $1 AND id = $2", [
        o.orgId,
        earlyDiff,
        laterPosted.voucherId,
      ]),
    );
    await expect(
      asTenantTx(o.orgId, o.member, (c) =>
        c.query(
          "INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, count_line_id, amount) VALUES ($1, $2, '2026-09-05', -2, 'count', $3, -200)",
          [o.orgId, item, earlyLineId],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514', message: 'STOCK_COUNT_ORDER' });

    // Non-overlapping earlier count confirms cleanly.
    await expect(execute(o, 'finance.stock_count.confirm_empty', { countId: earlyUnrelated })).resolves.toEqual({ id: earlyUnrelated });
  });

  it('refuses non-READ-COMMITTED isolation (STOCK_COUNT_ISOLATION) and enforces cross-entity and cross-org isolation (#2682)', async () => {
    const o = await org();
    const o2 = await org();
    const mainEntity = await entityOf(o);
    const branchRows = await rows<{ id: string }>(
      "INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhanh B', 'branch', $2) RETURNING id",
      [o.orgId, o.owner],
    );
    const branchEntity = branchRows[0]?.id;
    if (!branchEntity) throw new Error('expected branch legal entity');

    const mainItem = await makeItem(o, 'ISO1', mainEntity);
    const otherMainItem = await makeItem(o, 'ISO2', mainEntity);
    const branchItem = await makeItem(o, 'ISOB', branchEntity);
    await move(o, mainItem, '2026-09-01', '5');

    // Non-overlapping zero-difference count on otherMainItem so READ COMMITTED positive control does not hit STOCK_COUNT_ORDER.
    const zeroMainCount = await count(o, '2026-09-10', [{ itemId: otherMainItem, countedQuantity: '0' }], { legalEntityId: mainEntity });
    const draftMainCount = await count(o, '2026-09-11', [{ itemId: mainItem, countedQuantity: '5' }], { legalEntityId: mainEntity });
    const confirmedMainCount = await count(o, '2026-09-12', [{ itemId: mainItem, countedQuantity: '7', unitCost: '100' }], {
      legalEntityId: mainEntity,
    });
    await approve(o, (await ask(o, confirmedMainCount)).proposalId);
    const mainLineRows = await rows<{ id: string }>('SELECT id FROM ludy_finance.stock_count_line WHERE org_id = $1 AND count_id = $2', [
      o.orgId,
      confirmedMainCount,
    ]);
    const confirmedMainLineId = mainLineRows[0]?.id;
    if (!confirmedMainLineId) throw new Error('expected confirmedMainLineId');

    // 1. Transaction isolation guard (25001 STOCK_COUNT_ISOLATION) on both stock_count confirmation and stock_move insert.
    for (const isolation of ['REPEATABLE READ', 'SERIALIZABLE'] as const) {
      await expect(
        asTenantTx(
          o.orgId,
          o.member,
          (c) =>
            c.query("UPDATE ludy_finance.stock_count SET status = 'confirmed', confirmed_by = $3, confirmed_at = now() WHERE org_id = $1 AND id = $2", [
              o.orgId,
              zeroMainCount,
              o.member,
            ]),
          { isolation },
        ),
      ).rejects.toMatchObject({ code: '25001', message: 'STOCK_COUNT_ISOLATION' });

      await expect(
        asTenantTx(
          o.orgId,
          o.member,
          (c) =>
            c.query("INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type) VALUES ($1, $2, '2026-09-15', 1, 'manual')", [
              o.orgId,
              mainItem,
            ]),
          { isolation },
        ),
      ).rejects.toMatchObject({ code: '25001', message: 'STOCK_COUNT_ISOLATION' });

      await expect(
        asWorkerTx(
          o.orgId,
          (c) =>
            c.query("INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type) VALUES ($1, $2, '2026-09-15', 1, 'manual')", [
              o.orgId,
              mainItem,
            ]),
          { isolation },
        ),
      ).rejects.toMatchObject({ code: '25001', message: 'STOCK_COUNT_ISOLATION' });
    }

    // Positive control under READ COMMITTED succeeds.
    await expect(
      asTenantTx(
        o.orgId,
        o.member,
        (c) =>
          c.query("UPDATE ludy_finance.stock_count SET status = 'confirmed', confirmed_by = $3, confirmed_at = now() WHERE org_id = $1 AND id = $2", [
            o.orgId,
            zeroMainCount,
            o.member,
          ]),
        { isolation: 'READ COMMITTED' },
      ),
    ).resolves.toMatchObject({ rowCount: 1 });

    // 2. Cross-legal-entity isolation inside the same org.
    await expect(
      count(o, '2026-09-15', [{ itemId: branchItem, countedQuantity: '1' }], { legalEntityId: mainEntity }),
    ).rejects.toMatchObject({ code: 'STOCK_COUNT_ITEM_ENTITY', status: 422 });

    // Direct SQL stock_count_line mixing a count from mainEntity with an item from branchEntity fails stock_count_line_item_fk (23503).
    await expect(
      asTenantTx(o.orgId, o.member, (c) =>
        c.query(
          'INSERT INTO ludy_finance.stock_count_line (org_id, legal_entity_id, count_id, item_id, counted_quantity) VALUES ($1, $2, $3, $4, 1)',
          [o.orgId, mainEntity, draftMainCount, branchItem],
        ),
      ),
    ).rejects.toMatchObject({ code: '23503' });

    // Direct SQL stock_move linking a branchItem (or a different item in the same entity) to confirmedMainLineId fails STOCK_COUNT_MOVE.
    await expect(
      asTenantTx(o.orgId, o.member, (c) =>
        c.query(
          "INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, count_line_id, amount) VALUES ($1, $2, '2026-09-12', 2, 'count', $3, 200)",
          [o.orgId, branchItem, confirmedMainLineId],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514', message: 'STOCK_COUNT_MOVE' });
    await expect(
      asTenantTx(o.orgId, o.member, (c) =>
        c.query(
          "INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, count_line_id, amount) VALUES ($1, $2, '2026-09-12', 2, 'count', $3, 200)",
          [o.orgId, otherMainItem, confirmedMainLineId],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514', message: 'STOCK_COUNT_MOVE' });

    // 3. Cross-org RLS, FK, and command isolation.
    const o2Item = await makeItem(o2, 'O2I');
    const o2Count = await count(o2, '2026-09-12', [{ itemId: o2Item, countedQuantity: '1', unitCost: '100' }]);
    const o2LineRows = await rows<{ id: string }>('SELECT id FROM ludy_finance.stock_count_line WHERE org_id = $1 AND count_id = $2', [
      o2.orgId,
      o2Count,
    ]);
    const o2LineId = o2LineRows[0]?.id;
    if (!o2LineId) throw new Error('expected o2LineId');

    await expect(ask(o, o2Count)).rejects.toMatchObject({ code: 'STOCK_COUNT_NOT_FOUND', status: 404 });

    const visibleInO = await asTenantTx(
      o.orgId,
      o.member,
      async (c) => (await c.query('SELECT id FROM ludy_finance.stock_count WHERE id = $1', [o2Count])).rows,
      { commit: false },
    );
    expect(visibleInO).toEqual([]);

    const crossUpdateCount = await asTenantTx(
      o.orgId,
      o.member,
      async (c) =>
        (
          await c.query(
            "UPDATE ludy_finance.stock_count SET status = 'confirmed', confirmed_by = $3, confirmed_at = now() WHERE org_id = $1 AND id = $2",
            [o2.orgId, o2Count, o.member],
          )
        ).rowCount ?? 0,
      { commit: false },
    );
    expect(crossUpdateCount).toBe(0);

    await expect(
      asTenantTx(o.orgId, o.member, (c) =>
        c.query("INSERT INTO ludy_finance.stock_count (org_id, legal_entity_id, count_date, created_by) VALUES ($1, $2, '2026-09-12', $3)", [
          o2.orgId,
          mainEntity,
          o.member,
        ]),
      ),
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      asTenantTx(o.orgId, o.member, (c) =>
        c.query(
          'INSERT INTO ludy_finance.stock_count_line (org_id, legal_entity_id, count_id, item_id, counted_quantity) VALUES ($1, $2, $3, $4, 1)',
          [o.orgId, mainEntity, o2Count, mainItem],
        ),
      ),
    ).rejects.toMatchObject({ code: '23503' });

    await expect(
      asTenantTx(o.orgId, o.member, (c) =>
        c.query(
          "INSERT INTO ludy_finance.stock_move (org_id, item_id, move_date, quantity, source_type, count_line_id, amount) VALUES ($1, $2, '2026-09-12', 2, 'count', $3, 200)",
          [o.orgId, mainItem, o2LineId],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514', message: 'STOCK_COUNT_MOVE' });
  });
});
