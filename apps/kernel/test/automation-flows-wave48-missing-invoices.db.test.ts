// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 48-2 (#14298):
//   - Scheduled trigger finance.missing_invoices.detected and starter template missing_invoices_review
//   - Reuses reconcilePeriod (modules/finance/src/portal-list.ts) and collectMissing
//     (modules/finance/src/missing-invoices.ts) via read-only *_eval query
//   - Strictly returns non-PII aggregate counts and canonical decimal.js VND totals (zero seller
//     names, tax codes, invoice numbers, series, filenames, invoice IDs, or free text)
//   - Excludes non-VND and unvalued rows from VND totals while counting them accurately
//   - Deduplicates overlapping month + quarter portal lists via collectMissing (no double-counting)
//   - Ignores sales portal lists and replaced/cancelled-only purchase lists
//   - Zero nested R0 audit_event writes from finance.flow.missing_invoices_candidates_eval (#14104)
//   - Evaluates flow.conditions per (period, bucket) before burning dedup keys (#14219 pattern)
//   - Applies excludeRunKeys before limit and escalates from missing -> amount_mismatch
//   - Includes open/closed phase in run key so early open-period alerts never suppress closed runs
//   - AI-off deterministic fallback creates R1 review task + link-only notice with zero auto-email
//     (zero mail_message rows; missingInvoicesRequest stays human-approved), zero auto-posting,
//     zero monetary totals in either preflight request or fallbackText, and fallbackTainted parity
//   - Multi-entity SQL EXISTS pre-filter + keyset pagination finds active entities past #50
//   - Enforces tenant (LEGAL_ENTITY_NOT_ALLOWED) and cross-org dispatch (blocked) isolation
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
  XLSX_CONTENT_TYPE,
  type FlowView,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  compactMissingInvoicesRunKey,
  financeCommands,
  financeQueries,
  type FlowMissingInvoicesCandidate,
} from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

function previousMonthYm(periodYm: string): string {
  const [y, m] = periodYm.split('-').map(Number) as [number, number];
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

interface SeedPortalRow {
  sellerTaxCode?: string;
  sellerName?: string;
  buyerTaxCode?: string | null;
  template?: string | null;
  series?: string;
  number: string;
  issueDate: string;
  currency?: string;
  subtotal?: string | null;
  vatAmount?: string | null;
  total?: string | null;
  status?: 'original' | 'replacement' | 'adjustment' | 'replaced' | 'adjusted' | 'cancelled' | 'unknown';
}

suite('Ludy Flows Wave 48-2 finance.missing_invoices.detected (#14298)', () => {
  const dbName = `ludy_test_flows_w48_minv_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let orgA = '';
  let orgB = '';
  let orgMany = '';
  let ownerA = '';
  let ownerB = '';
  let ownerMany = '';
  let entityA1 = '';
  let entityA2 = '';
  let entityB1 = '';
  let todayIso = '';
  let periodYm = '';
  let prevPeriodYm = '';
  let prevPeriodDate = '';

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

  async function seedParty(opts: {
    orgId: string;
    name: string;
    taxCode: string;
  }): Promise<string> {
    return admin(async (c) => {
      const res = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.party (org_id, kind, name, tax_code)
         VALUES ($1, 'organization', $2, $3) RETURNING id`,
        [opts.orgId, opts.name, opts.taxCode],
      );
      return res.rows[0]!.id;
    });
  }

  async function seedPurchaseDoc(opts: {
    orgId: string;
    legalEntityId: string;
    partyId: string;
    invoiceSeries?: string;
    invoiceNumber: string;
    invoiceDate: string;
    currency?: string;
    subtotal?: string;
    vatAmount?: string;
    total: string;
    createdBy: string;
  }): Promise<string> {
    const docId = randomUUID();
    const currency = opts.currency ?? 'VND';
    const subtotal = opts.subtotal ?? opts.total;
    const vatAmount = opts.vatAmount ?? '0';
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (
             org_id, id, legal_entity_id, party_id, invoice_series, invoice_number,
             invoice_date, currency, subtotal, vat_amount, total, direction, created_by
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7::date, $8, $9::numeric, $10::numeric, $11::numeric, 'purchase', $12
           )`,
          [
            opts.orgId,
            docId,
            opts.legalEntityId,
            opts.partyId,
            opts.invoiceSeries ?? 'C26TAA',
            opts.invoiceNumber,
            opts.invoiceDate,
            currency,
            subtotal,
            vatAmount,
            opts.total,
            opts.createdBy,
          ],
        );
        const je = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (
             org_id, entry_date, description, source_type, source_id, legal_entity_id
           ) VALUES (
             $1, $2::date, 'Purchase doc for portal match', 'finance.purchase_document', $3, $4
           ) RETURNING id`,
          [opts.orgId, opts.invoiceDate, docId, opts.legalEntityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (
             org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id
           ) VALUES
             ($1, $2, 1, '6422', $3::numeric, 0, NULL, $4),
             ($1, $2, 2, '331', 0, $3::numeric, $5, $4)`,
          [opts.orgId, je.rows[0]!.id, opts.total, opts.legalEntityId, opts.partyId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    return docId;
  }

  async function seedPortalList(opts: {
    orgId: string;
    legalEntityId: string;
    period: string;
    direction?: 'purchase' | 'sale';
    filename?: string;
    skippedCount?: number;
    createdBy: string;
    rows: readonly SeedPortalRow[];
  }): Promise<string> {
    const fileId = randomUUID();
    const listId = randomUUID();
    const sha256 = createHash('sha256').update(`${listId}:${opts.filename ?? 'portal.xlsx'}`).digest('hex');
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_kernel.file (
             org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, created_by
           ) VALUES ($1, $2, $3, $4, $5, $6, 1024, 'import', $7)`,
          [
            opts.orgId,
            fileId,
            sha256,
            `org/${opts.orgId}/${sha256}`,
            opts.filename ?? 'secret-portal-export.xlsx',
            XLSX_CONTENT_TYPE,
            opts.createdBy,
          ],
        );
        await c.query(
          `INSERT INTO ludy_finance.portal_invoice_list (
             org_id, id, period, direction, legal_entity_id, file_id, filename, created_by
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            opts.orgId,
            listId,
            opts.period,
            opts.direction ?? 'purchase',
            opts.legalEntityId,
            fileId,
            opts.filename ?? 'secret-portal-export.xlsx',
            opts.createdBy,
          ],
        );
        for (let i = 0; i < opts.rows.length; i += 1) {
          const r = opts.rows[i]!;
          await c.query(
            `INSERT INTO ludy_finance.portal_invoice_row (
               org_id, list_id, row_no, seller_tax_code, seller_name, buyer_tax_code,
               template, series, number, issue_date, currency, subtotal, vat_amount, total, status
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9, $10::date, $11, $12::numeric, $13::numeric, $14::numeric, $15
             )`,
            [
              opts.orgId,
              listId,
              i + 1,
              r.sellerTaxCode ?? '0109876543',
              r.sellerName ?? 'Secret Supplier Co.',
              r.buyerTaxCode ?? null,
              r.template === undefined ? '1' : r.template,
              r.series ?? 'C26TAA',
              r.number,
              r.issueDate,
              r.currency ?? 'VND',
              r.subtotal === undefined ? null : r.subtotal,
              r.vatAmount === undefined ? null : r.vatAmount,
              r.total === undefined ? null : r.total,
              r.status ?? 'original',
            ],
          );
        }
        await c.query(
          `UPDATE ludy_finance.portal_invoice_list
           SET status = 'done',
               row_count = $3,
               skipped_count = $4,
               recorded_at = pg_catalog.now()
           WHERE org_id = $1 AND id = $2`,
          [opts.orgId, listId, opts.rows.length, opts.skippedCount ?? 0],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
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
      issuer: 'flows-w48-minv-test',
      subject: randomUUID(),
      email: 'minv-owner-a@example.com',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w48-minv-test',
      subject: randomUUID(),
      email: 'minv-owner-b@example.com',
      name: 'Owner B',
    });
    ownerMany = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w48-minv-test',
      subject: randomUUID(),
      email: 'minv-owner-many@example.com',
      name: 'Owner Many',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'Missing Inv Flow Org A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'Missing Inv Flow Org B')).orgId;
    orgMany = (await createOrg(app, asUser(ownerMany), 'Missing Inv Many Entities Org')).orgId;

    await admin(async (c) => {
      const vnNow = await c.query<{ today: string }>(
        `SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS today`,
      );
      todayIso = vnNow.rows[0]!.today;
      periodYm = todayIso.slice(0, 7);
      prevPeriodYm = previousMonthYm(periodYm);
      prevPeriodDate = `${prevPeriodYm}-15`;

      entityA1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgA],
        )
      ).rows[0]!.id;
      entityA2 = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Missing Inv Branch 2', 'branch', $3)`,
        [orgA, entityA2, ownerA],
      );
      entityB1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgB],
        )
      ).rows[0]!.id;
    });
  }, 120_000);

  afterAll(async () => {
    for (const p of pools) await p.end();
    if (!adminUrl) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(
        `SELECT pg_catalog.pg_terminate_backend(pid)
         FROM pg_catalog.pg_stat_activity
         WHERE datname = $1 AND pid <> pg_catalog.pg_backend_pid()`,
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end();
    }
  });

  it('registers finance.missing_invoices.detected, isolates org/entity, deduplicates overlapping periods, enforces zero nested R0 audit writes, zero PII, AI-off fallback, and zero auto-email', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('finance.missing_invoices.detected');

    await expect(
      worker.query(
        'finance.flow.missing_invoices_candidates_eval',
        { legalEntityId: entityA1 },
        { orgId: orgA, actor: asUser(ownerA) },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(
      worker.query(
        'finance.flow.missing_invoices_candidates_eval',
        { legalEntityId: entityB1 },
        { orgId: orgA, actor: asSystem },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });

    // Sales list and cancelled-only purchase list on entityA2 must never trigger.
    await seedPortalList({
      orgId: orgA,
      legalEntityId: entityA2,
      period: prevPeriodYm,
      direction: 'sale',
      createdBy: ownerA,
      rows: [
        {
          sellerTaxCode: '0101112223',
          sellerName: 'Own Sale Seller',
          buyerTaxCode: '0102223334',
          number: '0000901',
          issueDate: prevPeriodDate,
          total: '5000000',
          status: 'original',
        },
      ],
    });
    await seedPortalList({
      orgId: orgA,
      legalEntityId: entityA2,
      period: prevPeriodYm,
      direction: 'purchase',
      createdBy: ownerA,
      rows: [
        {
          sellerTaxCode: '0103334446',
          sellerName: 'Cancelled Vendor',
          number: '0000902',
          issueDate: prevPeriodDate,
          total: '2000000',
          status: 'cancelled',
        },
      ],
    });

    const emptyEntityRows = await worker.query<FlowMissingInvoicesCandidate[]>(
      'finance.flow.missing_invoices_candidates_eval',
      { legalEntityId: entityA2 },
      { orgId: orgA, actor: asSystem },
    );
    expect(emptyEntityRows).toEqual([]);

    // Seed entityA1 with:
    // - 1 matched VND invoice (1,100,000)
    // - 1 amount_mismatch VND invoice (portal 3,300,000 vs Ludy 3,000,000)
    // - 1 missing VND invoice (4,400,000)
    // - 1 missing USD invoice (excluded from missingTotalVnd, counted in missingForeignCount)
    // - 1 missing unvalued VND invoice (total = null, counted in missingUnvaluedCount)
    const supplierA = await seedParty({
      orgId: orgA,
      name: 'Secret Domestic Supplier Ltd',
      taxCode: '0105556667',
    });
    await seedPurchaseDoc({
      orgId: orgA,
      legalEntityId: entityA1,
      partyId: supplierA,
      invoiceSeries: 'C26TAA',
      invoiceNumber: '0000101',
      invoiceDate: prevPeriodDate,
      subtotal: '1000000',
      vatAmount: '100000',
      total: '1100000',
      createdBy: ownerA,
    });
    await seedPurchaseDoc({
      orgId: orgA,
      legalEntityId: entityA1,
      partyId: supplierA,
      invoiceSeries: 'C26TAA',
      invoiceNumber: '0000102',
      invoiceDate: prevPeriodDate,
      subtotal: '2727273',
      vatAmount: '272727',
      total: '3000000',
      createdBy: ownerA,
    });

    await seedPortalList({
      orgId: orgA,
      legalEntityId: entityA1,
      period: prevPeriodYm,
      direction: 'purchase',
      filename: 'secret-prev-month.xlsx',
      skippedCount: 1,
      createdBy: ownerA,
      rows: [
        {
          sellerTaxCode: '0105556667',
          sellerName: 'Secret Domestic Supplier Ltd',
          series: 'C26TAA',
          number: '0000101',
          issueDate: prevPeriodDate,
          subtotal: '1000000',
          vatAmount: '100000',
          total: '1100000',
          status: 'original',
        },
        {
          sellerTaxCode: '0105556667',
          sellerName: 'Secret Domestic Supplier Ltd',
          series: 'C26TAA',
          number: '0000102',
          issueDate: prevPeriodDate,
          subtotal: '3000000',
          vatAmount: '300000',
          total: '3300000',
          status: 'original',
        },
        {
          sellerTaxCode: '0105556667',
          sellerName: 'Secret Domestic Supplier Ltd',
          series: 'C26TAA',
          number: '0000103',
          issueDate: prevPeriodDate,
          subtotal: '4000000',
          vatAmount: '400000',
          total: '4400000',
          status: 'original',
        },
        {
          sellerTaxCode: '0105556667',
          sellerName: 'Secret Foreign Seller Inc',
          series: 'C26TAA',
          number: '0000104',
          issueDate: prevPeriodDate,
          currency: 'USD',
          subtotal: '100',
          vatAmount: '0',
          total: '100',
          status: 'original',
        },
        {
          sellerTaxCode: '0105556667',
          sellerName: 'Secret Unvalued Vendor',
          series: 'C26TAA',
          number: '0000105',
          issueDate: prevPeriodDate,
          currency: 'VND',
          subtotal: null,
          vatAmount: null,
          total: null,
          status: 'original',
        },
      ],
    });

    // 1. Verify read-only *_eval query writes zero nested R0 audit_event rows (#14104).
    const evalAuditBefore = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.audit_event
             WHERE org_id = $1 AND command LIKE 'finance.flow.missing_invoices_candidates%'`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    const evalRows = await worker.query<FlowMissingInvoicesCandidate[]>(
      'finance.flow.missing_invoices_candidates_eval',
      { legalEntityId: entityA1 },
      { orgId: orgA, actor: asSystem },
    );
    const evalAuditAfter = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.audit_event
             WHERE org_id = $1 AND command LIKE 'finance.flow.missing_invoices_candidates%'`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    expect(evalAuditAfter).toBe(evalAuditBefore);

    expect(evalRows).toHaveLength(1);
    const c0 = evalRows[0]!;
    expect(c0.period).toBe(prevPeriodYm);
    expect(c0.bucket).toBe('missing');
    expect(c0.missingCount).toBe(3);
    expect(c0.missingTotalVnd).toBe('4400000');
    expect(c0.missingForeignCount).toBe(1);
    expect(c0.missingUnvaluedCount).toBe(1);
    expect(c0.amountMismatchCount).toBe(1);
    expect(c0.amountMismatchTotalVnd).toBe('3300000');
    expect(c0.amountMismatchForeignCount).toBe(0);
    expect(c0.matchedCount).toBe(1);
    expect(c0.portalInvoiceCount).toBe(5);
    expect(c0.hasSkippedRows).toBe(true);
    expect(c0.totalFlaggedCount).toBe(4);
    expect(c0.runKey).toBe(compactMissingInvoicesRunKey(entityA1, 'missing', prevPeriodYm, 'closed'));
    expect(c0.runKey.length).toBeLessThanOrEqual(63);

    const evalJson = JSON.stringify(evalRows);
    for (const secret of [
      'Secret Domestic Supplier Ltd',
      'Secret Foreign Seller Inc',
      'Secret Unvalued Vendor',
      '0105556667',
      '0000101',
      '0000102',
      '0000103',
      '0000104',
      '0000105',
      'C26TAA',
      'secret-prev-month.xlsx',
    ]) {
      expect(evalJson).not.toContain(secret);
    }

    // 2. Install zero-setup missing_invoices_review template.
    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'missing_invoices_review', enable: false, legalEntityId: entityA1 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const flow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: installed.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );

    const mailCountBefore = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.mail_message WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    const jeCountBefore = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );

    // 3. Schedule sweep returns missing bucket first.
    const sweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep1.candidates).toHaveLength(1);
    const cand = sweep1.candidates[0]!;
    expect(cand.idempotencyKey).toContain(`:missing:${prevPeriodYm}:closed`);
    expect(cand.rawPayload).toEqual({
      legalEntityId: entityA1,
      asOfDate: todayIso,
      period: prevPeriodYm,
      bucket: 'missing',
    });

    // 4. Deferred dispatch -> ai_preflight enforces strict allowlist (zero totals, zero PII, fallbackTainted false).
    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: cand.triggerEventId,
        triggerEventType: 'finance.missing_invoices.detected',
        idempotencyKey: cand.idempotencyKey,
        rawPayload: {
          ...cand.rawPayload,
          sellerName: 'SPOOFED_SELLER',
          missingCount: 999,
        },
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
          ...cand.rawPayload,
          sellerName: 'PREFLIGHT_SPOOF',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(preflight.proceed).toBe(true);
    if (!preflight.proceed) throw new Error('expected preflight to proceed');
    expect(preflight.request.kind).toBe('ai.summarize');
    if (preflight.request.kind !== 'ai.summarize') throw new Error('expected ai.summarize');
    expect(preflight.fallbackTainted).toBe(false);
    const facts = preflight.request.facts;
    expect(Object.keys(facts)).not.toContain('missingInvoices.legalEntityId');
    expect(Object.keys(facts)).not.toContain('missingInvoices.missingTotalVnd');
    expect(Object.keys(facts)).not.toContain('missingInvoices.amountMismatchTotalVnd');
    expect(facts['missingInvoices.missingCount']).toBe(3);
    expect(facts['missingInvoices.amountMismatchCount']).toBe(1);
    expect(facts['missingInvoices.period']).toBe(prevPeriodYm);

    const fullSerialized = JSON.stringify(preflight.request);
    for (const secret of [
      entityA1,
      '4400000',
      '3300000',
      'Secret Domestic Supplier Ltd',
      '0105556667',
      '0000103',
      'SPOOFED_SELLER',
      'PREFLIGHT_SPOOF',
      '999',
    ]) {
      expect(fullSerialized).not.toContain(secret);
    }
    expect(preflight.request.fallbackText).toContain(prevPeriodYm);
    expect(preflight.request.fallbackText).toContain('3 còn thiếu');
    expect(preflight.request.fallbackText).not.toContain('4400000');
    expect(preflight.request.fallbackText).not.toContain('3300000');

    // 5. Non-deferred dispatch with AI unavailable -> deterministic fallback creates R1 task + zero mail_message + zero journal_entry.
    const completed = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.missing_invoices.detected',
        rawPayload: cand.rawPayload,
        idempotencyKey: `sched:${flow.id}:minv:ai-off-fallback-${prevPeriodYm}`,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(completed.status).toBe('succeeded');

    const tasks = await admin(async (c) =>
      (
        await c.query<{ title: string; description: string }>(
          `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 ORDER BY created_at DESC LIMIT 5`,
          [orgA],
        )
      ).rows,
    );
    expect(tasks.length).toBeGreaterThanOrEqual(1);
    expect(tasks[0]!.title).toContain(prevPeriodYm);
    expect(tasks[0]!.description).toContain('không tự động gửi email');
    expect(tasks[0]!.description).not.toContain('4400000');
    expect(tasks[0]!.description).not.toContain('3300000');

    const mailCountAfter = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.mail_message WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    const jeCountAfter = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    expect(mailCountAfter).toBe(mailCountBefore);
    expect(jeCountAfter).toBe(jeCountBefore);

    // 6. Dedup escalates to amount_mismatch on the next sweep once missing is already run.
    const sweep2 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep2.candidates).toHaveLength(1);
    expect(sweep2.candidates[0]!.idempotencyKey).toContain(`:amount_mismatch:${prevPeriodYm}:closed`);

    // 7. Open -> closed phase rollover uses distinct run keys so open alert never suppresses closed deadline alert.
    const phaseOrg = (await createOrg(app, asUser(ownerA), 'Missing Inv Phase Org')).orgId;
    const phaseEntity = await admin(async (c) =>
      (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [phaseOrg],
        )
      ).rows[0]!.id,
    );
    await seedPortalList({
      orgId: phaseOrg,
      legalEntityId: phaseEntity,
      period: '2027-01',
      createdBy: ownerA,
      rows: [
        {
          sellerTaxCode: '0106667778',
          sellerName: 'Phase Supplier',
          number: '0000201',
          issueDate: '2027-01-10',
          total: '1500000',
          status: 'original',
        },
      ],
    });
    const openRows = await worker.query<FlowMissingInvoicesCandidate[]>(
      'finance.flow.missing_invoices_candidates_eval',
      { legalEntityId: phaseEntity, asOfDate: '2027-01-15' },
      { orgId: phaseOrg, actor: asSystem },
    );
    expect(openRows).toHaveLength(1);
    const openKeys = openRows[0]!.matchingEntries.map((e) => e.runKey);
    expect(openKeys).toEqual([
      compactMissingInvoicesRunKey(phaseEntity, 'missing', '2027-01', 'open'),
    ]);
    const closedRows = await worker.query<FlowMissingInvoicesCandidate[]>(
      'finance.flow.missing_invoices_candidates_eval',
      { legalEntityId: phaseEntity, asOfDate: '2027-02-05', excludeRunKeys: openKeys },
      { orgId: phaseOrg, actor: asSystem },
    );
    expect(closedRows).toHaveLength(1);
    expect(closedRows[0]!.matchingEntries.map((e) => e.runKey)).toEqual([
      compactMissingInvoicesRunKey(phaseEntity, 'missing', '2027-01', 'closed'),
    ]);

    // 7b. Deterministic overlapping month + quarter dedup parity between sweep and pinned dispatch
    // (always runs regardless of calendar month).
    const overlapOrg = (await createOrg(app, asUser(ownerA), 'Missing Inv Overlap Org')).orgId;
    const overlapEntity = await admin(async (c) =>
      (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [overlapOrg],
        )
      ).rows[0]!.id,
    );
    await seedPortalList({
      orgId: overlapOrg,
      legalEntityId: overlapEntity,
      period: '2026-12',
      createdBy: ownerA,
      rows: [
        {
          sellerTaxCode: '0105556667',
          sellerName: 'Overlap Supplier',
          series: 'C26TAA',
          number: '0000103',
          issueDate: '2026-12-15',
          subtotal: '4000000',
          vatAmount: '400000',
          total: '4400000',
          status: 'original',
        },
      ],
    });
    await seedPortalList({
      orgId: overlapOrg,
      legalEntityId: overlapEntity,
      period: '2026-Q4',
      createdBy: ownerA,
      rows: [
        {
          sellerTaxCode: '0105556667',
          sellerName: 'Overlap Supplier',
          series: 'C26TAA',
          number: '0000103',
          issueDate: '2026-12-15',
          subtotal: '4000000',
          vatAmount: '400000',
          total: '4400000',
          status: 'original',
        },
        {
          sellerTaxCode: '0105556667',
          sellerName: 'Quarter Only Supplier',
          series: 'C26TAA',
          number: '0000199',
          issueDate: '2026-10-15',
          subtotal: '2000000',
          vatAmount: '200000',
          total: '2200000',
          status: 'original',
        },
      ],
    });
    const overlapSweep = await worker.query<FlowMissingInvoicesCandidate[]>(
      'finance.flow.missing_invoices_candidates_eval',
      { legalEntityId: overlapEntity, asOfDate: '2027-01-15' },
      { orgId: overlapOrg, actor: asSystem },
    );
    expect(overlapSweep).toHaveLength(1);
    const sweepQ = overlapSweep[0]!.matchingEntries.find((e) => e.period === '2026-Q4' && e.bucket === 'missing');
    expect(sweepQ).toBeDefined();
    expect(sweepQ!.missingCount).toBe(1);
    expect(sweepQ!.missingTotalVnd).toBe('2200000');

    // Pinned dispatch hydration for 2026-Q4 must match sweep dedup counts/totals (never double-count 0000103).
    const pinnedQ = await worker.query<FlowMissingInvoicesCandidate[]>(
      'finance.flow.missing_invoices_candidates_eval',
      {
        legalEntityId: overlapEntity,
        asOfDate: '2027-01-15',
        period: '2026-Q4',
        preferredBucket: 'missing',
      },
      { orgId: overlapOrg, actor: asSystem },
    );
    expect(pinnedQ).toHaveLength(1);
    expect(pinnedQ[0]!.period).toBe('2026-Q4');
    expect(pinnedQ[0]!.missingCount).toBe(1);
    expect(pinnedQ[0]!.missingTotalVnd).toBe('2200000');

    const overlapInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'missing_invoices_review', enable: false, legalEntityId: overlapEntity },
      { orgId: overlapOrg, actor: asUser(ownerA) },
    );
    await app.execute(
      'kernel.flow.update',
      {
        flowId: overlapInstalled.id,
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'missingInvoices.missingCount', op: 'eq', value: 1 }],
        },
      },
      { orgId: overlapOrg, actor: asUser(ownerA) },
    );
    const overlapFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: overlapInstalled.id },
      { orgId: overlapOrg, actor: asUser(ownerA) },
    );
    const overlapDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: overlapFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.missing_invoices.detected',
        idempotencyKey: `sched:${overlapFlow.id}:minv:${sweepQ!.runKey}`,
        rawPayload: {
          legalEntityId: overlapEntity,
          asOfDate: '2027-01-15',
          period: '2026-Q4',
          bucket: 'missing',
        },
      },
      { orgId: overlapOrg, actor: asSystem },
    );
    expect(overlapDispatch.status).toBe('succeeded');

    // 8. Per-bucket condition evaluation matches amount_mismatch behind missing without burning dedup keys.
    const bcOrg = (await createOrg(app, asUser(ownerA), 'Missing Inv Bucket Cond Org')).orgId;
    const bcEntity = await admin(async (c) =>
      (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [bcOrg],
        )
      ).rows[0]!.id,
    );
    const bcParty = await seedParty({ orgId: bcOrg, name: 'BC Supplier', taxCode: '0107778889' });
    await seedPurchaseDoc({
      orgId: bcOrg,
      legalEntityId: bcEntity,
      partyId: bcParty,
      invoiceSeries: 'C26TAA',
      invoiceNumber: '0000302',
      invoiceDate: prevPeriodDate,
      total: '500000',
      createdBy: ownerA,
    });
    await seedPortalList({
      orgId: bcOrg,
      legalEntityId: bcEntity,
      period: prevPeriodYm,
      createdBy: ownerA,
      rows: [
        {
          sellerTaxCode: '0107778889',
          number: '0000301',
          issueDate: prevPeriodDate,
          total: '1000000',
          status: 'original',
        },
        {
          sellerTaxCode: '0107778889',
          number: '0000302',
          issueDate: prevPeriodDate,
          total: '900000',
          status: 'original',
        },
      ],
    });
    const bcInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'missing_invoices_review', enable: false, legalEntityId: bcEntity },
      { orgId: bcOrg, actor: asUser(ownerA) },
    );
    await app.execute(
      'kernel.flow.update',
      {
        flowId: bcInstalled.id,
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'missingInvoices.bucket', op: 'eq', value: 'amount_mismatch' }],
        },
      },
      { orgId: bcOrg, actor: asUser(ownerA) },
    );
    const bcFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: bcInstalled.id },
      { orgId: bcOrg, actor: asUser(ownerA) },
    );
    const bcSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: bcFlow.id, limit: 10 },
      { orgId: bcOrg, actor: asSystem },
    );
    expect(bcSweep.candidates).toHaveLength(1);
    expect(bcSweep.candidates[0]!.idempotencyKey).toContain(`:amount_mismatch:${prevPeriodYm}`);

    // 9. Cross-org dispatch returns blocked.
    const crossOrgDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.missing_invoices.detected',
        idempotencyKey: `sched:${flow.id}:minv:cross-org-test`,
        rawPayload: {
          legalEntityId: entityB1,
          asOfDate: todayIso,
          period: prevPeriodYm,
          bucket: 'missing',
        },
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(crossOrgDispatch.status).toBe('blocked');

    // 10. Multi-entity SQL EXISTS pre-filter + keyset pagination past 50 empty entities (55 empty + #56 active).
    const activeEntity = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        for (let i = 0; i < 55; i += 1) {
          await c.query(
            `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
             VALUES ($1, $2, $3, 'branch', $4)`,
            [orgMany, randomUUID(), `Empty Minv Branch ${i}`, ownerMany],
          );
        }
        await c.query(
          `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
           VALUES ($1, $2, 'Active Minv Branch 56', 'branch', $3)`,
          [orgMany, activeEntity, ownerMany],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    await seedPortalList({
      orgId: orgMany,
      legalEntityId: activeEntity,
      period: prevPeriodYm,
      createdBy: ownerMany,
      rows: [
        {
          sellerTaxCode: '0108889990',
          number: '0000561',
          issueDate: prevPeriodDate,
          total: '3000000',
          status: 'original',
        },
      ],
    });
    const manyInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'missing_invoices_review', enable: false },
      { orgId: orgMany, actor: asUser(ownerMany) },
    );
    const manyFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: manyInstalled.id },
      { orgId: orgMany, actor: asUser(ownerMany) },
    );
    const manySweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: manyFlow.id, limit: 10 },
      { orgId: orgMany, actor: asSystem },
    );
    expect(manySweep.candidates).toHaveLength(1);
    expect(manySweep.candidates[0]?.rawPayload).toEqual({
      legalEntityId: activeEntity,
      asOfDate: todayIso,
      period: prevPeriodYm,
      bucket: 'missing',
    });
  });

  it('emits a truncated period_too_large review entry when the only active period hits PERIOD_TOO_LARGE', async () => {
    const ovrOrg = (await createOrg(app, asUser(ownerA), 'Missing Inv Oversized Org')).orgId;
    const ovrEntity = await admin(async (c) =>
      (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [ovrOrg],
        )
      ).rows[0]!.id,
    );
    // Exceed PORTAL_RECONCILE_LIMIT (20,000) in the single active period via pending purchase
    // proposals so reconcilePeriod throws PERIOD_TOO_LARGE without violating purchase_document_entry.
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_kernel.proposal (
             org_id, legal_entity_id, kind, command, title, payload, status,
             eligible_approvers, authors, tainted
           )
           SELECT
             $1::uuid,
             $2::uuid,
             'finance.purchase',
             'finance.purchase.record',
             'Oversized proposal ' || g::text,
             pg_catalog.jsonb_build_object(
               'legalEntityId', $2::text,
               'direction', 'purchase',
               'invoice', pg_catalog.jsonb_build_object(
                 'issueDate', $3::text,
                 'number', 'PROP-' || g::text,
                 'series', 'C26OVR',
                 'sellerTaxCode', '0104445556',
                 'sellerName', 'Oversized Domestic Supplier Co.',
                 'total', '1000',
                 'currency', 'VND'
               )
             ),
             'pending',
             ARRAY[$4::uuid],
             pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('type', 'user', 'id', $4::text)),
             false
           FROM pg_catalog.generate_series(1, 20001) AS g`,
          [ovrOrg, ovrEntity, prevPeriodDate, ownerA],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    await seedPortalList({
      orgId: ovrOrg,
      legalEntityId: ovrEntity,
      period: prevPeriodYm,
      createdBy: ownerA,
      rows: [
        {
          sellerTaxCode: '0104445556',
          sellerName: 'Oversized Domestic Supplier Co.',
          number: 'OVR-999999',
          issueDate: prevPeriodDate,
          total: '1000000',
          status: 'original',
        },
      ],
    });
    // Also seed a second period (current open month) containing only a cancelled portal row and
    // >20,000 pending proposals: it must be filtered out before collectMissing and never emit a
    // spurious period_too_large alert.
    await seedPortalList({
      orgId: ovrOrg,
      legalEntityId: ovrEntity,
      period: periodYm,
      createdBy: ownerA,
      rows: [
        {
          sellerTaxCode: '0104445556',
          sellerName: 'Cancelled Only Supplier',
          number: 'CXL-000001',
          issueDate: todayIso,
          total: '500000',
          status: 'cancelled',
        },
      ],
    });
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_kernel.proposal (
             org_id, legal_entity_id, kind, command, title, payload, status,
             eligible_approvers, authors, tainted
           )
           SELECT
             $1::uuid,
             $2::uuid,
             'finance.purchase',
             'finance.purchase.record',
             'Cancelled period proposal ' || g::text,
             pg_catalog.jsonb_build_object(
               'legalEntityId', $2::text,
               'direction', 'purchase',
               'invoice', pg_catalog.jsonb_build_object(
                 'issueDate', $3::text,
                 'number', 'CPROP-' || g::text,
                 'series', 'C26CXL',
                 'sellerTaxCode', '0104445556',
                 'sellerName', 'Cancelled Only Supplier',
                 'total', '1000',
                 'currency', 'VND'
               )
             ),
             'pending',
             ARRAY[$4::uuid],
             pg_catalog.jsonb_build_array(pg_catalog.jsonb_build_object('type', 'user', 'id', $4::text)),
             false
           FROM pg_catalog.generate_series(1, 20001) AS g`,
          [ovrOrg, ovrEntity, todayIso, ownerA],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const evalRows = await worker.query<FlowMissingInvoicesCandidate[]>(
      'finance.flow.missing_invoices_candidates_eval',
      { legalEntityId: ovrEntity, asOfDate: todayIso },
      { orgId: ovrOrg, actor: asSystem },
    );
    expect(evalRows).toHaveLength(1);
    const candidate = evalRows[0]!;
    expect(candidate.hasData).toBe(true);
    expect(candidate.needsReview).toBe(true);
    expect(candidate.truncated).toBe(true);
    expect(candidate.period).toBe(prevPeriodYm);
    expect(candidate.bucket).toBe('period_too_large');
    expect(candidate.matchingBuckets).toEqual(['period_too_large']);
    expect(candidate.matchingEntries).toHaveLength(1);
    expect(candidate.runKey).toBe(
      compactMissingInvoicesRunKey(ovrEntity, 'period_too_large', prevPeriodYm, 'closed'),
    );
    // Unknown counts and totals must stay null rather than coercing to 0.
    expect(candidate.missingCount).toBeNull();
    expect(candidate.missingTotalVnd).toBeNull();
    expect(candidate.amountMismatchCount).toBeNull();
    expect(candidate.amountMismatchTotalVnd).toBeNull();
    expect(candidate.portalInvoiceCount).toBeNull();
    expect(candidate.matchedCount).toBeNull();
    expect(candidate.hasSkippedRows).toBe(false);
    // Zero PII in serialized candidate.
    const serialized = JSON.stringify(candidate);
    expect(serialized).not.toContain('Oversized Domestic Supplier Co.');
    expect(serialized).not.toContain('Cancelled Only Supplier');
    expect(serialized).not.toContain('0104445556');
    expect(serialized).not.toContain('OVR-999999');

    // Excluding period_too_large suppresses it cleanly without blocking other buckets.
    const afterExclude = await worker.query<FlowMissingInvoicesCandidate[]>(
      'finance.flow.missing_invoices_candidates_eval',
      { legalEntityId: ovrEntity, asOfDate: todayIso, excludeRunKeys: [candidate.runKey] },
      { orgId: ovrOrg, actor: asSystem },
    );
    expect(afterExclude).toEqual([]);

    // A flow condition checking missingCount == 0 must NOT match an unknown period_too_large entry.
    const zeroCondInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'missing_invoices_review', enable: false, legalEntityId: ovrEntity },
      { orgId: ovrOrg, actor: asUser(ownerA) },
    );
    await app.execute(
      'kernel.flow.update',
      {
        flowId: zeroCondInstalled.id,
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'missingInvoices.missingCount', op: 'eq', value: 0 }],
        },
      },
      { orgId: ovrOrg, actor: asUser(ownerA) },
    );
    const zeroCondFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: zeroCondInstalled.id },
      { orgId: ovrOrg, actor: asUser(ownerA) },
    );
    const zeroCondSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: zeroCondFlow.id, limit: 10 },
      { orgId: ovrOrg, actor: asSystem },
    );
    expect(zeroCondSweep.candidates).toEqual([]);

    // Pinned preferredBucket dispatch hydration succeeds and AI-off fallback mentions skipped/too large.
    const ovrInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'missing_invoices_review', enable: false, legalEntityId: ovrEntity },
      { orgId: ovrOrg, actor: asUser(ownerA) },
    );
    const ovrFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: ovrInstalled.id },
      { orgId: ovrOrg, actor: asUser(ownerA) },
    );
    const ovrSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: ovrFlow.id, limit: 10 },
      { orgId: ovrOrg, actor: asSystem },
    );
    expect(ovrSweep.candidates).toHaveLength(1);
    expect(ovrSweep.candidates[0]!.rawPayload).toEqual({
      legalEntityId: ovrEntity,
      asOfDate: todayIso,
      period: prevPeriodYm,
      bucket: 'period_too_large',
    });

    const ovrDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: ovrFlow.id,
        triggerEventId: ovrSweep.candidates[0]!.triggerEventId,
        triggerEventType: 'finance.missing_invoices.detected',
        idempotencyKey: ovrSweep.candidates[0]!.idempotencyKey,
        rawPayload: ovrSweep.candidates[0]!.rawPayload,
      },
      { orgId: ovrOrg, actor: asSystem },
    );
    expect(ovrDispatch.status).toBe('succeeded');

    const taskDesc = await admin(async (c) =>
      (
        await c.query<{ description: string }>(
          `SELECT description FROM ludy_kernel.task WHERE org_id = $1 ORDER BY created_at DESC LIMIT 1`,
          [ovrOrg],
        )
      ).rows[0]?.description ?? '',
    );
    expect(taskDesc).toContain('vượt giới hạn đối chiếu tự động');
    expect(taskDesc).not.toContain('0 còn thiếu, 0 chênh lệch tiền');
    expect(taskDesc).not.toContain('Oversized Domestic Supplier Co.');
  }, 60_000);
});
