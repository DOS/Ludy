// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Wave 38-2 event-driven Ludy Flows (#13795):
//   - finance.bank.imported starter template (bank_import_triage_review)
//   - finance.portal_list.recorded starter template (portal_list_reconcile_review)
//   - Zero-setup template install, AI-off deterministic fallback to R1 internal review tasks,
//     zero auto-posting, aggregate-only AI preflight context (zero raw bank account numbers,
//     tax codes, filenames, error text, or GDT credentials), dry-run samples, and
//     tenant + legal-entity isolation.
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
} from '@ludy/kernel';
import type { FlowDryRunResult, FlowView } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows Wave 38-2 bank import & GDT portal list flows (#13795)', () => {
  const dbName = `ludy_test_flows_w38_2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function seedBankImport(opts: {
    orgId: string;
    legalEntityId: string;
    bankAccount: string;
    ambiguousCount: number;
    cleanCount: number;
    createdBy: string;
  }): Promise<string> {
    const importId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_finance.org_account (org_id, code, name, parent_code, root_code, created_by)
         VALUES ($1, $2, 'Tai khoan ngan hang kiem thu', '1121', '1121', $3)
         ON CONFLICT (org_id, code) DO NOTHING`,
        [opts.orgId, opts.bankAccount, opts.createdBy],
      );
      let pos = 1;
      for (let i = 0; i < opts.cleanCount; i += 1) {
        const bankRef = `REF-CLEAN-${pos}`;
        const dedupeKey = `key-${importId}-${pos}`;
        await c.query(
          `INSERT INTO ludy_finance.bank_line (
             org_id, legal_entity_id, bank_account, import_id, position,
             value_date, description, amount, bank_ref, counterparty_account,
             dedupe_key, ambiguous, created_by
           ) VALUES (
             $1, $2, $3, $4, $5,
             (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'SECRET_MEMO_CLEAN', '5000000.0000', $6, '998877665544',
             $7, false, $8
           )`,
          [opts.orgId, opts.legalEntityId, opts.bankAccount, importId, pos, bankRef, dedupeKey, opts.createdBy],
        );
        pos += 1;
      }
      for (let i = 0; i < opts.ambiguousCount; i += 1) {
        const bankRef = `REF-AMB-${pos}`;
        await c.query(
          `INSERT INTO ludy_finance.bank_line (
             org_id, legal_entity_id, bank_account, import_id, position,
             value_date, description, amount, bank_ref, counterparty_account,
             dedupe_key, ambiguous, created_by
           ) VALUES (
             $1, $2, $3, $4, $5,
             (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'SECRET_MEMO_AMBIG', '-1250000.0000', $6, '112233445566',
             NULL, true, $7
           )`,
          [opts.orgId, opts.legalEntityId, opts.bankAccount, importId, pos, bankRef, opts.createdBy],
        );
        pos += 1;
      }
      await c.query('COMMIT');
    });
    return importId;
  }

  async function seedPortalList(opts: {
    orgId: string;
    legalEntityId: string;
    period: string;
    direction: 'purchase' | 'sale';
    status: 'done' | 'failed';
    rowCount?: number;
    skippedCount?: number;
    ownSalesCount?: number;
    otherBuyerCount?: number;
    filename: string;
    buyerTaxCode: string;
    error?: string;
    createdBy: string;
  }): Promise<string> {
    const fileId = randomUUID();
    const listId = randomUUID();
    const sha256 = createHash('sha256').update(`${listId}:${opts.filename}`).digest('hex');
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_kernel.file (
           org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, created_by
         ) VALUES ($1, $2, $3, $4, $5, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 1024, 'upload', $6)`,
        [opts.orgId, fileId, sha256, `org/${opts.orgId}/${sha256}`, opts.filename, opts.createdBy],
      );
      // portal_invoice_list_before_insert requires every new row to start pending with no outcome or removal.
      await c.query(
        `INSERT INTO ludy_finance.portal_invoice_list (
           org_id, id, legal_entity_id, period, direction, file_id, filename, status, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8)`,
        [opts.orgId, listId, opts.legalEntityId, opts.period, opts.direction, fileId, opts.filename, opts.createdBy],
      );
      if (opts.status === 'done') {
        await c.query(
          `UPDATE ludy_finance.portal_invoice_list
              SET status = 'done',
                  row_count = $3,
                  buyer_tax_code = $4,
                  skipped_count = $5,
                  own_sales_count = $6,
                  other_buyer_count = $7,
                  recorded_at = pg_catalog.now()
            WHERE org_id = $1 AND id = $2`,
          [
            opts.orgId,
            listId,
            opts.rowCount ?? 0,
            opts.buyerTaxCode,
            opts.skippedCount ?? 0,
            opts.ownSalesCount ?? 0,
            opts.otherBuyerCount ?? 0,
          ],
        );
      } else {
        await c.query(
          `UPDATE ludy_finance.portal_invoice_list
              SET status = 'failed',
                  error = $3,
                  buyer_tax_code = $4,
                  recorded_at = pg_catalog.now()
            WHERE org_id = $1 AND id = $2`,
          [opts.orgId, listId, opts.error ?? 'RAW_PORTAL_ERROR', opts.buyerTaxCode],
        );
      }
      await c.query('COMMIT');
    });
    return listId;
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
      issuer: 'flows-w38-2',
      subject: randomUUID(),
      email: 'owner-a@w38-2.test',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w38-2',
      subject: randomUUID(),
      email: 'owner-b@w38-2.test',
      name: 'Owner B',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'Cong ty A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'Cong ty B')).orgId;

    await admin(async (c) => {
      entityA1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgA],
        )
      ).rows[0]!.id;
      entityA2 = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Chi nhanh A2', 'branch', $3)`,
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

  it('installs bank_import_triage_review zero-setup, falls back deterministically with AI off, strips account numbers from AI preflight, and never auto-posts', async () => {
    const flow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'bank_import_triage_review', enable: true, legalEntityId: entityA1 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(flow.status).toBe('enabled');
    expect(flow.triggerEvent).toBe('finance.bank.imported');
    expect(flow.maxRisk).toBe('R1');

    const rawBankAccount = '1121.VCB99990001';
    const importId = await seedBankImport({
      orgId: orgA,
      legalEntityId: entityA1,
      bankAccount: rawBankAccount,
      cleanCount: 1,
      ambiguousCount: 2,
      createdBy: ownerA,
    });

    const dryRun = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(dryRun.checked).toBeGreaterThanOrEqual(1);
    const sample = dryRun.samples.find((s) => s.recordId === importId);
    expect(sample?.matched).toBe(true);
    expect(JSON.stringify(dryRun)).not.toContain(rawBankAccount);
    expect(JSON.stringify(dryRun)).not.toContain('998877665544');
    expect(JSON.stringify(dryRun)).not.toContain('112233445566');
    expect(JSON.stringify(dryRun)).not.toContain('SECRET_MEMO');

    // AI-off deterministic dispatch produces an R1 internal review task with zero auto-posted journals.
    const dispatchRes = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.bank.imported',
        rawPayload: { importId, bankAccount: rawBankAccount, ambiguous: 2, conflicts: 1 },
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(dispatchRes.status).toBe('succeeded');
    expect(dispatchRes.proposalsEnqueued).toHaveLength(0);

    await admin(async (c) => {
      const tasks = await c.query<{ title: string; description: string | null }>(
        `SELECT title, description FROM ludy_kernel.task
          WHERE org_id = $1 AND source_ref ->> 'flowRunId' = $2`,
        [orgA, dispatchRes.runId],
      );
      expect(tasks.rows).toHaveLength(1);
      const taskText = `${tasks.rows[0]!.title}\n${tasks.rows[0]!.description ?? ''}`;
      expect(taskText).toContain('3 dòng');
      expect(taskText).toContain('2 dòng cần rà soát');
      expect(taskText).toContain('1 dòng xung đột');
      expect(taskText).not.toContain(rawBankAccount);
      expect(taskText).not.toContain('112233445566');
      expect(taskText).not.toContain('SECRET_MEMO');

      const journals = await c.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1`,
        [orgA],
      );
      expect(journals.rows[0]!.cnt).toBe(0);
    });

    // AI-on preflight receives aggregate counts/flags only (zero raw account numbers or descriptions).
    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.bank.imported',
        rawPayload: { importId, bankAccount: rawBankAccount, ambiguous: 2, conflicts: 1 },
        deferAiSteps: true,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(deferred.status).toBe('waiting_ai');
    const preflight = await worker.execute<FlowAiPreflightResult>(
      'kernel.flow.ai_preflight',
      {
        runId: deferred.runId,
        stepIndex: 0,
        rawPayload: { importId, bankAccount: rawBankAccount, ambiguous: 2, conflicts: 1 },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(preflight.proceed).toBe(true);
    if (preflight.proceed) {
      const reqJson = JSON.stringify(preflight.request);
      expect(preflight.request.kind).toBe('ai.summarize');
      expect(reqJson).not.toContain(rawBankAccount);
      expect(reqJson).not.toContain('998877665544');
      expect(reqJson).not.toContain('112233445566');
      expect(reqJson).not.toContain('SECRET_MEMO');
      if (preflight.request.kind === 'ai.summarize') {
        expect(preflight.request.facts['bankImport.totalLines']).toBe(3);
        expect(preflight.request.facts['bankImport.ambiguousCount']).toBe(2);
        expect(preflight.request.facts['bankImport.conflictCount']).toBe(1);
        expect(preflight.request.facts['bankImport.hasConflicts']).toBe(true);
        expect(preflight.request.facts['bankImport.needsReview']).toBe(true);
      }
    }

    // Inflated event scalars are clamped strictly to DB-authoritative ambiguous_lines count.
    const inflatedDeferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.bank.imported',
        rawPayload: { importId, bankAccount: rawBankAccount, ambiguous: 99, conflicts: 99 },
        deferAiSteps: true,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(inflatedDeferred.status).toBe('waiting_ai');
    const inflatedPreflight = await worker.execute<FlowAiPreflightResult>(
      'kernel.flow.ai_preflight',
      {
        runId: inflatedDeferred.runId,
        stepIndex: 0,
        rawPayload: { importId, bankAccount: rawBankAccount, ambiguous: 99, conflicts: 99 },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(inflatedPreflight.proceed).toBe(true);
    if (inflatedPreflight.proceed && inflatedPreflight.request.kind === 'ai.summarize') {
      expect(inflatedPreflight.request.facts['bankImport.totalLines']).toBe(3);
      expect(inflatedPreflight.request.facts['bankImport.ambiguousCount']).toBe(2);
      expect(inflatedPreflight.request.facts['bankImport.conflictCount']).toBe(2);
    }

    // Cross-tenant and cross-entity isolation.
    const flowB = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'bank_import_triage_review', enable: true, legalEntityId: entityB1 },
      { orgId: orgB, actor: asUser(ownerB) },
    );
    const crossOrg = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flowB.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.bank.imported',
        rawPayload: { importId, bankAccount: rawBankAccount, ambiguous: 2 },
        deferAiSteps: false,
      },
      { orgId: orgB, actor: asSystem },
    );
    expect(crossOrg.reasonCode).toBe('RECORD_UNREADABLE');

    const flowA2 = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Bank import A2 only',
        triggerType: 'event',
        triggerEvent: 'finance.bank.imported',
        legalEntityId: entityA2,
        steps: [
          {
            id: 'task',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: { title: 'Review A2' },
          },
        ],
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    await app.execute('kernel.flow.enable', { flowId: flowA2.id }, { orgId: orgA, actor: asUser(ownerA) });
    const crossEntity = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flowA2.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.bank.imported',
        rawPayload: { importId, bankAccount: rawBankAccount, ambiguous: 2 },
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(crossEntity.reasonCode).toBe('RECORD_UNREADABLE');
  });

  it('installs portal_list_reconcile_review zero-setup, handles done/failed lists, preserves ADR-0036 O3, and strips tax codes/filenames/errors', async () => {
    const flow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'portal_list_reconcile_review', enable: true, legalEntityId: entityA1 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(flow.status).toBe('enabled');
    expect(flow.triggerEvent).toBe('finance.portal_list.recorded');
    expect(flow.maxRisk).toBe('R1');

    const portalTaxCode = '0312345678';
    const portalFilename = 'gdt-portal-2026-12.xlsx';
    const doneListId = await seedPortalList({
      orgId: orgA,
      legalEntityId: entityA1,
      period: '2026-12',
      direction: 'purchase',
      status: 'done',
      rowCount: 15,
      skippedCount: 2,
      ownSalesCount: 1,
      otherBuyerCount: 1,
      filename: portalFilename,
      buyerTaxCode: portalTaxCode,
      createdBy: ownerA,
    });
    const failedListId = await seedPortalList({
      orgId: orgA,
      legalEntityId: entityA1,
      period: '2026-11',
      direction: 'sale',
      status: 'failed',
      filename: 'failed-portal.xlsx',
      buyerTaxCode: portalTaxCode,
      error: 'RAW_PORTAL_ERROR',
      createdBy: ownerA,
    });

    const dryRun = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(dryRun.samples.some((s) => s.recordId === doneListId)).toBe(true);
    expect(dryRun.samples.some((s) => s.recordId === failedListId)).toBe(true);
    expect(JSON.stringify(dryRun)).not.toContain(portalTaxCode);
    expect(JSON.stringify(dryRun)).not.toContain(portalFilename);
    expect(JSON.stringify(dryRun)).not.toContain('RAW_PORTAL_ERROR');

    // AI-off deterministic fallback for done list.
    const resDone = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.portal_list.recorded',
        rawPayload: { listId: doneListId },
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(resDone.status).toBe('succeeded');
    expect(resDone.proposalsEnqueued).toHaveLength(0);

    // AI-off deterministic fallback for failed list.
    const resFailed = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.portal_list.recorded',
        rawPayload: { listId: failedListId },
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(resFailed.status).toBe('succeeded');

    await admin(async (c) => {
      const doneTask = await c.query<{ title: string; description: string | null }>(
        `SELECT title, description FROM ludy_kernel.task
          WHERE org_id = $1 AND source_ref ->> 'flowRunId' = $2`,
        [orgA, resDone.runId],
      );
      expect(doneTask.rows).toHaveLength(1);
      const doneText = `${doneTask.rows[0]!.title}\n${doneTask.rows[0]!.description ?? ''}`;
      expect(doneText).toContain('2026-12');
      expect(doneText).toContain('done');
      expect(doneText).toContain('15 hóa đơn');
      expect(doneText).toContain('2 bỏ qua');
      expect(doneText).toContain('dòng khác chiều');
      expect(doneText).toContain('ADR-0036 O3');
      expect(doneText).not.toContain(portalTaxCode);
      expect(doneText).not.toContain(portalFilename);

      const failedTask = await c.query<{ title: string; description: string | null }>(
        `SELECT title, description FROM ludy_kernel.task
          WHERE org_id = $1 AND source_ref ->> 'flowRunId' = $2`,
        [orgA, resFailed.runId],
      );
      expect(failedTask.rows).toHaveLength(1);
      const failedText = `${failedTask.rows[0]!.title}\n${failedTask.rows[0]!.description ?? ''}`;
      expect(failedText).toContain('2026-11');
      expect(failedText).toContain('failed');
      expect(failedText).toContain('0 hóa đơn');
      expect(failedText).toContain('ADR-0036 O3');
      expect(failedText).not.toContain('RAW_PORTAL_ERROR');
      expect(failedText).not.toContain(portalTaxCode);
    });

    // AI-on preflight receives aggregate counts and flags only.
    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.portal_list.recorded',
        rawPayload: { listId: doneListId },
        deferAiSteps: true,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(deferred.status).toBe('waiting_ai');
    const preflight = await worker.execute<FlowAiPreflightResult>(
      'kernel.flow.ai_preflight',
      {
        runId: deferred.runId,
        stepIndex: 0,
        rawPayload: { listId: doneListId },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(preflight.proceed).toBe(true);
    if (preflight.proceed && preflight.request.kind === 'ai.summarize') {
      const reqJson = JSON.stringify(preflight.request);
      expect(reqJson).not.toContain(portalTaxCode);
      expect(reqJson).not.toContain(portalFilename);
      expect(reqJson).not.toContain('RAW_PORTAL_ERROR');
      expect(preflight.request.facts['portalList.rowCount']).toBe(15);
      expect(preflight.request.facts['portalList.skippedCount']).toBe(2);
      expect(preflight.request.facts['portalList.ownSalesCount']).toBe(1);
      expect(preflight.request.facts['portalList.otherBuyerCount']).toBe(1);
      expect(preflight.request.facts['portalList.needsReview']).toBe(true);
      expect(preflight.request.facts['portalList.hasFailed']).toBe(false);
    }

    // Cross-tenant and cross-entity isolation.
    const flowB = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'portal_list_reconcile_review', enable: true, legalEntityId: entityB1 },
      { orgId: orgB, actor: asUser(ownerB) },
    );
    const crossOrg = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flowB.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.portal_list.recorded',
        rawPayload: { listId: doneListId },
        deferAiSteps: false,
      },
      { orgId: orgB, actor: asSystem },
    );
    expect(crossOrg.reasonCode).toBe('RECORD_UNREADABLE');

    const flowA2 = await app.execute<FlowView>(
      'kernel.flow.create',
      {
        name: 'Portal list A2 only',
        triggerType: 'event',
        triggerEvent: 'finance.portal_list.recorded',
        legalEntityId: entityA2,
        steps: [
          {
            id: 'task',
            kind: 'action',
            actionType: 'kernel.flow.create_task',
            config: { title: 'Review portal A2' },
          },
        ],
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    await app.execute('kernel.flow.enable', { flowId: flowA2.id }, { orgId: orgA, actor: asUser(ownerA) });
    const crossEntity = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flowA2.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.portal_list.recorded',
        rawPayload: { listId: doneListId },
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(crossEntity.reasonCode).toBe('RECORD_UNREADABLE');

    // Pending and soft-removed portal lists return RECORD_UNREADABLE.
    const pendingListId = randomUUID();
    const pendingFileId = randomUUID();
    const removedListId = randomUUID();
    const removedFileId = randomUUID();
    const pendingSha = createHash('sha256').update(pendingFileId).digest('hex');
    const removedSha = createHash('sha256').update(removedFileId).digest('hex');
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_kernel.file (
           org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, created_by
         ) VALUES ($1, $2, $3, $4, 'pending.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 100, 'upload', $5),
                  ($1, $6, $7, $8, 'removed.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 100, 'upload', $5)`,
        [
          orgA,
          pendingFileId,
          pendingSha,
          `org/${orgA}/${pendingSha}`,
          ownerA,
          removedFileId,
          removedSha,
          `org/${orgA}/${removedSha}`,
        ],
      );
      await c.query(
        `INSERT INTO ludy_finance.portal_invoice_list (
           org_id, id, legal_entity_id, period, direction, file_id, filename, status, created_by
         ) VALUES ($1, $2, $3, '2026-10', 'purchase', $4, 'pending.xlsx', 'pending', $5)`,
        [orgA, pendingListId, entityA1, pendingFileId, ownerA],
      );
      await c.query(
        `INSERT INTO ludy_finance.portal_invoice_list (
           org_id, id, legal_entity_id, period, direction, file_id, filename, status, created_by
         ) VALUES ($1, $2, $3, '2026-09', 'purchase', $4, 'removed.xlsx', 'pending', $5)`,
        [orgA, removedListId, entityA1, removedFileId, ownerA],
      );
      await c.query(
        `UPDATE ludy_finance.portal_invoice_list
            SET status = 'done',
                row_count = 5,
                recorded_at = pg_catalog.now()
          WHERE org_id = $1 AND id = $2`,
        [orgA, removedListId],
      );
      await c.query(
        `UPDATE ludy_finance.portal_invoice_list
            SET removed_at = pg_catalog.now(),
                removed_by = $3
          WHERE org_id = $1 AND id = $2`,
        [orgA, removedListId, ownerA],
      );
      await c.query('COMMIT');
    });

    const pendingRes = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.portal_list.recorded',
        rawPayload: { listId: pendingListId },
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(pendingRes.reasonCode).toBe('RECORD_UNREADABLE');

    const removedRes = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.portal_list.recorded',
        rawPayload: { listId: removedListId },
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(removedRes.reasonCode).toBe('RECORD_UNREADABLE');
  });
});
