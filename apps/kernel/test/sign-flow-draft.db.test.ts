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
      let localDealId = dealA;
      if (!localDealId) {
        const pipelineId = (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_crm.pipeline (org_id, name, is_default, position)
             VALUES ($1, 'Sales 13747', false, 99) RETURNING id`,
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
        localDealId = (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_crm.deal (org_id, party_id, title, amount, currency, stage_id, sort_key, created_by)
             VALUES ($1, $2, 'Deal 13747', '100000', 'VND', $3, 'z0', $4) RETURNING id`,
            [orgA, partyA, stageId, ownerA],
          )
        ).rows[0]!.id;
      }
      await c.query(
        `INSERT INTO ludy_crm.quote (
           org_id, id, deal_id, party_id, valid_until, created_by, status, number,
           sent_at, sent_via, issuer_entity_id, subtotal, vat_amount, total, currency
         ) VALUES
           ($1, $2, $4, $5, '2031-12-31', $6, 'accepted', 'BG-13747-A', now(), 'link', $7, '100000', '10000', '110000', 'VND'),
           ($1, $3, $4, $5, '2031-12-31', $6, 'accepted', 'BG-13747-B', now(), 'link', $7, '200000', '20000', '220000', 'VND')`,
        [orgA, quoteA, quoteB, localDealId, partyA, ownerA, entityA],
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
      ['crm_order cross-kind quoteId', { templateId: safeTemplateA, sourceKind: 'crm_order', sourceId: orderA, quoteId: quoteB }],
      ['crm_quote cross-kind salesOrderId', { templateId: safeTemplateA, sourceKind: 'crm_quote', sourceId: quoteA, salesOrderId: orderB }],
      ['crm_quote explicit null sourceId', { templateId: safeTemplateA, sourceKind: 'crm_quote', quoteId: quoteA, sourceId: null }],
      ['standalone with sourceId', { templateId: safeTemplateA, sourceKind: 'standalone', sourceId: quoteA }],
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

    // When CRM app is disabled, unverified crm_quote/crm_order proposals fail closed.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.tenant SET apps_off = array_append(apps_off, 'crm') WHERE org_id = $1 AND NOT ('crm' = ANY(apps_off))`,
        [orgA],
      );
    });
    try {
      const crmOffRes = await runAutomationFlowJob(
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
      expect(crmOffRes.proposalsEnqueued).toHaveLength(0);
      expect(crmOffRes.reasonCode).toBe('MODULE_OFF');
    } finally {
      await admin(async (c) => {
        await c.query(
          `UPDATE ludy_kernel.tenant SET apps_off = array_remove(apps_off, 'crm') WHERE org_id = $1`,
          [orgA],
        );
      });
    }
  });

  it('keeps recipients empty for zero-role template with partyId and still rejects explicit unknown roleKey and non-template mergeValues (#13747, #13727)', async () => {
    const zeroRoleWithParty = await worker.execute<{
      payload: { templateId: string | null; partyId: string | null; recipients: unknown[] };
    }>(
      SIGN_FLOW_PROPOSE_DRAFT_COMMAND,
      { actingUserId: ownerA, payload: { templateId: zeroRoleTemplateA, partyId: partyA } },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(zeroRoleWithParty.payload.templateId).toBe(zeroRoleTemplateA);
    expect(zeroRoleWithParty.payload.partyId).toBe(partyA);
    expect(zeroRoleWithParty.payload.recipients).toEqual([]);

    await expect(
      worker.execute(
        SIGN_FLOW_PROPOSE_DRAFT_COMMAND,
        {
          actingUserId: ownerA,
          payload: {
            templateId: zeroRoleTemplateA,
            recipients: [
              {
                roleKey: 'r1',
                signerRole: 'signer',
                roleLabel: 'Bên B',
                routingOrder: 1,
                name: 'Explicit Signer',
                email: 'explicit@saomai.example.test',
                deliveryMode: 'email',
                requireEmailOtp: false,
              },
            ],
          },
        },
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

  it('snapshots preMergeDetectedTagsByDoc and preMergeDetectedTags before queueing DOCX merge (#13727)', async () => {
    const fPdf = await seedPdfFile(orgA, ownerA, 'docx-snapshot-pdf');
    const docxSha = randomUUID().replaceAll('-', '').padEnd(64, 'd').slice(0, 64);
    const docxKey = `org/${orgA}/${docxSha}`;
    const docxGen = `content:${docxSha}`;
    const expectedTag = {
      pageNumber: 1,
      fieldType: 'signature',
      roleOrder: 1,
      roleKey: 'r1',
      required: true,
      label: null,
      xNorm: 0.1,
      yNorm: 0.7,
      wNorm: 0.25,
      hNorm: 0.08,
    };

    const docxTplId = await admin(async (c) => {
      const docxFileId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.file (
             org_id, filename, content_type, size_bytes, storage_key, generation, sha256, source, created_by
           ) VALUES ($1, 'template.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 2048, $2, $3, $4, 'sign_document', $5)
           RETURNING id`,
          [orgA, docxKey, docxGen, docxSha, ownerA],
        )
      ).rows[0]!.id;

      const tplId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_sign.template (
             org_id, title, routing_mode, allow_delegation,
             source_file_id, source_storage_key, source_generation, source_sha256,
             source_docx_file_id, source_docx_storage_key, source_docx_generation, source_docx_sha256,
             merge_variables_json, detected_tags_json,
             inspect_status, page_count, status, created_by
           ) VALUES (
             $1, 'Mẫu DOCX có thẻ ký', 'sequential', false,
             $2, $3, $4, $5,
             $6, $7, $8, $9,
             '["party_name"]'::jsonb, $10::jsonb,
             'passed', 1, 'active', $11
           )
           RETURNING id`,
          [
            orgA,
            fPdf.id,
            fPdf.storageKey,
            fPdf.generation,
            fPdf.sha256,
            docxFileId,
            docxKey,
            docxGen,
            docxSha,
            JSON.stringify([expectedTag]),
            ownerA,
          ],
        )
      ).rows[0]!.id;

      await c.query(
        `INSERT INTO ludy_sign.template_role (
           org_id, template_id, role_key, signer_role, role_label, routing_order, delivery_mode, require_email_otp
         ) VALUES ($1, $2, 'r1', 'signer', 'Bên B', 1, 'email', false)`,
        [orgA, tplId],
      );
      return tplId;
    });

    const flow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Snapshot DOCX tags #13727',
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
                templateId: docxTplId,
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
    expect(dispatched.proposalsEnqueued).toHaveLength(1);

    const approved = await app.execute<{ envelopeId: string; status: 'draft' }>(
      'kernel.proposal.approve',
      { id: dispatched.proposalsEnqueued[0]!, revision: 1 },
      { actor: asMfa(adminA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(approved.status).toBe('draft');

    const createdEvt = await admin(async (c) => {
      const r = await c.query<{
        payload_json: {
          pendingDocxMerge?: boolean;
          preMergeDetectedTags?: unknown[];
          preMergeDetectedTagsByDoc?: Record<string, unknown[]>;
        };
      }>(
        `SELECT payload_json FROM ludy_sign.signing_event
         WHERE org_id = $1 AND envelope_id = $2 AND event_type = 'envelope_created'`,
        [orgA, approved.envelopeId],
      );
      return r.rows[0]!;
    });
    expect(createdEvt.payload_json.pendingDocxMerge).toBe(true);
    expect(createdEvt.payload_json.preMergeDetectedTagsByDoc).toEqual({ '1': [expectedTag] });
    expect(createdEvt.payload_json.preMergeDetectedTags).toEqual([expectedTag]);
  });

  it('skips cc collision on recByEmail when binding member user_id on non-template renewals (#13727)', async () => {
    const fCol = await seedPdfFile(orgA, ownerA, 'cc-collision-contract');
    const srcEnvId = await admin(async (c) => {
      const envId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_sign.envelope (
             org_id, title, status, routing_mode, source_kind, source_file_id, source_storage_key,
             source_generation, source_sha256, inspect_status, seal_status, sealed_sha256,
             completed_at, created_by
           ) VALUES ($1, 'Hợp đồng kiểm tra CC', 'completed', 'sequential', 'standalone', $2, $3, $4, $5, 'passed', 'sealed', $6, now(), $7)
           RETURNING id`,
          [orgA, fCol.id, fCol.storageKey, fCol.generation, fCol.sha256, 'e'.repeat(64), ownerA],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_sign.signer (
           org_id, envelope_id, role_key, routing_order, signer_role, role_label, name, email,
           delivery_mode, user_id, status
         ) VALUES ($1, $2, NULL, 1, 'signer', 'Giám đốc', 'Owner A', 'owner-a@sign-flow.test', 'email', $3, 'signed')`,
        [orgA, envId, ownerA],
      );
      return envId;
    });

    const flow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'CC email collision #13727',
        triggerType: 'event',
        triggerEvent: 'sign.envelope.completed',
        legalEntityId: entityA,
        steps: [
          {
            id: 'propose_cc_collision',
            kind: 'action',
            actionType: SIGN_FLOW_DRAFT_COMMAND,
            config: {
              payload: {
                sourceEnvelopeId: srcEnvId,
                recipients: [
                  {
                    roleKey: 'r1',
                    signerRole: 'signer',
                    roleLabel: 'Giám đốc',
                    routingOrder: 1,
                    name: 'Owner A',
                    email: 'owner-a@sign-flow.test',
                    deliveryMode: 'email',
                    requireEmailOtp: false,
                  },
                  {
                    roleKey: 'r2',
                    signerRole: 'cc',
                    roleLabel: 'Lưu trữ',
                    routingOrder: 2,
                    name: 'Owner A CC',
                    email: 'owner-a@sign-flow.test',
                    deliveryMode: 'email',
                    requireEmailOtp: false,
                  },
                ],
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
        rawPayload: { envelopeId: srcEnvId, sourceKind: 'standalone' },
        triggerActorUserId: ownerA,
      },
    );
    expect(dispatched.status).toBe('waiting_approval');
    expect(dispatched.proposalsEnqueued).toHaveLength(1);

    const approved = await app.execute<{ envelopeId: string; status: 'draft' }>(
      'kernel.proposal.approve',
      { id: dispatched.proposalsEnqueued[0]!, revision: 1 },
      { actor: asMfa(adminA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    expect(approved.status).toBe('draft');

    const signers = await admin(async (c) => {
      const r = await c.query<{ role_key: string; signer_role: string; user_id: string | null }>(
        `SELECT role_key, signer_role, user_id FROM ludy_sign.signer
         WHERE org_id = $1 AND envelope_id = $2 ORDER BY routing_order ASC`,
        [orgA, approved.envelopeId],
      );
      return r.rows;
    });
    expect(signers).toEqual([
      { role_key: 'r1', signer_role: 'signer', user_id: ownerA },
      { role_key: 'r2', signer_role: 'cc', user_id: null },
    ]);
  });

  it('does not infer CRM context from sourceEnvelopeId when sourceKind is explicitly set (#13727)', async () => {
    const fQuoteEnv = await seedPdfFile(orgA, ownerA, 'quote-source-env');
    const quotePartyId = await admin(async (c) => {
      return (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.party (org_id, kind, name, email, tax_code)
           VALUES ($1, 'organization', 'Khách báo giá cũ', 'old-quote@example.test', '0319999001')
           RETURNING id`,
          [orgA],
        )
      ).rows[0]!.id;
    });
    const orderPartyId = await admin(async (c) => {
      return (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.party (org_id, kind, name, email, tax_code)
           VALUES ($1, 'organization', 'Khách đơn hàng mới', 'new-order@example.test', '0319999002')
           RETURNING id`,
          [orgA],
        )
      ).rows[0]!.id;
    });
    const quoteId = randomUUID();
    const orderId = randomUUID();

    const quoteEnvId = await admin(async (c) => {
      let localDealId = dealA;
      if (!localDealId) {
        const pipelineId = (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_crm.pipeline (org_id, name, is_default, position)
             VALUES ($1, 'Sales 13727', false, 98) RETURNING id`,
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
        localDealId = (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_crm.deal (org_id, party_id, title, amount, currency, stage_id, sort_key, created_by)
             VALUES ($1, $2, 'Deal 13727', '330000', 'VND', $3, 'z1', $4) RETURNING id`,
            [orgA, quotePartyId, stageId, ownerA],
          )
        ).rows[0]!.id;
      }
      await c.query(
        `INSERT INTO ludy_crm.quote (
           org_id, id, deal_id, party_id, valid_until, created_by, status, number,
           sent_at, sent_via, issuer_entity_id, subtotal, vat_amount, total, currency
         ) VALUES ($1, $2, $3, $4, '2031-12-31', $5, 'accepted', 'BG-13727', now(), 'link', $6, '300000', '30000', '330000', 'VND')`,
        [orgA, quoteId, localDealId, quotePartyId, ownerA, entityA],
      );
      await c.query(
        `INSERT INTO ludy_crm.sales_order (
           org_id, id, party_id, issuer_entity_id, number, order_date, status,
           buyer_name, currency, subtotal, vat_amount, total, payment_status, confirmed_at, payment_paid_at, created_by
         ) VALUES ($1, $2, $3, $4, 'DH-13727', CURRENT_DATE, 'confirmed', 'Khách đơn hàng mới', 'VND', 150000, 0, 150000, 'paid', now(), now(), $5)`,
        [orgA, orderId, orderPartyId, entityA, ownerA],
      );
      return (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_sign.envelope (
             org_id, title, status, routing_mode, source_kind, source_id, source_file_id, source_storage_key,
             source_generation, source_sha256, inspect_status, seal_status, sealed_sha256,
             completed_at, created_by
           ) VALUES ($1, 'Hợp đồng báo giá cũ', 'completed', 'sequential', 'crm_quote', $2, $3, $4, $5, $6, 'passed', 'sealed', $7, now(), $8)
           RETURNING id`,
          [orgA, quoteId, fQuoteEnv.id, fQuoteEnv.storageKey, fQuoteEnv.generation, fQuoteEnv.sha256, 'f'.repeat(64), ownerA],
        )
      ).rows[0]!.id;
    });

    const runDispatch = async (name: string, payload: Record<string, unknown>) => {
      const flow = await app.execute<FlowView>(
        'kernel.flow.create',
        {
          name,
          triggerType: 'event',
          triggerEvent: 'sign.envelope.completed',
          legalEntityId: entityA,
          steps: [
            {
              id: 'propose',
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
          rawPayload: { envelopeId: quoteEnvId, sourceKind: 'crm_quote' },
          triggerActorUserId: ownerA,
        },
      );
      expect(res.status, name).toBe('waiting_approval');
      expect(res.proposalsEnqueued, name).toHaveLength(1);
      return admin(async (c) => {
        const r = await c.query<{
          payload: {
            sourceKind: string;
            sourceId: string | null;
            partyId: string | null;
            contractValue: string | null;
            currency: string | null;
          };
        }>(
          'SELECT payload FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2',
          [orgA, res.proposalsEnqueued[0]!],
        );
        return r.rows[0]!.payload;
      });
    };

    const standalonePayload = await runDispatch('Explicit standalone #13727', {
      sourceEnvelopeId: quoteEnvId,
      sourceKind: 'standalone',
    });
    expect(standalonePayload.sourceKind).toBe('standalone');
    expect(standalonePayload.sourceId).toBeNull();
    expect(standalonePayload.partyId).toBeNull();
    expect(standalonePayload.contractValue).toBeNull();
    expect(standalonePayload.currency).toBeNull();

    const orderPayload = await runDispatch('Explicit crm_order #13727', {
      sourceEnvelopeId: quoteEnvId,
      sourceKind: 'crm_order',
      salesOrderId: orderId,
    });
    expect(orderPayload.sourceKind).toBe('crm_order');
    expect(orderPayload.sourceId).toBe(orderId);
    expect(orderPayload.partyId).toBe(orderPartyId);
    expect(orderPayload.contractValue).toBeNull();
    expect(orderPayload.currency).toBeNull();

    const inferredPayload = await runDispatch('Omitted sourceKind #13727', {
      sourceEnvelopeId: quoteEnvId,
    });
    expect(inferredPayload.sourceKind).toBe('standalone');
    expect(inferredPayload.sourceId).toBeNull();
    expect(inferredPayload.partyId).toBe(quotePartyId);
    expect(inferredPayload.contractValue).toBe('330000');
    expect(inferredPayload.currency).toBe('VND');

    // Cross-entity security invariant: explicit sourceKind: 'standalone' must still enforce
    // legal-entity scope and preserve resolvedEntityId from the source envelope's linked quote.
    const fEntityB = await seedPdfFile(orgA, ownerA, 'quote-entity-b-env');
    const quoteBId = randomUUID();
    const { entityB, quoteEnvBId } = await admin(async (c) => {
      const nextEntityId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by)
           VALUES ($1, 'Chi nhánh B #13727', 'branch', $2) RETURNING id`,
          [orgA, ownerA],
        )
      ).rows[0]!.id;
      let localDealId = dealA;
      if (!localDealId) {
        const stageId = (
          await c.query<{ id: string }>(
            `SELECT id FROM ludy_crm.pipeline_stage WHERE org_id = $1 ORDER BY position ASC LIMIT 1`,
            [orgA],
          )
        ).rows[0]!.id;
        localDealId = (
          await c.query<{ id: string }>(
            `INSERT INTO ludy_crm.deal (org_id, party_id, title, amount, currency, stage_id, sort_key, created_by)
             VALUES ($1, $2, 'Deal 13727 B', '440000', 'VND', $3, 'z2', $4) RETURNING id`,
            [orgA, quotePartyId, stageId, ownerA],
          )
        ).rows[0]!.id;
      }
      await c.query(
        `INSERT INTO ludy_crm.quote (
           org_id, id, deal_id, party_id, valid_until, created_by, status, number,
           sent_at, sent_via, issuer_entity_id, subtotal, vat_amount, total, currency
         ) VALUES ($1, $2, $3, $4, '2031-12-31', $5, 'accepted', 'BG-13727-B', now(), 'link', $6, '400000', '40000', '440000', 'VND')`,
        [orgA, quoteBId, localDealId, quotePartyId, ownerA, nextEntityId],
      );
      const envId = (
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
      return { entityB: nextEntityId, quoteEnvBId: envId };
    });

    // Scoped flow on entityA must fail closed with RECORD_UNREADABLE against entityB's quote-linked source envelope.
    const scopedCrossEntityFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Cross-entity scoped standalone #13727',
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

    // Unscoped flow must still file the proposal under entityB (not default entityA) without inferring party/price.
    const unscopedFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Cross-entity unscoped standalone #13727',
        triggerType: 'event',
        triggerEvent: 'sign.envelope.completed',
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
      { flowId: unscopedFlow.id },
      { actor: asUser(ownerA), orgId: orgA, idempotencyKey: randomUUID() },
    );
    const unscopedRes = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId: orgA,
        flowId: unscopedFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.envelope.completed',
        rawPayload: { envelopeId: quoteEnvBId, sourceKind: 'crm_quote' },
        triggerActorUserId: ownerA,
      },
    );
    expect(unscopedRes.status).toBe('waiting_approval');
    expect(unscopedRes.proposalsEnqueued).toHaveLength(1);
    const unscopedProp = await admin(async (c) => {
      const r = await c.query<{
        legal_entity_id: string | null;
        payload: {
          sourceKind: string;
          partyId: string | null;
          contractValue: string | null;
          currency: string | null;
        };
      }>(
        'SELECT legal_entity_id, payload FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2',
        [orgA, unscopedRes.proposalsEnqueued[0]!],
      );
      return r.rows[0]!;
    });
    expect(unscopedProp.legal_entity_id).toBe(entityB);
    expect(unscopedProp.payload.sourceKind).toBe('standalone');
    expect(unscopedProp.payload.partyId).toBeNull();
    expect(unscopedProp.payload.contractValue).toBeNull();
    expect(unscopedProp.payload.currency).toBeNull();
  });
});
