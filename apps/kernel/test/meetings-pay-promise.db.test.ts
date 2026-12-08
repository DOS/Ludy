// SPDX-License-Identifier: AGPL-3.0-only
// Promise-to-pay pause proposal (#6098 step 1) on PostgreSQL 17:
// - `meetings.pay_promise.check` is strictly recorder-only (non-reader/other-org -> MEETING_NOT_FOUND; reader/non-recorder
//   on org meeting/viewer/system -> FORBIDDEN), reads ONLY published decisions and published action items (never draft,
//   summary, or transcript), chunks linked parties > MEETING_FACTS_CONTACTS_MAX (3) across finance.party.invoice_summary
//   without exposing amounts, collapses duplicate parties to their kept party, handles partial legal-entity scope and
//   Finance-disabled deployments cleanly, and audits meetingId only with zero text/names/amounts.
// - Explicit confirmation through existing `finance.customer_collection.set` ({ partyId, pausedUntil }) sets pausedUntil
//   while preserving custom termsDays.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { zonedDate, type PayPromiseCheckOutput } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { addDays, financeCommands, financeQueries } from '@ludy/mod-finance';
import { meetingsCommands, meetingsQueries, setSummaryEnabled } from '@ludy/mod-meetings';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { meetingVyStatusOf, runMeetingPayPromise, type MeetingSummaryDeps } from '../src/member-vy-ports.ts';
import { expectVyStatusReasons } from './meetings-vy-status-matrix.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const VN = 'Asia/Ho_Chi_Minh';

suite('promise-to-pay pause proposal (#6098 step 1)', () => {
  const dbName = `ludy_test_pay_promise_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let db!: Db;
  let runtime!: Runtime;
  let noFinanceRuntime!: Runtime;
  let orgId = '';
  let otherOrgId = '';
  let entityId = '';
  let branchId = '';
  const users: Record<string, string> = {};

  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const refuses = (p: Promise<unknown>) => p.then(() => null, (err: unknown) => (err as { code?: string }).code ?? 'ERR');

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    admin((c) => c.query<R>(text, params));

  async function createParty(name: string, duplicateOf: string | null = null, targetOrg = orgId): Promise<string> {
    const { rows } = await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_kernel.party (org_id, name, kind, duplicate_of) VALUES ($1, $2, 'organization', $3) RETURNING id`,
      [targetOrg, name, duplicateOf],
    );
    return rows[0]!.id;
  }

  async function overdueSale(partyId: string, invoiceNo: string, total = '2000000'): Promise<void> {
    const today = zonedDate(VN, Date.now());
    const date = addDays(today, -60);
    await admin(async (c) => {
      const doc = randomUUID();
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
           VALUES ($1, $2, $3, 'C26TAA', $4, $5, 'VND', $6, 0, $6, 'sale', $7)`,
          [orgId, doc, partyId, invoiceNo, date, total, entityId],
        );
        const entry = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, $3, $4, 'finance.purchase_document', $5, $6)`,
          [orgId, entry, date, `HĐ bán ${invoiceNo}`, doc, entityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, '131', $3, 0, $4, $5), ($1, $2, 2, '511', 0, $3, NULL, $5)`,
          [orgId, entry, total, partyId, entityId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
  }

  async function seedMeeting(
    recorderKey: string,
    readers: string[],
    opts: { visibility?: 'attendees' | 'org'; targetOrg?: string } = {},
  ): Promise<string> {
    const id = randomUUID();
    const targetOrg = opts.targetOrg ?? orgId;
    const visibility = opts.visibility ?? 'attendees';
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, 'Họp công nợ khách hàng', 'vi', now(), now() + interval '30 minutes', 1800, $3, $4, 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
      [targetOrg, id, users[recorderKey], visibility],
    );
    for (const who of readers) {
      await sqlAdmin(
        'INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)',
        [targetOrg, randomUUID(), id, users[who]],
      );
    }
    return id;
  }

  async function linkParty(meetingId: string, partyId: string, createdByKey = 'rec'): Promise<void> {
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_link (org_id, id, meeting_id, party_id, created_by) VALUES ($1, $2, $3, $4, $5)`,
      [orgId, randomUUID(), meetingId, partyId, users[createdByKey]],
    );
  }

  async function addResult(
    meetingId: string,
    opts: { stage: 'draft' | 'published'; summary?: string; decisions: string[] },
  ): Promise<void> {
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting_result (org_id, id, meeting_id, stage, feature, summary, decisions, tainted)
       VALUES ($1, $2, $3, $4, 'manual', $5, $6::jsonb, false)`,
      [orgId, randomUUID(), meetingId, opts.stage, opts.summary ?? '-', JSON.stringify(opts.decisions)],
    );
  }

  async function addActionItem(
    meetingId: string,
    title: string,
    opts: { stage?: 'draft' | 'published'; status?: 'suggested' | 'accepted'; whenDrafted?: string } = {},
  ): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, when_drafted, stage, status, tainted, transcript_seconds)
       VALUES ($1, $2, $3, $4, 'Khách', $5, $6, $7, false, 15)`,
      [orgId, id, meetingId, title, opts.whenDrafted ?? '', opts.stage ?? 'published', opts.status ?? 'suggested'],
    );
    return id;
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw' });

    const login = new URL(adminUrl);
    login.username = 'ludy_app';
    login.password = 'test-app-pw';
    const pool = createPool({ connectionString: login.toString(), max: 4 });
    pools.push(pool);
    db = createDb(pool);

    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...financeCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...financeQueries, ...meetingsQueries],
    });
    noFinanceRuntime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    });

    for (const key of ['owner', 'admin', 'rec', 'reader', 'other', 'branchMember', 'viewer', 'outsider']) {
      users[key] = await upsertIdentity(db, {
        issuer: 'pay-promise',
        subject: key,
        email: `${key}@pay-promise.test`,
        name: key,
      });
    }

    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Hẹn Trả')).orgId;
    otherOrgId = (await createOrg(runtime, asUser('outsider'), 'Công ty Khác')).orgId;

    const { rows: entities } = await sqlAdmin<{ id: string }>(
      'SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default',
      [orgId],
    );
    entityId = entities[0]!.id;
    const { rows: branches } = await sqlAdmin<{ id: string }>(
      "INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh', 'branch', $2) RETURNING id",
      [orgId, users.owner],
    );
    branchId = branches[0]!.id;

    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'member'), ($1, $7, 'viewer')`,
      [orgId, users.admin, users.rec, users.reader, users.other, users.branchMember, users.viewer],
    );
    await sqlAdmin(
      "INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)",
      [orgId, users.branchMember, branchId, users.owner],
    );
  }, 300_000);

  afterAll(async () => {
    setSummaryEnabled(false);
    for (const pool of pools) await pool.end();
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  const queryCheck = (who: string, meetingId: string, rt = runtime) =>
    rt.query<PayPromiseCheckOutput>('meetings.pay_promise.check', { meetingId }, { actor: asUser(who), orgId });

  it('proposes pause from published decision, enforces recorder-only/tenancy/audit, and preserves custom termsDays on click', async () => {
    const today = zonedDate(VN, Date.now());
    const promiseDay = addDays(today, 10);
    const earlierPauseDay = addDays(today, 3);
    const keptParty = await createParty('Công ty Hoa Mai');
    const dupParty = await createParty('Công ty Hoa Mai (trùng)', keptParty);
    await overdueSale(keptParty, 'HD-101', '3500000');

    // Give the customer custom payment terms and an earlier pause before promiseDay.
    await runtime.execute(
      'finance.customer_collection.set',
      { partyId: keptParty, termsDays: 45, pausedUntil: earlierPauseDay },
      { actor: asUser('rec'), orgId },
    );

    const m = await seedMeeting('rec', ['reader']);
    await linkParty(m, dupParty);
    await linkParty(m, keptParty);
    const decisionLine = `Khách hẹn thanh toán vào ${promiseDay}`;
    await addResult(m, { stage: 'published', decisions: [decisionLine] });

    const out = await queryCheck('rec', m);
    expect(out).toEqual({
      meetingId: m,
      parties: [{ partyId: keptParty, name: 'Công ty Hoa Mai', pausedUntil: earlierPauseDay }],
      proposal: {
        promisedOn: promiseDay,
        citedLine: decisionLine,
        sourceKind: 'decision',
        sourceIndex: 0,
        itemId: null,
      },
    });

    // Attendees-only meeting: reader & viewer read the row and get FORBIDDEN; non-reader owner/admin/other & other org get MEETING_NOT_FOUND; system gets FORBIDDEN.
    for (const nonRecorder of ['reader', 'viewer']) {
      expect(await refuses(queryCheck(nonRecorder, m)), nonRecorder).toBe('FORBIDDEN');
    }
    for (const nonReader of ['owner', 'admin', 'other']) {
      expect(await refuses(queryCheck(nonReader, m)), nonReader).toBe('MEETING_NOT_FOUND');
    }
    expect(await refuses(runtime.query('meetings.pay_promise.check', { meetingId: m }, { actor: { type: 'system', component: 'test' }, orgId }))).toBe('FORBIDDEN');
    expect(
      await refuses(runtime.query('meetings.pay_promise.check', { meetingId: m }, { actor: asUser('outsider'), orgId: otherOrgId })),
    ).toBe('MEETING_NOT_FOUND');

    // Org-visible meeting: non-recorder owner/admin/other can read the meeting via RLS, so they receive FORBIDDEN from recorder-only check.
    const mOrg = await seedMeeting('rec', [], { visibility: 'org' });
    for (const nonRecorder of ['owner', 'admin', 'other', 'viewer']) {
      expect(await refuses(queryCheck(nonRecorder, mOrg)), `org:${nonRecorder}`).toBe('FORBIDDEN');
    }

    // Audit check: records target_id = meetingId without cited text, party name, or monetary amounts.
    const { rows: auditRows } = await sqlAdmin<{ text: string; target_id: string | null }>(
      `SELECT audit_event::text AS text, target_id::text AS target_id FROM ludy_kernel.audit_event
       WHERE org_id = $1 AND command = 'meetings.pay_promise.check' AND target_id = $2`,
      [orgId, m],
    );
    expect(auditRows.length).toBeGreaterThanOrEqual(1);
    for (const row of auditRows) {
      expect(row.target_id).toBe(m);
      expect(row.text).not.toContain('hẹn thanh toán');
      expect(row.text).not.toContain('Hoa Mai');
      expect(row.text).not.toContain('3500000');
    }

    // Without Finance installed, lookup returns empty cleanly.
    expect(await queryCheck('rec', m, noFinanceRuntime)).toEqual({ meetingId: m, parties: [], proposal: null });

    // Confirm click calls finance.customer_collection.set with { partyId, pausedUntil } and keeps termsDays = 45.
    const updated = await runtime.execute<{ partyId: string; termsDays: number | null; pausedUntil: string | null }>(
      'finance.customer_collection.set',
      { partyId: keptParty, pausedUntil: promiseDay },
      { actor: asUser('rec'), orgId },
    );
    expect(updated).toMatchObject({ partyId: keptParty, termsDays: 45, pausedUntil: promiseDay });

    // Subsequent check reflects updated pausedUntil.
    const refreshed = await queryCheck('rec', m);
    expect(refreshed.parties[0]?.pausedUntil).toBe(promiseDay);
  });

  it('supports published action item with when_drafted fallback and ignores drafts, summaries, and transcripts', async () => {
    const today = zonedDate(VN, Date.now());
    const promiseDay = addDays(today, 12);
    const leakedFutureDay = addDays(today, 25);
    const customer = await createParty('Công ty An Phát');
    await overdueSale(customer, 'HD-102', '1200000');

    const m = await seedMeeting('rec', []);
    await linkParty(m, customer);

    // Non-published / non-decision sources that MUST NOT trigger a proposal.
    await sqlAdmin(
      `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, speaker_label, text, start_seconds, end_seconds, stage, tainted)
       VALUES ($1, $2, $3, 'S1', $4, 0, 5, 'published', false)`,
      [orgId, randomUUID(), m, `Khách hẹn thanh toán vào ${leakedFutureDay}`],
    );
    await addResult(m, { stage: 'draft', decisions: [`Khách hẹn thanh toán vào ${leakedFutureDay}`] });
    await addResult(m, { stage: 'published', summary: `Khách sẽ chuyển khoản vào ${leakedFutureDay}`, decisions: [] });
    await addActionItem(m, `Khách hẹn thanh toán vào ${leakedFutureDay}`, { stage: 'draft', status: 'suggested' });

    // Nothing valid yet -> null proposal.
    expect(await queryCheck('rec', m)).toEqual({ meetingId: m, parties: [], proposal: null });

    // Add valid published accepted action item using when_drafted.
    const itemId = await addActionItem(m, 'Khách sẽ chuyển khoản công nợ', {
      stage: 'published',
      status: 'accepted',
      whenDrafted: promiseDay,
    });
    const out = await queryCheck('rec', m);
    expect(out).toEqual({
      meetingId: m,
      parties: [{ partyId: customer, name: 'Công ty An Phát', pausedUntil: null }],
      proposal: {
        promisedOn: promiseDay,
        citedLine: `Khách sẽ chuyển khoản công nợ (${promiseDay})`,
        sourceKind: 'action_item',
        sourceIndex: null,
        itemId,
      },
    });
  });

  it('chunks 4+ linked parties cleanly across finance.party.invoice_summary and handles zero-overdue / partial legal-entity scope', async () => {
    const today = zonedDate(VN, Date.now());
    const promiseDay = addDays(today, 7);

    // 1. Linked party with ZERO overdue invoices -> empty.
    const cleanParty = await createParty('Công ty Không Nợ');
    const m1 = await seedMeeting('rec', []);
    await linkParty(m1, cleanParty);
    await addResult(m1, { stage: 'published', decisions: [`Khách hẹn thanh toán ${promiseDay}`] });
    expect(await queryCheck('rec', m1)).toEqual({ meetingId: m1, parties: [], proposal: null });

    // 2. Partial legal-entity scope member recording a meeting linked to an overdue party -> empty (graceful SIGNAL_PARTIAL_VIEW).
    const debtor = await createParty('Công ty Nợ Quá Hạn');
    await overdueSale(debtor, 'HD-103', '900000');
    const m2 = await seedMeeting('branchMember', []);
    await linkParty(m2, debtor, 'branchMember');
    await addResult(m2, { stage: 'published', decisions: [`Khách hẹn thanh toán ${promiseDay}`] });
    expect(await queryCheck('branchMember', m2)).toEqual({ meetingId: m2, parties: [], proposal: null });

    // 3. 4 linked parties (> MEETING_FACTS_CONTACTS_MAX = 3): chunks invoice_summary calls and returns only the overdue ones.
    const pA = await createParty('Khách A Đã Trả');
    const pB = await createParty('Khách B Quá Hạn');
    const pC = await createParty('Khách C Đã Trả');
    const pD = await createParty('Khách D Quá Hạn');
    await overdueSale(pB, 'HD-104', '500000');
    await overdueSale(pD, 'HD-105', '700000');

    const m4 = await seedMeeting('rec', []);
    for (const pid of [pA, pB, pC, pD]) await linkParty(m4, pid);
    await addResult(m4, { stage: 'published', decisions: [`Khách hẹn thanh toán ${promiseDay}`] });
    const res4 = await queryCheck('rec', m4);
    expect(res4.parties).toEqual([
      { partyId: pB, name: 'Khách B Quá Hạn', pausedUntil: null },
      { partyId: pD, name: 'Khách D Quá Hạn', pausedUntil: null },
    ]);
    expect(res4.proposal?.promisedOn).toBe(promiseDay);
  });

  it('runs meetings.pay_promise via Vy for relative dates with counts-only storage and zero amounts in prompt', async () => {
    const today = zonedDate(VN, Date.now());
    const dow = new Date(`${today}T12:00:00Z`).getUTCDay();
    const monOffset = (dow + 6) % 7;
    const weekMonday = addDays(today, -monOffset);
    // "thứ Sáu tuần sau" -> Monday of next week + 4 days.
    const nextFriday = addDays(weekMonday, 11);

    const customer = await createParty('Công ty Minh Tâm');
    await overdueSale(customer, 'HD-201', '4500000');
    const relativeLine = 'Khách hẹn thứ Sáu tuần sau em chuyển khoản.';

    const m = await seedMeeting('rec', ['reader']);
    await linkParty(m, customer);
    await addResult(m, { stage: 'draft', decisions: ['NHAP-KHONG-DUOC-LO'] });
    await addResult(m, { stage: 'published', summary: 'TOM-TAT-KHONG-DUOC-LO', decisions: [relativeLine] });

    // Deterministic Step 1 returns proposal: null alongside the linked overdue party so UI offers Vy trigger.
    const step1 = await queryCheck('rec', m);
    expect(step1).toEqual({
      meetingId: m,
      parties: [{ partyId: customer, name: 'Công ty Minh Tâm', pausedUntil: null }],
      proposal: null,
    });

    const prompts: string[] = [];
    const features: Array<string | undefined> = [];
    const meter: AiMeter = { admit: async () => undefined, record: async () => undefined };
    const goodModel: ModelPort = {
      generate: async (_who, prompt) => {
        prompts.push(prompt.user);
        features.push(prompt.feature);
        return { text: JSON.stringify({ proposal: { n: 1, date: nextFriday } }), usage: { inputTokens: 15, outputTokens: 8 } };
      },
    };
    const deps = {
      runtime,
      model: goodModel,
      meter: () => meter,
      budget: new DraftBudget({ perUserPerMinute: 30, perOrgPerMinute: 60 }),
    };

    setSummaryEnabled(true);
    try {
      const answer = await runMeetingPayPromise(deps, orgId, asUser('rec'), m);
      expect(answer).toEqual({
        state: 'found',
        errorCode: null,
        proposal: {
          promisedOn: nextFriday,
          citedLine: relativeLine,
          sourceKind: 'decision',
          sourceIndex: 0,
          itemId: null,
        },
        parties: [{ partyId: customer, name: 'Công ty Minh Tâm', pausedUntil: null }],
        dropped: 0,
      });

      expect(features).toEqual(['meetings.pay_promise']);
      expect(prompts[0]).toContain('"overdueInvoiceCount":1');
      expect(prompts[0]).toContain(relativeLine);
      expect(prompts[0]).not.toContain('4500000');
      expect(prompts[0]).not.toContain('NHAP-KHONG-DUOC-LO');
      expect(prompts[0]).not.toContain('TOM-TAT-KHONG-DUOC-LO');

      // Counts-only storage in member_vy_result (zero line text, dates, party names, or amounts).
      const { rows: vyRows } = await sqlAdmin<{ status: string; body: string | null }>(
        `SELECT status, body FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND feature = 'meetings.pay_promise' ORDER BY created_at DESC LIMIT 1`,
        [orgId],
      );
      expect(vyRows[0]).toEqual({ status: 'ready', body: JSON.stringify({ v: 1, found: 1, dropped: 0 }) });

      const { rows: vyAudits } = await sqlAdmin<{ text: string }>(
        `SELECT audit_event::text AS text FROM ludy_kernel.audit_event
         WHERE org_id = $1 AND command IN ('meetings.pay_promise.start', 'meetings.pay_promise.facts') AND audit_event::text LIKE $2`,
        [orgId, `%${m}%`],
      );
      expect(vyAudits.length).toBeGreaterThanOrEqual(2);
      for (const row of vyAudits) {
        expect(row.text).not.toContain('thứ Sáu');
        expect(row.text).not.toContain('Minh Tâm');
        expect(row.text).not.toContain('4500000');
      }

      // Hallucinated date not matching cited line -> state: 'none', dropped: 1, counts-only row {v:1,found:0,dropped:1}.
      const badModel: ModelPort = {
        generate: async () => ({
          text: JSON.stringify({ proposal: { n: 1, date: addDays(nextFriday, 2) } }),
          usage: { inputTokens: 10, outputTokens: 5 },
        }),
      };
      const droppedRes = await runMeetingPayPromise({ ...deps, model: badModel }, orgId, asUser('rec'), m);
      expect(droppedRes).toEqual({
        state: 'none',
        errorCode: null,
        proposal: null,
        parties: [{ partyId: customer, name: 'Công ty Minh Tâm', pausedUntil: null }],
        dropped: 1,
      });
      const { rows: dropRows } = await sqlAdmin<{ body: string | null }>(
        `SELECT body FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND feature = 'meetings.pay_promise' ORDER BY created_at DESC LIMIT 1`,
        [orgId],
      );
      expect(dropRows[0]?.body).toBe(JSON.stringify({ v: 1, found: 0, dropped: 1 }));

      // Recorder-only enforcement and AI-off gate.
      expect(await refuses(runMeetingPayPromise(deps, orgId, asUser('reader'), m))).toBe('FORBIDDEN');
      expect(await refuses(runMeetingPayPromise(deps, orgId, asUser('other'), m))).toBe('MEETING_NOT_FOUND');
      expect(await refuses(runMeetingPayPromise(deps, orgId, asUser('outsider'), m))).toBe('NOT_A_MEMBER');
      expect(await refuses(runMeetingPayPromise({ ...deps, model: null }, orgId, asUser('rec'), m))).toBe('SUMMARY_OFF');
    } finally {
      setSummaryEnabled(false);
    }
  });

  it('guards against concurrent pausedUntil shortening, reads pauses concurrently across batches/duplicates, and filters reminder/conflicting lines (#6275)', async () => {
    const today = zonedDate(VN, Date.now());
    const promiseDay = addDays(today, 10);
    const longerPause = addDays(today, 25);
    const shorterPause = addDays(today, 5);

    const p1 = await createParty('Công ty Đồng Thời');
    const p2Kept = await createParty('Công ty Trùng Lặp');
    const p2Dup = await createParty('Công ty Trùng Lặp (cũ)', p2Kept);
    const p3 = await createParty('Công ty Chưa Dừng');
    const p4 = await createParty('Công ty Bốn');
    const p5 = await createParty('Công ty Năm');
    const p6 = await createParty('Công ty Sáu');

    for (const [idx, pid] of [p1, p2Kept, p3, p4, p5, p6].entries()) {
      await overdueSale(pid, `HD-30${idx + 1}`, '1500000');
    }

    // Set p1 to a longer pause with custom termsDays = 40, and set p2Dup's pause before merge.
    await runtime.execute(
      'finance.customer_collection.set',
      { partyId: p1, termsDays: 40, pausedUntil: longerPause },
      { actor: asUser('rec'), orgId },
    );
    await sqlAdmin(
      `INSERT INTO ludy_finance.customer_collection (org_id, party_id, paused_until) VALUES ($1, $2, $3)`,
      [orgId, p2Dup, promiseDay],
    );

    // keepLongerPausedUntil: true preserves longerPause instead of shortening to promiseDay, and audits changed: false.
    const keptLonger = await runtime.execute<{ partyId: string; termsDays: number | null; pausedUntil: string | null }>(
      'finance.customer_collection.set',
      { partyId: p1, pausedUntil: promiseDay, keepLongerPausedUntil: true },
      { actor: asUser('rec'), orgId },
    );
    expect(keptLonger).toMatchObject({ partyId: p1, termsDays: 40, pausedUntil: longerPause });

    // Extending further when keepLongerPausedUntil: true still updates pausedUntil.
    const extendedPause = addDays(today, 30);
    const extended = await runtime.execute<{ partyId: string; termsDays: number | null; pausedUntil: string | null }>(
      'finance.customer_collection.set',
      { partyId: p1, pausedUntil: extendedPause, keepLongerPausedUntil: true },
      { actor: asUser('rec'), orgId },
    );
    expect(extended).toMatchObject({ partyId: p1, termsDays: 40, pausedUntil: extendedPause });

    // Callers without keepLongerPausedUntil (e.g. Payment reminders screen) can still shorten intentionally.
    const shortened = await runtime.execute<{ partyId: string; termsDays: number | null; pausedUntil: string | null }>(
      'finance.customer_collection.set',
      { partyId: p1, pausedUntil: shorterPause },
      { actor: asUser('rec'), orgId },
    );
    expect(shortened).toMatchObject({ partyId: p1, termsDays: 40, pausedUntil: shorterPause });

    // End-to-end meetings.pay_promise.check runs bounded concurrent customer_collection.get reads (6 > concurrency 5) and rejects internal reminders / explicit-relative conflicts.
    const m = await seedMeeting('rec', []);
    for (const pid of [p1, p2Dup, p3, p4, p5, p6]) await linkParty(m, pid);
    await addActionItem(m, `Nhắc khách thanh toán vào ${addDays(today, 15)}`, { stage: 'published', status: 'accepted' });
    await addResult(m, { stage: 'published', decisions: [`Khách hẹn thanh toán vào ${promiseDay}`] });

    const checked = await queryCheck('rec', m);
    expect(checked).toEqual({
      meetingId: m,
      parties: [
        { partyId: p1, name: 'Công ty Đồng Thời', pausedUntil: shorterPause },
        { partyId: p2Kept, name: 'Công ty Trùng Lặp', pausedUntil: promiseDay },
        { partyId: p3, name: 'Công ty Chưa Dừng', pausedUntil: null },
        { partyId: p4, name: 'Công ty Bốn', pausedUntil: null },
        { partyId: p5, name: 'Công ty Năm', pausedUntil: null },
        { partyId: p6, name: 'Công ty Sáu', pausedUntil: null },
      ],
      proposal: {
        promisedOn: promiseDay,
        citedLine: `Khách hẹn thanh toán vào ${promiseDay}`,
        sourceKind: 'decision',
        sourceIndex: 0,
        itemId: null,
      },
    });

    const mConflict = await seedMeeting('rec', []);
    await linkParty(mConflict, p1);
    const wrongWeekdays = ['thứ Hai', 'thứ Ba', 'thứ Tư', 'thứ Năm', 'thứ Sáu', 'thứ Bảy', 'Chủ nhật'];
    const actualDow = new Date(`${promiseDay}T12:00:00Z`).getUTCDay();
    const mismatchWeekday = wrongWeekdays[actualDow]!; // Sunday=0 -> 'thứ Hai' (Mon), Monday=1 -> 'thứ Ba' (Tue), etc.
    await addResult(mConflict, { stage: 'published', decisions: [`Khách hẹn thanh toán ${mismatchWeekday} ${promiseDay}`] });
    const conflictChecked = await queryCheck('rec', mConflict);
    expect(conflictChecked.proposal).toBeNull();
  });

  it('computes maxDay in Vietnam timezone during 00:00-06:59 VN hours so a 730-day promise date stays valid', async () => {
    const customer = await createParty('Công ty Giờ VN');
    await overdueSale(customer, 'HD-401', '1800000');

    const utcDay = new Date().toISOString().slice(0, 10);
    // 17:30Z on utcDay is 00:30 the next calendar day in Asia/Ho_Chi_Minh (UTC+7).
    const vnEarlyMorning = new Date(`${utcDay}T17:30:00.000Z`);
    const vnToday = zonedDate(VN, vnEarlyMorning.getTime());
    const maxPromiseDay = addDays(vnToday, 730);

    const m = await seedMeeting('rec', []);
    await linkParty(m, customer);
    await addResult(m, { stage: 'published', decisions: [`Khách hẹn thanh toán vào ${maxPromiseDay}`] });

    setSummaryEnabled(true);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(vnEarlyMorning);

      const checked = await queryCheck('rec', m);
      expect(checked.proposal).toEqual({
        promisedOn: maxPromiseDay,
        citedLine: `Khách hẹn thanh toán vào ${maxPromiseDay}`,
        sourceKind: 'decision',
        sourceIndex: 0,
        itemId: null,
      });

      const facts = await runtime.query<{ today: string; maxDay: string }>(
        'meetings.pay_promise.facts',
        { meetingId: m },
        { actor: asUser('rec'), orgId },
      );
      expect(facts.today).toBe(vnToday);
      expect(facts.maxDay).toBe(maxPromiseDay);
    } finally {
      vi.useRealTimers();
      setSummaryEnabled(false);
    }
  });

  it('the status of the box reflects the model, the meter, the switch, vy.use, the kill switch and the budget, and the click agrees (#7669)', async () => {
    setSummaryEnabled(true);
    const meetingId = await seedMeeting('rec', ['reader']);
    let calls = 0;
    const meter: AiMeter = { admit: async () => undefined, record: async () => undefined };
    const model: ModelPort = {
      generate: async () => {
        calls += 1;
        return { text: '{}', usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const deps = (over: Partial<MeetingSummaryDeps> = {}): MeetingSummaryDeps => ({ runtime, model, meter: () => meter, budget: new DraftBudget({ perUserPerMinute: 30, perOrgPerMinute: 60 }), ...over });
    const setUse = (allowed: boolean | null) => runtime.execute('kernel.member.permission.set', { userId: users.rec, permission: 'vy.use', allowed }, { actor: asUser('owner'), orgId });
    await expectVyStatusReasons({
      status: (over) => meetingVyStatusOf(deps(over), 'meetings.pay_promise.status', orgId, asUser('rec'), meetingId),
      meetingId,
      orgId,
      ownerId: users.owner as string,
      setVyUse: setUse,
      sql: (text, params) => sqlAdmin(text, params),
      setSummaryEnabled,
      modelCalls: () => calls,
    });
    // The click agrees with the box: a withdrawn vy.use is refused with the fixed code, and a paused AI is the calm failed answer, before any call.
    await setUse(false);
    try {
      expect(await runMeetingPayPromise(deps(), orgId, asUser('rec'), meetingId).then(() => null, (error: unknown) => (error as { code?: string }).code ?? 'ERR')).toBe('VY_NOT_ALLOWED');
    } finally {
      await setUse(null);
    }
    await sqlAdmin(`INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, engaged_by) VALUES ($1, 'module', 'meetings', $2)`, [orgId, users.owner]);
    try {
      expect(await runMeetingPayPromise(deps(), orgId, asUser('rec'), meetingId)).toMatchObject({ state: 'failed', errorCode: 'AI_BUDGET_EXHAUSTED', proposal: null, parties: [] });
    } finally {
      await sqlAdmin(`UPDATE ludy_kernel.kill_switch SET released_at = now(), released_by = $2 WHERE org_id = $1 AND released_at IS NULL`, [orgId, users.owner]);
    }
    expect(calls).toBe(0);
  });

});
