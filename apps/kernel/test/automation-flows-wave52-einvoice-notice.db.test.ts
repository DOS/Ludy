// SPDX-License-Identifier: AGPL-3.0-only
// DB integration tests for Ludy Flows Wave 52-5 (#14436):
//   - Scheduled trigger finance.einvoice_notice.pending_followup and starter template
//     einvoice_notice_pending_review (49 -> 50 templates)
//   - Reuses ludy_finance.einvoice_notice (einvoice_notice_entity_idx / einvoice_notice_mail_idx)
//     via read-only finance.flow.einvoice_notice_pending_eval query
//   - VN-only gating: global localization_pack orgs return [], emit zero schedule candidates,
//     and block direct dispatch
//   - Zero nested R0 audit_event writes from finance.flow.einvoice_notice_pending_eval (#14104)
//   - Strictly returns non-PII aggregate counts by aging bucket, error field, and todo state
//     (zero correct_text, party names, invoice numbers, mail IDs, or draft/notice/user UUIDs
//     in outbound LLM context)
//   - Excludes completed (sent + filed) rows and brand-new day-0 rows from bucket triggers
//   - Evaluates flow.conditions per bucket before burning dedup keys (#14219 pattern)
//   - Applies excludeRunKeys before limit and escalates
//     pending_d8_plus -> pending_d4_7 -> pending_d1_3
//   - Rejects stale preferredBucket on dispatch (never runs under a mismatched bucket dedup key)
//   - AI-off deterministic fallback creates R1 review task + link-only kernel.flow_notice
//     with zero auto-send, zero auto-filing (zero mail_message/JE writes, zero notice mutations),
//     and fallbackTainted parity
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
  type FlowView,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  compactEinvoiceNoticePendingRunKey,
  financeCommands,
  financeQueries,
  type FlowEinvoiceNoticePendingCandidate,
} from '@ludy/mod-finance';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Ludy Flows Wave 52-5 finance.einvoice_notice.pending_followup (#14436)', () => {
  const dbName = `ludy_test_flows_w52_einvnotice_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let app: Runtime;
  let worker: Runtime;
  let orgA = '';
  let orgB = '';
  let orgGlobal = '';
  let orgMany = '';
  let ownerA = '';
  let ownerB = '';
  let ownerGlobal = '';
  let ownerMany = '';
  let entityA1 = '';
  let entityA2 = '';
  let entityB1 = '';
  let entityGlobal = '';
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
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }

  async function seedIssuedDraft(opts: {
    orgId: string;
    legalEntityId: string;
    createdBy: string;
    currency?: string;
    buyerName?: string;
    issuedNumber?: string;
  }): Promise<string> {
    const draftId = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        // einvoice_draft_guard() rejects non-draft inserts even for superuser.
        await c.query("SET LOCAL session_replication_role = 'replica'");
        await c.query(
          `INSERT INTO ludy_finance.einvoice_draft (
             org_id, id, legal_entity_id, state, invoice_date, currency, buyer_kind,
             buyer_name, buyer_tax_code, subtotal, vat_amount, total, provider_ref, issued_number,
             issued_at, submitted_at, created_by
           ) VALUES (
             $1, $2, $3, 'issued', CURRENT_DATE, $4, 'business',
             $5, '0319999888', 1000000, 100000, 1100000, $6, $7,
             pg_catalog.now(), pg_catalog.now(), $8
           )`,
          [
            opts.orgId,
            draftId,
            opts.legalEntityId,
            opts.currency ?? 'VND',
            opts.buyerName ?? 'SECRET BUYER CORP W52',
            `PROV-${draftId.slice(0, 8)}`,
            opts.issuedNumber ?? '0000888',
            opts.createdBy,
          ],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    return draftId;
  }

  async function seedMailMessage(orgId: string): Promise<string> {
    const mailId = randomUUID();
    const toHash = createHash('sha256').update(`buyer-${mailId}@secret.test`).digest('hex');
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_kernel.mail_message (
           org_id, id, stream, source, template_key, to_hash, message_id_header
         ) VALUES (
           $1, $2, 'transactional', 'finance.einvoice_notice', 'finance.einvoice_notice', $3, $4
         )`,
        [orgId, mailId, toHash, `<notice-${mailId}@ludy.test>`],
      );
    });
    return mailId;
  }

  async function seedEinvoiceNotice(opts: {
    orgId: string;
    legalEntityId: string;
    draftId: string;
    field: 'buyer_name' | 'buyer_address' | 'amount_in_words';
    correctText?: string;
    buyerNoticeState?: 'todo' | 'sent';
    formState?: 'todo' | 'filed';
    buyerNoticeMailId?: string | null;
    daysAgo?: number;
    createdBy: string;
  }): Promise<string> {
    const noticeId = randomUUID();
    const daysAgo = opts.daysAgo ?? 0;
    const buyerState = opts.buyerNoticeState ?? 'todo';
    const formState = opts.formState ?? 'todo';
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query("SET LOCAL session_replication_role = 'replica'");
        await c.query(
          `INSERT INTO ludy_finance.einvoice_notice (
             org_id, id, legal_entity_id, draft_id, field, correct_text,
             buyer_notice_state, buyer_notified_at, buyer_notice_mail_id,
             form_state, form_filed_at, created_by, created_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, ${buyerState === 'sent' ? 'pg_catalog.now()' : 'NULL'}, $8,
             $9, ${formState === 'filed' ? 'pg_catalog.now()' : 'NULL'}, $10,
             ((pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - ($11::int))::timestamp AT TIME ZONE 'Asia/Ho_Chi_Minh' + interval '10 hours'
           )`,
          [
            opts.orgId,
            noticeId,
            opts.legalEntityId,
            opts.draftId,
            opts.field,
            opts.correctText ?? 'CANARY_CORRECT_TEXT_W52',
            buyerState,
            opts.buyerNoticeMailId ?? null,
            formState,
            opts.createdBy,
            daysAgo,
          ],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    return noticeId;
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
      issuer: 'flows-w52-einvnotice-test',
      subject: randomUUID(),
      email: 'einvnotice-owner-a@example.com',
      name: 'Owner A',
    });
    ownerB = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w52-einvnotice-test',
      subject: randomUUID(),
      email: 'einvnotice-owner-b@example.com',
      name: 'Owner B',
    });
    ownerGlobal = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w52-einvnotice-test',
      subject: randomUUID(),
      email: 'einvnotice-owner-global@example.com',
      name: 'Owner Global',
    });
    ownerMany = await upsertIdentity(appBuilt.db, {
      issuer: 'flows-w52-einvnotice-test',
      subject: randomUUID(),
      email: 'einvnotice-owner-many@example.com',
      name: 'Owner Many',
    });

    orgA = (await createOrg(app, asUser(ownerA), 'EInvoice Notice Org A')).orgId;
    orgB = (await createOrg(app, asUser(ownerB), 'EInvoice Notice Org B')).orgId;
    orgGlobal = (await createOrg(app, asUser(ownerGlobal), 'EInvoice Notice Global Org')).orgId;
    orgMany = (await createOrg(app, asUser(ownerMany), 'EInvoice Notice Many Entities Org')).orgId;

    await admin(async (c) => {
      const vnNow = await c.query<{ today: string }>(
        `SELECT pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS today`,
      );
      todayIso = vnNow.rows[0]!.today;
      periodYm = todayIso.slice(0, 7);

      await c.query(
        `UPDATE ludy_kernel.tenant
         SET localization_pack = 'global', country_code = 'US', base_currency = 'USD'
         WHERE org_id = $1`,
        [orgGlobal],
      );

      entityA1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgA],
        )
      ).rows[0]!.id;
      entityA2 = randomUUID();
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
         VALUES ($1, $2, 'EInvoice Notice Branch 2', 'branch', $3)`,
        [orgA, entityA2, ownerA],
      );
      entityB1 = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgB],
        )
      ).rows[0]!.id;
      entityGlobal = (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [orgGlobal],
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

  it('registers finance.einvoice_notice.pending_followup, gates global orgs, enforces zero R0 audit writes, zero PII, AI-off fallback, zero auto-send/filing, escalation, per-bucket conditions, and keyset pagination past 50', async () => {
    expect(FLOW_SCHEDULE_TRIGGER_EVENTS).toContain('finance.einvoice_notice.pending_followup');

    // 1. Non-system actor forbidden; cross-org entity rejected.
    await expect(
      worker.query(
        'finance.flow.einvoice_notice_pending_eval',
        { legalEntityId: entityA1 },
        { orgId: orgA, actor: asUser(ownerA) },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    await expect(
      worker.query(
        'finance.flow.einvoice_notice_pending_eval',
        { legalEntityId: entityB1 },
        { orgId: orgA, actor: asSystem },
      ),
    ).rejects.toMatchObject({ code: 'LEGAL_ENTITY_NOT_ALLOWED' });

    // 2. VN-only gating: global localization_pack org returns [] even with aged pending notice.
    const globalDraftId = await seedIssuedDraft({
      orgId: orgGlobal,
      legalEntityId: entityGlobal,
      createdBy: ownerGlobal,
      currency: 'USD',
      buyerName: 'Global Buyer LLC',
      issuedNumber: '0000901',
    });
    await seedEinvoiceNotice({
      orgId: orgGlobal,
      legalEntityId: entityGlobal,
      draftId: globalDraftId,
      field: 'buyer_name',
      correctText: 'Global Corrected Name Should Not Appear',
      buyerNoticeState: 'todo',
      formState: 'todo',
      daysAgo: 10,
      createdBy: ownerGlobal,
    });
    const globalEval = await worker.query<FlowEinvoiceNoticePendingCandidate[]>(
      'finance.flow.einvoice_notice_pending_eval',
      { legalEntityId: entityGlobal },
      { orgId: orgGlobal, actor: asSystem },
    );
    expect(globalEval).toEqual([]);

    const globalFlow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      {
        templateKey: 'einvoice_notice_pending_review',
        enable: true,
        legalEntityId: entityGlobal,
      },
      { orgId: orgGlobal, actor: asUser(ownerGlobal) },
    );
    const globalSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: globalFlow.id, limit: 10 },
      { orgId: orgGlobal, actor: asSystem },
    );
    expect(globalSweep.candidates).toEqual([]);

    const globalDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: globalFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.einvoice_notice.pending_followup',
        idempotencyKey: `sched:${globalFlow.id}:einvnotice:global-blocked`,
        rawPayload: {
          legalEntityId: entityGlobal,
          asOfDate: todayIso,
          period: periodYm,
          bucket: 'pending_d8_plus',
        },
      },
      { orgId: orgGlobal, actor: asSystem },
    );
    expect(globalDispatch.status).toBe('blocked');
    expect(globalDispatch.reasonCode).toBe('RECORD_UNREADABLE');

    // 3. Non-triggering rows on entityA2: completed (sent + filed) and brand-new day-0 notice.
    const draftA2 = await seedIssuedDraft({
      orgId: orgA,
      legalEntityId: entityA2,
      createdBy: ownerA,
      issuedNumber: '0000102',
    });
    await seedEinvoiceNotice({
      orgId: orgA,
      legalEntityId: entityA2,
      draftId: draftA2,
      field: 'buyer_name',
      buyerNoticeState: 'sent',
      formState: 'filed',
      daysAgo: 15,
      createdBy: ownerA,
    });
    await seedEinvoiceNotice({
      orgId: orgA,
      legalEntityId: entityA2,
      draftId: draftA2,
      field: 'buyer_address',
      buyerNoticeState: 'todo',
      formState: 'todo',
      daysAgo: 0,
      createdBy: ownerA,
    });

    const evalA2 = await worker.query<FlowEinvoiceNoticePendingCandidate[]>(
      'finance.flow.einvoice_notice_pending_eval',
      { legalEntityId: entityA2 },
      { orgId: orgA, actor: asSystem },
    );
    expect(evalA2).toEqual([]);

    // 4. Active pending rows on entityA1 covering all 3 buckets, all 3 fields, and mail-linked state.
    const draftA1 = await seedIssuedDraft({
      orgId: orgA,
      legalEntityId: entityA1,
      createdBy: ownerA,
      buyerName: 'Secret Buyer Alpha JSC',
      issuedNumber: '0000777',
    });
    const mailLinkedId = await seedMailMessage(orgA);
    const nD1to3 = await seedEinvoiceNotice({
      orgId: orgA,
      legalEntityId: entityA1,
      draftId: draftA1,
      field: 'buyer_name',
      correctText: 'Corrected Buyer Name Secret 111',
      buyerNoticeState: 'todo',
      formState: 'todo',
      daysAgo: 2,
      createdBy: ownerA,
    });
    const nD4to7 = await seedEinvoiceNotice({
      orgId: orgA,
      legalEntityId: entityA1,
      draftId: draftA1,
      field: 'buyer_address',
      correctText: '99 Secret Street District 1 HCMC',
      buyerNoticeState: 'todo',
      buyerNoticeMailId: mailLinkedId,
      formState: 'filed',
      daysAgo: 5,
      createdBy: ownerA,
    });
    const nD8Plus = await seedEinvoiceNotice({
      orgId: orgA,
      legalEntityId: entityA1,
      draftId: draftA1,
      field: 'amount_in_words',
      correctText: 'Mot trieu mot tram nghin dong secret',
      buyerNoticeState: 'sent',
      formState: 'todo',
      daysAgo: 10,
      createdBy: ownerA,
    });
    // Completed row aged 12d must be ignored.
    await seedEinvoiceNotice({
      orgId: orgA,
      legalEntityId: entityA1,
      draftId: draftA1,
      field: 'buyer_name',
      correctText: 'Completed Row Should Never Count',
      buyerNoticeState: 'sent',
      formState: 'filed',
      daysAgo: 12,
      createdBy: ownerA,
    });
    // Fresh day-0 row counts in pendingTotalCount and field/state counts but does not create a bucket alone.
    await seedEinvoiceNotice({
      orgId: orgA,
      legalEntityId: entityA1,
      draftId: draftA1,
      field: 'buyer_name',
      correctText: 'Fresh Day 0 Secret Text',
      buyerNoticeState: 'todo',
      formState: 'todo',
      daysAgo: 0,
      createdBy: ownerA,
    });

    const auditCountBefore = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );

    const evalA1 = await worker.query<FlowEinvoiceNoticePendingCandidate[]>(
      'finance.flow.einvoice_notice_pending_eval',
      { legalEntityId: entityA1 },
      { orgId: orgA, actor: asSystem },
    );

    const auditCountAfter = await admin(async (c) =>
      Number(
        (
          await c.query<{ cnt: string }>(
            `SELECT count(*)::text AS cnt FROM ludy_kernel.audit_event WHERE org_id = $1`,
            [orgA],
          )
        ).rows[0]!.cnt,
      ),
    );
    expect(auditCountAfter).toBe(auditCountBefore);

    expect(evalA1).toHaveLength(1);
    const c0 = evalA1[0]!;
    expect(c0.legalEntityId).toBe(entityA1);
    expect(c0.hasData).toBe(true);
    expect(c0.status).toBe('active');
    expect(c0.bucket).toBe('pending_d8_plus');
    expect(c0.matchingBuckets).toEqual(['pending_d8_plus', 'pending_d4_7', 'pending_d1_3']);
    expect(c0.bucketNoticeCount).toBe(1);
    expect(c0.pendingTotalCount).toBe(4);
    expect(c0.buyerNoticeTodoCount).toBe(3);
    expect(c0.buyerNoticeMailLinkedCount).toBe(1);
    expect(c0.formTodoCount).toBe(3);
    expect(c0.bothTodoCount).toBe(2);
    expect(c0.fieldBuyerNameCount).toBe(2);
    expect(c0.fieldBuyerAddressCount).toBe(1);
    expect(c0.fieldAmountInWordsCount).toBe(1);
    expect(c0.bucketD1to3Count).toBe(1);
    expect(c0.bucketD4to7Count).toBe(1);
    expect(c0.bucketD8PlusCount).toBe(1);
    expect(c0.maxDaysPending).toBe(10);
    expect(c0.runKey).toBe(compactEinvoiceNoticePendingRunKey(entityA1, 'pending_d8_plus', periodYm));

    const evalJson = JSON.stringify(evalA1);
    for (const secret of [
      draftA1,
      mailLinkedId,
      nD1to3,
      nD4to7,
      nD8Plus,
      'Secret Buyer Alpha JSC',
      '0319999888',
      '0000777',
      'Corrected Buyer Name Secret 111',
      '99 Secret Street District 1 HCMC',
      'Mot trieu mot tram nghin dong secret',
      'Completed Row Should Never Count',
      'Fresh Day 0 Secret Text',
    ]) {
      expect(evalJson).not.toContain(secret);
    }

    // 5. Install zero-setup einvoice_notice_pending_review template.
    const installed = await app.execute<FlowView>(
      'kernel.flow.install_template',
      {
        templateKey: 'einvoice_notice_pending_review',
        enable: false,
        legalEntityId: entityA1,
      },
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
    const noticeStateBefore = await admin(async (c) =>
      (
        await c.query<{ id: string; buyer_notice_state: string; form_state: string }>(
          `SELECT id, buyer_notice_state, form_state
           FROM ludy_finance.einvoice_notice
           WHERE org_id = $1 AND legal_entity_id = $2
           ORDER BY id`,
          [orgA, entityA1],
        )
      ).rows,
    );

    // 6. Schedule sweep emits highest-urgency bucket (pending_d8_plus).
    const sweep1 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep1.candidates).toHaveLength(1);
    const cand1 = sweep1.candidates[0]!;
    expect(cand1.idempotencyKey).toContain(':einvnotice:');
    expect(cand1.idempotencyKey).toContain(`:pending_d8_plus:${periodYm}`);
    expect(cand1.idempotencyKey.length).toBeLessThanOrEqual(160);
    expect(cand1.rawPayload).toEqual({
      legalEntityId: entityA1,
      asOfDate: todayIso,
      period: periodYm,
      bucket: 'pending_d8_plus',
    });

    // 7. Deferred dispatch -> ai_preflight strict allowlist (zero UUIDs, zero runKey, zero PII, fallbackTainted false).
    const deferred = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: cand1.triggerEventId,
        triggerEventType: 'finance.einvoice_notice.pending_followup',
        idempotencyKey: cand1.idempotencyKey,
        rawPayload: {
          ...cand1.rawPayload,
          correctText: 'SPOOFED_CORRECT_TEXT',
          partyName: 'SPOOFED_PARTY',
          invoiceNumber: 'SPOOFED_INVOICE_999',
          pendingTotalCount: 999,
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
          ...cand1.rawPayload,
          correct_text: 'SPOOFED_PREFLIGHT_TEXT',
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
    expect(Object.keys(facts)).not.toContain('einvoiceNotice.legalEntityId');
    expect(Object.keys(facts)).not.toContain('einvoiceNotice.runKey');
    expect(facts['einvoiceNotice.bucket']).toBe('pending_d8_plus');
    expect(facts['einvoiceNotice.pendingTotalCount']).toBe(4);
    expect(facts['einvoiceNotice.buyerNoticeTodoCount']).toBe(3);
    expect(facts['einvoiceNotice.buyerNoticeMailLinkedCount']).toBe(1);
    expect(facts['einvoiceNotice.formTodoCount']).toBe(3);
    expect(facts['einvoiceNotice.fieldBuyerNameCount']).toBe(2);
    expect(facts['einvoiceNotice.fieldBuyerAddressCount']).toBe(1);
    expect(facts['einvoiceNotice.fieldAmountInWordsCount']).toBe(1);

    const preflightJson = JSON.stringify(preflight.request);
    for (const secret of [
      entityA1,
      draftA1,
      mailLinkedId,
      nD1to3,
      nD4to7,
      nD8Plus,
      c0.runKey,
      'Secret Buyer Alpha JSC',
      '0000777',
      'Corrected Buyer Name Secret 111',
      '99 Secret Street District 1 HCMC',
      'Mot trieu mot tram nghin dong secret',
      'SPOOFED_CORRECT_TEXT',
      'SPOOFED_PARTY',
      'SPOOFED_INVOICE_999',
      'SPOOFED_PREFLIGHT_TEXT',
      '999',
    ]) {
      expect(preflightJson).not.toContain(secret);
    }
    expect(preflight.request.fallbackText).toContain('Tồn 8+ ngày');
    expect(preflight.request.fallbackText).toContain('4 tổng đang chờ');

    // 8. Non-deferred dispatch with AI unavailable -> deterministic fallback creates R1 task + link-only notice,
    // zero mail, zero JE, zero mutation on einvoice_notice.
    const completed = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.einvoice_notice.pending_followup',
        rawPayload: cand1.rawPayload,
        idempotencyKey: `sched:${flow.id}:einvnotice:ai-off-fallback-${periodYm}`,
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
    expect(tasks[0]!.title).toContain('Tồn 8+ ngày');
    expect(tasks[0]!.description).toContain('không tự động gửi email');

    const notices = await admin(async (c) =>
      (
        await c.query<{ kind: string; detail: Record<string, unknown> }>(
          `SELECT kind, detail FROM ludy_kernel.notification WHERE org_id = $1 AND kind = 'kernel.flow_notice'`,
          [orgA],
        )
      ).rows,
    );
    expect(notices.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(notices)).not.toContain('Corrected Buyer Name Secret 111');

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
    const noticeStateAfter = await admin(async (c) =>
      (
        await c.query<{ id: string; buyer_notice_state: string; form_state: string }>(
          `SELECT id, buyer_notice_state, form_state
           FROM ludy_finance.einvoice_notice
           WHERE org_id = $1 AND legal_entity_id = $2
           ORDER BY id`,
          [orgA, entityA1],
        )
      ).rows,
    );
    expect(mailCountAfter).toBe(mailCountBefore);
    expect(jeCountAfter).toBe(jeCountBefore);
    expect(noticeStateAfter).toEqual(noticeStateBefore);

    // 9. Escalation order: after pending_d8_plus has run, next sweep returns pending_d4_7, then pending_d1_3, then empty.
    const sweep2 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep2.candidates).toHaveLength(1);
    expect(sweep2.candidates[0]!.idempotencyKey).toContain(`:pending_d4_7:${periodYm}`);

    const d4to7Run = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: sweep2.candidates[0]!.triggerEventId,
        triggerEventType: 'finance.einvoice_notice.pending_followup',
        idempotencyKey: sweep2.candidates[0]!.idempotencyKey,
        rawPayload: sweep2.candidates[0]!.rawPayload,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(d4to7Run.status).toBe('succeeded');

    const sweep3 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep3.candidates).toHaveLength(1);
    expect(sweep3.candidates[0]!.idempotencyKey).toContain(`:pending_d1_3:${periodYm}`);

    const d1to3Run = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flow.id,
        triggerEventId: sweep3.candidates[0]!.triggerEventId,
        triggerEventType: 'finance.einvoice_notice.pending_followup',
        idempotencyKey: sweep3.candidates[0]!.idempotencyKey,
        rawPayload: sweep3.candidates[0]!.rawPayload,
      },
      { orgId: orgA, actor: asSystem },
    );
    expect(d1to3Run.status).toBe('succeeded');

    const sweep4 = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(sweep4.candidates).toEqual([]);

    // 10. Stale preferredBucket pinning: requesting a bucket with 0 active rows returns [].
    const staleOrg = (await createOrg(app, asUser(ownerA), 'EInvoice Notice Stale Bucket Org')).orgId;
    const staleEntity = await admin(async (c) =>
      (
        await c.query<{ id: string }>(
          'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
          [staleOrg],
        )
      ).rows[0]!.id,
    );
    const staleDraft = await seedIssuedDraft({
      orgId: staleOrg,
      legalEntityId: staleEntity,
      createdBy: ownerA,
    });
    await seedEinvoiceNotice({
      orgId: staleOrg,
      legalEntityId: staleEntity,
      draftId: staleDraft,
      field: 'amount_in_words',
      daysAgo: 10,
      createdBy: ownerA,
    });
    const staleEval = await worker.query<FlowEinvoiceNoticePendingCandidate[]>(
      'finance.flow.einvoice_notice_pending_eval',
      { legalEntityId: staleEntity, preferredBucket: 'pending_d1_3' },
      { orgId: staleOrg, actor: asSystem },
    );
    expect(staleEval).toEqual([]);

    const staleFlow = await app.execute<FlowView>(
      'kernel.flow.install_template',
      {
        templateKey: 'einvoice_notice_pending_review',
        enable: true,
        legalEntityId: staleEntity,
      },
      { orgId: staleOrg, actor: asUser(ownerA) },
    );
    const staleDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: staleFlow.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.einvoice_notice.pending_followup',
        idempotencyKey: `sched:${staleFlow.id}:einvnotice:stale-bucket`,
        rawPayload: {
          legalEntityId: staleEntity,
          asOfDate: todayIso,
          period: periodYm,
          bucket: 'pending_d1_3',
        },
      },
      { orgId: staleOrg, actor: asSystem },
    );
    expect(staleDispatch.status).toBe('blocked');
    expect(staleDispatch.reasonCode).toBe('RECORD_UNREADABLE');

    // 11. Per-bucket condition evaluation: archive step 5 copy first so install_template succeeds
    // (assertTemplateNotAlreadyInstalled rejects duplicate active copies in the same org).
    await app.execute(
      'kernel.flow.archive',
      { flowId: flow.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const condFlowInstalled = await app.execute<FlowView>(
      'kernel.flow.install_template',
      {
        templateKey: 'einvoice_notice_pending_review',
        enable: false,
        legalEntityId: entityA1,
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    await app.execute(
      'kernel.flow.update',
      {
        flowId: condFlowInstalled.id,
        conditions: {
          combinator: 'and',
          rules: [
            {
              kind: 'rule',
              field: 'einvoiceNotice.bucket',
              op: 'eq',
              value: 'pending_d4_7',
            },
          ],
        },
      },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const condFlow = await app.execute<FlowView>(
      'kernel.flow.enable',
      { flowId: condFlowInstalled.id },
      { orgId: orgA, actor: asUser(ownerA) },
    );
    const condSweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: condFlow.id, limit: 10 },
      { orgId: orgA, actor: asSystem },
    );
    expect(condSweep.candidates).toHaveLength(1);
    expect(condSweep.candidates[0]!.idempotencyKey).toContain(`:pending_d4_7:${periodYm}`);
    const condRuns = await admin(async (c) =>
      (
        await c.query<{ idempotency_key: string }>(
          `SELECT idempotency_key FROM ludy_kernel.automation_flow_run WHERE org_id = $1 AND flow_id = $2`,
          [orgA, condFlow.id],
        )
      ).rows,
    );
    expect(condRuns).toEqual([]);

    // 12. Cross-org dispatch isolation: orgB cannot dispatch entityA1.
    const flowB = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'einvoice_notice_pending_review', enable: true },
      { orgId: orgB, actor: asUser(ownerB) },
    );
    const crossDispatch = await worker.execute<FlowDispatchResult>(
      'kernel.flow.dispatch',
      {
        flowId: flowB.id,
        triggerEventId: randomUUID(),
        triggerEventType: 'finance.einvoice_notice.pending_followup',
        idempotencyKey: `sched:${flowB.id}:einvnotice:cross-org`,
        rawPayload: {
          legalEntityId: entityA1,
          asOfDate: todayIso,
          period: periodYm,
          bucket: 'pending_d8_plus',
        },
      },
      { orgId: orgB, actor: asSystem },
    );
    expect(crossDispatch.status).toBe('blocked');
    expect(crossDispatch.reasonCode).toBe('RECORD_UNREADABLE');

    // 13. Multi-entity SQL EXISTS pre-filter + keyset pagination finds active entity #55 past 50.
    let entity55 = '';
    await admin(async (c) => {
      for (let i = 1; i <= 54; i += 1) {
        const eid = randomUUID();
        await c.query(
          `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by)
           VALUES ($1, $2, $3, 'branch', $4)`,
          [orgMany, eid, `Empty Branch ${String(i).padStart(2, '0')}`, ownerMany],
        );
        if (i === 54) entity55 = eid;
      }
    });
    const draft55 = await seedIssuedDraft({
      orgId: orgMany,
      legalEntityId: entity55,
      createdBy: ownerMany,
    });
    await seedEinvoiceNotice({
      orgId: orgMany,
      legalEntityId: entity55,
      draftId: draft55,
      field: 'buyer_address',
      daysAgo: 9,
      createdBy: ownerMany,
    });
    const flowMany = await app.execute<FlowView>(
      'kernel.flow.install_template',
      { templateKey: 'einvoice_notice_pending_review', enable: true },
      { orgId: orgMany, actor: asUser(ownerMany) },
    );
    const manySweep = await worker.execute<FlowScheduleCandidatesResult>(
      'kernel.flow.schedule_candidates',
      { flowId: flowMany.id, limit: 5 },
      { orgId: orgMany, actor: asSystem },
    );
    expect(manySweep.candidates).toHaveLength(1);
    expect(manySweep.candidates[0]!.rawPayload.legalEntityId).toBe(entity55);
  });
});
