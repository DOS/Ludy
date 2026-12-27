// SPDX-License-Identifier: AGPL-3.0-only
// Invariant suite: file promotion monotonicity, upload_entity_id immutability, fail-closed unset GUC handling,
// and cross-entity le_scope RLS isolation on ludy_kernel.file (#13193).
// Self-contained under apps/kernel/test/invariant/ (no imports outside invariant fixtures and packages under test).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { contextToken } from './fixtures/context-token.ts';
import {
  createDbClient,
  createDbPool,
  dropTestDatabase,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('file promotion & upload_entity_id invariants on PostgreSQL (#13193)', () => {
  const dbName = `ludy_test_file_promo_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appUrl = '';
  let dbIds: DbIdentifiers | undefined;
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  let orgId = '';
  let owner = '';
  let member = '';
  let memberB = '';
  let defaultEntity = '';
  let entityA = '';
  let entityB = '';

  const WORKER = { type: 'system' as const, component: 'worker' };
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function connectFresh(url: string): Promise<pg.Client> {
    const client = createDbClient({ connectionString: url }, dbIds);
    await client.connect();
    return client;
  }

  async function withFreshAdmin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = await connectFresh(adminUrl);
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  // Opens a brand-new ludy_app connection (never reused from a pool) so session GUCs like
  // ludy.file_promotion_entity_set are guaranteed to be unset (NULL via current_setting(..., true)).
  async function withFreshApp<T>(userId: string, fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = await connectFresh(appUrl);
    try {
      await client.query('BEGIN');
      await client.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgId, contextToken(userId, orgId)]);
      const res = await fn(client);
      await client.query('COMMIT');
      return res;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      await client.end();
    }
  }

  function ingest(
    userId: string,
    bytes: Uint8Array,
    source: 'expense_receipt' | 'social' | 'upload' | 'agreement',
    contentType = 'application/pdf',
    legalEntityId?: string,
  ) {
    const sha = sha256Hex(bytes);
    return rt.execute<{ fileId: string; duplicate: boolean }>(
      'kernel.file.ingest',
      {
        filename: source === 'social' ? 'photo.png' : 'receipt.pdf',
        contentType,
        sizeBytes: bytes.byteLength,
        sha256: sha,
        storageKey: fileKey(orgId, sha),
        generation: `content:${sha}`,
        source,
        ...(legalEntityId ? { legalEntityId } : {}),
      },
      { actor: asMfa(userId), orgId, idempotencyKey: randomUUID() },
    );
  }

  const ingestedEventCount = (fileId: string) =>
    withFreshAdmin(async (c) => {
      const res = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n
         FROM ludy_kernel.outbox_event
         WHERE org_id = $1 AND type = 'kernel.file.ingested' AND payload->>'fileId' = $2`,
        [orgId, fileId],
      );
      return Number(res.rows[0]?.n ?? '0');
    });

  const fileReceivedActivityCount = (fileId: string) =>
    withFreshAdmin(async (c) => {
      const res = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n
         FROM ludy_kernel.activity
         WHERE org_id = $1 AND record_type = 'kernel.file' AND record_id = $2 AND kind = 'file.received'`,
        [orgId, fileId],
      );
      return Number(res.rows[0]?.n ?? '0');
    });

  beforeAll(async () => {
    const root = await connectFresh(ADMIN as string);
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const url = new URL(ADMIN as string);
    url.pathname = `/${dbName}`;
    adminUrl = url.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = dbIds ? dbIds.roleName(username) : username;
      u.password = password;
      return u.toString();
    };
    appUrl = login('ludy_app', 'test-app-pw');

    const register = (target: Db) =>
      new Runtime(target, { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...financeCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
      });

    pool = createDbPool({ connectionString: appUrl, max: 6 }, dbIds);
    db = createDb(pool);
    rt = register(db);
    workerPool = createDbPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 2 }, dbIds);
    workerRt = register(createDb(workerPool));

    owner = await upsertIdentity(db, {
      issuer: 'test',
      subject: `file-promo-owner-${randomUUID()}`,
      email: `file-promo-owner-${randomUUID().slice(0, 8)}@example.com`,
      name: null,
    });
    member = await upsertIdentity(db, {
      issuer: 'test',
      subject: `file-promo-member-${randomUUID()}`,
      email: `file-promo-member-${randomUUID().slice(0, 8)}@example.com`,
      name: null,
    });
    memberB = await upsertIdentity(db, {
      issuer: 'test',
      subject: `file-promo-member-b-${randomUUID()}`,
      email: `file-promo-member-b-${randomUUID().slice(0, 8)}@example.com`,
      name: null,
    });

    orgId = (await createOrg(rt, asMfa(owner), 'File Promotion Invariant Org')).orgId;

    await withFreshAdmin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
        [orgId, member, memberB],
      );
      defaultEntity = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgId],
        )
      ).rows[0]!.id;
      entityA = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
           VALUES ($1, 'Branch A', 'branch', $2)
           RETURNING id`,
          [orgId, owner],
        )
      ).rows[0]!.id;
      entityB = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
           VALUES ($1, 'Branch B', 'branch', $2)
           RETURNING id`,
          [orgId, owner],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by)
         VALUES ($1, $2, 'external_accountant', $3, $4)`,
        [orgId, memberB, entityB, owner],
      );
    });
  });

  afterAll(async () => {
    await pool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    await dropTestDatabase(ADMIN, dbName);
  });

  it('fails closed on fresh connections where ludy.file_promotion_entity_set was never set', async () => {
    for (const [source, mime] of [
      ['expense_receipt', 'application/pdf'],
      ['social', 'image/png'],
    ] as const) {
      const bytes = new TextEncoder().encode(`%PDF-1.4 fresh-conn-${source}-${randomUUID()}`);
      const created = await ingest(member, bytes, source, mime);

      // Verify fresh ludy_app connection has NULL for the promotion GUC and refuses direct promoted_at or upload_entity_id updates.
      await expect(
        withFreshApp(member, async (c) => {
          const guc = await c.query<{ v: string | null }>(
            `SELECT pg_catalog.current_setting('ludy.file_promotion_entity_set', true) AS v`,
          );
          expect(guc.rows[0]?.v).toBeNull();
          await c.query(
            'UPDATE ludy_kernel.file SET promoted_at = pg_catalog.now() WHERE org_id = $1 AND id = $2',
            [orgId, created.fileId],
          );
        }),
      ).rejects.toThrow(/FILE_PROMOTION_IMMUTABLE/);

      await expect(
        withFreshApp(member, async (c) => {
          const guc = await c.query<{ v: string | null }>(
            `SELECT pg_catalog.current_setting('ludy.file_promotion_entity_set', true) AS v`,
          );
          expect(guc.rows[0]?.v).toBeNull();
          await c.query(
            'UPDATE ludy_kernel.file SET upload_entity_id = $2 WHERE org_id = $1 AND id = $3',
            [orgId, entityA, created.fileId],
          );
        }),
      ).rejects.toThrow(/LEGAL_ENTITY_IMMUTABLE/);

      await expect(
        withFreshApp(member, async (c) => {
          const guc = await c.query<{ v: string | null }>(
            `SELECT pg_catalog.current_setting('ludy.file_promotion_entity_set', true) AS v`,
          );
          expect(guc.rows[0]?.v).toBeNull();
          await c.query(
            'UPDATE ludy_kernel.file SET upload_entity_id = $2, promoted_at = pg_catalog.now() WHERE org_id = $1 AND id = $3',
            [orgId, entityA, created.fileId],
          );
        }),
      ).rejects.toThrow(/LEGAL_ENTITY_IMMUTABLE/);

      // Same fail-closed check on a fresh admin/superuser connection (ENABLE ALWAYS TRIGGER).
      await expect(
        withFreshAdmin(async (c) => {
          const guc = await c.query<{ v: string | null }>(
            `SELECT pg_catalog.current_setting('ludy.file_promotion_entity_set', true) AS v`,
          );
          expect(guc.rows[0]?.v).toBeNull();
          await c.query(
            'UPDATE ludy_kernel.file SET promoted_at = pg_catalog.now() WHERE org_id = $1 AND id = $2',
            [orgId, created.fileId],
          );
        }),
      ).rejects.toThrow(/FILE_PROMOTION_IMMUTABLE/);

      await expect(
        withFreshAdmin(async (c) => {
          const guc = await c.query<{ v: string | null }>(
            `SELECT pg_catalog.current_setting('ludy.file_promotion_entity_set', true) AS v`,
          );
          expect(guc.rows[0]?.v).toBeNull();
          await c.query(
            'UPDATE ludy_kernel.file SET upload_entity_id = $2, promoted_at = pg_catalog.now() WHERE org_id = $1 AND id = $3',
            [orgId, entityA, created.fileId],
          );
        }),
      ).rejects.toThrow(/LEGAL_ENTITY_IMMUTABLE/);

      const rowAfter = await withFreshAdmin(async (c) =>
        (
          await c.query<{ upload_entity_id: string | null; promoted_at: Date | null }>(
            'SELECT upload_entity_id, promoted_at FROM ludy_kernel.file WHERE org_id = $1 AND id = $2',
            [orgId, created.fileId],
          )
        ).rows[0],
      );
      expect(rowAfter).toEqual({ upload_entity_id: null, promoted_at: null });
    }

    // Direct INSERT with a pre-set promoted_at is refused even for admin.
    const prePromotedSha = sha256Hex(new TextEncoder().encode(`pre-promoted-${randomUUID()}`));
    await expect(
      withFreshAdmin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.file (org_id, sha256, storage_key, generation, filename, content_type, size_bytes, source, promoted_at)
           VALUES ($1, $2, $3, $4, 'fake.pdf', 'application/pdf', 100, 'expense_receipt', pg_catalog.now())`,
          [orgId, prePromotedSha, fileKey(orgId, prePromotedSha), `content:${prePromotedSha}`],
        ),
      ),
    ).rejects.toThrow(/FILE_PROMOTION_IMMUTABLE/);

    // Non-promotable sources (upload, agreement) cannot set promoted_at even with the GUC enabled.
    const uploadFile = await ingest(member, new TextEncoder().encode(`%PDF-1.4 upload-${randomUUID()}`), 'upload');
    const agreementFile = await ingest(owner, new TextEncoder().encode(`%PDF-1.4 agreement-${randomUUID()}`), 'agreement');
    for (const fileId of [uploadFile.fileId, agreementFile.fileId]) {
      await expect(
        withFreshApp(owner, async (c) => {
          await c.query(`SELECT pg_catalog.set_config('ludy.file_promotion_entity_set', '1', true)`);
          await c.query(
            'UPDATE ludy_kernel.file SET promoted_at = pg_catalog.now() WHERE org_id = $1 AND id = $2',
            [orgId, fileId],
          );
        }),
      ).rejects.toThrow(/FILE_PROMOTION_IMMUTABLE/);
    }
  });

  it('enforces one-time upload_entity_id backfill, entity visibility, and monotonic promoted_at', async () => {
    const hiddenBytes = new TextEncoder().encode(`%PDF-1.4 hidden-entity-${randomUUID()}`);
    const hiddenReceipt = await ingest(member, hiddenBytes, 'expense_receipt');

    // Entity-B-scoped member cannot backfill upload_entity_id to hidden entityA even with the promotion GUC set.
    await expect(
      withFreshApp(memberB, async (c) => {
        await c.query(`SELECT pg_catalog.set_config('ludy.file_promotion_entity_set', '1', true)`);
        await c.query(
          'UPDATE ludy_kernel.file SET upload_entity_id = $2, promoted_at = pg_catalog.now() WHERE org_id = $1 AND id = $3',
          [orgId, entityA, hiddenReceipt.fileId],
        );
      }),
    ).rejects.toThrow(/LEGAL_ENTITY_NOT_ALLOWED/);

    // Legitimate promotion pins upload_entity_id = entityA and promoted_at once.
    const promoBytes = new TextEncoder().encode(`%PDF-1.4 pinned-entity-${randomUUID()}`);
    const receipt = await ingest(member, promoBytes, 'expense_receipt');
    const promoted = await ingest(member, promoBytes, 'upload', 'application/pdf', entityA);
    expect(promoted).toEqual({ fileId: receipt.fileId, duplicate: false });

    // Once set, changing upload_entity_id (to another entity or NULL) fails even with the promotion GUC enabled.
    await expect(
      withFreshAdmin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query(`SELECT pg_catalog.set_config('ludy.file_promotion_entity_set', '1', true)`);
          await c.query('UPDATE ludy_kernel.file SET upload_entity_id = $2 WHERE org_id = $1 AND id = $3', [
            orgId,
            defaultEntity,
            receipt.fileId,
          ]);
          await c.query('COMMIT');
        } catch (err) {
          await c.query('ROLLBACK').catch(() => undefined);
          throw err;
        }
      }),
    ).rejects.toThrow(/LEGAL_ENTITY_IMMUTABLE/);

    await expect(
      withFreshAdmin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query(`SELECT pg_catalog.set_config('ludy.file_promotion_entity_set', '1', true)`);
          await c.query('UPDATE ludy_kernel.file SET upload_entity_id = NULL WHERE org_id = $1 AND id = $2', [
            orgId,
            receipt.fileId,
          ]);
          await c.query('COMMIT');
        } catch (err) {
          await c.query('ROLLBACK').catch(() => undefined);
          throw err;
        }
      }),
    ).rejects.toThrow(/LEGAL_ENTITY_IMMUTABLE/);

    // Clearing or mutating promoted_at fails even with the promotion GUC enabled.
    await expect(
      withFreshAdmin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query(`SELECT pg_catalog.set_config('ludy.file_promotion_entity_set', '1', true)`);
          await c.query('UPDATE ludy_kernel.file SET promoted_at = NULL WHERE org_id = $1 AND id = $2', [
            orgId,
            receipt.fileId,
          ]);
          await c.query('COMMIT');
        } catch (err) {
          await c.query('ROLLBACK').catch(() => undefined);
          throw err;
        }
      }),
    ).rejects.toThrow(/FILE_PROMOTION_IMMUTABLE/);

    await expect(
      withFreshAdmin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query(`SELECT pg_catalog.set_config('ludy.file_promotion_entity_set', '1', true)`);
          await c.query(
            `UPDATE ludy_kernel.file SET promoted_at = promoted_at + interval '1 second' WHERE org_id = $1 AND id = $2`,
            [orgId, receipt.fileId],
          );
          await c.query('COMMIT');
        } catch (err) {
          await c.query('ROLLBACK').catch(() => undefined);
          throw err;
        }
      }),
    ).rejects.toThrow(/FILE_PROMOTION_IMMUTABLE/);
  });

  it('prevents cross-entity double-emission and upload_entity_id hijacking under le_scope RLS', async () => {
    // 1. Public document-request upload promotes an expense_receipt into entityA (upload_entity_id = entityA).
    const publicBytes = new TextEncoder().encode(`%PDF-1.4 le-scope-public-${randomUUID()}`);
    const publicSha = sha256Hex(publicBytes);
    const publicReceipt = await ingest(member, publicBytes, 'expense_receipt');
    expect(await ingestedEventCount(publicReceipt.fileId)).toBe(0);

    const tokenHash = sha256Hex(new TextEncoder().encode(`le-scope-doc-req-${randomUUID()}`));
    const { itemId } = await withFreshAdmin(async (c) => {
      const bankLineId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.bank_line (
             org_id, legal_entity_id, bank_account, import_id, position, value_date, amount, description
           )
           VALUES ($1, $2, '1121', $3, 1, '2026-10-14', '-1500000', 'Transfer branch A')
           RETURNING id`,
          [orgId, entityA, randomUUID()],
        )
      ).rows[0]!.id;
      const reqId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.document_request (
             org_id, legal_entity_id, recipient_name, channel, status, due_date,
             link_token_hash, link_expires_at, link_issued_by, created_by
           )
           VALUES ($1, $2, 'Partner A', 'link', 'sent', '2026-10-30', $3, now() + interval '7 days', $4, $4)
           RETURNING id`,
          [orgId, entityA, tokenHash, owner],
        )
      ).rows[0]!.id;
      const itemId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.document_request_item (org_id, legal_entity_id, request_id, bank_line_id, status)
           VALUES ($1, $2, $3, $4, 'pending')
           RETURNING id`,
          [orgId, entityA, reqId, bankLineId],
        )
      ).rows[0]!.id;
      return { itemId };
    });

    const publicUploadRes = await pool.query<{ res: { status: string; uploadCount: number } }>(
      `SELECT ludy_finance.document_request_public_record_upload($1, $2::uuid, 'hotel.pdf', 'application/pdf', $3::int, $4, $5, $6) AS res`,
      [tokenHash, itemId, publicBytes.byteLength, publicSha, fileKey(orgId, publicSha), `content:${publicSha}`],
    );
    expect(publicUploadRes.rows[0]?.res).toMatchObject({ status: 'ok', uploadCount: 1 });

    await workerRt.execute<{ extractionId: string }>(
      'kernel.extraction.record',
      {
        fileId: publicReceipt.fileId,
        method: 'pdf_text_ai',
        status: 'done',
        result: { kind: 'invoice' },
        checks: [],
        error: null,
        proposal: null,
      },
      { actor: WORKER, orgId, idempotencyKey: randomUUID() },
    );

    // Confirm Entity B sees 0 extraction/activity rows for Entity A's promoted receipt under le_scope.
    const hiddenVisibility = await withFreshApp(memberB, async (c) => {
      const ext = await c.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM ludy_kernel.extraction WHERE org_id = $1 AND file_id = $2',
        [orgId, publicReceipt.fileId],
      );
      const act = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n
         FROM ludy_kernel.activity
         WHERE org_id = $1 AND record_type = 'kernel.file' AND record_id = $2 AND kind = 'file.received'`,
        [orgId, publicReceipt.fileId],
      );
      return { ext: Number(ext.rows[0]?.n ?? '0'), act: Number(act.rows[0]?.n ?? '0') };
    });
    expect(hiddenVisibility).toEqual({ ext: 0, act: 0 });
    expect(await ingestedEventCount(publicReceipt.fileId)).toBe(1);
    expect(await fileReceivedActivityCount(publicReceipt.fileId)).toBe(1);

    // Entity B re-uploading identical bytes as 'upload' (without or with legalEntityId) is a quiet duplicate:
    // zero extra kernel.file.ingested events, zero NULL-entity activity injections, upload_entity_id stays entityA.
    expect(await ingest(memberB, publicBytes, 'upload', 'application/pdf')).toEqual({
      fileId: publicReceipt.fileId,
      duplicate: true,
    });
    expect(await ingest(memberB, publicBytes, 'upload', 'application/pdf', entityB)).toEqual({
      fileId: publicReceipt.fileId,
      duplicate: true,
    });
    expect(await ingestedEventCount(publicReceipt.fileId)).toBe(1);
    expect(await fileReceivedActivityCount(publicReceipt.fileId)).toBe(1);

    const publicFileAfter = await withFreshAdmin(async (c) =>
      (
        await c.query<{ upload_entity_id: string | null }>(
          'SELECT upload_entity_id FROM ludy_kernel.file WHERE org_id = $1 AND id = $2',
          [orgId, publicReceipt.fileId],
        )
      ).rows[0],
    );
    expect(publicFileAfter?.upload_entity_id).toBe(entityA);

    // 2. For both expense_receipt and social files promoted without legalEntityId (upload_entity_id IS NULL)
    // and extracted in defaultEntity (hidden from Entity B under le_scope), Entity B cannot hijack
    // upload_entity_id or clear promoted_at even with ludy.file_promotion_entity_set = '1'.
    for (const [source, mime] of [
      ['expense_receipt', 'application/pdf'],
      ['social', 'image/png'],
    ] as const) {
      const rawBytes = new TextEncoder().encode(`%PDF-1.4 null-entity-promoted-${source}-${randomUUID()}`);
      const initial = await ingest(member, rawBytes, source, mime);
      const firstPromo = await ingest(member, rawBytes, 'upload', mime);
      expect(firstPromo).toEqual({ fileId: initial.fileId, duplicate: false });

      await workerRt.execute<{ extractionId: string }>(
        'kernel.extraction.record',
        {
          fileId: initial.fileId,
          method: 'pdf_text_ai',
          status: 'done',
          result: { kind: 'invoice' },
          checks: [],
          error: null,
          proposal: null,
        },
        { actor: WORKER, orgId, idempotencyKey: randomUUID() },
      );

      const extSeenByB = await withFreshApp(memberB, async (c) =>
        Number(
          (
            await c.query<{ n: string }>(
              'SELECT count(*)::text AS n FROM ludy_kernel.extraction WHERE org_id = $1 AND file_id = $2',
              [orgId, initial.fileId],
            )
          ).rows[0]?.n ?? '0',
        ),
      );
      expect(extSeenByB).toBe(0);

      await expect(
        withFreshApp(memberB, async (c) => {
          await c.query(`SELECT pg_catalog.set_config('ludy.file_promotion_entity_set', '1', true)`);
          await c.query('UPDATE ludy_kernel.file SET upload_entity_id = $2 WHERE org_id = $1 AND id = $3', [
            orgId,
            entityB,
            initial.fileId,
          ]);
        }),
      ).rejects.toThrow(/LEGAL_ENTITY_IMMUTABLE/);

      await expect(
        withFreshApp(memberB, async (c) => {
          await c.query(`SELECT pg_catalog.set_config('ludy.file_promotion_entity_set', '1', true)`);
          await c.query(
            'UPDATE ludy_kernel.file SET upload_entity_id = $2, promoted_at = pg_catalog.now() WHERE org_id = $1 AND id = $3',
            [orgId, entityB, initial.fileId],
          );
        }),
      ).rejects.toThrow(/LEGAL_ENTITY_IMMUTABLE/);

      await expect(
        withFreshApp(memberB, async (c) => {
          await c.query(`SELECT pg_catalog.set_config('ludy.file_promotion_entity_set', '1', true)`);
          await c.query('UPDATE ludy_kernel.file SET promoted_at = NULL WHERE org_id = $1 AND id = $2', [
            orgId,
            initial.fileId,
          ]);
        }),
      ).rejects.toThrow(/FILE_PROMOTION_IMMUTABLE/);

      const rowAfter = await withFreshAdmin(async (c) =>
        (
          await c.query<{ upload_entity_id: string | null; promoted_at: Date | null }>(
            'SELECT upload_entity_id, promoted_at FROM ludy_kernel.file WHERE org_id = $1 AND id = $2',
            [orgId, initial.fileId],
          )
        ).rows[0],
      );
      expect(rowAfter?.upload_entity_id).toBeNull();
      expect(rowAfter?.promoted_at).toBeInstanceOf(Date);
    }
  });
});
