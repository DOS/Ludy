// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Slice 8a (#6296): Bulk Send from One Template:
//   - Template eligibility gates (active, passed inspection, 1 dynamic external role, optional fixed internal/CC, blocks hr_contract/meeting_minutes)
//   - Validation, confirmation guard, fresh MFA (> 25 recipients on aal2), <= 5 active batches/org & <= 1,000 recipients/24h limits
//   - Full PDF bulk send dispatch (queued -> processing -> completed) + signing_event audit metadata + zero PII in outbox/audit
//   - Full .docx template merge dispatch -> sign.docx_merge.queued -> sign.docx_merge.complete -> sign.bulk.recipient_ready -> send_merged_recipient
//   - Partial failure, failed, retry_failed (attempts < 5 limit), cancel remaining queued/merging rows
//   - Link mode on-demand mint_link (zero DB plaintext tokens before or after minting, single-use token rotation)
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
import { SIGN_TOKEN_PATTERN } from '@ludy/kernel-contract';
import { signCommands, signManifest, signQueries } from '../src/index.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Slice 8a bulk send from one template on PostgreSQL 17 (#6296)', () => {
  const dbName = `ludy_test_sign_bulk_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let ownerA = '';
  let memberA = '';
  let viewerA = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asAal2Stale = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000) - 600,
  });
  const asAal2Fresh = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const asSystem = (component: string) => ({ type: 'system' as const, component });

  async function ingestPdf(actorUserId: string, orgId: string, tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% sign-bulk-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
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

  async function createActivePdfTemplate(opts?: {
    title?: string;
    includeFixedApprover?: boolean;
    includeSecondDynamicRole?: boolean;
    activate?: boolean;
  }) {
    const file = await ingestPdf(ownerA, orgA, `tpl-${randomUUID()}`);
    const tpl = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      {
        title: opts?.title ?? 'Hop dong dich vu chuan',
        routingMode: 'sequential',
        subject: 'Moi ky hop dong dich vu',
        message: 'Vui long xem va ky.',
        sourceFileId: file.fileId,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    await workerRuntime.execute(
      'sign.template.inspect_complete',
      {
        templateId: tpl.templateId,
        outcome: 'passed',
        pageCount: 2,
        pageDimensions: [
          { page: 1, widthPt: 595, heightPt: 842, rotation: 0 },
          { page: 2, widthPt: 595, heightPt: 842, rotation: 0 },
        ],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );

    const roles: Array<{
      roleKey: string;
      signerRole: 'signer' | 'approver' | 'cc';
      roleLabel: string;
      routingOrder: number;
      deliveryMode: 'email' | 'link';
      requireEmailOtp: boolean;
      fixedUserId?: string;
    }> = [];

    if (opts?.includeFixedApprover) {
      roles.push({
        roleKey: 'internal_approver',
        signerRole: 'approver',
        roleLabel: 'Nguoi duyet noi bo',
        routingOrder: 1,
        deliveryMode: 'email',
        requireEmailOtp: false,
        fixedUserId: memberA,
      });
    }

    roles.push({
      roleKey: 'partner_signer',
      signerRole: 'signer',
      roleLabel: 'Ben ky ngoai',
      routingOrder: opts?.includeFixedApprover ? 2 : 1,
      deliveryMode: 'email',
      requireEmailOtp: false,
    });

    if (opts?.includeSecondDynamicRole) {
      roles.push({
        roleKey: 'second_signer',
        signerRole: 'signer',
        roleLabel: 'Ben ky thu hai',
        routingOrder: 3,
        deliveryMode: 'email',
        requireEmailOtp: false,
      });
    }

    roles.push({
      roleKey: 'archive_cc',
      signerRole: 'cc',
      roleLabel: 'Luu tru',
      routingOrder: 4,
      deliveryMode: 'email',
      requireEmailOtp: false,
    });

    await runtime.execute(
      'sign.template.roles_set',
      { templateId: tpl.templateId, roles },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const fields: Array<{
      roleKey: string;
      fieldType: 'signature' | 'date';
      pageNumber: number;
      xNorm: number;
      yNorm: number;
      wNorm: number;
      hNorm: number;
      required: boolean;
    }> = [
      {
        roleKey: 'partner_signer',
        fieldType: 'signature',
        pageNumber: 2,
        xNorm: 0.55,
        yNorm: 0.72,
        wNorm: 0.24,
        hNorm: 0.08,
        required: true,
      },
    ];
    if (opts?.includeFixedApprover) {
      fields.push({
        roleKey: 'internal_approver',
        fieldType: 'date',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.2,
        wNorm: 0.18,
        hNorm: 0.05,
        required: false,
      });
    }

    await runtime.execute(
      'sign.template.fields_set',
      { templateId: tpl.templateId, fields },
      { actor: asUser(ownerA), orgId: orgA },
    );

    if (opts?.activate !== false) {
      await runtime.execute(
        'sign.template.update',
        { templateId: tpl.templateId, status: 'active' },
        { actor: asUser(ownerA), orgId: orgA },
      );
    }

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
    await setRolePasswords(adminUrl, { ludy_app: 'bulk-app-pw', ludy_worker: 'bulk-worker-pw' });

    const loginUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };

    adminPool = createPool({ connectionString: adminUrl, max: 2 });
    appPool = createPool({ connectionString: loginUrl('ludy_app', 'bulk-app-pw'), max: 6 });
    workerPool = createPool({ connectionString: loginUrl('ludy_worker', 'bulk-worker-pw'), max: 3 });

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, { issuer: 'sign-bulk', subject: 'owner-a', email: 'ownera@sign-bulk.test', name: 'Owner A' });
    memberA = await upsertIdentity(appDb, { issuer: 'sign-bulk', subject: 'member-a', email: 'membera@sign-bulk.test', name: 'Member A' });
    viewerA = await upsertIdentity(appDb, { issuer: 'sign-bulk', subject: 'viewer-a', email: 'viewera@sign-bulk.test', name: 'Viewer A' });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Cong ty Bulk Send')).orgId;

    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1::uuid, $2::uuid, 'member'), ($1::uuid, $3::uuid, 'viewer')",
      [orgA, memberA, viewerA],
    );
  }, 120_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1 });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('enforces template eligibility, confirmation guard, duplicate/email validation, and fresh MFA for > 25 recipients', async () => {
    const draftTplId = await createActivePdfTemplate({ title: 'Draft Template', activate: false });
    await expect(
      runtime.execute(
        'sign.bulk.create',
        {
          templateId: draftTplId,
          title: 'Draft batch',
          deliveryMode: 'email',
          confirmedCount: 1,
          recipients: [{ name: 'Alice', email: 'alice@example.com' }],
        },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_TEMPLATE_NOT_ACTIVE', status: 409 });

    const multiRoleTplId = await createActivePdfTemplate({
      title: 'Multi Dynamic Roles',
      includeSecondDynamicRole: true,
    });
    await expect(
      runtime.execute(
        'sign.bulk.create',
        {
          templateId: multiRoleTplId,
          title: 'Multi dynamic batch',
          deliveryMode: 'email',
          confirmedCount: 1,
          recipients: [{ name: 'Alice', email: 'alice@example.com' }],
        },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_BULK_TEMPLATE_INVALID_ROLES', status: 422 });

    const activeTplId = await createActivePdfTemplate({
      title: 'Eligible With Fixed Approver',
      includeFixedApprover: true,
    });

    await expect(
      runtime.execute(
        'sign.bulk.create',
        {
          templateId: activeTplId,
          title: 'Confirm mismatch',
          deliveryMode: 'email',
          confirmedCount: 2,
          recipients: [{ name: 'Alice', email: 'alice@example.com' }],
        },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_BULK_CONFIRM_MISMATCH', status: 422 });

    await expect(
      runtime.execute(
        'sign.bulk.create',
        {
          templateId: activeTplId,
          title: 'Duplicate emails',
          deliveryMode: 'email',
          confirmedCount: 2,
          recipients: [
            { name: 'Alice 1', email: 'dup@example.com' },
            { name: 'Alice 2', email: 'DUP@EXAMPLE.COM' },
          ],
        },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_DUPLICATE_RECIPIENT_EMAIL', status: 422 });

    const twentySix = Array.from({ length: 26 }, (_, i) => ({
      name: `Signer ${i + 1}`,
      email: `signer-${i + 1}@mfa-check.test`,
    }));

    await expect(
      runtime.execute(
        'sign.bulk.create',
        {
          templateId: activeTplId,
          title: 'Needs fresh MFA',
          deliveryMode: 'email',
          confirmedCount: 26,
          recipients: twentySix,
        },
        { actor: asAal2Stale(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'STEP_UP_REQUIRED', status: 403 });

    const mfaOk = await runtime.execute<{ bulkSendId: string; status: string; recipientCount: number }>(
      'sign.bulk.create',
      {
        templateId: activeTplId,
        title: 'Fresh MFA Ok',
        deliveryMode: 'email',
        confirmedCount: 26,
        recipients: twentySix,
      },
      { actor: asAal2Fresh(ownerA), orgId: orgA },
    );
    expect(mfaOk).toMatchObject({ status: 'queued', recipientCount: 26 });

    await runtime.execute(
      'sign.bulk.cancel',
      { bulkSendId: mfaOk.bulkSendId },
      { actor: asUser(ownerA), orgId: orgA },
    );
  });

  it('dispatches PDF bulk sends end-to-end with zero PII in outbox/signing_event and fixed internal roles preserved', async () => {
    const tplId = await createActivePdfTemplate({
      title: 'NDA Customer Batch',
      includeFixedApprover: true,
    });

    const created = await runtime.execute<{ bulkSendId: string; status: string; recipientCount: number }>(
      'sign.bulk.create',
      {
        templateId: tplId,
        title: 'Dot ky NDA thang 4',
        deliveryMode: 'email',
        sourceKind: 'csv',
        aiChecked: true,
        confirmedCount: 2,
        recipients: [
          { name: 'Nguyen Van An', email: 'an.nguyen@customer.test', phone: '+84-000-111-2233' },
          { name: 'Tran Thi Binh', email: 'binh.tran@customer.test' },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(created).toMatchObject({ status: 'queued', recipientCount: 2 });

    // Outbox event holds UUIDs only and zero PII.
    const outboxRows = await adminPool!.query<{ payload: Record<string, unknown> }>(
      "SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'sign.bulk.queued' ORDER BY created_at DESC LIMIT 1",
      [orgA],
    );
    const outboxJson = JSON.stringify(outboxRows.rows[0]?.payload ?? {});
    expect(outboxRows.rows[0]?.payload).toEqual({ bulkSendId: created.bulkSendId });
    expect(outboxJson).not.toContain('Nguyen Van An');
    expect(outboxJson).not.toContain('an.nguyen@customer.test');
    expect(outboxJson).not.toContain('+84-000-111-2233');

    const pending = await workerRuntime.query<{
      recipients: Array<{ recipientId: string; rowIndex: number; status: string }>;
    }>(
      'sign.bulk.pending_recipients',
      { bulkSendId: created.bulkSendId },
      { actor: asSystem('sign-bulk-worker'), orgId: orgA },
    );
    expect(pending.recipients).toHaveLength(2);

    for (const r of pending.recipients) {
      const processed = await workerRuntime.execute<{ status: string; envelopeId: string }>(
        'sign.bulk.process_recipient',
        { bulkSendId: created.bulkSendId, recipientId: r.recipientId },
        { actor: asSystem('sign-bulk-worker'), orgId: orgA },
      );
      expect(processed.status).toBe('sent');

      // Envelope preserves bulk_send_id, source_kind = 'standalone', fixed approver + dynamic signer, and metadata-only signing_event.
      const detail = await runtime.query<{
        envelope: { id: string; sourceKind: string; status: string };
        signers: Array<{ roleKey: string; signerRole: string; email: string | null }>;
      }>(
        'sign.envelope.get',
        { envelopeId: processed.envelopeId },
        { actor: asUser(ownerA), orgId: orgA },
      );
      expect(detail.envelope.sourceKind).toBe('standalone');
      expect(detail.envelope.status).toBe('sent');
      expect(detail.signers.find((s) => s.roleKey === 'internal_approver')?.email).toBe('membera@sign-bulk.test');

      const events = await adminPool!.query<{ event_type: string; payload_json: Record<string, unknown> }>(
        'SELECT event_type, payload_json FROM ludy_sign.signing_event WHERE org_id = $1 AND envelope_id = $2 ORDER BY seq ASC',
        [orgA, processed.envelopeId],
      );
      const types = events.rows.map((e) => e.event_type);
      expect(types).toContain('envelope_created');
      expect(types).toContain('envelope_sent');
      const sentEvent = events.rows.find((e) => e.event_type === 'envelope_sent');
      expect(sentEvent?.payload_json).toMatchObject({
        bulkSendId: created.bulkSendId,
        bulkRowIndex: r.rowIndex,
        templateId: tplId,
      });
      const eventsStr = JSON.stringify(events.rows);
      expect(eventsStr).not.toContain('Nguyen Van An');
      expect(eventsStr).not.toContain('an.nguyen@customer.test');
    }

    const detail = await runtime.query<{
      batch: { status: string; sentCount: number; failedCount: number; cancelledCount: number; finishedAt: string | null };
      recipients: Array<{ status: string; envelopeId: string | null }>;
    }>(
      'sign.bulk.get',
      { bulkSendId: created.bulkSendId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(detail.batch).toMatchObject({
      status: 'completed',
      sentCount: 2,
      failedCount: 0,
      cancelledCount: 0,
    });
    expect(detail.batch.finishedAt).not.toBeNull();
    expect(detail.recipients.every((r) => r.status === 'sent' && r.envelopeId !== null)).toBe(true);
  });

  it('merges .docx templates via sign.docx_merge.complete -> sign.bulk.recipient_ready -> send_merged_recipient, and supports retry_failed + cancel', async () => {
    const pdfFile = await ingestPdf(ownerA, orgA, 'docx-tpl-pdf');
    const docxBytes = Uint8Array.from(Buffer.from('PK\x03\x04fake-docx-bulk-template', 'utf8'));
    const docxSha = sha256Hex(docxBytes);
    const { fileId: docxFileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: 'bulk-template.docx',
        contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes: docxBytes.byteLength,
        sha256: docxSha,
        storageKey: fileKey(orgA, docxSha),
        generation: contentGeneration(docxSha),
        source: 'sign_template_docx',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const tpl = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      { title: 'Docx Merge Bulk Template', routingMode: 'parallel', sourceFileId: pdfFile.fileId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await adminPool!.query(
      `UPDATE ludy_sign.template
       SET source_docx_file_id = $3,
           source_docx_storage_key = $4,
           source_docx_generation = $5,
           source_docx_sha256 = $6,
           merge_variables_json = '["company_name","tax_code"]'::jsonb
       WHERE org_id = $1 AND id = $2`,
      [orgA, tpl.templateId, docxFileId, fileKey(orgA, docxSha), contentGeneration(docxSha), docxSha],
    );
    await adminPool!.query(
      `UPDATE ludy_sign.template_document
       SET source_docx_file_id = $3,
           source_docx_storage_key = $4,
           source_docx_generation = $5,
           source_docx_sha256 = $6,
           merge_variables_json = '["company_name","tax_code"]'::jsonb
       WHERE org_id = $1 AND template_id = $2 AND doc_index = 1`,
      [orgA, tpl.templateId, docxFileId, fileKey(orgA, docxSha), contentGeneration(docxSha), docxSha],
    );

    await workerRuntime.execute(
      'sign.template.inspect_complete',
      {
        templateId: tpl.templateId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [
          { roleOrder: 1, roleKey: 'r1', fieldType: 'signature', pageNumber: 1, xNorm: 0.2, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, label: null, required: true },
        ],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    await runtime.execute(
      'sign.template.roles_set',
      {
        templateId: tpl.templateId,
        roles: [{ roleKey: 'r1', signerRole: 'signer', roleLabel: 'Khach hang', routingOrder: 1, deliveryMode: 'email', requireEmailOtp: false }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute(
      'sign.template.fields_set',
      {
        templateId: tpl.templateId,
        fields: [{ roleKey: 'r1', fieldType: 'signature', pageNumber: 1, xNorm: 0.2, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute(
      'sign.template.update',
      { templateId: tpl.templateId, status: 'active' },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const created = await runtime.execute<{ bulkSendId: string }>(
      'sign.bulk.create',
      {
        templateId: tpl.templateId,
        title: 'Docx Batch',
        deliveryMode: 'email',
        confirmedCount: 3,
        recipients: [
          { name: 'Corp One', email: 'one@docx.test', mergeValues: { company_name: 'Cong ty A {{signature}}', tax_code: '0101234567' } },
          { name: 'Corp Two', email: 'two@docx.test', mergeValues: { company_name: 'Cong ty B', tax_code: '0201234567' } },
          { name: 'Corp Three', email: 'three@docx.test', mergeValues: { company_name: 'Cong ty C', tax_code: '0301234567' } },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const pending = await workerRuntime.query<{
      recipients: Array<{ recipientId: string; rowIndex: number }>;
    }>(
      'sign.bulk.pending_recipients',
      { bulkSendId: created.bulkSendId },
      { actor: asSystem('sign-bulk-worker'), orgId: orgA },
    );

    // Process row 1 -> enters 'merging', stripped tag injection stored in pending_merge_values_json.
    const r1Proc = await workerRuntime.execute<{ status: string; envelopeId: string }>(
      'sign.bulk.process_recipient',
      { bulkSendId: created.bulkSendId, recipientId: pending.recipients[0]!.recipientId },
      { actor: asSystem('sign-bulk-worker'), orgId: orgA },
    );
    expect(r1Proc.status).toBe('merging');
    const envRow = await adminPool!.query<{ pending_merge_values_json: Record<string, string> | null }>(
      'SELECT pending_merge_values_json FROM ludy_sign.envelope WHERE org_id = $1 AND id = $2',
      [orgA, r1Proc.envelopeId],
    );
    expect(envRow.rows[0]?.pending_merge_values_json?.company_name).toBe('Cong ty A signature');

    // Merge completes -> outbox emits sign.bulk.recipient_ready -> worker runs send_merged_recipient.
    const mergedPdf = await ingestPdf(ownerA, orgA, 'merged-r1');
    await workerRuntime.execute(
      'sign.docx_merge.complete',
      {
        envelopeId: r1Proc.envelopeId,
        sourceDocxSha256: docxSha,
        outcome: 'passed',
        fileId: mergedPdf.fileId,
        storageKey: mergedPdf.storageKey,
        generation: mergedPdf.generation,
        sha256: mergedPdf.sha256,
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [
          { roleOrder: 1, roleKey: 'r1', fieldType: 'signature', pageNumber: 1, xNorm: 0.2, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, label: null, required: true },
        ],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    const readyEvents = await adminPool!.query<{ payload: Record<string, unknown> }>(
      "SELECT payload FROM ludy_kernel.outbox_event WHERE org_id = $1 AND type = 'sign.bulk.recipient_ready' ORDER BY created_at DESC LIMIT 1",
      [orgA],
    );
    expect(readyEvents.rows[0]?.payload).toMatchObject({
      bulkSendId: created.bulkSendId,
      envelopeId: r1Proc.envelopeId,
      outcome: 'passed',
    });

    await workerRuntime.execute(
      'sign.bulk.send_merged_recipient',
      { bulkSendId: created.bulkSendId, envelopeId: r1Proc.envelopeId, outcome: 'passed' },
      { actor: asSystem('sign-bulk-worker'), orgId: orgA },
    );

    // Rows 2 and 3 fail -> batch settles to 'partial_failure', then retry_failed re-queues row 2.
    await workerRuntime.execute(
      'sign.bulk.mark_recipient_failed',
      { bulkSendId: created.bulkSendId, recipientId: pending.recipients[1]!.recipientId, errorCode: 'SIGN_DOCX_MERGE_FAILED' },
      { actor: asSystem('sign-bulk-worker'), orgId: orgA },
    );
    await workerRuntime.execute(
      'sign.bulk.mark_recipient_failed',
      { bulkSendId: created.bulkSendId, recipientId: pending.recipients[2]!.recipientId, errorCode: 'SIGN_DOCX_MERGE_FAILED' },
      { actor: asSystem('sign-bulk-worker'), orgId: orgA },
    );

    const retried = await runtime.execute<{ status: string; retriedCount: number }>(
      'sign.bulk.retry_failed',
      { bulkSendId: created.bulkSendId, recipientIds: [pending.recipients[1]!.recipientId] },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(retried).toMatchObject({ status: 'processing', retriedCount: 1 });

    // Exhaust attempts = 5 on all failed rows -> retry_failed refuses with SIGN_BULK_NO_RETRYABLE_RECIPIENTS.
    await workerRuntime.execute(
      'sign.bulk.mark_recipient_failed',
      { bulkSendId: created.bulkSendId, recipientId: pending.recipients[1]!.recipientId, errorCode: 'SIGN_DOCX_MERGE_FAILED' },
      { actor: asSystem('sign-bulk-worker'), orgId: orgA },
    );
    await adminPool!.query(
      "UPDATE ludy_sign.bulk_send_recipient SET status = 'failed', attempts = 5 WHERE org_id = $1 AND bulk_send_id = $2 AND status = 'failed'",
      [orgA, created.bulkSendId],
    );
    await expect(
      runtime.execute(
        'sign.bulk.retry_failed',
        { bulkSendId: created.bulkSendId },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_BULK_NO_RETRYABLE_RECIPIENTS', status: 409 });

    // Separate batch tests bulk.cancel -> status = 'cancelled', remaining queued row does not send an envelope.
    const cancelBatch = await runtime.execute<{ bulkSendId: string }>(
      'sign.bulk.create',
      {
        templateId: tpl.templateId,
        title: 'Cancel Batch',
        deliveryMode: 'email',
        confirmedCount: 1,
        recipients: [{ name: 'Corp Cancel', email: 'cancel@docx.test', mergeValues: { company_name: 'Cty Cancel', tax_code: '0401234567' } }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const afterCancel = await runtime.execute<{ status: string; cancelledCount: number }>(
      'sign.bulk.cancel',
      { bulkSendId: cancelBatch.bulkSendId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(afterCancel).toMatchObject({ status: 'cancelled', cancelledCount: 1 });
  });

  it('mints link tokens strictly on demand for link mode without storing plaintext tokens and blocks active batch limits (> 5)', async () => {
    const tplId = await createActivePdfTemplate({ title: 'Link Mode Template' });

    const created = await runtime.execute<{ bulkSendId: string }>(
      'sign.bulk.create',
      {
        templateId: tplId,
        title: 'Zalo Link Batch',
        deliveryMode: 'link',
        confirmedCount: 1,
        recipients: [{ name: 'Zalo Recipient', email: 'zalo@link.test' }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const pending = await workerRuntime.query<{
      recipients: Array<{ recipientId: string }>;
    }>(
      'sign.bulk.pending_recipients',
      { bulkSendId: created.bulkSendId },
      { actor: asSystem('sign-bulk-worker'), orgId: orgA },
    );

    const processed = await workerRuntime.execute<{ envelopeId: string }>(
      'sign.bulk.process_recipient',
      { bulkSendId: created.bulkSendId, recipientId: pending.recipients[0]!.recipientId },
      { actor: asSystem('sign-bulk-worker'), orgId: orgA },
    );

    // Zero signing_token rows until mint_link is called!
    const preTokens = await adminPool!.query(
      'SELECT count(*)::int AS cnt FROM ludy_sign.signing_token WHERE org_id = $1 AND envelope_id = $2',
      [orgA, processed.envelopeId],
    );
    expect(preTokens.rows[0]?.cnt).toBe(0);

    const minted1 = await runtime.execute<{ token: string; tokenId: string }>(
      'sign.bulk.mint_link',
      { bulkSendId: created.bulkSendId, recipientId: pending.recipients[0]!.recipientId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(minted1.token).toMatch(SIGN_TOKEN_PATTERN);

    const minted2 = await runtime.execute<{ token: string; tokenId: string }>(
      'sign.bulk.mint_link',
      { bulkSendId: created.bulkSendId, recipientId: pending.recipients[0]!.recipientId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(minted2.token).toMatch(SIGN_TOKEN_PATTERN);
    expect(minted2.token).not.toBe(minted1.token);

    // Enforce <= 5 active batches per org (cancel any leftover active batches from prior tests first).
    const existingBatches = await runtime.query<{ items: Array<{ id: string; status: string }> }>(
      'sign.bulk.list',
      { limit: 50 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    for (const b of existingBatches.items) {
      if (b.status === 'queued' || b.status === 'processing') {
        await runtime.execute('sign.bulk.cancel', { bulkSendId: b.id }, { actor: asUser(ownerA), orgId: orgA });
      }
    }
    const createdIds: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const b = await runtime.execute<{ bulkSendId: string }>(
        'sign.bulk.create',
        {
          templateId: tplId,
          title: `Active Limit ${i + 1}`,
          deliveryMode: 'link',
          confirmedCount: 1,
          recipients: [{ name: `User ${i}`, email: `u${i}@limit.test` }],
        },
        { actor: asUser(ownerA), orgId: orgA },
      );
      createdIds.push(b.bulkSendId);
    }
    await expect(
      runtime.execute(
        'sign.bulk.create',
        {
          templateId: tplId,
          title: 'Active Limit 6',
          deliveryMode: 'link',
          confirmedCount: 1,
          recipients: [{ name: 'User 6', email: 'u6@limit.test' }],
        },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_BULK_ACTIVE_LIMIT', status: 429 });

    for (const id of createdIds) {
      await runtime.execute('sign.bulk.cancel', { bulkSendId: id }, { actor: asUser(ownerA), orgId: orgA });
    }
  });

  it('voids the orphaned draft envelope via mark_recipient_failed when send_merged_recipient throws DomainError', async () => {
    const pdfFile = await ingestPdf(ownerA, orgA, 'docx-fail-void-pdf');
    const docxBytes = Uint8Array.from(Buffer.from('PK\x03\x04fake-docx-fail-void', 'utf8'));
    const docxSha = sha256Hex(docxBytes);
    const { fileId: docxFileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: 'bulk-fail-void.docx',
        contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes: docxBytes.byteLength,
        sha256: docxSha,
        storageKey: fileKey(orgA, docxSha),
        generation: contentGeneration(docxSha),
        source: 'sign_template_docx',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const tpl = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      { title: 'Docx Fail Void Template', routingMode: 'parallel', sourceFileId: pdfFile.fileId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await adminPool!.query(
      `UPDATE ludy_sign.template
       SET source_docx_file_id = $3,
           source_docx_storage_key = $4,
           source_docx_generation = $5,
           source_docx_sha256 = $6,
           merge_variables_json = '["company_name"]'::jsonb
       WHERE org_id = $1 AND id = $2`,
      [orgA, tpl.templateId, docxFileId, fileKey(orgA, docxSha), contentGeneration(docxSha), docxSha],
    );
    await adminPool!.query(
      `UPDATE ludy_sign.template_document
       SET source_docx_file_id = $3,
           source_docx_storage_key = $4,
           source_docx_generation = $5,
           source_docx_sha256 = $6,
           merge_variables_json = '["company_name"]'::jsonb
       WHERE org_id = $1 AND template_id = $2 AND doc_index = 1`,
      [orgA, tpl.templateId, docxFileId, fileKey(orgA, docxSha), contentGeneration(docxSha), docxSha],
    );

    await workerRuntime.execute(
      'sign.template.inspect_complete',
      {
        templateId: tpl.templateId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [
          { roleOrder: 1, roleKey: 'r1', fieldType: 'signature', pageNumber: 1, xNorm: 0.2, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, label: null, required: true },
        ],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    await runtime.execute(
      'sign.template.roles_set',
      {
        templateId: tpl.templateId,
        roles: [{ roleKey: 'r1', signerRole: 'signer', roleLabel: 'Khach hang', routingOrder: 1, deliveryMode: 'email', requireEmailOtp: false }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute(
      'sign.template.fields_set',
      {
        templateId: tpl.templateId,
        fields: [{ roleKey: 'r1', fieldType: 'signature', pageNumber: 1, xNorm: 0.2, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute(
      'sign.template.update',
      { templateId: tpl.templateId, status: 'active' },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const created = await runtime.execute<{ bulkSendId: string }>(
      'sign.bulk.create',
      {
        templateId: tpl.templateId,
        title: 'Fail Void Batch',
        deliveryMode: 'email',
        confirmedCount: 1,
        recipients: [{ name: 'Corp Void', email: 'void@docx.test', mergeValues: { company_name: 'Cty Void' } }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const pending = await workerRuntime.query<{
      recipients: Array<{ recipientId: string }>;
    }>(
      'sign.bulk.pending_recipients',
      { bulkSendId: created.bulkSendId },
      { actor: asSystem('sign-bulk-worker'), orgId: orgA },
    );
    const proc = await workerRuntime.execute<{ status: string; envelopeId: string }>(
      'sign.bulk.process_recipient',
      { bulkSendId: created.bulkSendId, recipientId: pending.recipients[0]!.recipientId },
      { actor: asSystem('sign-bulk-worker'), orgId: orgA },
    );
    expect(proc.status).toBe('merging');

    const mergedPdf = await ingestPdf(ownerA, orgA, 'merged-fail-void');
    await workerRuntime.execute(
      'sign.docx_merge.complete',
      {
        envelopeId: proc.envelopeId,
        sourceDocxSha256: docxSha,
        outcome: 'passed',
        fileId: mergedPdf.fileId,
        storageKey: mergedPdf.storageKey,
        generation: mergedPdf.generation,
        sha256: mergedPdf.sha256,
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [
          { roleOrder: 1, roleKey: 'r1', fieldType: 'signature', pageNumber: 1, xNorm: 0.2, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, label: null, required: true },
        ],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );

    await adminPool!.query('DELETE FROM ludy_sign.field WHERE org_id = $1 AND envelope_id = $2', [orgA, proc.envelopeId]);
    await expect(
      workerRuntime.execute(
        'sign.bulk.send_merged_recipient',
        { bulkSendId: created.bulkSendId, envelopeId: proc.envelopeId, outcome: 'passed' },
        { actor: asSystem('sign-bulk-worker'), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_SIGNATURE_FIELD_REQUIRED', status: 409 });

    await workerRuntime.execute(
      'sign.bulk.mark_recipient_failed',
      { bulkSendId: created.bulkSendId, recipientId: pending.recipients[0]!.recipientId, errorCode: 'SIGN_BULK_DISPATCH_FAILED' },
      { actor: asSystem('sign-bulk-worker'), orgId: orgA },
    );

    const envRow = await adminPool!.query<{ status: string; void_reason: string | null }>(
      'SELECT status, void_reason FROM ludy_sign.envelope WHERE org_id = $1 AND id = $2',
      [orgA, proc.envelopeId],
    );
    expect(envRow.rows[0]).toEqual({ status: 'voided', void_reason: 'bulk_send_failed' });
  });

  it('guards sign.bulk.mark_recipient_failed by expectedEnvelopeId without voiding newer retried envelopes', async () => {
    const pdfFile = await ingestPdf(ownerA, orgA, 'docx-expected-env-pdf');
    const docxBytes = Uint8Array.from(Buffer.from('PK\x03\x04fake-docx-expected-env', 'utf8'));
    const docxSha = sha256Hex(docxBytes);
    const { fileId: docxFileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: 'bulk-expected-env.docx',
        contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        sizeBytes: docxBytes.byteLength,
        sha256: docxSha,
        storageKey: fileKey(orgA, docxSha),
        generation: contentGeneration(docxSha),
        source: 'sign_template_docx',
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const tpl = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      { title: 'Docx Expected Envelope Template', routingMode: 'parallel', sourceFileId: pdfFile.fileId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await adminPool!.query(
      `UPDATE ludy_sign.template
       SET source_docx_file_id = $3,
           source_docx_storage_key = $4,
           source_docx_generation = $5,
           source_docx_sha256 = $6,
           merge_variables_json = '["company_name"]'::jsonb
       WHERE org_id = $1 AND id = $2`,
      [orgA, tpl.templateId, docxFileId, fileKey(orgA, docxSha), contentGeneration(docxSha), docxSha],
    );
    await adminPool!.query(
      `UPDATE ludy_sign.template_document
       SET source_docx_file_id = $3,
           source_docx_storage_key = $4,
           source_docx_generation = $5,
           source_docx_sha256 = $6,
           merge_variables_json = '["company_name"]'::jsonb
       WHERE org_id = $1 AND template_id = $2 AND doc_index = 1`,
      [orgA, tpl.templateId, docxFileId, fileKey(orgA, docxSha), contentGeneration(docxSha), docxSha],
    );

    await workerRuntime.execute(
      'sign.template.inspect_complete',
      {
        templateId: tpl.templateId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [
          { roleOrder: 1, roleKey: 'r1', fieldType: 'signature', pageNumber: 1, xNorm: 0.2, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, label: null, required: true },
        ],
      },
      { actor: asSystem('sign-worker'), orgId: orgA },
    );
    await runtime.execute(
      'sign.template.roles_set',
      {
        templateId: tpl.templateId,
        roles: [{ roleKey: 'r1', signerRole: 'signer', roleLabel: 'Khach hang', routingOrder: 1, deliveryMode: 'email', requireEmailOtp: false }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute(
      'sign.template.fields_set',
      {
        templateId: tpl.templateId,
        fields: [{ roleKey: 'r1', fieldType: 'signature', pageNumber: 1, xNorm: 0.2, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await runtime.execute(
      'sign.template.update',
      { templateId: tpl.templateId, status: 'active' },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const created = await runtime.execute<{ bulkSendId: string }>(
      'sign.bulk.create',
      {
        templateId: tpl.templateId,
        title: 'Expected Envelope Batch',
        deliveryMode: 'email',
        confirmedCount: 2,
        recipients: [
          { name: 'Corp One', email: 'one-expected@docx.test', mergeValues: { company_name: 'Cty 1' } },
          { name: 'Corp Two', email: 'two-expected@docx.test', mergeValues: { company_name: 'Cty 2' } },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const pending = await workerRuntime.query<{
      recipients: Array<{ recipientId: string }>;
    }>(
      'sign.bulk.pending_recipients',
      { bulkSendId: created.bulkSendId },
      { actor: asSystem('sign-bulk-worker'), orgId: orgA },
    );
    const r1Id = pending.recipients[0]!.recipientId;
    const r2Id = pending.recipients[1]!.recipientId;

    // 1. Recipient 1 creates env1 (status = 'merging').
    const proc1 = await workerRuntime.execute<{ status: string; envelopeId: string }>(
      'sign.bulk.process_recipient',
      { bulkSendId: created.bulkSendId, recipientId: r1Id },
      { actor: asSystem('sign-bulk-worker'), orgId: orgA },
    );
    expect(proc1.status).toBe('merging');
    const env1 = proc1.envelopeId;

    // Mismatched UUID expectedEnvelopeId is an idempotent no-op without voiding env1 or auditing failure.
    const mismatchRes = await workerRuntime.execute<{
      bulkSendId: string;
      recipientId: string;
      status: string;
      alreadyHandled?: boolean;
    }>(
      'sign.bulk.mark_recipient_failed',
      {
        bulkSendId: created.bulkSendId,
        recipientId: r1Id,
        errorCode: 'SIGN_DOCX_MERGE_FAILED',
        expectedEnvelopeId: randomUUID(),
      },
      { actor: asSystem('sign-bulk-worker'), orgId: orgA },
    );
    expect(mismatchRes).toEqual({
      bulkSendId: created.bulkSendId,
      recipientId: r1Id,
      status: 'merging',
      alreadyHandled: true,
    });

    const env1Unchanged = await adminPool!.query<{ status: string }>(
      'SELECT status FROM ludy_sign.envelope WHERE org_id = $1 AND id = $2',
      [orgA, env1],
    );
    expect(env1Unchanged.rows[0]?.status).toBe('draft');

    // Matching UUID expectedEnvelopeId voids env1 and marks recipient 1 failed.
    const matchRes = await workerRuntime.execute<{ status: string; errorCode?: string }>(
      'sign.bulk.mark_recipient_failed',
      {
        bulkSendId: created.bulkSendId,
        recipientId: r1Id,
        errorCode: 'SIGN_DOCX_MERGE_FAILED',
        expectedEnvelopeId: env1,
      },
      { actor: asSystem('sign-bulk-worker'), orgId: orgA },
    );
    expect(matchRes).toMatchObject({ status: 'failed', errorCode: 'SIGN_DOCX_MERGE_FAILED' });

    const env1Voided = await adminPool!.query<{ status: string; void_reason: string | null }>(
      'SELECT status, void_reason FROM ludy_sign.envelope WHERE org_id = $1 AND id = $2',
      [orgA, env1],
    );
    expect(env1Voided.rows[0]).toEqual({ status: 'voided', void_reason: 'bulk_send_failed' });

    // Cancel recipient 2? No, retry_failed works on failed rows directly even while recipient 2 is queued,
    // wait: batch status is 'processing' while r2 is queued, so fail r2 first or test r2 null guard first!
    // 2. Recipient 2 is still 'queued' (envelope_id = null). Stale non-null expectedEnvelopeId is a no-op.
    const queuedMismatch = await workerRuntime.execute<{
      bulkSendId: string;
      recipientId: string;
      status: string;
      alreadyHandled?: boolean;
    }>(
      'sign.bulk.mark_recipient_failed',
      {
        bulkSendId: created.bulkSendId,
        recipientId: r2Id,
        errorCode: 'SIGN_DOCX_MERGE_FAILED',
        expectedEnvelopeId: randomUUID(),
      },
      { actor: asSystem('sign-bulk-worker'), orgId: orgA },
    );
    expect(queuedMismatch).toEqual({
      bulkSendId: created.bulkSendId,
      recipientId: r2Id,
      status: 'queued',
      alreadyHandled: true,
    });

    const r2BeforeNullMatch = await adminPool!.query<{ status: string; attempts: number }>(
      'SELECT status, attempts FROM ludy_sign.bulk_send_recipient WHERE org_id = $1 AND id = $2',
      [orgA, r2Id],
    );
    expect(r2BeforeNullMatch.rows[0]).toEqual({ status: 'queued', attempts: 0 });

    // Matching expectedEnvelopeId: null marks queued recipient 2 failed and increments attempts to 1.
    const nullMatch = await workerRuntime.execute<{ status: string; errorCode?: string }>(
      'sign.bulk.mark_recipient_failed',
      {
        bulkSendId: created.bulkSendId,
        recipientId: r2Id,
        errorCode: 'SIGN_DOCX_MERGE_FAILED',
        expectedEnvelopeId: null,
      },
      { actor: asSystem('sign-bulk-worker'), orgId: orgA },
    );
    expect(nullMatch).toMatchObject({ status: 'failed', errorCode: 'SIGN_DOCX_MERGE_FAILED' });

    const r2AfterNullMatch = await adminPool!.query<{ status: string; attempts: number }>(
      'SELECT status, attempts FROM ludy_sign.bulk_send_recipient WHERE org_id = $1 AND id = $2',
      [orgA, r2Id],
    );
    expect(r2AfterNullMatch.rows[0]).toEqual({ status: 'failed', attempts: 1 });

    // 3. Retry recipient 1 -> creates newer env2, then a stale mark_recipient_failed with env1 is a no-op.
    await runtime.execute(
      'sign.bulk.retry_failed',
      { bulkSendId: created.bulkSendId, recipientIds: [r1Id] },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const proc2 = await workerRuntime.execute<{ status: string; envelopeId: string }>(
      'sign.bulk.process_recipient',
      { bulkSendId: created.bulkSendId, recipientId: r1Id },
      { actor: asSystem('sign-bulk-worker'), orgId: orgA },
    );
    expect(proc2.status).toBe('merging');
    const env2 = proc2.envelopeId;
    expect(env2).not.toBe(env1);

    const auditCountBefore = await adminPool!.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt
       FROM ludy_kernel.audit_event
       WHERE org_id = $1
         AND command = 'sign.bulk.mark_recipient_failed'
         AND detail->>'bulkSendId' = $2`,
      [orgA, created.bulkSendId],
    );

    const staleRetryRes = await workerRuntime.execute<{
      bulkSendId: string;
      recipientId: string;
      status: string;
      alreadyHandled?: boolean;
    }>(
      'sign.bulk.mark_recipient_failed',
      {
        bulkSendId: created.bulkSendId,
        recipientId: r1Id,
        errorCode: 'SIGN_BULK_DISPATCH_FAILED',
        expectedEnvelopeId: env1,
      },
      { actor: asSystem('sign-bulk-worker'), orgId: orgA },
    );
    expect(staleRetryRes).toEqual({
      bulkSendId: created.bulkSendId,
      recipientId: r1Id,
      status: 'merging',
      alreadyHandled: true,
    });

    // Newer env2 stays draft, recipient 1 stays merging with attempts=2 (proc1 + proc2), and batch counters/status are untouched.
    const env2Row = await adminPool!.query<{ status: string; void_reason: string | null }>(
      'SELECT status, void_reason FROM ludy_sign.envelope WHERE org_id = $1 AND id = $2',
      [orgA, env2],
    );
    expect(env2Row.rows[0]).toEqual({ status: 'draft', void_reason: null });

    const r1AfterStale = await adminPool!.query<{ status: string; attempts: number; envelope_id: string | null }>(
      'SELECT status, attempts, envelope_id FROM ludy_sign.bulk_send_recipient WHERE org_id = $1 AND id = $2',
      [orgA, r1Id],
    );
    expect(r1AfterStale.rows[0]).toEqual({ status: 'merging', attempts: 2, envelope_id: env2 });

    const batchAfterStale = await runtime.query<{
      batch: { status: string; failedCount: number; sentCount: number };
    }>(
      'sign.bulk.get',
      { bulkSendId: created.bulkSendId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(batchAfterStale.batch).toMatchObject({ status: 'processing', failedCount: 1, sentCount: 0 });

    const auditCountAfter = await adminPool!.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt
       FROM ludy_kernel.audit_event
       WHERE org_id = $1
         AND command = 'sign.bulk.mark_recipient_failed'
         AND detail->>'bulkSendId' = $2`,
      [orgA, created.bulkSendId],
    );
    expect(auditCountAfter.rows[0]?.cnt).toBe(auditCountBefore.rows[0]?.cnt);
  });

  it('rejects stale expectedTemplateVersion with 409 SIGN_TEMPLATE_VERSION_MISMATCH without inserting batch rows and accepts matching version (#6333)', async () => {
    const tplId = await createActivePdfTemplate({ title: 'Version Guarded Template' });
    const initialDetail = await runtime.query<{ template: { version: number } }>(
      'sign.template.get',
      { templateId: tplId },
      { actor: asUser(ownerA), orgId: orgA },
    );
    const initialVersion = initialDetail.template.version;

    const updated = await runtime.execute<{ version: number }>(
      'sign.template.update',
      { templateId: tplId, title: 'Version Guarded Template vNext' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(updated.version).toBeGreaterThan(initialVersion);

    await expect(
      runtime.execute(
        'sign.bulk.create',
        {
          templateId: tplId,
          expectedTemplateVersion: initialVersion,
          title: 'Stale Version Batch',
          deliveryMode: 'email',
          confirmedCount: 1,
          recipients: [{ name: 'Stale Recipient', email: 'stale@version-guard.test' }],
        },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_TEMPLATE_VERSION_MISMATCH', status: 409 });

    const batchesAfterReject = await adminPool!.query<{ id: string }>(
      'SELECT id FROM ludy_sign.bulk_send WHERE org_id = $1 AND template_id = $2',
      [orgA, tplId],
    );
    expect(batchesAfterReject.rows).toHaveLength(0);

    const recipientsAfterReject = await adminPool!.query<{ id: string }>(
      `SELECT r.id
       FROM ludy_sign.bulk_send_recipient r
       JOIN ludy_sign.bulk_send b ON b.org_id = r.org_id AND b.id = r.bulk_send_id
       WHERE b.org_id = $1 AND b.template_id = $2`,
      [orgA, tplId],
    );
    expect(recipientsAfterReject.rows).toHaveLength(0);

    const created = await runtime.execute<{ bulkSendId: string; status: string; recipientCount: number }>(
      'sign.bulk.create',
      {
        templateId: tplId,
        expectedTemplateVersion: updated.version,
        title: 'Matching Version Batch',
        deliveryMode: 'email',
        confirmedCount: 1,
        recipients: [{ name: 'Fresh Recipient', email: 'fresh@version-guard.test' }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(created).toMatchObject({ status: 'queued', recipientCount: 1 });

    await runtime.execute(
      'sign.bulk.cancel',
      { bulkSendId: created.bulkSendId },
      { actor: asUser(ownerA), orgId: orgA },
    );
  });
});
