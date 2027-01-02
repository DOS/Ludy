// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 45-1 (#14188):
//   - Scheduled trigger finance.fx.revaluation_due and starter template fx_revaluation_review
//   - Period-end window gate (leadDays / graceDaysAfter) carrying target period in rawPayload
//   - Standing-entry and pending-proposal checks use month-end reportingDate (separate from balance-read asOfDate)
//   - Reuses financeFxRevaluation (modules/finance/src/fx-revaluation.ts) via read-only *_eval query
//   - Strictly returns aggregate currency totals/counts (zero party names, party UUIDs, document IDs, or invoice numbers)
//   - SQL pre-filter + keyset pagination finds FX-active legal entities past #50
//   - Zero nested R0 audit_event writes from finance.flow.fx_revaluation_candidates_eval
//   - Applies excludeRunKeys before limit, deduplicates once per (legalEntityId, currency, period)
//   - AI-off deterministic fallback creates R1 review task + link-only notice with ZERO auto-posted FX vouchers
//   - Strict LLM allowlist excludes legalEntityId, monetary totals, and PII from flowAiPreflight
//   - Enforces tenant (LEGAL_ENTITY_NOT_ALLOWED) and legal-entity (blocked) isolation
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import {
  createOrg,
  evaluateMonthEndWindow,
  kernelCommands,
  kernelQueries,
  monthEndPeriodBounds,
  upsertIdentity,
  type FlowAiPreflightResult,
  type FlowDispatchResult,
  type FlowScheduleCandidatesResult,
} from '@ludy/kernel';
import {
  FLOW_SCHEDULE_TRIGGER_EVENTS,
  JOURNAL_VOUCHER_KIND,
  fxRevalKey,
  type FlowDryRunResult,
  type FlowView,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  compactFxRevaluationRunKey,
  financeCommands,
  financeQueries,
  type FlowFxRevaluationCandidate,
} from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows Wave 45-1 finance.fx.revaluation_due (#14188)', () => {
  const dbName = `ludy_test_flows_w45_fx_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  async function seedParty(orgId: string, name: string): Promise<string> {
    const id = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name)
         VALUES ($1, $2, 'organization', $3)`,
        [orgId, id, name],
      ),
    );
    return id;
  }

  async function seedOpenInvoice(opts: {
    orgId: string;
    legalEntityId: string;
    partyId: string;
    direction: 'sale' | 'purchase';
    series: string;
    number: string;
    date: string;
    currency: string;
    exchangeRate: string | null;
    foreignTotal: string | null;
    bookTotal: string;
  }): Promise<string> {
    const docId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (
             org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency,
             exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total,
             subtotal, vat_amount, total, direction, legal_entity_id
           ) VALUES (
             $1, $2, $3, $4, $5, $6::date, $7,
             $8::numeric, $9, $10::numeric, $11::numeric, $10::numeric,
             $12::numeric, 0, $12::numeric, $13, $14
           )`,
          [
            opts.orgId,
            docId,
            opts.partyId,
            opts.series,
            opts.number,
            opts.date,
            opts.currency,
            opts.exchangeRate,
            opts.exchangeRate !== null ? 'invoice' : null,
            opts.foreignTotal,
            opts.foreignTotal !== null ? '0' : null,
            opts.bookTotal,
            opts.direction,
            opts.legalEntityId,
          ],
        );
        const { rows } = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (
             org_id, entry_date, description, source_type, source_id, legal_entity_id
           ) VALUES ($1, $2::date, $3, 'finance.purchase_document', $4, $5)
           RETURNING id`,
          [opts.orgId, opts.date, `FX flow seed ${opts.number}`, docId, opts.legalEntityId],
        );
        const entryId = rows[0]!.id;
        if (opts.direction === 'sale') {
          await c.query(
            `INSERT INTO ludy_finance.journal_line (
               org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id
             ) VALUES
               ($1, $2, 1, '131', $3::numeric, 0, $4, $5),
               ($1, $2, 2, '5111', 0, $3::numeric, NULL, $5)`,
            [opts.orgId, entryId, opts.bookTotal, opts.partyId, opts.legalEntityId],
          );
        } else {
          await c.query(
            `INSERT INTO ludy_finance.journal_line (
               org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id
             ) VALUES
               ($1, $2, 1, '6422', $3::numeric, 0, NULL, $5),
               ($1, $2, 2, '331', 0, $3::numeric, $4, $5)`,
            [opts.orgId, entryId, opts.bookTotal, opts.partyId, opts.legalEntityId],
          );
        }
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    return docId;
  }

  async function seedStandingFxRevalEntry(orgId: string, legalEntityId: string, reportingDate: string): Promise<string> {
    return admin(async (c) => {
      await c.query('BEGIN');
      try {
        const { rows } = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (
             org_id, entry_date, description, source_type, source_id, legal_entity_id
           ) VALUES ($1, $2::date, $3, 'finance.journal_voucher', $4, $5)
           RETURNING id`,
          [orgId, reportingDate, `${fxRevalKey(reportingDate)} Standing FX revaluation`, randomUUID(), legalEntityId],
        );
        const entryId = rows[0]!.id;
        await c.query(
          `INSERT INTO ludy_finance.journal_line (
             org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id
           ) VALUES
             ($1, $2, 1, '1122', 1000000, 0, $3),
             ($1, $2, 2, '515', 0, 1000000, $3)`,
          [orgId, entryId, legalEntityId],
        );
        await c.query('COMMIT');
        return entryId;
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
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
      issuer: 'flows-w45-fx-test',
      subject: randomUUID(),
      email: 'owner-a@flows-w45.test',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w45-fx-test',
      subject: randomUUID(),
      email: 'owner-b@flows-w45.test',
      name: 'Owner B',
    });
    ownerMany = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w45-fx-test',
      subject: randomUUID(),
      email: 'owner-many@flows-w45.test',
      name: 'Owner Many',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'FX Reval Flow Org A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'FX Reval Flow Org B')).orgId;
    orgMany = (await createOrg(app, asUser(ownerMany), 'FX Reval Many Entities Org')).orgId;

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

  it('gates on period-end windows, detects prior month-end proposals/entries during grace days, scrubs PII/totals, enforces isolation, and paginates past 50 entities', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('finance.fx.revaluation_due');

    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'fx_revaluation_review', enable: false, legalEntityId: entityA1 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(installed.triggerEvent).toBe('finance.fx.revaluation_due');
    expect(installed.triggerConfig).toEqual({ leadDays: 5, graceDaysAfter: 5 });

    // Widen window to 15/15 so the sweep matches deterministically on every calendar day.
    await app.execute(
      'kernel.flow.update',
      { flowId: installed.id, triggerConfig: { leadDays: 15, graceDaysAfter: 15 } },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const flow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: installed.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(flow.status).toBe('enabled');

    const targetWindow = evaluateMonthEndWindow(todayIso, { leadDays: 15, graceDaysAfter: 15 })[0]!;
    const expectedBalanceAsOf = targetWindow.monthEndDate < todayIso ? targetWindow.monthEndDate : todayIso;

    // 1. Empty VND-only org/entity returns no candidates.
    const emptySweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(emptySweep.candidates).toEqual([]);

    // 2. Seed open FX AR/AP invoices in entityA1 dated inside targetWindow.period,
    //    plus a VND invoice (ignored) and an entityA2 USD invoice (isolated).
    const invDate = targetWindow.monthFrom;
    const usdCust = await seedParty(orgA, 'Secret Foreign Customer Alpha');
    const usdVend = await seedParty(orgA, 'Secret Foreign Vendor Beta');
    const eurVend = await seedParty(orgA, 'Secret European Supplier Gamma');
    const vndCust = await seedParty(orgA, 'Secret Local Customer VND');
    const otherCust = await seedParty(orgA, 'Secret Other Entity Customer');

    const docUsdAr = await seedOpenInvoice({
      orgId: orgA,
      legalEntityId: entityA1,
      partyId: usdCust,
      direction: 'sale',
      series: 'C26FXA',
      number: 'INV-USD-AR-1',
      date: invDate,
      currency: 'USD',
      exchangeRate: '25000',
      foreignTotal: '1000.25',
      bookTotal: '25006250',
    });
    const docUsdAp = await seedOpenInvoice({
      orgId: orgA,
      legalEntityId: entityA1,
      partyId: usdVend,
      direction: 'purchase',
      series: 'C26FXB',
      number: 'INV-USD-AP-1',
      date: invDate,
      currency: 'USD',
      exchangeRate: '25100',
      foreignTotal: '400.50',
      bookTotal: '10052550',
    });
    const docEurAp = await seedOpenInvoice({
      orgId: orgA,
      legalEntityId: entityA1,
      partyId: eurVend,
      direction: 'purchase',
      series: 'C26FXC',
      number: 'INV-EUR-AP-1',
      date: invDate,
      currency: 'EUR',
      exchangeRate: '27000',
      foreignTotal: '500',
      bookTotal: '13500000',
    });
    await seedOpenInvoice({
      orgId: orgA,
      legalEntityId: entityA1,
      partyId: vndCust,
      direction: 'sale',
      series: 'C26VND',
      number: 'INV-VND-1',
      date: invDate,
      currency: 'VND',
      exchangeRate: null,
      foreignTotal: null,
      bookTotal: '5000000',
    });
    const docA2 = await seedOpenInvoice({
      orgId: orgA,
      legalEntityId: entityA2,
      partyId: otherCust,
      direction: 'sale',
      series: 'C26OTH',
      number: 'INV-A2-USD',
      date: invDate,
      currency: 'USD',
      exchangeRate: '25000',
      foreignTotal: '9000',
      bookTotal: '225000000',
    });

    // Seed a pending FX revaluation proposal tagged with targetWindow.monthEndDate (NOT todayIso)
    // to prove lead/grace-day sweeps still detect the month-end reporting-date tag.
    const pendingPropId = await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.proposal (org_id, kind, command, status, title, payload, eligible_approvers, authors)
         VALUES ($1, $2, 'finance.journal_voucher.record', 'pending', 'Pending FX reval', $3::jsonb, ARRAY[$4::uuid], '[]')
         RETURNING id`,
        [
          orgA,
          JOURNAL_VOUCHER_KIND,
          JSON.stringify({ legalEntityId: entityA1, description: `${fxRevalKey(targetWindow.monthEndDate)} Draft pending` }),
          ownerA,
        ],
      );
      return rows[0]!.id;
    });

    // 3. Mid-month / non-window suppression check (when today is not month-end day).
    if (todayIso !== targetWindow.monthEndDate) {
      await app.execute(
        'kernel.flow.update',
        { flowId: flow.id, triggerConfig: { leadDays: 0, graceDaysAfter: 0 } },
        { orgId: orgA, actor: asUser(ownerA) },
      );
      const midMonthSweep = await worker.execute<FlowScheduleCandidatesResult>(
        'kernel.flow.schedule_candidates',
        { flowId: flow.id, limit: 10 },
        { orgId: orgA, actor: asSystem },
      );
      expect(midMonthSweep.candidates).toEqual([]);
      await app.execute(
        'kernel.flow.update',
        { flowId: flow.id, triggerConfig: { leadDays: 15, graceDaysAfter: 15 } },
        { orgId: orgA, actor: asUser(ownerA) },
      );
    }

    const auditCountBefore = await admin(async (c) =>
      (await c.query<{ cnt: number }>('SELECT count(*)::int AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1', [orgA])).rows[0]!.cnt,
    );
    const journalCountBefore = await admin(async (c) =>
      (await c.query<{ cnt: number }>('SELECT count(*)::int AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1', [orgA])).rows[0]!.cnt,
    );

    // 4. Read-only *_eval query returns strictly aggregate currency rows sorted ['EUR', 'USD'] with ZERO nested audit writes.
    const evalRows = await worker.query<FlowFxRevaluationCandidate[]>(
      'finance.flow.fx_revaluation_candidates_eval',
      { legalEntityId: entityA1, period: targetWindow.period, asOfDate: expectedBalanceAsOf, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    const auditCountAfterEval = await admin(async (c) =>
      (await c.query<{ cnt: number }>('SELECT count(*)::int AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1', [orgA])).rows[0]!.cnt,
    );
    expect(auditCountAfterEval).toBe(auditCountBefore);

    expect(evalRows).toHaveLength(2);
    expect(evalRows.map((r) => r.currency)).toEqual(['EUR', 'USD']);
    expect(evalRows[0]).toMatchObject({
      legalEntityId: entityA1,
      hasData: true,
      status: 'active',
      asOfDate: expectedBalanceAsOf,
      reportingDate: targetWindow.monthEndDate,
      period: targetWindow.period,
      currency: 'EUR',
      bookCurrency: 'VND',
      itemCount: 1,
      arCount: 0,
      apCount: 1,
      arForeignTotal: '0',
      apForeignTotal: '500',
      arBookTotal: '0',
      apBookTotal: '13500000',
      exposureBookTotal: '13500000',
      hasPendingProposal: true,
      truncated: false,
    });
    expect(evalRows[1]).toMatchObject({
      currency: 'USD',
      itemCount: 2,
      arCount: 1,
      apCount: 1,
      arForeignTotal: '1000.25',
      apForeignTotal: '400.5',
      arBookTotal: '25006250',
      apBookTotal: '10052550',
      exposureBookTotal: '35058800',
      hasPendingProposal: true,
      truncated: false,
    });

    const evalSerialized = JSON.stringify(evalRows);
    for (const secret of [
      'Secret Foreign',
      'Secret European',
      'Secret Local',
      'Secret Other',
      usdCust,
      usdVend,
      eurVend,
      vndCust,
      otherCust,
      docUsdAr,
      docUsdAp,
      docEurAp,
      docA2,
      'INV-USD-AR-1',
      'INV-USD-AP-1',
      'INV-EUR-AP-1',
      'INV-A2-USD',
    ]) {
      expect(evalSerialized).not.toContain(secret);
    }

    // 5. excludeRunKeys applies before limit.
    const excluded = await worker.query<FlowFxRevaluationCandidate[]>(
      'finance.flow.fx_revaluation_candidates_eval',
      {
        legalEntityId: entityA1,
        period: targetWindow.period,
        asOfDate: expectedBalanceAsOf,
        limit: 1,
        excludeRunKeys: [compactFxRevaluationRunKey(entityA1, 'EUR', targetWindow.period)],
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(excluded.map((r) => r.currency)).toEqual(['USD']);

    // 6. Cross-org lookup rejected with LEGAL_ENTITY_NOT_ALLOWED.
    await expect(
      worker.query<FlowFxRevaluationCandidate[]>(
        'finance.flow.fx_revaluation_candidates_eval',
        { legalEntityId: entityB1, limit: 10 },
        { orgId: orgA, actor: asSystem },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });

    // 7. Cross-entity dispatch against entityA1 flow is blocked.
    const crossEntityDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.fx.revaluation_due',
        rawPayload: { legalEntityId: entityA2, currency: 'USD', period: targetWindow.period },
        idempotencyKey: `sched:${flow.id}:fx:cross-entity-test`,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(crossEntityDispatch.status).toBe('blocked');

    // 8. Scheduled sweep + AI-off deterministic fallback dispatch creates R1 review tasks + link-only notices
    //    with zero party PII, zero invoice details, and zero journal entries created.
    const sweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep1.candidates).toHaveLength(2);
    expect(sweep1.candidates.map((c) => c.rawPayload.currency)).toEqual(['EUR', 'USD']);
    expect(sweep1.candidates.every((c) => c.rawPayload.period === targetWindow.period)).toBe(true);

    for (const cand of sweep1.candidates) {
      expect(cand.idempotencyKey.length).toBeLessThanOrEqual(160);
      const run = await worker.execute<FlowDispatchResult>(
        'kernel.flow.dispatch',
        {
          flowId: flow.id,
          triggerEventId: cand.triggerEventId,
          triggerEventType: 'finance.fx.revaluation_due',
          rawPayload: {
            ...cand.rawPayload,
            partyName: 'SPOOFED_PARTNER',
            partyId: usdCust,
            arBookTotal: '1',
            rate: '99999',
          },
          idempotencyKey: cand.idempotencyKey,
        },
        { orgId: orgA, actor: asSystem },
      );
      expect(run.status).toBe('succeeded');
    }

    await admin(async (c) => {
      const tasks = await c.query<{ title: string; description: string | null }>(
        `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 ORDER BY created_at ASC`,
        [orgA],
      );
      expect(tasks.rows).toHaveLength(2);
      const joined = tasks.rows.map((t) => `${t.title}\n${t.description ?? ''}`).join('\n---\n');
      expect(joined).toContain('EUR');
      expect(joined).toContain('USD');
      expect(joined).toContain('Không tự động ghi sổ');
      expect(joined).toContain('TK 1112/1122');
      expect(joined).toContain('Đang có đề xuất chờ duyệt');
      for (const secret of [
        'Secret Foreign',
        'Secret European',
        'SPOOFED_PARTNER',
        '99999',
        usdCust,
        usdVend,
        eurVend,
        docUsdAr,
        docUsdAp,
        docEurAp,
        'INV-USD-AR-1',
        'INV-EUR-AP-1',
      ]) {
        expect(joined).not.toContain(secret);
      }

      const journalCountAfter = (
        await c.query<{ cnt: number }>('SELECT count(*)::int AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1', [orgA])
      ).rows[0]!.cnt;
      expect(journalCountAfter).toBe(journalCountBefore);
    });

    // 9. Deduplication: repeat sweep yields 0 candidates.
    const sweep2 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep2.candidates).toEqual([]);

    // 10. Seed a fresh JPY invoice and verify flowAiPreflight uses strict allowlist
    //     (excludes legalEntityId, monetary totals, party PII, invoice details) and compact fallback (<600 chars).
    const jpyVend = await seedParty(orgA, 'Secret Tokyo Vendor JPY');
    const docJpy = await seedOpenInvoice({
      orgId: orgA,
      legalEntityId: entityA1,
      partyId: jpyVend,
      direction: 'purchase',
      series: 'C26JPY',
      number: 'INV-JPY-777',
      date: invDate,
      currency: 'JPY',
      exchangeRate: '165',
      foreignTotal: '123456',
      bookTotal: '20370240',
    });

    const sweep3 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep3.candidates).toHaveLength(1);
    const jpyCand = sweep3.candidates[0]!;
    expect(jpyCand.rawPayload.currency).toBe('JPY');

    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: jpyCand.triggerEventId,
        triggerEventType: 'finance.fx.revaluation_due',
        rawPayload: jpyCand.rawPayload,
        idempotencyKey: jpyCand.idempotencyKey,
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
          ...jpyCand.rawPayload,
          partyName: 'PREFLIGHT_SPOOF',
          partyId: jpyVend,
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
      for (const secret of [
        entityA1,
        'legalEntityId',
        'Secret Tokyo',
        'PREFLIGHT_SPOOF',
        jpyVend,
        docJpy,
        'INV-JPY-777',
        '123456',
        '20370240',
        'apForeignTotal',
        'arForeignTotal',
        'arBookTotal',
        'apBookTotal',
        'exposureBookTotal',
      ]) {
        expect(reqSerialized).not.toContain(secret);
      }
      expect(preflight.request.facts?.['fxReval.currency']).toBe('JPY');
      expect(preflight.request.facts?.['fxReval.period']).toBe(targetWindow.period);
      expect(preflight.request.facts?.['fxReval.reportingDate']).toBe(targetWindow.monthEndDate);
      expect(preflight.request.facts?.['fxReval.apCount']).toBe(1);
      expect(preflight.request.facts?.['fxReval.hasPendingProposal']).toBe(true);
      expect(preflight.request.fallbackText!.length).toBeLessThan(600);
      expect(preflight.request.fallbackText).toContain('Không tự động ghi sổ');
    }

    // 11. Reject pending proposal and record standing FX revaluation entry for fixed prior month-end
    //     '2026-11-30'; verify grace-day query (asOfDate='2026-12-02', period='2026-11') sees the
    //     month-end proposal AND standing entry (both fixed dates, independent of CI clock).
    await admin(async (c) => {
      await c.query(`UPDATE ludy_kernel.proposal SET status = 'rejected' WHERE org_id = $1 AND id = $2`, [orgA, pendingPropId]);
    });
    const fixedParty = await seedParty(orgA, 'Fixed Historical Vendor');
    await seedOpenInvoice({
      orgId: orgA,
      legalEntityId: entityA1,
      partyId: fixedParty,
      direction: 'purchase',
      series: 'C26NOV',
      number: 'INV-NOV-1',
      date: '2026-11-15',
      currency: 'USD',
      exchangeRate: '25000',
      foreignTotal: '200',
      bookTotal: '5000000',
    });
    const novPropId = await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `INSERT INTO ludy_kernel.proposal (org_id, kind, command, status, title, payload, eligible_approvers, authors)
         VALUES ($1, $2, 'finance.journal_voucher.record', 'pending', 'Nov FX reval', $3::jsonb, ARRAY[$4::uuid], '[]')
         RETURNING id`,
        [
          orgA,
          JOURNAL_VOUCHER_KIND,
          JSON.stringify({ legalEntityId: entityA1, description: `${fxRevalKey('2026-11-30')} Nov pending` }),
          ownerA,
        ],
      );
      return rows[0]!.id;
    });
    const novGrace = await worker.query<FlowFxRevaluationCandidate[]>(
      'finance.flow.fx_revaluation_candidates_eval',
      { legalEntityId: entityA1, period: '2026-11', asOfDate: '2026-12-02', limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(novGrace).toHaveLength(1);
    expect(novGrace[0]).toMatchObject({
      period: '2026-11',
      reportingDate: '2026-11-30',
      asOfDate: '2026-11-30',
      currency: 'USD',
      hasPendingProposal: true,
    });
    await admin(async (c) => {
      await c.query(`UPDATE ludy_kernel.proposal SET status = 'rejected' WHERE org_id = $1 AND id = $2`, [orgA, novPropId]);
    });
    await seedStandingFxRevalEntry(orgA, entityA1, '2026-11-30');
    const afterNovStanding = await worker.query<FlowFxRevaluationCandidate[]>(
      'finance.flow.fx_revaluation_candidates_eval',
      { legalEntityId: entityA1, period: '2026-11', asOfDate: '2026-12-02', limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(afterNovStanding).toEqual([]);

    // 12. >50 legal entities: SQL pre-filter + keyset pagination finds FX-active entity #56.
    const lateEntityId = await admin(async (c) => {
      const inserts: string[] = [];
      for (let i = 0; i < 55; i += 1) {
        const eid = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
        inserts.push(`('${orgMany}'::uuid, '${eid}'::uuid, 'Empty Branch ${i + 1}', 'branch', '${ownerMany}'::uuid)`);
      }
      const lateId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
      inserts.push(`('${orgMany}'::uuid, '${lateId}'::uuid, 'Late FX Branch 56', 'branch', '${ownerMany}'::uuid)`);
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ${inserts.join(', ')}`,
      );
      return lateId;
    });
    const lateParty = await seedParty(orgMany, 'Late Entity Partner');
    await seedOpenInvoice({
      orgId: orgMany,
      legalEntityId: lateEntityId,
      partyId: lateParty,
      direction: 'sale',
      series: 'C26L56',
      number: 'INV-LATE-56',
      date: '2026-11-15',
      currency: 'EUR',
      exchangeRate: '27000',
      foreignTotal: '100',
      bookTotal: '2700000',
    });
    const manyFound = await worker.query<FlowFxRevaluationCandidate[]>(
      'finance.flow.fx_revaluation_candidates_eval',
      { period: '2026-11', asOfDate: '2026-11-30', limit: 10 },
      { orgId: orgMany, actor: asSystem },
    );
    expect(manyFound).toHaveLength(1);
    expect(manyFound[0]).toMatchObject({
      legalEntityId: lateEntityId,
      currency: 'EUR',
      arCount: 1,
      arForeignTotal: '100',
    });
  });

  it('evaluates flow.conditions before burning monthly dedup keys and paginates past >50 skipped rows (#14219)', async () => {
    const condOrg = (await createOrg(app, asUser(ownerA), 'FX Reval Conditions Org')).orgId;
    const condEntity = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
            [condOrg],
          )
        ).rows[0]!.id,
    );
    const targetWindow = evaluateMonthEndWindow(todayIso, { leadDays: 15, graceDaysAfter: 15 })[0]!;
    const invDate = targetWindow.monthFrom;

    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'fx_revaluation_review', enable: false, legalEntityId: condEntity },
      { orgId: condOrg, actor: asUser(ownerA) },
    );
    await app.execute(
      'kernel.flow.update',
      {
        flowId: installed.id,
        triggerConfig: { leadDays: 15, graceDaysAfter: 15 },
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'fxReval.itemCount', op: 'gte', value: 2 }],
        },
      },
      { orgId: condOrg, actor: asUser(ownerA) },
    );
    const condFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: installed.id },
      { orgId: condOrg, actor: asUser(ownerA) },
    );

    const cust = await seedParty(condOrg, 'Condition Gate Foreign Customer');
    await seedOpenInvoice({
      orgId: condOrg,
      legalEntityId: condEntity,
      partyId: cust,
      direction: 'sale',
      series: 'C26CND',
      number: 'INV-CND-1',
      date: invDate,
      currency: 'USD',
      exchangeRate: '25000',
      foreignTotal: '100',
      bookTotal: '2500000',
    });

    // 1. Condition unmet (itemCount=1 < 2): returns [] and records ZERO automation_flow_run rows.
    const unmetSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: condFlow.id, limit: 10 },
      { orgId: condOrg, actor: asSystem },
    );
    expect(unmetSweep.candidates).toEqual([]);
    const runsAfterUnmet = await admin(
      async (c) =>
        (
          await c.query<{ cnt: number }>(
            'SELECT count(*)::int AS cnt FROM ludy_kernel.automation_flow_run WHERE org_id = $1 AND flow_id = $2',
            [condOrg, condFlow.id],
          )
        ).rows[0]!.cnt,
    );
    expect(runsAfterUnmet).toBe(0);

    // 2. Add a second USD invoice in the same period (itemCount=2 >= 2): fires cleanly and then deduplicates.
    await seedOpenInvoice({
      orgId: condOrg,
      legalEntityId: condEntity,
      partyId: cust,
      direction: 'sale',
      series: 'C26CND',
      number: 'INV-CND-2',
      date: invDate,
      currency: 'USD',
      exchangeRate: '25000',
      foreignTotal: '200',
      bookTotal: '5000000',
    });
    const metSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: condFlow.id, limit: 10 },
      { orgId: condOrg, actor: asSystem },
    );
    expect(metSweep.candidates).toHaveLength(1);
    expect(metSweep.candidates[0]?.rawPayload).toEqual({
      legalEntityId: condEntity,
      currency: 'USD',
      period: targetWindow.period,
    });
    const dispatchRes = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: condFlow.id,
        triggerEventId: metSweep.candidates[0]!.triggerEventId,
        triggerEventType: 'finance.fx.revaluation_due',
        rawPayload: metSweep.candidates[0]!.rawPayload,
        idempotencyKey: metSweep.candidates[0]!.idempotencyKey,
      },
      { orgId: condOrg, actor: asSystem },
    );
    expect(dispatchRes.status).toBe('succeeded');

    const repeatSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: condFlow.id, limit: 10 },
      { orgId: condOrg, actor: asSystem },
    );
    expect(repeatSweep.candidates).toEqual([]);

    // 3. Multi-page skip: 55 entities with 1 EUR invoice each + 56th entity with 1 EUR and 2 USD invoices.
    //    Org-wide flow with fxReval.itemCount >= 2 and limit=1 must page past all 56 skipped rows.
    const pagedOrg = (await createOrg(app, asUser(ownerA), 'FX Reval Paged Skip Org')).orgId;
    const lateEntityId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
    const firstSkippedEntityId = '00000000-0000-4000-8000-000000000001';
    await admin(async (c) => {
      const inserts: string[] = [];
      for (let i = 0; i < 55; i += 1) {
        const eid = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
        inserts.push(`('${pagedOrg}'::uuid, '${eid}'::uuid, 'Skip Branch ${i + 1}', 'branch', '${ownerA}'::uuid)`);
      }
      inserts.push(`('${pagedOrg}'::uuid, '${lateEntityId}'::uuid, 'Match Branch 56', 'branch', '${ownerA}'::uuid)`);
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ${inserts.join(', ')}`,
      );
      const docValues: string[] = [];
      const jeValues: string[] = [];
      const jlValues: string[] = [];
      const partyId = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name)
         VALUES ($1, $2, 'organization', 'Paged Skip Partner')`,
        [pagedOrg, partyId],
      );
      for (let i = 0; i < 55; i += 1) {
        const eid = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
        const docId = randomUUID();
        const jeId = randomUUID();
        docValues.push(
          `('${pagedOrg}'::uuid, '${docId}'::uuid, '${partyId}'::uuid, 'C26PG', 'SKP-${i + 1}', '${invDate}'::date, 'EUR', 27000::numeric, 'invoice', 100::numeric, 0::numeric, 100::numeric, 2700000::numeric, 0, 2700000::numeric, 'sale', '${eid}'::uuid)`,
        );
        jeValues.push(
          `('${pagedOrg}'::uuid, '${jeId}'::uuid, '${invDate}'::date, 'FX skip seed ${i + 1}', 'finance.purchase_document', '${docId}'::uuid, '${eid}'::uuid)`,
        );
        jlValues.push(
          `('${pagedOrg}'::uuid, '${jeId}'::uuid, 1, '131', 2700000::numeric, 0, '${partyId}'::uuid, '${eid}'::uuid)`,
          `('${pagedOrg}'::uuid, '${jeId}'::uuid, 2, '5111', 0, 2700000::numeric, NULL, '${eid}'::uuid)`,
        );
      }
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (
             org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency,
             exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total,
             subtotal, vat_amount, total, direction, legal_entity_id
           ) VALUES ${docValues.join(', ')}`,
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (
             org_id, id, entry_date, description, source_type, source_id, legal_entity_id
           ) VALUES ${jeValues.join(', ')}`,
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (
             org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id
           ) VALUES ${jlValues.join(', ')}`,
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const lateParty = await seedParty(pagedOrg, 'Match Branch 56 Partner');
    await seedOpenInvoice({
      orgId: pagedOrg,
      legalEntityId: lateEntityId,
      partyId: lateParty,
      direction: 'sale',
      series: 'C26MT',
      number: 'INV-MT-EUR-1',
      date: invDate,
      currency: 'EUR',
      exchangeRate: '27000',
      foreignTotal: '50',
      bookTotal: '1350000',
    });
    await seedOpenInvoice({
      orgId: pagedOrg,
      legalEntityId: lateEntityId,
      partyId: lateParty,
      direction: 'sale',
      series: 'C26MT',
      number: 'INV-MT-USD-1',
      date: invDate,
      currency: 'USD',
      exchangeRate: '25000',
      foreignTotal: '100',
      bookTotal: '2500000',
    });
    await seedOpenInvoice({
      orgId: pagedOrg,
      legalEntityId: lateEntityId,
      partyId: lateParty,
      direction: 'purchase',
      series: 'C26MT',
      number: 'INV-MT-USD-2',
      date: invDate,
      currency: 'USD',
      exchangeRate: '25000',
      foreignTotal: '200',
      bookTotal: '5000000',
    });

    const pagedInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'fx_revaluation_review', enable: false },
      { orgId: pagedOrg, actor: asUser(ownerA) },
    );
    await app.execute(
      'kernel.flow.update',
      {
        flowId: pagedInstalled.id,
        triggerConfig: { leadDays: 15, graceDaysAfter: 15 },
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'fxReval.itemCount', op: 'gte', value: 2 }],
        },
      },
      { orgId: pagedOrg, actor: asUser(ownerA) },
    );
    const pagedFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: pagedInstalled.id },
      { orgId: pagedOrg, actor: asUser(ownerA) },
    );

    const pagedSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: pagedFlow.id, limit: 1 },
      { orgId: pagedOrg, actor: asSystem },
    );
    expect(pagedSweep.candidates).toHaveLength(1);
    expect(pagedSweep.candidates[0]?.rawPayload).toEqual({
      legalEntityId: lateEntityId,
      currency: 'USD',
      period: targetWindow.period,
    });

    const pagedRuns = await admin(
      async (c) =>
        (
          await c.query<{ cnt: number }>(
            'SELECT count(*)::int AS cnt FROM ludy_kernel.automation_flow_run WHERE org_id = $1 AND flow_id = $2',
            [pagedOrg, pagedFlow.id],
          )
        ).rows[0]!.cnt,
    );
    expect(pagedRuns).toBe(0);

    // 4. Direct cursor edge checks on finance.flow.fx_revaluation_candidates_eval.
    const balanceAsOf = targetWindow.monthEndDate < todayIso ? targetWindow.monthEndDate : todayIso;
    const afterEur = await worker.query<FlowFxRevaluationCandidate[]>(
      'finance.flow.fx_revaluation_candidates_eval',
      {
        legalEntityId: lateEntityId,
        period: targetWindow.period,
        asOfDate: balanceAsOf,
        limit: 1,
        afterLegalEntityId: lateEntityId,
        afterCurrency: 'EUR',
      },
      { orgId: pagedOrg, actor: asSystem },
    );
    expect(afterEur.map((r) => r.currency)).toEqual(['USD']);

    const mismatchedCursor = await worker.query<FlowFxRevaluationCandidate[]>(
      'finance.flow.fx_revaluation_candidates_eval',
      {
        legalEntityId: lateEntityId,
        period: targetWindow.period,
        asOfDate: balanceAsOf,
        limit: 1,
        afterLegalEntityId: firstSkippedEntityId,
        afterCurrency: 'EUR',
      },
      { orgId: pagedOrg, actor: asSystem },
    );
    expect(mismatchedCursor).toEqual([]);

    const noCurrencySingle = await worker.query<FlowFxRevaluationCandidate[]>(
      'finance.flow.fx_revaluation_candidates_eval',
      {
        legalEntityId: lateEntityId,
        period: targetWindow.period,
        asOfDate: balanceAsOf,
        limit: 1,
        afterLegalEntityId: lateEntityId,
      },
      { orgId: pagedOrg, actor: asSystem },
    );
    expect(noCurrencySingle).toEqual([]);

    const unknownAnchorMulti = await worker.query<FlowFxRevaluationCandidate[]>(
      'finance.flow.fx_revaluation_candidates_eval',
      {
        period: targetWindow.period,
        asOfDate: balanceAsOf,
        limit: 1,
        afterLegalEntityId: entityB1,
        afterCurrency: 'EUR',
      },
      { orgId: pagedOrg, actor: asSystem },
    );
    expect(unknownAnchorMulti).toEqual([]);
  });

  it('batch pre-filters eligible (entity, currency) pairs, excludeRunKeys, standing guards, and pending proposals (#14222)', async () => {
    const batchOrg = (await createOrg(app, asUser(ownerA), 'FX Reval Batch Prefilter Org')).orgId;
    const defaultEntity = await admin(
      async (c) =>
        (
          await c.query<{ id: string }>(
            'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
            [batchOrg],
          )
        ).rows[0]!.id,
    );
    const targetWindow = evaluateMonthEndWindow(todayIso, { leadDays: 15, graceDaysAfter: 15 })[0]!;
    const balanceAsOf = targetWindow.monthEndDate < todayIso ? targetWindow.monthEndDate : todayIso;
    const invDate = balanceAsOf;
    const futureDate = '2099-12-31';

    // Seed 55 entities whose single USD invoice is already excluded via excludeRunKeys, plus
    // entity #56 with only an ineligible zero-total doc (no journal entry), plus entity #57
    // with a valid USD invoice, a non-FX-account voucher carrying [fx-reval:...], and a pending proposal.
    const excludedEntityIds: string[] = [];
    for (let i = 0; i < 55; i += 1) {
      excludedEntityIds.push(`10000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`);
    }
    const ineligibleEntityId = '20000000-0000-4000-8000-000000000001';
    const eligibleEntityId = '30000000-0000-4000-8000-000000000001';
    const siblingEntityId = '30000000-0000-4000-8000-000000000002';

    await admin(async (c) => {
      const inserts = [
        ...excludedEntityIds.map(
          (eid, idx) =>
            `('${batchOrg}'::uuid, '${eid}'::uuid, 'Excluded ${idx + 1}', 'branch', '${ownerA}'::uuid)`,
        ),
        `('${batchOrg}'::uuid, '${ineligibleEntityId}'::uuid, 'Ineligible Entity', 'branch', '${ownerA}'::uuid)`,
        `('${batchOrg}'::uuid, '${eligibleEntityId}'::uuid, 'Eligible Entity', 'branch', '${ownerA}'::uuid)`,
        `('${batchOrg}'::uuid, '${siblingEntityId}'::uuid, 'Sibling Entity', 'branch', '${ownerA}'::uuid)`,
      ];
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ${inserts.join(', ')}`,
      );
      const partyId = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, kind, name)
         VALUES ($1, $2, 'organization', 'Batch Filter Partner')`,
        [batchOrg, partyId],
      );
      const docValues: string[] = [];
      const jeValues: string[] = [];
      const jlValues: string[] = [];
      for (let i = 0; i < excludedEntityIds.length; i += 1) {
        const eid = excludedEntityIds[i]!;
        const docId = randomUUID();
        const jeId = randomUUID();
        docValues.push(
          `('${batchOrg}'::uuid, '${docId}'::uuid, '${partyId}'::uuid, 'C26BP', 'EXC-${i + 1}', '${invDate}'::date, 'USD', 25000::numeric, 'invoice', 100::numeric, 0::numeric, 100::numeric, 2500000::numeric, 0, 2500000::numeric, 'sale', '${eid}'::uuid)`,
        );
        jeValues.push(
          `('${batchOrg}'::uuid, '${jeId}'::uuid, '${invDate}'::date, 'FX exc seed ${i + 1}', 'finance.purchase_document', '${docId}'::uuid, '${eid}'::uuid)`,
        );
        jlValues.push(
          `('${batchOrg}'::uuid, '${jeId}'::uuid, 1, '131', 2500000::numeric, 0, '${partyId}'::uuid, '${eid}'::uuid)`,
          `('${batchOrg}'::uuid, '${jeId}'::uuid, 2, '5111', 0, 2500000::numeric, NULL, '${eid}'::uuid)`,
        );
      }
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (
             org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency,
             exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total,
             subtotal, vat_amount, total, direction, legal_entity_id
           ) VALUES ${docValues.join(', ')}`,
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (
             org_id, id, entry_date, description, source_type, source_id, legal_entity_id
           ) VALUES ${jeValues.join(', ')}`,
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (
             org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id
           ) VALUES ${jlValues.join(', ')}`,
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const partner = await seedParty(batchOrg, 'Batch Eligible Partner');
    // Default entity has only a future-dated invoice (invoice_date > asOf) -> pre-filtered out.
    await seedOpenInvoice({
      orgId: batchOrg,
      legalEntityId: defaultEntity,
      partyId: partner,
      direction: 'sale',
      series: 'C26BF',
      number: 'FUT-1',
      date: futureDate,
      currency: 'USD',
      exchangeRate: '25000',
      foreignTotal: '50',
      bookTotal: '1250000',
    });
    // Ineligible entity has only a zero-book-total purchase_document (paired with a minimal balanced
    // journal entry to satisfy check_purchase_document_entry and the 2-line / non-zero line triggers)
    // -> pre-filtered out by d.total > 0.
    // Note: non-base-currency rows with null exchange_rate are disallowed by schema trigger
    // purchase_document_foreign_amounts_biu and shape CHECK.
    await admin(async (c) => {
      const zroDocId = randomUUID();
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (
             org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency,
             exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total,
             subtotal, vat_amount, total, direction, legal_entity_id
           ) VALUES (
             $1, $2, $3, 'C26BF', 'ZRO-1', $4::date, 'EUR',
             27000::numeric, 'invoice', 10::numeric, 0::numeric, 10::numeric,
             0::numeric, 0::numeric, 0::numeric, 'sale', $5
           )`,
          [batchOrg, zroDocId, partner, invDate, ineligibleEntityId],
        );
        const { rows } = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (
             org_id, entry_date, description, source_type, source_id, legal_entity_id
           ) VALUES ($1, $2::date, 'FX zero-total seed ZRO-1', 'finance.purchase_document', $3, $4)
           RETURNING id`,
          [batchOrg, invDate, zroDocId, ineligibleEntityId],
        );
        const jeId = rows[0]!.id;
        await c.query(
          `INSERT INTO ludy_finance.journal_line (
             org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id
           ) VALUES
             ($1, $2, 1, '131', 100::numeric, 0, $3, $4),
             ($1, $2, 2, '5111', 0, 100::numeric, NULL, $4)`,
          [batchOrg, jeId, partner, ineligibleEntityId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    // Eligible entity has a valid USD invoice, a non-FX-account voucher carrying the key tag
    // (must NOT suppress), and a pending proposal carrying the key tag (hasPendingProposal: true).
    await seedOpenInvoice({
      orgId: batchOrg,
      legalEntityId: eligibleEntityId,
      partyId: partner,
      direction: 'sale',
      series: 'C26BF',
      number: 'OK-USD-1',
      date: invDate,
      currency: 'USD',
      exchangeRate: '25000',
      foreignTotal: '300',
      bookTotal: '7500000',
    });
    await seedOpenInvoice({
      orgId: batchOrg,
      legalEntityId: siblingEntityId,
      partyId: partner,
      direction: 'purchase',
      series: 'C26BF',
      number: 'OK-EUR-1',
      date: invDate,
      currency: 'EUR',
      exchangeRate: '27000',
      foreignTotal: '100',
      bookTotal: '2700000',
    });
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        const { rows } = await c.query<{ id: string }>(
          `INSERT INTO ludy_finance.journal_entry (
             org_id, entry_date, description, source_type, source_id, legal_entity_id
           ) VALUES ($1, $2::date, $3, 'finance.journal_voucher', $4, $5)
           RETURNING id`,
          [batchOrg, targetWindow.monthEndDate, `${fxRevalKey(targetWindow.monthEndDate)} Non-FX tag only`, randomUUID(), eligibleEntityId],
        );
        const jeId = rows[0]!.id;
        await c.query(
          `INSERT INTO ludy_finance.journal_line (
             org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id
           ) VALUES
             ($1, $2, 1, '1111', 100000, 0, $3),
             ($1, $2, 2, '1121', 0, 100000, $3)`,
          [batchOrg, jeId, eligibleEntityId],
        );
        await c.query(
          `INSERT INTO ludy_kernel.proposal (org_id, kind, command, status, title, payload, eligible_approvers, authors)
           VALUES ($1, $2, 'finance.journal_voucher.record', 'pending', 'Pending FX batch', $3::jsonb, ARRAY[$4::uuid], '[]')`,
          [
            batchOrg,
            JOURNAL_VOUCHER_KIND,
            JSON.stringify({
              legalEntityId: eligibleEntityId,
              description: `${fxRevalKey(targetWindow.monthEndDate)} Pending batch check`,
            }),
            ownerA,
          ],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const excludeRunKeys = excludedEntityIds.map((eid) =>
      compactFxRevaluationRunKey(eid, 'USD', targetWindow.period),
    );
    const found = await worker.query<FlowFxRevaluationCandidate[]>(
      'finance.flow.fx_revaluation_candidates_eval',
      {
        period: targetWindow.period,
        asOfDate: balanceAsOf,
        limit: 5,
        excludeRunKeys,
      },
      { orgId: batchOrg, actor: asSystem },
    );
    expect(found.map((r) => ({ le: r.legalEntityId, cur: r.currency, pending: r.hasPendingProposal }))).toEqual([
      { le: eligibleEntityId, cur: 'USD', pending: true },
      { le: siblingEntityId, cur: 'EUR', pending: false },
    ]);

    // Single-entity path with filterCurrency ignores excludeRunKeys, while without filterCurrency skips it.
    const singleExcluded = await worker.query<FlowFxRevaluationCandidate[]>(
      'finance.flow.fx_revaluation_candidates_eval',
      {
        legalEntityId: excludedEntityIds[0]!,
        period: targetWindow.period,
        asOfDate: balanceAsOf,
        limit: 5,
        excludeRunKeys: [compactFxRevaluationRunKey(excludedEntityIds[0]!, 'USD', targetWindow.period)],
      },
      { orgId: batchOrg, actor: asSystem },
    );
    expect(singleExcluded).toEqual([]);

    const singleFiltered = await worker.query<FlowFxRevaluationCandidate[]>(
      'finance.flow.fx_revaluation_candidates_eval',
      {
        legalEntityId: excludedEntityIds[0]!,
        period: targetWindow.period,
        asOfDate: balanceAsOf,
        limit: 5,
        filterCurrency: 'USD',
        excludeRunKeys: [compactFxRevaluationRunKey(excludedEntityIds[0]!, 'USD', targetWindow.period)],
      },
      { orgId: batchOrg, actor: asSystem },
    );
    expect(singleFiltered.map((r) => r.currency)).toEqual(['USD']);
  });

  it('previews real caller-scoped FX candidates in kernel.flow.dry_run with zero PII (#14222)', async () => {
    const dryRunOrg = (await createOrg(app, asUser(ownerA), 'FX Reval Dry Run Org')).orgId;
    const standingEntity = randomUUID();
    const activeEntity = await admin(async (c) => {
      const def = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [dryRunOrg],
        )
      ).rows[0]!.id;
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Standing FX Branch', 'branch', $3)`,
        [dryRunOrg, standingEntity, ownerA],
      );
      return def;
    });

    const targetWindow = evaluateMonthEndWindow(todayIso, { leadDays: 15, graceDaysAfter: 15 })[0]!;
    const balanceAsOf = targetWindow.monthEndDate < todayIso ? targetWindow.monthEndDate : todayIso;
    const piiName = 'Cong ty Bi mat FX DryRun';
    const partyId = await seedParty(dryRunOrg, piiName);
    const invDocId = await seedOpenInvoice({
      orgId: dryRunOrg,
      legalEntityId: activeEntity,
      partyId,
      direction: 'sale',
      series: 'C26DR',
      number: 'FXDR-SECRET-001',
      date: balanceAsOf,
      currency: 'USD',
      exchangeRate: '25000',
      foreignTotal: '100',
      bookTotal: '2500000',
    });
    await seedOpenInvoice({
      orgId: dryRunOrg,
      legalEntityId: activeEntity,
      partyId,
      direction: 'purchase',
      series: 'C26DR',
      number: 'FXDR-SECRET-002',
      date: balanceAsOf,
      currency: 'USD',
      exchangeRate: '25000',
      foreignTotal: '40',
      bookTotal: '1000000',
    });
    await seedOpenInvoice({
      orgId: dryRunOrg,
      legalEntityId: activeEntity,
      partyId,
      direction: 'sale',
      series: 'C26DR',
      number: 'FXDR-SECRET-003',
      date: balanceAsOf,
      currency: 'EUR',
      exchangeRate: '27000',
      foreignTotal: '50',
      bookTotal: '1350000',
    });
    // Standing FX revaluation entity must be omitted from dry-run previews.
    await seedOpenInvoice({
      orgId: dryRunOrg,
      legalEntityId: standingEntity,
      partyId,
      direction: 'sale',
      series: 'C26DR',
      number: 'FXDR-STD-001',
      date: balanceAsOf,
      currency: 'USD',
      exchangeRate: '25000',
      foreignTotal: '200',
      bookTotal: '5000000',
    });
    await seedStandingFxRevalEntry(dryRunOrg, standingEntity, targetWindow.monthEndDate);
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.proposal (org_id, kind, command, status, title, payload, eligible_approvers, authors)
         VALUES ($1, $2, 'finance.journal_voucher.record', 'pending', 'Dry run pending FX', $3::jsonb, ARRAY[$4::uuid], '[]')`,
        [
          dryRunOrg,
          JOURNAL_VOUCHER_KIND,
          JSON.stringify({
            legalEntityId: activeEntity,
            description: `${fxRevalKey(targetWindow.monthEndDate)} Pending preview`,
          }),
          ownerA,
        ],
      ),
    );

    // Draft dry run with explicit wide window returns real EUR + USD aggregates (no PII, standing skipped).
    const widePreview = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      {
        triggerType: 'schedule',
        triggerEvent: 'finance.fx.revaluation_due',
        triggerConfig: { leadDays: 15, graceDaysAfter: 15 },
        conditions: {
          combinator: 'and',
          rules: [{ kind: 'rule', field: 'fxReval.itemCount', op: 'gte', value: 2 }],
        },
        limit: 10,
      },
      { orgId: dryRunOrg, actor: asUser(ownerA) },
    );
    expect(widePreview.triggerEvent).toBe('finance.fx.revaluation_due');
    expect(widePreview.checked).toBe(2);
    expect(widePreview.matched).toBe(1);
    expect(widePreview.samples.map((s) => ({
      le: s.summary.legalEntityId,
      cur: s.summary.currency,
      matched: s.matched,
      itemCount: s.summary.itemCount,
      hasPendingProposal: s.summary.hasPendingProposal,
    }))).toEqual([
      { le: activeEntity, cur: 'EUR', matched: false, itemCount: 1, hasPendingProposal: true },
      { le: activeEntity, cur: 'USD', matched: true, itemCount: 2, hasPendingProposal: true },
    ]);

    const usdSummary = widePreview.samples.find((s) => s.summary.currency === 'USD')!.summary;
    expect(usdSummary.arCount).toBe(1);
    expect(usdSummary.apCount).toBe(1);
    expect(usdSummary.arForeignTotal).toBe('100');
    expect(usdSummary.apForeignTotal).toBe('40');
    expect(usdSummary.arBookTotal).toBe('2500000');
    expect(usdSummary.apBookTotal).toBe('1000000');
    expect(usdSummary.exposureBookTotal).toBe('3500000');

    const serialized = JSON.stringify(widePreview);
    expect(serialized).not.toContain(piiName);
    expect(serialized).not.toContain(partyId);
    expect(serialized).not.toContain(invDocId);
    expect(serialized).not.toContain('FXDR-SECRET-001');
    expect(serialized).not.toContain(standingEntity);

    // Limit cap is honored strictly.
    const limitedPreview = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      {
        triggerType: 'schedule',
        triggerEvent: 'finance.fx.revaluation_due',
        triggerConfig: { leadDays: 15, graceDaysAfter: 15 },
        limit: 1,
      },
      { orgId: dryRunOrg, actor: asUser(ownerA) },
    );
    expect(limitedPreview.checked).toBe(1);
    expect(limitedPreview.samples).toHaveLength(1);

    // Saved-flow dry run without explicit triggerConfig falls back to the current month when outside
    // the default 5-day window. Compare against savedWindow so this assertion stays date-independent
    // on days 6-15 when targetWindow (15-day grace) targets the prior month while savedWindow falls
    // back to the current month (where standingEntity has no standing entry for the new month end).
    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'fx_revaluation_review', enable: false },
      { orgId: dryRunOrg, actor: asUser(ownerA) },
    );
    const savedWindow =
      evaluateMonthEndWindow(todayIso, { leadDays: 5, graceDaysAfter: 5 })[0] ??
      monthEndPeriodBounds(todayIso.slice(0, 7), todayIso)!;
    const savedPreview = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { flowId: installed.id, limit: 10 },
      { orgId: dryRunOrg, actor: asUser(ownerA) },
    );
    expect(savedPreview.checked).toBe(savedWindow.monthEndDate === targetWindow.monthEndDate ? 2 : 3);

    // Explicit triggerConfig strictly honors the configured month-end window.
    if (todayIso !== targetWindow.monthEndDate) {
      const narrowPreview = await app.query<FlowDryRunResult>(
        'kernel.flow.dry_run',
        {
          flowId: installed.id,
          triggerConfig: { leadDays: 0, graceDaysAfter: 0 },
          limit: 10,
        },
        { orgId: dryRunOrg, actor: asUser(ownerA) },
      );
      expect(narrowPreview.checked).toBe(0);
      expect(narrowPreview.samples).toEqual([]);
    }

    // Cross-org isolation: ownerB cannot preview orgA/dryRunOrg's entity.
    await expect(
      app.query<FlowDryRunResult>(
        'kernel.flow.dry_run',
        {
          triggerType: 'schedule',
          triggerEvent: 'finance.fx.revaluation_due',
          legalEntityId: activeEntity,
          limit: 5,
        },
        { orgId: orgB, actor: asUser(ownerB) },
      ),
    ).rejects.toThrow();
  });
});
