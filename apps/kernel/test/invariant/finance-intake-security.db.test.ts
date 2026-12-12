// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for Audit #8165 Section C (#8276):
//   1. Intake file attachment scope, 404 parity on restricted HR/eSign files, creator/entity/integrity gates,
//      and fail-closed handling of legacy poisoned intake items on batch_get, approve_batch, and reclassify.
//   2. finance.intake.item_apply_ai single-use server authorization gate, deterministic (targetKind, direction)
//      and reason validation, kill-switch enforcement inside the transaction, ownership check, and pending-only guard.
//   3. Owner/admin-only protection on org-wide intake_classification_rule creation, overwrite, and deletion,
//      while regular members can still upload, reclassify individual items without teachRule, and approve clean items.
// Keep this directory self-contained: import only package/app code under test and ./fixtures/.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries, withIntakeAiApplyAuth } from '@ludy/mod-finance';
import type {
  FinanceWorkbenchSummary,
  IntakeBatchDetailContract,
  IntakeItemContract,
  IntakeRuleContract,
} from '@ludy/kernel-contract';
import { createRpcHandler } from '../../src/rpc.ts';
import {
  createDbClient,
  createDbPool,
  resolveDbIdentifiers,
  setActiveRolePasswords,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function sha256Of(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

suite('finance intake security invariants (#8276)', () => {
  const dbName = `ludy_test_intake_sec_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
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
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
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
      email: `${name}-${randomUUID().slice(0, 8)}@inv8276.test`,
      name: null,
    });

  async function seedFile(
    orgId: string,
    bytes: Uint8Array,
    contentType: string,
    filename: string,
    options?: {
      source?: string;
      createdBy?: string | null;
      uploadEntityId?: string | null;
      originalDeletedAt?: Date | null;
    },
  ): Promise<{ id: string; sha256: string; storageKey: string; generation: string }> {
    const id = randomUUID();
    const sha256 = sha256Of(bytes);
    const storageKey = `org/${orgId.toLowerCase()}/${sha256}`;
    const generation = `content:${sha256}`;
    const source = options?.source ?? 'upload';
    const createdBy = options && 'createdBy' in options ? options.createdBy : null;
    const uploadEntityId = options?.uploadEntityId ?? null;
    const originalDeletedAt = options?.originalDeletedAt ?? null;
    const sizeBytes = bytes.byteLength;
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.file (
           org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes,
           source, created_by, upload_entity_id, original_deleted_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          orgId,
          id,
          sha256,
          storageKey,
          generation,
          filename,
          contentType,
          sizeBytes,
          source,
          createdBy,
          uploadEntityId,
          originalDeletedAt,
        ],
      ),
    );
    return { id, sha256, storageKey, generation };
  }

  async function setupOrg() {
    const owner = await identity('owner');
    const created = await createOrg(rt, asUser(owner), `Công ty Intake ${randomUUID().slice(0, 6)}`);
    const { orgId, slug } = created;
    const adminUser = await identity('admin');
    const member = await identity('member');
    const otherMember = await identity('other-member');
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member')`,
        [orgId, adminUser, member, otherMember],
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
        [orgId, secondEntityId, 'Chi nhánh phụ', owner],
      ),
    );
    return { orgId, slug, owner, adminUser, member, otherMember, defaultEntityId, secondEntityId };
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw' }, dbIds);

    const app = new URL(adminUrl);
    app.username = dbIds.roleName('ludy_app');
    app.password = 'test-app-pw';
    pool = createDbPool({ connectionString: app.toString(), max: 4 }, dbIds);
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

  it('refuses restricted HR/eSign files (404 parity), non-upload sources, cross-creator/entity/tampered uploads, and hides legacy poisoned items', async () => {
    const { orgId, owner, member, otherMember, defaultEntityId, secondEntityId } = await setupOrg();

    const batch = await rt.execute<{ id: string }>(
      'finance.intake.batch_create',
      { label: 'Đợt bảo mật T12', legalEntityId: defaultEntityId },
      { actor: asUser(member), orgId },
    );

    const hrSourceFile = await seedFile(
      orgId,
      new TextEncoder().encode('%PDF-1.7\nHR-CONTRACT-SOURCE\n'),
      'application/pdf',
      'hdld-source.pdf',
      { source: 'sign_document', createdBy: owner },
    );
    const hrSealedFile = await seedFile(
      orgId,
      new TextEncoder().encode('%PDF-1.7\nHR-CONTRACT-SEALED\n'),
      'application/pdf',
      'hdld-sealed.pdf',
      { source: 'sign_sealed', createdBy: null },
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_sign.envelope (
           org_id, id, title, status, routing_mode, source_kind, source_id,
           source_file_id, source_storage_key, source_generation, source_sha256,
           sealed_file_id, sealed_storage_key, sealed_generation, sealed_sha256,
           inspect_status, created_by
         ) VALUES (
           $1::uuid, $2::uuid, 'HĐLĐ bảo mật', 'completed', 'parallel', 'hr_contract', $3::uuid,
           $4::uuid, $5, $6, $7,
           $8::uuid, $9, $10, $11,
           'passed', $12::uuid
         )`,
        [
          orgId,
          randomUUID(),
          randomUUID(),
          hrSourceFile.id,
          hrSourceFile.storageKey,
          hrSourceFile.generation,
          hrSourceFile.sha256,
          hrSealedFile.id,
          hrSealedFile.storageKey,
          hrSealedFile.generation,
          hrSealedFile.sha256,
          owner,
        ],
      ),
    );

    const emailFile = await seedFile(
      orgId,
      new TextEncoder().encode('%PDF-1.7\nEMAIL-ATTACHMENT\n'),
      'application/pdf',
      'email-inv.pdf',
      { source: 'email', createdBy: member },
    );
    const otherUserUpload = await seedFile(
      orgId,
      new TextEncoder().encode('%PDF-1.7\nOTHER-USER-UPLOAD\n'),
      'application/pdf',
      'other-member.pdf',
      { source: 'upload', createdBy: otherMember, uploadEntityId: defaultEntityId },
    );
    const unattributedUpload = await seedFile(
      orgId,
      new TextEncoder().encode('%PDF-1.7\nUNATTRIBUTED-UPLOAD\n'),
      'application/pdf',
      'unattributed.pdf',
      { source: 'upload', createdBy: null },
    );
    const otherEntityUpload = await seedFile(
      orgId,
      new TextEncoder().encode('%PDF-1.7\nOTHER-ENTITY-UPLOAD\n'),
      'application/pdf',
      'branch-only.pdf',
      { source: 'upload', createdBy: member, uploadEntityId: secondEntityId },
    );
    const deletedOriginal = await seedFile(
      orgId,
      new TextEncoder().encode('%PDF-1.7\nDELETED-ORIGINAL\n'),
      'application/pdf',
      'deleted.pdf',
      { source: 'upload', createdBy: member, originalDeletedAt: new Date() },
    );

    // 1. Restricted HR/eSign files: member receives exact 404 NOT_FOUND parity (never leaks existence).
    await expect(
      rt.execute(
        'finance.intake.item_add',
        { batchId: batch.id, fileId: hrSourceFile.id },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    await expect(
      rt.execute(
        'finance.intake.item_add',
        { batchId: batch.id, fileId: hrSealedFile.id },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    // Even owner (who passes can_read_sign_file) cannot attach non-upload eSign or email files (403 FORBIDDEN).
    await expect(
      rt.execute(
        'finance.intake.item_add',
        { batchId: batch.id, fileId: hrSourceFile.id },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      rt.execute(
        'finance.intake.item_add',
        { batchId: batch.id, fileId: emailFile.id },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 2. Cross-creator, unattributed, cross-entity, and deleted-original uploads are all rejected.
    await expect(
      rt.execute(
        'finance.intake.item_add',
        { batchId: batch.id, fileId: otherUserUpload.id },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      rt.execute(
        'finance.intake.item_add',
        { batchId: batch.id, fileId: unattributedUpload.id },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      rt.execute(
        'finance.intake.item_add',
        { batchId: batch.id, fileId: otherEntityUpload.id },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      rt.execute(
        'finance.intake.item_add',
        { batchId: batch.id, fileId: deletedOriginal.id },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FILE_ORIGINAL_DELETED', status: 409 });

    // 3. Seed legacy poisoned intake_item rows directly via admin SQL and verify fail-closed behavior.
    const poisonedHrItemId = randomUUID();
    const poisonedCrossCreatorItemId = randomUUID();
    const poisonedOtherEntityItemId = randomUUID();
    await admin(async (c) => {
      for (const row of [
        { id: poisonedHrItemId, fileId: hrSealedFile.id, filename: 'hdld-sealed.pdf' },
        { id: poisonedCrossCreatorItemId, fileId: otherUserUpload.id, filename: 'other-member.pdf' },
        { id: poisonedOtherEntityItemId, fileId: otherEntityUpload.id, filename: 'branch-only.pdf' },
      ]) {
        await c.query(
          `INSERT INTO ludy_finance.intake_item (
             org_id, id, legal_entity_id, batch_id, file_id, filename, content_type,
             status, target_kind, direction, confidence_tier, classifier_tier, reason, warnings, created_by
           ) VALUES (
             $1, $2, $3, $4, $5, $6, 'application/pdf',
             'classified', 'purchase_invoice', 'purchase', 'high', 'tier1_deterministic', 'Legacy', '[]'::jsonb, $7
           )`,
          [orgId, row.id, defaultEntityId, batch.id, row.fileId, row.filename, member],
        );
      }
    });

    const detail = await rt.query<IntakeBatchDetailContract>(
      'finance.intake.batch_get',
      { batchId: batch.id },
      { actor: asUser(member), orgId },
    );
    expect(detail.items).toHaveLength(0);
    expect(detail.cleanHighCount).toBe(0);

    // Workbench pending counts exclude legacy poisoned intake items too.
    const workbench = await rt.query<FinanceWorkbenchSummary>(
      'finance.workbench.summary',
      { legalEntityId: defaultEntityId },
      { actor: asUser(member), orgId },
    );
    expect(workbench.pendingPurchaseCount).toBe(0);
    expect(workbench.pendingSaleCount).toBe(0);

    // Explicit approval of poisoned item fails closed (404).
    await expect(
      rt.execute(
        'finance.intake.approve_batch',
        { batchId: batch.id, itemIds: [poisonedHrItemId] },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'INTAKE_ITEM_NOT_FOUND', status: 404 });

    // Auto-approval skips poisoned rows completely.
    const autoApprove = await rt.execute<{ approvedIds: string[]; batchCompleted: boolean }>(
      'finance.intake.approve_batch',
      { batchId: batch.id },
      { actor: asUser(member), orgId },
    );
    expect(autoApprove.approvedIds).toEqual([]);
    expect(autoApprove.batchCompleted).toBe(false);

    // Reclassify on poisoned items fails closed with 404 parity on restricted HR file and 403 on cross-creator.
    await expect(
      rt.execute(
        'finance.intake.reclassify',
        { itemId: poisonedHrItemId, targetKind: 'supporting_doc' },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });

    await expect(
      rt.execute(
        'finance.intake.reclassify',
        { itemId: poisonedCrossCreatorItemId, targetKind: 'supporting_doc' },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
  });

  it('blocks direct/tampered/replayed item_apply_ai calls, enforces kill switch & deterministic checks, and succeeds through RPC with AI on or off', async () => {
    const { orgId, slug, owner, member, otherMember, defaultEntityId } = await setupOrg();

    const batch = await rt.execute<{ id: string }>(
      'finance.intake.batch_create',
      { label: 'Đợt AI Gate', legalEntityId: defaultEntityId },
      { actor: asUser(member), orgId },
    );

    const ambiguousFile = await seedFile(
      orgId,
      new TextEncoder().encode('%PDF-1.7\nAMBIGUOUS-SCAN-001\n'),
      'application/pdf',
      'scan-001.pdf',
      { source: 'upload', createdBy: member, uploadEntityId: defaultEntityId },
    );
    const added = await rt.execute<{ item: IntakeItemContract; needsAiTier2: boolean }>(
      'finance.intake.item_add',
      { batchId: batch.id, fileId: ambiguousFile.id, extractedSnippet: 'Biên nhận nội bộ' },
      { actor: asUser(member), orgId },
    );
    expect(added.needsAiTier2).toBe(true);
    expect(added.item.status).toBe('pending');
    expect(added.item.targetKind).toBe('unknown');

    // 1. Direct call without server AI capability grant fails closed for both member and owner.
    await expect(
      rt.execute(
        'finance.intake.item_apply_ai',
        {
          itemId: added.item.id,
          targetKind: 'cash_voucher',
          direction: null,
          confidenceTier: 'high',
          reason: 'Forged direct call',
        },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      rt.execute(
        'finance.intake.item_apply_ai',
        {
          itemId: added.item.id,
          targetKind: 'cash_voucher',
          direction: null,
          confidenceTier: 'high',
          reason: 'Owner direct call still blocked',
        },
        { actor: asUser(owner), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 2. Grant parameter tampering (mismatched targetKind or userId) is rejected.
    await expect(
      withIntakeAiApplyAuth(
        {
          orgId,
          userId: member,
          itemId: added.item.id,
          targetKind: 'supporting_doc',
          direction: null,
          confidenceTier: 'medium',
          reason: 'Chứng từ hỗ trợ',
        },
        () =>
          rt.execute(
            'finance.intake.item_apply_ai',
            {
              itemId: added.item.id,
              targetKind: 'cash_voucher',
              direction: null,
              confidenceTier: 'medium',
              reason: 'Chứng từ hỗ trợ',
            },
            { actor: asUser(member), orgId },
          ),
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 3. Deterministic validation rejects mismatched (targetKind, direction) and control chars in reason.
    await expect(
      withIntakeAiApplyAuth(
        {
          orgId,
          userId: member,
          itemId: added.item.id,
          targetKind: 'purchase_invoice',
          direction: 'sale',
          confidenceTier: 'high',
          reason: 'Sai chiều chứng từ',
        },
        () =>
          rt.execute(
            'finance.intake.item_apply_ai',
            {
              itemId: added.item.id,
              targetKind: 'purchase_invoice',
              direction: 'sale',
              confidenceTier: 'high',
              reason: 'Sai chiều chứng từ',
            },
            { actor: asUser(member), orgId },
          ),
      ),
    ).rejects.toMatchObject({ code: 'INVALID', status: 422 });

    await expect(
      withIntakeAiApplyAuth(
        {
          orgId,
          userId: member,
          itemId: added.item.id,
          targetKind: 'cash_voucher',
          direction: null,
          confidenceTier: 'medium',
          reason: 'Chứa ký tự điều khiển\n',
        },
        () =>
          rt.execute(
            'finance.intake.item_apply_ai',
            {
              itemId: added.item.id,
              targetKind: 'cash_voucher',
              direction: null,
              confidenceTier: 'medium',
              reason: 'Chứa ký tự điều khiển\n',
            },
            { actor: asUser(member), orgId },
          ),
      ),
    ).rejects.toMatchObject({ code: 'INVALID', status: 422 });

    // 4. Cross-actor item_apply_ai (even with matching grant for otherMember) is rejected because item belongs to member.
    await expect(
      withIntakeAiApplyAuth(
        {
          orgId,
          userId: otherMember,
          itemId: added.item.id,
          targetKind: 'cash_voucher',
          direction: null,
          confidenceTier: 'medium',
          reason: 'Người khác áp dụng',
        },
        () =>
          rt.execute(
            'finance.intake.item_apply_ai',
            {
              itemId: added.item.id,
              targetKind: 'cash_voucher',
              direction: null,
              confidenceTier: 'medium',
              reason: 'Người khác áp dụng',
            },
            { actor: asUser(otherMember), orgId },
          ),
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 5. Active module kill switch rejects item_apply_ai inside the transaction.
    const ksId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.kill_switch (org_id, id, scope, target, reason, engaged_by)
         VALUES ($1, $2, 'module', 'finance', 'Audit test pause', $3)`,
        [orgId, ksId, owner],
      ),
    );
    await expect(
      withIntakeAiApplyAuth(
        {
          orgId,
          userId: member,
          itemId: added.item.id,
          targetKind: 'cash_voucher',
          direction: null,
          confidenceTier: 'medium',
          reason: 'Khi công tắc dừng đang bật',
        },
        () =>
          rt.execute(
            'finance.intake.item_apply_ai',
            {
              itemId: added.item.id,
              targetKind: 'cash_voucher',
              direction: null,
              confidenceTier: 'medium',
              reason: 'Khi công tắc dừng đang bật',
            },
            { actor: asUser(member), orgId },
          ),
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403, details: { reason: 'kill_switch' } });

    // Release kill switch for remaining tests.
    await admin((c) =>
      c.query(
        'UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $3 WHERE org_id = $1 AND id = $2',
        [orgId, ksId, owner],
      ),
    );

    // 6. Single-use grant succeeds once and refuses replay inside the same scope.
    await withIntakeAiApplyAuth(
      {
        orgId,
        userId: member,
        itemId: added.item.id,
        targetKind: 'cash_voucher',
        direction: null,
        confidenceTier: 'medium',
        reason: 'Biên nhận thu chi nội bộ',
      },
      async () => {
        const applied = await rt.execute<IntakeItemContract>(
          'finance.intake.item_apply_ai',
          {
            itemId: added.item.id,
            targetKind: 'cash_voucher',
            direction: null,
            confidenceTier: 'medium',
            reason: 'Biên nhận thu chi nội bộ',
          },
          { actor: asUser(member), orgId },
        );
        expect(applied.status).toBe('classified');
        expect(applied.classifierTier).toBe('tier2_ai');
        expect(applied.targetKind).toBe('cash_voucher');

        await expect(
          rt.execute(
            'finance.intake.item_apply_ai',
            {
              itemId: added.item.id,
              targetKind: 'cash_voucher',
              direction: null,
              confidenceTier: 'medium',
              reason: 'Biên nhận thu chi nội bộ',
            },
            { actor: asUser(member), orgId },
          ),
        ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
      },
    );

    // 7. Already-classified Tier 1 item is never overwritten by item_apply_ai.
    const tier1File = await seedFile(
      orgId,
      new TextEncoder().encode('Ngay giao dich,Ghi no,Ghi co,So du\n'),
      'text/csv',
      'vcb-sao-ke.csv',
      { source: 'upload', createdBy: member, uploadEntityId: defaultEntityId },
    );
    const tier1Added = await rt.execute<{ item: IntakeItemContract; needsAiTier2: boolean }>(
      'finance.intake.item_add',
      {
        batchId: batch.id,
        fileId: tier1File.id,
        extractedHeaders: ['Ngày giao dịch', 'Ghi nợ', 'Ghi có', 'Số dư'],
      },
      { actor: asUser(member), orgId },
    );
    expect(tier1Added.needsAiTier2).toBe(false);
    expect(tier1Added.item.targetKind).toBe('bank_statement');

    const preserved = await withIntakeAiApplyAuth(
      {
        orgId,
        userId: member,
        itemId: tier1Added.item.id,
        targetKind: 'supporting_doc',
        direction: null,
        confidenceTier: 'low',
        reason: 'Attempt overwrite',
      },
      () =>
        rt.execute<IntakeItemContract>(
          'finance.intake.item_apply_ai',
          {
            itemId: tier1Added.item.id,
            targetKind: 'supporting_doc',
            direction: null,
            confidenceTier: 'low',
            reason: 'Attempt overwrite',
          },
          { actor: asUser(member), orgId },
        ),
    );
    expect(preserved.targetKind).toBe('bank_statement');
    expect(preserved.classifierTier).toBe('tier1_deterministic');

    // 8. End-to-end RPC financeIntake.itemAdd works both with Ly AI enabled and with AI off.
    const callItemAdd = (
      rpc: ReturnType<typeof createRpcHandler>,
      userId: string,
      body: Record<string, unknown>,
    ) =>
      rpc.handle(
        new Request('https://api.ludy-test.example/api/rpc/financeIntake/itemAdd', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ json: body }),
        }),
        {
          prefix: '/api/rpc',
          context: {
            user: {
              userId,
              email: 'member@inv8276.test',
              name: null,
              aal: 'aal2',
              sessionId: randomUUID(),
              mfaAt: Math.floor(Date.now() / 1000),
            },
            orgSlug: slug,
          },
        },
      );

    const mockReader = {
      classifyIntakeDocument: async () => ({
        aiStatus: 'ok' as const,
        targetKind: 'supporting_doc' as const,
        direction: null,
        confidenceTier: 'medium' as const,
        reason: 'Tài liệu bàn giao nội bộ cần lưu hồ sơ',
      }),
    } as unknown as Parameters<typeof createRpcHandler>[11];

    const rpcWithAi = createRpcHandler(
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
      true,
      mockReader,
    );
    const rpcAiOff = createRpcHandler(rt);

    const rpcAiFile = await seedFile(
      orgId,
      new TextEncoder().encode('%PDF-1.7\nRPC-AI-ON\n'),
      'application/pdf',
      'bien-ban-ban-giao.pdf',
      { source: 'upload', createdBy: member, uploadEntityId: defaultEntityId },
    );
    const aiOnRes = await callItemAdd(rpcWithAi, member, {
      batchId: batch.id,
      fileId: rpcAiFile.id,
      extractedSnippet: 'Biên bản bàn giao thiết bị',
      language: 'vi',
    });
    expect(aiOnRes.matched).toBe(true);
    expect(aiOnRes.response?.status).toBe(200);
    const aiOnPayload = (await aiOnRes.response?.json()) as {
      json: { item: IntakeItemContract; aiStatus: string };
    };
    expect(aiOnPayload.json.aiStatus).toBe('ok');
    expect(aiOnPayload.json.item.classifierTier).toBe('tier2_ai');
    expect(aiOnPayload.json.item.targetKind).toBe('supporting_doc');

    const rpcOffFile = await seedFile(
      orgId,
      new TextEncoder().encode('%PDF-1.7\nRPC-AI-OFF\n'),
      'application/pdf',
      'scan-ai-off.pdf',
      { source: 'upload', createdBy: member, uploadEntityId: defaultEntityId },
    );
    const aiOffRes = await callItemAdd(rpcAiOff, member, {
      batchId: batch.id,
      fileId: rpcOffFile.id,
      extractedSnippet: 'Tài liệu chưa rõ loại',
      language: 'vi',
    });
    expect(aiOffRes.matched).toBe(true);
    expect(aiOffRes.response?.status).toBe(200);
    const aiOffPayload = (await aiOffRes.response?.json()) as {
      json: { item: IntakeItemContract; aiStatus: string };
    };
    expect(aiOffPayload.json.aiStatus).toBe('off');
    expect(aiOffPayload.json.item.status).toBe('pending');
    expect(aiOffPayload.json.item.targetKind).toBe('unknown');
  });

  it('protects org-wide intake rules from regular member creation, overwrite, and deletion while allowing member item reclassification and admin/owner rule management', async () => {
    const { orgId, owner, adminUser, member, defaultEntityId } = await setupOrg();

    const batch = await rt.execute<{ id: string }>(
      'finance.intake.batch_create',
      { label: 'Đợt quy tắc', legalEntityId: defaultEntityId },
      { actor: asUser(owner), orgId },
    );

    const ownerFile = await seedFile(
      orgId,
      new TextEncoder().encode('%PDF-1.7\nGRAB-OWNER\n'),
      'application/pdf',
      'grab-bien-nhan-t12.pdf',
      { source: 'upload', createdBy: owner, uploadEntityId: defaultEntityId },
    );
    const ownerItem = await rt.execute<{ item: IntakeItemContract }>(
      'finance.intake.item_add',
      { batchId: batch.id, fileId: ownerFile.id },
      { actor: asUser(owner), orgId },
    );

    // 1. Owner teaches an org-wide rule for keyword 'grab' -> cash_voucher.
    const taught = await rt.execute<{ item: IntakeItemContract; learnedRuleId: string | null }>(
      'finance.intake.reclassify',
      {
        itemId: ownerItem.item.id,
        targetKind: 'cash_voucher',
        teachRule: { matchKind: 'filename_keyword', matchText: 'grab' },
      },
      { actor: asUser(owner), orgId },
    );
    expect(taught.learnedRuleId).toBeTruthy();

    // 2. Member uploads another Grab receipt -> Tier 1.5 matches owner's rule.
    const memberFile = await seedFile(
      orgId,
      new TextEncoder().encode('%PDF-1.7\nGRAB-MEMBER\n'),
      'application/pdf',
      'grab-chuyen-di-02.pdf',
      { source: 'upload', createdBy: member, uploadEntityId: defaultEntityId },
    );
    const memberItem = await rt.execute<{ item: IntakeItemContract; needsAiTier2: boolean }>(
      'finance.intake.item_add',
      { batchId: batch.id, fileId: memberFile.id },
      { actor: asUser(member), orgId },
    );
    expect(memberItem.needsAiTier2).toBe(false);
    expect(memberItem.item.classifierTier).toBe('tier1_5_memory');
    expect(memberItem.item.targetKind).toBe('cash_voucher');

    // 3. Regular member CANNOT overwrite owner's rule OR create a new org-wide rule via teachRule.
    await expect(
      rt.execute(
        'finance.intake.reclassify',
        {
          itemId: memberItem.item.id,
          targetKind: 'purchase_invoice',
          teachRule: { matchKind: 'filename_keyword', matchText: 'grab' },
        },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      rt.execute(
        'finance.intake.reclassify',
        {
          itemId: memberItem.item.id,
          targetKind: 'supporting_doc',
          teachRule: { matchKind: 'filename_keyword', matchText: 'taxi' },
        },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 4. Regular member CANNOT delete owner's rule.
    await expect(
      rt.execute(
        'finance.intake.rule_delete',
        { id: taught.learnedRuleId! },
        { actor: asUser(member), orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Verify owner's rule is completely untouched.
    const rulesAfterMemberAttempt = await rt.query<IntakeRuleContract[]>(
      'finance.intake.rule_list',
      { legalEntityId: defaultEntityId },
      { actor: asUser(member), orgId },
    );
    expect(rulesAfterMemberAttempt).toHaveLength(1);
    expect(rulesAfterMemberAttempt[0]?.matchText).toBe('grab');
    expect(rulesAfterMemberAttempt[0]?.targetKind).toBe('cash_voucher');

    // 5. Regular member CAN reclassify their own individual item WITHOUT teachRule, and approve clean batch items.
    const memberReclassified = await rt.execute<{ item: IntakeItemContract; learnedRuleId: string | null }>(
      'finance.intake.reclassify',
      {
        itemId: memberItem.item.id,
        targetKind: 'supporting_doc',
        reason: 'Chỉ chỉnh mục này',
      },
      { actor: asUser(member), orgId },
    );
    expect(memberReclassified.learnedRuleId).toBeNull();
    expect(memberReclassified.item.targetKind).toBe('supporting_doc');
    expect(memberReclassified.item.classifierTier).toBe('manual');

    const approved = await rt.execute<{ approvedIds: string[]; batchCompleted: boolean }>(
      'finance.intake.approve_batch',
      { batchId: batch.id },
      { actor: asUser(member), orgId },
    );
    expect(approved.approvedIds).toContain(ownerItem.item.id);
    expect(approved.approvedIds).toContain(memberItem.item.id);
    expect(approved.batchCompleted).toBe(true);

    // 6. Admin CAN update and delete org-wide rules on an open, unapproved item.
    const adminBatch = await rt.execute<{ id: string }>(
      'finance.intake.batch_create',
      { label: 'Đợt quản trị quy tắc', legalEntityId: defaultEntityId },
      { actor: asUser(adminUser), orgId },
    );
    const adminFile = await seedFile(
      orgId,
      new TextEncoder().encode('%PDF-1.7\nGRAB-ADMIN\n'),
      'application/pdf',
      'grab-chuyen-di-admin.pdf',
      { source: 'upload', createdBy: adminUser, uploadEntityId: defaultEntityId },
    );
    const adminItem = await rt.execute<{ item: IntakeItemContract }>(
      'finance.intake.item_add',
      { batchId: adminBatch.id, fileId: adminFile.id },
      { actor: asUser(adminUser), orgId },
    );
    const adminUpdated = await rt.execute<{ item: IntakeItemContract; learnedRuleId: string | null }>(
      'finance.intake.reclassify',
      {
        itemId: adminItem.item.id,
        targetKind: 'purchase_invoice',
        teachRule: { matchKind: 'filename_keyword', matchText: 'grab' },
      },
      { actor: asUser(adminUser), orgId },
    );
    expect(adminUpdated.learnedRuleId).toBe(taught.learnedRuleId);

    const deleted = await rt.execute<{ id: string }>(
      'finance.intake.rule_delete',
      { id: taught.learnedRuleId! },
      { actor: asUser(adminUser), orgId },
    );
    expect(deleted.id).toBe(taught.learnedRuleId);

    const rulesAfterDelete = await rt.query<IntakeRuleContract[]>(
      'finance.intake.rule_list',
      { legalEntityId: defaultEntityId },
      { actor: asUser(owner), orgId },
    );
    expect(rulesAfterDelete).toHaveLength(0);
  });
});
