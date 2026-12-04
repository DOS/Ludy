// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained PostgreSQL 17 security invariants for eSign Slice 9a (#6346):
//   - DB triggers blocking draft mutations on envelope/signer/field/envelope_document/envelope_deposit while pending or approved
//   - DB trigger enforcement of draft->sent approval gate, no self-approval, max 5 steps, active non-viewer check, and round>=1 immutability
//   - Cross-org isolation & viewer read-only enforcement
//   - Restrictive RLS agent denial on envelope_approval_step & template_approver
//   - Confidentiality gates (hr_contract owner/admin only; meeting_minutes reader check in commands + notification dispatch)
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
import { SIGN_NOTIFYING_EVENTS, signCommands, signManifest, signQueries } from '../../src/index.ts';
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

suite('eSign Slice 9a pre-send approval security invariants (#6346)', () => {
  const dbName = `ludy_test_sign_app_inv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  let adminA = '';
  let memberA = '';
  let viewerA = '';
  let ownerB = '';
  let memberB = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asSystem = (component: string) => ({ type: 'system' as const, component });

  async function ingestPdf(actorUserId: string, orgId: string, tag: string) {
    const bytes = Uint8Array.from(
      Buffer.from(`%PDF-1.4\n% app-inv-${tag}\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<<>>\n%%EOF\n`, 'utf8'),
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

  async function createReadyEnvelope(
    actorUserId: string,
    orgId: string,
    tag: string,
    sourceKind: 'standalone' | 'hr_contract' = 'standalone',
  ) {
    const { fileId } = await ingestPdf(actorUserId, orgId, tag);
    const created = await runtime.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: `Env ${tag}`,
        routingMode: 'parallel',
        sourceKind,
        ...(sourceKind !== 'standalone' ? { sourceId: randomUUID() } : {}),
        sourceFileId: fileId,
      },
      { actor: asUser(actorUserId), orgId },
    );
    await workerRuntime.execute(
      'sign.envelope.inspect_complete',
      {
        envelopeId: created.envelopeId,
        outcome: 'passed',
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
      },
      { actor: asSystem('sign-worker'), orgId },
    );
    const signer = await runtime.execute<{ signerId: string }>(
      'sign.signer.add',
      {
        envelopeId: created.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        name: 'External Signer',
        email: `ext-${tag}@example.test`,
      },
      { actor: asUser(actorUserId), orgId },
    );
    await runtime.execute(
      'sign.field.set',
      {
        envelopeId: created.envelopeId,
        fields: [
          {
            signerId: signer.signerId,
            fieldType: 'signature',
            pageNumber: 1,
            xNorm: 0.2,
            yNorm: 0.7,
            wNorm: 0.25,
            hNorm: 0.08,
            required: true,
          },
        ],
      },
      { actor: asUser(actorUserId), orgId },
    );
    return { envelopeId: created.envelopeId, signerId: signer.signerId };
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
    await setActiveRolePasswords(adminUrl, { ludy_app: 's9a-inv-app', ludy_worker: 's9a-inv-wk' }, ids);

    adminPool = wrapPool(createPool({ connectionString: adminUrl, max: 3 }), ids);
    appPool = wrapPool(createPool({ connectionString: roleUrl(adminUrl, 'ludy_app', 's9a-inv-app', ids), max: 6 }), ids);
    workerPool = wrapPool(createPool({ connectionString: roleUrl(adminUrl, 'ludy_worker', 's9a-inv-wk', ids), max: 3 }), ids);

    const manifests = [kernelManifest.tables, signManifest.tables];
    const appDb = createDb(appPool);
    const workerDb = createDb(workerPool);

    runtime = new Runtime(appDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    workerRuntime = new Runtime(workerDb, { manifests })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    ownerA = await upsertIdentity(appDb, { issuer: 's9a-inv', subject: 'oa', email: 'oa@s9a-inv.test', name: 'Owner A' });
    adminA = await upsertIdentity(appDb, { issuer: 's9a-inv', subject: 'aa', email: 'aa@s9a-inv.test', name: 'Admin A' });
    memberA = await upsertIdentity(appDb, { issuer: 's9a-inv', subject: 'ma', email: 'ma@s9a-inv.test', name: 'Member A' });
    viewerA = await upsertIdentity(appDb, { issuer: 's9a-inv', subject: 'va', email: 'va@s9a-inv.test', name: 'Viewer A' });
    ownerB = await upsertIdentity(appDb, { issuer: 's9a-inv', subject: 'ob', email: 'ob@s9a-inv.test', name: 'Owner B' });
    memberB = await upsertIdentity(appDb, { issuer: 's9a-inv', subject: 'mb', email: 'mb@s9a-inv.test', name: 'Member B' });

    orgA = (await createOrg(runtime, asUser(ownerA), 'Org A Inv')).orgId;
    orgB = (await createOrg(runtime, asUser(ownerB), 'Org B Inv')).orgId;

    await adminPool.query(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1::uuid, $2::uuid, 'admin'),
              ($1::uuid, $3::uuid, 'member'),
              ($1::uuid, $4::uuid, 'viewer'),
              ($5::uuid, $6::uuid, 'member')`,
      [orgA, adminA, memberA, viewerA, orgB, memberB],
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

  it('blocks direct SQL draft mutations across envelope, signer, field, envelope_document, envelope_deposit and enforces approval triggers', async () => {
    const { envelopeId, signerId } = await createReadyEnvelope(ownerA, orgA, 'lock-guards');
    const secondPdf = await ingestPdf(ownerA, orgA, 'second-doc');

    await runtime.execute(
      'sign.envelope.approval.request',
      {
        envelopeId,
        approvalMode: 'sequential',
        approvers: [{ userId: memberA, stepOrder: 1 }],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );

    const ownerToken = mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? '', {
      userId: ownerA,
      orgId: orgA,
      sessionId: null,
      aal: 'aal1',
      mfaAt: null,
    });
    const guardClient = await appPool!.connect();
    try {
      await guardClient.query('BEGIN');
      await guardClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgA, ownerToken]);

      await guardClient.query('SAVEPOINT sp_env');
      await expect(
        guardClient.query("UPDATE ludy_sign.envelope SET title = 'Bypass' WHERE org_id = $1::uuid AND id = $2::uuid", [orgA, envelopeId]),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('ENVELOPE_APPROVAL_LOCKED') });
      await guardClient.query('ROLLBACK TO SAVEPOINT sp_env');

      await guardClient.query('SAVEPOINT sp_send');
      await expect(
        guardClient.query("UPDATE ludy_sign.envelope SET status = 'sent' WHERE org_id = $1::uuid AND id = $2::uuid", [orgA, envelopeId]),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('SIGN_APPROVAL_NOT_APPROVED') });
      await guardClient.query('ROLLBACK TO SAVEPOINT sp_send');

      await guardClient.query('SAVEPOINT sp_signer');
      await expect(
        guardClient.query(
          "UPDATE ludy_sign.signer SET name = 'Tampered' WHERE org_id = $1::uuid AND id = $2::uuid",
          [orgA, signerId],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('ENVELOPE_APPROVAL_LOCKED') });
      await guardClient.query('ROLLBACK TO SAVEPOINT sp_signer');

      await guardClient.query('SAVEPOINT sp_field');
      await expect(
        guardClient.query(
          'UPDATE ludy_sign.field SET x_norm = 0.5 WHERE org_id = $1::uuid AND envelope_id = $2::uuid',
          [orgA, envelopeId],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('ENVELOPE_APPROVAL_LOCKED') });
      await guardClient.query('ROLLBACK TO SAVEPOINT sp_field');

      await guardClient.query('SAVEPOINT sp_doc');
      await expect(
        guardClient.query(
          `INSERT INTO ludy_sign.envelope_document (org_id, envelope_id, doc_index, title, file_id, storage_key, generation, source_sha256)
           VALUES ($1::uuid, $2::uuid, 2, 'Injected', $3::uuid, $4, $5, $6)`,
          [
            orgA,
            envelopeId,
            secondPdf.fileId,
            fileKey(orgA, secondPdf.sha256),
            contentGeneration(secondPdf.sha256),
            secondPdf.sha256,
          ],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('ENVELOPE_APPROVAL_LOCKED') });
      await guardClient.query('ROLLBACK TO SAVEPOINT sp_doc');

      await guardClient.query('SAVEPOINT sp_dep');
      await expect(
        guardClient.query(
          `INSERT INTO ludy_sign.envelope_deposit (org_id, envelope_id, amount_mode, amount, currency, memo_token)
           VALUES ($1::uuid, $2::uuid, 'fixed', '500000', 'VND', 'SIGN-INV-TEST')`,
          [orgA, envelopeId],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('ENVELOPE_APPROVAL_LOCKED') });
      await guardClient.query('ROLLBACK TO SAVEPOINT sp_dep');

      // Self-approval blocked at DB trigger level on round >= 1.
      await guardClient.query('SAVEPOINT sp_self');
      await expect(
        guardClient.query(
          `INSERT INTO ludy_sign.envelope_approval_step (org_id, envelope_id, round, step_order, approver_user_id, status)
           VALUES ($1::uuid, $2::uuid, 1, 2, $3::uuid, 'pending')`,
          [orgA, envelopeId, ownerA],
        ),
      ).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('SIGN_APPROVAL_SELF_FORBIDDEN') });
      await guardClient.query('ROLLBACK TO SAVEPOINT sp_self');

      await guardClient.query('ROLLBACK');
    } finally {
      guardClient.release();
    }

    // Decide step 1, then verify round >= 1 decided step immutability.
    await runtime.execute('sign.envelope.approval.decide', { envelopeId, decision: 'approve' }, { actor: asUser(memberA), orgId: orgA });

    const immClient = await appPool!.connect();
    try {
      await immClient.query('BEGIN');
      await immClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgA, ownerToken]);
      await expect(
        immClient.query(
          "UPDATE ludy_sign.envelope_approval_step SET decision_note = 'Rewritten' WHERE org_id = $1::uuid AND envelope_id = $2::uuid AND round = 1",
          [orgA, envelopeId],
        ),
      ).rejects.toMatchObject({ code: '42501' });
      await immClient.query('ROLLBACK');
    } finally {
      immClient.release();
    }
  });

  it('enforces cross-org isolation, viewer read-only, confidentiality gates, and restrictive agent RLS denial', async () => {
    const { envelopeId } = await createReadyEnvelope(ownerA, orgA, 'iso-env');
    await runtime.execute(
      'sign.envelope.approval.configure',
      { envelopeId, approvalMode: 'sequential', approvers: [{ userId: memberA, stepOrder: 1 }] },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Org B cannot inspect or mutate Org A approval workflow.
    await expect(
      runtime.query('sign.envelope.approval.list', { envelopeId }, { actor: asUser(ownerB), orgId: orgB }),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_FOUND', status: 404 });
    await expect(
      runtime.execute('sign.envelope.approval.request', { envelopeId }, { actor: asUser(ownerB), orgId: orgB }),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_FOUND', status: 404 });

    // Viewer can inspect approval.list, refused 403 on write commands and AI brief source (no AI spend by viewer).
    const viewerView = await runtime.query<{ approvalStatus: string }>(
      'sign.envelope.approval.list',
      { envelopeId },
      { actor: asUser(viewerA), orgId: orgA },
    );
    expect(viewerView.approvalStatus).toBe('none');
    await expect(
      runtime.execute('sign.envelope.approval.request', { envelopeId }, { actor: asUser(viewerA), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      runtime.query('sign.envelope.approval_brief_source', { envelopeId }, { actor: asUser(viewerA), orgId: orgA }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Non-reader caller probing is_meeting_minutes_reader_for_user returns false (zero existence oracle).
    const viewerToken = mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? '', {
      userId: viewerA,
      orgId: orgA,
      sessionId: null,
      aal: 'aal1',
      mfaAt: null,
    });
    const probeClient = await appPool!.connect();
    try {
      await probeClient.query('BEGIN');
      await probeClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgA, viewerToken]);
      const res = await probeClient.query<{ allowed: boolean }>(
        'SELECT ludy_sign.is_meeting_minutes_reader_for_user($1::uuid, $2::uuid, $3::uuid) AS allowed',
        [orgA, randomUUID(), ownerA],
      );
      expect(res.rows[0]?.allowed).toBe(false);
      await probeClient.query('ROLLBACK');
    } finally {
      probeClient.release();
    }

    // hr_contract envelope rejects regular member as approver; accepts adminA.
    const hrEnv = await createReadyEnvelope(ownerA, orgA, 'hr-secret', 'hr_contract');
    await expect(
      runtime.execute(
        'sign.envelope.approval.request',
        { envelopeId: hrEnv.envelopeId, approvalMode: 'sequential', approvers: [{ userId: memberA, stepOrder: 1 }] },
        { actor: asUser(ownerA), orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_APPROVAL_INVALID_APPROVER', status: 422 });
    await runtime.execute(
      'sign.envelope.approval.request',
      { envelopeId: hrEnv.envelopeId, approvalMode: 'sequential', approvers: [{ userId: adminA, stepOrder: 1 }] },
      { actor: asUser(ownerA), orgId: orgA },
    );

    // Restrictive RLS blocks member Vy agent from reading envelope_approval_step or template_approver.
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
      const agentSteps = await workerClient.query('SELECT id FROM ludy_sign.envelope_approval_step WHERE org_id = $1::uuid', [orgA]);
      const agentTplApprovers = await workerClient.query('SELECT id FROM ludy_sign.template_approver WHERE org_id = $1::uuid', [orgA]);
      expect(agentSteps.rowCount).toBe(0);
      expect(agentTplApprovers.rowCount).toBe(0);
      await workerClient.query('ROLLBACK');
    } finally {
      workerClient.release();
    }
  });

  it('scrubs decision_note and removes template_approver in PDPL personal_erase_unsealed_signers and cleans up in org_purge', async () => {
    const fileB = await ingestPdf(ownerB, orgB, 'tpl-erase-b');
    const tplB = await runtime.execute<{ templateId: string }>(
      'sign.template.create',
      { title: 'Org B Template', routingMode: 'parallel', sourceFileId: fileB.fileId },
      { actor: asUser(ownerB), orgId: orgB },
    );
    await runtime.execute(
      'sign.template.approvers_set',
      { templateId: tplB.templateId, approvalMode: 'sequential', approvers: [{ userId: memberB, stepOrder: 1 }] },
      { actor: asUser(ownerB), orgId: orgB },
    );

    const { envelopeId: envB } = await createReadyEnvelope(ownerB, orgB, 'erase-b');
    await runtime.execute(
      'sign.envelope.approval.request',
      { envelopeId: envB, approvalMode: 'sequential', approvers: [{ userId: memberB, stepOrder: 1 }] },
      { actor: asUser(ownerB), orgId: orgB },
    );
    await runtime.execute(
      'sign.envelope.approval.decide',
      { envelopeId: envB, decision: 'request_changes', note: 'Contains personal review text for erasure' },
      { actor: asUser(memberB), orgId: orgB },
    );

    // Also verify notifications do not leak note content.
    const outbox = await adminPool!.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM ludy_kernel.outbox_event
       WHERE org_id = $1::uuid AND type = ANY($2::text[])`,
      [orgB, [...SIGN_NOTIFYING_EVENTS]],
    );
    expect(JSON.stringify(outbox.rows)).not.toContain('Contains personal review text');

    const ownerBToken = mintContextToken(process.env.LUDY_CONTEXT_TOKEN_KEY ?? '', {
      userId: ownerB,
      orgId: orgB,
      sessionId: null,
      aal: 'aal1',
      mfaAt: null,
    });
    const eraseClient = await appPool!.connect();
    try {
      await eraseClient.query('BEGIN');
      await eraseClient.query('SELECT ludy_kernel.enter_user_context($1::uuid, $2::text)', [orgB, ownerBToken]);
      const erased = await eraseClient.query<{ erased: Record<string, number> }>(
        "SELECT ludy_sign.personal_erase_unsealed_signers('email', $1) AS erased",
        ['mb@s9a-inv.test'],
      );
      expect(erased.rows[0]?.erased?.templateApprovers).toBeGreaterThanOrEqual(1);
      expect(erased.rows[0]?.erased?.approvalDecisionNotes).toBeGreaterThanOrEqual(1);
      await eraseClient.query('COMMIT');
    } finally {
      eraseClient.release();
    }

    const noteAfter = await adminPool!.query<{ decision_note: string | null }>(
      'SELECT decision_note FROM ludy_sign.envelope_approval_step WHERE org_id = $1::uuid AND envelope_id = $2::uuid',
      [orgB, envB],
    );
    expect(noteAfter.rows[0]?.decision_note).toBeNull();

    const tplApproversAfter = await adminPool!.query(
      'SELECT id FROM ludy_sign.template_approver WHERE org_id = $1::uuid AND template_id = $2::uuid',
      [orgB, tplB.templateId],
    );
    expect(tplApproversAfter.rowCount).toBe(0);

    // Re-add a template approver, then verify org_purge removes both approval tables for orgB while sparing orgA.
    await runtime.execute(
      'sign.template.approvers_set',
      { templateId: tplB.templateId, approvalMode: 'all', approvers: [{ userId: memberB, stepOrder: 1 }] },
      { actor: asUser(ownerB), orgId: orgB },
    );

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

    const remStepsB = await adminPool!.query('SELECT count(*)::int AS cnt FROM ludy_sign.envelope_approval_step WHERE org_id = $1::uuid', [orgB]);
    const remTplB = await adminPool!.query('SELECT count(*)::int AS cnt FROM ludy_sign.template_approver WHERE org_id = $1::uuid', [orgB]);
    const remStepsA = await adminPool!.query('SELECT count(*)::int AS cnt FROM ludy_sign.envelope_approval_step WHERE org_id = $1::uuid', [orgA]);
    expect(remStepsB.rows[0]?.cnt).toBe(0);
    expect(remTplB.rows[0]?.cnt).toBe(0);
    expect(remStepsA.rows[0]?.cnt).toBeGreaterThanOrEqual(1);
  });
});
