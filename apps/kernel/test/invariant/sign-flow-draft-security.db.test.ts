// SPDX-License-Identifier: AGPL-3.0-only
// Security and confidentiality invariants for Ludy Flows x eSign proposal-only draft contract action (#13686):
//   - Confidentiality invariant: hr_contract, meeting_minutes, private retained envelopes, and
//     their source/sealed/certificate files fail closed with SIGN_CONFIDENTIAL_FLOW_BLOCKED (403),
//     including flow dispatch when a template-only step interpolates a confidential trigger, without
//     tripping the flow consecutive-failures circuit breaker
//   - Cross-org isolation: Org B cannot propose drafts using Org A's template, envelope, or file
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
} from '@ludy/kernel';
import {
  SIGN_FLOW_DRAFT_COMMAND,
  SIGN_FLOW_PROPOSE_DRAFT_COMMAND,
  type FlowView,
} from '@ludy/kernel-contract';
import { DomainError, Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { runAutomationFlowJob } from '../../src/automation-flows-worker.ts';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SYSTEM_ACTOR = { type: 'system' as const, component: 'kernel.flows' };

suite('Ludy Flows x eSign draft security invariants (#13686)', () => {
  const dbName = `ludy_inv_sign_flow_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let ownerA = '';
  let adminA = '';
  let ownerB = '';
  let orgA = '';
  let orgB = '';
  let entityA = '';
  let partyA = '';
  let safeFileA = '';
  let safeFileMetaA: { id: string; storageKey: string; generation: string; sha256: string };
  let safeTemplateA = '';
  let completedEnvA = '';
  let hrEnvA = '';
  let hrFileA = '';
  let hrSealedFileA = '';
  let meetingEnvA = '';
  let meetingFileA = '';

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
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

  async function seedPdfFile(
    targetOrgId: string,
    userId: string,
    tag: string,
  ): Promise<{ id: string; storageKey: string; generation: string; sha256: string }> {
    const sha256 = randomUUID().replaceAll('-', '').padEnd(64, 'a').slice(0, 64);
    const storageKey = `org/${targetOrgId}/${sha256}`;
    const generation = `content:${sha256}`;
    const row = await admin(async (c) => {
      const res = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.file (
           org_id, filename, content_type, size_bytes, storage_key, generation, sha256, source, created_by
         ) VALUES ($1, $2, 'application/pdf', 1024, $3, $4, $5, 'sign_document', $6)
         RETURNING id`,
        [targetOrgId, `${tag}.pdf`, storageKey, generation, sha256, userId],
      );
      return res.rows[0]!;
    });
    return { id: row.id, storageKey, generation, sha256 };
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, {
      ludy_app: 'test-app-pw',
      ludy_worker: 'test-worker-pw',
    });

    const login = (user: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      return url.toString();
    };

    const buildRuntime = (url: string) => {
      const pool = createPool({ connectionString: url, max: 4 });
      pools.push(pool);
      const db = createDb(pool);
      const rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...crmCommands, ...signCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...signQueries],
      });
      return { rt, db };
    };

    const appBuilt = buildRuntime(login('ludy_app', 'test-app-pw'));
    const workerBuilt = buildRuntime(login('ludy_worker', 'test-worker-pw'));
    app = appBuilt.rt;
    worker = workerBuilt.rt;

    ownerA = await upsertIdentity(appBuilt.db, {
      issuer: 'sign-flow-inv',
      subject: randomUUID(),
      email: 'owner-a@sign-flow-inv.test',
      name: 'Owner A',
    });
    adminA = await upsertIdentity(appBuilt.db, {
      issuer: 'sign-flow-inv',
      subject: randomUUID(),
      email: 'admin-a@sign-flow-inv.test',
      name: 'Admin A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'sign-flow-inv',
      subject: randomUUID(),
      email: 'owner-b@sign-flow-inv.test',
      name: 'Owner B',
    });

    ({ orgId: orgA } = await createOrg(app, asUser(ownerA), 'Sign Flow Inv Org A'));
    ({ orgId: orgB } = await createOrg(app, asUser(ownerB), 'Sign Flow Inv Org B'));

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')`,
        [orgA, adminA],
      );
      entityA = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgA],
        )
      ).rows[0]!.id;

      partyA = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.party (org_id, kind, name, email, tax_code)
           VALUES ($1, 'organization', 'Công ty Sao Mai', 'hopdong@saomai.example.test', '0312345678')
           RETURNING id`,
          [orgA],
        )
      ).rows[0]!.id;

      await c.query(
        `UPDATE ludy_kernel.tenant
         SET apps_off = ARRAY(SELECT unnest(apps_off) EXCEPT SELECT unnest(ARRAY['sign', 'crm']::text[]))
         WHERE org_id = ANY($1::uuid[])`,
        [[orgA, orgB]],
      );
    });

    const fSafe = await seedPdfFile(orgA, ownerA, 'service-contract');
    const fHr = await seedPdfFile(orgA, ownerA, 'hr-contract');
    const fHrSealed = await seedPdfFile(orgA, ownerA, 'hr-contract-sealed');
    const fMeeting = await seedPdfFile(orgA, ownerA, 'meeting-minutes');
    safeFileA = fSafe.id;
    safeFileMetaA = fSafe;
    hrFileA = fHr.id;
    hrSealedFileA = fHrSealed.id;
    meetingFileA = fMeeting.id;

    await admin(async (c) => {
      safeTemplateA = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_sign.template (
             org_id, title, routing_mode, allow_delegation, source_file_id, source_storage_key,
             source_generation, source_sha256, inspect_status, page_count, status, created_by
           ) VALUES ($1, 'Mẫu hợp đồng dịch vụ', 'sequential', false, $2, $3, $4, $5, 'passed', 2, 'active', $6)
           RETURNING id`,
          [orgA, fSafe.id, fSafe.storageKey, fSafe.generation, fSafe.sha256, ownerA],
        )
      ).rows[0]!.id;

      await c.query(
        `INSERT INTO ludy_sign.template_role (
           org_id, template_id, role_key, signer_role, role_label, routing_order, delivery_mode, require_email_otp
         ) VALUES ($1, $2, 'r1', 'signer', 'Bên B', 1, 'email', false)`,
        [orgA, safeTemplateA],
      );

      completedEnvA = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_sign.envelope (
             org_id, title, status, routing_mode, source_kind, source_file_id, source_storage_key,
             source_generation, source_sha256, inspect_status, seal_status, sealed_sha256,
             completed_at, created_by
           ) VALUES ($1, 'Hợp đồng năm 2026', 'completed', 'sequential', 'standalone', $2, $3, $4, $5, 'passed', 'sealed', $6, now(), $7)
           RETURNING id`,
          [orgA, fSafe.id, fSafe.storageKey, fSafe.generation, fSafe.sha256, 'b'.repeat(64), ownerA],
        )
      ).rows[0]!.id;

      hrEnvA = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_sign.envelope (
             org_id, title, status, routing_mode, source_kind, source_file_id, source_storage_key,
             source_generation, source_sha256, sealed_file_id, sealed_storage_key, sealed_generation,
             sealed_sha256, inspect_status, seal_status, completed_at, created_by
           ) VALUES ($1, 'Hợp đồng lao động mật', 'completed', 'sequential', 'hr_contract', $2, $3, $4, $5, $6, $7, $8, $9, 'passed', 'sealed', now(), $10)
           RETURNING id`,
          [
            orgA,
            fHr.id,
            fHr.storageKey,
            fHr.generation,
            fHr.sha256,
            fHrSealed.id,
            fHrSealed.storageKey,
            fHrSealed.generation,
            fHrSealed.sha256,
            ownerA,
          ],
        )
      ).rows[0]!.id;

      meetingEnvA = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_sign.envelope (
             org_id, title, status, routing_mode, source_kind, source_id, source_file_id, source_storage_key,
             source_generation, source_sha256, inspect_status, retained_org_visible, retained_reader_ids, created_by
           ) VALUES ($1, 'Biên bản họp kín', 'completed', 'sequential', 'meeting_minutes', $2, $3, $4, $5, $6, 'passed', false, ARRAY[$7]::uuid[], $7)
           RETURNING id`,
          [orgA, randomUUID(), fMeeting.id, fMeeting.storageKey, fMeeting.generation, fMeeting.sha256, ownerA],
        )
      ).rows[0]!.id;
    });
  });

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (ADMIN) {
      const root = new pg.Client({ connectionString: ADMIN });
      await root.connect();
      await root.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await root.end();
    }
  });

  it('refuses hr_contract, meeting_minutes envelopes, and their source/sealed files', async () => {
    for (const [label, payload] of [
      ['hr_contract envelope', { sourceEnvelopeId: hrEnvA }],
      ['meeting_minutes envelope', { sourceEnvelopeId: meetingEnvA }],
      ['hr_contract source file', { sourceFileId: hrFileA }],
      ['hr_contract sealed file', { sourceFileId: hrSealedFileA }],
      ['meeting_minutes file', { sourceFileId: meetingFileA }],
      ['explicit hr_contract sourceKind', { templateId: safeTemplateA, sourceKind: 'hr_contract' }],
      ['explicit meeting_minutes sourceKind', { templateId: safeTemplateA, sourceKind: 'meeting_minutes' }],
    ] as const) {
      await expect(
        worker.execute(
          SIGN_FLOW_PROPOSE_DRAFT_COMMAND,
          { actingUserId: ownerA, payload },
          { actor: SYSTEM_ACTOR, orgId: orgA },
        ),
        label,
      ).rejects.toMatchObject({ code: 'SIGN_CONFIDENTIAL_FLOW_BLOCKED', status: 403 });
    }
  });

  it('blocks template-only draft proposal steps triggered by confidential hr_contract events without tripping the circuit breaker', async () => {
    const flow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Chặn đề xuất từ HĐLĐ',
        triggerType: 'event',
        triggerEvent: 'sign.envelope.completed',
        legalEntityId: entityA,
        steps: [
          {
            id: 'propose_from_tpl_only',
            kind: 'action',
            actionType: SIGN_FLOW_DRAFT_COMMAND,
            config: {
              payload: {
                templateId: safeTemplateA,
                title: 'Draft {{trigger.envelope.id}}',
              },
            },
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await app.execute(
      'kernel.flow.enable',
      { flowId: flow.id },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );

    const res = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId: orgA,
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.envelope.completed',
        rawPayload: { envelopeId: hrEnvA, sourceKind: 'hr_contract' },
        triggerActorUserId: ownerA,
      },
    );
    expect(res.proposalsEnqueued).toHaveLength(0);
    expect(res.reasonCode).toBe('SIGN_CONFIDENTIAL_FLOW_BLOCKED');

    for (let i = 0; i < 10; i += 1) {
      const repeat = await runAutomationFlowJob(
        { runtime: worker },
        {
          orgId: orgA,
          flowId: flow.id,
          triggerEventId: randomUUID(),
          triggerEventType: 'sign.envelope.completed',
          rawPayload: { envelopeId: hrEnvA, sourceKind: 'hr_contract' },
          triggerActorUserId: ownerA,
        },
      );
      expect(repeat.reasonCode).toBe('SIGN_CONFIDENTIAL_FLOW_BLOCKED');
    }
    const flowAfter = await admin(async (c) => {
      const r = await c.query<{ status: string; consecutive_fails: number; paused_reason: string | null }>(
        'SELECT status, consecutive_fails, paused_reason FROM ludy_kernel.automation_flow WHERE org_id = $1 AND id = $2',
        [orgA, flow.id],
      );
      return r.rows[0]!;
    });
    expect(flowAfter.status).toBe('enabled');
    expect(flowAfter.consecutive_fails).toBe(0);
    expect(flowAfter.paused_reason).toBeNull();

    await app.execute(
      'kernel.flow.archive',
      { flowId: flow.id },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
  });

  it('enforces cross-org isolation on template, envelope, and file references', async () => {
    await expect(
      worker.execute(
        SIGN_FLOW_PROPOSE_DRAFT_COMMAND,
        { actingUserId: ownerB, payload: { templateId: safeTemplateA } },
        { actor: SYSTEM_ACTOR, orgId: orgB },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_TEMPLATE_NOT_FOUND', status: 404 });

    await expect(
      worker.execute(
        SIGN_FLOW_PROPOSE_DRAFT_COMMAND,
        { actingUserId: ownerB, payload: { sourceEnvelopeId: completedEnvA } },
        { actor: SYSTEM_ACTOR, orgId: orgB },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_ENVELOPE_NOT_FOUND', status: 404 });

    await expect(
      worker.execute(
        SIGN_FLOW_PROPOSE_DRAFT_COMMAND,
        { actingUserId: ownerB, payload: { sourceFileId: safeFileA } },
        { actor: SYSTEM_ACTOR, orgId: orgB },
      ),
    ).rejects.toBeInstanceOf(DomainError);
  });

  it('blocks confidential source_docx_file_id/storage_key on template and child doc_index=2 including non-reader admin approval (#13747)', async () => {
    const fLaterMinutesDocx = await seedPdfFile(orgA, ownerA, 'later-private-minutes-docx');

    const { tplWithHrDocx, tplWithChildHrDocx, tplCleanChildDocx } = await admin(async (c) => {
      const hrMeta = (
        await c.query<{ storage_key: string; generation: string; sha256: string }>(
          'SELECT storage_key, generation, sha256 FROM ludy_kernel.file WHERE org_id = $1 AND id = $2',
          [orgA, hrFileA],
        )
      ).rows[0]!;

      const t1 = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_sign.template (
             org_id, title, routing_mode, allow_delegation, source_file_id, source_storage_key,
             source_generation, source_sha256, source_docx_file_id, source_docx_storage_key,
             source_docx_generation, source_docx_sha256, inspect_status, page_count, status, created_by
           ) VALUES ($1, 'Mẫu dính docx mật', 'sequential', false, $2, $3, $4, $5, $6, $7, $8, $9, 'passed', 1, 'active', $10)
           RETURNING id`,
          [
            orgA,
            safeFileMetaA.id,
            safeFileMetaA.storageKey,
            safeFileMetaA.generation,
            safeFileMetaA.sha256,
            hrFileA,
            hrMeta.storage_key,
            hrMeta.generation,
            hrMeta.sha256,
            ownerA,
          ],
        )
      ).rows[0]!.id;

      // Clean doc_index = 1 keeps template.source_docx_file_id NULL; confidential docx lives ONLY on doc_index = 2.
      const t2 = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_sign.template (
             org_id, title, routing_mode, allow_delegation, source_file_id, source_storage_key,
             source_generation, source_sha256, inspect_status, page_count, status, created_by
           ) VALUES ($1, 'Mẫu có tài liệu thứ 2 dính docx mật', 'sequential', false, $2, $3, $4, $5, 'passed', 1, 'active', $6)
           RETURNING id`,
          [orgA, safeFileMetaA.id, safeFileMetaA.storageKey, safeFileMetaA.generation, safeFileMetaA.sha256, ownerA],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_sign.template_document (
           org_id, template_id, doc_index, title, file_id, storage_key, generation, source_sha256, inspect_status
         ) VALUES ($1, $2, 1, 'Tài liệu 1 sạch', $3, $4, $5, $6, 'passed')`,
        [orgA, t2, safeFileMetaA.id, safeFileMetaA.storageKey, safeFileMetaA.generation, safeFileMetaA.sha256],
      );
      await c.query(
        `INSERT INTO ludy_sign.template_document (
           org_id, template_id, doc_index, title, file_id, storage_key, generation, source_sha256,
           source_docx_file_id, source_docx_storage_key, source_docx_generation, source_docx_sha256,
           inspect_status
         ) VALUES ($1, $2, 2, 'Tài liệu 2 dính docx mật', $3, $4, $5, $6, $7, $8, $9, $10, 'passed')`,
        [
          orgA,
          t2,
          safeFileMetaA.id,
          safeFileMetaA.storageKey,
          safeFileMetaA.generation,
          safeFileMetaA.sha256,
          hrFileA,
          hrMeta.storage_key,
          hrMeta.generation,
          hrMeta.sha256,
        ],
      );

      // Clean doc_index = 1 + clean doc_index = 2 docx before approval; private meeting_minutes attaches later.
      const t3 = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_sign.template (
             org_id, title, routing_mode, allow_delegation, source_file_id, source_storage_key,
             source_generation, source_sha256, inspect_status, page_count, status, created_by
           ) VALUES ($1, 'Mẫu doc 2 docx sạch trước duyệt', 'sequential', false, $2, $3, $4, $5, 'passed', 1, 'active', $6)
           RETURNING id`,
          [orgA, safeFileMetaA.id, safeFileMetaA.storageKey, safeFileMetaA.generation, safeFileMetaA.sha256, ownerA],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_sign.template_document (
           org_id, template_id, doc_index, title, file_id, storage_key, generation, source_sha256, inspect_status
         ) VALUES ($1, $2, 1, 'Tài liệu 1 sạch', $3, $4, $5, $6, 'passed')`,
        [orgA, t3, safeFileMetaA.id, safeFileMetaA.storageKey, safeFileMetaA.generation, safeFileMetaA.sha256],
      );
      await c.query(
        `INSERT INTO ludy_sign.template_document (
           org_id, template_id, doc_index, title, file_id, storage_key, generation, source_sha256,
           source_docx_file_id, source_docx_storage_key, source_docx_generation, source_docx_sha256,
           inspect_status
         ) VALUES ($1, $2, 2, 'Tài liệu 2 docx', $3, $4, $5, $6, $7, $8, $9, $10, 'passed')`,
        [
          orgA,
          t3,
          safeFileMetaA.id,
          safeFileMetaA.storageKey,
          safeFileMetaA.generation,
          safeFileMetaA.sha256,
          fLaterMinutesDocx.id,
          fLaterMinutesDocx.storageKey,
          fLaterMinutesDocx.generation,
          fLaterMinutesDocx.sha256,
        ],
      );
      await c.query(
        `INSERT INTO ludy_sign.template_role (
           org_id, template_id, role_key, signer_role, role_label, routing_order, delivery_mode, require_email_otp
         ) VALUES ($1, $2, 'r1', 'signer', 'Bên B', 1, 'email', false)`,
        [orgA, t3],
      );

      return { tplWithHrDocx: t1, tplWithChildHrDocx: t2, tplCleanChildDocx: t3 };
    });

    await expect(
      worker.execute(
        SIGN_FLOW_PROPOSE_DRAFT_COMMAND,
        { actingUserId: ownerA, payload: { templateId: tplWithHrDocx } },
        { actor: SYSTEM_ACTOR, orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_CONFIDENTIAL_FLOW_BLOCKED', status: 403 });

    await expect(
      worker.execute(
        SIGN_FLOW_PROPOSE_DRAFT_COMMAND,
        { actingUserId: ownerA, payload: { templateId: tplWithChildHrDocx } },
        { actor: SYSTEM_ACTOR, orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_CONFIDENTIAL_FLOW_BLOCKED', status: 403 });

    const flow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Test child docx private meeting_minutes at approval',
        triggerType: 'event',
        triggerEvent: 'sign.envelope.completed',
        legalEntityId: entityA,
        steps: [
          {
            id: 'propose_docx',
            kind: 'action',
            actionType: SIGN_FLOW_DRAFT_COMMAND,
            config: {
              payload: {
                templateId: tplCleanChildDocx,
                partyId: partyA,
              },
            },
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await app.execute(
      'kernel.flow.enable',
      { flowId: flow.id },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const dispatched = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId: orgA,
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.envelope.completed',
        rawPayload: { envelopeId: completedEnvA, sourceKind: 'standalone' },
        triggerActorUserId: ownerA,
      },
    );
    expect(dispatched.status).toBe('waiting_approval');
    const proposalId = dispatched.proposalsEnqueued[0]!;

    // Link doc_index=2's docx to a private meeting_minutes envelope readable only by ownerA (hidden from adminA by RLS).
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_sign.envelope (
           org_id, title, status, routing_mode, source_kind, source_id, source_file_id, source_storage_key,
           source_generation, source_sha256, inspect_status, retained_org_visible, retained_reader_ids, created_by
         ) VALUES ($1, 'Biên bản họp kín gắn sau', 'completed', 'sequential', 'meeting_minutes', $2, $3, $4, $5, $6, 'passed', false, ARRAY[$7]::uuid[], $7)`,
        [
          orgA,
          randomUUID(),
          fLaterMinutesDocx.id,
          fLaterMinutesDocx.storageKey,
          fLaterMinutesDocx.generation,
          fLaterMinutesDocx.sha256,
          ownerA,
        ],
      );
    });

    // adminA is NOT a reader of the private meeting_minutes envelope, yet approval MUST fail closed with 403.
    await expect(
      app.execute(
        'kernel.proposal.approve',
        { id: proposalId, revision: 1 },
        { actor: asMfa(adminA), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_CONFIDENTIAL_FLOW_BLOCKED', status: 403 });

    // Direct helper check under real sealed system context (ludy_worker).
    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    const workerClient = new pg.Client({ connectionString: workerUrl.toString() });
    await workerClient.connect();
    try {
      await workerClient.query('BEGIN');
      await workerClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgB]);
      const mismatchBlocked = (
        await workerClient.query<{ restricted: boolean }>(
          `SELECT ludy_sign.is_confidential_flow_file($1::uuid, $2::uuid, NULL) AS restricted`,
          [orgA, safeFileA],
        )
      ).rows[0]!.restricted;
      await workerClient.query('ROLLBACK');
      expect(mismatchBlocked).toBe(true);

      await workerClient.query('BEGIN');
      await workerClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [orgA]);
      const safeAllowed = (
        await workerClient.query<{ restricted: boolean }>(
          `SELECT ludy_sign.is_confidential_flow_file($1::uuid, $2::uuid, NULL) AS restricted`,
          [orgA, safeFileA],
        )
      ).rows[0]!.restricted;
      const minutesBlocked = (
        await workerClient.query<{ restricted: boolean }>(
          `SELECT ludy_sign.is_confidential_flow_file($1::uuid, $2::uuid, NULL) AS restricted`,
          [orgA, fLaterMinutesDocx.id],
        )
      ).rows[0]!.restricted;
      await workerClient.query('ROLLBACK');
      expect(safeAllowed).toBe(false);
      expect(minutesBlocked).toBe(true);
    } finally {
      await workerClient.end();
    }
  });

  it('blocks cross-entity sourceEnvelopeId even when sourceKind is explicitly standalone (#13727)', async () => {
    const fEntityB = await seedPdfFile(orgA, ownerA, 'quote-entity-b-inv');
    const quoteBId = randomUUID();
    const quoteEnvBId = await admin(async (c) => {
      const entityB = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
           VALUES ($1, 'Chi nhánh B invariant #13727', 'branch', $2) RETURNING id`,
          [orgA, ownerA],
        )
      ).rows[0]!.id;
      const pipelineId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline (org_id, name, is_default, position)
           VALUES ($1, 'Sales inv 13727', false, 97) RETURNING id`,
          [orgA],
        )
      ).rows[0]!.id;
      const stageId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.pipeline_stage (org_id, pipeline_id, name, kind, position)
           VALUES ($1, $2, 'Won', 'won', 1) RETURNING id`,
          [orgA, pipelineId],
        )
      ).rows[0]!.id;
      const dealBId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_crm.deal (org_id, party_id, title, amount, currency, stage_id, sort_key, created_by)
           VALUES ($1, $2, 'Deal inv 13727 B', '440000', 'VND', $3, 'z3', $4) RETURNING id`,
          [orgA, partyA, stageId, ownerA],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_crm.quote (
           org_id, id, deal_id, party_id, valid_until, created_by, status, number,
           sent_at, sent_via, issuer_entity_id, subtotal, vat_amount, total, currency
         ) VALUES ($1, $2, $3, $4, '2031-12-31', $5, 'accepted', 'BG-INV-13727-B', now(), 'link', $6, '400000', '40000', '440000', 'VND')`,
        [orgA, quoteBId, dealBId, partyA, ownerA, entityB],
      );
      return (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_sign.envelope (
             org_id, title, status, routing_mode, source_kind, source_id, source_file_id, source_storage_key,
             source_generation, source_sha256, inspect_status, seal_status, sealed_sha256,
             completed_at, created_by
           ) VALUES ($1, 'Hợp đồng chi nhánh B', 'completed', 'sequential', 'crm_quote', $2, $3, $4, $5, $6, 'passed', 'sealed', $7, now(), $8)
           RETURNING id`,
          [orgA, quoteBId, fEntityB.id, fEntityB.storageKey, fEntityB.generation, fEntityB.sha256, '9'.repeat(64), ownerA],
        )
      ).rows[0]!.id;
    });

    const scopedCrossEntityFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Cross-entity scoped standalone inv #13727',
        triggerType: 'event',
        triggerEvent: 'sign.envelope.completed',
        legalEntityId: entityA,
        steps: [
          {
            id: 'propose',
            kind: 'action',
            actionType: SIGN_FLOW_DRAFT_COMMAND,
            config: {
              payload: {
                sourceEnvelopeId: quoteEnvBId,
                sourceKind: 'standalone',
              },
            },
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await app.execute(
      'kernel.flow.enable',
      { flowId: scopedCrossEntityFlow.id },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const scopedCrossRes = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId: orgA,
        flowId: scopedCrossEntityFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.envelope.completed',
        rawPayload: { envelopeId: quoteEnvBId, sourceKind: 'crm_quote' },
        triggerActorUserId: ownerA,
      },
    );
    expect(scopedCrossRes.proposalsEnqueued).toHaveLength(0);
    expect(scopedCrossRes.reasonCode).toBe('RECORD_UNREADABLE');
  });
});
