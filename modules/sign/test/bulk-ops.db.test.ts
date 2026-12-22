// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 & unit tests for eSign Wave 38C (Slice 109, #11872): Bulk Send Operations Console:
//   - Per-recipient status breakdown (queued, sent, viewed, signed, declined, failed, cancelled) & signedAt
//   - 1-click Retry Failed Only (idempotent, never duplicating already-sent or signed recipients)
//   - 1-click Cancel Remaining Pending (owner/admin/sender authz + audit event)
//   - 1-click Export CSV (RFC 4180 formula-injection-safe escaping for =, +, -, @, tab, CR)
//   - Deterministic anomaly source (invalid/erased contacts, stalled >48h, failure reason groups) & tenant isolation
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
import { Runtime, contentGeneration, fileKey, sha256Hex } from '@ludy/kernel-runtime';
import type {
  SignBulkCancelPendingResult,
  SignBulkExportCsvResult,
  SignBulkGetResult,
  SignBulkRetryFailedResult,
} from '@ludy/kernel-contract';
import { formatBulkOpsCsvCell, resolveBulkRecipientOpsStatus } from '../src/bulk-send.ts';
import { signCommands, signManifest, signQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

describe('eSign Bulk Send Operations Console helpers (#11872)', () => {
  it('escapes RFC 4180 formula-injection prefixes (=, +, -, @, tab, CR) and quotes', () => {
    expect(formatBulkOpsCsvCell('=CMD("calc")')).toBe(`"'=CMD(""calc"")"`);
    expect(formatBulkOpsCsvCell('+84901234567')).toBe(`"'+84901234567"`);
    expect(formatBulkOpsCsvCell('-1+2')).toBe(`"'-1+2"`);
    expect(formatBulkOpsCsvCell('@SUM(A1:A2)')).toBe(`"'@SUM(A1:A2)"`);
    expect(formatBulkOpsCsvCell('\t=1+1')).toBe(`"'\t=1+1"`);
    expect(formatBulkOpsCsvCell('\r=2+2')).toBe(`"'\r=2+2"`);
    expect(formatBulkOpsCsvCell('Nguyen, "An"')).toBe(`"Nguyen, ""An"""`);
  });

  it('resolves per-recipient operations lifecycle status deterministically', () => {
    expect(
      resolveBulkRecipientOpsStatus({
        recipientStatus: 'queued',
        envelopeStatus: null,
        signerStatus: null,
        viewedAt: null,
        signedAt: null,
      }),
    ).toBe('queued');
    expect(
      resolveBulkRecipientOpsStatus({
        recipientStatus: 'merging',
        envelopeStatus: 'draft',
        signerStatus: 'waiting',
        viewedAt: null,
        signedAt: null,
      }),
    ).toBe('queued');
    expect(
      resolveBulkRecipientOpsStatus({
        recipientStatus: 'sent',
        envelopeStatus: 'sent',
        signerStatus: 'pending',
        viewedAt: null,
        signedAt: null,
      }),
    ).toBe('sent');
    expect(
      resolveBulkRecipientOpsStatus({
        recipientStatus: 'sent',
        envelopeStatus: 'in_progress',
        signerStatus: 'viewed',
        viewedAt: '2026-12-20T00:00:00.000Z',
        signedAt: null,
      }),
    ).toBe('viewed');
    expect(
      resolveBulkRecipientOpsStatus({
        recipientStatus: 'sent',
        envelopeStatus: 'completed',
        signerStatus: 'signed',
        viewedAt: '2026-12-20T00:00:00.000Z',
        signedAt: '2026-12-20T01:00:00.000Z',
      }),
    ).toBe('signed');
    expect(
      resolveBulkRecipientOpsStatus({
        recipientStatus: 'sent',
        envelopeStatus: 'declined',
        signerStatus: 'declined',
        viewedAt: '2026-12-20T00:00:00.000Z',
        signedAt: null,
      }),
    ).toBe('declined');
    expect(
      resolveBulkRecipientOpsStatus({
        recipientStatus: 'failed',
        envelopeStatus: null,
        signerStatus: null,
        viewedAt: null,
        signedAt: null,
      }),
    ).toBe('failed');
    expect(
      resolveBulkRecipientOpsStatus({
        recipientStatus: 'cancelled',
        envelopeStatus: null,
        signerStatus: null,
        viewedAt: null,
        signedAt: null,
      }),
    ).toBe('cancelled');
  });
});

suite('eSign Wave 38C Bulk Send Operations Console on PostgreSQL 17 (#11872)', () => {
  const dbName = `ludy_test_sign_bulk_ops_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let memberA = '';
  let otherMemberA = '';
  let viewerA = '';
  let ownerB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = (component: string) => ({ type: 'system' as const, component });

  async function ingestPdf(actorUserId: string, orgId: string, tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% bulk-ops-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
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

  async function createActiveTemplate(actorUserId: string, orgId: string) {
    const file = await ingestPdf(actorUserId, orgId, `tpl-${randomUUID()}`);
    const tpl = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      {
        title: 'Seasonal Dealer Annex',
        routingMode: 'parallel',
        subject: 'Please sign seasonal annex',
        message: 'Review and sign.',
        sourceFileId: file.fileId,
      },
      { actor: asUser(actorUserId), orgId },
    );
    await workerRuntime.execute(
      'sign.template.inspect_complete',
      {
        templateId: tpl.templateId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
      },
      { actor: asSystem('sign-worker'), orgId },
    );
    await runtime.execute(
      'sign.template.roles_set',
      {
        templateId: tpl.templateId,
        roles: [
          {
            roleKey: 'dealer_signer',
            signerRole: 'signer',
            roleLabel: 'Dealer',
            routingOrder: 1,
            deliveryMode: 'email',
            requireEmailOtp: false,
          },
        ],
      },
      { actor: asUser(actorUserId), orgId },
    );
    await runtime.execute(
      'sign.template.fields_set',
      {
        templateId: tpl.templateId,
        fields: [
          {
            roleKey: 'dealer_signer',
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.5,
            yNorm: 0.7,
            wNorm: 0.25,
            hNorm: 0.08,
            required: true,
          },
        ],
      },
      { actor: asUser(actorUserId), orgId },
    );
    await runtime.execute(
      'sign.template.update',
      { templateId: tpl.templateId, status: 'active' },
      { actor: asUser(actorUserId), orgId },
    );
    return tpl.templateId;
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1 });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'bulk-ops-app-pw', ludy_worker: 'bulk-ops-worker-pw' });

    const loginUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: loginUrl('ludy_app', 'bulk-ops-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', 'bulk-ops-worker-pw'), max: 3 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, { issuer: 'bulk-ops', subject: 'owner-a', email: 'ownera@bulkops.test', name: 'Owner A' });
    memberA = await upsertIdentity(appDb, { issuer: 'bulk-ops', subject: 'member-a', email: 'membera@bulkops.test', name: 'Member A' });
    otherMemberA = await upsertIdentity(appDb, { issuer: 'bulk-ops', subject: 'member-a2', email: 'membera2@bulkops.test', name: 'Other Member A' });
    viewerA = await upsertIdentity(appDb, { issuer: 'bulk-ops', subject: 'viewer-a', email: 'viewera@bulkops.test', name: 'Viewer A' });
    ownerB = await upsertIdentity(appDb, { issuer: 'bulk-ops', subject: 'owner-b', email: 'ownerb@bulkops.test', name: 'Owner B' });

    const createdA = await createOrg(appDb, { name: 'Bulk Ops Org A', slug: 'bulk-ops-org-a', ownerId: ownerA });
    orgA = createdA.orgId;
    const createdB = await createOrg(appDb, { name: 'Bulk Ops Org B', slug: 'bulk-ops-org-b', ownerId: ownerB });
    orgB = createdB.orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')`,
      [orgA, memberA, otherMemberA, viewerA],
    );

    await runtime.execute('kernel.org.app.enable', { app: 'sign' }, { actor: asUser(ownerA), orgId: orgA });
    await runtime.execute('kernel.org.app.enable', { app: 'sign' }, { actor: asUser(ownerB), orgId: orgB });
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool({ connectionString: ADMIN, max: 1 });
      await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await rootPool.end();
    }
  });

  it('computes per-recipient lifecycle breakdown, exports formula-safe CSV, retries failed idempotently, cancels pending with audit, and enforces tenant isolation', async () => {
    const templateId = await createActiveTemplate(ownerA, orgA);

    const created = await runtime.execute<{ bulkSendId: string }>(
      'sign.bulk.create',
      {
        templateId,
        title: 'Q4 Dealer Consents',
        deliveryMode: 'email',
        confirmedCount: 6,
        recipients: [
          { name: '=Formula Signed', email: 'signed@dealer.test', phone: '+84901111111' },
          { name: '@Viewed Dealer', email: 'viewed@dealer.test' },
          { name: '-Declined Dealer', email: 'declined@dealer.test' },
          { name: 'Stalled Sent Dealer', email: 'sent@dealer.test' },
          { name: 'Failed Dealer', email: 'failed@dealer.test' },
          { name: 'Queued Dealer', email: 'queued@dealer.test' },
        ],
      },
      { actor: asUser(memberA), orgId: orgA },
    );

    const initial = await runtime.query<SignBulkGetResult>(
      'sign.bulk.get',
      { bulkSendId: created.bulkSendId },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(initial.recipients).toHaveLength(6);

    const [rSigned, rViewed, rDeclined, rSent, rFailed, rQueued] = initial.recipients;

    // Dispatch rows 1..4 to create real sent envelopes
    for (const r of [rSigned!, rViewed!, rDeclined!, rSent!]) {
      await workerRuntime.execute(
        'sign.bulk.process_recipient',
        { bulkSendId: created.bulkSendId, recipientId: r.id },
        { actor: asSystem('sign.bulk_worker'), orgId: orgA },
      );
    }

    // Mark row 5 failed with explicit error code
    await workerRuntime.execute(
      'sign.bulk.mark_recipient_failed',
      { bulkSendId: created.bulkSendId, recipientId: rFailed!.id, errorCode: 'SIGN_MAIL_FAILED' },
      { actor: asSystem('sign.bulk_worker'), orgId: orgA },
    );

    const afterDispatch = await runtime.query<SignBulkGetResult>(
      'sign.bulk.get',
      { bulkSendId: created.bulkSendId },
      { actor: asUser(memberA), orgId: orgA },
    );
    const byId = new Map(afterDispatch.recipients.map((r) => [r.id, r]));

    // Advance envelope/signer states in DB for signed, viewed, declined, and >48h stalled sent
    const signedAtIso = new Date(Date.now() - 1 * 3_600_000).toISOString();
    const viewedAtIso = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const stalledSentIso = new Date(Date.now() - 72 * 3_600_000).toISOString();

    await adminPool!.query(
      `UPDATE ludy_sign.envelope SET status = 'completed', completed_at = $2 WHERE org_id = $1 AND id = $3`,
      [orgA, signedAtIso, byId.get(rSigned!.id)!.envelopeId],
    );
    await adminPool!.query(
      `UPDATE ludy_sign.signer SET status = 'signed', signed_at = $2, viewed_at = $3 WHERE org_id = $1 AND envelope_id = $4`,
      [orgA, signedAtIso, viewedAtIso, byId.get(rSigned!.id)!.envelopeId],
    );
    await adminPool!.query(
      `UPDATE ludy_sign.signer SET status = 'viewed', viewed_at = $2 WHERE org_id = $1 AND envelope_id = $3`,
      [orgA, viewedAtIso, byId.get(rViewed!.id)!.envelopeId],
    );
    await adminPool!.query(
      `UPDATE ludy_sign.envelope SET status = 'declined' WHERE org_id = $1 AND id = $2`,
      [orgA, byId.get(rDeclined!.id)!.envelopeId],
    );
    await adminPool!.query(
      `UPDATE ludy_sign.signer SET status = 'declined' WHERE org_id = $1 AND envelope_id = $2`,
      [orgA, byId.get(rDeclined!.id)!.envelopeId],
    );
    await adminPool!.query(
      `UPDATE ludy_sign.envelope SET sent_at = $2 WHERE org_id = $1 AND id = $3`,
      [orgA, stalledSentIso, byId.get(rSent!.id)!.envelopeId],
    );

    // 1. Verify status breakdown + signedAt on sign.bulk.get
    const detail = await runtime.query<SignBulkGetResult>(
      'sign.bulk.get',
      { bulkSendId: created.bulkSendId },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(detail.statusBreakdown).toEqual({
      queued: 1,
      sent: 1,
      viewed: 1,
      signed: 1,
      declined: 1,
      failed: 1,
      cancelled: 0,
    });
    expect(detail.recipients.find((r) => r.id === rSigned!.id)?.opsStatus).toBe('signed');
    expect(detail.recipients.find((r) => r.id === rSigned!.id)?.signedAt).toBe(signedAtIso);
    expect(detail.recipients.find((r) => r.id === rViewed!.id)?.opsStatus).toBe('viewed');
    expect(detail.recipients.find((r) => r.id === rDeclined!.id)?.opsStatus).toBe('declined');
    expect(detail.recipients.find((r) => r.id === rSent!.id)?.opsStatus).toBe('sent');
    expect(detail.recipients.find((r) => r.id === rFailed!.id)?.opsStatus).toBe('failed');
    expect(detail.recipients.find((r) => r.id === rFailed!.id)?.errorCode).toBe('SIGN_MAIL_FAILED');
    expect(detail.recipients.find((r) => r.id === rQueued!.id)?.opsStatus).toBe('queued');

    // 2. Verify formula-safe RFC 4180 CSV export (full + filtered)
    const exportedAll = await runtime.query<SignBulkExportCsvResult>(
      'sign.bulk.export_csv',
      { bulkSendId: created.bulkSendId, locale: 'en' },
      { actor: asUser(viewerA), orgId: orgA },
    );
    expect(exportedAll.rowCount).toBe(6);
    expect(exportedAll.csv.startsWith('\uFEFF')).toBe(true);
    expect(exportedAll.csv).toContain(`"'=Formula Signed"`);
    expect(exportedAll.csv).toContain(`"'+84901111111"`);
    expect(exportedAll.csv).toContain(`"'@Viewed Dealer"`);
    expect(exportedAll.csv).toContain(`"'-Declined Dealer"`);
    expect(exportedAll.csv).toContain(`"SIGN_MAIL_FAILED"`);
    expect(exportedAll.csv).toContain(`"${signedAtIso}"`);

    const exportedFailed = await runtime.query<SignBulkExportCsvResult>(
      'sign.bulk.export_csv',
      { bulkSendId: created.bulkSendId, statusFilter: 'failed', locale: 'en' },
      { actor: asUser(viewerA), orgId: orgA },
    );
    expect(exportedFailed.rowCount).toBe(1);
    expect(exportedFailed.csv).toContain('Failed Dealer');
    expect(exportedFailed.csv).not.toContain('Formula Signed');

    // 3. Verify deterministic anomaly_source (invalid/erased + stalled >48h + failureReasonGroups)
    const anomalySource = await runtime.query<{
      counts: {
        total: number;
        failed: number;
        retryableFailed: number;
        invalidEmailOrErased: number;
        stalledOver48h: number;
        declined: number;
        pendingQueued: number;
      };
      failureReasonGroups: Array<{ errorCode: string; count: number }>;
      stalledRecipientIds: string[];
      invalidRecipientIds: string[];
    }>('sign.bulk.anomaly_source', { bulkSendId: created.bulkSendId }, { actor: asUser(memberA), orgId: orgA });

    expect(anomalySource.counts).toEqual({
      total: 6,
      failed: 1,
      retryableFailed: 1,
      invalidEmailOrErased: 1,
      stalledOver48h: 1,
      declined: 1,
      pendingQueued: 1,
    });
    expect(anomalySource.failureReasonGroups).toEqual([{ errorCode: 'SIGN_MAIL_FAILED', count: 1 }]);
    expect(anomalySource.stalledRecipientIds).toEqual([rSent!.id]);
    expect(anomalySource.invalidRecipientIds).toEqual([rFailed!.id]);

    // 4. Verify cancel_pending authz (other member & viewer forbidden; creator/owner allowed + audit event)
    await expect(
      runtime.execute(
        'sign.bulk.cancel_pending',
        { bulkSendId: created.bulkSendId },
        { actor: asUser(otherMemberA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runtime.execute(
        'sign.bulk.cancel_pending',
        { bulkSendId: created.bulkSendId },
        { actor: asUser(viewerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    const cancelKey = randomUUID();
    const cancelled = await runtime.execute<SignBulkCancelPendingResult>(
      'sign.bulk.cancel_pending',
      { bulkSendId: created.bulkSendId, reason: 'Stop remaining rows', idempotencyKey: cancelKey },
      { actor: asUser(memberA), orgId: orgA },
    );
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.cancelledCount).toBe(1);
    expect(cancelled.remainingMergingCount).toBe(0);

    // Verify audit event recorded for cancel_pending
    const auditRes = await adminPool!.query<{ command: string }>(
      `SELECT command FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'sign.bulk.cancel_pending' AND target_id = $2`,
      [orgA, created.bulkSendId],
    );
    expect(auditRes.rows.length).toBeGreaterThanOrEqual(1);

    // Already-sent/signed envelopes stay untouched
    const afterCancel = await runtime.query<SignBulkGetResult>(
      'sign.bulk.get',
      { bulkSendId: created.bulkSendId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(afterCancel.statusBreakdown?.cancelled).toBe(1);
    expect(afterCancel.statusBreakdown?.signed).toBe(1);
    expect(afterCancel.statusBreakdown?.sent).toBe(1);

    // 5. Verify Retry Failed Only idempotency and no duplication of sent/signed recipients
    const batch2 = await runtime.execute<{ bulkSendId: string }>(
      'sign.bulk.create',
      {
        templateId,
        title: 'Retry Idempotency Batch',
        deliveryMode: 'email',
        confirmedCount: 2,
        recipients: [
          { name: 'Already Sent', email: 'ok@dealer.test' },
          { name: 'Needs Retry', email: 'retry@dealer.test' },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const b2Init = await runtime.query<SignBulkGetResult>(
      'sign.bulk.get',
      { bulkSendId: batch2.bulkSendId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const [b2Ok, b2Fail] = b2Init.recipients;
    await workerRuntime.execute(
      'sign.bulk.process_recipient',
      { bulkSendId: batch2.bulkSendId, recipientId: b2Ok!.id },
      { actor: asSystem('sign.bulk_worker'), orgId: orgA },
    );
    await workerRuntime.execute(
      'sign.bulk.mark_recipient_failed',
      { bulkSendId: batch2.bulkSendId, recipientId: b2Fail!.id, errorCode: 'SIGN_BULK_DISPATCH_FAILED' },
      { actor: asSystem('sign.bulk_worker'), orgId: orgA },
    );

    const b2BeforeRetry = await runtime.query<SignBulkGetResult>(
      'sign.bulk.get',
      { bulkSendId: batch2.bulkSendId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const originalOkEnvelopeId = b2BeforeRetry.recipients.find((r) => r.id === b2Ok!.id)!.envelopeId;
    expect(originalOkEnvelopeId).toBeTruthy();

    const retryKey = randomUUID();
    const retry1 = await runtime.execute<SignBulkRetryFailedResult>(
      'sign.bulk.retry_failed',
      { bulkSendId: batch2.bulkSendId, idempotencyKey: retryKey },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const retry2 = await runtime.execute<SignBulkRetryFailedResult>(
      'sign.bulk.retry_failed',
      { bulkSendId: batch2.bulkSendId, idempotencyKey: retryKey },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(retry1.retriedCount).toBe(1);
    expect(retry2).toEqual(retry1);

    // Process retried row and assert only 1 new envelope was created; original sent recipient was never duplicated
    await workerRuntime.execute(
      'sign.bulk.process_recipient',
      { bulkSendId: batch2.bulkSendId, recipientId: b2Fail!.id },
      { actor: asSystem('sign.bulk_worker'), orgId: orgA },
    );
    const b2AfterRetry = await runtime.query<SignBulkGetResult>(
      'sign.bulk.get',
      { bulkSendId: batch2.bulkSendId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(b2AfterRetry.recipients.find((r) => r.id === b2Ok!.id)!.envelopeId).toBe(originalOkEnvelopeId);
    expect(b2AfterRetry.recipients.find((r) => r.id === b2Fail!.id)!.status).toBe('sent');

    const envCount = await adminPool!.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM ludy_sign.envelope WHERE org_id = $1 AND bulk_send_id = $2`,
      [orgA, batch2.bulkSendId],
    );
    expect(Number(envCount.rows[0]?.c)).toBe(2);

    // 6. Cross-org tenant isolation: Org B cannot read, export, retry, cancel, or inspect Org A's batch
    await expect(
      runtime.query('sign.bulk.get', { bulkSendId: created.bulkSendId }, { actor: asUser(ownerB), orgId: orgB }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      runtime.query('sign.bulk.export_csv', { bulkSendId: created.bulkSendId }, { actor: asUser(ownerB), orgId: orgB }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      runtime.query('sign.bulk.anomaly_source', { bulkSendId: created.bulkSendId }, { actor: asUser(ownerB), orgId: orgB }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      runtime.execute('sign.bulk.cancel_pending', { bulkSendId: created.bulkSendId }, { actor: asUser(ownerB), orgId: orgB }),
    ).rejects.toMatchObject({ status: 404 });
  });
});
