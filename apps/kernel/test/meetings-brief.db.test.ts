// SPDX-License-Identifier: AGPL-3.0-only
// Vy's brief before a meeting (#3543, plan row L7, builds on the series of #3542) on a real database with a fake model: the facts (the decisions of the previous meeting of the series, the series' open
// items, the linked customer's open deals with their stage) are read as the member, so a member who did not read the previous meeting gets none of it; they work with AI off; Vy's sentences go through
// the member's own run and meter, cite numbered facts, and a sentence whose figure no cited fact writes is dropped; with nothing to say there is no brief, no run and no call; and nothing of a fact
// or a sentence is stored (the run's result row holds counts only) or logged.
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, BriefModelError, type AiMeter } from '@ludy/agent';
import type { ModelPort } from '@ludy/agent/member-vy';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { briefLines, zonedDate, type BriefFacts, type BriefStatus, type Deal, type PipelineStage } from '@ludy/kernel-contract';
import { CredentialVault, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { addDays, financeCommands, financeQueries } from '@ludy/mod-finance';
import { meetingsCommands, meetingsQueries, setSummaryEnabled } from '@ludy/mod-meetings';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { briefStatusOf, runMeetingBrief, type MeetingBriefDeps } from '../src/member-vy-ports.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite("Vy's brief before a meeting (#3543)", () => {
  const dbName = `ludy_test_brief_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let entityId = '';
  let branchId = '';
  let runtime: Runtime;
  let noCrm: Runtime;
  const vaultRoot = parseVaultKey(randomBytes(32).toString('base64'));
  const hashRoot = { id: 'k-brief-1', key: randomBytes(32) };
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const asMfa = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });
  const exec = <O = unknown>(who: string, name: string, input: unknown) => runtime.execute<O>(name, input, { actor: asUser(who), orgId });
  const execMfa = <O = unknown>(who: string, name: string, input: unknown) =>
    runtime.execute<O>(name, input, { actor: asMfa(who), orgId, idempotencyKey: randomUUID() });
  const facts = (who: string, target: { meetingId?: string; agendaId?: string }, rt: Runtime = runtime) =>
    rt.query<BriefFacts>('meetings.brief.facts', { meetingId: target.meetingId ?? null, agendaId: target.agendaId ?? null }, { actor: asUser(who), orgId });
  const refuses = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => (error as { code?: string }).code ?? 'ERR');
  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = new pg.Client({ connectionString: adminUrl });
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const sqlAdmin = <R extends pg.QueryResultRow = Record<string, unknown>>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params));
  const unguarded = <T>(fn: (c: pg.Client) => Promise<T>) =>
    admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query('SET LOCAL session_replication_role = replica');
        const result = await fn(c);
        await c.query('COMMIT');
        return result;
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
  const iso = (offsetMinutes: number) => new Date(Date.now() + offsetMinutes * 60_000).toISOString();

  // What the model was given and what it said, and everything a handler wrote to the console.
  let modelCalls = 0;
  let lastData: { facts: Array<{ n: number; kind: string; text: string }> } | null = null;
  const logged: string[] = [];
  const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(' '))));
  afterEach(() => {
    logged.length = 0;
    modelCalls = 0;
    lastData = null;
    setSummaryEnabled(true);
  });
  const answering = (pick: (facts: Array<{ n: number; kind: string; text: string }>) => Array<{ text: string; cites: unknown[] }>): ModelPort => ({
    generate: async (_who, prompt) => {
      modelCalls += 1;
      const data = /<subject-[0-9a-f]+>\n([\s\S]*?)\n<\/subject-[0-9a-f]+>/.exec(prompt.user)?.[1] ?? '{}';
      lastData = JSON.parse(data) as NonNullable<typeof lastData>;
      return { text: JSON.stringify({ sentences: pick(lastData.facts) }), usage: { inputTokens: 100, outputTokens: 60 } };
    },
  });
  const meter: AiMeter = { admit: async () => undefined, record: async () => undefined };
  const deps = (over: Partial<MeetingBriefDeps> = {}): MeetingBriefDeps => ({
    runtime,
    model: answering((f) => [{ text: 'Có một điều đã chốt.', cites: [f[0]?.n] }]),
    meter: () => meter,
    budget: new DraftBudget({ perUserPerMinute: 50, perOrgPerMinute: 200 }),
    ...over,
  });
  const brief = (who: string, target: { meetingId?: string; agendaId?: string }, over: Partial<MeetingBriefDeps> = {}) =>
    runMeetingBrief(deps(over), orgId, asUser(who), { meetingId: target.meetingId ?? null, agendaId: target.agendaId ?? null });
  const resultRows = async () =>
    (await sqlAdmin<{ status: string; body: string | null; error_code: string | null }>(`SELECT status, body, error_code FROM ludy_kernel.member_vy_result WHERE org_id = $1 AND feature = 'meetings.brief' ORDER BY created_at`, [orgId])).rows;

  async function meeting(recorder: string, title: string, startMinutes: number, readers: string[], series: string | null): Promise<string> {
    const id = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date, series_id)
       VALUES ($1, $2, $6, 'vi', $4, $5, 3600, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 20, current_date + 365, $7)`,
      [orgId, id, users[recorder], iso(startMinutes), iso(startMinutes + 60), title, series],
    );
    for (const who of readers) await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), id, users[who]]);
    return id;
  }
  const publish = (meetingId: string, decisions: string[]) =>
    sqlAdmin(`INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage) VALUES ($1, $2, 'Tóm tắt buổi họp', $3::jsonb, 'manual', 'published')`, [orgId, meetingId, JSON.stringify(decisions)]);
  async function item(meetingId: string, title: string, task?: string): Promise<void> {
    let taskId: string | null = null;
    if (task !== undefined) {
      taskId = randomUUID();
      await sqlAdmin(`INSERT INTO ludy_kernel.task (org_id, id, title, source, created_by_type, status) VALUES ($1, $2, $3, 'human', 'system', $4)`, [orgId, taskId, title, task]);
    }
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, stage, status, task_id, tainted, transcript_seconds)
       VALUES ($1, $2, $3, $4, 'Lan', $5, 'thứ sáu', 'published', $6, $7, false, 10)`,
      [orgId, randomUUID(), meetingId, title, users.lan, taskId === null ? 'suggested' : 'accepted', taskId],
    );
  }
  const party = (name: string, duplicateOf: string | null = null) =>
    sqlAdmin<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind, duplicate_of) VALUES ($1, $2, 'organization', $3) RETURNING id", [orgId, name, duplicateOf]).then((r) => r.rows[0]!.id);
  const linkParty = (meetingId: string, partyId: string) =>
    sqlAdmin("INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, party_id, created_by) VALUES ($1, $2, $3, $4)", [orgId, meetingId, partyId, users.rec]);
  async function purchaseBill(
    partyId: string,
    invoiceNumber: string,
    invoiceDate: string,
    total: string,
    opts: { direction?: 'purchase' | 'sale'; voided?: boolean; currency?: string; foreignTotal?: string | null } = {},
  ): Promise<string> {
    const doc = randomUUID();
    const currency = opts.currency ?? 'VND';
    const isFx = currency.toUpperCase() !== 'VND';
    const foreignTotal = isFx ? (opts.foreignTotal ?? total) : null;
    const exchangeRate = isFx ? '25000' : null;
    const exchangeRateSource = isFx ? 'entered' : null;
    const foreignSubtotal = isFx ? foreignTotal : null;
    const foreignVatAmount = isFx ? '0' : null;
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id, exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total)
           VALUES ($1, $2, $3, 'K26T', $4, $5::date, $6, $7::numeric, 0, $7::numeric, $8, $9, $10::numeric, $11, $12::numeric, $13::numeric, $14::numeric)`,
          [
            orgId,
            doc,
            partyId,
            invoiceNumber,
            invoiceDate,
            currency,
            total,
            opts.direction ?? 'purchase',
            entityId,
            exchangeRate,
            exchangeRateSource,
            foreignSubtotal,
            foreignVatAmount,
            foreignTotal,
          ],
        );
        const entry = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, $3::date, $4, 'finance.purchase_document', $5, $6)`,
          [orgId, entry, invoiceDate, `Bill ${invoiceNumber}`, doc, entityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, '6422', $3::numeric, 0, NULL, $4), ($1, $2, 2, '331', 0, $3::numeric, $5, $4)`,
          [orgId, entry, total, entityId, partyId],
        );
        if (opts.voided) {
          const rev = randomUUID();
          await c.query(
            `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, reverses_entry_id, legal_entity_id)
             VALUES ($1, $2, $3::date, $4, 'finance.reversal', $5, $6, $7)`,
            [orgId, rev, invoiceDate, `Void ${invoiceNumber}`, rev, entry, entityId],
          );
          await c.query(
            `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
             VALUES ($1, $2, 1, '6422', 0, $3::numeric, NULL, $4), ($1, $2, 2, '331', $3::numeric, 0, $5, $4)`,
            [orgId, rev, total, entityId, partyId],
          );
          await c.query(
            `INSERT INTO ludy_finance.purchase_document_void (org_id, document_id, reversal_entry_id, reason, voided_by, legal_entity_id)
             VALUES ($1, $2, $3, 'test void', $4, $5)`,
            [orgId, doc, rev, users.owner, entityId],
          );
        }
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    return doc;
  }
  async function saleInvoice(
    partyId: string,
    invoiceNumber: string,
    invoiceDate: string,
    total: string,
    opts: { voided?: boolean; currency?: string; foreignTotal?: string | null } = {},
  ): Promise<string> {
    const doc = randomUUID();
    const currency = opts.currency ?? 'VND';
    const isFx = currency.toUpperCase() !== 'VND';
    const foreignTotal = isFx ? (opts.foreignTotal ?? total) : null;
    const exchangeRate = isFx ? '25000' : null;
    const exchangeRateSource = isFx ? 'entered' : null;
    const foreignSubtotal = isFx ? foreignTotal : null;
    const foreignVatAmount = isFx ? '0' : null;
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id, exchange_rate, exchange_rate_source, foreign_subtotal, foreign_vat_amount, foreign_total)
           VALUES ($1, $2, $3, 'C26T', $4, $5::date, $6, $7::numeric, 0, $7::numeric, 'sale', $8, $9::numeric, $10, $11::numeric, $12::numeric, $13::numeric)`,
          [
            orgId,
            doc,
            partyId,
            invoiceNumber,
            invoiceDate,
            currency,
            total,
            entityId,
            exchangeRate,
            exchangeRateSource,
            foreignSubtotal,
            foreignVatAmount,
            foreignTotal,
          ],
        );
        const entry = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, $3::date, $4, 'finance.purchase_document', $5, $6)`,
          [orgId, entry, invoiceDate, `Sale ${invoiceNumber}`, doc, entityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, '131', $3::numeric, 0, $5, $4), ($1, $2, 2, '511', 0, $3::numeric, NULL, $4)`,
          [orgId, entry, total, entityId, partyId],
        );
        if (opts.voided) {
          const rev = randomUUID();
          await c.query(
            `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, reverses_entry_id, legal_entity_id)
             VALUES ($1, $2, $3::date, $4, 'finance.reversal', $5, $6, $7)`,
            [orgId, rev, invoiceDate, `Void ${invoiceNumber}`, rev, entry, entityId],
          );
          await c.query(
            `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
             VALUES ($1, $2, 1, '131', 0, $3::numeric, $5, $4), ($1, $2, 2, '511', $3::numeric, 0, NULL, $4)`,
            [orgId, rev, total, entityId, partyId],
          );
          await c.query(
            `INSERT INTO ludy_finance.purchase_document_void (org_id, document_id, reversal_entry_id, reason, voided_by, legal_entity_id)
             VALUES ($1, $2, $3, 'test void', $4, $5)`,
            [orgId, doc, rev, users.owner, entityId],
          );
        }
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    return doc;
  }
  async function customerReceipt(partyId: string, entryDate: string, amount: string, reversedOn?: string): Promise<void> {
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        const entry = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, $3::date, 'Thu tiền khách hàng', 'finance.journal_voucher', $4, $5)`,
          [orgId, entry, entryDate, randomUUID(), entityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, '112', $3::numeric, 0, NULL, $4), ($1, $2, 2, '131', 0, $3::numeric, $5, $4)`,
          [orgId, entry, amount, entityId, partyId],
        );
        if (reversedOn) {
          const rev = randomUUID();
          await c.query(
            `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, reverses_entry_id, legal_entity_id)
             VALUES ($1, $2, $3::date, 'Đảo thu tiền', 'finance.journal_voucher', $4, $5, $6)`,
            [orgId, rev, reversedOn, randomUUID(), entry, entityId],
          );
          await c.query(
            `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
             VALUES ($1, $2, 1, '112', 0, $3::numeric, NULL, $4), ($1, $2, 2, '131', $3::numeric, 0, $5, $4)`,
            [orgId, rev, amount, entityId, partyId],
          );
        }
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
  }
  async function deal(partyId: string, title: string, amount: string, won = false): Promise<Deal> {
    const created = await exec<Deal>('rec', 'crm.deal.create', { partyId, title, amount, expectedClose: '2026-12-31' });
    if (!won) return created;
    const stages = await runtime.query<PipelineStage[]>('crm.stage.list', {}, { actor: asUser('rec'), orgId });
    const wonStage = stages.find((s) => s.kind === 'won') as PipelineStage;
    return exec<Deal>('rec', 'crm.deal.move', { dealId: created.id, version: created.version, stageId: wonStage.id });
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
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    const appPool = createPool({ connectionString: url.toString(), max: 4 });
    pools.push(appPool);
    const db = createDb(appPool);
    const subjectVault = new SubjectVault(new CredentialVault([vaultRoot]).deriveKeys(SUBJECT_WRAP_INFO));
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS, subjectVault, keyedHashRoots: [hashRoot] }).register({
      commands: [...kernelCommands, ...crmCommands, ...financeCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...financeQueries, ...meetingsQueries],
    });
    // A deployment without the CRM or Finance module: their queries answer "not installed", and a party is shown with no deals or supplier bills.
    noCrm = new Runtime(db, { manifests: TEST_MANIFESTS, absentModules: ['crm', 'finance'] }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries],
    });
    setSummaryEnabled(true);
    for (const key of ['owner', 'admin', 'rec', 'lan', 'nam', 'other', 'viewer', 'branch']) users[key] = await upsertIdentity(db, { issuer: 'brief', subject: key, email: `${key}@brief.test`, name: key });
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Chuẩn bị')).orgId;
    entityId = (await sqlAdmin<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY created_at LIMIT 1', [orgId])).rows[0]!.id;
    branchId = (await sqlAdmin<{ id: string }>("INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh 2', 'branch', $2) RETURNING id", [orgId, users.owner])).rows[0]!.id;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role)
       VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'member'), ($1, $6, 'member'), ($1, $7, 'viewer'), ($1, $8, 'member')`,
      [orgId, users.admin, users.rec, users.lan, users.nam, users.other, users.viewer, users.branch],
    );
    await sqlAdmin(
      "INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)",
      [orgId, users.branch, branchId, users.owner],
    );
    await exec('rec', 'crm.pipeline.setup', {});
  }, 300_000);

  afterAll(async () => {
    spies.forEach((s) => s.mockRestore());
    setSummaryEnabled(false);
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  // One series with a customer: the previous meeting (read by lan and nam when `readers` says so), its decisions, open and finished items, and the customer's open and won deals.
  async function seeded(readers: string[]) {
    const series = randomUUID();
    const earlier = await meeting('rec', 'Giao ban tuần trước', -7 * 24 * 60, readers, series);
    const current = await meeting('rec', 'Giao ban tuần này', -10, ['lan', 'nam'], series);
    await publish(earlier, ['Chốt giá gói kế toán 15.000.000 đồng', 'Gửi hợp đồng trước thứ sáu']);
    await item(earlier, 'Gửi báo giá bản cuối', 'in_progress');
    await item(earlier, 'Việc đã xong', 'done');
    await item(earlier, 'Chưa ai nhận việc này');
    const customer = await party('Công ty Á Châu');
    await linkParty(earlier, customer);
    const open = await deal(customer, 'Gói kế toán năm', '15000000');
    const won = await deal(customer, 'Gói cũ đã chốt', '9000000', true);
    return { series, earlier, current, customer, open, won };
  }

  it('reads the decisions, the open items and the linked customer\'s open deals with their stage, each as the member reads them; a won deal and a finished item are left out', async () => {
    const s = await seeded(['lan', 'nam']);
    const out = await facts('lan', { meetingId: s.current });
    expect(out.previous).toMatchObject({ meetingId: s.earlier, title: 'Giao ban tuần trước' });
    expect(out.decisions).toEqual(['Chốt giá gói kế toán 15.000.000 đồng', 'Gửi hợp đồng trước thứ sáu']);
    expect(out.items.map((i) => [i.title, i.assigned]).sort()).toEqual([
      ['Chưa ai nhận việc này', false],
      ['Gửi báo giá bản cuối', true],
    ]);
    expect(out.customer).toEqual({ partyId: s.customer, name: 'Công ty Á Châu' });
    expect(out.deals).toEqual([{ id: s.open.id, title: 'Gói kế toán năm', stage: 'Mới', amount: '15000000.00', expectedClose: '2026-12-31' }]);
    expect(out.empty).toBe(false);
    // The numbered lines are the same on both sides: decisions, items, deals, each with its source.
    const lines = briefLines(out);
    expect(lines.map((l) => l.kind)).toEqual(['decision', 'decision', 'item', 'item', 'deal']);
    expect(lines.at(-1)).toMatchObject({ n: 5, source: { type: 'deal', id: s.open.id } });
    expect(lines.at(-1)?.text).toContain('amount: 15.000.000 VND');
    expect(lines[0]?.source).toEqual({ type: 'meeting', id: s.earlier });
  });

  it('shows a member who did not read the previous meeting none of it: no decision, no item, no customer and no deal, so no brief', async () => {
    const s = await seeded(['lan']);
    const seen = await facts('nam', { meetingId: s.current });
    expect(seen).toEqual({ previous: null, decisions: [], items: [], customer: null, deals: [], supplier: null, receivable: null, empty: true });
    expect(JSON.stringify(seen)).not.toMatch(/Chốt giá|hợp đồng|báo giá|Á Châu|Gói/);
    // Nor does Vy get anything to write from: no run, no call.
    const runs = (await resultRows()).length;
    expect(await brief('nam', { meetingId: s.current })).toEqual({ state: 'none', errorCode: null, sentences: [], dropped: 0 });
    expect(modelCalls).toBe(0);
    expect((await resultRows()).length).toBe(runs);
    expect((await facts('lan', { meetingId: s.current })).decisions).toHaveLength(2);
  });

  it('prepares an upcoming calendar event of the member\'s own agenda, from the series of the event; another member\'s event is not found', async () => {
    const s = await seeded(['lan', 'nam']);
    // The meeting of this week is not recorded yet: the event is what comes after the previous one.
    await sqlAdmin('DELETE FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2', [orgId, s.current]);
    const connection = randomUUID();
    await sqlAdmin(`INSERT INTO ludy_kernel.calendar_connection (org_id, id, user_id, provider, external_account, display_name, scopes, read_events) VALUES ($1, $2, $3, 'google', 'lan@calendar.test', 'lan', '{}', true)`, [orgId, connection, users.lan]);
    const agenda = (await sqlAdmin<{ id: string }>(
      `INSERT INTO ludy_meetings.calendar_agenda (org_id, connection_id, user_id, external_id, title, starts_at, ends_at, time_zone, series_id)
       VALUES ($1, $2, $3, $4, 'Giao ban', $5, $6, 'Asia/Ho_Chi_Minh', $7) RETURNING id`,
      [orgId, connection, users.lan, randomUUID(), iso(60), iso(120), s.series],
    )).rows[0]!.id;
    const out = await facts('lan', { agendaId: agenda });
    expect(out.previous?.meetingId).toBe(s.earlier);
    expect(out.decisions).toHaveLength(2);
    expect(out.customer?.partyId).toBe(s.customer);
    expect(await refuses(facts('nam', { agendaId: agenda }))).toBe('AGENDA_NOT_FOUND');
  });

  it('takes the customer of the meeting itself before the one of the previous meeting, and shows the customer with no deals where the deployment has no CRM', async () => {
    const s = await seeded(['lan', 'nam']);
    const other = await party('Công ty Hải Phòng');
    await linkParty(s.current, other);
    const out = await facts('lan', { meetingId: s.current });
    expect(out.customer).toEqual({ partyId: other, name: 'Công ty Hải Phòng' });
    expect(out.deals).toEqual([]);
    const without = await facts('lan', { meetingId: s.current }, noCrm);
    expect(without.customer?.partyId).toBe(other);
    expect(without.deals).toEqual([]);
    const previousOnly = await seeded(['lan']);
    expect((await facts('lan', { meetingId: previousOnly.current }, noCrm)).deals).toEqual([]);
  });

  it('has no brief for a meeting in no series with no linked customer, or whose series has nothing open: no run and no call', async () => {
    const alone = await meeting('rec', 'Họp một mình', -10, ['lan'], null);
    expect(await facts('lan', { meetingId: alone })).toEqual({ previous: null, decisions: [], items: [], customer: null, deals: [], supplier: null, receivable: null, empty: true });
    const series = randomUUID();
    const first = await meeting('rec', 'Buổi trước trống', -3 * 24 * 60, ['lan'], series);
    const second = await meeting('rec', 'Buổi sau', -10, ['lan'], series);
    await item(first, 'Việc đã xong rồi', 'done');
    const out = await facts('lan', { meetingId: second });
    expect(out).toMatchObject({ decisions: [], items: [], customer: null, deals: [], supplier: null, receivable: null, empty: true });
    expect(await brief('lan', { meetingId: second })).toMatchObject({ state: 'none' });
    expect(modelCalls).toBe(0);
  });

  it('has the member\'s own Vy write sentences that cite the facts they were given; a sentence with a number or an amount no cited fact writes is dropped; only counts are stored; nothing is logged', async () => {
    const s = await seeded(['lan', 'nam']);
    const runs = (await resultRows()).length;
    const out = await brief('lan', { meetingId: s.current }, {
      model: answering((f) => [
        { text: 'Buổi trước đã chốt giá gói kế toán 15.000.000 đồng.', cites: [f[0]?.n] },
        { text: 'Khách còn một cơ hội giá 20.000.000 đồng.', cites: [f.at(-1)?.n] },
        { text: 'Còn việc chưa giao cho ai.', cites: [f.find((x) => x.kind === 'item' && x.text.includes('Chưa ai nhận'))?.n] },
        { text: 'Một câu không dẫn nguồn.', cites: [] },
      ]),
    });
    expect(out.state).toBe('written');
    expect(out.sentences.map((x) => x.text)).toEqual(['Buổi trước đã chốt giá gói kế toán 15.000.000 đồng.', 'Còn việc chưa giao cho ai.']);
    expect(out.dropped).toBe(2);
    expect(modelCalls).toBe(1);
    // The model got the numbered facts the member can see, and nothing else (no title of a meeting, no id).
    expect(lastData?.facts.map((f) => f.kind)).toEqual(['decision', 'decision', 'item', 'item', 'deal']);
    expect(JSON.stringify(lastData)).not.toContain('Giao ban tuần');
    // Counts only: no fact and no sentence is stored, and the console holds none.
    const rows = (await resultRows()).slice(runs);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('ready');
    expect(JSON.parse(rows[0]?.body ?? '{}')).toEqual({ v: 1, facts: 5, sentences: 2, dropped: 2 });
    expect(JSON.stringify(rows)).not.toContain('15.000.000');
    expect(logged.join('\n')).not.toMatch(/15\.000\.000|Gói kế toán|Á Châu|chưa giao/);
  });

  it('works with AI off: the facts still come, the button says off, and no run or call is made; a spent budget or a refusing meter leaves the facts list', async () => {
    const s = await seeded(['lan', 'nam']);
    setSummaryEnabled(false);
    expect(await briefStatusOf({ runtime, price: undefined, model: deps().model, meter: () => meter }, orgId, asUser('lan'))).toMatchObject({ enabled: false, reason: 'off' });
    expect((await facts('lan', { meetingId: s.current })).empty).toBe(false);
    const runs = (await resultRows()).length;
    expect(await refuses(brief('lan', { meetingId: s.current }))).toBe('BRIEF_OFF');
    expect(await refuses(brief('lan', { meetingId: s.current }, { model: null }))).toBe('BRIEF_OFF');
    expect(modelCalls).toBe(0);
    expect((await resultRows()).length).toBe(runs);
    setSummaryEnabled(true);
    const status = await briefStatusOf({ runtime, price: undefined, model: deps().model, meter: () => meter }, orgId, asUser('lan'));
    expect(status).toMatchObject({ enabled: true, reason: null } satisfies Partial<BriefStatus>);
    // The meter refuses (the month's budget is spent): the answer is a fixed code, the run is closed as failed, and the member keeps the facts.
    const out = await brief('lan', { meetingId: s.current }, { model: { generate: async () => { throw new AiBudgetExhaustedError('org', null); } } });
    expect(out).toMatchObject({ state: 'failed', errorCode: 'AI_BUDGET_EXHAUSTED', sentences: [] });
    expect((await resultRows()).at(-1)).toMatchObject({ status: 'failed', error_code: 'AI_BUDGET_EXHAUSTED' });
    // A model that times out or fails closes the run as failed with a fixed code; the member keeps the facts and nothing of the facts is logged.
    const timedOut = await brief('lan', { meetingId: s.current }, { model: { generate: async () => { throw new BriefModelError('timeout'); } } });
    expect(timedOut).toMatchObject({ state: 'failed', errorCode: 'BRIEF_TIMEOUT', sentences: [] });
    expect((await resultRows()).at(-1)).toMatchObject({ status: 'failed', error_code: 'BRIEF_TIMEOUT' });
    const broken = await brief('lan', { meetingId: s.current }, { model: { generate: async () => { throw new BriefModelError('failed'); } } });
    expect(broken).toMatchObject({ state: 'failed', errorCode: 'BRIEF_FAILED' });
    expect(logged.join('\n')).not.toMatch(/15\.000\.000|Gói kế toán|Á Châu/);
  });

  it('lets a newer brief of the same member replace one still running: the old one is stopped and shows none of its text', async () => {
    const s = await seeded(['lan', 'nam']);
    let release: () => void = () => undefined;
    const slow: ModelPort = { generate: () => new Promise((resolve) => { release = () => resolve({ text: JSON.stringify({ sentences: [{ text: 'Buổi trước đã chốt giá gói kế toán 15.000.000 đồng.', cites: [1] }] }), usage: { inputTokens: 1, outputTokens: 1 } }); }) };
    const first = brief('lan', { meetingId: s.current }, { model: slow });
    await new Promise((r) => setTimeout(r, 400));
    expect(await brief('lan', { meetingId: s.current })).toMatchObject({ state: 'written' });
    release();
    // The kernel kept one live run per feature: the older run was ended, so its words are not shown.
    expect(await first).toEqual({ state: 'failed', errorCode: 'AI_STOPPED', sentences: [], dropped: 0 });
  });

  it('includes unpaid supplier payables, oldest unpaid date, and last 3 non-voided bills, fails closed for viewer/partial-scope/Finance-off, and lets Vy cite supplier facts (#6298)', async () => {
    const sup = await party('NCC Phú Thịnh');
    const dup = await party('NCC Phú Thịnh (trùng)', sup);
    await execMfa('owner', 'finance.supplier_bank_account.add', {
      partyId: sup,
      bankName: 'Vietcombank',
      accountHolder: 'CONG TY PHU THINH',
      accountNumber: ['9999', '0000', '1111'].join(''),
    });

    // Older unpaid bill (4th oldest -> included in payables and oldestPayableDate, excluded from top-3 recentBills),
    // two newer unpaid bills (one via duplicate party), one paid bill, one voided bill, and one sale bill on a separate customer party.
    await purchaseBill(sup, 'HD-01', '2026-09-01', '5000000');
    const paidDoc = await purchaseBill(sup, 'HD-02', '2026-11-22', '7000000');
    const { proposalId } = await execMfa<{ proposalId: string }>('owner', 'kernel.proposal.request', {
      command: 'finance.supplier_payment.record',
      input: { purchaseDocumentId: paidDoc },
    });
    await execMfa('admin', 'kernel.proposal.approve', { id: proposalId, revision: 1 });
    await purchaseBill(dup, 'HD-03', '2026-11-05', '12000000');
    await purchaseBill(sup, 'HD-04', '2026-11-20', '18000000');
    await purchaseBill(sup, 'HD-FX', '2026-11-21', '25012500', { currency: 'USD', foreignTotal: '1000.5' });
    await purchaseBill(sup, 'HD-VOID', '2026-11-25', '99000000', { voided: true });
    await unguarded((c) =>
      c.query("UPDATE ludy_finance.supplier_payment SET status = 'paid', paid_at = now() WHERE org_id = $1 AND purchase_document_id = $2", [orgId, paidDoc]),
    );

    // Supplier-linked meeting with NO previous meeting and NO deals still produces a non-empty brief (both via kept party and duplicate party).
    const supMeeting = await meeting('rec', 'Họp nhà cung cấp', -15, ['lan', 'viewer', 'branch'], null);
    await linkParty(supMeeting, sup);
    const dupMeeting = await meeting('rec', 'Họp NCC trùng', -14, ['lan'], null);
    await linkParty(dupMeeting, dup);

    const out = await facts('lan', { meetingId: supMeeting });
    expect(out.empty).toBe(false);
    expect(out.customer).toEqual({ partyId: sup, name: 'NCC Phú Thịnh' });
    expect(out.supplier).not.toBeNull();
    expect(out.supplier?.payableCount).toBe(4);
    expect(out.supplier?.payableTotals).toEqual([
      { currency: 'VND', amount: '35000000' },
      { currency: 'USD', amount: '1000.5' },
    ]);
    expect(out.supplier?.omittedCurrencyCount).toBe(0);
    expect(out.supplier?.oldestPayableDate).toBe('2026-09-01');
    expect(out.supplier?.recentBills.map((b) => [b.number, b.date, b.total, b.currency, b.paid])).toEqual([
      ['HD-02', '2026-11-22', '7000000', 'VND', true],
      ['HD-FX', '2026-11-21', '1000.5', 'USD', false],
      ['HD-04', '2026-11-20', '18000000', 'VND', false],
    ]);

    const dupOut = await facts('lan', { meetingId: dupMeeting });
    expect(dupOut.supplier?.payableCount).toBe(4);
    expect(dupOut.supplier?.payableTotals).toEqual(out.supplier?.payableTotals);

    // Customer-only party (sales invoices only) gets supplier: null.
    const cust = await party('Khách mua hàng');
    await purchaseBill(cust, 'BH-01', '2026-11-01', '4000000', { direction: 'sale' });
    const custMeeting = await meeting('rec', 'Họp khách hàng', -12, ['lan'], null);
    await linkParty(custMeeting, cust);
    expect((await facts('lan', { meetingId: custMeeting })).supplier).toBeNull();

    // Viewer role is refused on both meetings.brief.facts and finance.supplier.brief_summary; entity-scoped member and Finance-off runtime fail closed (supplier: null, no error).
    expect(await refuses(facts('viewer', { meetingId: supMeeting }))).toBe('FORBIDDEN');
    expect(await refuses(runtime.query('finance.supplier.brief_summary', { partyId: sup }, { actor: asUser('viewer'), orgId }))).toBe('FORBIDDEN');
    expect((await facts('branch', { meetingId: supMeeting })).supplier).toBeNull();
    expect((await facts('lan', { meetingId: supMeeting }, noCrm)).supplier).toBeNull();

    // Vy cites supplier payable/bill figures and drops fabricated figures without logging or persisting them.
    const vyOut = await brief('lan', { meetingId: supMeeting }, {
      model: answering((f) => [
        { text: 'Hiện còn nợ 35.000.000 VND và 1.000,5 USD từ ngày 01/09/2026.', cites: [f[0]?.n] },
        { text: 'Hóa đơn gần nhất HD-FX ngày 21/11 là 1.000,5 USD.', cites: [f[2]?.n] },
        { text: 'Bịa số 999.000.000 VND.', cites: [f[0]?.n] },
      ]),
    });
    expect(vyOut.state).toBe('written');
    expect(vyOut.sentences.map((s) => s.text)).toEqual([
      'Hiện còn nợ 35.000.000 VND và 1.000,5 USD từ ngày 01/09/2026.',
      'Hóa đơn gần nhất HD-FX ngày 21/11 là 1.000,5 USD.',
    ]);
    expect(vyOut.dropped).toBe(1);
    expect(logged.join('\n')).not.toMatch(/35\.000\.000|18\.000\.000|Phú Thịnh/);
  });

  it('caps supplier payableTotals at 5 currencies (VND first) and reports omittedCurrencyCount when unpaid bills span 6+ currencies (#6320)', async () => {
    const sup = await party('NCC Đa Tiền Tệ');
    await purchaseBill(sup, 'MC-THB', '2026-08-15', '1000000', { currency: 'THB', foreignTotal: '1400' });
    await purchaseBill(sup, 'MC-USD', '2026-09-01', '2500000', { currency: 'USD', foreignTotal: '100' });
    await purchaseBill(sup, 'MC-SGD', '2026-09-10', '3500000', { currency: 'SGD', foreignTotal: '190' });
    await purchaseBill(sup, 'MC-JPY', '2026-09-20', '4500000', { currency: 'JPY', foreignTotal: '27000' });
    await purchaseBill(sup, 'MC-EUR', '2026-10-01', '5500000', { currency: 'EUR', foreignTotal: '210' });
    await purchaseBill(sup, 'MC-AUD', '2026-10-15', '6500000', { currency: 'AUD', foreignTotal: '390' });
    await purchaseBill(sup, 'MC-VND', '2026-11-01', '12000000');

    const multiMeeting = await meeting('rec', 'Họp NCC nhiều ngoại tệ', -10, ['lan'], null);
    await linkParty(multiMeeting, sup);

    const out = await facts('lan', { meetingId: multiMeeting });
    expect(out.supplier).not.toBeNull();
    expect(out.supplier?.payableCount).toBe(7);
    expect(out.supplier?.omittedCurrencyCount).toBe(2);
    expect(out.supplier?.oldestPayableDate).toBe('2026-08-15');
    expect(out.supplier?.payableTotals).toEqual([
      { currency: 'VND', amount: '12000000' },
      { currency: 'AUD', amount: '390' },
      { currency: 'EUR', amount: '210' },
      { currency: 'JPY', amount: '27000' },
      { currency: 'SGD', amount: '190' },
    ]);
    expect(briefLines(out)[0]?.text).toContain('+2 other currencies');
  });

  it('includes customer receivables, overdue totals, oldest overdue date, last paid date, last 3 sales invoices, dual-role independence, fail-closed guards, and Vy citations (#6669)', async () => {
    const today = zonedDate('Asia/Ho_Chi_Minh', Date.now());
    const dOldPaid = addDays(today, -90);
    const dOverdue = addDays(today, -45);
    const dRecentOpen = addDays(today, -10);
    const dPaidReceipt = addDays(today, -5);
    const dReversedReceipt = addDays(today, -1);

    const dual = await party('Đối tác Hai Chiều');
    const dualDup = await party('Đối tác Hai Chiều (trùng)', dual);

    // Dual-role: supplier has 1 unpaid purchase bill AND customer has sales invoices (oldest paid by FIFO, one overdue, one open FX, one voided).
    await purchaseBill(dual, 'PM-01', dRecentOpen, '6000000');
    await saleInvoice(dual, 'BH-01', dOldPaid, '3000000');
    await saleInvoice(dualDup, 'BH-02', dOverdue, '10000000');
    await saleInvoice(dual, 'BH-FX', dRecentOpen, '25000000', { currency: 'USD', foreignTotal: '1000' });
    await saleInvoice(dual, 'BH-VOID', today, '99000000', { voided: true });
    await customerReceipt(dual, dPaidReceipt, '5000000');
    await customerReceipt(dual, dReversedReceipt, '1000000', today);

    // Total 131 balance: 3M + 10M + 25M - 5M = 33M. FIFO newest-first allocates:
    // - BH-FX (25M, 1000 USD, open since -10d < 30d terms)
    // - BH-02 (8M remaining of 10M, overdue since -45d + 30d = -15d)
    // - BH-01 (0 remaining -> paid!)
    const dualMeeting = await meeting('rec', 'Họp đối tác hai chiều', -15, ['lan', 'viewer', 'branch'], null);
    await linkParty(dualMeeting, dual);
    const dupMeeting = await meeting('rec', 'Họp đối tác trùng', -14, ['lan'], null);
    await linkParty(dupMeeting, dualDup);

    const out = await facts('lan', { meetingId: dualMeeting });
    expect(out.empty).toBe(false);
    expect(out.supplier).not.toBeNull();
    expect(out.supplier?.payableCount).toBe(1);
    expect(out.receivable).not.toBeNull();
    expect(out.receivable?.openCount).toBe(2);
    expect(out.receivable?.overdueCount).toBe(1);
    expect(out.receivable?.openTotals).toEqual([
      { currency: 'VND', amount: '8000000' },
      { currency: 'USD', amount: '1000' },
    ]);
    expect(out.receivable?.overdueTotals).toEqual([{ currency: 'VND', amount: '8000000' }]);
    expect(out.receivable?.omittedCurrencyCount).toBe(0);
    expect(out.receivable?.oldestOverdueDate).toBe(addDays(dOverdue, 30));
    expect(out.receivable?.lastPaidDate).toBe(dPaidReceipt);
    expect(out.receivable?.recentInvoices.map((i) => [i.number, i.total, i.currency, i.status])).toEqual([
      ['BH-FX', '1000', 'USD', 'open'],
      ['BH-02', '10000000', 'VND', 'overdue'],
      ['BH-01', '3000000', 'VND', 'paid'],
    ]);

    const dupOut = await facts('lan', { meetingId: dupMeeting });
    expect(dupOut.receivable?.openCount).toBe(2);
    expect(dupOut.receivable?.openTotals).toEqual(out.receivable?.openTotals);

    // Supplier-only party gets receivable: null.
    const supOnly = await party('NCC Chỉ Mua');
    await purchaseBill(supOnly, 'PM-ONLY', dRecentOpen, '4000000');
    const supMeeting = await meeting('rec', 'Họp NCC thuần', -12, ['lan'], null);
    await linkParty(supMeeting, supOnly);
    expect((await facts('lan', { meetingId: supMeeting })).receivable).toBeNull();

    // Viewer role is refused on both meetings.brief.facts and finance.customer.brief_summary; entity-scoped member and Finance-off runtime fail closed (receivable: null, no error).
    expect(await refuses(facts('viewer', { meetingId: dualMeeting }))).toBe('FORBIDDEN');
    expect(await refuses(runtime.query('finance.customer.brief_summary', { partyId: dual }, { actor: asUser('viewer'), orgId }))).toBe('FORBIDDEN');
    expect((await facts('branch', { meetingId: dualMeeting })).receivable).toBeNull();
    expect((await facts('lan', { meetingId: dualMeeting }, noCrm)).receivable).toBeNull();

    // Vy cites customer receivable figures and drops fabricated figures.
    const lines = briefLines(out);
    const recLine = lines.find((l) => l.kind === 'customer_receivable');
    expect(recLine).toBeDefined();
    const vyOut = await brief('lan', { meetingId: dualMeeting }, {
      model: answering((f) => {
        const recFact = f.find((x) => x.kind === 'customer_receivable');
        return [
          { text: `Khách còn 8.000.000 VND quá hạn từ ${addDays(dOverdue, 30)} và 1.000 USD chưa đến hạn.`, cites: [recFact?.n] },
          { text: 'Bịa số 777.000.000 VND.', cites: [recFact?.n] },
        ];
      }),
    });
    expect(vyOut.state).toBe('written');
    expect(vyOut.sentences).toHaveLength(1);
    expect(vyOut.dropped).toBe(1);
  });

  it('caps customer receivable openTotals at 5 currencies (VND first) and reports omittedCurrencyCount (#6669)', async () => {
    const today = zonedDate('Asia/Ho_Chi_Minh', Date.now());
    const d1 = addDays(today, -5);
    const cust = await party('Khách Đa Tiền Tệ');
    await saleInvoice(cust, 'S-THB', d1, '1000000', { currency: 'THB', foreignTotal: '1400' });
    await saleInvoice(cust, 'S-USD', d1, '2500000', { currency: 'USD', foreignTotal: '100' });
    await saleInvoice(cust, 'S-SGD', d1, '3500000', { currency: 'SGD', foreignTotal: '190' });
    await saleInvoice(cust, 'S-JPY', d1, '4500000', { currency: 'JPY', foreignTotal: '27000' });
    await saleInvoice(cust, 'S-EUR', d1, '5500000', { currency: 'EUR', foreignTotal: '210' });
    await saleInvoice(cust, 'S-AUD', d1, '6500000', { currency: 'AUD', foreignTotal: '390' });
    await saleInvoice(cust, 'S-VND', d1, '12000000');

    const m = await meeting('rec', 'Họp khách nhiều ngoại tệ', -10, ['lan'], null);
    await linkParty(m, cust);
    const out = await facts('lan', { meetingId: m });
    expect(out.receivable).not.toBeNull();
    expect(out.receivable?.openCount).toBe(7);
    expect(out.receivable?.omittedCurrencyCount).toBe(2);
    expect(out.receivable?.openTotals).toEqual([
      { currency: 'VND', amount: '12000000' },
      { currency: 'AUD', amount: '390' },
      { currency: 'EUR', amount: '210' },
      { currency: 'JPY', amount: '27000' },
      { currency: 'SGD', amount: '190' },
    ]);
    expect(briefLines(out)[0]?.text).toContain('+2 other currencies');
  });
});
