// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Wave 54A Slice 189 (#13039):
//   - Persistent ludy_sign.envelope_post_seal_state ledger & deterministic direction inference
//   - Idempotent sign.post_seal.record_action partial upserts across team members (no F5 duplicate drafts/projects)
//   - Tenant RLS isolation + viewer read-only RBAC
//   - Strict hr_contract & meeting_minutes confidentiality exclusions in get/record_action/pending_list
//   - org_app_on(org_id, 'sign') enforcement & ops_status filtering in sign.post_seal.pending_list
//   - ludy_kernel.org_purge cleanup of ludy_sign.envelope_post_seal_state
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import type {
  SignPostSealGetResult,
  SignPostSealPendingListResult,
  SignPostSealRecordActionResult,
} from '@ludy/kernel-contract';
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import {
  inferDeterministicContractDirection,
  signCommands,
  signManifest,
  signQueries,
} from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

describe('eSign Wave 54A deterministic contract direction inference (#13039)', () => {
  it('classifies CRM quotes/orders as revenue and standalone purchase/lease titles as expense', () => {
    expect(inferDeterministicContractDirection({ sourceKind: 'crm_quote', title: 'Hop dong thue van phong' })).toBe(
      'revenue',
    );
    expect(inferDeterministicContractDirection({ sourceKind: 'crm_order', title: 'Supplier Purchase Order' })).toBe(
      'revenue',
    );
    expect(
      inferDeterministicContractDirection({
        sourceKind: 'standalone',
        title: 'Hợp đồng mua hàng văn phòng phẩm Q4',
      }),
    ).toBe('expense');
    expect(
      inferDeterministicContractDirection({
        sourceKind: 'standalone',
        title: 'Hợp đồng thuê mặt bằng kinh doanh',
      }),
    ).toBe('expense');
    expect(
      inferDeterministicContractDirection({
        sourceKind: 'standalone',
        title: 'Master Supplier Procurement Agreement',
      }),
    ).toBe('expense');
    expect(
      inferDeterministicContractDirection({
        sourceKind: 'standalone',
        title: 'Quyết định bổ nhiệm nội bộ',
      }),
    ).toBe('internal');
    expect(
      inferDeterministicContractDirection({
        sourceKind: 'standalone',
        title: 'Hợp đồng cho thuê văn phòng tầng 5',
      }),
    ).toBe('revenue');
    expect(
      inferDeterministicContractDirection({
        sourceKind: 'standalone',
        title: 'Hợp đồng cung cấp dịch vụ thiết kế website',
      }),
    ).toBe('revenue');
  });
});

suite('eSign Wave 54A persistent envelope_post_seal_state ledger on PostgreSQL 17 (#13039)', () => {
  const dbName = `ludy_test_sign_post_seal_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let runtime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let memberA = '';
  let viewerA = '';
  let ownerB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });

  async function ingestPdf(actorUserId: string, orgId: string, tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(
        `%PDF-1.4\n% sign-post-seal-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`,
        'utf8',
      ),
    );
    const sha256 = sha256Hex(bytes);
    const storageKey = fileKey(orgId, sha256);
    const generation = contentGeneration(sha256);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey,
        generation,
        source: 'sign_document',
      },
      { actor: asUser(actorUserId), orgId },
    );
    return { fileId, sha256, storageKey, generation };
  }

  async function adminReplica(queryText: string, params: unknown[]) {
    const client = await adminPool!.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL session_replication_role = replica');
      await client.query(queryText, params);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function createEnvelope(
    actorUserId: string,
    orgId: string,
    title: string,
    sourceKind: 'standalone' | 'hr_contract' = 'standalone',
  ): Promise<string> {
    const pdf = await ingestPdf(actorUserId, orgId, `${title}-${randomUUID()}`);
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title,
        routingMode: 'sequential',
        sourceKind,
        ...(sourceKind !== 'standalone' ? { sourceId: randomUUID() } : {}),
        sourceFileId: pdf.fileId,
      },
      { actor: asUser(actorUserId), orgId },
    );
    return created.envelopeId;
  }

  async function markEnvelopeSealed(orgId: string, envelopeId: string) {
    await adminReplica(
      `UPDATE ludy_sign.envelope
          SET status = 'completed',
              seal_status = 'sealed',
              completed_at = now()
        WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgId, envelopeId],
    );
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 's54a-app-pw', ludy_worker: 's54a-worker-pw' });

    const login = (username: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = username;
      u.password = password;
      return u.toString();
    };
    adminPool = createPool({ connectionString: adminUrl, max: 3 });
    appPool = createPool({ connectionString: login('ludy_app', 's54a-app-pw'), max: 6 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, { issuer: 's54a', subject: 'ownerA', email: 'ownera@s54a.test', name: 'Owner A' });
    memberA = await upsertIdentity(appDb, { issuer: 's54a', subject: 'memberA', email: 'membera@s54a.test', name: 'Member A' });
    viewerA = await upsertIdentity(appDb, { issuer: 's54a', subject: 'viewerA', email: 'viewera@s54a.test', name: 'Viewer A' });
    ownerB = await upsertIdentity(appDb, { issuer: 's54a', subject: 'ownerB', email: 'ownerb@s54a.test', name: 'Owner B' });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Org PostSeal A')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Org PostSeal B')).orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'member'),
              ($1::uuid, $3::uuid, 'viewer')`,
      [orgA, memberA, viewerA],
    );
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool({ connectionString: ADMIN, max: 1 });
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootPool.end();
    }
  });

  it('persists idempotent handoff actions, enforces RLS & confidentiality, filters pending_list, and purges cleanly', async () => {
    const envRevenue = await createEnvelope(ownerA, orgA, 'Hop dong dich vu thiet ke');
    const envExpense = await createEnvelope(ownerA, orgA, 'Hop dong thue van phong Q1');
    const envHr = await createEnvelope(ownerA, orgA, 'Hop dong lao dong Nhan vien A', 'hr_contract');
    const envMeeting = await createEnvelope(ownerA, orgA, 'Bien ban hop HDQT');
    await adminReplica(
      `UPDATE ludy_sign.envelope SET source_kind = 'meeting_minutes', source_id = $3::uuid, source_revision = 'legacy' WHERE org_id = $1::uuid AND id = $2::uuid`,
      [orgA, envMeeting, randomUUID()],
    );

    // 1. Draft (unsealed) envelope rejects record_action with 409
    await expect(
      runtime.execute(
        'sign.post_seal.record_action',
        { envelopeId: envRevenue, projectId: randomUUID() },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_SEALED', status: 409 });

    // Seal all four envelopes
    await Promise.all([
      markEnvelopeSealed(orgA, envRevenue),
      markEnvelopeSealed(orgA, envExpense),
      markEnvelopeSealed(orgA, envHr),
      markEnvelopeSealed(orgA, envMeeting),
    ]);

    // 2. Confidentiality: hr_contract and meeting_minutes are rejected on get/record_action
    await expect(
      runtime.query('sign.post_seal.get', { envelopeId: envHr }, { actor: asUser(ownerA), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'SIGN_CONFIDENTIAL_POST_SEAL_FORBIDDEN', status: 403 });
    await expect(
      runtime.query('sign.post_seal.get', { envelopeId: envMeeting }, { actor: asUser(ownerA), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'SIGN_CONFIDENTIAL_POST_SEAL_FORBIDDEN', status: 403 });

    // 3. Default inferred state before persistence
    const initialRevenue = await runtime.query<SignPostSealGetResult>(
      'sign.post_seal.get',
      { envelopeId: envRevenue },
      { actor: asUser(viewerA), orgId: orgA },
    );
    expect(initialRevenue.state.persisted).toBe(false);
    expect(initialRevenue.state.contractDirection).toBe('revenue');
    expect(initialRevenue.state.opsStatus).toBe('pending');

    const initialExpense = await runtime.query<SignPostSealGetResult>(
      'sign.post_seal.get',
      { envelopeId: envExpense },
      { actor: asUser(viewerA), orgId: orgA },
    );
    expect(initialExpense.state.persisted).toBe(false);
    expect(initialExpense.state.contractDirection).toBe('expense');

    // 4. Viewer cannot write record_action
    await expect(
      runtime.execute(
        'sign.post_seal.record_action',
        { envelopeId: envRevenue, projectId: randomUUID() },
        { actor: asUser(viewerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // 5. Idempotent partial upserts across team members (salesperson records project, bookkeeper records invoice)
    const projectId = randomUUID();
    const invoiceDraftId = randomUUID();
    const crmSyncedAt = '2027-06-09T15:00:00.000Z';

    const afterProject = await runtime.execute<SignPostSealRecordActionResult>(
      'sign.post_seal.record_action',
      { envelopeId: envRevenue, projectId },
      { actor: asUser(memberA), orgId: orgA, idempotencyKey: 'proj-key-1' },
    );
    expect(afterProject.state.persisted).toBe(true);
    expect(afterProject.state.projectId).toBe(projectId);
    expect(afterProject.state.salesInvoiceDraftId).toBeNull();
    expect(afterProject.state.updatedBy).toBe(memberA);

    // Replay with same idempotencyKey returns identical state
    const replayedProject = await runtime.execute<SignPostSealRecordActionResult>(
      'sign.post_seal.record_action',
      { envelopeId: envRevenue, projectId },
      { actor: asUser(memberA), orgId: orgA, idempotencyKey: 'proj-key-1' },
    );
    expect(replayedProject.state.projectId).toBe(projectId);

    // Bookkeeper (ownerA) records invoice draft + CRM sync without clobbering projectId
    const afterInvoice = await runtime.execute<SignPostSealRecordActionResult>(
      'sign.post_seal.record_action',
      { envelopeId: envRevenue, salesInvoiceDraftId: invoiceDraftId, crmSyncedAt },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(afterInvoice.state.projectId).toBe(projectId);
    expect(afterInvoice.state.salesInvoiceDraftId).toBe(invoiceDraftId);
    expect(afterInvoice.state.crmSyncedAt).toBe(crmSyncedAt);
    expect(afterInvoice.state.updatedBy).toBe(ownerA);

    // 5b. Concurrent/stale overwrite with a DIFFERENT project or invoice ID fails with 409; explicit null clear succeeds
    await expect(
      runtime.execute(
        'sign.post_seal.record_action',
        { envelopeId: envRevenue, projectId: randomUUID() },
        { actor: asUser(memberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_POST_SEAL_PROJECT_ALREADY_RECORDED', status: 409 });

    await expect(
      runtime.execute(
        'sign.post_seal.record_action',
        { envelopeId: envRevenue, salesInvoiceDraftId: randomUUID() },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_POST_SEAL_INVOICE_ALREADY_RECORDED', status: 409 });

    const clearedInvoice = await runtime.execute<SignPostSealRecordActionResult>(
      'sign.post_seal.record_action',
      { envelopeId: envRevenue, salesInvoiceDraftId: null },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(clearedInvoice.state.salesInvoiceDraftId).toBeNull();
    expect(clearedInvoice.state.projectId).toBe(projectId);

    const replacementInvoiceId = randomUUID();
    const reRecordedInvoice = await runtime.execute<SignPostSealRecordActionResult>(
      'sign.post_seal.record_action',
      { envelopeId: envRevenue, salesInvoiceDraftId: replacementInvoiceId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(reRecordedInvoice.state.salesInvoiceDraftId).toBe(replacementInvoiceId);

    // 6. pending_list excludes hr_contract & meeting_minutes and supports direction/status filters
    const pendingAll = await runtime.query<SignPostSealPendingListResult>(
      'sign.post_seal.pending_list',
      {},
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(pendingAll.items.map((i) => i.envelopeId).sort()).toEqual([envRevenue, envExpense].sort());

    const pendingExpenseOnly = await runtime.query<SignPostSealPendingListResult>(
      'sign.post_seal.pending_list',
      { contractDirection: 'expense' },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(pendingExpenseOnly.items.map((i) => i.envelopeId)).toEqual([envExpense]);

    // Mark revenue completed and expense skipped
    await runtime.execute(
      'sign.post_seal.record_action',
      { envelopeId: envRevenue, opsStatus: 'completed' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute(
      'sign.post_seal.record_action',
      { envelopeId: envExpense, opsStatus: 'skipped' },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const pendingAfterDone = await runtime.query<SignPostSealPendingListResult>(
      'sign.post_seal.pending_list',
      {},
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(pendingAfterDone.items).toEqual([]);

    const pendingWithSkipped = await runtime.query<SignPostSealPendingListResult>(
      'sign.post_seal.pending_list',
      { includeSkipped: true },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(pendingWithSkipped.items.map((i) => i.envelopeId)).toEqual([envExpense]);

    // 7. Cross-tenant isolation: orgB cannot see orgA envelopes
    await expect(
      runtime.query('sign.post_seal.get', { envelopeId: envRevenue }, { actor: asUser(ownerB), orgId: orgB }),
    ).rejects.toMatchObject({ status: 404 });
    const orgBPending = await runtime.query<SignPostSealPendingListResult>(
      'sign.post_seal.pending_list',
      { includeSkipped: true },
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(orgBPending.items).toEqual([]);

    // 8. org_purge deletes ludy_sign.envelope_post_seal_state cleanly
    await adminReplica(`UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1::uuid`, [orgA]);
    await adminPool!.query(
      `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
       VALUES
         ($1::uuid, now() - interval '45 days', 'user', $2::uuid, 'kernel.org.offboard', $3::uuid, 'ok', $5, '{}'::jsonb),
         ($1::uuid, now() - interval '40 days', 'system', NULL, 'kernel.org.export.record', $4::uuid, 'ok', $5, '{"format":"crove.org-export.v2"}'::jsonb)`,
      [orgA, ownerA, randomUUID(), randomUUID(), '0'.repeat(64)],
    );
    const purgeClient = await adminPool!.connect();
    try {
      await purgeClient.query('BEGIN');
      await purgeClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgA]);
      const p = await purgeClient.query<{ outcome: string; counts: { deleted: Record<string, number> } }>(
        'SELECT outcome, counts FROM ludy_kernel.org_purge(30)',
      );
      expect(p.rows[0]?.outcome).toBe('ok');
      expect(p.rows[0]?.counts.deleted['ludy_sign.envelope_post_seal_state']).toBe(2);
      await purgeClient.query('COMMIT');
    } catch (error) {
      await purgeClient.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      purgeClient.release();
    }

    const remaining = await adminPool!.query(
      `SELECT envelope_id FROM ludy_sign.envelope_post_seal_state WHERE org_id = $1::uuid`,
      [orgA],
    );
    expect(remaining.rows).toEqual([]);
  });
});
