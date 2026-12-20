// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import {
  DOCUMENT_REQUEST_REMINDER_DUE,
  autoCloseDocumentRequestsForBankLines,
  financeCommands,
  financeQueries,
  sweepFinanceDocumentRequestReminders,
} from '@ludy/mod-finance';
import type {
  BankLineVoucher,
  BankMultiMatch,
  DocumentRequestApproveMatchResult,
  DocumentRequestMatchCandidatesResult,
  DocumentRequestRemindResult,
  DocumentRequestRow,
  FinanceBooksHealthResult,
} from '@ludy/kernel-contract';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));

const suite = ADMIN ? describe : describe.skip;

suite('finance document request', () => {
  const dbName = `ludy_docreq_${randomUUID().slice(0, 8)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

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

  async function setupOrg(label: string): Promise<{ orgId: string; ownerId: string; legalEntityId: string }> {
    const ownerId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${label}-${randomUUID().slice(0, 8)}@test.local`,
      name: label,
    });
    const { orgId } = await createOrg(rt, asUser(ownerId), `Org ${label} ${randomUUID().slice(0, 6)}`);
    const legalEntityId = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC LIMIT 1`,
        [orgId],
      );
      return r.rows[0]!.id;
    });
    return { orgId, ownerId, legalEntityId };
  }

  async function seedBankLines(orgId: string, legalEntityId: string, count: number): Promise<string[]> {
    const importId = randomUUID();
    return admin(async (c) => {
      const ids: string[] = [];
      for (let i = 0; i < count; i++) {
        const res = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.bank_line (org_id, legal_entity_id, bank_account, import_id, position, value_date, amount, description)
           VALUES ($1, $2, '1121', $3, $4, '2026-01-15', '-10000', $5)
           RETURNING id`,
          [orgId, legalEntityId, importId, i + 1, `Line ${i + 1}`],
        );
        ids.push(res.rows[0]!.id);
      }
      return ids;
    });
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end();
    }

    const u = new URL(ADMIN as string);
    u.pathname = `/${dbName}`;
    adminUrl = u.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 5 });
    db = createDb(pool);

    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  });

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    } finally {
      await root.end();
    }
  });

  it('creates, lists, queries by bank lines, and enforces 409 conflict & 50-line cap', async () => {
    const { orgId, ownerId, legalEntityId } = await setupOrg('acme');
    const bankLineIds = await seedBankLines(orgId, legalEntityId, 2);

    const createRes = await rt.execute<{ id: string }>(
      'finance.document_request.create',
      {
        legalEntityId,
        bankLineIds,
        recipientName: 'Alice',
        channel: 'zalo_copy',
      },
      { actor: asUser(ownerId), orgId },
    );
    expect(createRes.id).toBeDefined();

    const listRes = await rt.query<Array<{ id: string; recipient_name: string; status: string }>>(
      'finance.document_request.list',
      { legalEntityId },
      { actor: asUser(ownerId), orgId },
    );
    expect(listRes).toHaveLength(1);
    expect(listRes[0]!.recipient_name).toBe('Alice');

    const byBankLines = await rt.query<Array<{ request_id: string; bank_line_id: string }>>(
      'finance.document_request.by_bank_lines',
      { bankLineIds },
      { actor: asUser(ownerId), orgId },
    );
    expect(byBankLines).toHaveLength(2);
    expect(byBankLines[0]!.request_id).toBe(createRes.id);

    // Duplicate active request on the same bank line raises conflict
    await expect(
      rt.execute(
        'finance.document_request.create',
        {
          legalEntityId,
          bankLineIds: [bankLineIds[0]!],
          recipientName: 'Bob',
          channel: 'zalo_copy',
        },
        { actor: asUser(ownerId), orgId },
      ),
    ).rejects.toMatchObject({ code: 'document_request_conflict' });

    // 51 lines rejected by Zod schema
    const fiftyOneIds = Array.from({ length: 51 }, () => randomUUID());
    await expect(
      rt.execute(
        'finance.document_request.create',
        {
          legalEntityId,
          bankLineIds: fiftyOneIds,
          recipientName: 'Limit',
          channel: 'zalo_copy',
        },
        { actor: asUser(ownerId), orgId },
      ),
    ).rejects.toThrow();
  });

  it('auto-closes items and completes request when all bank lines reconcile', async () => {
    const { orgId, ownerId, legalEntityId } = await setupOrg('autoclose');
    const bankLineIds = await seedBankLines(orgId, legalEntityId, 2);

    await rt.execute<{ id: string }>(
      'finance.document_request.create',
      {
        legalEntityId,
        bankLineIds,
        recipientName: 'Vendor A',
        channel: 'zalo_copy',
      },
      { actor: asUser(ownerId), orgId },
    );

    const adminPool = createPool({ connectionString: adminUrl, max: 2 });
    const adminDb = createDb(adminPool);
    try {
      await adminDb.transaction().execute(async (trx) => {
        await autoCloseDocumentRequestsForBankLines(trx, orgId, [bankLineIds[0]!]);
      });

      let listRes = await rt.query<Array<{ status: string }>>(
        'finance.document_request.list',
        { legalEntityId },
        { actor: asUser(ownerId), orgId },
      );
      expect(listRes[0]!.status).toBe('draft');

      await adminDb.transaction().execute(async (trx) => {
        await autoCloseDocumentRequestsForBankLines(trx, orgId, [bankLineIds[1]!]);
      });

      listRes = await rt.query<Array<{ status: string }>>(
        'finance.document_request.list',
        { legalEntityId },
        { actor: asUser(ownerId), orgId },
      );
      expect(listRes[0]!.status).toBe('completed');
    } finally {
      await adminPool.end();
    }
  });

  it('enforces org isolation and proposal gate on outbound email channel', async () => {
    const orgA = await setupOrg('orga');
    const orgB = await setupOrg('orgb');
    const bankLineIds = await seedBankLines(orgA.orgId, orgA.legalEntityId, 1);

    // Email channel without proposalId is forbidden
    await expect(
      rt.execute(
        'finance.document_request.create',
        {
          legalEntityId: orgA.legalEntityId,
          bankLineIds,
          recipientName: 'Vendor',
          recipientEmail: 'vendor@example.com',
          channel: 'email',
        },
        { actor: asUser(orgA.ownerId), orgId: orgA.orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const created = await rt.execute<{ id: string }>(
      'finance.document_request.create',
      {
        legalEntityId: orgA.legalEntityId,
        bankLineIds,
        recipientName: 'Vendor',
        channel: 'zalo_copy',
      },
      { actor: asUser(orgA.ownerId), orgId: orgA.orgId },
    );

    // Cross-org cancel returns not_found
    await expect(
      rt.execute(
        'finance.document_request.cancel',
        { requestId: created.id },
        { actor: asUser(orgB.ownerId), orgId: orgB.orgId },
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('blocks cross-entity bank_line attachment via TS command and raw SQL trigger', async () => {
    const { orgId, ownerId, legalEntityId: entityA } = await setupOrg('entity-iso');
    const entityB = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhánh B', 'branch', $2)
         RETURNING id`,
        [orgId, ownerId],
      );
      return r.rows[0]!.id;
    });

    const [lineA] = await seedBankLines(orgId, entityA, 1);
    const [lineB] = await seedBankLines(orgId, entityB, 1);

    // 1. TS command rejects attaching Entity-B's bank_line_id to an Entity-A request with 422 domain error
    await expect(
      rt.execute(
        'finance.document_request.create',
        {
          legalEntityId: entityA,
          bankLineIds: [lineB!],
          recipientName: 'Cross Entity Attacker',
          channel: 'zalo_copy',
        },
        { actor: asUser(ownerId), orgId },
      ),
    ).rejects.toMatchObject({ code: 'DOCUMENT_REQUEST_BANK_LINE_INVALID', status: 422 });

    // 2. Nonexistent bank_line_id also returns clean 422 domain error (no 500)
    await expect(
      rt.execute(
        'finance.document_request.create',
        {
          legalEntityId: entityA,
          bankLineIds: [randomUUID()],
          recipientName: 'Missing Line',
          channel: 'zalo_copy',
        },
        { actor: asUser(ownerId), orgId },
      ),
    ).rejects.toMatchObject({ code: 'DOCUMENT_REQUEST_BANK_LINE_INVALID', status: 422 });

    // 3. Entity-A creates a valid request on Entity-A's own bank_line
    const reqA = await rt.execute<{ id: string }>(
      'finance.document_request.create',
      {
        legalEntityId: entityA,
        bankLineIds: [lineA!],
        recipientName: 'Entity A Vendor',
        channel: 'zalo_copy',
      },
      { actor: asUser(ownerId), orgId },
    );

    // 4. Raw SQL INSERT trigger rejects attaching Entity-B's bank_line_id to Entity-A's request
    await expect(
      admin((c) =>
        c.query(
          `INSERT INTO ludy_finance.document_request_item (org_id, legal_entity_id, request_id, bank_line_id, status)
           VALUES ($1, $2, $3, $4, 'pending')`,
          [orgId, entityA, reqA.id, lineB],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514' });

    // 5. Raw SQL UPDATE trigger rejects re-pointing an existing Entity-A item to Entity-B's bank_line_id
    await expect(
      admin((c) =>
        c.query(
          `UPDATE ludy_finance.document_request_item
              SET bank_line_id = $1
            WHERE org_id = $2
              AND request_id = $3`,
          [lineB, orgId, reqA.id],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514' });

    // 6. Raw SQL UPDATE trigger rejects changing legal_entity_id on parent document_request
    await expect(
      admin((c) =>
        c.query(
          `UPDATE ludy_finance.document_request
              SET legal_entity_id = $1
            WHERE org_id = $2
              AND id = $3`,
          [entityB, orgId, reqA.id],
        ),
      ),
    ).rejects.toMatchObject({ code: '23514' });

    // 7. Entity-B can still create a valid document request for its own bank_line
    const reqB = await rt.execute<{ id: string }>(
      'finance.document_request.create',
      {
        legalEntityId: entityB,
        bankLineIds: [lineB!],
        recipientName: 'Entity B Vendor',
        channel: 'link',
      },
      { actor: asUser(ownerId), orgId },
    );
    expect(reqB.id).toBeDefined();
  });

  it('batches autoCloseDocumentRequestsForBankLines across multiple requests (completing only fully resolved ones)', async () => {
    const { orgId, ownerId, legalEntityId } = await setupOrg('batch-close');
    const [line1, line2, line3] = await seedBankLines(orgId, legalEntityId, 3);

    const reqFull = await rt.execute<{ id: string }>(
      'finance.document_request.create',
      { legalEntityId, bankLineIds: [line1!], recipientName: 'Full Close', channel: 'zalo_copy' },
      { actor: asUser(ownerId), orgId },
    );
    const reqPartial = await rt.execute<{ id: string }>(
      'finance.document_request.create',
      { legalEntityId, bankLineIds: [line2!, line3!], recipientName: 'Partial Close', channel: 'zalo_copy' },
      { actor: asUser(ownerId), orgId },
    );

    const adminPool = createPool({ connectionString: adminUrl, max: 2 });
    const adminDb = createDb(adminPool);
    try {
      await adminDb.transaction().execute(async (trx) => {
        await autoCloseDocumentRequestsForBankLines(trx, orgId, [line1!, line2!]);
      });
    } finally {
      await adminPool.end();
    }

    const statuses = await admin(async (c) => {
      const r = await c.query<{ id: string; status: string }>(
        `SELECT id, status FROM ludy_finance.document_request WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [orgId, [reqFull.id, reqPartial.id]],
      );
      return new Map(r.rows.map((row) => [row.id, row.status]));
    });

    expect(statuses.get(reqFull.id)).toBe('completed');
    expect(statuses.get(reqPartial.id)).toBe('draft');
  });

  it('advances next_remind_at on remind and queues human-approved reminder cards in worker sweep with AI off', async () => {
    const { orgId, ownerId, legalEntityId } = await setupOrg('remind-cadence');
    const [lineId] = await seedBankLines(orgId, legalEntityId, 1);

    const created = await rt.execute<{ id: string }>(
      'finance.document_request.create',
      {
        legalEntityId,
        bankLineIds: [lineId!],
        recipientName: 'Vendor Remind',
        channel: 'zalo_copy',
        remindEveryDays: 3,
      },
      { actor: asUser(ownerId), orgId },
    );

    // 1. Manual remind advances next_remind_at by remind_every_days (never null while open)
    const beforeRemindMs = Date.now();
    const remindRes = await rt.execute<DocumentRequestRemindResult>(
      'finance.document_request.remind',
      { requestId: created.id },
      { actor: asUser(ownerId), orgId },
    );
    expect(remindRes.success).toBe(true);
    expect(remindRes.nextRemindAt).toBeTruthy();
    const nextMs = Date.parse(remindRes.nextRemindAt!);
    expect(nextMs).toBeGreaterThanOrEqual(beforeRemindMs + 2.5 * 86_400_000);
    expect(nextMs).toBeLessThanOrEqual(beforeRemindMs + 3.5 * 86_400_000);

    // 2. Backdate next_remind_at so it is due now, then run worker sweep with ludy_worker
    await admin((c) =>
      c.query(
        `UPDATE ludy_finance.document_request
            SET next_remind_at = pg_catalog.now() - interval '1 hour',
                due_date = '2025-01-01'
          WHERE org_id = $1 AND id = $2`,
        [orgId, created.id],
      ),
    );

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    const workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });
    const workerDb = createDb(workerPool);
    const workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    try {
      const firstSweep = await sweepFinanceDocumentRequestReminders({ runtime: workerRt, workerDb });
      expect(firstSweep.queued).toBeGreaterThanOrEqual(1);

      // Idempotent on second sweep within the same cycle
      const secondSweep = await sweepFinanceDocumentRequestReminders({ runtime: workerRt, workerDb });
      expect(secondSweep.queued).toBe(0);

      // 3. Anti-starvation check: 2 due requests with limit=1 queue across consecutive runs without stalling
      const [extraLine1, extraLine2] = await seedBankLines(orgId, legalEntityId, 2);
      const r1 = await rt.execute<{ id: string }>(
        'finance.document_request.create',
        { legalEntityId, bankLineIds: [extraLine1!], recipientName: 'Starve 1', channel: 'link' },
        { actor: asUser(ownerId), orgId },
      );
      const r2 = await rt.execute<{ id: string }>(
        'finance.document_request.create',
        { legalEntityId, bankLineIds: [extraLine2!], recipientName: 'Starve 2', channel: 'link' },
        { actor: asUser(ownerId), orgId },
      );
      await admin((c) =>
        c.query(
          `UPDATE ludy_finance.document_request
              SET next_remind_at = pg_catalog.now() - interval '2 hours'
            WHERE org_id = $1 AND id = ANY($2::uuid[])`,
          [orgId, [r1.id, r2.id]],
        ),
      );
      const sysActor = { type: 'system' as const, component: 'test:remind' };
      const pass1 = await workerRt.execute<{ checked: number; queued: number }>(
        'finance.document_request.queue_due_reminders',
        { limit: 1 },
        { actor: sysActor, orgId },
      );
      expect(pass1.queued).toBe(1);
      const pass2 = await workerRt.execute<{ checked: number; queued: number }>(
        'finance.document_request.queue_due_reminders',
        { limit: 1 },
        { actor: sysActor, orgId },
      );
      expect(pass2.queued).toBe(1);
      const pass3 = await workerRt.execute<{ checked: number; queued: number }>(
        'finance.document_request.queue_due_reminders',
        { limit: 1 },
        { actor: sysActor, orgId },
      );
      expect(pass3.queued).toBe(0);
    } finally {
      await workerPool.end();
    }

    // Verify human-approved notification card exists (and zero outbound mail was sent)
    const notifRows = await admin(async (c) => {
      const r = await c.query<{ kind: string; subject_id: string }>(
        `SELECT kind, subject_id
           FROM ludy_kernel.notification
          WHERE org_id = $1 AND kind = $2 AND subject_id = $3`,
        [orgId, DOCUMENT_REQUEST_REMINDER_DUE, created.id],
      );
      return r.rows;
    });
    expect(notifRows.length).toBeGreaterThanOrEqual(1);

    const mailCount = await admin(async (c) => {
      const r = await c.query<{ cnt: string }>(
        `SELECT pg_catalog.count(*)::text AS cnt FROM ludy_kernel.mail_message WHERE org_id = $1`,
        [orgId],
      );
      return Number(r.rows[0]?.cnt ?? '0');
    });
    expect(mailCount).toBe(0);
  });

  it('surfaces receivedPendingReview & overdueCount in books_health.summary and document_request.list (entity-scoped)', async () => {
    const { orgId, ownerId, legalEntityId: entityA } = await setupOrg('health-counts');
    const entityB = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
         VALUES ($1, 'Chi nhánh Counts B', 'branch', $2)
         RETURNING id`,
        [orgId, ownerId],
      );
      return r.rows[0]!.id;
    });

    const [lineA1, lineA2] = await seedBankLines(orgId, entityA, 2);
    const [lineB1] = await seedBankLines(orgId, entityB, 1);

    const reqA = await rt.execute<{ id: string }>(
      'finance.document_request.create',
      {
        legalEntityId: entityA,
        bankLineIds: [lineA1!, lineA2!],
        recipientName: 'Overdue Vendor',
        channel: 'link',
        dueDate: '2025-01-10',
      },
      { actor: asUser(ownerId), orgId },
    );

    const reqB = await rt.execute<{ id: string }>(
      'finance.document_request.create',
      {
        legalEntityId: entityB,
        bankLineIds: [lineB1!],
        recipientName: 'Other Entity Vendor',
        channel: 'link',
        dueDate: '2025-01-10',
      },
      { actor: asUser(ownerId), orgId },
    );

    // Attach a received_file_id to lineA1 and a general_file_id to reqB
    const fileA = randomUUID();
    const fileB = randomUUID();
    await admin(async (c) => {
      const shaA = randomUUID().replaceAll('-', '').repeat(2);
      const shaB = randomUUID().replaceAll('-', '').repeat(2);
      await c.query(
        `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source)
         VALUES ($1, $2, $3, $4, 'hd-a.pdf', 'application/pdf', 100, 'upload'),
                ($1, $5, $6, $7, 'hd-b.pdf', 'application/pdf', 100, 'upload')`,
        [orgId, fileA, shaA, `org/${orgId}/${shaA}`, fileB, shaB, `org/${orgId}/${shaB}`],
      );
      await c.query(
        `UPDATE ludy_finance.document_request_item
            SET received_file_ids = ARRAY[$1::uuid], status = 'received'
          WHERE org_id = $2 AND request_id = $3 AND bank_line_id = $4`,
        [fileA, orgId, reqA.id, lineA1],
      );
      await c.query(
        `UPDATE ludy_finance.document_request
            SET general_file_ids = ARRAY[$1::uuid]
          WHERE org_id = $2 AND id = $3`,
        [fileB, orgId, reqB.id],
      );
    });

    const healthA = await rt.query<FinanceBooksHealthResult>(
      'finance.books_health.summary',
      { month: '2026-01', legalEntityId: entityA },
      { actor: asUser(ownerId), orgId },
    );
    expect(healthA.receivedPendingReview).toBe(1);
    expect(healthA.overdueCount).toBe(1);

    const listA = await rt.query<DocumentRequestRow[]>(
      'finance.document_request.list',
      { legalEntityId: entityA },
      { actor: asUser(ownerId), orgId },
    );
    expect(listA).toHaveLength(1);
    expect(listA[0]!.receivedPendingReview).toBe(1);
    expect(listA[0]!.overdue).toBe(true);
    expect(listA[0]!.overdueCount).toBe(1);
    expect(listA[0]!.reminderDraft).toContain('quá hạn');

    const healthB = await rt.query<FinanceBooksHealthResult>(
      'finance.books_health.summary',
      { month: '2026-01', legalEntityId: entityB },
      { actor: asUser(ownerId), orgId },
    );
    expect(healthB.receivedPendingReview).toBe(1);
    expect(healthB.overdueCount).toBe(1);
  });

  it('ranks deterministic match_candidates and auto-closes via approve_match, bank-match, and bank-multi-match', async () => {
    const { orgId, ownerId, legalEntityId } = await setupOrg('e2e-match');
    const asMfaOwner = () => ({
      type: 'user' as const,
      userId: ownerId,
      aal: 'aal2' as const,
      mfaAt: Math.floor(Date.now() / 1000),
    });

    // Seed a supplier party, a purchase_document, and 2 bank lines (one for single match / approve_match, one for multi-match)
    const partyId = randomUUID();
    const doc1Id = randomUUID();
    const doc2Id = randomUUID();
    const file1Id = randomUUID();
    const importId = randomUUID();
    const { line1Id, line2Id } = await admin(async (c) => {
      await c.query('SET session_replication_role = replica');
      const sha1 = randomUUID().replaceAll('-', '').repeat(2);
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, name, tax_code)
         VALUES ($1, $2, 'Công ty NCC Test', '0101234564')`,
        [orgId, partyId],
      );
      await c.query(
        `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, filename, content_type, size_bytes, source)
         VALUES ($1, $2, $3, $4, 'inv-1001.pdf', 'application/pdf', 200, 'upload')`,
        [orgId, file1Id, sha1, `org/${orgId}/${sha1}`],
      );
      await c.query(
        `INSERT INTO ludy_finance.purchase_document
           (org_id, id, legal_entity_id, party_id, direction, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, source_file_id)
         VALUES
           ($1, $2, $3, $4, 'purchase', 'C26TAA', '001001', '2026-01-14', 'VND', '1000000', '100000', '1100000', $5),
           ($1, $6, $3, $4, 'purchase', 'C26TAA', '001002', '2026-01-14', 'VND', '2000000', '200000', '2200000', NULL)`,
        [orgId, doc1Id, legalEntityId, partyId, file1Id, doc2Id],
      );
      // Post journal entries for doc1 and doc2 so bank-multi-match sees open 331 balance
      const je1 = randomUUID();
      const je2 = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
         VALUES
           ($1, $2, $3, '2026-01-14', 'Mua hàng 001001', 'finance.purchase_document', $4),
           ($1, $5, $3, '2026-01-14', 'Mua hàng 001002', 'finance.purchase_document', $6)`,
        [orgId, je1, legalEntityId, doc1Id, je2, doc2Id],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (org_id, legal_entity_id, entry_id, line_no, account_code, debit, credit, party_id)
         VALUES
           ($1, $2, $3, 1, '6422', 1100000, 0, $4),
           ($1, $2, $3, 2, '331', 0, 1100000, $4),
           ($1, $2, $5, 1, '6422', 2200000, 0, $4),
           ($1, $2, $5, 2, '331', 0, 2200000, $4)`,
        [orgId, legalEntityId, je1, partyId, je2],
      );
      const l1 = await c.query<{ id: string }>(
        `INSERT INTO ludy_finance.bank_line (org_id, legal_entity_id, bank_account, import_id, position, value_date, amount, description)
         VALUES ($1, $2, '1121', $3, 1, '2026-01-15', '-1100000', 'CK HD 001001 MST 0101234564')
         RETURNING id`,
        [orgId, legalEntityId, importId],
      );
      const l2 = await c.query<{ id: string }>(
        `INSERT INTO ludy_finance.bank_line (org_id, legal_entity_id, bank_account, import_id, position, value_date, amount, description)
         VALUES ($1, $2, '1121', $3, 2, '2026-01-16', '-2200000', 'CK HD 001002')
         RETURNING id`,
        [orgId, legalEntityId, importId],
      );
      return { line1Id: l1.rows[0]!.id, line2Id: l2.rows[0]!.id };
    });

    const req = await rt.execute<{ id: string }>(
      'finance.document_request.create',
      {
        legalEntityId,
        bankLineIds: [line1Id, line2Id],
        recipientName: 'Công ty NCC Test',
        channel: 'link',
      },
      { actor: asMfaOwner(), orgId },
    );

    // Attach uploaded file1Id to line1 item
    await admin((c) =>
      c.query(
        `UPDATE ludy_finance.document_request_item
            SET received_file_ids = ARRAY[$1::uuid], status = 'received'
          WHERE org_id = $2 AND request_id = $3 AND bank_line_id = $4`,
        [file1Id, orgId, req.id, line1Id],
      ),
    );

    // 1. Deterministic match_candidates ranks doc1 #1 for line1 with high confidence
    const candidates = await rt.query<DocumentRequestMatchCandidatesResult>(
      'finance.document_request.match_candidates',
      { requestId: req.id },
      { actor: asMfaOwner(), orgId },
    );
    expect(candidates.items).toHaveLength(2);
    const item1 = candidates.items.find((i) => i.bankLineId === line1Id)!;
    expect(item1.candidates[0]?.documentId).toBe(doc1Id);
    expect(item1.candidates[0]?.fileSource).toBe('item_upload');
    expect(item1.candidates[0]?.amountMatch).toBe('exact');
    expect(item1.candidates[0]?.confidence).toBe('high');

    // 2. 1-click approve_match via Runtime.execute() creates human-approved voucher proposal; approving posts & auto-closes item1 with matched_document_id
    const approveMatchRes = await rt.execute<DocumentRequestApproveMatchResult>(
      'finance.document_request.approve_match',
      { requestId: req.id, itemId: item1.itemId, documentId: doc1Id },
      { actor: asMfaOwner(), orgId, idempotencyKey: randomUUID() },
    );
    expect(approveMatchRes.outcome).toBe('proposal_created');
    expect(approveMatchRes.proposalId).toBeTruthy();

    // Verify bank-match query sees line1 as proposed
    const lv1 = await rt.query<BankLineVoucher>(
      'finance.bank.line_voucher',
      { bankLineId: line1Id },
      { actor: asMfaOwner(), orgId },
    );
    expect(lv1.line.state.status).toBe('proposed');

    const p1Detail = await rt.query<{ revision: number }>(
      'kernel.inbox.get',
      { id: approveMatchRes.proposalId! },
      { actor: asMfaOwner(), orgId },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: approveMatchRes.proposalId!, revision: p1Detail.revision },
      { actor: asMfaOwner(), orgId, idempotencyKey: randomUUID() },
    );

    // 3. Match line2 through bank-multi-match -> proposal approval -> auto-closes item2 and completes parent request!
    const multi = await rt.query<BankMultiMatch>(
      'finance.bank.multi_match_candidates',
      { bankLineIds: [line2Id], partyId },
      { actor: asMfaOwner(), orgId },
    );
    expect(multi.drafts).toHaveLength(1);
    const p2 = await rt.execute<{ proposalId: string }>(
      'kernel.proposal.request',
      { command: 'finance.voucher.record', input: multi.drafts[0]!.request },
      { actor: asMfaOwner(), orgId, idempotencyKey: randomUUID() },
    );
    const p2Detail = await rt.query<{ revision: number }>(
      'kernel.inbox.get',
      { id: p2.proposalId },
      { actor: asMfaOwner(), orgId },
    );
    await rt.execute(
      'kernel.proposal.approve',
      { id: p2.proposalId, revision: p2Detail.revision },
      { actor: asMfaOwner(), orgId, idempotencyKey: randomUUID() },
    );

    // Verify both items are matched with matched_document_id and parent request is completed!
    const finalState = await admin(async (c) => {
      const reqRow = await c.query<{ status: string; next_remind_at: Date | null }>(
        `SELECT status, next_remind_at FROM ludy_finance.document_request WHERE org_id = $1 AND id = $2`,
        [orgId, req.id],
      );
      const itemRows = await c.query<{ bank_line_id: string; status: string; matched_document_id: string | null }>(
        `SELECT bank_line_id, status, matched_document_id FROM ludy_finance.document_request_item WHERE org_id = $1 AND request_id = $2`,
        [orgId, req.id],
      );
      return { req: reqRow.rows[0]!, items: new Map(itemRows.rows.map((r) => [r.bank_line_id, r])) };
    });

    expect(finalState.req.status).toBe('completed');
    expect(finalState.req.next_remind_at).toBeNull();
    expect(finalState.items.get(line1Id)?.status).toBe('matched');
    expect(finalState.items.get(line1Id)?.matched_document_id).toBe(doc1Id);
    expect(finalState.items.get(line2Id)?.status).toBe('matched');
    expect(finalState.items.get(line2Id)?.matched_document_id).toBe(doc2Id);
  });

  it('enforces worker-only document_request_reminders_due pre-filter, per-org advisory lock, and stale matched filtering on reopened bank lines (#10569)', async () => {
    const dueOrg = await setupOrg('due-org-r10');
    const idleOrg = await setupOrg('idle-org-r10');
    const [dueLine] = await seedBankLines(dueOrg.orgId, dueOrg.legalEntityId, 1);
    const [reopenedLine, openLine] = await seedBankLines(idleOrg.orgId, idleOrg.legalEntityId, 2);

    const dueReq = await rt.execute<{ id: string }>(
      'finance.document_request.create',
      {
        legalEntityId: dueOrg.legalEntityId,
        bankLineIds: [dueLine!],
        recipientName: 'Due Vendor R10',
        channel: 'link',
      },
      { actor: asUser(dueOrg.ownerId), orgId: dueOrg.orgId },
    );
    await admin((c) =>
      c.query(
        `UPDATE ludy_finance.document_request
            SET next_remind_at = pg_catalog.now() - interval '1 hour'
          WHERE org_id = $1 AND id = $2`,
        [dueOrg.orgId, dueReq.id],
      ),
    );

    // 1. ludy_app must NOT be allowed to execute ludy_finance.document_request_reminders_due
    await expect(
      pool.query('SELECT * FROM ludy_finance.document_request_reminders_due($1::uuid, $2::int)', [null, 10]),
    ).rejects.toThrow();

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    const workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });
    const workerDb = createDb(workerPool);
    const workerRt = new Runtime(workerDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
    try {
      // 2. Worker pre-filter returns dueOrg and skips idleOrg
      const dueRows = await workerPool.query<{ org_id: string }>(
        'SELECT org_id FROM ludy_finance.document_request_reminders_due($1::uuid, $2::int)',
        [null, 100],
      );
      const dueOrgIds = dueRows.rows.map((r) => r.org_id);
      expect(dueOrgIds).toContain(dueOrg.orgId);
      expect(dueOrgIds).not.toContain(idleOrg.orgId);

      // 3. Per-org advisory lock: when another connection holds the lock, queue_due_reminders returns { checked: 0, queued: 0 } immediately
      const lockClient = new pg.Client({ connectionString: adminUrl });
      await lockClient.connect();
      try {
        await lockClient.query(
          `SELECT pg_catalog.pg_advisory_lock(pg_catalog.hashtextextended($1, 0))`,
          [`finance.document_request_reminders:${dueOrg.orgId}`],
        );
        const busyResult = await workerRt.execute<{ checked: number; queued: number }>(
          'finance.document_request.queue_due_reminders',
          {},
          { actor: { type: 'system', component: 'test:r10-lock' }, orgId: dueOrg.orgId },
        );
        expect(busyResult).toEqual({ checked: 0, queued: 0 });
      } finally {
        await lockClient.end();
      }

      // 4. sweepFinanceDocumentRequestReminders only invokes Runtime.execute for due orgs (never idleOrg)
      const executedOrgs: string[] = [];
      const origExecute = workerRt.execute.bind(workerRt);
      const trackedRuntime = Object.create(workerRt) as Runtime;
      trackedRuntime.execute = (async (command: string, input: unknown, opts: { actor: unknown; orgId: string }) => {
        if (command === 'finance.document_request.queue_due_reminders') {
          executedOrgs.push(opts.orgId);
        }
        return origExecute(command, input, opts as Parameters<Runtime['execute']>[2]);
      }) as Runtime['execute'];

      const swept = await sweepFinanceDocumentRequestReminders({ runtime: trackedRuntime, workerDb });
      expect(swept.queued).toBeGreaterThanOrEqual(1);
      expect(executedOrgs).toContain(dueOrg.orgId);
      expect(executedOrgs).not.toContain(idleOrg.orgId);
    } finally {
      await workerPool.end();
    }

    // 5. P2: documentRequestByBankLines filters stale matched items when the bank line is reopened (no active voucher)
    const staleReq = await rt.execute<{ id: string }>(
      'finance.document_request.create',
      {
        legalEntityId: idleOrg.legalEntityId,
        bankLineIds: [reopenedLine!, openLine!],
        recipientName: 'Reopened Line Vendor',
        channel: 'link',
      },
      { actor: asUser(idleOrg.ownerId), orgId: idleOrg.orgId },
    );
    await admin((c) =>
      c.query(
        `UPDATE ludy_finance.document_request_item
            SET status = 'matched', resolved_at = pg_catalog.now()
          WHERE org_id = $1 AND request_id = $2 AND bank_line_id = $3`,
        [idleOrg.orgId, staleReq.id, reopenedLine],
      ),
    );
    const byLines = await rt.query<Array<{ bank_line_id: string; item_status: string }>>(
      'finance.document_request.by_bank_lines',
      { bankLineIds: [reopenedLine!, openLine!] },
      { actor: asUser(idleOrg.ownerId), orgId: idleOrg.orgId },
    );
    expect(byLines.some((r) => r.bank_line_id === reopenedLine)).toBe(false);
    expect(byLines.some((r) => r.bank_line_id === openLine && r.item_status === 'pending')).toBe(true);
  });
});
