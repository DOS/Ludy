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
import { SIGNAL_PARTIAL_VIEW_CODE, briefLines, zonedDate, type BriefFacts, type BriefStatus, type Deal, type PipelineStage } from '@ludy/kernel-contract';
import { CredentialVault, DomainError, Runtime, SUBJECT_WRAP_INFO, SubjectVault, parseVaultKey, type QueryContext, type QueryDef } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { addDays, financeCommands, financeQueries } from '@ludy/mod-finance';
import { meetingsCommands, meetingsQueries, setSummaryEnabled } from '@ludy/mod-meetings';
import { signCommands, signQueries } from '@ludy/mod-sign';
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
  let appDb: ReturnType<typeof createDb>;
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
  const linkParty = (meetingId: string, partyId: string, createdAtOffsetSeconds = 0) =>
    sqlAdmin(
      "INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, party_id, created_by, created_at) VALUES ($1, $2, $3, $4, now() + ($5 || ' seconds')::interval)",
      [orgId, meetingId, partyId, users.rec, String(createdAtOffsetSeconds)],
    );
  const linkDeal = (meetingId: string, dealId: string, createdAtOffsetSeconds = 0) =>
    sqlAdmin(
      "INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, deal_id, created_by, created_at) VALUES ($1, $2, $3, $4, now() + ($5 || ' seconds')::interval)",
      [orgId, meetingId, dealId, users.rec, String(createdAtOffsetSeconds)],
    );
  const eraseParty = (partyId: string) =>
    sqlAdmin("UPDATE ludy_kernel.party SET erased_at = now(), name = 'Đã xóa theo yêu cầu' WHERE org_id = $1 AND id = $2", [orgId, partyId]);
  type CrmQueryOverride = (ctx: QueryContext, input: unknown, orig: (ctx: QueryContext, input: unknown) => Promise<unknown>) => Promise<unknown>;
  const runtimeWithCrmOverride = (
    overrides: Partial<Record<'crm.deal.get' | 'crm.deal.list' | 'crm.stage.list', CrmQueryOverride>>,
  ): Runtime => {
    const wrappedCrmQueries = crmQueries.map((q) => {
      const fn = overrides[q.name as keyof typeof overrides];
      if (!fn) return q;
      const orig = q.handler as (ctx: QueryContext, input: unknown) => Promise<unknown>;
      return {
        ...q,
        handler: (ctx: QueryContext, input: unknown) => fn(ctx, input, orig),
      } as unknown as QueryDef<unknown, unknown>;
    });
    return new Runtime(appDb, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...financeCommands, ...meetingsCommands, ...signCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...wrappedCrmQueries, ...financeQueries, ...meetingsQueries, ...signQueries],
    });
  };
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
  // A credit note from a supplier (#7560): a purchase document of a negative total, posted as Dr 331 / Cr 6422 of its amount (journal lines are never negative), so it lowers the supplier's 331 balance.
  async function creditNote(partyId: string, invoiceNumber: string, invoiceDate: string, amount: string): Promise<string> {
    const doc = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
           VALUES ($1, $2, $3, 'K26T', $4, $5::date, 'VND', -($6::numeric), 0, -($6::numeric), 'purchase', $7)`,
          [orgId, doc, partyId, invoiceNumber, invoiceDate, amount, entityId],
        );
        const entry = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, $3::date, $4, 'finance.purchase_document', $5, $6)`,
          [orgId, entry, invoiceDate, `Credit note ${invoiceNumber}`, doc, entityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, '331', $3::numeric, 0, $5, $4), ($1, $2, 2, '6422', 0, $3::numeric, NULL, $4)`,
          [orgId, entry, amount, entityId, partyId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    return doc;
  }
  // A purchase document that asks for nothing (a total of zero), with no entry in the books.
  async function zeroBill(partyId: string, invoiceNumber: string, invoiceDate: string): Promise<string> {
    const doc = randomUUID();
    await unguarded((c) =>
      c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
         VALUES ($1, $2, $3, 'K26T', $4, $5::date, 'VND', 0, 0, 0, 'purchase', $6)`,
        [orgId, doc, partyId, invoiceNumber, invoiceDate, entityId],
      ),
    );
    return doc;
  }
  // 501 suppliers owed 2.000.000 each in one journal entry of the current entity (a single statement, not 501 helper calls): the aging reads the 500 largest balances, so a supplier owed less is beyond its page (#7559, #7560).
  // `tag` names them, so a second call in another entity does not pick the first one's parties up.
  async function bulkSuppliers(tag: string): Promise<void> {
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        const entry = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, '2026-10-01', 'Nhiều nhà cung cấp', 'finance.journal_voucher', $3, $4)`,
          [orgId, entry, randomUUID(), entityId],
        );
        await c.query(
          `INSERT INTO ludy_kernel.party (org_id, id, name, kind) SELECT $1::uuid, gen_random_uuid(), $2::text || ' ' || g, 'organization' FROM generate_series(1, 501) g`,
          [orgId, tag],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           SELECT $1::uuid, $2::uuid, 1, '6422', 1002000000::numeric, 0::numeric, NULL::uuid, $3::uuid
           UNION ALL
           SELECT $1::uuid, $2::uuid, (1 + row_number() OVER (ORDER BY p.id))::int, '331', 0::numeric, 2000000::numeric, p.id, $3::uuid FROM ludy_kernel.party p WHERE p.org_id = $1::uuid AND p.name LIKE $4::text`,
          [orgId, entry, entityId, `${tag} %`],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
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
  // A payment to a supplier the books hold on 331 (#7558, #7559): `account` is the cash or bank account credited ('1111' cash, '1121' bank), `fx` makes it a foreign-currency settlement of one purchase document (a
  // voucher row that names the document, as the cash voucher command writes it). Returns the entry, so a test can reverse it.
  async function supplierPayment(
    partyId: string,
    entryDate: string,
    amount: string,
    opts: { account?: '1111' | '1121'; fx?: { documentId: string; foreignAmount: string; paidVnd?: string } } = {},
  ): Promise<string> {
    const entry = randomUUID();
    const voucher = randomUUID();
    const fx = opts.fx;
    // The dong actually paid: the book value of what was settled (`amount`) unless the settlement was at another rate than the book one (`fx.paidVnd`), when the difference is a loss (Dr 635) or a gain (Cr 515) (#7560).
    const paid = fx?.paidVnd ?? amount;
    const diff = BigInt(paid) - BigInt(amount);
    if (fx) {
      await unguarded((c) =>
        c.query(
          `INSERT INTO ludy_finance.cash_voucher (org_id, id, voucher_type, number, voucher_date, cash_account, party_id, description, amount, fx_settlements)
           VALUES ($1, $2, 'bank_debit', 1 + (SELECT count(*) FROM ludy_finance.cash_voucher WHERE org_id = $1), $3::date, '1121', $4, 'Tra tien nha cung cap bang ngoai te', $5::numeric, $6::jsonb)`,
          [orgId, voucher, entryDate, partyId, paid, JSON.stringify([{ documentId: fx.documentId, currency: 'USD', foreignAmount: fx.foreignAmount, bookRate: '25000', settlementRate: (BigInt(paid) / BigInt(fx.foreignAmount)).toString(), bookVnd: amount, paidVnd: paid, fxDiffAccount: diff > 0n ? '635' : '515', fxDiffVnd: (diff < 0n ? -diff : diff).toString() }])],
        ),
      );
    }
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, $3::date, 'Tra tien nha cung cap', $4, $5, $6)`,
          [orgId, entry, entryDate, fx ? 'finance.cash_voucher' : 'finance.journal_voucher', fx ? voucher : randomUUID(), entityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, '331', $3::numeric, 0, $5, $4), ($1, $2, 2, $6, 0, $7::numeric, NULL, $4)`,
          [orgId, entry, amount, entityId, partyId, opts.account ?? '1121', paid],
        );
        // A settlement at another rate than the book one: the difference is a loss (the dong paid is more than the book value) or a gain (it is less).
        if (diff !== 0n) {
          await c.query(
            `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
             VALUES ($1, $2, 3, $5, $3::numeric, $4::numeric, NULL, $6)`,
            [orgId, entry, diff > 0n ? diff.toString() : '0', diff < 0n ? (-diff).toString() : '0', diff > 0n ? '635' : '515', entityId],
          );
        }
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
    return entry;
  }

  // The reversal of a supplier payment: the same lines the other way round, so the 331 balance and the voucher's activity both undo.
  async function reverseSupplierPayment(entry: string, partyId: string, amount: string, entryDate: string, account: '1111' | '1121' = '1121'): Promise<void> {
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        const rev = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, reverses_entry_id, legal_entity_id)
           VALUES ($1, $2, $3::date, 'Dao tra tien nha cung cap', 'finance.reversal', $4, $5, $6)`,
          [orgId, rev, entryDate, rev, entry, entityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, '331', 0, $3::numeric, $5, $4), ($1, $2, 2, $6, $3::numeric, 0, NULL, $4)`,
          [orgId, rev, amount, entityId, partyId, account],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
  }

  // A second legal entity of the org (#7559): a supplier's bills and payments in it are laid out apart from the first one's, as the aging reads one entity at a time.
  const newEntity = async (name: string): Promise<string> =>
    (await sqlAdmin<{ id: string }>("INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, $2, 'branch', $3) RETURNING id", [orgId, name, users.owner])).rows[0]!.id;
  // Runs the bill and payment helpers against another legal entity, then puts the first one back.
  async function inEntity<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const saved = entityId;
    entityId = id;
    try {
      return await fn();
    } finally {
      entityId = saved;
    }
  }
  // A 331 payment that names no supplier (a manual journal): the aging lowers the largest suppliers' balances by it, the largest first.
  async function unnamedSupplierPayment(entryDate: string, amount: string): Promise<void> {
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        const entry = randomUUID();
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, $3::date, 'Chi trả nhà cung cấp không nêu tên', 'finance.journal_voucher', $4, $5)`,
          [orgId, entry, entryDate, randomUUID(), entityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, '331', $3::numeric, 0, NULL, $4), ($1, $2, 2, '1121', 0, $3::numeric, NULL, $4)`,
          [orgId, entry, amount, entityId],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });
  }
  // What the aging of payables says is open for one legal entity, in the book currency: the sum of its buckets.
  const agingOpenTotal = async (legalEntityId: string): Promise<string> => {
    const aging = await runtime.query<{ buckets: Record<string, string>; undated: string }>('finance.aging', { side: 'payable', legalEntityId }, { actor: asUser('owner'), orgId });
    // Whole dong in these tests, so the sum is exact in BigInt.
    return Object.values(aging.buckets)
      .reduce((sum, amount) => sum + BigInt(amount.replace(/\.0+$/, '')), 0n)
      .toString();
  };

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
    appDb = db;
    const subjectVault = new SubjectVault(new CredentialVault([vaultRoot]).deriveKeys(SUBJECT_WRAP_INFO));
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS, subjectVault, keyedHashRoots: [hashRoot] }).register({
      commands: [...kernelCommands, ...crmCommands, ...financeCommands, ...meetingsCommands, ...signCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...financeQueries, ...meetingsQueries, ...signQueries],
    });
    // A deployment without the CRM, Finance, or Sign module: their queries answer "not installed", and a party is shown with no deals, billing, or eSign facts.
    noCrm = new Runtime(db, { manifests: TEST_MANIFESTS, absentModules: ['crm', 'finance', 'sign'] }).register({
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
    expect(seen).toEqual({ previous: null, decisions: [], items: [], customer: null, deals: [], supplier: null, receivable: null, sign: null, empty: true });
    expect(JSON.stringify(seen)).not.toMatch(/Chốt giá|hợp đồng|báo giá|Á Châu|Gói/);
    // Nor does Vy get anything to write from: no run, no call.
    const runs = (await resultRows()).length;
    expect(await brief('nam', { meetingId: s.current })).toEqual({ state: 'none', errorCode: null, sentences: [], dropped: 0 });
    expect(modelCalls).toBe(0);
    expect((await resultRows()).length).toBe(runs);
    expect((await facts('lan', { meetingId: s.current })).decisions).toHaveLength(2);
  });

  // The retention of a meeting's text ends it for every reader (#7316): the Vietnam day on which it ends is the first day it is gone.
  const expireText = (meetingId: string) => sqlAdmin(`UPDATE ludy_meetings.meeting SET text_retention_date = (timezone('Asia/Ho_Chi_Minh', now()))::date WHERE org_id = $1 AND id = $2`, [orgId, meetingId]);

  it('does not take as the previous meeting one whose text period has ended: the one before it is read, and with none left there is no brief (#7316)', async () => {
    const series = randomUUID();
    const older = await meeting('rec', 'Giao ban tháng trước', -14 * 24 * 60, ['lan'], series);
    const ended = await meeting('rec', 'Giao ban đã hết hạn lưu', -7 * 24 * 60, ['lan'], series);
    const current = await meeting('rec', 'Giao ban tuần này', -10, ['lan'], series);
    await publish(older, ['Quyết định của buổi cũ hơn']);
    await publish(ended, ['Quyết định đã hết hạn lưu']);
    await item(ended, 'Việc của buổi đã hết hạn lưu');
    await expireText(ended);
    const out = await facts('lan', { meetingId: current });
    expect(out.previous).toMatchObject({ meetingId: older, title: 'Giao ban tháng trước' });
    expect(out.decisions).toEqual(['Quyết định của buổi cũ hơn']);
    expect(out.items).toEqual([]);
    expect(JSON.stringify(out)).not.toMatch(/hết hạn lưu/u);
    // A series whose only earlier meeting has ended has nothing to say.
    const lone = randomUUID();
    const gone = await meeting('rec', 'Buổi duy nhất đã hết hạn', -7 * 24 * 60, ['lan'], lone);
    const next = await meeting('rec', 'Buổi sau', -10, ['lan'], lone);
    await publish(gone, ['Quyết định không còn']);
    await expireText(gone);
    expect(await facts('lan', { meetingId: next })).toEqual({ previous: null, decisions: [], items: [], customer: null, deals: [], supplier: null, receivable: null, sign: null, empty: true });
  });

  it('names the previous meeting that has only a draft result and draft items, and lists none of them: only what is published is a fact (#7316)', async () => {
    const series = randomUUID();
    const earlier = await meeting('rec', 'Giao ban tuần trước', -7 * 24 * 60, ['lan'], series);
    const current = await meeting('rec', 'Giao ban tuần này', -10, ['lan'], series);
    await sqlAdmin(`INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage) VALUES ($1, $2, 'Tóm tắt nháp', $3::jsonb, 'manual', 'draft')`, [orgId, earlier, JSON.stringify(['Quyết định nháp chưa đăng'])]);
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, stage, status, task_id, tainted, transcript_seconds)
       VALUES ($1, $2, $3, 'Việc nháp chưa đăng', 'Lan', $4, 'thứ sáu', 'draft', 'suggested', NULL, false, 10)`,
      [orgId, randomUUID(), earlier, users.lan],
    );
    const out = await facts('lan', { meetingId: current });
    expect(out.previous).toMatchObject({ meetingId: earlier });
    expect(out.decisions).toEqual([]);
    expect(out.items).toEqual([]);
    expect(out.empty).toBe(true);
    expect(JSON.stringify(out)).not.toMatch(/nháp/u);
    // Once the result is published, its decisions are the facts.
    await publish(earlier, ['Quyết định đã đăng']);
    expect((await facts('lan', { meetingId: current })).decisions).toEqual(['Quyết định đã đăng']);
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
    expect(await facts('lan', { meetingId: alone })).toEqual({ previous: null, decisions: [], items: [], customer: null, deals: [], supplier: null, receivable: null, sign: null, empty: true });
    const series = randomUUID();
    const first = await meeting('rec', 'Buổi trước trống', -3 * 24 * 60, ['lan'], series);
    const second = await meeting('rec', 'Buổi sau', -10, ['lan'], series);
    await item(first, 'Việc đã xong rồi', 'done');
    const out = await facts('lan', { meetingId: second });
    expect(out).toMatchObject({ decisions: [], items: [], customer: null, deals: [], supplier: null, receivable: null, sign: null, empty: true });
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
    let modelStarted = false;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = () => {
        modelStarted = true;
        resolve();
      };
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: ModelPort = {
      generate: async () => {
        markStarted();
        await gate;
        return { text: JSON.stringify({ sentences: [{ text: 'Buổi trước đã chốt giá gói kế toán 15.000.000 đồng.', cites: [1] }] }), usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const first = brief('lan', { meetingId: s.current }, { model: slow });
    const earlyExit = first.then(
      (res) => (modelStarted ? undefined : Promise.reject(new Error(`first brief resolved before model call started (state: ${res.state})`))),
      (err: unknown) => (modelStarted ? undefined : Promise.reject(err)),
    );
    try {
      await Promise.race([started, earlyExit]);
      expect(await brief('lan', { meetingId: s.current })).toMatchObject({ state: 'written' });
    } finally {
      release();
      await first.catch(() => undefined);
    }
    // The kernel kept one live run per feature: the older run was ended, so its words are not shown.
    expect(await first).toEqual({ state: 'failed', errorCode: 'AI_STOPPED', sentences: [], dropped: 0 });
  });

  it('includes unpaid supplier payables from the books, oldest unpaid date, and last 3 non-voided bills, fails closed for viewer/partial-scope/Finance-off, and lets Vy cite supplier facts (#6298)', async () => {
    const sup = await party('NCC Phú Thịnh');
    const dup = await party('NCC Phú Thịnh (trùng)', sup);
    await execMfa('owner', 'finance.supplier_bank_account.add', {
      partyId: sup,
      bankName: 'Vietcombank',
      accountHolder: 'CONG TY PHU THINH',
      accountNumber: ['9999', '0000', '1111'].join(''),
    });

    // The oldest bill is paid by a manual cash payment of the same amount (the books take the oldest as paid, as the aging does), three newer bills are open (one via the duplicate party), and one bill is
    // voided; a sale bill on a separate customer party comes later.
    await purchaseBill(sup, 'HD-01', '2026-09-01', '5000000');
    await purchaseBill(sup, 'HD-02', '2026-11-22', '7000000');
    await purchaseBill(dup, 'HD-03', '2026-11-05', '12000000');
    await purchaseBill(sup, 'HD-04', '2026-11-20', '18000000');
    await purchaseBill(sup, 'HD-FX', '2026-11-21', '25012500', { currency: 'USD', foreignTotal: '1000.5' });
    await purchaseBill(sup, 'HD-VOID', '2026-11-25', '99000000', { voided: true });
    await supplierPayment(sup, '2026-09-15', '5000000', { account: '1111' });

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
      { currency: 'VND', amount: '37000000' },
      { currency: 'USD', amount: '1000.5' },
    ]);
    expect(out.supplier?.omittedCurrencyCount).toBe(0);
    expect(out.supplier?.oldestPayableDate).toBe('2026-11-05');
    expect(out.supplier?.recentBills.map((b) => [b.number, b.date, b.total, b.currency, b.paid])).toEqual([
      ['HD-02', '2026-11-22', '7000000', 'VND', false],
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
        { text: 'Hiện còn nợ 37.000.000 VND và 1.000,5 USD từ ngày 05/11/2026.', cites: [f[0]?.n] },
        { text: 'Hóa đơn gần nhất HD-FX ngày 21/11 là 1.000,5 USD.', cites: [f[2]?.n] },
        { text: 'Bịa số 999.000.000 VND.', cites: [f[0]?.n] },
      ]),
    });
    expect(vyOut.state).toBe('written');
    expect(vyOut.sentences.map((s) => s.text)).toEqual([
      'Hiện còn nợ 37.000.000 VND và 1.000,5 USD từ ngày 05/11/2026.',
      'Hóa đơn gần nhất HD-FX ngày 21/11 là 1.000,5 USD.',
    ]);
    expect(vyOut.dropped).toBe(1);
    expect(logged.join('\n')).not.toMatch(/37\.000\.000|18\.000\.000|Phú Thịnh/);
    // Nothing of the supplier is stored (#7560): the run keeps counts only, and no figure, bill number or name of the supplier is in any stored row of the brief.
    const stored = await resultRows();
    expect(Object.keys(JSON.parse(stored.at(-1)?.body ?? '{}')).sort()).toEqual(['dropped', 'facts', 'sentences', 'v']);
    expect(JSON.stringify(stored)).not.toMatch(/37\.000\.000|18\.000\.000|1\.000,5|HD-FX|HD-0|Phú Thịnh/);
  });

  it('nets a credit note through the 331 balance and leaves it out of the bill list, and shows a bill of zero as paid (#7560)', async () => {
    const sup = await party('NCC Giảm Giá');
    await purchaseBill(sup, 'CN-01', '2026-10-01', '10000000');
    await creditNote(sup, 'CN-02', '2026-10-20', '4000000');
    await zeroBill(sup, 'CN-00', '2026-10-25');
    const supMeeting = await meeting('rec', 'Họp NCC giảm giá', -15, ['lan'], null);
    await linkParty(supMeeting, sup);
    const supplier = (await facts('lan', { meetingId: supMeeting })).supplier;
    // 10.000.000 billed and a credit note of 4.000.000: the books owe 6.000.000, laid over the one bill, which shows as open (a credit note is no bill of its own, and is not netted as a line of the list).
    expect(supplier).toMatchObject({ payableCount: 1, payableTotals: [{ currency: 'VND', amount: '6000000' }], oldestPayableDate: '2026-10-01' });
    expect(supplier?.recentBills.map((b) => [b.number, b.total, b.paid])).toEqual([['CN-00', '0', true], ['CN-01', '10000000', false]]);
  });

  it('fails closed to supplier: null when Finance is switched off for the org (MODULE_OFF), and reads it again when it is back on (#7560)', async () => {
    const sup = await party('NCC Tắt Tài Chính');
    await purchaseBill(sup, 'OFF-01', '2026-10-01', '3000000');
    const supMeeting = await meeting('rec', 'Họp NCC tắt tài chính', -15, ['lan'], null);
    await linkParty(supMeeting, sup);
    expect((await facts('lan', { meetingId: supMeeting })).supplier).toMatchObject({ payableCount: 1 });
    await execMfa('owner', 'kernel.org.set_app', { module: 'finance', enabled: false });
    try {
      expect((await facts('lan', { meetingId: supMeeting })).supplier).toBeNull();
    } finally {
      await execMfa('owner', 'kernel.org.set_app', { module: 'finance', enabled: true });
    }
    expect((await facts('lan', { meetingId: supMeeting })).supplier).toMatchObject({ payableCount: 1 });
  });

  it('reads what is unpaid from the 331 ledger, whatever paid it: a cash voucher, a bank voucher and a reversed one (#7559)', async () => {
    const sup = await party('NCC Sổ Cái');
    await purchaseBill(sup, 'LG-01', '2026-09-01', '5000000');
    await purchaseBill(sup, 'LG-02', '2026-10-01', '8000000');
    await purchaseBill(sup, 'LG-03', '2026-11-01', '6000000');
    const supMeeting = await meeting('rec', 'Họp NCC sổ cái', -15, ['lan'], null);
    await linkParty(supMeeting, sup);
    const read = async () => (await facts('lan', { meetingId: supMeeting })).supplier;
    const bills = (s: Awaited<ReturnType<typeof read>>) => s?.recentBills.map((b) => [b.number, b.paid]);

    // Nothing paid: all three are open.
    let supplier = await read();
    expect(supplier).toMatchObject({ payableCount: 3, payableTotals: [{ currency: 'VND', amount: '19000000' }], oldestPayableDate: '2026-09-01' });
    expect(bills(supplier)).toEqual([['LG-03', false], ['LG-02', false], ['LG-01', false]]);

    // A manual cash voucher (Dr 331, Cr 111) of the oldest bill's amount: the books take the oldest bill as paid, with no supplier payment record at all.
    await supplierPayment(sup, '2026-09-15', '5000000', { account: '1111' });
    supplier = await read();
    expect(supplier).toMatchObject({ payableCount: 2, payableTotals: [{ currency: 'VND', amount: '14000000' }], oldestPayableDate: '2026-10-01' });
    expect(bills(supplier)).toEqual([['LG-03', false], ['LG-02', false], ['LG-01', true]]);

    // A bank voucher (Dr 331, Cr 112) settles the next one.
    await supplierPayment(sup, '2026-10-10', '8000000', { account: '1121' });
    supplier = await read();
    expect(supplier).toMatchObject({ payableCount: 1, payableTotals: [{ currency: 'VND', amount: '6000000' }], oldestPayableDate: '2026-11-01' });
    expect(bills(supplier)).toEqual([['LG-03', false], ['LG-02', true], ['LG-01', true]]);

    // A part payment leaves the rest of the bill open: 2.000.000 of the last 6.000.000 is paid by the books, 4.000.000 is owed.
    const part = await supplierPayment(sup, '2026-11-10', '2000000');
    supplier = await read();
    expect(supplier).toMatchObject({ payableCount: 1, payableTotals: [{ currency: 'VND', amount: '4000000' }], oldestPayableDate: '2026-11-01' });

    // Reversed, the voucher no longer counts and the bill is open for its full amount again.
    await reverseSupplierPayment(part, sup, '2000000', '2026-11-12');
    supplier = await read();
    expect(supplier).toMatchObject({ payableCount: 1, payableTotals: [{ currency: 'VND', amount: '6000000' }] });

    // Paid in full, the supplier has no open bill and no payable line: the card still lists the bills, all paid.
    const full = await supplierPayment(sup, '2026-11-15', '6000000');
    supplier = await read();
    expect(supplier).toMatchObject({ payableCount: 0, payableTotals: [], oldestPayableDate: null });
    expect(bills(supplier)).toEqual([['LG-03', true], ['LG-02', true], ['LG-01', true]]);
    await reverseSupplierPayment(full, sup, '6000000', '2026-11-16');
    expect(await read()).toMatchObject({ payableCount: 1, payableTotals: [{ currency: 'VND', amount: '6000000' }] });
  });

  it('keeps the unsettled remainder of a partly settled foreign-currency bill, and reopens it when the settlement is reversed (#7558)', async () => {
    const sup = await party('NCC Ngoại Tệ Từng Phần');
    const doc = await purchaseBill(sup, 'FX-01', '2026-10-01', '25000000', { currency: 'USD', foreignTotal: '1000' });
    const supMeeting = await meeting('rec', 'Họp NCC ngoại tệ', -15, ['lan'], null);
    await linkParty(supMeeting, sup);
    const read = async () => (await facts('lan', { meetingId: supMeeting })).supplier;

    expect(await read()).toMatchObject({ payableCount: 1, payableTotals: [{ currency: 'USD', amount: '1000' }] });

    // 400 USD settled (10.000.000 in dong at the book rate): 600 USD is still owed, not "paid".
    const partSettlement = await supplierPayment(sup, '2026-10-20', '10000000', { fx: { documentId: doc, foreignAmount: '400' } });
    let supplier = await read();
    expect(supplier).toMatchObject({ payableCount: 1, payableTotals: [{ currency: 'USD', amount: '600' }], oldestPayableDate: '2026-10-01' });
    expect(supplier?.recentBills.map((b) => [b.number, b.paid])).toEqual([['FX-01', false]]);

    // The rest is settled: nothing owed, the bill is paid.
    const restSettlement = await supplierPayment(sup, '2026-10-25', '15000000', { fx: { documentId: doc, foreignAmount: '600' } });
    supplier = await read();
    expect(supplier).toMatchObject({ payableCount: 0, payableTotals: [] });
    expect(supplier?.recentBills.map((b) => [b.number, b.paid])).toEqual([['FX-01', true]]);

    // The last settlement is reversed: 600 USD is owed again.
    await reverseSupplierPayment(restSettlement, sup, '15000000', '2026-10-26');
    expect(await read()).toMatchObject({ payableCount: 1, payableTotals: [{ currency: 'USD', amount: '600' }] });
    expect(partSettlement).not.toBe(restSettlement);
  });

  it('excludes future-dated and future-posted bills from recentBills so they match payableCount (#7664)', async () => {
    const supOnlyFuture = await party('NCC Hóa Đơn Tương Lai');
    await purchaseBill(supOnlyFuture, 'FUT-ONLY', '2099-01-15', '3000000');
    const futureOnlyMeeting = await meeting('rec', 'Họp NCC tương lai', -15, ['lan'], null);
    await linkParty(futureOnlyMeeting, supOnlyFuture);
    expect((await facts('lan', { meetingId: futureOnlyMeeting })).supplier).toBeNull();

    const supMixed = await party('NCC Hỗn Hợp Ngày');
    await purchaseBill(supMixed, 'POSTED-01', '2026-10-01', '4000000');
    await purchaseBill(supMixed, 'FUT-DATE', '2099-01-15', '9000000');
    // A bill with a past invoice_date whose journal_entry is posted in the future is also not in the books as of today.
    const lateDoc = randomUUID();
    const lateEntry = randomUUID();
    await admin(async (c) => {
      await c.query('BEGIN');
      try {
        await c.query(
          `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
           VALUES ($1, $2, $3, 'K26T', 'FUT-POST', '2026-10-10'::date, 'VND', 7000000, 0, 7000000, 'purchase', $4)`,
          [orgId, lateDoc, supMixed, entityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id)
           VALUES ($1, $2, '2099-01-20'::date, 'Future posted bill', 'finance.purchase_document', $3, $4)`,
          [orgId, lateEntry, lateDoc, entityId],
        );
        await c.query(
          `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id)
           VALUES ($1, $2, 1, '6422', 7000000, 0, NULL, $3), ($1, $2, 2, '331', 0, 7000000, $4, $3)`,
          [orgId, lateEntry, entityId, supMixed],
        );
        await c.query('COMMIT');
      } catch (err) {
        await c.query('ROLLBACK');
        throw err;
      }
    });

    const mixedMeeting = await meeting('rec', 'Họp NCC hỗn hợp ngày', -15, ['lan'], null);
    await linkParty(mixedMeeting, supMixed);
    const supplier = (await facts('lan', { meetingId: mixedMeeting })).supplier;
    expect(supplier).toMatchObject({
      payableCount: 1,
      payableTotals: [{ currency: 'VND', amount: '4000000' }],
      oldestPayableDate: '2026-10-01',
    });
    expect(supplier?.recentBills.map((b) => [b.number, b.total, b.paid])).toEqual([['POSTED-01', '4000000', false]]);
  });

  it('counts the voucher a Ludy payment posts as paid by the books (the approved proposal is real, the bank settlement voucher is posted by a helper), and an approved payment not yet settled as still owed (#7559)', async () => {
    const sup = await party('NCC Qua Ludy');
    await execMfa('owner', 'finance.supplier_bank_account.add', { partyId: sup, bankName: 'Vietcombank', accountHolder: 'CONG TY QUA LUDY', accountNumber: ['8888', '0000', '1111'].join('') });
    const older = await purchaseBill(sup, 'LU-01', '2026-10-01', '6000000');
    const newer = await purchaseBill(sup, 'LU-02', '2026-11-01', '4000000');
    const supMeeting = await meeting('rec', 'Họp NCC qua Ludy', -15, ['lan'], null);
    await linkParty(supMeeting, sup);
    const read = async () => (await facts('lan', { meetingId: supMeeting })).supplier;

    // The payment of the newer bill is asked for and approved: nothing is in the books yet, so both bills are owed.
    const { proposalId } = await execMfa<{ proposalId: string }>('owner', 'kernel.proposal.request', { command: 'finance.supplier_payment.record', input: { purchaseDocumentId: newer } });
    await execMfa('admin', 'kernel.proposal.approve', { id: proposalId, revision: 1 });
    expect(await read()).toMatchObject({ payableCount: 2, payableTotals: [{ currency: 'VND', amount: '10000000' }], oldestPayableDate: '2026-10-01' });

    // The bank settlement posts the voucher (Dr 331, Cr 112) and marks the payment paid (finance.supplier_payment.settle.record does both; the voucher is posted here by the helper). The brief follows the books: the supplier is
    // owed 6.000.000 whichever bill the payment named, and the books lay that balance over the newest bills first, as the aging does, so the older bill is not shown as the paid one.
    await supplierPayment(sup, '2026-11-10', '4000000');
    await unguarded((c) => c.query("UPDATE ludy_finance.supplier_payment SET status = 'paid', paid_at = now() WHERE org_id = $1 AND purchase_document_id = $2", [orgId, newer]));
    const supplier = await read();
    expect(supplier).toMatchObject({ payableCount: 2, payableTotals: [{ currency: 'VND', amount: '6000000' }], oldestPayableDate: '2026-10-01' });
    expect(supplier?.recentBills.map((b) => [b.number, b.paid])).toEqual([['LU-02', false], ['LU-01', false]]);
    expect(older).not.toBe(newer);
  });

  it('keeps the dong of a foreign-currency bill that was paid in part in dong, as the customer brief does, and calls an over-payment nothing owed (#7558, #7559)', async () => {
    const sup = await party('NCC Trả Dong Từng Phần');
    await purchaseBill(sup, 'PD-01', '2026-10-01', '25000000', { currency: 'USD', foreignTotal: '1000' });
    const supMeeting = await meeting('rec', 'Họp NCC trả dong', -15, ['lan'], null);
    await linkParty(supMeeting, sup);
    const read = async () => (await facts('lan', { meetingId: supMeeting })).supplier;
    expect(await read()).toMatchObject({ payableCount: 1, payableTotals: [{ currency: 'USD', amount: '1000' }] });

    // A payment in dong with no foreign settlement: the dong left on the bill is exact, the foreign amount is not (no cut in proportion), so the figure falls back to the book currency.
    await supplierPayment(sup, '2026-10-10', '10000000');
    expect(await read()).toMatchObject({ payableCount: 1, payableTotals: [{ currency: 'VND', amount: '15000000' }], oldestPayableDate: '2026-10-01' });

    // Paid more than the bill was (an advance): the supplier is owed nothing and the bill is paid; the advance is not a negative figure.
    await supplierPayment(sup, '2026-10-20', '20000000');
    const over = await read();
    expect(over).toMatchObject({ payableCount: 0, payableTotals: [], oldestPayableDate: null });
    expect(over?.recentBills.map((b) => [b.number, b.paid])).toEqual([['PD-01', true]]);
  });

  it('lays each legal entity\'s 331 balance over that entity\'s bills apart, and adds the entities up (#7559)', async () => {
    const second = await newEntity('Chi nhánh NCC hai pháp nhân');
    const sup = await party('NCC Hai Pháp Nhân');
    // First entity: an older bill of 3.000.000 paid by a voucher, a newer one of 5.000.000 owed.
    await purchaseBill(sup, 'HP-01', '2026-09-01', '3000000');
    await purchaseBill(sup, 'HP-02', '2026-10-01', '5000000');
    await supplierPayment(sup, '2026-09-10', '3000000');
    // Second entity: one bill of 7.000.000 and 2.000.000 paid, so 5.000.000 is owed there. The balance of one entity never pays the bills of the other.
    await inEntity(second, async () => {
      await purchaseBill(sup, 'HP-03', '2026-11-01', '7000000');
      await supplierPayment(sup, '2026-11-05', '2000000');
    });
    const supMeeting = await meeting('rec', 'Họp NCC hai pháp nhân', -15, ['lan'], null);
    await linkParty(supMeeting, sup);
    const supplier = (await facts('lan', { meetingId: supMeeting })).supplier;
    expect(supplier).toMatchObject({ payableCount: 2, payableTotals: [{ currency: 'VND', amount: '10000000' }], oldestPayableDate: '2026-10-01' });
    expect(supplier?.recentBills.map((b) => [b.number, b.paid]).sort()).toEqual([['HP-01', true], ['HP-02', false], ['HP-03', false]]);
  });

  it('gives, per supplier, the amount the aging of payables reads: a plain voucher, a payment the bank settlement of Ludy posts, a payment that names no supplier, and a second supplier that takes the unnamed one (#7559)', async () => {
    const entity = await newEntity('Chi nhánh đối chiếu sổ tuổi nợ');
    const small = await party('NCC Đối Chiếu Nhỏ');
    const large = await party('NCC Đối Chiếu Lớn');
    await inEntity(entity, async () => {
      // The small supplier: 6.000.000 + 5.000.000 + 8.000.000 owed; a plain cash voucher of 5.000.000 and the voucher that a Ludy bank settlement of the newest bill posts (8.000.000) leave 6.000.000.
      await purchaseBill(small, 'DC-01', '2026-09-01', '6000000');
      await purchaseBill(small, 'DC-02', '2026-10-01', '5000000');
      await purchaseBill(small, 'DC-03', '2026-11-01', '8000000');
      await supplierPayment(small, '2026-09-20', '5000000', { account: '1111' });
      await supplierPayment(small, '2026-11-10', '8000000');
      // The large supplier owes 30.000.000; a 4.000.000 payment that names no supplier lowers the largest balance, so it is this one's 26.000.000 the aging reads.
      await purchaseBill(large, 'DL-01', '2026-10-15', '30000000');
      await unnamedSupplierPayment('2026-11-12', '4000000');
    });
    const smallOrLarge = (supplier: { payableTotals: Array<{ currency: string; amount: string }> } | null | undefined): string => supplier?.payableTotals.find((t) => t.currency === 'VND')?.amount ?? '0';
    const read = async (partyId: string, title: string) => {
      const m = await meeting('rec', title, -15, ['lan'], null);
      await linkParty(m, partyId);
      return (await facts('lan', { meetingId: m })).supplier;
    };
    const smallBrief = await read(small, 'Họp đối chiếu nhỏ');
    const largeBrief = await read(large, 'Họp đối chiếu lớn');
    expect(smallBrief).toMatchObject({ payableCount: 1, payableTotals: [{ currency: 'VND', amount: '6000000' }], oldestPayableDate: '2026-11-01' });
    expect(largeBrief).toMatchObject({ payableCount: 1, payableTotals: [{ currency: 'VND', amount: '26000000' }], oldestPayableDate: '2026-10-15' });
    // The aging of the same entity says the same, in one figure and for each supplier: the two suppliers' open amounts together, the amount each holds past due (every bill here is past its 30 days), and nothing it cannot date.
    expect(await agingOpenTotal(entity)).toBe('32000000');
    const aging = await runtime.query<{ undated: string; overdue: { parties: Array<{ name: string | null; amount: string }> } }>('finance.aging', { side: 'payable', legalEntityId: entity }, { actor: asUser('owner'), orgId });
    expect(aging.undated).toBe('0');
    expect(aging.overdue.parties).toEqual([
      { name: 'NCC Đối Chiếu Lớn', amount: smallOrLarge(largeBrief) },
      { name: 'NCC Đối Chiếu Nhỏ', amount: smallOrLarge(smallBrief) },
    ]);
  });

  it('reads the own 331 balance of a supplier that ranks beyond the 500 largest balances of its entity, as owed, not as paid (#7559)', async () => {
    const entity = await newEntity('Chi nhánh nhiều nhà cung cấp');
    const small = await party('NCC Hạng Cuối');
    await inEntity(entity, async () => {
      await bulkSuppliers('NCC hàng loạt');
      await purchaseBill(small, 'HL-01', '2026-10-05', '1000000');
    });
    const supMeeting = await meeting('rec', 'Họp NCC hạng cuối', -15, ['lan'], null);
    await linkParty(supMeeting, small);
    const supplier = (await facts('lan', { meetingId: supMeeting })).supplier;
    expect(supplier).toMatchObject({ payableCount: 1, payableTotals: [{ currency: 'VND', amount: '1000000' }], oldestPayableDate: '2026-10-05' });
    expect(supplier?.recentBills.map((b) => [b.number, b.paid])).toEqual([['HL-01', false]]);
  });

  it('lets a supplier beyond the 500 largest balances keep its own balance when a payment that names no supplier is also in the books (#7560)', async () => {
    const entity = await newEntity('Chi nhánh nhiều nhà cung cấp và thanh toán không tên');
    const small = await party('NCC Hạng Cuối Có Thanh Toán Không Tên');
    await inEntity(entity, async () => {
      await bulkSuppliers('NCC loạt hai');
      await purchaseBill(small, 'HU-01', '2026-10-05', '1000000');
      // 4.000.000 that names no supplier lowers the two largest balances of the page (by the aging's order); the supplier beyond the page is not on it, so the payment did not reach it.
      await unnamedSupplierPayment('2026-11-12', '4000000');
    });
    const supMeeting = await meeting('rec', 'Họp NCC hạng cuối có thanh toán không tên', -15, ['lan'], null);
    await linkParty(supMeeting, small);
    const supplier = (await facts('lan', { meetingId: supMeeting })).supplier;
    expect(supplier).toMatchObject({ payableCount: 1, payableTotals: [{ currency: 'VND', amount: '1000000' }], oldestPayableDate: '2026-10-05' });
  });

  it('spills a payment that names no supplier across suppliers, largest first, and breaks a tie by party as the aging does: each supplier shows the aging figure (#7560)', async () => {
    const entity = await newEntity('Chi nhánh thanh toán không tên tràn');
    const names = ['NCC Tràn Một', 'NCC Tràn Hai', 'NCC Tràn Ba', 'NCC Tràn Bốn'];
    const [one, two, three, four] = await Promise.all(names.map((name) => party(name)));
    await inEntity(entity, async () => {
      // 20.000.000, two of 12.000.000 (a tie) and 3.000.000 are owed. A payment of 35.000.000 that names no supplier is larger than the largest balance: it takes the first one whole (20.000.000), the next one whole (12.000.000), and
      // 3.000.000 of the one after (the tie broken by party), so what is left is 9.000.000 on one of the tied suppliers and the 3.000.000 of the smallest.
      await purchaseBill(one!, 'TR-01', '2026-10-01', '20000000');
      await purchaseBill(two!, 'TR-02', '2026-10-02', '12000000');
      await purchaseBill(three!, 'TR-03', '2026-10-03', '12000000');
      await purchaseBill(four!, 'TR-04', '2026-10-04', '3000000');
      await unnamedSupplierPayment('2026-11-12', '35000000');
    });
    const read = async (partyId: string, title: string) => {
      const m = await meeting('rec', title, -15, ['lan'], null);
      await linkParty(m, partyId);
      return (await facts('lan', { meetingId: m })).supplier;
    };
    const amountOf = (supplier: { payableTotals: Array<{ currency: string; amount: string }> } | null | undefined): string => supplier?.payableTotals.find((t) => t.currency === 'VND')?.amount ?? '0';
    const briefs = [await read(one!, 'Họp tràn một'), await read(two!, 'Họp tràn hai'), await read(three!, 'Họp tràn ba'), await read(four!, 'Họp tràn bốn')];
    const figures = briefs.map(amountOf);
    expect(figures[0]).toBe('0');
    expect([figures[1], figures[2]].sort()).toEqual(['0', '9000000']);
    expect(figures[3]).toBe('3000000');
    expect(briefs[0]).toMatchObject({ payableCount: 0, payableTotals: [] });
    // The aging of the same entity: 12.000.000 open in all, and the same figure for each supplier that has one.
    expect(await agingOpenTotal(entity)).toBe('12000000');
    const aging = await runtime.query<{ overdue: { parties: Array<{ name: string | null; amount: string }> } }>('finance.aging', { side: 'payable', legalEntityId: entity }, { actor: asUser('owner'), orgId });
    const byName = new Map(aging.overdue.parties.map((p) => [p.name, p.amount]));
    names.forEach((name, index) => expect(byName.get(name) ?? '0', name).toBe(figures[index]));
  });

  it('reads a foreign bill part-settled at another rate than the book one as the foreign remainder, and its dong as the aging reads it (#7560)', async () => {
    const entity = await newEntity('Chi nhánh ngoại tệ tỷ giá khác');
    const sup = await party('NCC Ngoại Tệ Tỷ Giá Khác');
    let doc = '';
    await inEntity(entity, async () => {
      // 1.000 USD at the book rate 25.000 is 25.000.000 dong. 400 USD are settled at 26.000: 10.400.000 dong leave the bank, 10.000.000 of the book value is cleared and 400.000 is the loss. A reading that prorated by the dong
      // paid would say 584 USD are left; the foreign amount the settlement names says 600.
      doc = await purchaseBill(sup, 'XR-01', '2026-10-01', '25000000', { currency: 'USD', foreignTotal: '1000' });
      await supplierPayment(sup, '2026-10-20', '10000000', { fx: { documentId: doc, foreignAmount: '400', paidVnd: '10400000' } });
    });
    const supMeeting = await meeting('rec', 'Họp NCC ngoại tệ tỷ giá khác', -15, ['lan'], null);
    await linkParty(supMeeting, sup);
    const supplier = (await facts('lan', { meetingId: supMeeting })).supplier;
    expect(supplier).toMatchObject({ payableCount: 1, payableTotals: [{ currency: 'USD', amount: '600' }], oldestPayableDate: '2026-10-01' });
    expect(supplier?.recentBills.map((b) => [b.number, b.paid])).toEqual([['XR-01', false]]);
    // Parity with the aging: it reads the book currency, 15.000.000 dong, which is the 600 USD at the book rate of 25.000.
    expect(await agingOpenTotal(entity)).toBe('15000000');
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

  it('includes matched eSign contracts and confirmed obligations, enforces hr_contract & meeting_minutes confidentiality, excludes proposal_json & superseded obligations, refuses viewer/sign-off, and leaks zero PII (#6675)', async () => {
    const today = zonedDate('Asia/Ho_Chi_Minh', Date.now());
    const dExpired = addDays(today, -2);
    const dSoon = addDays(today, 10);
    const dFutureExpiry = addDays(today, 45);
    const dOverdueItem = addDays(today, -3);
    const dUpcomingItem = addDays(today, 7);

    const signFileId = randomUUID();
    const signSha = 'a'.repeat(64);
    const signKey = `org/${orgId}/${signSha}`;
    const signGen = `content:${signSha}`;
    await sqlAdmin(
      `INSERT INTO ludy_kernel.file (org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by)
       VALUES ($1, $2, $3, $4, $5, 'contract.pdf', 'application/pdf', 1024, 'sign_document', $6)`,
      [orgId, signFileId, signSha, signKey, signGen, users.owner],
    );

    const tplId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_sign.template (org_id, id, title, source_file_id, source_storage_key, source_generation, source_sha256, inspect_status, page_count, status, created_by)
       VALUES ($1, $2, 'Mẫu hợp đồng', $3, $4, $5, $6, 'passed', 1, 'active', $7)`,
      [orgId, tplId, signFileId, signKey, signGen, signSha, users.owner],
    );

    const partyEmail = 'hopdong.sao@example.test';
    const partyPhone = '0900000222';
    const signerPhone = '0900000111';
    const pKept = (
      await sqlAdmin<{ id: string }>(
        "INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone, tax_code) VALUES ($1, 'Công ty Sao Sáng', 'organization', $2, $3, '0312345678') RETURNING id",
        [orgId, partyEmail, partyPhone],
      )
    ).rows[0]!.id;
    const pDup = (
      await sqlAdmin<{ id: string }>(
        "INSERT INTO ludy_kernel.party (org_id, name, kind, email, duplicate_of) VALUES ($1, 'Công ty Sao Sáng (trùng)', 'organization', 'dup.sao@example.test', $2) RETURNING id",
        [orgId, pKept],
      )
    ).rows[0]!.id;
    // Separate party with NULL/empty email must NEVER match signers that have NULL/empty emails.
    const pNoEmail = (
      await sqlAdmin<{ id: string }>(
        "INSERT INTO ludy_kernel.party (org_id, name, kind, email) VALUES ($1, 'Công ty Không Email', 'organization', '') RETURNING id",
        [orgId],
      )
    ).rows[0]!.id;

    async function insertEnvelope(opts: {
      title: string;
      status: 'draft' | 'sent' | 'in_progress' | 'completed' | 'declined' | 'voided' | 'expired';
      sourceKind?: 'standalone' | 'hr_contract' | 'meeting_minutes';
      sourceId?: string | null;
      createdBy?: string | undefined;
      expiresAt?: string | null;
      completedAt?: string | null;
      signers?: Array<{ email: string | null; phone?: string | null; role?: 'signer' | 'cc'; status?: string }>;
    }): Promise<string> {
      const envId = randomUUID();
      await sqlAdmin(
        `INSERT INTO ludy_sign.envelope (
           org_id, id, title, status, routing_mode, source_kind, source_id, source_file_id,
           source_storage_key, source_generation, source_sha256, inspect_status, page_count,
           expires_at, sent_at, completed_at, created_by
         ) VALUES ($1, $2, $3, $4, 'parallel', $5, $6, $7, $8, $9, $10, 'passed', 1, $11::timestamptz, now(), $12::timestamptz, $13)`,
        [
          orgId,
          envId,
          opts.title,
          opts.status,
          opts.sourceKind ?? 'standalone',
          opts.sourceId ?? null,
          signFileId,
          signKey,
          signGen,
          signSha,
          opts.expiresAt ?? null,
          opts.completedAt ?? null,
          opts.createdBy ?? users.owner,
        ],
      );
      for (const [idx, s] of (opts.signers ?? []).entries()) {
        await sqlAdmin(
          `INSERT INTO ludy_sign.signer (
             org_id, envelope_id, routing_order, signer_role, role_label, name, email, phone, delivery_mode, status
           ) VALUES ($1, $2, $3, $4, 'Bên B', $5, $6, $7, 'link', $8)`,
          [
            orgId,
            envId,
            idx + 1,
            s.role ?? 'signer',
            `Người ký ${idx + 1}`,
            s.email,
            s.phone ?? null,
            s.status ?? 'pending',
          ],
        );
      }
      return envId;
    }

    // 1. Active in_progress matched by case-insensitive + whitespace-trimmed email (1 of 2 non-cc signed; 1 cc ignored).
    const activeEnv = await insertEnvelope({
      title: 'Hợp đồng dịch vụ 2026',
      status: 'in_progress',
      expiresAt: `${dSoon}T10:00:00.000Z`,
      signers: [
        { email: `  ${partyEmail.toUpperCase()}  `, phone: signerPhone, status: 'signed' },
        { email: 'internal.signer@example.test', status: 'pending' },
        { email: 'observer.cc@example.test', role: 'cc', status: 'pending' },
      ],
    });

    // 2. Completed envelope matched via bulk_send_recipient.crm_party_id on the duplicate party (with confirmed obligation).
    const bulkEnv = await insertEnvelope({
      title: 'Hợp đồng khung (bulk)',
      status: 'completed',
      completedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
      signers: [{ email: null, status: 'signed' }],
    });
    const bulkId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_sign.bulk_send (org_id, id, template_id, title, target_role_key, delivery_mode, recipient_count, created_by)
       VALUES ($1, $2, $3, 'Lô gửi mẫu', 'client', 'link', 1, $4)`,
      [orgId, bulkId, tplId, users.owner],
    );
    await sqlAdmin(
      `INSERT INTO ludy_sign.bulk_send_recipient (org_id, bulk_send_id, row_index, recipient_name, crm_party_id, envelope_id, status)
       VALUES ($1, $2, 1, 'Sao Sáng', $3, $4, 'sent')`,
      [orgId, bulkId, pDup, bulkEnv],
    );
    await sqlAdmin(
      `INSERT INTO ludy_sign.envelope_obligation (
         org_id, envelope_id, status, expiry_date, renewal_notice_days, auto_renew,
         contract_value, currency, obligations_json, proposal_json, confirmed_by, confirmed_at, created_by
       ) VALUES ($1, $2, 'confirmed', $3::date, 15, true, 120000000.5000, 'VND', $4::jsonb, $5::jsonb, $6, now(), $6)`,
      [
        orgId,
        bulkEnv,
        dFutureExpiry,
        JSON.stringify([
          { id: 'ob-1', title: 'Nộp biên bản nghiệm thu', dueDate: dOverdueItem, status: 'pending', pageNumber: 1, quoteExcerpt: 'q1', proposedByAi: false },
          { id: 'ob-2', title: 'Thanh toán đợt 2', dueDate: dUpcomingItem, status: 'pending', pageNumber: 1, quoteExcerpt: 'q2', proposedByAi: false },
          { id: 'ob-done', title: 'Đã bàn giao', dueDate: dOverdueItem, status: 'completed', pageNumber: 1, quoteExcerpt: 'q3', proposedByAi: false },
        ]),
        JSON.stringify({ contractValue: '999999999', obligations: [{ id: 'tainted', title: 'TAINTED_PROPOSAL_NEVER_SHOW', dueDate: dUpcomingItem, status: 'pending', pageNumber: 1, quoteExcerpt: 'x', proposedByAi: true }] }),
        users.owner,
      ],
    );

    // 3. Unconfirmed AI proposal ONLY (status = 'proposed'): proposal_json must NEVER surface!
    const proposedOnlyEnv = await insertEnvelope({
      title: 'Hợp đồng chỉ có AI đề xuất',
      status: 'completed',
      completedAt: new Date(Date.now() - 10 * 86_400_000).toISOString(),
      signers: [{ email: 'dup.sao@example.test', status: 'signed' }],
    });
    await sqlAdmin(
      `INSERT INTO ludy_sign.envelope_obligation (
         org_id, envelope_id, status, proposal_json, created_by
       ) VALUES ($1, $2, 'proposed', $3::jsonb, $4)`,
      [
        orgId,
        proposedOnlyEnv,
        JSON.stringify({
          contractValue: '888888888',
          currency: 'USD',
          obligations: [{ id: 'ai-1', title: 'UNCONFIRMED_TAINTED_OBLIGATION', dueDate: dUpcomingItem, status: 'pending', pageNumber: 1, quoteExcerpt: 'x', proposedByAi: true }],
        }),
        users.owner,
      ],
    );

    // 4. Superseded confirmed obligation: must NEVER surface!
    const supersededEnv = await insertEnvelope({
      title: 'Hợp đồng cũ đã bị thay thế',
      status: 'completed',
      completedAt: new Date(Date.now() - 30 * 86_400_000).toISOString(),
      signers: [{ email: partyEmail, status: 'signed' }],
    });
    await sqlAdmin(
      `INSERT INTO ludy_sign.envelope_obligation (
         org_id, envelope_id, status, expiry_date, renewal_notice_days, auto_renew,
         contract_value, currency, obligations_json, superseded_by_envelope_id, superseded_at, confirmed_by, confirmed_at, created_by
       ) VALUES ($1, $2, 'confirmed', $3::date, 10, false, 50000000, 'VND', $4::jsonb, $5, now(), $6, now(), $6)`,
      [
        orgId,
        supersededEnv,
        dFutureExpiry,
        JSON.stringify([{ id: 'sup-1', title: 'SUPERSEDED_OBLIGATION_HIDDEN', dueDate: dOverdueItem, status: 'pending', pageNumber: 1, quoteExcerpt: 'x', proposedByAi: false }]),
        bulkEnv,
        users.owner,
      ],
    );

    // 5. Expired sent envelope: must be excluded from active contracts!
    await insertEnvelope({
      title: 'Hợp đồng đã quá hạn ký',
      status: 'sent',
      expiresAt: `${dExpired}T10:00:00.000Z`,
      signers: [{ email: partyEmail, status: 'pending' }],
    });

    // 6. Confidential hr_contract created by owner: visible to owner, INVISIBLE to lan (member).
    const hrEnv = await insertEnvelope({
      title: 'HR_SECRET_SALARY_CONTRACT',
      status: 'sent',
      sourceKind: 'hr_contract',
      createdBy: users.owner,
      expiresAt: `${addDays(today, 2)}T10:00:00.000Z`,
      signers: [{ email: partyEmail, status: 'pending' }],
    });
    await sqlAdmin(
      `INSERT INTO ludy_sign.envelope_obligation (
         org_id, envelope_id, status, expiry_date, contract_value, currency, obligations_json, confirmed_by, confirmed_at, created_by
       ) VALUES ($1, $2, 'confirmed', $3::date, 30000000, 'VND', '[]'::jsonb, $4, now(), $4)`,
      [orgId, hrEnv, dFutureExpiry, users.owner],
    );

    // 7. Confidential meeting_minutes envelope for an attendees-only meeting NOT shared with lan (only rec; even owner cannot read).
    const secretMinutesMeeting = await meeting('rec', 'Cuộc họp kín', -20, ['rec'], null);
    await publish(secretMinutesMeeting, ['Nội dung mật']);
    const hiddenMinutesEnv = await insertEnvelope({
      title: 'MINUTES_SECRET_UNSHARED',
      status: 'sent',
      sourceKind: 'meeting_minutes',
      sourceId: secretMinutesMeeting,
      createdBy: users.rec,
      expiresAt: `${addDays(today, 3)}T10:00:00.000Z`,
      signers: [{ email: partyEmail, status: 'pending' }],
    });
    const hiddenMinutesCompletedEnv = await insertEnvelope({
      title: 'MINUTES_SECRET_COMPLETED_UNSHARED',
      status: 'completed',
      sourceKind: 'meeting_minutes',
      sourceId: secretMinutesMeeting,
      createdBy: users.rec,
      completedAt: new Date(Date.now() - 86_400_000).toISOString(),
      signers: [{ email: partyEmail, status: 'signed' }],
    });
    await sqlAdmin(
      `INSERT INTO ludy_sign.envelope_obligation (
         org_id, envelope_id, status, expiry_date, contract_value, currency, obligations_json, confirmed_by, confirmed_at, created_by
       ) VALUES ($1, $2, 'confirmed', $3::date, 40000000, 'VND', '[]'::jsonb, $4, now(), $4)`,
      [orgId, hiddenMinutesCompletedEnv, dFutureExpiry, users.rec],
    );
    // Shared meeting_minutes envelope where lan IS a reader -> visible to lan!
    const sharedMinutesMeeting = await meeting('rec', 'Cuộc họp chia sẻ', -18, ['rec', 'lan'], null);
    await publish(sharedMinutesMeeting, ['Biên bản đã chia sẻ']);
    await insertEnvelope({
      title: 'Biên bản họp đã chia sẻ',
      status: 'sent',
      sourceKind: 'meeting_minutes',
      sourceId: sharedMinutesMeeting,
      createdBy: users.rec,
      expiresAt: `${dSoon}T10:00:00.000Z`,
      signers: [{ email: partyEmail, status: 'pending' }],
    });

    // Empty-email envelope: must NEVER match pNoEmail.
    await insertEnvelope({
      title: 'Hợp đồng không email',
      status: 'sent',
      signers: [{ email: null, status: 'pending' }],
    });

    // Meeting for lan & viewer linked ONLY to pKept (or pDup), with NO previous meeting and NO deals.
    const signMeeting = await meeting('rec', 'Họp rà soát hợp đồng', -5, ['lan', 'viewer', 'owner'], null);
    await linkParty(signMeeting, pKept);

    const lanOut = await facts('lan', { meetingId: signMeeting });
    expect(lanOut.empty).toBe(false);
    expect(lanOut.sign).not.toBeNull();
    expect(lanOut.sign?.contracts).toHaveLength(3);
    // Active contracts prioritized (activeEnv + visibleMinutesEnv) plus latest completed (proposedOnlyEnv).
    const lanTitles = lanOut.sign?.contracts.map((c) => c.title) ?? [];
    expect(lanTitles).toContain('Hợp đồng dịch vụ 2026');
    expect(lanTitles).toContain('Biên bản họp đã chia sẻ');
    expect(lanTitles).not.toContain('Hợp đồng đã quá hạn ký');
    expect(lanTitles).not.toContain('HR_SECRET_SALARY_CONTRACT');
    expect(lanTitles).not.toContain('MINUTES_SECRET_UNSHARED');
    expect(lanTitles).not.toContain('MINUTES_SECRET_COMPLETED_UNSHARED');

    const activeSummary = lanOut.sign?.contracts.find((c) => c.id === activeEnv);
    expect(activeSummary).toMatchObject({
      status: 'in_progress',
      signedCount: 1,
      signerCount: 2,
    });

    // Obligations: ONLY confirmed non-superseded visible obligation (bulkEnv), never proposal_json or supersededEnv!
    expect(lanOut.sign?.obligations).toHaveLength(1);
    expect(lanOut.sign?.obligations[0]).toMatchObject({
      envelopeId: bulkEnv,
      title: 'Hợp đồng khung (bulk)',
      expiryDate: dFutureExpiry,
      renewalNoticeDate: addDays(dFutureExpiry, -15),
      autoRenew: true,
      contractValue: '120000000.5',
      currency: 'VND',
      pendingCount: 2,
      overdueCount: 1,
    });
    expect(lanOut.sign?.obligations[0]?.pendingItems.map((i) => [i.title, i.overdue])).toEqual([
      ['Nộp biên bản nghiệm thu', true],
      ['Thanh toán đợt 2', false],
    ]);

    const serialized = JSON.stringify(lanOut.sign);
    const linesText = briefLines(lanOut).map((l) => l.text).join('\n');
    for (const secret of [
      'HR_SECRET_SALARY_CONTRACT',
      'MINUTES_SECRET_UNSHARED',
      'MINUTES_SECRET_COMPLETED_UNSHARED',
      'TAINTED_PROPOSAL_NEVER_SHOW',
      'UNCONFIRMED_TAINTED_OBLIGATION',
      'SUPERSEDED_OBLIGATION_HIDDEN',
      '999999999',
      '888888888',
      partyEmail,
      'dup.sao@example.test',
      'internal.signer@example.test',
      'observer.cc@example.test',
      partyPhone,
      signerPhone,
      '0312345678',
    ]) {
      expect(serialized).not.toContain(secret);
      expect(linesText).not.toContain(secret);
    }

    // Owner CAN see HR_SECRET_SALARY_CONTRACT, and still NEVER sees hidden meeting_minutes (rec-only, owner not reader)
    // wait: owner is not a reader on secretMinutesMeeting, and meeting_minutes checks reader scope even for owner!
    const ownerOut = await facts('owner', { meetingId: signMeeting });
    expect(ownerOut.sign?.contracts.map((c) => c.title)).toContain('HR_SECRET_SALARY_CONTRACT');
    expect(ownerOut.sign?.contracts.map((c) => c.title)).not.toContain('MINUTES_SECRET_UNSHARED');
    expect(ownerOut.sign?.contracts.map((c) => c.id)).not.toContain(hiddenMinutesEnv);

    // Duplicate party meeting resolves the same eSign summary.
    const dupSignMeeting = await meeting('rec', 'Họp trùng hợp đồng', -4, ['lan'], null);
    await linkParty(dupSignMeeting, pDup);
    const dupOut = await facts('lan', { meetingId: dupSignMeeting });
    expect(dupOut.sign?.obligations.map((o) => o.envelopeId)).toEqual([bulkEnv]);

    // Empty-email party gets sign: null.
    const noEmailMeeting = await meeting('rec', 'Họp không email', -3, ['lan'], null);
    await linkParty(noEmailMeeting, pNoEmail);
    expect((await facts('lan', { meetingId: noEmailMeeting })).sign).toBeNull();

    // Viewer role is refused on both meetings.brief.facts and sign.party.brief_summary.
    expect(await refuses(facts('viewer', { meetingId: signMeeting }))).toBe('FORBIDDEN');
    expect(await refuses(runtime.query('sign.party.brief_summary', { partyId: pKept }, { actor: asUser('viewer'), orgId }))).toBe('FORBIDDEN');

    // Absent module runtime (noCrm) and sign disabled via kernel.org.set_app both fail closed to sign: null.
    expect((await facts('lan', { meetingId: signMeeting }, noCrm)).sign).toBeNull();
    await execMfa('owner', 'kernel.org.set_app', { module: 'sign', enabled: false });
    try {
      expect((await facts('lan', { meetingId: signMeeting })).sign).toBeNull();
    } finally {
      await execMfa('owner', 'kernel.org.set_app', { module: 'sign', enabled: true });
    }

    // Vy cites numbered sign_contract and sign_obligation lines and drops fabricated figures.
    const vyOut = await brief('lan', { meetingId: signMeeting }, {
      model: answering((f) => {
        const contractFact = f.find((x) => x.kind === 'sign_contract' && x.text.includes('1 of 2'));
        const oblFact = f.find((x) => x.kind === 'sign_obligation');
        return [
          { text: 'Hợp đồng dịch vụ đã có 1 trên 2 người ký.', cites: [contractFact?.n] },
          { text: `Hợp đồng khung trị giá 120.000.000,5 VND hết hạn ${dFutureExpiry}.`, cites: [oblFact?.n] },
          { text: 'Bịa thêm 999.000.000 VND.', cites: [oblFact?.n] },
        ];
      }),
    });
    expect(vyOut.state).toBe('written');
    expect(vyOut.sentences).toHaveLength(2);
    expect(vyOut.dropped).toBe(1);
  });

  it('excludes erased parties and scans all party links then deal links before falling back to previousId (#10161)', async () => {
    const today = zonedDate('Asia/Ho_Chi_Minh', Date.now());
    const dRecent = addDays(today, -5);

    const pErased = await party('Khách Đã Xóa 10161');
    await deal(pErased, 'Cơ hội khách đã xóa', '11000000');
    await purchaseBill(pErased, 'ER-01', dRecent, '4000000');
    await eraseParty(pErased);

    // Erased party alone yields no customer, no deals, no supplier summary, and an empty brief.
    const mErasedOnly = await meeting('rec', 'Họp khách đã xóa', -20, ['lan'], null);
    await linkParty(mErasedOnly, pErased);
    const erasedOnly = await facts('lan', { meetingId: mErasedOnly });
    expect(erasedOnly).toEqual({
      previous: null,
      decisions: [],
      items: [],
      customer: null,
      deals: [],
      supplier: null,
      receivable: null,
      sign: null,
      empty: true,
    });
    expect(JSON.stringify(erasedOnly)).not.toContain('Đã xóa theo yêu cầu');

    // Recurring series helper so each subcase's previousMeetingOf resolves cleanly to a meeting linked to pPrev.
    const pPrev = await party('Khách Buổi Trước 10161');
    const prevDeal = await deal(pPrev, 'Gói buổi trước', '7000000');
    async function seedPrevSeries(): Promise<string> {
      const s = randomUUID();
      const prev = await meeting('rec', 'Chuỗi 10161 buổi trước', -7 * 24 * 60, ['lan'], s);
      await publish(prev, ['Chốt kế hoạch chuỗi 10161']);
      await linkParty(prev, pPrev);
      return s;
    }

    // First party link is erased, second party link is live: resolves the second party without jumping to previousId.
    const pLiveSecond = await party('Khách Hợp Lệ Thứ Hai 10161');
    const liveSecondDeal = await deal(pLiveSecond, 'Gói khách thứ hai', '9000000');
    const mMultiParty = await meeting('rec', 'Họp nhiều liên kết đối tác', -15, ['lan'], await seedPrevSeries());
    await linkParty(mMultiParty, pErased, -120);
    await linkParty(mMultiParty, pLiveSecond, -60);
    const multiPartyOut = await facts('lan', { meetingId: mMultiParty });
    expect(multiPartyOut.customer).toEqual({ partyId: pLiveSecond, name: 'Khách Hợp Lệ Thứ Hai 10161' });
    expect(multiPartyOut.deals.map((d) => d.id)).toEqual([liveSecondDeal.id]);

    // First party link is erased, deal link on the SAME meeting points to a live party: resolves the deal's party before previousId.
    const pDealFallback = await party('Khách Từ Deal Cùng Cuộc Họp 10161');
    const dealFallback = await deal(pDealFallback, 'Gói từ deal cùng cuộc họp', '13000000');
    const mPartyThenDeal = await meeting('rec', 'Họp đối tác xóa kèm deal', -14, ['lan'], await seedPrevSeries());
    await linkParty(mPartyThenDeal, pErased, -120);
    await linkDeal(mPartyThenDeal, dealFallback.id, -60);
    const partyThenDealOut = await facts('lan', { meetingId: mPartyThenDeal });
    expect(partyThenDealOut.customer).toEqual({ partyId: pDealFallback, name: 'Khách Từ Deal Cùng Cuộc Họp 10161' });
    expect(partyThenDealOut.deals.map((d) => d.id)).toEqual([dealFallback.id]);

    // Only erased party linked on current meeting: falls back cleanly to previousId's live party.
    const mFallbackPrev = await meeting('rec', 'Họp lùi về buổi trước', -13, ['lan'], await seedPrevSeries());
    await linkParty(mFallbackPrev, pErased);
    const fallbackPrevOut = await facts('lan', { meetingId: mFallbackPrev });
    expect(fallbackPrevOut.customer).toEqual({ partyId: pPrev, name: 'Khách Buổi Trước 10161' });
    expect(fallbackPrevOut.deals.map((d) => d.id)).toEqual([prevDeal.id]);

    // Deal link pointing to an erased party on current meeting: skips erased party and falls back to previousId.
    const pErasedDealOwner = await party('Khách Deal Đã Xóa 10161');
    const dealOfErased = await deal(pErasedDealOwner, 'Gói của khách sắp xóa', '5000000');
    await eraseParty(pErasedDealOwner);
    const mErasedDeal = await meeting('rec', 'Họp deal của khách đã xóa', -12, ['lan'], await seedPrevSeries());
    await linkDeal(mErasedDeal, dealOfErased.id);
    const erasedDealOut = await facts('lan', { meetingId: mErasedDeal });
    expect(erasedDealOut.customer).toEqual({ partyId: pPrev, name: 'Khách Buổi Trước 10161' });
    expect(erasedDealOut.deals.map((d) => d.id)).toEqual([prevDeal.id]);
  });

  it('enforces retention and RLS on calendar-linked event.meeting_id in targetOf without leaking links from expired or unreadable meetings (#10161)', async () => {
    const series = randomUUID();
    const pPrev = await party('Khách Chuỗi Hợp Lệ 10161');
    const prevDeal = await deal(pPrev, 'Gói chuỗi hợp lệ', '6000000');
    const mPrev = await meeting('rec', 'Buổi trước hợp lệ 10161', -7 * 24 * 60, ['lan'], series);
    await publish(mPrev, ['Quyết định buổi trước hợp lệ']);
    await linkParty(mPrev, pPrev);

    const connection = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_kernel.calendar_connection (org_id, id, user_id, provider, external_account, display_name, scopes, read_events)
       VALUES ($1, $2, $3, 'google', 'lan-10161@calendar.test', 'lan-10161', '{}', true)`,
      [orgId, connection, users.lan],
    );

    // Recorded meeting whose text retention expired: agenda brief must NOT read its meeting_link rows.
    const pExpiredSecret = await party('Khách Mật Đã Hết Hạn 10161');
    await deal(pExpiredSecret, 'Gói mật đã hết hạn', '99000000');
    const mExpired = await meeting('rec', 'Buổi đã hết hạn 10161', -30, ['lan'], series);
    await linkParty(mExpired, pExpiredSecret);
    await expireText(mExpired);

    const agExpiredSeries = (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_meetings.calendar_agenda (org_id, connection_id, user_id, external_id, title, starts_at, ends_at, time_zone, series_id, meeting_id)
         VALUES ($1, $2, $3, $4, 'Sự kiện chuỗi hết hạn', $5, $6, 'Asia/Ho_Chi_Minh', $7, $8) RETURNING id`,
        [orgId, connection, users.lan, randomUUID(), iso(30), iso(90), series, mExpired],
      )
    ).rows[0]!.id;

    const expiredSeriesOut = await facts('lan', { agendaId: agExpiredSeries });
    expect(expiredSeriesOut.previous?.meetingId).toBe(mPrev);
    expect(expiredSeriesOut.decisions).toEqual(['Quyết định buổi trước hợp lệ']);
    expect(expiredSeriesOut.customer).toEqual({ partyId: pPrev, name: 'Khách Chuỗi Hợp Lệ 10161' });
    expect(expiredSeriesOut.deals.map((d) => d.id)).toEqual([prevDeal.id]);
    expect(JSON.stringify(expiredSeriesOut)).not.toContain('Khách Mật Đã Hết Hạn');

    // Standalone calendar event linked to a separate expired meeting (calendar_agenda_meeting_uq is unique per meeting_id) degrades cleanly to empty with zero link leakage.
    const mExpiredStandalone = await meeting('rec', 'Buổi đơn đã hết hạn 10161', -25, ['lan'], null);
    await linkParty(mExpiredStandalone, pExpiredSecret);
    await expireText(mExpiredStandalone);

    const agExpiredStandalone = (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_meetings.calendar_agenda (org_id, connection_id, user_id, external_id, title, starts_at, ends_at, time_zone, series_id, meeting_id)
         VALUES ($1, $2, $3, $4, 'Sự kiện đơn hết hạn', $5, $6, 'Asia/Ho_Chi_Minh', NULL, $7) RETURNING id`,
        [orgId, connection, users.lan, randomUUID(), iso(45), iso(105), mExpiredStandalone],
      )
    ).rows[0]!.id;

    const expiredStandaloneOut = await facts('lan', { agendaId: agExpiredStandalone });
    expect(expiredStandaloneOut).toEqual({
      previous: null,
      decisions: [],
      items: [],
      customer: null,
      deals: [],
      supplier: null,
      receivable: null,
      sign: null,
      empty: true,
    });

    // Recorded meeting unreadable by lan under RLS (private attendees meeting for rec only): degrades cleanly to mPrev.
    const pPrivateSecret = await party('Khách Mật Riêng Tư 10161');
    await deal(pPrivateSecret, 'Gói mật riêng tư', '88000000');
    const mUnreadable = await meeting('rec', 'Buổi kín không chia sẻ 10161', -20, ['rec'], series);
    await linkParty(mUnreadable, pPrivateSecret);

    const agUnreadable = (
      await sqlAdmin<{ id: string }>(
        `INSERT INTO ludy_meetings.calendar_agenda (org_id, connection_id, user_id, external_id, title, starts_at, ends_at, time_zone, series_id, meeting_id)
         VALUES ($1, $2, $3, $4, 'Sự kiện gắn buổi kín', $5, $6, 'Asia/Ho_Chi_Minh', $7, $8) RETURNING id`,
        [orgId, connection, users.lan, randomUUID(), iso(60), iso(120), series, mUnreadable],
      )
    ).rows[0]!.id;

    const unreadableOut = await facts('lan', { agendaId: agUnreadable });
    expect(unreadableOut.previous?.meetingId).toBe(mPrev);
    expect(unreadableOut.decisions).toEqual(['Quyết định buổi trước hợp lệ']);
    expect(unreadableOut.customer).toEqual({ partyId: pPrev, name: 'Khách Chuỗi Hợp Lệ 10161' });
    expect(JSON.stringify(unreadableOut)).not.toContain('Khách Mật Riêng Tư');
  });

  it('degrades CRM FORBIDDEN and partial-view errors in deal.get, deal.list, and stage.list while still surfacing unexpected non-auth errors (#10161)', async () => {
    const today = zonedDate('Asia/Ho_Chi_Minh', Date.now());
    const dRecent = addDays(today, -7);

    const series = randomUUID();
    const pPrev = await party('Khách Có Sổ Cái 10161');
    const prevDeal = await deal(pPrev, 'Gói khách có sổ cái', '12000000');
    await purchaseBill(pPrev, 'CRM-DENY-01', dRecent, '5000000');

    const mPrev = await meeting('rec', 'Buổi trước CRM 10161', -7 * 24 * 60, ['lan'], series);
    await publish(mPrev, ['Giữ lại quyết định khi CRM bị chặn']);
    await item(mPrev, 'Giữ lại đầu việc khi CRM bị chặn', 'in_progress');
    await linkParty(mPrev, pPrev);

    const pCurDeal = await party('Khách Deal Bị Chặn 10161');
    const curDeal = await deal(pCurDeal, 'Gói bị chặn', '8000000');
    await purchaseBill(pCurDeal, 'CRM-DENY-02', dRecent, '3000000');
    const mCurDeal = await meeting('rec', 'Buổi hiện tại gắn deal', -10, ['lan'], series);
    await linkDeal(mCurDeal, curDeal.id);

    // 1. crm.deal.get FORBIDDEN skips inaccessible deal and falls back cleanly to previousId's customer & Finance summary.
    const rtDealGetForbidden = runtimeWithCrmOverride({
      'crm.deal.get': async () => {
        throw new DomainError('FORBIDDEN', 403, 'CRM deal read denied');
      },
    });
    const dealGetOut = await facts('lan', { meetingId: mCurDeal }, rtDealGetForbidden);
    expect(dealGetOut.decisions).toEqual(['Giữ lại quyết định khi CRM bị chặn']);
    expect(dealGetOut.items.map((i) => i.title)).toEqual(['Giữ lại đầu việc khi CRM bị chặn']);
    expect(dealGetOut.customer).toEqual({ partyId: pPrev, name: 'Khách Có Sổ Cái 10161' });
    expect(dealGetOut.deals.map((d) => d.id)).toEqual([prevDeal.id]);
    expect(dealGetOut.supplier).toMatchObject({ payableCount: 1 });

    // 2. crm.deal.list FORBIDDEN and SIGNAL_PARTIAL_VIEW_CODE both degrade to deals: [] while preserving decisions, items, customer, and Finance.
    for (const code of ['FORBIDDEN', SIGNAL_PARTIAL_VIEW_CODE] as const) {
      const rtDealListDenied = runtimeWithCrmOverride({
        'crm.deal.list': async () => {
          throw new DomainError(code, 403, `CRM deal list denied (${code})`);
        },
      });
      const dealListOut = await facts('lan', { meetingId: mCurDeal }, rtDealListDenied);
      expect(dealListOut.empty).toBe(false);
      expect(dealListOut.decisions).toEqual(['Giữ lại quyết định khi CRM bị chặn']);
      expect(dealListOut.items.map((i) => i.title)).toEqual(['Giữ lại đầu việc khi CRM bị chặn']);
      expect(dealListOut.customer).toEqual({ partyId: pCurDeal, name: 'Khách Deal Bị Chặn 10161' });
      expect(dealListOut.deals).toEqual([]);
      expect(dealListOut.supplier).toMatchObject({ payableCount: 1 });
    }

    // 3. crm.stage.list partial-view/FORBIDDEN resolves empty stage names cleanly without crashing the brief.
    let stageCalls = 0;
    const rtStagePartial = runtimeWithCrmOverride({
      'crm.stage.list': async () => {
        stageCalls += 1;
        throw new DomainError(SIGNAL_PARTIAL_VIEW_CODE, 403, 'CRM stage partial view');
      },
    });
    const stagePartialOut = await facts('lan', { meetingId: mCurDeal }, rtStagePartial);
    expect(stageCalls).toBe(1);
    expect(stagePartialOut.customer).toEqual({ partyId: pCurDeal, name: 'Khách Deal Bị Chặn 10161' });
    expect(stagePartialOut.deals).toEqual([
      { id: curDeal.id, title: 'Gói bị chặn', stage: '', amount: '8000000.00', expectedClose: '2026-12-31' },
    ]);

    // 4. Unexpected non-auth errors in any CRM path are still surfaced, never silently swallowed.
    const rtDealGetBoom = runtimeWithCrmOverride({
      'crm.deal.get': async () => {
        throw new DomainError('INTERNAL', 500, 'unexpected deal.get failure');
      },
    });
    expect(await refuses(facts('lan', { meetingId: mCurDeal }, rtDealGetBoom))).toBe('INTERNAL');

    const rtDealListBoom = runtimeWithCrmOverride({
      'crm.deal.list': async () => {
        throw new DomainError('INTERNAL', 500, 'unexpected deal.list failure');
      },
    });
    expect(await refuses(facts('lan', { meetingId: mCurDeal }, rtDealListBoom))).toBe('INTERNAL');

    const rtStageListBoom = runtimeWithCrmOverride({
      'crm.stage.list': async () => {
        throw new DomainError('INTERNAL', 500, 'unexpected stage.list failure');
      },
    });
    expect(await refuses(facts('lan', { meetingId: mCurDeal }, rtStageListBoom))).toBe('INTERNAL');
  });
});
