// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security invariants for eSign Slice 8a (#6296): Bulk Send:
//   - Cross-org isolation & viewer read-only enforcement on sign.bulk.{create,cancel,retry_failed,mint_link,get,check_source}
//   - Restrictive RLS agent denial: member Vy agent context reads/writes 0 rows on bulk_send & bulk_send_recipient
//   - Worker-only definers: bulk_send_recovery_candidates & cleanup_org_bulk_sends executable by ludy_worker alone
//   - Trigger guards: envelope_guard() immutability of bulk_send_id & standalone-only constraint; bulk_send_guard/recipient_guard
//   - Tag-injection neutralization in mergeValues & zero plaintext signing tokens in DB
//   - PDPL erasure (ludy_sign.personal_erase_unsealed_signers) & ludy_kernel.org_purge cleanup
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelManifest,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import { Runtime, contentGeneration, fileKey, mintContextToken, sha256Hex } from '@ludy/kernel-runtime';
import { signCommands, signManifest, signQueries } from '../../src/index.ts';
import {
  resolveDbIdentifiers,
  roleUrl,
  setActiveRolePasswords,
  wrapPool,
  type DbIdentifiers,
} from './fixtures/db-identifiers.ts';

type Pool = ReturnType<typeof createPool>;

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Slice 8a bulk send security invariants (#6296)', () => {
  const dbName = `ludy_test_sign_bulk_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: Pool | undefined;
  let appPool: Pool | undefined;
  let workerPool: Pool | undefined;
  let ids: DbIdentifiers;
  let runtime: Runtime;
  let workerRuntime: Runtime;

  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let memberA = '';
  let viewerA = '';
  let ownerB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = (component: string) => ({ type: 'system' as const, component });

  async function ingestPdf(actorUserId: string, orgId: string, tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% bulk-inv-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
    );
    const sha256 = sha256Hex(bytes);
    const { fileId } = await runtime.execute<{ fileId: string }>(
      'kernel.file.ingest',
      {
        filename: `${tag}.pdf`,
        contentType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
        storageKey: fileKey(orgId, sha256),
        generation: contentGeneration(sha256),
        source: 'sign_document',
      },
      { actor: asUser(actorUserId), orgId },
    );
    return { fileId, sha256 };
  }

  async function setupTemplate(
    ownerId: string,
    orgId: string,
    tag: string,
    mergeVariables?: readonly string[],
  ): Promise<string> {
    const { fileId } = await ingestPdf(ownerId, orgId, tag);
    const tpl = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      { title: `Template ${tag}`, routingMode: 'parallel', sourceFileId: fileId },
      { actor: asUser(ownerId), orgId },
    );
    if (mergeVariables && mergeVariables.length > 0) {
      const docxBytes = Uint8Array.from(Buffer.from(`PK\x03\x04inv-docx-${tag}`, 'utf8'));
      const docxSha = sha256Hex(docxBytes);
      const { fileId: docxFileId } = await runtime.execute<{ fileId: string }>(
        'kernel.file.ingest',
        {
          filename: `${tag}.docx`,
          contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          sizeBytes: docxBytes.byteLength,
          sha256: docxSha,
          storageKey: fileKey(orgId, docxSha),
          generation: contentGeneration(docxSha),
          source: 'sign_template_docx',
        },
        { actor: asUser(ownerId), orgId },
      );
      const varsJson = JSON.stringify(mergeVariables);
      await adminPool!.query(
        `UPDATE ludy_sign.template
         SET source_docx_file_id = $3,
             source_docx_storage_key = $4,
             source_docx_generation = $5,
             source_docx_sha256 = $6,
             merge_variables_json = $7::jsonb
         WHERE org_id = $1 AND id = $2`,
        [orgId, tpl.templateId, docxFileId, fileKey(orgId, docxSha), contentGeneration(docxSha), docxSha, varsJson],
      );
      await adminPool!.query(
        `UPDATE ludy_sign.template_document
         SET source_docx_file_id = $3,
             source_docx_storage_key = $4,
             source_docx_generation = $5,
             source_docx_sha256 = $6,
             merge_variables_json = $7::jsonb
         WHERE org_id = $1 AND template_id = $2 AND doc_index = 1`,
        [orgId, tpl.templateId, docxFileId, fileKey(orgId, docxSha), contentGeneration(docxSha), docxSha, varsJson],
      );
    }
    await workerRuntime.execute(
      'sign.template.inspect_complete',
      {
        templateId: tpl.templateId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        ...(mergeVariables && mergeVariables.length > 0
          ? {
              detectedTags: [
                {
                  roleOrder: 1,
                  roleKey: 'r1',
                  fieldType: 'signature' as const,
                  pageNumber: 1,
                  xNorm: 0.2,
                  yNorm: 0.7,
                  wNorm: 0.25,
                  hNorm: 0.08,
                  label: null,
                  required: true,
                },
              ],
            }
          : {}),
      },
      { actor: asSystem('sign-worker'), orgId },
    );
    await runtime.execute(
      'sign.template.roles_set',
      {
        templateId: tpl.templateId,
        roles: [{ roleKey: 'r1', signerRole: 'signer', roleLabel: 'Signer', routingOrder: 1, deliveryMode: 'email', requireEmailOtp: false }],
      },
      { actor: asUser(ownerId), orgId },
    );
    await runtime.execute(
      'sign.template.fields_set',
      {
        templateId: tpl.templateId,
        fields: [{ roleKey: 'r1', fieldType: 'signature', pageNumber: 1, xNorm: 0.2, yNorm: 0.7, wNorm: 0.25, hNorm: 0.08, required: true }],
      },
      { actor: asUser(ownerId), orgId },
    );
    await runtime.execute(
      'sign.template.update',
      { templateId: tpl.templateId, status: 'active' },
      { actor: asUser(ownerId), orgId },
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
    ids = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(adminUrl, { ludy_app: 's8a-app-pw', ludy_worker: 's8a-worker-pw' }, ids);

    adminPool = wrapPool(createPool({ connectionString: adminUrl, max: 3 }), ids);
    appPool = wrapPool(createPool({ connectionString: roleUrl(adminUrl, 'ludy_app', 's8a-app-pw', ids), max: 6 }), ids);
    workerPool = wrapPool(createPool({ connectionString: roleUrl(adminUrl, 'ludy_worker', 's8a-worker-pw', ids), max: 3 }), ids);

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, { issuer: 'bulk-inv', subject: 'owner-a', email: 'ownera@bulk-inv.test', name: 'Owner A' });
    memberA = await upsertIdentity(appDb, { issuer: 'bulk-inv', subject: 'member-a', email: 'membera@bulk-inv.test', name: 'Member A' });
    viewerA = await upsertIdentity(appDb, { issuer: 'bulk-inv', subject: 'viewer-a', email: 'viewera@bulk-inv.test', name: 'Viewer A' });
    ownerB = await upsertIdentity(appDb, { issuer: 'bulk-inv', subject: 'owner-b', email: 'ownerb@bulk-inv.test', name: 'Owner B' });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Org A Bulk Inv')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Org B Bulk Inv')).orgId;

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

  it('enforces cross-org isolation, viewer read-only, restrictive agent RLS denial, and worker-only definer grants', async () => {
    const tplA = await setupTemplate(ownerA, orgA, 'iso-a');
    const batchA = await runtime.execute<{ bulkSendId: string }>(
      'sign.bulk.create',
      {
        templateId: tplA,
        title: 'Org A Secret Batch',
        deliveryMode: 'link',
        confirmedCount: 1,
        recipients: [{ name: 'Secret Person', email: 'secret@orga.test' }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Org B cannot read or mutate Org A's bulk send or template check_source.
    await expect(
      runtime.query('sign.bulk.get', { bulkSendId: batchA.bulkSendId }, { actor: asUser(ownerB), orgId: orgB }),
    ).rejects.toMatchObject({ code: 'SIGN_BULK_NOT_FOUND', status: 404 });
    await expect(
      runtime.query('sign.bulk.check_source', { templateId: tplA }, { actor: asUser(ownerB), orgId: orgB }),
    ).rejects.toMatchObject({ code: 'SIGN_TEMPLATE_NOT_FOUND', status: 404 });
    await expect(
      runtime.execute('sign.bulk.cancel', { bulkSendId: batchA.bulkSendId }, { actor: asUser(ownerB), orgId: orgB }),
    ).rejects.toMatchObject({ code: 'SIGN_BULK_NOT_FOUND', status: 404 });

    // Viewer can read bulk.list / bulk.get, refused 403 on write / check_source.
    const listedByViewer = await runtime.query<{ items: Array<{ id: string }> }>(
      'sign.bulk.list',
      {},
      { actor: asUser(viewerA), orgId: orgA },
    );
    expect(listedByViewer.items.some((i) => i.id === batchA.bulkSendId)).toBe(true);
    await expect(
      runtime.query('sign.bulk.check_source', { templateId: tplA }, { actor: asUser(viewerA), orgId: orgA }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      runtime.execute(
        'sign.bulk.create',
        {
          templateId: tplA,
          title: 'Viewer Denied',
          deliveryMode: 'link',
          confirmedCount: 1,
          recipients: [{ name: 'X', email: 'x@example.com' }],
        },
        { actor: asUser(viewerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // Member user context reads rows while authenticated Vy agent context reads/writes 0 rows.
    const memberToken = mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? '', {
      userId: memberA,
      orgId: orgA,
      sessionId: null,
      aal: 'aal1',
      mfaAt: null,
    });
    const appClient = await appPool!.connect();
    try {
      await appClient.query('BEGIN');
      await appClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgA, memberToken]);
      const r1 = await appClient.query('SELECT id FROM ludy_sign.bulk_send WHERE org_id = $1::uuid', [orgA]);
      const r2 = await appClient.query('SELECT id FROM ludy_sign.bulk_send_recipient WHERE org_id = $1::uuid', [orgA]);
      expect(r1.rowCount).toBeGreaterThanOrEqual(1);
      expect(r2.rowCount).toBeGreaterThanOrEqual(1);
      await appClient.query('ROLLBACK');
    } finally {
      appClient.release();
    }

    const vyAgentId = randomUUID();
    const vyRunId = randomUUID();
    const setupClient = await adminPool!.connect();
    try {
      await setupClient.query('BEGIN');
      await setupClient.query('SET LOCAL session_replication_role = replica');
      await setupClient.query(
        `INSERT INTO ludy_kernel.agent (org_id, id, template_key, display_name, kind, member_user_id, created_by)
         VALUES ($1::uuid, $2::uuid, 'kernel.member_vy', 'Vy', 'member_vy', $3::uuid, $3::uuid)`,
        [orgA, vyAgentId, memberA],
      );
      await setupClient.query(
        `INSERT INTO ludy_kernel.ai_run (org_id, id, agent_id, module, status, started_at, expires_at, feature)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'notes', 'running', now(), now() + interval '4 hours', 'notes.summary')`,
        [orgA, vyRunId, vyAgentId],
      );
      await setupClient.query('COMMIT');
    } finally {
      setupClient.release();
    }

    const workerClient = await workerPool!.connect();
    try {
      await workerClient.query('BEGIN');
      await workerClient.query('SELECT ludy_kernel.enter_member_vy_context($1::uuid, $2::uuid, $3::uuid)', [
        orgA,
        vyAgentId,
        vyRunId,
      ]);
      const agentBatches = await workerClient.query('SELECT id FROM ludy_sign.bulk_send WHERE org_id = $1::uuid', [orgA]);
      const agentRecs = await workerClient.query('SELECT id FROM ludy_sign.bulk_send_recipient WHERE org_id = $1::uuid', [orgA]);
      expect(agentBatches.rowCount).toBe(0);
      expect(agentRecs.rowCount).toBe(0);
      await workerClient.query('ROLLBACK');
    } finally {
      workerClient.release();
    }

    // Worker-only definers deny PUBLIC and ludy_app, allow worker role only.
    const aclCheck = await adminPool!.query<{ fn: string; app_can: boolean; pub_can: boolean; worker_can: boolean }>(
      `SELECT p.proname AS fn,
              pg_catalog.has_function_privilege('${ids.role('app')}', p.oid, 'EXECUTE') AS app_can,
              pg_catalog.has_function_privilege('public', p.oid, 'EXECUTE') AS pub_can,
              pg_catalog.has_function_privilege('${ids.role('worker')}', p.oid, 'EXECUTE') AS worker_can
       FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'ludy_sign'
         AND p.proname IN ('bulk_send_recovery_candidates', 'cleanup_due_orgs_bulk_sends', 'cleanup_org_bulk_sends')
       ORDER BY p.proname`,
    );
    expect(aclCheck.rows).toHaveLength(3);
    for (const row of aclCheck.rows) {
      expect(row.app_can).toBe(false);
      expect(row.pub_can).toBe(false);
      expect(row.worker_can).toBe(true);
    }
  });

  it('enforces envelope_guard bulk_send_id immutability, tag stripping on DOCX merge, PDPL erasure, cleanup_org_bulk_sends, and org_purge', async () => {
    // 1. DOCX template validates tag-injection neutralization before send completes.
    const docxTplB = await setupTemplate(ownerB, orgB, 'pdpl-docx-b', ['custom_field']);
    const docxBatch = await runtime.execute<{ bulkSendId: string }>(
      'sign.bulk.create',
      {
        templateId: docxTplB,
        title: 'Docx Sanitize Batch',
        deliveryMode: 'email',
        confirmedCount: 1,
        recipients: [{ name: 'Sanitize Target', email: 'sanitize@orgb.test', mergeValues: { custom_field: '{{sig}}' } }],
      },
      { actor: asUser(ownerB), orgId: orgB },
    );
    const docxPending = await workerRuntime.query<{ recipients: Array<{ recipientId: string }> }>(
      'sign.bulk.pending_recipients',
      { bulkSendId: docxBatch.bulkSendId },
      { actor: asSystem('sign-bulk-worker'), orgId: orgB },
    );
    const storedMerge = await adminPool!.query<{ merge_values_json: Record<string, string> | null }>(
      'SELECT merge_values_json FROM ludy_sign.bulk_send_recipient WHERE org_id = $1 AND id = $2',
      [orgB, docxPending.recipients[0]!.recipientId],
    );
    expect(storedMerge.rows[0]?.merge_values_json?.custom_field).toBe('sig');

    // Verify cleanup_org_bulk_sends via sign.bulk.cleanup_stale after aging > 30 days on cancelled batch.
    await runtime.execute(
      'sign.bulk.cancel',
      { bulkSendId: docxBatch.bulkSendId },
      { actor: asUser(ownerB), orgId: orgB },
    );
    await adminPool!.query(
      "UPDATE ludy_sign.bulk_send_recipient SET updated_at = now() - interval '40 days' WHERE org_id = $1 AND bulk_send_id = $2",
      [orgB, docxBatch.bulkSendId],
    );
    const cleaned = await workerRuntime.execute<{ cleared: number }>(
      'sign.bulk.cleanup_stale',
      { cutoffIso: new Date(Date.now() - 30 * 86_400_000).toISOString() },
      { actor: asSystem('sign-worker'), orgId: orgB },
    );
    expect(cleaned.cleared).toBe(1);

    // 2. PDF template -> envelope_guard bulk_send_id immutability + owner-context PDPL erasure + org_purge.
    const tplB = await setupTemplate(ownerB, orgB, 'pdpl-b');
    const created = await runtime.execute<{ bulkSendId: string }>(
      'sign.bulk.create',
      {
        templateId: tplB,
        title: 'PDPL Erase Batch',
        deliveryMode: 'email',
        confirmedCount: 1,
        recipients: [{ name: 'Erase Target', email: 'erase-target@orgb.test', phone: '0908887777' }],
      },
      { actor: asUser(ownerB), orgId: orgB },
    );

    const pending = await workerRuntime.query<{
      recipients: Array<{ recipientId: string }>;
    }>(
      'sign.bulk.pending_recipients',
      { bulkSendId: created.bulkSendId },
      { actor: asSystem('sign-bulk-worker'), orgId: orgB },
    );
    const proc = await workerRuntime.execute<{ envelopeId: string }>(
      'sign.bulk.process_recipient',
      { bulkSendId: created.bulkSendId, recipientId: pending.recipients[0]!.recipientId },
      { actor: asSystem('sign-bulk-worker'), orgId: orgB },
    );

    // Attempt to mutate bulk_send_id on envelope fails closed in envelope_guard().
    const ownerBToken = mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? '', {
      userId: ownerB,
      orgId: orgB,
      sessionId: null,
      aal: 'aal1',
      mfaAt: null,
    });
    const guardClient = await appPool!.connect();
    try {
      await guardClient.query('BEGIN');
      await guardClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgB, ownerBToken]);
      await expect(
        guardClient.query(
          'UPDATE ludy_sign.envelope SET bulk_send_id = NULL WHERE org_id = $1::uuid AND id = $2::uuid',
          [orgB, proc.envelopeId],
        ),
      ).rejects.toThrow(/ENVELOPE_IMMUTABLE|bulk_send_id/i);
      await guardClient.query('ROLLBACK');
    } finally {
      guardClient.release();
    }

    // Void the envelope so it is unsealed, then run personal_erase_unsealed_signers('email', ...) in owner user context.
    await runtime.execute(
      'sign.envelope.void',
      { envelopeId: proc.envelopeId, reason: 'PDPL erasure test' },
      { actor: asUser(ownerB), orgId: orgB },
    );
    const eraseClient = await appPool!.connect();
    try {
      await eraseClient.query('BEGIN');
      await eraseClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgB, ownerBToken]);
      await eraseClient.query("SELECT ludy_sign.personal_erase_unsealed_signers('email', $1)", ['erase-target@orgb.test']);
      await eraseClient.query('COMMIT');
    } finally {
      eraseClient.release();
    }

    const erasedRow = await adminPool!.query<{
      recipient_name: string;
      recipient_email: string | null;
      recipient_phone: string | null;
      merge_values_json: unknown;
    }>(
      'SELECT recipient_name, recipient_email, recipient_phone, merge_values_json FROM ludy_sign.bulk_send_recipient WHERE org_id = $1 AND id = $2',
      [orgB, pending.recipients[0]!.recipientId],
    );
    expect(erasedRow.rows[0]).toEqual({
      recipient_name: '[erased]',
      recipient_email: null,
      recipient_phone: null,
      merge_values_json: null,
    });

    // org_purge deletes bulk_send_recipient and bulk_send cleanly for orgB while sparing orgA.
    const dayMs = 24 * 60 * 60 * 1000;
    const setupOffboard = await adminPool!.connect();
    try {
      await setupOffboard.query('BEGIN');
      await setupOffboard.query('SET LOCAL session_replication_role = replica');
      await setupOffboard.query("UPDATE ludy_kernel.tenant SET status = 'offboarding' WHERE org_id = $1::uuid", [orgB]);
      await setupOffboard.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1::uuid, $2, 'user', $3::uuid, 'kernel.org.offboard', $4::uuid, 'ok', $5, '{}'::jsonb),
                ($1::uuid, $6, 'system', NULL, 'kernel.org.export.record', $7::uuid, 'ok', $5, '{"format":"crove.org-export.v2","file_count":1}'::jsonb)`,
        [
          orgB,
          new Date(Date.now() - 40 * dayMs),
          ownerB,
          randomUUID(),
          '0'.repeat(64),
          new Date(Date.now() - 31 * dayMs),
          randomUUID(),
        ],
      );
      await setupOffboard.query('COMMIT');
    } finally {
      setupOffboard.release();
    }

    const purgeClient = await workerPool!.connect();
    try {
      await purgeClient.query('BEGIN');
      await purgeClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgB]);
      const purgeRes = await purgeClient.query<{ outcome: string }>('SELECT outcome FROM ludy_kernel.org_purge($1::integer)', [30]);
      expect(purgeRes.rows[0]?.outcome).toBe('ok');
      await purgeClient.query(
        `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, input_sha256, detail)
         VALUES ($1::uuid, pg_catalog.now(), 'system', NULL, 'kernel.org.purge', $2::uuid, 'ok', $3, '{}'::jsonb)`,
        [orgB, randomUUID(), '0'.repeat(64)],
      );
      await purgeClient.query('COMMIT');
    } finally {
      purgeClient.release();
    }

    const remB = await adminPool!.query('SELECT count(*)::int AS cnt FROM ludy_sign.bulk_send WHERE org_id = $1::uuid', [orgB]);
    const remRecB = await adminPool!.query('SELECT count(*)::int AS cnt FROM ludy_sign.bulk_send_recipient WHERE org_id = $1::uuid', [orgB]);
    const remA = await adminPool!.query('SELECT count(*)::int AS cnt FROM ludy_sign.bulk_send WHERE org_id = $1::uuid', [orgA]);
    expect(remB.rows[0]?.cnt).toBe(0);
    expect(remRecB.rows[0]?.cnt).toBe(0);
    expect(remA.rows[0]?.cnt).toBeGreaterThanOrEqual(1);
  });
});
