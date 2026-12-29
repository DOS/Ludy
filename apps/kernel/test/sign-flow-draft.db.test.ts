// SPDX-License-Identifier: AGPL-3.0-only
// Product-flow DB tests for Ludy Flows x eSign proposal-only draft contract action (#13686):
//   - sign.flow.propose_draft creates a single-approval proposal (never bulk-approved)
//   - Human approval via kernel.proposal.approve creates a DRAFT envelope ONLY (never auto-sends,
//     never auto-signs, zero signing tokens, sealed source envelope stays untouched, and mandatory
//     round-0 template approvers are preserved)
//   - Security invariants (confidentiality refusal, circuit-breaker exemption, cross-org isolation)
//     live in apps/kernel/test/invariant/sign-flow-draft-security.db.test.ts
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
  type FlowDispatchResult,
} from '@ludy/kernel';
import {
  SIGN_FLOW_DRAFT_COMMAND,
  SIGN_FLOW_DRAFT_PROPOSAL_KIND,
  SIGN_FLOW_PROPOSE_DRAFT_COMMAND,
  type FlowView,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { systemMeter } from '../src/ai-meter.ts';
import { runAutomationFlowAiJob } from '../src/automation-flows-ai-worker.ts';
import { runAutomationFlowJob } from '../src/automation-flows-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

const SYSTEM_ACTOR = { type: 'system' as const, component: 'kernel.flows' };

suite('Ludy Flows x eSign proposal-only draft contract (#13686)', () => {
  const dbName = `ludy_test_sign_flow_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  let dealA = '';
  let safeTemplateA = '';
  let completedEnvA = '';
  let zeroRoleTemplateA = '';
  let safeFileA = '';
  let safeFileMetaA: { id: string; storageKey: string; generation: string; sha256: string };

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
      issuer: 'sign-flow-test',
      subject: randomUUID(),
      email: 'owner-a@sign-flow.test',
      name: 'Owner A',
    });
    adminA = await upsertIdentity(appBuilt.db, {
      issuer: 'sign-flow-test',
      subject: randomUUID(),
      email: 'admin-a@sign-flow.test',
      name: 'Admin A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'sign-flow-test',
      subject: randomUUID(),
      email: 'owner-b@sign-flow.test',
      name: 'Owner B',
    });

    ({ orgId: orgA } = await createOrg(app, asUser(ownerA), 'Sign Flow Org A'));
    ({ orgId: orgB } = await createOrg(app, asUser(ownerB), 'Sign Flow Org B'));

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

      // Enable sign + crm via tenant.apps_off (not tenant_app_off).
      await c.query(
        `UPDATE ludy_kernel.tenant
         SET apps_off = ARRAY(SELECT unnest(apps_off) EXCEPT SELECT unnest(ARRAY['sign', 'crm']::text[]))
         WHERE org_id = ANY($1::uuid[])`,
        [[orgA, orgB]],
      );

      partyA = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.party (org_id, kind, name, email, tax_code)
           VALUES ($1, 'organization', 'Công ty Sao Mai', 'hopdong@saomai.example.test', '0312345678')
           RETURNING id`,
          [orgA],
        )
      ).rows[0]!.id;

      const stage = await c.query<{ id: string }>(
        `SELECT s.id FROM ludy_crm.pipeline_stage s
         WHERE s.org_id = $1 ORDER BY s.position ASC LIMIT 1`,
        [orgA],
      );
      if (stage.rows[0]) {
        dealA = (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_crm.deal (org_id, title, party_id, stage_id, amount, currency, owner_user_id, created_by)
             VALUES ($1, 'Hợp đồng dịch vụ 2026', $2, $3, '48000000', 'VND', $4, $4)
             RETURNING id`,
            [orgA, partyA, stage.rows[0].id, ownerA],
          )
        ).rows[0]!.id;
      }
    });

    const fSafe = await seedPdfFile(orgA, ownerA, 'service-contract');
    safeFileA = fSafe.id;
    safeFileMetaA = fSafe;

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

      zeroRoleTemplateA = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_sign.template (
             org_id, title, routing_mode, allow_delegation, source_file_id, source_storage_key,
             source_generation, source_sha256, inspect_status, page_count, status, created_by
           ) VALUES ($1, 'Mẫu chưa cấu hình vai trò', 'sequential', false, $2, $3, $4, $5, 'passed', 1, 'active', $6)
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

      // Mandatory internal pre-send approver must be preserved on flow-created drafts.
      await c.query(
        `INSERT INTO ludy_sign.template_approver (
           org_id, template_id, step_order, approver_user_id
         ) VALUES ($1, $2, 1, $3)`,
        [orgA, safeTemplateA, ownerA],
      );

      // Respect envelope_retained_scope_check: retained_org_visible only on meeting_minutes.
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

      await c.query(
        `INSERT INTO ludy_sign.signer (
           org_id, envelope_id, role_key, routing_order, signer_role, role_label, name, email, delivery_mode, status
         ) VALUES ($1, $2, 'r1', 1, 'signer', 'Bên B', 'Nguyễn Văn An', 'an@saomai.example.test', 'email', 'signed')`,
        [orgA, completedEnvA],
      );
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

  it('allows proposing a draft from a valid template with zero configured signer roles', async () => {
    const prepared = await worker.execute<{
      kind: string;
      command: string;
      payload: { templateId: string | null; sourceFileId: string | null; recipients: unknown[] };
    }>(
      SIGN_FLOW_PROPOSE_DRAFT_COMMAND,
      { actingUserId: ownerA, payload: { templateId: zeroRoleTemplateA } },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(prepared.kind).toBe(SIGN_FLOW_DRAFT_PROPOSAL_KIND);
    expect(prepared.command).toBe(SIGN_FLOW_DRAFT_COMMAND);
    expect(prepared.payload.templateId).toBe(zeroRoleTemplateA);
    expect(prepared.payload.sourceFileId).toBeNull();
    expect(prepared.payload.recipients).toEqual([]);
  });

  it('queues a single-approval proposal via Ludy Flow with AI-off fallback and creates a DRAFT envelope ONLY upon approval', async () => {
    const flow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Gia hạn hợp đồng eSign',
        triggerType: 'event',
        triggerEvent: 'sign.envelope.completed',
        legalEntityId: entityA,
        steps: [
          {
            id: 'vy_brief',
            kind: 'ai',
            actionType: 'ai.summarize',
            onAiUnavailable: 'use_deterministic_fallback',
            config: { coworkerKey: 'gm', language: 'vi' },
          },
          {
            id: 'propose_renewal',
            kind: 'action',
            actionType: SIGN_FLOW_DRAFT_COMMAND,
            config: {
              payload: {
                templateId: safeTemplateA,
                sourceEnvelopeId: '{{trigger.envelope.id}}',
                ...(dealA ? { dealId: dealA } : { partyId: partyA }),
                renewalBrief: '{{steps.vy_brief.summary}}',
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

    const triggerEventId = randomUUID();
    const rawPayload = { envelopeId: completedEnvA, sourceKind: 'standalone' };
    const parked = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId: orgA,
        flowId: flow.id,
        triggerEventId,
        triggerEventType: 'sign.envelope.completed',
        rawPayload,
        triggerActorUserId: ownerA,
      },
    );
    expect(parked.status).toBe('waiting_ai');
    expect(parked.pendingAiStep).toBeDefined();

    // Run AI step with flowAiRunner = null (AI off) -> deterministic fallback runs cleanly.
    const aiRes = await runAutomationFlowAiJob(
      {
        runtime: worker,
        flowAiRunner: null,
        aiMeter: systemMeter(worker, { defaultMonthlyBudget: '100' }),
      },
      {
        orgId: orgA,
        flowId: flow.id,
        runId: parked.pendingAiStep!.runId,
        stepIndex: parked.pendingAiStep!.stepIndex,
        idempotencyKey: parked.pendingAiStep!.idempotencyKey,
        triggerEventId,
        triggerEventType: 'sign.envelope.completed',
        rawPayload,
        triggerActorUserId: ownerA,
      },
    );
    expect(aiRes.resume).toBe(true);
    expect(aiRes.executionMode).toBe('ai_fallback');

    const dispatch2 = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId,
        triggerEventType: 'sign.envelope.completed',
        rawPayload,
        triggerActorUserId: ownerA,
        idempotencyKey: aiRes.dispatchJob!.idempotencyKey,
        deferAiSteps: true,
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(dispatch2.status).toBe('waiting_approval');
    expect(dispatch2.proposalsEnqueued).toHaveLength(1);
    const proposalId = dispatch2.proposalsEnqueued[0]!;

    const propRow = await admin(async (c) => {
      const r = await c.query<{
        command: string;
        kind: string;
        status: string;
        tainted: boolean;
        revision: number;
      }>(
        'SELECT command, kind, status, tainted, revision FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2',
        [orgA, proposalId],
      );
      return r.rows[0]!;
    });
    expect(propRow.command).toBe(SIGN_FLOW_DRAFT_COMMAND);
    expect(propRow.kind).toBe(SIGN_FLOW_DRAFT_PROPOSAL_KIND);
    expect(propRow.status).toBe('pending');
    expect(propRow.tainted).toBe(true);

    // Must be single-approval only (bulk approve refuses).
    const bulkRes = await app.execute<{
      results: Array<{ id: string; outcome: string; code?: string }>;
    }>(
      'kernel.proposal.approve_many',
      { items: [{ id: proposalId, revision: propRow.revision }] },
      { actor: asMfa(adminA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(bulkRes.results).toHaveLength(1);
    expect(bulkRes.results[0]?.outcome).toBe('refused');
    expect(bulkRes.results[0]?.code).toBe('BULK_NOT_ALLOWED');

    // Individual human approval by second admin creates a DRAFT envelope ONLY.
    const approved = await app.execute<{ envelopeId: string; status: 'draft' }>(
      'kernel.proposal.approve',
      { id: proposalId, revision: propRow.revision },
      { actor: asMfa(adminA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(approved.status).toBe('draft');

    await admin(async (c) => {
      const env = (
        await c.query<{
          status: string;
          sent_at: Date | null;
          parent_envelope_id: string | null;
          relationship_kind: string | null;
          message: string | null;
        }>(
          'SELECT status, sent_at, parent_envelope_id, relationship_kind, message FROM ludy_sign.envelope WHERE org_id = $1 AND id = $2',
          [orgA, approved.envelopeId],
        )
      ).rows[0]!;
      expect(env.status).toBe('draft');
      expect(env.sent_at).toBeNull();
      expect(env.parent_envelope_id).toBe(completedEnvA);
      expect(env.relationship_kind).toBe('renewal');
      // Internal renewalBrief must never leak into external envelope.message.
      expect(env.message ?? '').not.toContain('Tóm tắt gia hạn:');

      // Round-0 mandatory template approver must be preserved.
      const approverSteps = await c.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM ludy_sign.envelope_approval_step
         WHERE org_id = $1 AND envelope_id = $2 AND round = 0 AND status = 'configured'`,
        [orgA, approved.envelopeId],
      );
      expect(approverSteps.rows[0]!.cnt).toBe('1');

      const tokens = await c.query<{ cnt: string }>(
        'SELECT count(*)::text AS cnt FROM ludy_sign.signing_token WHERE org_id = $1 AND envelope_id = $2',
        [orgA, approved.envelopeId],
      );
      expect(tokens.rows[0]!.cnt).toBe('0');

      // Sealed source envelope must remain untouched.
      const source = (
        await c.query<{ status: string; seal_status: string; sealed_sha256: string }>(
          'SELECT status, seal_status, sealed_sha256 FROM ludy_sign.envelope WHERE org_id = $1 AND id = $2',
          [orgA, completedEnvA],
        )
      ).rows[0]!;
      expect(source.status).toBe('completed');
      expect(source.seal_status).toBe('sealed');
      expect(source.sealed_sha256).toBe('b'.repeat(64));
    });
  });

  it('preserves bound signer user_id on non-template renewals and strips empty {{trigger.deal.id}} tokens', async () => {
    const fInternal = await seedPdfFile(orgA, ownerA, 'internal-bound-contract');
    const internalEnvId = await admin(async (c) => {
      const envId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_sign.envelope (
             org_id, title, status, routing_mode, source_kind, source_file_id, source_storage_key,
             source_generation, source_sha256, inspect_status, seal_status, sealed_sha256,
             completed_at, created_by
           ) VALUES ($1, 'Hợp đồng nội bộ 2026', 'completed', 'sequential', 'standalone', $2, $3, $4, $5, 'passed', 'sealed', $6, now(), $7)
           RETURNING id`,
          [orgA, fInternal.id, fInternal.storageKey, fInternal.generation, fInternal.sha256, 'c'.repeat(64), ownerA],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_sign.signer (
           org_id, envelope_id, role_key, routing_order, signer_role, role_label, name, email,
           delivery_mode, user_id, status
         ) VALUES ($1, $2, 'r1', 1, 'signer', 'Giám đốc', 'Owner A', 'owner-a@sign-flow.test', 'email', $3, 'signed')`,
        [orgA, envId, ownerA],
      );
      return envId;
    });

    const flow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Gia hạn không dùng mẫu',
        triggerType: 'event',
        triggerEvent: 'sign.envelope.completed',
        legalEntityId: entityA,
        steps: [
          {
            id: 'propose_nontpl',
            kind: 'action',
            actionType: SIGN_FLOW_DRAFT_COMMAND,
            config: {
              payload: {
                sourceEnvelopeId: '{{trigger.envelope.id}}',
                dealId: '{{trigger.deal.id}}',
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
        rawPayload: { envelopeId: internalEnvId, sourceKind: 'standalone' },
        triggerActorUserId: ownerA,
      },
    );
    expect(dispatched.status).toBe('waiting_approval');
    expect(dispatched.proposalsEnqueued).toHaveLength(1);
    const proposalId = dispatched.proposalsEnqueued[0]!;

    const approved = await app.execute<{ envelopeId: string; status: 'draft' }>(
      'kernel.proposal.approve',
      { id: proposalId, revision: 1 },
      { actor: asMfa(adminA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(approved.status).toBe('draft');

    const signers = await admin(async (c) => {
      const r = await c.query<{ role_key: string; user_id: string | null }>(
        'SELECT role_key, user_id FROM ludy_sign.signer WHERE org_id = $1 AND envelope_id = $2',
        [orgA, approved.envelopeId],
      );
      return r.rows;
    });
    expect(signers).toEqual([{ role_key: 'r1', user_id: ownerA }]);
  });

  it('rejects conflicting quoteId/salesOrderId vs sourceId during flow dispatch (#13747)', async () => {
    const quoteA = randomUUID();
    const quoteB = randomUUID();
    const orderA = randomUUID();
    const orderB = randomUUID();

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_crm.quote (
           org_id, id, deal_id, party_id, valid_until, created_by, status, number,
           sent_at, sent_via, issuer_entity_id, subtotal, vat_amount, total, currency
         ) VALUES
           ($1, $2, $4, $5, '2031-12-31', $6, 'accepted', 'BG-13747-A', now(), 'link', $7, '100000', '10000', '110000', 'VND'),
           ($1, $3, $4, $5, '2031-12-31', $6, 'accepted', 'BG-13747-B', now(), 'link', $7, '200000', '20000', '220000', 'VND')`,
        [orgA, quoteA, quoteB, dealA, partyA, ownerA, entityA],
      );
      await c.query(
        `INSERT INTO ludy_crm.sales_order (
           org_id, id, party_id, issuer_entity_id, number, order_date, status,
           buyer_name, currency, subtotal, vat_amount, total, payment_status, confirmed_at, payment_paid_at, created_by
         ) VALUES
           ($1, $2, $4, $5, 'DH-13747-A', CURRENT_DATE, 'confirmed', 'Công ty Sao Mai', 'VND', 100000, 0, 100000, 'paid', now(), now(), $6),
           ($1, $3, $4, $5, 'DH-13747-B', CURRENT_DATE, 'confirmed', 'Công ty Sao Mai', 'VND', 200000, 0, 200000, 'paid', now(), now(), $6)`,
        [orgA, orderA, orderB, partyA, entityA, ownerA],
      );
    });

    for (const [label, payload] of [
      ['crm_quote conflict', { templateId: safeTemplateA, sourceKind: 'crm_quote', quoteId: quoteA, sourceId: quoteB }],
      ['crm_order conflict', { templateId: safeTemplateA, sourceKind: 'crm_order', salesOrderId: orderA, sourceId: orderB }],
    ] as const) {
      const flow = await app.execute<FlowView>(
        'kernel.flow.create',
        {
          name: `Test ${label}`,
          triggerType: 'event',
          triggerEvent: 'sign.envelope.completed',
          legalEntityId: entityA,
          steps: [
            {
              id: 'propose_conflict',
              kind: 'action',
              actionType: SIGN_FLOW_DRAFT_COMMAND,
              config: { payload },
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
          rawPayload: { envelopeId: completedEnvA, sourceKind: 'standalone' },
          triggerActorUserId: ownerA,
        },
      );
      expect(res.proposalsEnqueued, label).toHaveLength(0);
      expect(res.reasonCode, label).toBe('SIGN_INVALID_SOURCE');
    }

    // Matching quoteId without sourceId resolves and links cleanly to the single validated ID.
    const validFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Test crm_quote single ID',
        triggerType: 'event',
        triggerEvent: 'sign.envelope.completed',
        legalEntityId: entityA,
        steps: [
          {
            id: 'propose_quote',
            kind: 'action',
            actionType: SIGN_FLOW_DRAFT_COMMAND,
            config: {
              payload: {
                templateId: safeTemplateA,
                sourceKind: 'crm_quote',
                quoteId: quoteA,
              },
            },
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    await app.execute(
      'kernel.flow.enable',
      { flowId: validFlow.id },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const okRes = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId: orgA,
        flowId: validFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.envelope.completed',
        rawPayload: { envelopeId: completedEnvA, sourceKind: 'standalone' },
        triggerActorUserId: ownerA,
      },
    );
    expect(okRes.status).toBe('waiting_approval');
    expect(okRes.proposalsEnqueued).toHaveLength(1);
    const propPayload = await admin(async (c) => {
      const r = await c.query<{ payload: { sourceKind: string; sourceId: string | null; contractValue: string | null } }>(
        'SELECT payload FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2',
        [orgA, okRes.proposalsEnqueued[0]!],
      );
      return r.rows[0]!.payload;
    });
    expect(propPayload.sourceKind).toBe('crm_quote');
    expect(propPayload.sourceId).toBe(quoteA);
    expect(propPayload.contractValue).toBe('110000');
  });

  it('rejects zero-role template with auto-generated r1 signer and non-template mergeValues at proposal time (#13747)', async () => {
    await expect(
      worker.execute(
        SIGN_FLOW_PROPOSE_DRAFT_COMMAND,
        { actingUserId: ownerA, payload: { templateId: zeroRoleTemplateA, partyId: partyA } },
        { actor: SYSTEM_ACTOR, orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_UNKNOWN_ROLE_KEY', status: 422 });

    await expect(
      worker.execute(
        SIGN_FLOW_PROPOSE_DRAFT_COMMAND,
        {
          actingUserId: ownerA,
          payload: { sourceEnvelopeId: completedEnvA, mergeValues: { party_name: 'Sao Mai' } },
        },
        { actor: SYSTEM_ACTOR, orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_MERGE_NO_SOURCE_DOCX', status: 422 });

    await expect(
      worker.execute(
        SIGN_FLOW_PROPOSE_DRAFT_COMMAND,
        {
          actingUserId: ownerA,
          payload: { sourceFileId: safeFileA, mergeValues: { party_name: 'Sao Mai' } },
        },
        { actor: SYSTEM_ACTOR, orgId: orgA },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_MERGE_NO_SOURCE_DOCX', status: 422 });
  });

  it('blocks confidential source_docx_file_id/storage_key on template and template_document (#13747)', async () => {
    const fHrDocx = await seedPdfFile(orgA, ownerA, 'hr-secret-docx');
    const fLaterHrDocx = await seedPdfFile(orgA, ownerA, 'later-hr-docx');

    const { tplWithHrDocx, tplWithChildHrDocx, tplCleanDocx } = await admin(async (c) => {
      // Mark fHrDocx as belonging to an hr_contract envelope.
      await c.query(
        `INSERT INTO ludy_sign.envelope (
           org_id, title, status, routing_mode, source_kind, source_file_id, source_storage_key,
           source_generation, source_sha256, inspect_status, created_by
         ) VALUES ($1, 'HĐLĐ nguồn docx mật', 'draft', 'sequential', 'hr_contract', $2, $3, $4, $5, 'passed', $6)`,
        [orgA, fHrDocx.id, fHrDocx.storageKey, fHrDocx.generation, fHrDocx.sha256, ownerA],
      );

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
            fHrDocx.id,
            fHrDocx.storageKey,
            fHrDocx.generation,
            fHrDocx.sha256,
            ownerA,
          ],
        )
      ).rows[0]!.id;

      const t2 = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_sign.template (
             org_id, title, routing_mode, allow_delegation, source_file_id, source_storage_key,
             source_generation, source_sha256, inspect_status, page_count, status, created_by
           ) VALUES ($1, 'Mẫu có tài liệu con dính docx mật', 'sequential', false, $2, $3, $4, $5, 'passed', 1, 'active', $6)
           RETURNING id`,
          [orgA, safeFileMetaA.id, safeFileMetaA.storageKey, safeFileMetaA.generation, safeFileMetaA.sha256, ownerA],
        )
      ).rows[0]!.id;

      await c.query(
        `INSERT INTO ludy_sign.template_document (
           org_id, template_id, doc_index, title, file_id, storage_key, generation, source_sha256,
           source_docx_file_id, source_docx_storage_key, source_docx_generation, source_docx_sha256,
           inspect_status
         ) VALUES ($1, $2, 1, 'Tài liệu con', $3, $4, $5, $6, $7, $8, $9, $10, 'passed')`,
        [
          orgA,
          t2,
          safeFileMetaA.id,
          safeFileMetaA.storageKey,
          safeFileMetaA.generation,
          safeFileMetaA.sha256,
          fHrDocx.id,
          fHrDocx.storageKey,
          fHrDocx.generation,
          fHrDocx.sha256,
        ],
      );

      const t3 = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_sign.template (
             org_id, title, routing_mode, allow_delegation, source_file_id, source_storage_key,
             source_generation, source_sha256, inspect_status, page_count, status, created_by
           ) VALUES ($1, 'Mẫu docx sạch trước duyệt', 'sequential', false, $2, $3, $4, $5, 'passed', 1, 'active', $6)
           RETURNING id`,
          [orgA, safeFileMetaA.id, safeFileMetaA.storageKey, safeFileMetaA.generation, safeFileMetaA.sha256, ownerA],
        )
      ).rows[0]!.id;

      await c.query(
        `INSERT INTO ludy_sign.template_document (
           org_id, template_id, doc_index, title, file_id, storage_key, generation, source_sha256,
           source_docx_file_id, source_docx_storage_key, source_docx_generation, source_docx_sha256,
           inspect_status
         ) VALUES ($1, $2, 1, 'Tài liệu docx', $3, $4, $5, $6, $7, $8, $9, $10, 'passed')`,
        [
          orgA,
          t3,
          safeFileMetaA.id,
          safeFileMetaA.storageKey,
          safeFileMetaA.generation,
          safeFileMetaA.sha256,
          fLaterHrDocx.id,
          fLaterHrDocx.storageKey,
          fLaterHrDocx.generation,
          fLaterHrDocx.sha256,
        ],
      );

      await c.query(
        `INSERT INTO ludy_sign.template_role (
           org_id, template_id, role_key, signer_role, role_label, routing_order, delivery_mode, require_email_otp
         ) VALUES ($1, $2, 'r1', 'signer', 'Bên B', 1, 'email', false)`,
        [orgA, t3],
      );

      return { tplWithHrDocx: t1, tplWithChildHrDocx: t2, tplCleanDocx: t3 };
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

    // Queue a valid proposal from tplCleanDocx, then attach an hr_contract envelope to its docx before approval.
    const flow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Test docx confidentiality at approval',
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
                templateId: tplCleanDocx,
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

    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_sign.envelope (
           org_id, title, status, routing_mode, source_kind, source_file_id, source_storage_key,
           source_generation, source_sha256, inspect_status, created_by
         ) VALUES ($1, 'HĐLĐ gắn sau khi đề xuất', 'draft', 'sequential', 'hr_contract', $2, $3, $4, $5, 'passed', $6)`,
        [orgA, fLaterHrDocx.id, fLaterHrDocx.storageKey, fLaterHrDocx.generation, fLaterHrDocx.sha256, ownerA],
      );
    });

    await expect(
      app.execute(
        'kernel.proposal.approve',
        { id: proposalId, revision: 1 },
        { actor: asMfa(adminA), orgId: orgA, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_CONFIDENTIAL_FLOW_BLOCKED', status: 403 });
  });
});
