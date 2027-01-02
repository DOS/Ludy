// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant suite for finance.disbursement_batch.attention_needed (#14500):
//   1. Non-system user actor is refused with FORBIDDEN (403) on system-only eval query
//   2. Cross-org legalEntityId is refused with LEGAL_ENTITY_NOT_ALLOWED on eval query
//   3. Cross-org dispatch is blocked
//   4. Disabled finance module is refused with MODULE_OFF (404)
//   5. Zero nested R0 audit_event writes from finance.flow.disbursement_batch_attention_eval (#14104)
//   6. Strict PII/UUID/bank/reference scrubbing in eval output and ai_preflight facts
//      (fallbackTainted === false, zero legalEntityId/runKey/batchId/proposalId/supplierId/ownerId/provider/cancelReason)
//   7. Content-free standalone task: member calling kernel.task.list sees zero disbursement counts or VND totals
//   8. Custom flow interpolating disbursementBatch.* into kernel.flow.create_task fails with PRIVATE_SOURCE_VISIBILITY_LEAK
//   9. Demoted member actor is blocked from evaluateFlowScheduleCandidates and flow.dispatch (MANAGERS gate)
// Self-contained under test/invariant/: imports only workspace packages, ./fixtures/** helpers, and code under test.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import {
  createOrg,
  kernelCommands,
  kernelQueries,
  upsertIdentity,
  type FlowAiPreflightResult,
  type FlowDispatchResult,
  type FlowScheduleCandidatesResult,
} from '@ludy/kernel';
import type { FlowView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  financeCommands,
  financeQueries,
  type FlowDisbursementBatchAttentionCandidate,
} from '@ludy/mod-finance';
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

suite('finance.disbursement_batch.attention_needed security invariants (#14500)', () => {
  const dbName = `ludy_test_inv_disb_flow_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const hashKeyId = 'k-inv-disb-1';
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let orgA = '';
  let orgB = '';
  let orgOff = '';
  let ownerA = '';
  let demotedAdmin = '';
  let regularMember = '';
  let ownerB = '';
  let ownerOff = '';
  let entityA1 = '';
  let entityB1 = '';
  let entityOff1 = '';
  let supplierA = '';
  let bankAccountA = '';
  let bankHashA = '';
  let supplierOff = '';
  let bankAccountOff = '';
  let bankHashOff = '';
  let todayIso = '';
  let periodYm = '';

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const asSystem = { type: 'system' as const, component: 'kernel.flows' };

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function seedSupplierWithBank(
    c: pg.Client,
    orgId: string,
    ownerId: string,
    name: string,
  ): Promise<{ supplierId: string; bankAccountId: string; numberHash: string }> {
    const supplierId = randomUUID();
    const bankAccountId = randomUUID();
    const numberHash = randomBytes(32).toString('hex');
    await c.query('BEGIN');
    try {
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name, tax_code, email)
         VALUES ($1, $2, 'organization', $3, $4, 'ap@inv-disb.test')`,
        [orgId, supplierId, name, `03${Math.floor(10000000 + Math.random() * 89999999)}`],
      );
      await c.query(
        `INSERT INTO ludy_finance.supplier_bank_account
          (org_id, id, party_id, bank_name, account_holder_sealed, number_sealed, number_hash, hash_key_id, last4, status, created_by, created_at)
         VALUES ($1, $2, $3, 'VCB', 'ludy:s1:test-holder', 'ludy:s1:test-number', $4, $5, '1234', 'active', $6, pg_catalog.now() - interval '45 days')`,
        [orgId, bankAccountId, supplierId, numberHash, hashKeyId, ownerId],
      );
      await c.query(
        `INSERT INTO ludy_finance.supplier_bank_account_change
          (org_id, id, party_id, account_id, kind, new_number_hash, changed_by, step_up_at)
         VALUES ($1, $2, $3, $4, 'added', $5, $6, pg_catalog.now())`,
        [orgId, randomUUID(), supplierId, bankAccountId, numberHash, ownerId],
      );
      await c.query('COMMIT');
    } catch (err) {
      await c.query('ROLLBACK');
      throw err;
    }
    return { supplierId, bankAccountId, numberHash };
  }

  async function seedPaymentBatch(opts: {
    orgId: string;
    legalEntityId: string;
    supplierId: string;
    bankAccountId: string;
    numberHash: string;
    ownerId: string;
    amount: string;
    status: 'ambiguous' | 'failed';
  }): Promise<{ batchId: string; proposalId: string }> {
    const documentId = randomUUID();
    const entryId = randomUUID();
    const paymentId = randomUUID();
    const payProposalId = randomUUID();
    const batchId = randomUUID();
    const batchProposalId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.purchase_document
            (org_id, id, legal_entity_id, party_id, invoice_number, invoice_date, due_date, subtotal, vat_amount, total)
           VALUES ($1, $2, $3, $4, $5, $6::date, $6::date, $7::numeric(19, 4), 0, $7::numeric(19, 4))`,
          [opts.orgId, documentId, opts.legalEntityId, opts.supplierId, `AP-${randomUUID().slice(0, 8)}`, todayIso, opts.amount],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry
            (org_id, id, legal_entity_id, entry_date, description, source_type, source_id)
           VALUES ($1, $2, $3, $4::date, 'AP bill for disbursement invariant test', 'finance.purchase_document', $5)`,
          [opts.orgId, entryId, opts.legalEntityId, todayIso, documentId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line
            (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, '6422', $3::numeric(19, 4), 0, NULL, $5), ($1, $2, 2, '331', 0, $3::numeric(19, 4), $4, $5)`,
          [opts.orgId, entryId, opts.amount, opts.supplierId, opts.legalEntityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.supplier_payment
            (org_id, id, legal_entity_id, party_id, purchase_document_id, bank_account_id, number_hash, hash_key_id,
             proposal_id, amount, currency, status, approved_by, approver_step_up_at, approved_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
             $9, $10::numeric(19, 4), 'VND', 'approved', $11, pg_catalog.now() - interval '2 days', pg_catalog.now() - interval '2 days')`,
          [
            opts.orgId,
            paymentId,
            opts.legalEntityId,
            opts.supplierId,
            documentId,
            opts.bankAccountId,
            opts.numberHash,
            hashKeyId,
            payProposalId,
            opts.amount,
            opts.ownerId,
          ],
        );
        await c.query(
          `INSERT INTO ludy_finance.disbursement_batch (
             org_id, id, legal_entity_id, provider, proposal_id, approved_by, approver_step_up_at,
             total_amount, currency, status, created_at, updated_at
           ) VALUES (
             $1, $2, $3, 'disbursement_tingee', $4, $5, pg_catalog.now() - interval '4 hours',
             $6::numeric(19, 4), 'VND', $7, pg_catalog.now() - interval '4 hours', pg_catalog.now() - interval '2 hours'
           )`,
          [opts.orgId, batchId, opts.legalEntityId, batchProposalId, opts.ownerId, opts.amount, opts.status],
        );
        await c.query(
          `INSERT INTO ludy_finance.disbursement_batch_item (
             org_id, id, legal_entity_id, batch_id, supplier_payment_id, purchase_document_id,
             idempotency_key, amount, status, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8::numeric(19, 4), $9, pg_catalog.now() - interval '4 hours', pg_catalog.now() - interval '2 hours'
           )`,
          [
            opts.orgId,
            randomUUID(),
            opts.legalEntityId,
            batchId,
            paymentId,
            documentId,
            `LUDY-${randomBytes(12).toString('hex')}`,
            opts.amount,
            opts.status,
          ],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    return { batchId, proposalId: batchProposalId };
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
    dbIds = await resolveDbIdentifiers(adminUrl);
    await setActiveRolePasswords(
      adminUrl,
      { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' },
      dbIds,
    );

    const login = (user: string, password: string) => {
      const url = new URL(adminUrl);
      url.username = dbIds ? dbIds.roleName(user) : user;
      url.password = password;
      return url.toString();
    };

    const buildRuntime = (url: string) => {
      const pool = createDbPool({ connectionString: url, max: 4 }, dbIds);
      pools.push(pool);
      const db = createDb(pool);
      const rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...financeCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
      });
      return { rt, db };
    };

    const appBuilt = buildRuntime(login('ludy_app', 'test-app-pw'));
    const workerBuilt = buildRuntime(login('ludy_worker', 'test-worker-pw'));
    app = appBuilt.rt;
    worker = workerBuilt.rt;

    // One fresh owner user per org (well under org_create_per_day = 5).
    ownerA = await upsertIdentity(appBuilt.db, {
      issuer: 'inv-disb-flow-test',
      subject: randomUUID(),
      email: 'inv-disb-a@example.com',
      name: 'Inv Owner A',
    });
    demotedAdmin = await upsertIdentity(appBuilt.db, {
      issuer: 'inv-disb-flow-test',
      subject: randomUUID(),
      email: 'inv-disb-demoted@example.com',
      name: 'Inv Demoted Admin',
    });
    regularMember = await upsertIdentity(appBuilt.db, {
      issuer: 'inv-disb-flow-test',
      subject: randomUUID(),
      email: 'inv-disb-member@example.com',
      name: 'Inv Regular Member',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'inv-disb-flow-test',
      subject: randomUUID(),
      email: 'inv-disb-b@example.com',
      name: 'Inv Owner B',
    });
    ownerOff = await upsertIdentity(appBuilt.db, {
      issuer: 'inv-disb-flow-test',
      subject: randomUUID(),
      email: 'inv-disb-off@example.com',
      name: 'Inv Owner Off',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'Inv Disb Org A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'Inv Disb Org B')).orgId;
    orgOff = (await createOrg(app, asUser(ownerOff), 'Inv Disb Org Off')).orgId;

    await admin(async (c) => {
      const vnNow = await c.query<{ today: string }>(
        `SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS today`,
      );
      todayIso = vnNow.rows[0]!.today;
      periodYm = todayIso.slice(0, 7);

      const getDefaultEntity = async (oid: string) =>
        (
          await c.query<{ id: string }>(
            'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
            [oid],
          )
        ).rows[0]!.id;

      entityA1 = await getDefaultEntity(orgA);
      entityB1 = await getDefaultEntity(orgB);
      entityOff1 = await getDefaultEntity(orgOff);

      await c.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
         VALUES ($1, $2, 'admin'), ($1, $3, 'member')`,
        [orgA, demotedAdmin, regularMember],
      );

      const sA = await seedSupplierWithBank(c, orgA, ownerA, 'Private Vendor Inv A');
      supplierA = sA.supplierId;
      bankAccountA = sA.bankAccountId;
      bankHashA = sA.numberHash;

      const sOff = await seedSupplierWithBank(c, orgOff, ownerOff, 'Private Vendor Inv Off');
      supplierOff = sOff.supplierId;
      bankAccountOff = sOff.bankAccountId;
      bankHashOff = sOff.numberHash;
    });
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) {
      await p.end();
    }
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(
      `SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE datname = $1 AND pid <> pg_catalog.pg_backend_pid()`,
      [dbName],
    );
    await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await root.end();
  }, 60_000);

  it('enforces system-only access, cross-org isolation, module-off gate, zero nested R0 audit writes, and strict PII scrubbing', async () => {
    // 1. Non-system user actor is refused with FORBIDDEN (403).
    await expect(
      app.query<FlowDisbursementBatchAttentionCandidate[]>(
        'finance.flow.disbursement_batch_attention_eval',
        { legalEntityId: entityA1 },
        { orgId: orgA, actor: asUser(ownerA) },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 2. Cross-org legalEntityId throws LEGAL_ENTITY_NOT_ALLOWED.
    await expect(
      worker.query<FlowDisbursementBatchAttentionCandidate[]>(
        'finance.flow.disbursement_batch_attention_eval',
        { legalEntityId: entityB1 },
        { orgId: orgA, actor: asSystem },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });

    const seeded = await seedPaymentBatch({
      orgId: orgA,
      legalEntityId: entityA1,
      supplierId: supplierA,
      bankAccountId: bankAccountA,
      numberHash: bankHashA,
      ownerId: ownerA,
      amount: '5000000.0000',
      status: 'ambiguous',
    });

    // 3. Zero nested R0 audit_event writes from system eval query (#14104).
    const auditBefore = await admin(async (c) =>
      Number(
        (
          await c.query<{ n: string }>(
            `SELECT pg_catalog.count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.n,
      ),
    );
    const evalRows = await worker.query<FlowDisbursementBatchAttentionCandidate[]>(
      'finance.flow.disbursement_batch_attention_eval',
      { legalEntityId: entityA1 },
      { orgId: orgA, actor: asSystem },
    );
    const auditAfter = await admin(async (c) =>
      Number(
        (
          await c.query<{ n: string }>(
            `SELECT pg_catalog.count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.n,
      ),
    );
    expect(auditAfter).toBe(auditBefore);
    expect(evalRows).toHaveLength(1);

    const evalJson = JSON.stringify(evalRows[0]);
    for (const privateValue of [
      seeded.batchId,
      seeded.proposalId,
      supplierA,
      ownerA,
      'Private Vendor Inv A',
      'disbursement_tingee',
    ]) {
      expect(evalJson).not.toContain(privateValue);
    }

    // 4. Cross-org dispatch is blocked and ai_preflight drops legalEntityId, runKey, and spoofed PII.
    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'disbursement_batch_attention_review', enable: false },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const flow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: installed.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    const crossOrgDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.disbursement_batch.attention_needed',
        idempotencyKey: `sched:${flow.id}:disb:inv-cross-org`,
        rawPayload: {
          legalEntityId: entityB1,
          asOfDate: todayIso,
          period: periodYm,
          bucket: 'ambiguous',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(crossOrgDispatch.status).toBe('blocked');

    const sweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 5 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep.candidates).toHaveLength(1);
    const cand = sweep.candidates[0]!;

    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: cand.triggerEventId,
        triggerEventType: 'finance.disbursement_batch.attention_needed',
        idempotencyKey: cand.idempotencyKey,
        rawPayload: {
          ...cand.rawPayload,
          vendorName: 'SPOOFED-VENDOR-INV',
          bankAccountNumber: '1903000111222',
          reference: 'LUDY-spoofedinvref123456',
          cancelReason: 'SPOOFED-REASON-INV',
        },
        deferAiSteps: true,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(deferred.status).toBe('waiting_ai');

    const preflight = await worker.execute<FlowAiPreflightResult>(
      'kernel.flow.ai_preflight',
      {
        runId: deferred.runId!,
        stepIndex: 0,
        rawPayload: {
          ...cand.rawPayload,
          vendorName: 'SPOOFED-PREFLIGHT-INV',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(preflight.proceed).toBe(true);
    if (!preflight.proceed) throw new Error('expected preflight to proceed');
    expect(preflight.request.kind).toBe('ai.summarize');
    if (preflight.request.kind !== 'ai.summarize') throw new Error('expected ai.summarize');
    expect(preflight.fallbackTainted).toBe(false);
    expect(Object.keys(preflight.request.facts)).not.toContain('disbursementBatch.legalEntityId');
    expect(Object.keys(preflight.request.facts)).not.toContain('disbursementBatch.runKey');

    const preflightJson = JSON.stringify(preflight.request);
    for (const privateValue of [
      entityA1,
      ownerA,
      supplierA,
      evalRows[0]!.runKey,
      seeded.batchId,
      seeded.proposalId,
      'Private Vendor Inv A',
      'disbursement_tingee',
      'SPOOFED-VENDOR-INV',
      'SPOOFED-PREFLIGHT-INV',
      '1903000111222',
      'LUDY-spoofedinvref123456',
      'SPOOFED-REASON-INV',
    ]) {
      expect(preflightJson).not.toContain(privateValue);
    }

    // 5. Member calling kernel.task.list must NOT see manager-only disbursement counts or VND totals.
    const completed = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.disbursement_batch.attention_needed',
        idempotencyKey: `sched:${flow.id}:disb:inv-content-free-task`,
        rawPayload: cand.rawPayload,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(completed.status).toBe('succeeded');

    const memberTasks = await app.query<{ tasks: Array<{ title: string; description: string | null }> }>(
      'kernel.task.list',
      {},
      { orgId: orgA, actor: asUser(regularMember) },
    );
    expect(memberTasks.tasks.length).toBeGreaterThanOrEqual(1);
    const memberTaskText = JSON.stringify(memberTasks.tasks);
    for (const leaked of ['5000000', 'Trạng thái mơ hồ', 'ambiguous', '1 lô', seeded.batchId, seeded.proposalId]) {
      expect(memberTaskText).not.toContain(leaked);
    }

    // 6. Custom flow interpolating disbursementBatch.* into standalone task is blocked with PRIVATE_SOURCE_VISIBILITY_LEAK.
    const leakCreated = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Disbursement task leak test',
        triggerType: 'schedule',
        triggerEvent: 'finance.disbursement_batch.attention_needed',
        triggerConfig: {},
        conditions: { combinator: 'and', rules: [] },
        steps: [
          {
            id: 'leak_task',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: {
              title: 'Leak {{trigger.disbursementBatch.attentionTotalVnd}}',
              description: 'Total {{trigger.disbursementBatch.attentionTotalCount}}',
            },
          },
        ],
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const leakFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: leakCreated.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const leakRes = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: leakFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.disbursement_batch.attention_needed',
        idempotencyKey: `sched:${leakFlow.id}:disb:inv-leak-test`,
        rawPayload: cand.rawPayload,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(leakRes.status).toBe('failed');
    expect(leakRes.reasonCode).toBe('PRIVATE_SOURCE_VISIBILITY_LEAK');

    // 6b. Custom flow chaining ai.summarize (AI off / ai_fallback, static config) into create_task is also blocked.
    const fallbackLeakCreated = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Disbursement AI fallback task leak test',
        triggerType: 'schedule',
        triggerEvent: 'finance.disbursement_batch.attention_needed',
        triggerConfig: {},
        conditions: { combinator: 'and', rules: [] },
        steps: [
          {
            id: 'ai_sum',
            kind: 'ai',
            actionType: 'ai.summarize',
            onAiUnavailable: 'use_deterministic_fallback',
            config: { coworkerKey: 'finance', language: 'vi' },
          },
          {
            id: 'leak_fallback_task',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: {
              title: 'Disbursement review',
              description: '{{steps.ai_sum.summary}}',
            },
          },
        ],
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const fallbackLeakFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: fallbackLeakCreated.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const fallbackLeakRes = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: fallbackLeakFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.disbursement_batch.attention_needed',
        idempotencyKey: `sched:${fallbackLeakFlow.id}:disb:inv-fallback-leak-test`,
        rawPayload: cand.rawPayload,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(fallbackLeakRes.status).toBe('partial');
    expect(fallbackLeakRes.reasonCode).toBe('PRIVATE_SOURCE_VISIBILITY_LEAK');
    const leakedFallbackTasks = await admin(async (c) =>
      Number(
        (
          await c.query<{ n: string }>(
            `SELECT pg_catalog.count(*)::text AS n FROM ludy_kernel.task WHERE org_id = $1 AND title = 'Disbursement review'`,
            [orgA],
          )
        ).rows[0]!.n,
      ),
    );
    expect(leakedFallbackTasks).toBe(0);

    // 7. Demoted member actor cannot sweep or dispatch manager-only disbursement batches.
    const demotedCreated = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Demoted Admin Disb Flow',
        triggerType: 'schedule',
        triggerEvent: 'finance.disbursement_batch.attention_needed',
        triggerConfig: {},
        conditions: { combinator: 'and', rules: [] },
        steps: [
          {
            id: 'notify_owners',
            kind: 'action',
            actionType: 'kernel.notification.dispatch',
            config: { kind: 'kernel.flow_notice' },
          },
        ],
      },
      { orgId: orgA, actor: asUser(demotedAdmin) },
    );
    const demotedFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: demotedCreated.id },
      { orgId: orgA, actor: asUser(demotedAdmin) },
    );
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.tenant_member SET role = 'member' WHERE org_id = $1 AND user_id = $2`,
        [orgA, demotedAdmin],
      );
    });
    const demotedSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: demotedFlow.id, limit: 5 },
      { orgId: orgA, actor: asSystem },
    );
    expect(demotedSweep.candidates).toEqual([]);
    const demotedDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: demotedFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.disbursement_batch.attention_needed',
        idempotencyKey: `sched:${demotedFlow.id}:disb:inv-demoted`,
        rawPayload: cand.rawPayload,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(demotedDispatch.status).toBe('blocked');

    // 8. Finance app disabled -> Runtime refuses eval with MODULE_OFF (404).
    await seedPaymentBatch({
      orgId: orgOff,
      legalEntityId: entityOff1,
      supplierId: supplierOff,
      bankAccountId: bankAccountOff,
      numberHash: bankHashOff,
      ownerId: ownerOff,
      amount: '1000000.0000',
      status: 'failed',
    });
    await app.execute(
      'kernel.org.set_app',
      { module: 'finance', enabled: false },
      { orgId: orgOff, actor: asUser(ownerOff) },
    );
    await expect(
      worker.query<FlowDisbursementBatchAttentionCandidate[]>(
        'finance.flow.disbursement_batch_attention_eval',
        { legalEntityId: entityOff1 },
        { orgId: orgOff, actor: asSystem },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });
  });
});
