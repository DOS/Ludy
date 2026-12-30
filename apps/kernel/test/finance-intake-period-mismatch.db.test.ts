// SPDX-License-Identifier: AGPL-3.0-only
// Database integration tests for Wave 39-2b period-mismatch detection and finance.intake.move_period (#13902).
// Verifies zero-migration storage inside extracted_preview/warnings jsonb, locked-period refusals on both
// source and target periods, ambiguous/posted/protected refusals, cross-org and legal-entity isolation,
// viewer RBAC refusal, audit_event recording, and warning clearing after move.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { IntakeItemContract, IntakeMovePeriodOutputContract } from '@ludy/kernel-contract';
import type { ExtractClient } from '@ludy/extract-contract';
import { Runtime, type BlobStore } from '@ludy/kernel-runtime';
import {
  PERIOD_MISMATCH_AMBIGUOUS_WARNING,
  PERIOD_MISMATCH_LOCKED_WARNING,
  PERIOD_MISMATCH_WARNING,
  financeCommands,
  financeQueries,
} from '@ludy/mod-finance';
import { createRpcHandler } from '../src/rpc.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function sha256Of(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

suite('finance intake period mismatch & move_period (#13902)', () => {
  const dbName = `ludy_test_intake_pm_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  const identity = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@pm13902.test`,
      name: null,
    });

  async function seedUploadFile(orgId: string, createdBy: string, filename: string, contentType = 'application/xml') {
    const id = randomUUID();
    const bytes = new TextEncoder().encode(`<inv>${id}</inv>`);
    const sha256 = sha256Of(bytes);
    const storageKey = `org/${orgId.toLowerCase()}/${sha256}`;
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.file (
           org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes,
           source, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'upload', $9)`,
        [orgId, id, sha256, storageKey, `content:${sha256}`, filename, contentType, bytes.byteLength, createdBy],
      ),
    );
    return id;
  }

  async function setupOrg() {
    const owner = await identity('owner');
    const created = await createOrg(rt, asUser(owner), `Cong ty PM ${randomUUID().slice(0, 6)}`);
    const { orgId, slug } = created;
    const member = await identity('member');
    const viewer = await identity('viewer');
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'member'), ($1, $3, 'viewer')`,
        [orgId, member, viewer],
      ),
    );
    const defaultEntityId = await admin(async (c) => {
      const r = await c.query<{ id: string }>(
        'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
        [orgId],
      );
      return r.rows[0]?.id as string;
    });
    const secondEntityId = randomUUID();
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, $3, 'branch', $4)",
        [orgId, secondEntityId, 'Chi nhanh 2', owner],
      ),
    );
    return { orgId, slug, owner, member, viewer, defaultEntityId, secondEntityId };
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await root.end().catch(() => undefined);
    }

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw' });

    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    pool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end().catch(() => undefined);
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end().catch(() => undefined);
    }
  });

  it('detects mismatches into extracted_preview/warnings jsonb, blocks clean batch approve, and moves eligible items with audit_event', async () => {
    const { orgId, member, viewer, defaultEntityId } = await setupOrg();
    const otherOrg = await setupOrg();

    const batch = await rt.execute<{ id: string }>(
      'finance.intake.batch_create',
      { label: 'Dot lech ky T11', legalEntityId: defaultEntityId },
      { actor: asUser(member), orgId },
    );

    const fileId = await seedUploadFile(orgId, member, 'hd-thang-10.xml');
    const added = await rt.execute<{ item: IntakeItemContract }>(
      'finance.intake.item_add',
      {
        batchId: batch.id,
        fileId,
        accountingPeriod: '2026-11',
        extractedPreview: {
          kind: 'einvoice_xml',
          issueDate: '2026-10-18',
          sellerTaxCode: '0101234564',
          signatureVerified: true,
        },
      },
      { actor: asUser(member), orgId },
    );

    expect(added.item.warnings).toEqual([PERIOD_MISMATCH_WARNING]);
    expect(added.item.cleanHighConfidence).toBe(false);
    expect(added.item.extractedPreview?.accountingPeriod).toBe('2026-11');
    expect(added.item.extractedPreview?.detectedPeriods).toEqual(['2026-10']);
    expect(added.item.extractedPreview?.mismatchedPeriods).toEqual(['2026-10']);

    // Viewer cannot move period.
    await expect(
      rt.execute(
        'finance.intake.move_period',
        { itemId: added.item.id, targetPeriod: '2026-10' },
        { actor: asUser(viewer), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Cross-org member cannot move item.
    await expect(
      rt.execute(
        'finance.intake.move_period',
        { itemId: added.item.id, targetPeriod: '2026-10' },
        { actor: asUser(otherOrg.owner), orgId: otherOrg.orgId },
      ),
    ).rejects.toMatchObject({ code: 'INTAKE_ITEM_NOT_FOUND' });

    // Same-period move refused.
    await expect(
      rt.execute(
        'finance.intake.move_period',
        { itemId: added.item.id, targetPeriod: '2026-11' },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'SAME_PERIOD' });

    // Clean batch approve must reject explicitly requested mismatched item.
    await expect(
      rt.execute(
        'finance.intake.approve_batch',
        { batchId: batch.id, itemIds: [added.item.id] },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'INTAKE_ITEM_NOT_CLEAN' });

    // Moving to a different wrong open period (2026-11 -> 2026-12) or round-tripping back to 2026-11
    // must NOT launder the mismatch warning or mark the item cleanHighConfidence.
    const wrongTarget = await rt.execute<IntakeMovePeriodOutputContract>(
      'finance.intake.move_period',
      { itemId: added.item.id, targetPeriod: '2026-12' },
      { actor: asUser(member), orgId },
    );
    expect(wrongTarget.fromPeriod).toBe('2026-11');
    expect(wrongTarget.toPeriod).toBe('2026-12');
    expect(wrongTarget.clearedWarnings).toEqual([]);
    expect(wrongTarget.item.warnings).toEqual([PERIOD_MISMATCH_WARNING]);
    expect(wrongTarget.item.cleanHighConfidence).toBe(false);
    expect(wrongTarget.item.extractedPreview?.mismatchedPeriods).toEqual(['2026-10']);

    const roundTrip = await rt.execute<IntakeMovePeriodOutputContract>(
      'finance.intake.move_period',
      { itemId: added.item.id, targetPeriod: '2026-11' },
      { actor: asUser(member), orgId },
    );
    expect(roundTrip.clearedWarnings).toEqual([]);
    expect(roundTrip.item.warnings).toEqual([PERIOD_MISMATCH_WARNING]);
    expect(roundTrip.item.cleanHighConfidence).toBe(false);

    // Valid move clears mismatch warnings, preserves issueDate, restores cleanHighConfidence, and writes audit_event.
    const moved = await rt.execute<IntakeMovePeriodOutputContract>(
      'finance.intake.move_period',
      { itemId: added.item.id, targetPeriod: '2026-10', reason: 'Chuyen dung thang phat sinh hoa don' },
      { actor: asUser(member), orgId },
    );

    expect(moved.fromPeriod).toBe('2026-11');
    expect(moved.toPeriod).toBe('2026-10');
    expect(moved.clearedWarnings).toEqual([PERIOD_MISMATCH_WARNING]);
    expect(moved.item.warnings).toEqual([]);
    expect(moved.item.cleanHighConfidence).toBe(true);
    expect(moved.item.extractedPreview?.issueDate).toBe('2026-10-18');
    expect(moved.item.extractedPreview?.accountingPeriod).toBe('2026-10');
    expect(moved.item.extractedPreview?.detectedPeriods).toEqual(['2026-10']);
    expect(moved.item.extractedPreview?.mismatchedPeriods).toEqual([]);

    const auditRows = await admin(async (c) => {
      const r = await c.query<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command = 'finance.intake.move_period' AND outcome = 'ok'
         ORDER BY occurred_at DESC, id DESC`,
        [orgId],
      );
      return r.rows;
    });
    expect(auditRows).toHaveLength(3);
    expect(auditRows[0]?.detail).toMatchObject({
      action: 'move_period',
      item_id: added.item.id,
      from_period: '2026-11',
      to_period: '2026-10',
      cleared_warnings: [PERIOD_MISMATCH_WARNING],
    });
  });

  it('isolates period locks per legal entity and refuses locked source/target, ambiguous, posted, and protected items', async () => {
    const { orgId, member, defaultEntityId, secondEntityId, owner } = await setupOrg();

    // Lock default entity through 2026-09-30 and lock second entity through 2026-11-30.
    // The second entity lock must not block open-period moves in the default entity.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.period_lock (org_id, legal_entity_id, locked_from, locked_through, updated_by)
         VALUES
           ($1, $2, '2026-09-01', '2026-09-30', $4),
           ($1, $3, '2026-09-01', '2026-11-30', $4)
         ON CONFLICT (org_id, legal_entity_id) DO UPDATE SET locked_through = EXCLUDED.locked_through, updated_by = $4`,
        [orgId, defaultEntityId, secondEntityId, owner],
      ),
    );

    const batch = await rt.execute<{ id: string }>(
      'finance.intake.batch_create',
      { label: 'Dot khoa so', legalEntityId: defaultEntityId },
      { actor: asUser(member), orgId },
    );

    // 1. Locked target period tagged period_mismatch_locked and refused on move.
    const lockedTargetFile = await seedUploadFile(orgId, member, 'target-locked.xml');
    const lockedTarget = await rt.execute<{ item: IntakeItemContract }>(
      'finance.intake.item_add',
      {
        batchId: batch.id,
        fileId: lockedTargetFile,
        accountingPeriod: '2026-10',
        extractedPreview: { kind: 'einvoice_xml', issueDate: '2026-09-15', sellerTaxCode: '0101234564' },
      },
      { actor: asUser(member), orgId },
    );
    expect(lockedTarget.item.warnings).toEqual([PERIOD_MISMATCH_LOCKED_WARNING]);
    await expect(
      rt.execute(
        'finance.intake.move_period',
        { itemId: lockedTarget.item.id, targetPeriod: '2026-09' },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'PERIOD_LOCKED', details: { side: 'target' } });

    // 2. Locked source period refused on move to open month.
    const lockedSourceFile = await seedUploadFile(orgId, member, 'source-locked.xml');
    const lockedSource = await rt.execute<{ item: IntakeItemContract }>(
      'finance.intake.item_add',
      {
        batchId: batch.id,
        fileId: lockedSourceFile,
        accountingPeriod: '2026-09',
        extractedPreview: { kind: 'einvoice_xml', issueDate: '2026-10-15', sellerTaxCode: '0101234564' },
      },
      { actor: asUser(member), orgId },
    );
    expect(lockedSource.item.warnings).toEqual([PERIOD_MISMATCH_LOCKED_WARNING]);
    await expect(
      rt.execute(
        'finance.intake.move_period',
        { itemId: lockedSource.item.id, targetPeriod: '2026-10' },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'PERIOD_LOCKED', details: { side: 'source' } });

    // 3. Ambiguous multi-period item refused.
    const ambiguousFile = await seedUploadFile(orgId, member, 'multi-period.csv', 'text/csv');
    const ambiguous = await rt.execute<{ item: IntakeItemContract }>(
      'finance.intake.item_add',
      {
        batchId: batch.id,
        fileId: ambiguousFile,
        accountingPeriod: '2026-12',
        extractedPreview: { kind: 'bank_statement', detectedPeriods: ['2026-10', '2026-11'] },
      },
      { actor: asUser(member), orgId },
    );
    expect(ambiguous.item.warnings).toEqual([PERIOD_MISMATCH_AMBIGUOUS_WARNING]);
    await expect(
      rt.execute(
        'finance.intake.move_period',
        { itemId: ambiguous.item.id, targetPeriod: '2026-10' },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'PERIOD_MISMATCH_AMBIGUOUS' });

    // 4. Approved/posted item refused.
    const approvedFile = await seedUploadFile(orgId, member, 'approved.xml');
    const approvedAdded = await rt.execute<{ item: IntakeItemContract }>(
      'finance.intake.item_add',
      {
        batchId: batch.id,
        fileId: approvedFile,
        accountingPeriod: '2026-10',
        extractedPreview: { kind: 'einvoice_xml', issueDate: '2026-10-05', sellerTaxCode: '0101234564', signatureVerified: true },
      },
      { actor: asUser(member), orgId },
    );
    await rt.execute(
      'finance.intake.approve_batch',
      { batchId: batch.id, itemIds: [approvedAdded.item.id] },
      { actor: asUser(member), orgId },
    );
    await expect(
      rt.execute(
        'finance.intake.move_period',
        { itemId: approvedAdded.item.id, targetPeriod: '2026-11' },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'INTAKE_ITEM_ALREADY_POSTED' });

    // 5. Approved/posted item cannot be reclassified back to classified to bypass move_period guard.
    await expect(
      rt.execute(
        'finance.intake.reclassify',
        { itemId: approvedAdded.item.id, targetKind: 'purchase_invoice' },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    // 6. Failed/protected item refused.
    await admin((c) =>
      c.query(`UPDATE ludy_finance.intake_item SET status = 'failed' WHERE org_id = $1 AND id = $2`, [
        orgId,
        approvedAdded.item.id,
      ]),
    );
    await expect(
      rt.execute(
        'finance.intake.move_period',
        { itemId: approvedAdded.item.id, targetPeriod: '2026-11' },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'INTAKE_ITEM_PROTECTED' });

    // 7. Second entity lock (2026-11-30) does not leak into default entity open-period moves (2026-11 -> 2026-10).
    const defaultOpenFile = await seedUploadFile(orgId, member, 'default-open.xml');
    const defaultOpen = await rt.execute<{ item: IntakeItemContract }>(
      'finance.intake.item_add',
      {
        batchId: batch.id,
        fileId: defaultOpenFile,
        accountingPeriod: '2026-11',
        extractedPreview: { kind: 'einvoice_xml', issueDate: '2026-10-12', sellerTaxCode: '0101234564' },
      },
      { actor: asUser(member), orgId },
    );
    expect(defaultOpen.item.warnings).toEqual([PERIOD_MISMATCH_WARNING]);
    const movedDefault = await rt.execute<IntakeMovePeriodOutputContract>(
      'finance.intake.move_period',
      { itemId: defaultOpen.item.id, targetPeriod: '2026-10' },
      { actor: asUser(member), orgId },
    );
    expect(movedDefault.toPeriod).toBe('2026-10');
    expect(movedDefault.clearedWarnings).toEqual([PERIOD_MISMATCH_WARNING]);

    // 7. Client-supplied mismatchedPeriods without accountingPeriod is stripped so UI and server never desync.
    const spoofedFile = await seedUploadFile(orgId, member, 'spoofed.xml');
    const spoofed = await rt.execute<{ item: IntakeItemContract }>(
      'finance.intake.item_add',
      {
        batchId: batch.id,
        fileId: spoofedFile,
        extractedPreview: {
          kind: 'einvoice_xml',
          sellerTaxCode: '0101234564',
          mismatchedPeriods: ['2026-08'],
        },
      },
      { actor: asUser(member), orgId },
    );
    expect(spoofed.item.warnings).toEqual([]);
    expect(spoofed.item.extractedPreview?.mismatchedPeriods).toBeUndefined();
  });

  it('extracts issueDate server-side via RPC itemAdd when uploading XML with a neutral filename', async () => {
    const { orgId, slug, member, defaultEntityId } = await setupOrg();
    const batch = await rt.execute<{ id: string }>(
      'finance.intake.batch_create',
      { label: 'Dot RPC extract', legalEntityId: defaultEntityId },
      { actor: asUser(member), orgId },
    );

    const fileId = randomUUID();
    const xmlBytes = new TextEncoder().encode('<HDon><TTChung><NLap>2026-10-18</NLap></TTChung></HDon>');
    const sha256 = sha256Of(xmlBytes);
    const storageKey = `org/${orgId.toLowerCase()}/${sha256}`;
    const generation = `content:${sha256}`;
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.file (
           org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes,
           source, created_by
         ) VALUES ($1, $2, $3, $4, $5, 'invoice-123.xml', 'application/xml', $6, 'upload', $7)`,
        [orgId, fileId, sha256, storageKey, generation, xmlBytes.byteLength, member],
      ),
    );

    const memoryStore: BlobStore = {
      put: async () => generation,
      get: async (key) => {
        if (key !== storageKey) throw new Error('unexpected blob key');
        return xmlBytes;
      },
      delete: async () => undefined,
    };
    const mockExtract: ExtractClient = {
      extract: (async () => ({
        ok: true,
        kind: 'einvoice_xml',
        invoice: {
          source: 'einvoice_xml',
          invoiceType: '1',
          template: '1',
          series: 'C26TAA',
          number: '0000123',
          issueDate: '2026-10-18',
          currency: 'VND',
          exchangeRate: null,
          paymentMethod: 'TM/CK',
          seller: { name: 'NCC Test', taxCode: '0101234564', address: null, email: null, phone: null },
          buyer: { name: 'Mua Test', taxCode: '0101234561', address: null, email: null, phone: null },
          lines: [],
          taxBreakdown: [],
          subtotal: '1000000',
          vatTotal: '100000',
          total: '1100000',
          totalInWords: null,
          taxAuthorityCode: null,
          hasSignature: true,
          signature: {
            status: 'verified',
            reason: null,
            signer: 'NCC Test',
            issuer: 'CA Test',
            signedAt: '2026-10-18T10:00:00+07:00',
          },
        },
      })) as ExtractClient['extract'],
    };

    const rpc = createRpcHandler(
      rt,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      null,
      undefined,
      null,
      memoryStore,
      mockExtract,
    );

    const res = await rpc.handle(
      new Request('https://api.ludy-test.example/api/rpc/financeIntake/itemAdd', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          json: {
            batchId: batch.id,
            fileId,
            accountingPeriod: '2026-11',
          },
        }),
      }),
      {
        prefix: '/api/rpc',
        context: {
          user: {
            userId: member,
            email: 'member@pm13902.test',
            name: null,
            aal: 'aal2',
            sessionId: randomUUID(),
            mfaAt: Math.floor(Date.now() / 1000),
          },
          orgSlug: slug,
        },
      },
    );
    expect(res.matched).toBe(true);
    expect(res.response?.status).toBe(200);
    const body = (await res.response?.json()) as {
      json: { item: IntakeItemContract };
    };
    expect(body.json.item.extractedPreview?.issueDate).toBe('2026-10-18');
    expect(body.json.item.extractedPreview?.signatureVerified).toBe(true);
    expect(body.json.item.extractedPreview?.mismatchedPeriods).toEqual(['2026-10']);
    expect(body.json.item.warnings).toEqual([PERIOD_MISMATCH_WARNING]);

    // Unsigned/unverified XML must keep invalid_xml_signature warning and never become cleanHighConfidence.
    const unsignedFileId = randomUUID();
    const unsignedBytes = new TextEncoder().encode('<HDon><TTChung><NLap>2026-11-05</NLap></TTChung></HDon>');
    const unsignedSha = sha256Of(unsignedBytes);
    const unsignedKey = `org/${orgId.toLowerCase()}/${unsignedSha}`;
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.file (
           org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes,
           source, created_by
         ) VALUES ($1, $2, $3, $4, $5, 'unsigned-123.xml', 'application/xml', $6, 'upload', $7)`,
        [orgId, unsignedFileId, unsignedSha, unsignedKey, `content:${unsignedSha}`, unsignedBytes.byteLength, member],
      ),
    );
    const rpcUnsigned = createRpcHandler(
      rt,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      null,
      undefined,
      null,
      {
        put: async () => `content:${unsignedSha}`,
        get: async () => unsignedBytes,
        delete: async () => undefined,
      },
      {
        extract: (async () => ({
          ok: true,
          kind: 'einvoice_xml',
          invoice: {
            source: 'einvoice_xml',
            invoiceType: '1',
            template: '1',
            series: 'C26TAA',
            number: '0000124',
            issueDate: '2026-11-05',
            currency: 'VND',
            exchangeRate: null,
            paymentMethod: 'TM/CK',
            seller: { name: 'NCC Test', taxCode: '0101234564', address: null, email: null, phone: null },
            buyer: { name: 'Mua Test', taxCode: '0101234561', address: null, email: null, phone: null },
            lines: [],
            taxBreakdown: [],
            subtotal: '1000000',
            vatTotal: '100000',
            total: '1100000',
            totalInWords: null,
            taxAuthorityCode: null,
            hasSignature: false,
          },
        })) as ExtractClient['extract'],
      },
    );
    const unsignedRes = await rpcUnsigned.handle(
      new Request('https://api.ludy-test.example/api/rpc/financeIntake/itemAdd', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ json: { batchId: batch.id, fileId: unsignedFileId, accountingPeriod: '2026-11' } }),
      }),
      {
        prefix: '/api/rpc',
        context: {
          user: { userId: member, email: 'member@pm13902.test', name: null, aal: 'aal2', sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) },
          orgSlug: slug,
        },
      },
    );
    expect(unsignedRes.response?.status).toBe(200);
    const unsignedBody = (await unsignedRes.response?.json()) as { json: { item: IntakeItemContract } };
    expect(unsignedBody.json.item.extractedPreview?.signatureVerified).toBe(false);
    expect(unsignedBody.json.item.warnings).toContain('invalid_xml_signature');
    expect(unsignedBody.json.item.cleanHighConfidence).toBe(false);

    // Generic Date+Amount spreadsheet without accountNumber or balance must parse non-canonical dates
    // (time, dashes, single-digit day, Excel serial) AND let a learned Tier 1.5 cash_voucher rule win.
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_finance.intake_classification_rule (
           org_id, id, legal_entity_id, match_kind, match_text, target_kind, direction, confirmed_by
         ) VALUES ($1, $2, $3, 'filename_keyword', 'chi-tieu', 'cash_voucher', NULL, $4)`,
        [orgId, randomUUID(), defaultEntityId, member],
      ),
    );
    const sheetFileId = randomUUID();
    const sheetBytes = new TextEncoder().encode('Ngay,So tien\n05/10/2026 14:22:11,100000\n');
    const sheetSha = sha256Of(sheetBytes);
    const sheetKey = `org/${orgId.toLowerCase()}/${sheetSha}`;
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.file (
           org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes,
           source, created_by
         ) VALUES ($1, $2, $3, $4, $5, 'chi-tieu-van-phong.csv', 'text/csv', $6, 'upload', $7)`,
        [orgId, sheetFileId, sheetSha, sheetKey, `content:${sheetSha}`, sheetBytes.byteLength, member],
      ),
    );
    const rpcSheet = createRpcHandler(
      rt,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      null,
      undefined,
      null,
      {
        put: async () => `content:${sheetSha}`,
        get: async () => sheetBytes,
        delete: async () => undefined,
      },
      {
        extract: (async () => ({
          ok: true,
          kind: 'bank_statement',
          statement: {
            recognized: true,
            accountNumber: null,
            tooMany: false,
            rows: [
              { rowNo: 2, date: '05/10/2026 14:22:11', description: 'A', reference: '', counterpartyAccount: '', moneyIn: null, moneyOut: { kind: 'number', value: '100' }, balance: null },
              { rowNo: 3, date: '05-10-2026', description: 'B', reference: '', counterpartyAccount: '', moneyIn: null, moneyOut: { kind: 'number', value: '200' }, balance: null },
              { rowNo: 4, date: '5/10/2026', description: 'C', reference: '', counterpartyAccount: '', moneyIn: null, moneyOut: { kind: 'number', value: '300' }, balance: null },
              { rowNo: 5, date: '46313', description: 'D', reference: '', counterpartyAccount: '', moneyIn: null, moneyOut: { kind: 'number', value: '400' }, balance: null },
            ],
            skipped: [],
            skippedCount: 0,
          },
        })) as ExtractClient['extract'],
      },
    );
    const sheetRes = await rpcSheet.handle(
      new Request('https://api.ludy-test.example/api/rpc/financeIntake/itemAdd', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ json: { batchId: batch.id, fileId: sheetFileId, accountingPeriod: '2026-11' } }),
      }),
      {
        prefix: '/api/rpc',
        context: {
          user: { userId: member, email: 'member@pm13902.test', name: null, aal: 'aal2', sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) },
          orgSlug: slug,
        },
      },
    );
    expect(sheetRes.response?.status).toBe(200);
    const sheetBody = (await sheetRes.response?.json()) as { json: { item: IntakeItemContract } };
    expect(sheetBody.json.item.targetKind).toBe('cash_voucher');
    expect(sheetBody.json.item.classifierTier).toBe('tier1_5_memory');
    expect(sheetBody.json.item.extractedPreview?.detectedPeriods).toEqual(['2026-10']);
    expect(sheetBody.json.item.warnings).toEqual([PERIOD_MISMATCH_WARNING]);
  });
});
