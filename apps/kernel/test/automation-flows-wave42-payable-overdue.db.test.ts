// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 42-4 (#14047):
//   - Scheduled trigger finance.payable.overdue and starter template payable_overdue_review
//   - Reuses open-payables.ts, allocatePayable, and domain/aging.ts via finance.flow.overdue_payable_candidates
//   - Skips no_data entities (#13707), enforces excludeRunKeys before LIMIT, deduplicates once per bucket per entity
//   - AI-off deterministic fallback creates R1 review task + link-only notice with ZERO auto-payment/supplier_payment
//   - Strictly excludes supplier names, bank account numbers, and amounts from LLM preflight facts/sourceText
//   - Enforces tenant & legal-entity isolation
import { createHash, randomUUID } from 'node:crypto';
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
  type FlowAiPreflightResult,
  type FlowDispatchResult,
  type FlowScheduleCandidatesResult,
} from '@ludy/kernel';
import {
  FLOW_SCHEDULE_TRIGGER_EVENTS,
  addCalendarDays,
  type FlowView,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  compactPayableOverdueRunKey,
  financeCommands,
  financeQueries,
  type FlowOverduePayableCandidate,
} from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows Wave 42-4 finance.payable.overdue (#14047)', () => {
  const dbName = `ludy_test_flows_w42_po_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let orgA = '';
  let orgB = '';
  let ownerA = '';
  let ownerB = '';
  let entityA1 = '';
  let entityA2 = '';
  let entityB1 = '';
  let todayIso = '';

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const asSystem = { type: 'system' as const, component: 'kernel.flows' };

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function seedPayableInvoice(opts: {
    orgId: string;
    legalEntityId: string;
    supplierName: string;
    taxCode: string;
    invoiceDate: string;
    dueDate: string | null;
    total: string;
    createdBy: string;
  }): Promise<{ partyId: string; docId: string }> {
    const docId = randomUUID();
    const partyId = randomUUID();
    const fileId = randomUUID();
    const entryId = randomUUID();
    const sha256 = createHash('sha256').update(`${docId}:po.pdf`).digest('hex');
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, name, kind, tax_code)
         VALUES ($1, $2, $3, 'organization', $4)`,
        [opts.orgId, partyId, opts.supplierName, opts.taxCode],
      );
      await c.query(
        `INSERT INTO ludy_kernel.file (
           org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, created_by
         ) VALUES ($1, $2, $3, $4, 'purchase.pdf', 'application/pdf', 256, 'upload', $5)`,
        [opts.orgId, fileId, sha256, `org/${opts.orgId}/${sha256}`, opts.createdBy],
      );
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (
           org_id, id, legal_entity_id, direction, party_id, invoice_number,
           invoice_date, due_date, currency, subtotal, vat_amount, total, source_file_id, created_by
         ) VALUES (
           $1, $2, $3, 'purchase', $4, $5,
           $6::date, $7::date, 'VND', $8::numeric, 0, $8::numeric, $9, $10
         )`,
        [
          opts.orgId,
          docId,
          opts.legalEntityId,
          partyId,
          `PO-${docId.slice(0, 8)}`,
          opts.invoiceDate,
          opts.dueDate,
          opts.total,
          fileId,
          opts.createdBy,
        ],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (
           org_id, id, entry_date, description, source_type, source_id, legal_entity_id
         ) VALUES ($1, $2, $3::date, 'Supplier purchase invoice', 'finance.purchase_document', $4, $5)`,
        [opts.orgId, entryId, opts.invoiceDate, docId, opts.legalEntityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (
           org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id
         ) VALUES
           ($1, $2, 1, '6422', $3::numeric, 0, NULL, $4),
           ($1, $2, 2, '331', 0, $3::numeric, $5, $4)`,
        [opts.orgId, entryId, opts.total, opts.legalEntityId, partyId],
      );
      await c.query('COMMIT');
    });
    return { partyId, docId };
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
        commands: [...kernelCommands, ...financeCommands],
        queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries],
      });
      return { rt, db };
    };

    const appBuilt = buildRuntime(login('ludy_app', 'test-app-pw'));
    const workerBuilt = buildRuntime(login('ludy_worker', 'test-worker-pw'));
    app = appBuilt.rt;
    worker = workerBuilt.rt;

    ownerA = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w42-po-test',
      subject: randomUUID(),
      email: 'owner-a@flows-w42.test',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w42-po-test',
      subject: randomUUID(),
      email: 'owner-b@flows-w42.test',
      name: 'Owner B',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'Payable Flow Org A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'Payable Flow Org B')).orgId;

    await admin(async (c) => {
      const vnNow = await c.query<{ today: string }>(
        `SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS today`,
      );
      todayIso = vnNow.rows[0]!.today;

      entityA1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgA],
        )
      ).rows[0]!.id;
      entityA2 = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Chi nhánh A2', 'branch', $3)`,
        [orgA, entityA2, ownerA],
      );
      entityB1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgB],
        )
      ).rows[0]!.id;
    });
  });

  afterAll(async () => {
    for (const p of pools) await p.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('skips no_data entities, buckets overdue 331 payables, excludes runKeys before limit, runs AI-off fallback, scrubs LLM facts, and creates zero payments', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('finance.payable.overdue');

    const flow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'payable_overdue_review', enable: true, legalEntityId: entityA1 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(flow.status).toBe('enabled');
    expect(flow.triggerEvent).toBe('finance.payable.overdue');

    // 1. Empty / no_data entity: scheduler skips, includeNoData=true reports no_data.
    const emptySweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(emptySweep.candidates).toEqual([]);

    const noDataRows = await worker.execute<FlowOverduePayableCandidate[]>(
      'finance.flow.overdue_payable_candidates',
      { legalEntityId: entityA1, includeNoData: true, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(noDataRows).toHaveLength(1);
    expect(noDataRows[0]?.hasData).toBe(false);
    expect(noDataRows[0]?.status).toBe('no_data');

    // 2. Seed overdue payables in entityA1 across two buckets (overdue_1_30 and overdue_31_60),
    //    plus a not-due invoice (ignored), plus entityA2 (entity-isolated) and orgB (tenant-isolated).
    await seedPayableInvoice({
      orgId: orgA,
      legalEntityId: entityA1,
      supplierName: 'Secret Supplier Alpha Co Ltd',
      taxCode: '0101111111',
      invoiceDate: addCalendarDays(todayIso, -25),
      dueDate: addCalendarDays(todayIso, -10),
      total: '12000000',
      createdBy: ownerA,
    });
    await seedPayableInvoice({
      orgId: orgA,
      legalEntityId: entityA1,
      supplierName: 'Secret Supplier Beta Co Ltd',
      taxCode: '0102222222',
      invoiceDate: addCalendarDays(todayIso, -60),
      dueDate: addCalendarDays(todayIso, -45),
      total: '25000000',
      createdBy: ownerA,
    });
    // Not due yet: must not appear in overdue buckets.
    await seedPayableInvoice({
      orgId: orgA,
      legalEntityId: entityA1,
      supplierName: 'Not Due Supplier',
      taxCode: '0103333333',
      invoiceDate: addCalendarDays(todayIso, -5),
      dueDate: addCalendarDays(todayIso, 15),
      total: '9000000',
      createdBy: ownerA,
    });
    // Other entity & other org: must not leak into entityA1 flow.
    await seedPayableInvoice({
      orgId: orgA,
      legalEntityId: entityA2,
      supplierName: 'Entity A2 Supplier',
      taxCode: '0104444444',
      invoiceDate: addCalendarDays(todayIso, -100),
      dueDate: addCalendarDays(todayIso, -95),
      total: '7000000',
      createdBy: ownerA,
    });
    await seedPayableInvoice({
      orgId: orgB,
      legalEntityId: entityB1,
      supplierName: 'Org B Supplier',
      taxCode: '0105555555',
      invoiceDate: addCalendarDays(todayIso, -100),
      dueDate: addCalendarDays(todayIso, -95),
      total: '5000000',
      createdBy: ownerB,
    });

    // excludeRunKeys must be applied BEFORE limit so excluding overdue_31_60 surfaces overdue_1_30.
    const currentMonth = todayIso.slice(0, 7);
    const prevMonthEnd = addCalendarDays(`${currentMonth}-01`, -1);
    const prevMonth = prevMonthEnd.slice(0, 7);
    expect(compactPayableOverdueRunKey(entityA1, 'overdue_31_60', prevMonth)).not.toBe(
      compactPayableOverdueRunKey(entityA1, 'overdue_31_60', currentMonth),
    );

    const onlyRecent = await worker.execute<FlowOverduePayableCandidate[]>(
      'finance.flow.overdue_payable_candidates',
      {
        legalEntityId: entityA1,
        limit: 1,
        excludeRunKeys: [compactPayableOverdueRunKey(entityA1, 'overdue_31_60', currentMonth)],
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(onlyRecent).toHaveLength(1);
    expect(onlyRecent[0]?.bucket).toBe('overdue_1_30');
    expect(onlyRecent[0]?.bucketAmountDue).toBe('12000000');
    expect(onlyRecent[0]?.totalOverdueAmount).toBe('37000000');
    expect(onlyRecent[0]?.totalOverdueSupplierCount).toBe(2);
    expect(onlyRecent[0]?.totalOverdueDocumentCount).toBe(2);
    expect(onlyRecent[0]?.runKey).toBe(compactPayableOverdueRunKey(entityA1, 'overdue_1_30', currentMonth));
    expect(JSON.stringify(onlyRecent)).not.toContain('Secret Supplier');

    // A bucket dispatched in a prior month must NOT suppress the new month's alert.
    const newMonthAfterPrevRun = await worker.execute<FlowOverduePayableCandidate[]>(
      'finance.flow.overdue_payable_candidates',
      {
        legalEntityId: entityA1,
        asOfDate: todayIso,
        limit: 1,
        excludeRunKeys: [compactPayableOverdueRunKey(entityA1, 'overdue_31_60', prevMonth)],
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(newMonthAfterPrevRun).toHaveLength(1);
    expect(newMonthAfterPrevRun[0]?.bucket).toBe('overdue_31_60');
    expect(newMonthAfterPrevRun[0]?.runKey).toBe(
      compactPayableOverdueRunKey(entityA1, 'overdue_31_60', currentMonth),
    );

    // 3. Scheduler returns 2 candidates (oldest bucket first) with minimal rawPayload only.
    const sweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep1.candidates).toHaveLength(2);
    expect(sweep1.candidates.map((c) => c.rawPayload.bucket)).toEqual([
      'overdue_31_60',
      'overdue_1_30',
    ]);
    for (const cand of sweep1.candidates) {
      expect(cand.triggerEventType).toBe('finance.payable.overdue');
      expect(Object.keys(cand.rawPayload).sort()).toEqual(['bucket', 'legalEntityId']);
    }

    // 4. Dispatch both with AI off (spoofed PII must be ignored) -> 2 R1 review tasks, zero auto-payout.
    for (const cand of sweep1.candidates) {
      const res = await worker.execute<FlowDispatchResult>(
        'kernel.flow.dispatch',
        {
          flowId: flow.id,
          triggerEventId: cand.triggerEventId,
          triggerEventType: 'finance.payable.overdue',
          rawPayload: {
            ...cand.rawPayload,
            supplierName: 'SPOOFED_SUPPLIER',
            bankAccountNumber: '987654321012345',
          },
          idempotencyKey: cand.idempotencyKey,
          deferAiSteps: false,
        },
        { orgId: orgA, actor: asSystem },
      );
      expect(res.status).toBe('succeeded');
      expect(res.deduplicated).toBe(false);
    }

    await admin(async (c) => {
      const tasks = await c.query<{ title: string; description: string | null }>(
        `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 ORDER BY created_at ASC`,
        [orgA],
      );
      expect(tasks.rows).toHaveLength(2);
      const joined = tasks.rows.map((t) => `${t.title}\n${t.description ?? ''}`).join('\n---\n');
      expect(joined).toContain('Không tự động chi tiền');
      expect(joined).toContain('quá hạn 31-60 ngày');
      expect(joined).toContain('quá hạn 1-30 ngày');
      expect(joined).not.toContain('Secret Supplier');
      expect(joined).not.toContain('SPOOFED_SUPPLIER');
      expect(joined).not.toContain('987654321012345');

      const payments = await c.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM ludy_finance.supplier_payment WHERE org_id = $1`,
        [orgA],
      );
      expect(payments.rows[0]?.cnt).toBe(0);

      const proposals = await c.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM ludy_kernel.proposal WHERE org_id = $1 AND source_flow_id = $2`,
        [orgA, flow.id],
      );
      expect(proposals.rows[0]?.cnt).toBe(0);
    });

    // 5. Deduplication: repeat sweep yields 0 candidates; duplicate dispatch deduplicates.
    const sweep2 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep2.candidates).toEqual([]);

    const dupDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: sweep1.candidates[0]!.triggerEventId,
        triggerEventType: 'finance.payable.overdue',
        rawPayload: sweep1.candidates[0]!.rawPayload,
        idempotencyKey: sweep1.candidates[0]!.idempotencyKey,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(dupDispatch.deduplicated).toBe(true);

    // 6. Seed a fresh overdue_61_90 invoice with NULL dueDate (estimated as invoiceDate + PAYABLE_TERMS_DAYS = 30d)
    //    and inspect flowAiPreflight payload: zero supplier PII, zero bank accounts, and zero amounts in LLM facts/sourceText.
    await seedPayableInvoice({
      orgId: orgA,
      legalEntityId: entityA1,
      supplierName: 'Secret Supplier Gamma Co Ltd',
      taxCode: '0106666666',
      invoiceDate: addCalendarDays(todayIso, -105),
      dueDate: null,
      total: '41000000',
      createdBy: ownerA,
    });
    const sweep3 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep3.candidates).toHaveLength(1);
    const gammaCand = sweep3.candidates[0]!;
    expect(gammaCand.rawPayload.bucket).toBe('overdue_61_90');

    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: gammaCand.triggerEventId,
        triggerEventType: 'finance.payable.overdue',
        rawPayload: gammaCand.rawPayload,
        idempotencyKey: gammaCand.idempotencyKey,
        deferAiSteps: true,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(deferred.status).toBe('waiting_ai');
    expect(deferred.runId).toBeTruthy();

    const preflight = await worker.execute<FlowAiPreflightResult>(
      'kernel.flow.ai_preflight',
      {
        runId: deferred.runId!,
        stepIndex: 0,
        rawPayload: {
          ...gammaCand.rawPayload,
          supplierName: 'PREFLIGHT_SPOOF',
          bankAccountNumber: '111222333444555',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(preflight.proceed).toBe(true);
    if (preflight.proceed && preflight.request.kind === 'ai.summarize') {
      const reqSerialized = JSON.stringify({
        sourceText: preflight.request.sourceText,
        facts: preflight.request.facts,
      });
      expect(reqSerialized).not.toContain('Secret Supplier');
      expect(reqSerialized).not.toContain('PREFLIGHT_SPOOF');
      expect(reqSerialized).not.toContain('111222333444555');
      expect(reqSerialized).not.toContain('41000000');
      expect(reqSerialized).not.toContain('bucketAmountDue');
      expect(reqSerialized).not.toContain('totalOverdueAmount');
      expect(preflight.request.facts?.['payableOverdue.bucket']).toBe('overdue_61_90');
      expect(preflight.request.facts?.['payableOverdue.estimatedDueDates']).toBe(true);
      expect(preflight.request.fallbackText).toContain('ước tính theo kỳ hạn chuẩn');
      expect(preflight.request.fallbackText).toContain('Không tự động chi tiền');
    }
  });

  it('paginates legal entities past index 50 via keyset on (is_default, id) (#14075)', async () => {
    const extraIds: string[] = [];
    for (let i = 0; i < 52; i += 1) {
      extraIds.push(randomUUID());
    }
    // Sort lexicographically to match Postgres uuid ASC order; the last UUID is strictly past index 50.
    extraIds.sort();
    const lastEntityId = extraIds[extraIds.length - 1]!;

    await admin(async (c) => {
      for (let i = 0; i < extraIds.length; i += 1) {
        await c.query(
          `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, is_default, created_by)
           VALUES ($1, $2, $3, 'branch', false, $4)`,
          [orgA, extraIds[i], `Branch ${i + 1}`, ownerA],
        );
      }
    });

    await seedPayableInvoice({
      orgId: orgA,
      legalEntityId: lastEntityId,
      supplierName: 'Beyond50 Supplier',
      taxCode: '0109999999',
      invoiceDate: addCalendarDays(todayIso, -40),
      dueDate: addCalendarDays(todayIso, -12),
      total: '3000000',
      createdBy: ownerA,
    });

    const rows = await worker.execute<FlowOverduePayableCandidate[]>(
      'finance.flow.overdue_payable_candidates',
      { legalEntityIds: extraIds, asOfDate: todayIso, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(rows.some((r) => r.legalEntityId === lastEntityId)).toBe(true);
    expect(rows.find((r) => r.legalEntityId === lastEntityId)?.bucketAmountDue).toBe('3000000');
  });
});
