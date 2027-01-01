// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 41-1 (#14016):
//   - Scheduled trigger finance.tax_deadline.approaching and starter template tax_deadline_readiness_check
//   - Reuses buildTaxCalendarHub / buildTaxCalendarBriefFacts via finance.flow.tax_deadline_candidates
//   - Empty-org #13707 no_data semantics (scheduler skips, dryRun reports no_data, Vy read reports no_data)
//   - Idempotent deduplication per (org_id, entity, deadline, bucket) with zero duplicate dispatches
//   - AI-off deterministic fallback (zero amounts, tax codes, GDT credentials, ADR-0036 O3, #8257)
//   - Tenant & legal-entity scoping and tax_filing_receipt upload suppressing subsequent alerts
//   - Vy routine starter weekly_tax_calendar_readiness (persistedStarterKind: 'custom', 0 migrations)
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
  type FlowDispatchResult,
  type FlowScheduleCandidatesResult,
  type VyRoutineDomainReadResult,
} from '@ludy/kernel';
import {
  FLOW_SCHEDULE_TRIGGER_EVENTS,
  VY_ROUTINE_DOMAIN_READS,
  VY_ROUTINE_STARTERS,
  addCalendarDays,
  onOrAfterWorkingDay,
  type FlowDryRunResult,
  type FlowView,
  type VyRoutineView,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeQueries } from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows Wave 41-1 finance.tax_deadline.approaching (#14016)', () => {
  const dbName = `ludy_test_flows_w41_td_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let appDb: ReturnType<typeof createDb>;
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

  async function seedFctAssessment(opts: {
    orgId: string;
    legalEntityId: string;
    invoiceDate: string;
    period: string;
    createdBy: string;
    taxCode?: string;
  }): Promise<{ docId: string; assessmentId: string }> {
    const docId = randomUUID();
    const assessmentId = randomUUID();
    const partyId = randomUUID();
    const fileId = randomUUID();
    const sha256 = createHash('sha256').update(`${assessmentId}:fct.pdf`).digest('hex');
    const taxCode = opts.taxCode ?? `FOREIGN-TAX-${partyId.slice(0, 8)}`;
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_kernel.party (org_id, id, name, kind, tax_code)
         VALUES ($1, $2, 'Foreign Vendor Pte Ltd', 'organization', $3)`,
        [opts.orgId, partyId, taxCode],
      );
      await c.query(
        `INSERT INTO ludy_kernel.file (
           org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, created_by
         ) VALUES ($1, $2, $3, $4, 'fct.pdf', 'application/pdf', 512, 'upload', $5)`,
        [opts.orgId, fileId, sha256, `org/${opts.orgId}/${sha256}`, opts.createdBy],
      );
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (
           org_id, id, legal_entity_id, direction, party_id, invoice_number,
           invoice_date, currency, subtotal, vat_amount, total, source_file_id, created_by
         ) VALUES (
           $1, $2, $3, 'purchase', $4, $5,
           $6::date, 'VND', 10000000, 0, 10000000, $7, $8
         )`,
        [opts.orgId, docId, opts.legalEntityId, partyId, `INV-${docId.slice(0, 8)}`, opts.invoiceDate, fileId, opts.createdBy],
      );
      const purchaseEntryId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.journal_entry (
           org_id, id, entry_date, description, source_type, source_id, legal_entity_id
         ) VALUES ($1, $2, $3::date, 'Foreign SaaS invoice', 'finance.purchase_document', $4, $5)`,
        [opts.orgId, purchaseEntryId, opts.invoiceDate, docId, opts.legalEntityId],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line (
           org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id
         ) VALUES
           ($1, $2, 1, '6422', 10000000, 0, NULL, $3),
           ($1, $2, 2, '331', 0, 10000000, $4, $3)`,
        [opts.orgId, purchaseEntryId, opts.legalEntityId, partyId],
      );
      await c.query(
        `INSERT INTO ludy_finance.fct_assessment (
           org_id, id, legal_entity_id, period, purchase_document_id, party_id,
           contract_mode, service_category, currency, foreign_amount, exchange_rate,
           base_vnd, cit_rate, vat_rate, cit_taxable_vnd, cit_amount_vnd,
           vat_taxable_vnd, vat_amount_vnd, status, journal_entry_id, created_by
         ) VALUES (
           $1, $2, $3, $4, $5, $6,
           'net', 'services_saas', 'USD', 400, 25000,
           10000000, 0.05, 0.05, 10526316, 526316,
           11080333, 554017, 'draft', NULL, $7
         )`,
        [opts.orgId, assessmentId, opts.legalEntityId, opts.period, docId, partyId, opts.createdBy],
      );
      await c.query('COMMIT');
    });
    return { docId, assessmentId };
  }

  async function seedTaxReceipt(opts: {
    orgId: string;
    legalEntityId: string;
    returnKind: string;
    period: string;
    submittedOn: string;
    createdBy: string;
  }): Promise<void> {
    const fileId = randomUUID();
    const receiptId = randomUUID();
    const sha256 = createHash('sha256').update(`${receiptId}:rcpt.pdf`).digest('hex');
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(
        `INSERT INTO ludy_kernel.file (
           org_id, id, sha256, storage_key, filename, content_type, size_bytes, source, created_by
         ) VALUES ($1, $2, $3, $4, 'receipt.pdf', 'application/pdf', 256, 'upload', $5)`,
        [opts.orgId, fileId, sha256, `org/${opts.orgId}/${sha256}`, opts.createdBy],
      );
      await c.query(
        `INSERT INTO ludy_finance.tax_filing_receipt (
           org_id, id, legal_entity_id, return_kind, period, file_id, file_sha256,
           file_name, content_type, receipt_number, submitted_on, recorded_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'receipt.pdf', 'application/pdf', 'SECRET-RCPT-777', $8::date, $9)`,
        [opts.orgId, receiptId, opts.legalEntityId, opts.returnKind, opts.period, fileId, sha256, opts.submittedOn, opts.createdBy],
      );
      await c.query('COMMIT');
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
    appDb = appBuilt.db;
    worker = workerBuilt.rt;

    ownerA = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w41-td-test',
      subject: randomUUID(),
      email: 'owner-a@flows-w41.test',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w41-td-test',
      subject: randomUUID(),
      email: 'owner-b@flows-w41.test',
      name: 'Owner B',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'Tax Flow Org A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'Tax Flow Org B')).orgId;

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

  it('skips no_data entities, deduplicates per (org, entity, deadline, bucket), enforces entity/org isolation, runs AI-off fallback, and suppresses after receipt upload', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('finance.tax_deadline.approaching');
    expect(VY_ROUTINE_DOMAIN_READS).toContain('finance_tax_calendar_readiness');

    const starter = VY_ROUTINE_STARTERS.find((s) => s.starterKind === 'weekly_tax_calendar_readiness');
    expect(starter).toBeDefined();
    expect(starter?.persistedStarterKind).toBe('custom');

    const flow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'tax_deadline_readiness_check', enable: true, legalEntityId: entityA1 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(flow.status).toBe('enabled');
    expect(flow.triggerEvent).toBe('finance.tax_deadline.approaching');

    // 1. Empty org / no_data entity: scheduler skips, dry-run reports no_data, Vy read reports no_data.
    const emptySweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(emptySweep.candidates).toEqual([]);

    const emptyDryRun = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { triggerType: 'schedule', triggerEvent: 'finance.tax_deadline.approaching', legalEntityId: entityA1, limit: 10 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(emptyDryRun.samples).toHaveLength(1);
    expect(emptyDryRun.samples[0]?.summary.hasData).toBe(false);
    expect(emptyDryRun.samples[0]?.summary.status).toBe('no_data');

    const emptyVyRead = await app.query<VyRoutineDomainReadResult>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'finance_tax_calendar_readiness', legalEntityId: entityA1 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(emptyVyRead.counts.tax_calendar_has_data).toBe(false);
    expect(emptyVyRead.counts.tax_calendar_band).toBe('no_data');

    // 2. Seed an approaching FCT deadline (invoice_date = today - 7 => due in ~3..5 days, guaranteed in d14/d7/d3)
    // and an overdue FCT deadline on entityA2 (scoped out of entityA1 flow) and Org B (tenant isolated).
    const approachingDate = addCalendarDays(todayIso, -7);
    const approachingPeriod = approachingDate.slice(0, 7);
    await seedFctAssessment({
      orgId: orgA,
      legalEntityId: entityA1,
      invoiceDate: approachingDate,
      period: approachingPeriod,
      createdBy: ownerA,
      taxCode: 'FOREIGN-TAX-999',
    });

    const overdueDate = addCalendarDays(todayIso, -20);
    await seedFctAssessment({
      orgId: orgA,
      legalEntityId: entityA2,
      invoiceDate: overdueDate,
      period: overdueDate.slice(0, 7),
      createdBy: ownerA,
      taxCode: 'FOREIGN-TAX-888',
    });
    await seedFctAssessment({
      orgId: orgB,
      legalEntityId: entityB1,
      invoiceDate: overdueDate,
      period: overdueDate.slice(0, 7),
      createdBy: ownerB,
      taxCode: 'FOREIGN-TAX-777',
    });

    // Dry-run matches scheduler: surfaces the open draft FCT item with attentionCount and fctOpenCount.
    const activeDryRun = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { triggerType: 'schedule', triggerEvent: 'finance.tax_deadline.approaching', legalEntityId: entityA1, limit: 10 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(activeDryRun.samples).toHaveLength(1);
    expect(activeDryRun.samples[0]?.summary.hasData).toBe(true);
    expect(activeDryRun.samples[0]?.summary.obligation).toBe('fct_withholding');
    expect(activeDryRun.samples[0]?.summary.fctOpenCount).toBe(1);
    expect(activeDryRun.samples[0]?.summary.readiness).toBe('attention');
    expect(activeDryRun.samples[0]?.summary.attentionCount).toBe(1);

    // Command accepts >500 excludeRunKeys without validation failure (matches scheduler LIMIT 2000).
    const manyExcluded = Array.from({ length: 600 }, (_, i) => `00000000000000000000000000000000:vat:2025-${String((i % 12) + 1).padStart(2, '0')}:20250120:d14`);
    const filteredCandidates = await worker.execute<unknown[]>(
      'finance.flow.tax_deadline_candidates',
      { legalEntityId: entityA1, horizonDays: 14, limit: 10, excludeRunKeys: manyExcluded },
      { orgId: orgA, actor: asSystem },
    );
    expect(Array.isArray(filteredCandidates)).toBe(true);

    const sweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep1.candidates).toHaveLength(1);
    const candidate = sweep1.candidates[0]!;
    expect(candidate.triggerEventType).toBe('finance.tax_deadline.approaching');
    expect(candidate.rawPayload.legalEntityId).toBe(entityA1);
    expect(candidate.rawPayload.obligation).toBe('fct_withholding');
    expect(candidate.rawPayload.period).toBe(approachingPeriod);

    // 3. Dispatch with AI off: deterministic fallback creates task + link-only notice, zero PII/amounts/tax codes.
    const dispatch1 = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: candidate.triggerEventId,
        triggerEventType: 'finance.tax_deadline.approaching',
        rawPayload: candidate.rawPayload,
        idempotencyKey: candidate.idempotencyKey,
        deferAiSteps: false,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(dispatch1.status).toBe('succeeded');
    expect(dispatch1.deduplicated).toBe(false);

    await admin(async (c) => {
      const tasks = await c.query<{ title: string; description: string | null }>(
        `SELECT title, description FROM ludy_kernel.task WHERE org_id = $1 ORDER BY created_at DESC`,
        [orgA],
      );
      expect(tasks.rows).toHaveLength(1);
      const text = `${tasks.rows[0]!.title}\n${tasks.rows[0]!.description ?? ''}`;
      expect(text).toContain('ADR-0036 O3');
      expect(text).toContain('#8257');
      expect(text).not.toContain('FOREIGN-TAX-999');
      expect(text).not.toContain('10000000');
      expect(text).not.toContain('526316');
      expect(text).not.toContain('554017');
    });

    // 4. Deduplication per (org_id, entity, deadline, bucket): repeat sweep yields 0 candidates.
    const sweep2 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep2.candidates).toEqual([]);

    // Duplicate dispatch with same idempotencyKey returns deduplicated=true.
    const dupDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: candidate.triggerEventId,
        triggerEventType: 'finance.tax_deadline.approaching',
        rawPayload: candidate.rawPayload,
        idempotencyKey: candidate.idempotencyKey,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(dupDispatch.deduplicated).toBe(true);

    // 5. Vy routine starter creates cleanly as 'custom' and domain read returns accurate scoped counts.
    const routine = await app.execute<VyRoutineView>(
      'kernel.vy.routine.create',
      {
        name: starter!.name,
        description: starter!.description,
        instruction: starter!.instruction,
        starterKind: 'custom',
        scheduleKind: starter!.scheduleKind,
        scheduleCron: starter!.scheduleCron,
        timezone: 'Asia/Ho_Chi_Minh',
        coworkerPlan: [...starter!.coworkerPlan],
        unhiredPolicy: 'deterministic_fallback',
        maxProposalsPerRun: 15,
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(routine.starterKind).toBe('custom');

    const vyA1 = await app.query<VyRoutineDomainReadResult>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'finance_tax_calendar_readiness', legalEntityId: entityA1 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(vyA1.counts.tax_calendar_has_data).toBe(true);
    expect(vyA1.counts.tax_fct_open_count).toBe(1);
    expect(vyA1.counts.tax_overdue_count).toBe(0);

    const vyA2 = await app.query<VyRoutineDomainReadResult>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'finance_tax_calendar_readiness', legalEntityId: entityA2 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(vyA2.counts.tax_overdue_count).toBe(1);
    expect(vyA2.counts.tax_calendar_band).toBe('overdue');

    // 6. Uploading a covering tax_filing_receipt (upload-only #8257) clears the open FCT item.
    await seedTaxReceipt({
      orgId: orgA,
      legalEntityId: entityA1,
      returnKind: 'fct_01_ntnn',
      period: approachingPeriod,
      submittedOn: todayIso,
      createdBy: ownerA,
    });
    const vyA1AfterReceipt = await app.query<VyRoutineDomainReadResult>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'finance_tax_calendar_readiness', legalEntityId: entityA1 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(vyA1AfterReceipt.counts.tax_fct_open_count).toBe(0);
    expect(vyA1AfterReceipt.counts.tax_calendar_band).toBe('clear');

    // Dry-run also suppresses the FCT item once covered by tax_filing_receipt.
    const dryRunAfterReceipt = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { triggerType: 'schedule', triggerEvent: 'finance.tax_deadline.approaching', legalEntityId: entityA1, limit: 10 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(dryRunAfterReceipt.samples).toEqual([]);

    // Mixed-entity org: adding an empty third entity must not add recurring dues to org-wide Vy counts.
    const entityA3 = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'Chi nhánh rỗng A3', 'branch', $3)`,
        [orgA, entityA3, ownerA],
      );
    });
    const vyA3Empty = await app.query<VyRoutineDomainReadResult>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'finance_tax_calendar_readiness', legalEntityId: entityA3 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(vyA3Empty.counts.tax_calendar_has_data).toBe(false);
    expect(vyA3Empty.counts.tax_calendar_band).toBe('no_data');

    // 7. Turning off finance app makes Vy read return no_data cleanly.
    await admin(async (c) => {
      await c.query(
        `UPDATE ludy_kernel.tenant
            SET apps_off = array_append(apps_off, 'finance'),
                apps_version = apps_version + 1
          WHERE org_id = $1`,
        [orgA],
      );
    });
    const vyDisabled = await app.query<VyRoutineDomainReadResult>(
      'kernel.vy.routine.domain_read',
      { domainRead: 'finance_tax_calendar_readiness', legalEntityId: entityA1 },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    expect(vyDisabled.counts.finance_app_disabled).toBe(true);
    expect(vyDisabled.counts.tax_calendar_band).toBe('no_data');
  });

  it('matches live VAT readiness blockerCount in dry-run and paginates >50 legal entities (#14075)', async () => {
    const ownerC = await upsertIdentity(appDb, {
      issuer: 'test',
      subject: `owner-c-${randomUUID()}`,
      email: `owner-c-${randomUUID().slice(0, 8)}@flows.test`,
      name: 'Owner C',
    });
    const orgC = (await createOrg(app, asUser(ownerC), 'Tax Parity Org')).orgId;
    const entityC1 = await admin(async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default = true LIMIT 1`,
        [orgC],
      );
      return rows[0]!.id;
    });

    await admin(async (c) => {
      await c.query(`UPDATE ludy_kernel.tenant SET vat_filing_period = 'month' WHERE org_id = $1`, [orgC]);
      await c.query(
        `INSERT INTO ludy_kernel.tax_profile (org_id, obligations, pit_filing_period, fiscal_year_end_month, updated_by, created_at)
         VALUES ($1, ARRAY[]::text[], NULL, 12, $2, now() - interval '6 months')`,
        [orgC, ownerC],
      );
    });

    // Pick the newest monthly VAT period whose adjusted statutory due date (20th, shifted off
    // weekends/holidays including Tet) is strictly inside [-89, +14] relative to todayIso.
    const prevMonth = addCalendarDays(`${todayIso.slice(0, 7)}-01`, -1).slice(0, 7);
    const twoMonthsAgo = addCalendarDays(`${prevMonth}-01`, -1).slice(0, 7);
    const prevMonthDue = onOrAfterWorkingDay(`${todayIso.slice(0, 7)}-20`);
    const maxDueIso = addCalendarDays(todayIso, 14);
    const vatPeriod = prevMonthDue <= maxDueIso ? prevMonth : twoMonthsAgo;
    const entryDate = `${vatPeriod}-15`;

    // Seed a 33311 VAT output journal line with no matching sales invoice -> vat_ledger_mismatch (blockerCount = 1).
    await admin(async (c) => {
      await c.query('BEGIN');
      const jeId = randomUUID();
      await c.query(
        `INSERT INTO ludy_finance.journal_entry
           (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
         VALUES ($1::uuid, $2::uuid, $3::date, 'VAT output mismatch seed', 'finance.journal_voucher', $4::uuid, $5::uuid)`,
        [orgC, jeId, entryDate, randomUUID(), entityC1],
      );
      await c.query(
        `INSERT INTO ludy_finance.journal_line
           (org_id, entry_id, line_no, account_code, debit, credit, legal_entity_id)
         VALUES
           ($1::uuid, $2::uuid, 1, '131', '1000000', '0', $3::uuid),
           ($1::uuid, $2::uuid, 2, '33311', '0', '1000000', $3::uuid)`,
        [orgC, jeId, entityC1],
      );
      await c.query('COMMIT');
    });

    const dryRun = await app.query<FlowDryRunResult>(
      'kernel.flow.dry_run',
      { triggerType: 'schedule', triggerEvent: 'finance.tax_deadline.approaching', legalEntityId: entityC1, limit: 10 },
      { orgId: orgC, actor: asUser(ownerC) },
    );
    const dryVat = dryRun.samples.find(
      (s) => s.summary.obligation === 'vat_return' && s.summary.period === vatPeriod,
    );
    expect(dryVat).toBeDefined();

    // Call live command with exact period filters just like fetchTaxDeadlineCandidateForDispatch.
    const liveCandidates = await worker.execute<
      Array<{
        obligation: string | null;
        period: string | null;
        blockerCount: number;
        readiness: string;
        blockedCount: number;
      }>
    >(
      'finance.flow.tax_deadline_candidates',
      {
        legalEntityId: entityC1,
        horizonDays: 14,
        limit: 10,
        includeReadiness: true,
        filterObligation: 'vat_return',
        filterPeriod: vatPeriod,
        filterDueDate: String(dryVat?.summary.dueDate ?? ''),
      },
      { orgId: orgC, actor: asSystem },
    );

    const liveVat = liveCandidates.find(
      (c) => c.obligation === 'vat_return' && c.period === vatPeriod,
    );
    expect(liveVat).toBeDefined();
    expect(dryVat?.summary.blockerCount).toBe(1);
    expect(dryVat?.summary.readiness).toBe('blocked');
    expect(dryVat?.summary.blockerCount).toBe(liveVat?.blockerCount);
    expect(dryVat?.summary.readiness).toBe(liveVat?.readiness);
    expect(dryVat?.summary.blockedCount).toBe(liveVat?.blockedCount);

    // Keyset pagination past 50 legal entities on (is_default DESC, id ASC).
    const extraIds: string[] = [];
    for (let i = 0; i < 52; i += 1) {
      extraIds.push(randomUUID());
    }
    extraIds.sort();
    const lastEntityId = extraIds[extraIds.length - 1]!;
    await admin(async (c) => {
      for (let i = 0; i < extraIds.length; i += 1) {
        await c.query(
          `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, is_default, created_by)
           VALUES ($1, $2, $3, 'branch', false, $4)`,
          [orgC, extraIds[i], `Branch ${i + 1}`, ownerC],
        );
      }
    });
    const approachingDate = addCalendarDays(todayIso, -7);
    await seedFctAssessment({
      orgId: orgC,
      legalEntityId: lastEntityId,
      invoiceDate: approachingDate,
      period: approachingDate.slice(0, 7),
      createdBy: ownerC,
      taxCode: 'FOREIGN-TAX-52',
    });

    const pagedCandidates = await worker.execute<Array<{ legalEntityId: string; obligation: string | null }>>(
      'finance.flow.tax_deadline_candidates',
      { legalEntityIds: extraIds, horizonDays: 14, limit: 10, includeReadiness: false },
      { orgId: orgC, actor: asSystem },
    );
    expect(
      pagedCandidates.some((c) => c.legalEntityId === lastEntityId && c.obligation === 'fct_withholding'),
    ).toBe(true);
  });
});
