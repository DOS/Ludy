// SPDX-License-Identifier: AGPL-3.0-only
// DB tests for Wave 37-5 (#13755):
//   - Scheduled trigger sign.obligation.renewal_due (30/14/7-day buckets, dedupe, strict exclusions)
//   - Starter template sign_renewal_draft_proposal (ai.summarize reusing sign.renewal_brief on
//     sanitized non-confidential metadata -> sign.flow.propose_draft -> draft-only proposal)
//   - Vy Routine domain read sign_ops_pulse (upcoming renewals + pending post-seal counts, zero PII)
//   - Strict exclusion of hr_contract, meeting_minutes, retained_org_visible = false, superseded
//     obligations, unconfirmed obligations, and cross-org rows
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FlowAiRunner, FlowAiSummarizeRequest } from '@ludy/agent';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  FLOW_STARTER_TEMPLATE_BY_KEY,
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type FlowDispatchResult,
  type FlowScheduleCandidatesResult,
  type VyRoutineDomainReadResult,
} from '@ludy/kernel';
import {
  FLOW_SCHEDULE_TRIGGER_EVENTS,
  SIGN_FLOW_DRAFT_COMMAND,
  SIGN_FLOW_DRAFT_PROPOSAL_KIND,
  VY_ROUTINE_DOMAIN_READS,
  type FlowDryRunResult,
  type FlowTemplateView,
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

suite('Wave 37-5 sign renewal trigger, template and sign_ops_pulse (#13755)', () => {
  const dbName = `ludy_test_sign_renewal_375_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let ownerA = '';
  let ownerB = '';
  let orgA = '';
  let orgB = '';
  let entityA = '';

  let envD30 = '';
  let envD14 = '';
  let envD7 = '';
  let envSuperseded = '';
  let envUnconfirmed = '';
  let envHr = '';
  let envMinPriv = '';
  let envMinPub = '';
  let envExplicitPending = '';
  let envOrgB = '';

  let obD30 = '';
  let obD14 = '';
  let obD7 = '';
  let obHr = '';
  let obMinPriv = '';
  let obMinPub = '';
  let obOrgB = '';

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
      issuer: 'sign-renewal-375-test',
      subject: randomUUID(),
      email: 'owner-a@renewal375.test',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'sign-renewal-375-test',
      subject: randomUUID(),
      email: 'owner-b@renewal375.test',
      name: 'Owner B',
    });

    ({ orgId: orgA } = await createOrg(app, asUser(ownerA), 'Renewal Org A'));
    ({ orgId: orgB } = await createOrg(app, asUser(ownerB), 'Renewal Org B'));

    await admin(async (c) => {
      entityA = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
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

    const fA = await seedPdfFile(orgA, ownerA, 'renewal-a');
    const fHr = await seedPdfFile(orgA, ownerA, 'hr-secret');
    const fMin = await seedPdfFile(orgA, ownerA, 'minutes-secret');
    const fB = await seedPdfFile(orgB, ownerB, 'renewal-b');

    const seedCompletedEnvelope = async (
      c: pg.Client,
      opts: {
        orgId: string;
        userId: string;
        title: string;
        sourceKind: string;
        file: { id: string; storageKey: string; generation: string; sha256: string };
        retainedOrgVisible?: boolean | null;
      },
    ): Promise<string> => {
      const isMinutes = opts.sourceKind === 'meeting_minutes';
      const id = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_sign.envelope (
             org_id, title, status, routing_mode, source_kind, source_id, source_file_id,
             source_storage_key, source_generation, source_sha256, inspect_status, seal_status,
             sealed_sha256, retained_org_visible, retained_reader_ids, completed_at, created_by
           ) VALUES ($1, $2, 'completed', 'sequential', $3, $4, $5, $6, $7, $8, 'passed', 'sealed', $9, $10, $11, now(), $12)
           RETURNING id`,
          [
            opts.orgId,
            opts.title,
            opts.sourceKind,
            isMinutes ? randomUUID() : null,
            opts.file.id,
            opts.file.storageKey,
            opts.file.generation,
            opts.file.sha256,
            randomUUID().replaceAll('-', '').padEnd(64, 'c').slice(0, 64),
            isMinutes ? (opts.retainedOrgVisible ?? false) : null,
            isMinutes ? [opts.userId] : null,
            opts.userId,
          ],
        )
      ).rows[0]!.id;

      await c.query(
        `INSERT INTO ludy_sign.signer (
           org_id, envelope_id, role_key, routing_order, signer_role, role_label, name, email, delivery_mode, status
         ) VALUES ($1, $2, 'r1', 1, 'signer', 'Bên B', 'Nguyễn Minh', 'minh@counterparty.example.test', 'email', 'signed')`,
        [opts.orgId, id],
      );
      return id;
    };

    const seedObligation = async (
      c: pg.Client,
      opts: {
        orgId: string;
        envelopeId: string;
        daysFromToday: number;
        status: 'confirmed' | 'proposed' | 'dismissed';
        counterpartyName: string;
        supersededBy?: string | null;
      },
    ): Promise<string> => {
      const res = await c.query<{ id: string }>(
        `INSERT INTO ludy_sign.envelope_obligation (
           org_id, envelope_id, counterparty_name, expiry_date, renewal_notice_days, auto_renew,
           contract_value, currency, status, superseded_by_envelope_id, superseded_at
         ) VALUES (
           $1, $2, $3,
           (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + $4::int,
           15, true, '125000000', 'VND', $5, $6,
           CASE WHEN $6::uuid IS NULL THEN NULL ELSE pg_catalog.now() END
         )
         RETURNING id`,
        [
          opts.orgId,
          opts.envelopeId,
          opts.counterpartyName,
          opts.daysFromToday,
          opts.status,
          opts.supersededBy ?? null,
        ],
      );
      return res.rows[0]!.id;
    };

    await admin(async (c) => {
      envD30 = await seedCompletedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'Hợp đồng bảo trì d30',
        sourceKind: 'standalone',
        file: fA,
      });
      envD14 = await seedCompletedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'Hợp đồng dịch vụ d14',
        sourceKind: 'standalone',
        file: fA,
      });
      envD7 = await seedCompletedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'Hợp đồng thuê thiết bị d7',
        sourceKind: 'standalone',
        file: fA,
      });
      envSuperseded = await seedCompletedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'Hợp đồng đã được thay thế',
        sourceKind: 'standalone',
        file: fA,
      });
      envUnconfirmed = await seedCompletedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'Hợp đồng chưa xác nhận nghĩa vụ',
        sourceKind: 'standalone',
        file: fA,
      });
      envHr = await seedCompletedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'SECRET-HR-CONTRACT',
        sourceKind: 'hr_contract',
        file: fHr,
      });
      envMinPriv = await seedCompletedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'SECRET-PRIVATE-MINUTES',
        sourceKind: 'meeting_minutes',
        file: fMin,
        retainedOrgVisible: false,
      });
      envMinPub = await seedCompletedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'SECRET-ORG-MINUTES',
        sourceKind: 'meeting_minutes',
        file: fMin,
        retainedOrgVisible: true,
      });
      envExplicitPending = await seedCompletedEnvelope(c, {
        orgId: orgA,
        userId: ownerA,
        title: 'Hợp đồng chờ xử lý sau niêm phong',
        sourceKind: 'standalone',
        file: fA,
      });
      envOrgB = await seedCompletedEnvelope(c, {
        orgId: orgB,
        userId: ownerB,
        title: 'ORG-B-CONTRACT',
        sourceKind: 'standalone',
        file: fB,
      });

      obD30 = await seedObligation(c, {
        orgId: orgA,
        envelopeId: envD30,
        daysFromToday: 25,
        status: 'confirmed',
        counterpartyName: 'PII-COUNTERPARTY-D30',
      });
      obD14 = await seedObligation(c, {
        orgId: orgA,
        envelopeId: envD14,
        daysFromToday: 12,
        status: 'confirmed',
        counterpartyName: 'PII-COUNTERPARTY-D14',
      });
      obD7 = await seedObligation(c, {
        orgId: orgA,
        envelopeId: envD7,
        daysFromToday: 5,
        status: 'confirmed',
        counterpartyName: 'PII-COUNTERPARTY-D7',
      });
      await seedObligation(c, {
        orgId: orgA,
        envelopeId: envSuperseded,
        daysFromToday: 5,
        status: 'confirmed',
        counterpartyName: 'PII-SUPERSEDED',
        supersededBy: envD7,
      });
      await seedObligation(c, {
        orgId: orgA,
        envelopeId: envUnconfirmed,
        daysFromToday: 5,
        status: 'proposed',
        counterpartyName: 'PII-UNCONFIRMED',
      });
      obHr = await seedObligation(c, {
        orgId: orgA,
        envelopeId: envHr,
        daysFromToday: 5,
        status: 'confirmed',
        counterpartyName: 'PII-HR-CONFIDENTIAL',
      });
      obMinPriv = await seedObligation(c, {
        orgId: orgA,
        envelopeId: envMinPriv,
        daysFromToday: 5,
        status: 'confirmed',
        counterpartyName: 'PII-MINUTES-PRIVATE',
      });
      obMinPub = await seedObligation(c, {
        orgId: orgA,
        envelopeId: envMinPub,
        daysFromToday: 5,
        status: 'confirmed',
        counterpartyName: 'PII-MINUTES-PUBLIC',
      });
      obOrgB = await seedObligation(c, {
        orgId: orgB,
        envelopeId: envOrgB,
        daysFromToday: 5,
        status: 'confirmed',
        counterpartyName: 'PII-ORG-B',
      });

      await c.query(
        `INSERT INTO ludy_sign.envelope_post_seal_state (org_id, envelope_id, ops_status, updated_by)
         VALUES
           ($1, $2, 'completed', $5),
           ($1, $3, 'skipped', $5),
           ($1, $4, 'pending', $5)`,
        [orgA, envSuperseded, envUnconfirmed, envExplicitPending, ownerA],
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

  it('lists and installs sign_renewal_draft_proposal in one click with zero em dashes and no Ask Ly buttons', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('sign.obligation.renewal_due');
    expect(VY_ROUTINE_DOMAIN_READS).toContain('sign_ops_pulse');

    const spec = FLOW_STARTER_TEMPLATE_BY_KEY.get('sign_renewal_draft_proposal');
    expect(spec).toBeDefined();
    expect(spec!.titleVi).not.toMatch(/[\u2013\u2014]/);
    expect(spec!.descriptionVi).not.toMatch(/[\u2013\u2014]/);
    expect(spec!.titleVi).not.toMatch(/Hỏi Ly|Ask Ly/i);

    const templates = await app.query<FlowTemplateView[]>('kernel.flow.templates.list', {}, {
      actor: asUser(ownerA),
      orgId: orgA,
    });
    const entry = templates.find((t) => t.templateKey === 'sign_renewal_draft_proposal');
    expect(entry).toBeDefined();
    expect(entry!.readyForOrg).toBe(true);
    expect(entry!.hasAiStep).toBe(true);
    expect(entry!.triggerType).toBe('schedule');
    expect(entry!.triggerEvent).toBe('sign.obligation.renewal_due');
    expect(entry!.proposalActionCount).toBe(1);

    const flow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      {
        templateKey: 'sign_renewal_draft_proposal',
        enable: true,
        legalEntityId: entityA,
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(flow.status).toBe('enabled');
    expect(flow.triggerEvent).toBe('sign.obligation.renewal_due');
    expect(flow.steps[0]?.actionType).toBe('ai.summarize');
    expect(flow.steps[1]?.actionType).toBe(SIGN_FLOW_DRAFT_COMMAND);
  });

  it('sweeps only confirmed non-confidential non-superseded obligations at d7/d14/d30 and deduplicates', async () => {
    const flows = await app.query<FlowView[]>('kernel.flow.list', {}, {
      actor: asUser(ownerA),
      orgId: orgA,
    });
    const flow = flows.find((f) => f.templateKey === 'sign_renewal_draft_proposal')!;

    const sweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(sweep1.candidates).toHaveLength(3);

    const byObligation = new Map(
      sweep1.candidates.map((c) => [String(c.rawPayload.obligationId), c]),
    );
    expect(byObligation.get(obD7)?.rawPayload.bucket).toBe('d7');
    expect(byObligation.get(obD14)?.rawPayload.bucket).toBe('d14');
    expect(byObligation.get(obD30)?.rawPayload.bucket).toBe('d30');
    expect(byObligation.has(obHr)).toBe(false);
    expect(byObligation.has(obMinPriv)).toBe(false);
    expect(byObligation.has(obMinPub)).toBe(false);
    expect(byObligation.has(obOrgB)).toBe(false);

    const serialized = JSON.stringify(sweep1.candidates);
    expect(serialized).not.toContain('PII-COUNTERPARTY');
    expect(serialized).not.toContain('125000000');

    // Run d7 with AI off (deterministic fallback) -> proposal only -> human approval -> draft only.
    const candD7 = byObligation.get(obD7)!;
    const firstPass = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId: orgA,
        flowId: flow.id,
        triggerEventId: candD7.triggerEventId,
        triggerEventType: candD7.triggerEventType,
        rawPayload: candD7.rawPayload,
        idempotencyKey: candD7.idempotencyKey,
      },
    );
    expect(firstPass.status).toBe('waiting_ai');
    expect(firstPass.runId).toBeTruthy();
    const d7RunId = firstPass.runId!;

    const aiRes = await runAutomationFlowAiJob(
      {
        runtime: worker,
        flowAiRunner: null,
        aiMeter: systemMeter(worker, { defaultMonthlyBudget: '100' }),
      },
      {
        orgId: orgA,
        flowId: flow.id,
        runId: d7RunId,
        stepIndex: 0,
        idempotencyKey: candD7.idempotencyKey,
        triggerEventId: candD7.triggerEventId,
        triggerEventType: candD7.triggerEventType,
        rawPayload: candD7.rawPayload,
      },
    );
    expect(aiRes.resume).toBe(true);
    expect(aiRes.executionMode).toBe('ai_fallback');
    expect(aiRes.dispatchJob).toBeDefined();

    const resumed = await runAutomationFlowJob({ runtime: worker }, aiRes.dispatchJob!);
    expect(resumed.status).toBe('waiting_approval');
    expect(resumed.proposalsEnqueued).toHaveLength(1);

    const proposalRow = await admin(async (c) => {
      const res = await c.query<{
        id: string;
        kind: string;
        command: string;
        status: string;
        revision: number;
      }>(
        `SELECT id, kind, command, status, revision
         FROM ludy_kernel.proposal
         WHERE org_id = $1 AND source_flow_run_id = $2`,
        [orgA, firstPass.runId],
      );
      return res.rows[0]!;
    });
    expect(proposalRow.kind).toBe(SIGN_FLOW_DRAFT_PROPOSAL_KIND);
    expect(proposalRow.command).toBe(SIGN_FLOW_DRAFT_COMMAND);
    expect(proposalRow.status).toBe('pending');

    // Run d14 with a stubbed FlowAiRunner confirming sign.renewal_brief purpose and sanitized metadata only.
    const candD14 = byObligation.get(obD14)!;
    const capturedReqs: FlowAiSummarizeRequest[] = [];
    const stubRunner: FlowAiRunner = {
      executeStep: async (req) => {
        if (req.kind === 'ai.summarize') capturedReqs.push(req);
        return {
          mode: 'ai_executed',
          tainted: true,
          output: { summary: 'Rà soát bản nháp gia hạn hợp đồng đã ký trong mốc 14 ngày.' },
          tokensIn: 24,
          tokensOut: 14,
          reasonCode: null,
        };
      },
    };
    const d14First = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId: orgA,
        flowId: flow.id,
        triggerEventId: candD14.triggerEventId,
        triggerEventType: candD14.triggerEventType,
        rawPayload: candD14.rawPayload,
        idempotencyKey: candD14.idempotencyKey,
      },
    );
    expect(d14First.runId).toBeTruthy();
    const d14RunId = d14First.runId!;
    const d14Ai = await runAutomationFlowAiJob(
      { runtime: worker, flowAiRunner: stubRunner, aiMeter: systemMeter(worker, { defaultMonthlyBudget: '100' }) },
      {
        orgId: orgA,
        flowId: flow.id,
        runId: d14RunId,
        stepIndex: 0,
        idempotencyKey: candD14.idempotencyKey,
        triggerEventId: candD14.triggerEventId,
        triggerEventType: candD14.triggerEventType,
        rawPayload: candD14.rawPayload,
      },
    );
    expect(d14Ai.executionMode).toBe('ai_executed');
    expect(d14Ai.dispatchJob).toBeDefined();
    const d14Resumed = await runAutomationFlowJob({ runtime: worker }, d14Ai.dispatchJob!);
    expect(d14Resumed.status).toBe('waiting_approval');
    expect(d14Resumed.proposalsEnqueued).toHaveLength(1);
    expect(capturedReqs).toHaveLength(1);
    const capturedReq = capturedReqs[0]!;
    expect(capturedReq.purpose).toBe('renewal_brief');
    expect(JSON.stringify(capturedReq.facts)).not.toContain('PII-COUNTERPARTY');
    expect(JSON.stringify(capturedReq.facts)).not.toContain('125000000');
    expect(capturedReq.sourceText).not.toContain('PII-COUNTERPARTY');

    // Approve d7 proposal -> creates DRAFT envelope ONLY (never auto-sent, zero signing tokens).
    await app.execute(
      'kernel.proposal.approve',
      { id: proposalRow.id, revision: proposalRow.revision },
      { actor: asMfa(ownerA), orgId: orgA },
    );
    const createdDraft = await admin(async (c) => {
      const envRes = await c.query<{ id: string; status: string; parent_envelope_id: string | null }>(
        `SELECT id, status, parent_envelope_id
         FROM ludy_sign.envelope
         WHERE org_id = $1 AND parent_envelope_id = $2`,
        [orgA, envD7],
      );
      const tokenRes = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n
         FROM ludy_sign.signing_token
         WHERE org_id = $1 AND envelope_id = $2`,
        [orgA, envRes.rows[0]?.id ?? randomUUID()],
      );
      return { env: envRes.rows[0], tokenCount: Number(tokenRes.rows[0]?.n ?? 0) };
    });
    expect(createdDraft.env?.status).toBe('draft');
    expect(createdDraft.tokenCount).toBe(0);

    // Re-running sweep deduplicates already-dispatched d7 and d14 buckets (only d30 remains).
    const sweep2 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(sweep2.candidates.map((c) => c.rawPayload.obligationId)).toEqual([obD30]);

    // Bucket-transition dedupe: even when expiry_date shifts to a fresh bucket (d3 -> new exp_key),
    // neither obD14 (pending proposal) nor obD7 (approved live renewal draft) queues another proposal.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_sign.envelope_obligation
         SET expiry_date = (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 3
         WHERE org_id = $1 AND id = ANY($2::uuid[])`,
        [orgA, [obD14, obD7]],
      );
    });
    const sweepAfterBucketShift = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(sweepAfterBucketShift.candidates.map((c) => c.rawPayload.obligationId)).toEqual([obD30]);

    // Restore obD14 and obD7 expiry dates and verify already-expired obligations fail hydration cleanly.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_sign.envelope_obligation
         SET expiry_date = (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 1
         WHERE org_id = $1 AND id = $2`,
        [orgA, obD30],
      );
    });
    const expiredBlocked = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.obligation.renewal_due',
        rawPayload: { obligationId: obD30, envelopeId: envD30 },
        idempotencyKey: `direct-expired:${randomUUID()}`,
      },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(expiredBlocked.status).toBe('blocked');
    expect(expiredBlocked.reasonCode).toBe('RECORD_UNREADABLE');
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_sign.envelope_obligation
         SET expiry_date = (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 25
         WHERE org_id = $1 AND id = $2`,
        [orgA, obD30],
      );
      await c.query(
        `UPDATE ludy_sign.envelope_obligation
         SET expiry_date = (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 12
         WHERE org_id = $1 AND id = $2`,
        [orgA, obD14],
      );
      await c.query(
        `UPDATE ludy_sign.envelope_obligation
         SET expiry_date = (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 5
         WHERE org_id = $1 AND id = $2`,
        [orgA, obD7],
      );
    });

    // Direct dispatch targeting hr_contract or meeting_minutes is strictly blocked.
    for (const [label, obId, envId] of [
      ['hr_contract', obHr, envHr],
      ['meeting_minutes_private', obMinPriv, envMinPriv],
      ['meeting_minutes_org', obMinPub, envMinPub],
    ] as const) {
      const blocked = await worker.execute<FlowDispatchResult>(
        'kernel.flow.dispatch',
        {
          flowId: flow.id,
          triggerEventId: randomUUID(),
          triggerEventType: 'sign.obligation.renewal_due',
          rawPayload: { obligationId: obId, envelopeId: envId },
          idempotencyKey: `direct-blocked:${label}:${randomUUID()}`,
        },
        { actor: SYSTEM_ACTOR, orgId: orgA },
      );
      expect(blocked.status, label).toBe('blocked');
      expect(blocked.reasonCode, label).toBe('RECORD_UNREADABLE');
    }

    // Dry run fails closed for entity-scoped flows/requests (eSign envelopes have no legal_entity_id)
    // and returns only the 3 safe Org A obligations with zero PII for org-scoped dry runs.
    const entityScopedDryRun = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: flow.id, limit: 20 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(entityScopedDryRun.checked).toBe(0);
    expect(entityScopedDryRun.samples).toEqual([]);

    const orgScopedDryRun = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { triggerType: 'schedule', triggerEvent: 'sign.obligation.renewal_due', limit: 20 },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(orgScopedDryRun.checked).toBe(3);
    expect(orgScopedDryRun.matched).toBe(3);
    expect(JSON.stringify(orgScopedDryRun.samples)).not.toContain('PII-COUNTERPARTY');
    expect(JSON.stringify(orgScopedDryRun.samples)).not.toContain('SECRET-');
  });

  it('returns non-confidential count-only sign_ops_pulse in Vy Routines and isolates orgs and disabled sign app', async () => {
    const pulseA = await app.query<VyRoutineDomainReadResult>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'sign_ops_pulse' },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(pulseA.privateRead).toBe(false);
    expect(pulseA.counts.sign_upcoming_renewals).toBe(3);
    expect(pulseA.counts.sign_pending_post_seal).toBe(4);
    expect(pulseA.recordsReadCount).toBe(7);
    expect(pulseA.summary).not.toMatch(/[\u2013\u2014]/);
    expect(pulseA.summary).not.toContain('PII-');
    expect(pulseA.summary).not.toContain('SECRET-');
    expect(pulseA.summary).not.toContain('bảo trì d30');
    expect(pulseA.summary).not.toContain('thiết bị d7');

    const pulseSysA = await worker.query<VyRoutineDomainReadResult>(
      'kernel.vy.routine.domain_read_system',
      { ownerUserId: ownerA, domainRead: 'sign_ops_pulse' },
      { actor: SYSTEM_ACTOR, orgId: orgA },
    );
    expect(pulseSysA.counts).toEqual(pulseA.counts);

    // Org B sees only its own 1 renewal and 1 pending post-seal envelope.
    const pulseB = await app.query<VyRoutineDomainReadResult>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'sign_ops_pulse' },
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(pulseB.counts.sign_upcoming_renewals).toBe(1);
    expect(pulseB.counts.sign_pending_post_seal).toBe(1);

    // When sign app is disabled for Org B, sign_ops_pulse returns zeros cleanly.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.tenant SET apps_off = array_append(apps_off, 'sign') WHERE org_id = $1`,
        [orgB],
      );
    });
    const pulseBOff = await app.query<VyRoutineDomainReadResult>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'sign_ops_pulse' },
      { actor: asUser(ownerB), orgId: orgB },
    );
    expect(pulseBOff.counts.sign_upcoming_renewals).toBe(0);
    expect(pulseBOff.counts.sign_pending_post_seal).toBe(0);
    expect(pulseBOff.recordsReadCount).toBe(0);
  });

  it('skips AI and draft proposal on multi-document envelopes without tripping the circuit breaker', async () => {
    const fMulti1 = await seedPdfFile(orgA, ownerA, 'multi-doc-1');
    const fMulti2 = await seedPdfFile(orgA, ownerA, 'multi-doc-2');
    let multiEnvId = '';
    let multiObId = '';
    await admin(async (c) => {
      multiEnvId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_sign.envelope (
             org_id, title, status, routing_mode, source_kind, source_file_id,
             source_storage_key, source_generation, source_sha256, inspect_status, seal_status,
             sealed_sha256, completed_at, created_by
           ) VALUES ($1, 'Hợp đồng nhiều tài liệu', 'completed', 'sequential', 'standalone', $2, $3, $4, $5, 'passed', 'sealed', $6, now(), $7)
           RETURNING id`,
          [orgA, fMulti1.id, fMulti1.storageKey, fMulti1.generation, fMulti1.sha256, 'd'.repeat(64), ownerA],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_sign.envelope_document (
           org_id, envelope_id, doc_index, title, file_id, storage_key, generation, source_sha256, inspect_status, page_count
         ) VALUES
           ($1, $2, 1, 'Chính', $3, $4, $5, $6, 'passed', 1),
           ($1, $2, 2, 'Phụ lục', $7, $8, $9, $10, 'passed', 1)`,
        [
          orgA,
          multiEnvId,
          fMulti1.id,
          fMulti1.storageKey,
          fMulti1.generation,
          fMulti1.sha256,
          fMulti2.id,
          fMulti2.storageKey,
          fMulti2.generation,
          fMulti2.sha256,
        ],
      );
      multiObId = (
        await c.query<{ id: string }>(
          `INSERT INTO ludy_sign.envelope_obligation (
             org_id, envelope_id, counterparty_name, expiry_date, renewal_notice_days, auto_renew,
             contract_value, currency, status
           ) VALUES (
             $1, $2, 'PII-MULTIDOC',
             (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + 10,
             15, true, '50000000', 'VND', 'confirmed'
           )
           RETURNING id`,
          [orgA, multiEnvId],
        )
      ).rows[0]!.id;
    });

    const flows = await app.query<FlowView[]>('kernel.flow.list', {}, {
      actor: asUser(ownerA),
      orgId: orgA,
    });
    const starterFlow = flows.find((f) => f.templateKey === 'sign_renewal_draft_proposal')!;
    const runRes = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId: orgA,
        flowId: starterFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.obligation.renewal_due',
        rawPayload: { obligationId: multiObId, envelopeId: multiEnvId },
        idempotencyKey: `multidoc-starter:${randomUUID()}`,
      },
    );
    expect(runRes.status).toBe('succeeded');
    expect(runRes.proposalsEnqueued).toHaveLength(0);

    // Custom flow without the isMultiDocument guard fails with SIGN_MULTIDOC_RENEWAL_REQUIRES_TEMPLATE
    // but must NOT increment consecutive_fails or pause the flow.
    const customFlow = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Custom unguarded renewal flow',
        triggerType: 'schedule',
        triggerEvent: 'sign.obligation.renewal_due',
        legalEntityId: entityA,
        steps: [
          {
            id: 'propose',
            kind: 'action',
            actionType: SIGN_FLOW_DRAFT_COMMAND,
            config: {
              title: 'Draft renewal',
              payload: { sourceEnvelopeId: '{{trigger.envelope.id}}', relationshipKind: 'renewal' },
            },
          },
        ],
      },
      { actor: asUser(ownerA), orgId: orgA },
    );
    await app.execute('kernel.flow.enable', { flowId: customFlow.id }, { actor: asUser(ownerA), orgId: orgA });

    const customRes = await runAutomationFlowJob(
      { runtime: worker },
      {
        orgId: orgA,
        flowId: customFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'sign.obligation.renewal_due',
        rawPayload: { obligationId: multiObId, envelopeId: multiEnvId },
        idempotencyKey: `multidoc-custom:${randomUUID()}`,
      },
    );
    expect(customRes.status).toBe('failed');
    expect(customRes.reasonCode).toBe('SIGN_MULTIDOC_RENEWAL_REQUIRES_TEMPLATE');

    const refreshed = await app.query<FlowView>(
      'kernel.flow.get',
      { flowId: customFlow.id },
      { actor: asUser(ownerA), orgId: orgA },
    );
    expect(refreshed.consecutiveFails).toBe(0);
    expect(refreshed.status).toBe('enabled');
  });
});
