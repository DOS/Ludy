// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic pre-meeting contact facts and private per-member drafts on PostgreSQL 17 (#4991 PM1):
// - crm.contact.meeting_facts: matches up to 3 contacts case-folded by email (preserving dots) for agenda, booking, or meeting;
//   returns open deals, latest sent quote, finance invoice summary, and newest 5 inbound messages under caller RLS; AI-free; writes/audits nothing;
//   omits contact emails, phones, addresses, tax codes, and bank accounts; respects le_scope partial view; refuses viewer, agent, system, and cross-org callers.
// - meetings.brief_draft.{list,save,remove,put_to_notes}: strictly private per member (R1); cascades on party delete; erased cleanly by kernel.personal_data.erase;
//   explicit second click copies draft into meeting notes only for recorder with zero external send.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  GOOGLE_CALENDAR_EVENTS_READ_SCOPE,
  NOTES_BODY_MAX,
  SIGNAL_PARTIAL_VIEW_CODE,
  type EventType,
  type MeetingBriefDraftListOutput,
  type MeetingFactsOutput,
  type PartyInvoiceSummaryOutput,
  type PersonalDataErasure,
  type PipelineStage,
} from '@ludy/kernel-contract';
import { isVietnamHoliday, zonedDate, zonedInstant } from '@ludy/kernel-contract';
import { Runtime, defineQuery } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { addDays, financeCommands, financeQueries } from '@ludy/mod-finance';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { bookingRequest } from '../src/booking-page.ts';
import { BRIEF_DRAFT_RETENTION_DAYS, pruneStaleBriefDrafts } from '../src/meetings-retention.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const VN = 'Asia/Ho_Chi_Minh';
const DAY = 86_400_000;
const SYSTEM = { type: 'system' as const, component: 'test.crm.meeting_facts' };

const rawDraftRowsQuery = defineQuery({
  name: 'test.brief_draft.raw_rows',
  input: z.object({}),
  access: ['owner', 'admin', 'member', 'viewer'],
  handler: async (ctx): Promise<number> =>
    (await ctx.trx.selectFrom('ludy_meetings.meeting_brief_draft').select('id').where('org_id', '=', ctx.orgId).execute()).length,
});

const systemDraftRowsQuery = defineQuery({
  name: 'test.brief_draft.system_rows',
  input: z.object({}),
  access: 'system',
  handler: async (ctx): Promise<number> =>
    (await ctx.trx.selectFrom('ludy_meetings.meeting_brief_draft').select('id').where('org_id', '=', ctx.orgId).execute()).length,
});

function bookableDay(offset = 3): string {
  let date = zonedDate(VN, Date.now() + offset * DAY);
  while (isVietnamHoliday(date)) date = zonedDate(VN, Date.parse(`${date}T12:00:00Z`) + DAY);
  return date;
}

const at = (date: string, minute: number) => new Date(zonedInstant(VN, date, minute)).toISOString();

suite('pre-meeting contact facts and private brief drafts on PostgreSQL (#4991 PM1)', () => {
  const dbName = `ludy_test_crm_meeting_facts_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
  let app: Runtime;
  let worker: Runtime;
  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal1' as const });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const rows = <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) => admin(async (c) => (await c.query<T>(text, params)).rows);
  const register = (db: Db) =>
    new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...financeCommands, ...meetingsCommands],
      queries: [
        ...kernelQueries({ inboundDomain: null }),
        ...crmQueries,
        ...financeQueries,
        ...meetingsQueries,
        rawDraftRowsQuery,
        systemDraftRowsQuery,
      ],
    });
  const person = (name: string) =>
    upsertIdentity(createDb(appPool), {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@facts.test`,
      name: null,
    });

  async function org() {
    const owner = await person('owner');
    const host = await person('host');
    const other = await person('other');
    const branchMember = await person('branch');
    const viewer = await person('viewer');
    const { orgId } = await createOrg(app, asUser(owner), `Công ty ${randomUUID().slice(0, 6)}`);
    const entity = (await rows<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 AND is_default', [orgId]))[0]!.id;
    const branch = (await rows<{ id: string }>("INSERT INTO ludy_kernel.legal_entity (org_id, name, kind, created_by) VALUES ($1, 'Chi nhánh', 'branch', $2) RETURNING id", [orgId, owner]))[0]!.id;
    await admin((c) =>
      c.query(
        "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')",
        [orgId, host, other, branchMember, viewer],
      ),
    );
    await rows(
      "INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, legal_entity_id, granted_by) VALUES ($1, $2, 'external_accountant', $3, $4)",
      [orgId, branchMember, branch, owner],
    );
    const slug = (await rows<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [orgId]))[0]!.slug;
    const exec = <T>(user: string, command: string, input: unknown) => app.execute<T>(command, input, { actor: asUser(user), orgId });
    const query = <T>(user: string, command: string, input: unknown) => app.query<T>(command, input, { actor: asUser(user), orgId });

    await exec<PipelineStage[]>(owner, 'crm.pipeline.setup', {});
    const stages = await rows<{ id: string; kind: string }>('SELECT id, kind FROM ludy_crm.pipeline_stage WHERE org_id = $1', [orgId]);
    const wonStageId = stages.find((s) => s.kind === 'won')!.id;

    await app.execute(
      'kernel.calendar.hours.save',
      { timeZone: VN, windows: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, start: 0, end: 1440 })) },
      { actor: asUser(host), orgId },
    );
    await app.execute<EventType>(
      'crm.event_type.create',
      {
        slug: 'tu-van',
        title: 'Tư vấn hợp đồng',
        description: null,
        durationMin: 30,
        bufferBeforeMin: 0,
        bufferAfterMin: 0,
        minNoticeMin: 0,
        horizonDays: 60,
        dailyLimit: null,
        locationKind: 'video',
        locationValue: 'https://meet.example.test/y',
        hostUserId: host,
      },
      { actor: asUser(host), orgId },
    );

    const party = async (name: string, opts: { email?: string; phone?: string; taxCode?: string; duplicateOf?: string } = {}) => {
      const id = (
        await rows<{ id: string }>(
          "INSERT INTO ludy_kernel.party (org_id, name, kind, email, phone, tax_code, address, duplicate_of) VALUES ($1, $2, 'organization', $3, $4, $5, '123 Lê Lợi, Q1', $6) RETURNING id",
          [orgId, name, opts.email ?? null, opts.phone ?? null, opts.taxCode ?? null, opts.duplicateOf ?? null],
        )
      )[0]!.id;
      return id;
    };

    const deal = (partyId: string, title: string, amount = '25000000', expectedClose: string | null = null) =>
      exec<{ id: string; version: number }>(owner, 'crm.deal.create', { partyId, title, amount, expectedClose });

    const sentQuote = async (dealId: string, sentDaysAgo: number, validIn: number, number: string) => {
      const draft = await exec<{ id: string; total: string }>(owner, 'crm.quote.save', {
        dealId,
        lines: [
          { kind: 'item', description: 'Phần mềm', unit: 'gói', quantity: '2', unitPrice: '1500000', vatRate: '8%' },
        ],
      });
      await rows(
        "UPDATE ludy_crm.quote SET status = 'sent', number = $3, sent_at = now() - make_interval(days => $4), sent_via = 'link', valid_until = (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date + $5::int WHERE org_id = $1 AND id = $2",
        [orgId, draft.id, number, sentDaysAgo, validIn],
      );
      return { id: draft.id, number, total: draft.total };
    };

    const sale = async (partyId: string, number: string, date: string, total: string, legalEntity: string = entity): Promise<string> => {
      return admin(async (c) => {
        const doc = randomUUID();
        await c.query('BEGIN');
        try {
          await c.query(
            `INSERT INTO ludy_finance.purchase_document (org_id, id, party_id, invoice_series, invoice_number, invoice_date, currency, subtotal, vat_amount, total, direction, legal_entity_id)
             VALUES ($1, $2, $3, 'C26TAA', $4, $5, 'VND', $6, 0, $6, 'sale', $7)`,
            [orgId, doc, partyId, number, date, total, legalEntity],
          );
          const entry = randomUUID();
          await c.query(
            `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2, $3, $4, 'finance.purchase_document', $5, $6)`,
            [orgId, entry, date, `HĐ bán ${number}`, doc, legalEntity],
          );
          await c.query(
            `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, 1, '131', $3, 0, $4, $5), ($1, $2, 2, '511', 0, $3, NULL, $5)`,
            [orgId, entry, total, partyId, legalEntity],
          );
          await c.query('COMMIT');
          return doc;
        } catch (err) {
          await c.query('ROLLBACK');
          throw err;
        }
      });
    };

    const voidSale = async (docId: string, date: string, legalEntity: string = entity): Promise<void> => {
      await admin(async (c) => {
        const revEntry = randomUUID();
        await c.query('BEGIN');
        try {
          const orig = (
            await c.query<{ id: string }>(
              `SELECT id FROM ludy_finance.journal_entry WHERE org_id = $1 AND source_type = 'finance.purchase_document' AND source_id = $2`,
              [orgId, docId],
            )
          ).rows[0]!;
          await c.query(
            `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, reverses_entry_id, legal_entity_id)
             VALUES ($1, $2, $3, 'Hủy hóa đơn', 'finance.purchase_document_void', $4, $5, $6)`,
            [orgId, revEntry, date, docId, orig.id, legalEntity],
          );
          await c.query(
            `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, memo, legal_entity_id)
             SELECT org_id, $3, line_no, account_code, credit, debit, party_id, memo, legal_entity_id
             FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2`,
            [orgId, orig.id, revEntry],
          );
          await c.query(
            `INSERT INTO ludy_finance.purchase_document_void (org_id, document_id, reversal_entry_id, reason, legal_entity_id) VALUES ($1, $2, $3, 'Sai số liệu', $4)`,
            [orgId, docId, revEntry, legalEntity],
          );
          await c.query('COMMIT');
        } catch (err) {
          await c.query('ROLLBACK');
          throw err;
        }
      });
    };

    const receipt = async (partyId: string, date: string, amount: string, legalEntity: string = entity): Promise<string> => {
      return admin(async (c) => {
        const entry = randomUUID();
        await c.query('BEGIN');
        try {
          await c.query(
            `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, legal_entity_id) VALUES ($1, $2, $3, 'Thu tiền khách hàng', 'finance.journal_voucher', $4, $5)`,
            [orgId, entry, date, randomUUID(), legalEntity],
          );
          await c.query(
            `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, legal_entity_id) VALUES ($1, $2, 1, '112', $3, 0, NULL, $5), ($1, $2, 2, '131', 0, $3, $4, $5)`,
            [orgId, entry, amount, partyId, legalEntity],
          );
          await c.query('COMMIT');
          return entry;
        } catch (err) {
          await c.query('ROLLBACK');
          throw err;
        }
      });
    };

    const reverseReceipt = async (entryId: string, date: string, legalEntity: string = entity): Promise<void> => {
      await admin(async (c) => {
        const rev = randomUUID();
        await c.query('BEGIN');
        try {
          await c.query(
            `INSERT INTO ludy_finance.journal_entry (org_id, id, entry_date, description, source_type, source_id, reverses_entry_id, legal_entity_id) VALUES ($1, $2, $3, 'Đảo phiếu thu', 'finance.journal_voucher', $4, $5, $6)`,
            [orgId, rev, date, randomUUID(), entryId, legalEntity],
          );
          await c.query(
            `INSERT INTO ludy_finance.journal_line (org_id, entry_id, line_no, account_code, debit, credit, party_id, memo, legal_entity_id)
             SELECT org_id, $3, line_no, account_code, credit, debit, party_id, memo, legal_entity_id
             FROM ludy_finance.journal_line WHERE org_id = $1 AND entry_id = $2`,
            [orgId, entryId, rev],
          );
          await c.query('COMMIT');
        } catch (err) {
          await c.query('ROLLBACK');
          throw err;
        }
      });
    };

    const mail = async (partyId: string, text: string, minutesAgo = 10) => {
      const id = randomUUID();
      await worker.execute(
        'kernel.conversation.email_ingest',
        {
          events: [
            {
              kind: 'email',
              threadId: `<${id}@mau.test>`,
              messageId: `<${id}@mau.test>`,
              direction: 'in',
              contact: { id: 'khach@mau.test', name: 'Khách' },
              text,
              at: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
              verified: true,
            },
          ],
        },
        { actor: SYSTEM, orgId },
      );
      await rows("UPDATE ludy_kernel.conversation SET party_id = $2, party_linked_by = 'person' WHERE org_id = $1 AND party_id IS NULL", [orgId, partyId]);
    };

    const comment = async (partyId: string, text: string, minutesAgo = 5, linkedBy: 'person' | 'grant' = 'person') => {
      const connectionId = randomUUID();
      await rows(
        "INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'sandbox', $3, 'Trang Chính', $4)",
        [orgId, connectionId, `acct-${randomUUID().slice(0, 6)}`, owner],
      );
      const threadId = `t-${randomUUID().slice(0, 8)}`;
      await worker.execute(
        'kernel.conversation.ingest',
        {
          connectionId,
          events: [
            {
              kind: 'comment_thread',
              threadId,
              postId: 'post-1',
              messageId: `msg-${threadId}`,
              direction: 'in',
              contact: { id: 'cust-1', name: 'Khách thử' },
              text,
              at: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
            },
          ],
        },
        { actor: SYSTEM, orgId },
      );
      await rows('UPDATE ludy_kernel.conversation SET party_id = $3, party_linked_by = $4 WHERE org_id = $1 AND external_thread_id = $2', [orgId, threadId, partyId, linkedBy]);
    };

    const agendaConnection = async (userId: string) => {
      const connId = randomUUID();
      await rows(
        'INSERT INTO ludy_kernel.calendar_connection (org_id, id, user_id, provider, external_account, display_name, scopes) VALUES ($1, $2, $3, $4, $5, $5, $6)',
        [orgId, connId, userId, 'google', `${userId}@gmail.test`, ['https://www.googleapis.com/auth/calendar.freebusy', GOOGLE_CALENDAR_EVENTS_READ_SCOPE]],
      );
      await exec(userId, 'meetings.agenda.set_read_events', { connectionId: connId, enabled: true });
      return connId;
    };

    const replaceAgenda = async (connectionId: string, externalId: string, attendeeEmails: string[]) => {
      const start = new Date(Date.now() + 60 * 60_000).toISOString();
      const end = new Date(Date.now() + 120 * 60_000).toISOString();
      await worker.execute(
        'meetings.agenda.replace',
        {
          connectionId,
          from: new Date(Date.now() - 30 * 60_000).toISOString(),
          events: [
            {
              id: externalId,
              title: 'Họp định kỳ với khách',
              startsAt: start,
              endsAt: end,
              timeZone: VN,
              joinUrl: 'https://meet.google.com/abc-defg-hij',
              invitees: attendeeEmails.length + 1,
              attendeeEmails,
              series: null,
            },
          ],
        },
        { actor: SYSTEM, orgId },
      );
      return (
        await rows<{ id: string }>(
          'SELECT id FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND connection_id = $2 AND external_id = $3',
          [orgId, connectionId, externalId],
        )
      )[0]!.id;
    };

    const book = async (day: string, minute: number, visitorEmail = 'hoa.mai@khach.test'): Promise<string> => {
      const req = await bookingRequest(app, slug, 'tu-van', {
        startsAt: at(day, minute),
        name: 'Chị Mai',
        email: visitorEmail,
        phone: '0900000001',
        note: null,
        timeZone: VN,
      });
      if (!req) throw new Error('bookingRequest failed');
      const id = (
        await rows<{ id: string }>("SELECT id FROM ludy_crm.booking WHERE org_id = $1 AND status = 'pending' ORDER BY created_at DESC, id DESC LIMIT 1", [orgId])
      )[0]!.id;
      await worker.execute('crm.booking.confirm', { bookingId: id }, { actor: SYSTEM, orgId });
      return id;
    };

    return {
      orgId,
      owner,
      host,
      other,
      branchMember,
      viewer,
      entity,
      branch,
      wonStageId,
      exec,
      query,
      party,
      deal,
      sentQuote,
      sale,
      voidSale,
      receipt,
      reverseReceipt,
      mail,
      comment,
      agendaConnection,
      replaceAgenda,
      book,
    };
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
    const login = (user: string, password: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = password;
      return u.toString();
    };
    appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    app = register(createDb(appPool));
    worker = register(createDb(workerPool));
  }, 300_000);

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('matches up to 3 contacts by case-folded attendee email (preserving dots), resolves duplicates, returns open deals, quote, finance summary, and up to 5 RLS messages with zero PII or audit writes', async () => {
    const o = await org();
    const today = zonedDate(VN, Date.now());
    const inv1Date = addDays(today, -45);
    const inv2Date = addDays(today, -10);
    const voidDate = addDays(today, -40);
    const paidDate = addDays(today, -3);
    const reversedPaidDate = addDays(today, -1);

    const hoaMai = await o.party('A Hoa Mai', { email: 'Hoa.Mai@Khach.Test', phone: '0901234567', taxCode: '0301234567' });
    const hoaMaiDup = await o.party('A Hoa Mai (trùng)', { email: 'hoa.mai.dup@khach.test', duplicateOf: hoaMai });
    const dotLess = await o.party('No Dots Contact', { email: 'hoamai@khach.test' });
    const p2 = await o.party('B Công ty Nam', { email: 'nam@khach.test' });
    const p3 = await o.party('C Công ty Lan', { email: 'lan@khach.test' });
    const p4 = await o.party('D Công ty Minh', { email: 'minh@khach.test' });
    expect(dotLess).toBeTruthy();

    const openDeal = await o.deal(hoaMai, 'Gói tư vấn năm', '25000000', addDays(today, 14));
    const zeroDeal = await o.deal(hoaMaiDup, 'Cơ hội chưa có giá trị', '0', null);
    const wonDeal = await o.deal(hoaMai, 'Cơ hội đã thắng', '9000000');
    await o.exec(o.owner, 'crm.deal.move', { dealId: wonDeal.id, stageId: o.wonStageId, version: wonDeal.version });
    expect(zeroDeal.id).toBeTruthy();

    const quote = await o.sentQuote(openDeal.id, 2, 15, 'BG-2026-0101');
    await o.exec(o.owner, 'crm.quote.save', {
      dealId: openDeal.id,
      lines: [{ kind: 'item', description: 'Nháp chưa gửi', unit: 'gói', quantity: '1', unitPrice: '9999999', vatRate: '0%' }],
    });

    // Accepted quote past valid_until must stay expired: false (#4991).
    const p2Deal = await o.deal(p2, 'Deal đã nhận báo giá', '8000000');
    const p2Quote = await o.sentQuote(p2Deal.id, 40, -10, 'BG-2026-0099');
    await rows("UPDATE ludy_crm.quote SET status = 'accepted' WHERE org_id = $1 AND id = $2", [o.orgId, p2Quote.id]);

    await o.sale(hoaMai, '101', inv1Date, '2000000');
    await o.sale(hoaMaiDup, '102', inv2Date, '1000000');
    const voidDoc = await o.sale(hoaMai, '103', voidDate, '9000000');
    await o.voidSale(voidDoc, addDays(today, -5));
    await o.receipt(hoaMai, paidDate, '500000');
    const revReceipt = await o.receipt(hoaMai, reversedPaidDate, '100000');
    await o.reverseReceipt(revReceipt, today);

    // 6 public messages (newest 5 returned in chronological order), 1 hidden comment (must be excluded), plus 1 private email message.
    for (let i = 1; i <= 6; i++) {
      await o.comment(hoaMai, `Tin công khai số ${i}`, 30 - i);
    }
    await o.comment(hoaMai, 'Tin ẩn bị kiểm duyệt', 1);
    await rows("UPDATE ludy_kernel.conversation_message SET hidden_at = now() WHERE org_id = $1 AND body = 'Tin ẩn bị kiểm duyệt'", [o.orgId]);
    await o.mail(hoaMai, 'Thư riêng chỉ chủ sở hữu thấy', 1);

    // Turn AI off to confirm PM1 works cleanly with zero AI enabled.
    await o.exec(o.owner, 'kernel.conversation.auto_draft_set', { autoDraft: false });

    const connId = await o.agendaConnection(o.host);
    // Include case-mixed HOA.MAI@KHACH.TEST, dot-variant mismatch test, p2, p3, p4 (4 matches -> cap at 3).
    const agendaId = await o.replaceAgenda(connId, 'ext-evt-1', [
      'HOA.MAI@KHACH.TEST',
      'hoa.mai.dup@khach.test',
      'nam@khach.test',
      'lan@khach.test',
      'minh@khach.test',
      'unknown@khach.test',
    ]);

    // Verify stored agenda row holds hashed values only, never raw email text.
    const stored = await rows<{ attendee_email_hashes: string[] }>(
      'SELECT attendee_email_hashes FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND id = $2',
      [o.orgId, agendaId],
    );
    expect(stored[0]?.attendee_email_hashes.every((h) => /^[0-9a-f]{64}$/.test(h))).toBe(true);
    expect(stored[0]?.attendee_email_hashes.join(',')).not.toContain('khach.test');

    const hostFacts = await o.query<MeetingFactsOutput>(o.host, 'crm.contact.meeting_facts', {
      targetKind: 'agenda',
      targetId: agendaId,
    });
    expect(hostFacts.wordsAllowed).toBe(false);
    expect(hostFacts.contacts).toHaveLength(3);
    expect(hostFacts.contacts.map((c) => c.partyId)).toEqual([hoaMai, p2, p3]);
    expect(hostFacts.contacts.some((c) => c.partyId === p4 || c.partyId === dotLess)).toBe(false);

    const hoaMaiFacts = hostFacts.contacts[0]!;
    expect(hoaMaiFacts.deals).toHaveLength(2);
    expect(hoaMaiFacts.deals.map((d) => d.title).sort()).toEqual(['Cơ hội chưa có giá trị', 'Gói tư vấn năm']);
    expect(hoaMaiFacts.deals.find((d) => d.dealId === zeroDeal.id)?.amount).toBeNull();
    expect(hoaMaiFacts.deals.find((d) => d.dealId === openDeal.id)?.amount).toBe('25000000');
    expect(hoaMaiFacts.latestQuote).toMatchObject({
      quoteId: quote.id,
      label: 'BG-2026-0101',
      total: quote.total,
      status: 'sent',
      expired: false,
    });
    expect(hoaMaiFacts.invoices).toEqual({
      openCount: 2,
      overdueAmount: '1500000',
      lastInvoiceDate: inv2Date,
      lastPaidDate: paidDate,
    });
    // Plain member cannot read private email; sees newest 5 public comments in chronological order.
    expect(hoaMaiFacts.messages).toEqual([
      'Tin công khai số 2',
      'Tin công khai số 3',
      'Tin công khai số 4',
      'Tin công khai số 5',
      'Tin công khai số 6',
    ]);

    // Accepted quote past valid_until reports expired: false and preserves status: 'accepted'.
    expect(hostFacts.contacts[1]?.latestQuote).toMatchObject({
      quoteId: p2Quote.id,
      label: 'BG-2026-0099',
      status: 'accepted',
      expired: false,
    });

    // Serialized output leaks no email, phone, tax code, address, hidden message, or bank account.
    const serialized = JSON.stringify(hostFacts);
    expect(serialized).not.toMatch(/hoa\.mai@khach\.test|0901234567|0301234567|123 Lê Lợi|Thư riêng|Tin ẩn bị kiểm duyệt/i);

    // Query wrote zero audit rows and sent zero mail.
    const auditCount = (
      await rows<{ n: string }>(
        "SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND command IN ('crm.contact.meeting_facts', 'finance.party.invoice_summary', 'meetings.agenda.attendee_hashes')",
        [o.orgId],
      )
    )[0]?.n;
    expect(auditCount).toBe('0');
  });

  it('supports booking and meeting targets (including private email RLS for owner), enforces partial le_scope, and blocks viewer/agent/system/foreign org', async () => {
    const o = await org();
    const foreign = await org();
    const hoaMai = await o.party('Công ty Hoa Mai', { email: 'hoa.mai@khach.test', phone: '0900000001' });
    await o.deal(hoaMai, 'Deal booking', '12000000');
    await o.sale(hoaMai, '201', addDays(zonedDate(VN, Date.now()), -40), '1200000');
    await o.mail(hoaMai, 'Email mật của giám đốc', 2);

    const bookingId = await o.book(bookableDay(), 600, 'HOA.MAI@Khach.Test');
    const hostBookingFacts = await o.query<MeetingFactsOutput>(o.host, 'crm.contact.meeting_facts', {
      targetKind: 'booking',
      targetId: bookingId,
    });
    expect(hostBookingFacts.contacts[0]).toMatchObject({
      partyId: hoaMai,
      messages: [],
      invoices: { openCount: 1, overdueAmount: '1200000' },
    });

    const ownerBookingFacts = await o.query<MeetingFactsOutput>(o.owner, 'crm.contact.meeting_facts', {
      targetKind: 'booking',
      targetId: bookingId,
    });
    expect(ownerBookingFacts.contacts[0]?.messages).toEqual(['Email mật của giám đốc']);

    // Unhosted member, viewer, agent, system, and cross-org callers are denied cleanly.
    await expect(
      o.query(o.other, 'crm.contact.meeting_facts', { targetKind: 'booking', targetId: bookingId }),
    ).rejects.toMatchObject({ code: 'BOOKING_NOT_FOUND', status: 404 });
    await expect(
      o.query(o.viewer, 'crm.contact.meeting_facts', { targetKind: 'booking', targetId: bookingId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      app.query(
        'crm.contact.meeting_facts',
        { targetKind: 'booking', targetId: bookingId },
        { actor: { type: 'agent', agentId: randomUUID(), runId: randomUUID() }, orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      worker.query('crm.contact.meeting_facts', { targetKind: 'booking', targetId: bookingId }, { actor: SYSTEM, orgId: o.orgId }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      foreign.query(foreign.owner, 'crm.contact.meeting_facts', { targetKind: 'booking', targetId: bookingId }),
    ).rejects.toMatchObject({ code: 'BOOKING_NOT_FOUND', status: 404 });

    // Branch-scoped accountant is refused direct finance summary with SIGNAL_PARTIAL_VIEW, and meeting_facts falls back to invoices: null cleanly.
    await expect(
      o.query<PartyInvoiceSummaryOutput>(o.branchMember, 'finance.party.invoice_summary', { partyIds: [hoaMai] }),
    ).rejects.toMatchObject({ code: SIGNAL_PARTIAL_VIEW_CODE, status: 403 });
    const branchConn = await o.agendaConnection(o.branchMember);
    const branchAgenda = await o.replaceAgenda(branchConn, 'ext-branch-1', ['hoa.mai@khach.test']);
    const branchFacts = await o.query<MeetingFactsOutput>(o.branchMember, 'crm.contact.meeting_facts', {
      targetKind: 'agenda',
      targetId: branchAgenda,
    });
    expect(branchFacts.contacts[0]).toMatchObject({ partyId: hoaMai, invoices: null });
    expect(branchFacts.contacts[0]?.deals).toHaveLength(1);

    // Recorded meeting via calendar_agenda link AND via meeting_link.calendar_event_id.
    const hostConn = await o.agendaConnection(o.host);
    const hostAgenda = await o.replaceAgenda(hostConn, 'ext-meet-1', ['hoa.mai@khach.test']);
    const created = await o.exec<{ meetingId: string }>(o.host, 'meetings.meeting.create', {
      title: 'Họp với Hoa Mai',
      consentMethod: 'told_at_start',
      visibility: 'attendees',
      language: 'vi',
      keepVideo: false,
    });
    await o.exec(o.host, 'meetings.agenda.link', { agendaId: hostAgenda, meetingId: created.meetingId });
    const meetingFacts = await o.query<MeetingFactsOutput>(o.host, 'crm.contact.meeting_facts', {
      targetKind: 'meeting',
      targetId: created.meetingId,
    });
    expect(meetingFacts.contacts[0]?.partyId).toBe(hoaMai);

    // Link-only meeting resolution via ludy_meetings.meeting_link.calendar_event_id referencing booking's ludy_kernel.calendar_event.
    const bookingCalendarEventId = (
      await rows<{ calendar_event_id: string }>('SELECT calendar_event_id FROM ludy_crm.booking WHERE org_id = $1 AND id = $2', [o.orgId, bookingId])
    )[0]!.calendar_event_id;
    const linkOnlyMeeting = await o.exec<{ meetingId: string }>(o.host, 'meetings.meeting.create', {
      title: 'Họp link qua booking',
      consentMethod: 'told_at_start',
      visibility: 'attendees',
      language: 'vi',
      keepVideo: false,
    });
    await rows(
      'INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, calendar_event_id, created_by) VALUES ($1, $2, $3, $4)',
      [o.orgId, linkOnlyMeeting.meetingId, bookingCalendarEventId, o.host],
    );
    const linkFacts = await o.query<MeetingFactsOutput>(o.host, 'crm.contact.meeting_facts', {
      targetKind: 'meeting',
      targetId: linkOnlyMeeting.meetingId,
    });
    expect(linkFacts.contacts[0]?.partyId).toBe(hoaMai);

    // Booking draft put_to_notes requires the booking's calendar_event_id to be linked to target meetingId.
    await o.exec(o.host, 'meetings.brief_draft.save', {
      targetKind: 'booking',
      targetId: bookingId,
      partyId: hoaMai,
      body: 'Ghi chú từ lịch hẹn tư vấn',
    });
    await expect(
      o.exec(o.host, 'meetings.brief_draft.put_to_notes', {
        targetKind: 'booking',
        targetId: bookingId,
        partyId: hoaMai,
        meetingId: created.meetingId,
      }),
    ).rejects.toMatchObject({ code: 'BRIEF_DRAFT_TARGET_MISMATCH', status: 400 });
    await o.exec(o.host, 'meetings.brief_draft.put_to_notes', {
      targetKind: 'booking',
      targetId: bookingId,
      partyId: hoaMai,
      meetingId: linkOnlyMeeting.meetingId,
    });
    const bookingLinkedNote = await rows<{ body: string }>(
      'SELECT body FROM ludy_meetings.meeting_note WHERE org_id = $1 AND meeting_id = $2',
      [o.orgId, linkOnlyMeeting.meetingId],
    );
    expect(bookingLinkedNote[0]?.body).toBe('Ghi chú từ lịch hẹn tư vấn');

    // Cancelled bookings are not eligible for pre-meeting contact facts or brief drafts.
    await o.exec(o.host, 'crm.booking.cancel', { bookingId });
    const cancelledFacts = await o.query<MeetingFactsOutput>(o.host, 'crm.contact.meeting_facts', {
      targetKind: 'booking',
      targetId: bookingId,
    });
    expect(cancelledFacts.contacts).toEqual([]);
    await expect(
      o.exec(o.host, 'meetings.brief_draft.save', {
        targetKind: 'booking',
        targetId: bookingId,
        partyId: hoaMai,
        body: 'Không được lưu cho lịch đã hủy',
      }),
    ).rejects.toMatchObject({ code: 'BOOKING_NOT_FOUND', status: 404 });
  });

  it('keeps private per-member drafts strictly isolated, transfers explicitly to recorder notes only, cascades on contact delete, and erases via personal_data.erase', async () => {
    const o = await org();
    const hoaMai = await o.party('Công ty Hoa Mai', { email: 'hoa.mai@khach.test' });
    const secondParty = await o.party('Công ty Khác', { email: 'khac@khach.test' });

    const connId = await o.agendaConnection(o.host);
    const agendaId = await o.replaceAgenda(connId, 'ext-draft-1', ['hoa.mai@khach.test', 'khac@khach.test']);
    const created = await o.exec<{ meetingId: string }>(o.host, 'meetings.meeting.create', {
      title: 'Họp nháp',
      consentMethod: 'told_at_start',
      visibility: 'org',
      language: 'vi',
      keepVideo: false,
    });
    await o.exec(o.host, 'meetings.agenda.link', { agendaId, meetingId: created.meetingId });

    // Host saves private draft for Hoa Mai on the agenda event.
    const saved = await o.exec<{ draft: { id: string; body: string } }>(o.host, 'meetings.brief_draft.save', {
      targetKind: 'agenda',
      targetId: agendaId,
      partyId: hoaMai,
      body: 'Ghi chú riêng cho Hoa Mai: hỏi về báo giá mới',
    });
    expect(saved.draft.body).toContain('Hoa Mai');

    // Invisible to owner, admin/other member, viewer, agent, and system via both RPC and raw app SQL.
    for (const user of [o.owner, o.other]) {
      const list = await o.query<MeetingBriefDraftListOutput>(user, 'meetings.brief_draft.list', {
        targetKind: 'meeting',
        targetId: created.meetingId,
      });
      expect(list.drafts).toEqual([]);
    }
    await expect(
      o.query(o.viewer, 'meetings.brief_draft.list', { targetKind: 'meeting', targetId: created.meetingId }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    await expect(
      app.query(
        'meetings.brief_draft.list',
        { targetKind: 'meeting', targetId: created.meetingId },
        { actor: { type: 'agent', agentId: randomUUID(), runId: randomUUID() }, orgId: o.orgId },
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      worker.query('meetings.brief_draft.list', { targetKind: 'meeting', targetId: created.meetingId }, { actor: SYSTEM, orgId: o.orgId }),
    ).rejects.toMatchObject({ status: 403 });

    // Direct sealed-context SQL RLS check across roles: author reads own row while owner/other/viewer/system read zero.
    const cAdminCount = await rows<{ count: string }>(
      'SELECT count(*)::text AS count FROM ludy_meetings.meeting_brief_draft WHERE org_id = $1',
      [o.orgId],
    );
    expect(cAdminCount[0]?.count).toBe('1');
    expect(await app.query<number>('test.brief_draft.raw_rows', {}, { actor: asUser(o.host), orgId: o.orgId })).toBe(1);
    expect(await app.query<number>('test.brief_draft.raw_rows', {}, { actor: asUser(o.owner), orgId: o.orgId })).toBe(0);
    expect(await app.query<number>('test.brief_draft.raw_rows', {}, { actor: asUser(o.other), orgId: o.orgId })).toBe(0);
    expect(await app.query<number>('test.brief_draft.raw_rows', {}, { actor: asUser(o.viewer), orgId: o.orgId })).toBe(0);
    expect(await worker.query<number>('test.brief_draft.system_rows', {}, { actor: SYSTEM, orgId: o.orgId })).toBe(0);

    // Host sees the linked agenda draft when querying the recorded meeting.
    const hostList = await o.query<MeetingBriefDraftListOutput>(o.host, 'meetings.brief_draft.list', {
      targetKind: 'meeting',
      targetId: created.meetingId,
    });
    expect(hostList.drafts).toHaveLength(1);
    expect(hostList.drafts[0]).toMatchObject({ partyId: hoaMai, targetKind: 'agenda', targetId: agendaId });

    // Non-recorder cannot put draft into meeting notes; recorder can, idempotently, with zero external send.
    await expect(
      o.exec(o.owner, 'meetings.brief_draft.put_to_notes', {
        targetKind: 'agenda',
        targetId: agendaId,
        partyId: hoaMai,
        meetingId: created.meetingId,
      }),
    ).rejects.toMatchObject({ status: 403 });

    await o.exec(o.host, 'meetings.notes.save', { meetingId: created.meetingId, body: 'Ghi chú sẵn có' });
    const put1 = await o.exec<{ length: number; truncated: boolean }>(o.host, 'meetings.brief_draft.put_to_notes', {
      targetKind: 'agenda',
      targetId: agendaId,
      partyId: hoaMai,
      meetingId: created.meetingId,
    });
    expect(put1.truncated).toBe(false);
    // Repeat click is idempotent and does not duplicate the text.
    await o.exec(o.host, 'meetings.brief_draft.put_to_notes', {
      targetKind: 'agenda',
      targetId: agendaId,
      partyId: hoaMai,
      meetingId: created.meetingId,
    });
    const noteRow = await rows<{ body: string }>(
      'SELECT body FROM ludy_meetings.meeting_note WHERE org_id = $1 AND meeting_id = $2',
      [o.orgId, created.meetingId],
    );
    expect(noteRow[0]?.body).toBe('Ghi chú sẵn có\n\nGhi chú riêng cho Hoa Mai: hỏi về báo giá mới');
    expect((await rows<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.mail_message WHERE org_id = $1', [o.orgId]))[0]?.n).toBe('0');

    // Second draft containing personal email text; first draft deleted via party cascade, second erased via personal_data.erase.
    await o.exec(o.host, 'meetings.brief_draft.save', {
      targetKind: 'meeting',
      targetId: created.meetingId,
      partyId: secondParty,
      body: 'Khách nhắn qua email xoa.ngay@example.vn cần hủy dữ liệu',
    });
    await o.exec(o.host, 'meetings.brief_draft.save', {
      targetKind: 'meeting',
      targetId: created.meetingId,
      partyId: hoaMai,
      body: 'Bản nháp riêng gắn với Hoa Mai không chứa email trong chữ',
    });

    // Save an unrelated draft on secondParty that does NOT match xoa.ngay@example.vn so we also assert aggregate kept count.
    const keptDraftConn = await o.agendaConnection(o.other);
    const otherAgenda = await o.replaceAgenda(keptDraftConn, 'ext-kept-1', ['khac@khach.test']);
    await o.exec(o.other, 'meetings.brief_draft.save', {
      targetKind: 'agenda',
      targetId: otherAgenda,
      partyId: secondParty,
      body: 'Ghi chú nội bộ hoàn toàn bình thường',
    });

    // Erase by matched party email (`hoa.mai@khach.test`) -> erases both the agenda and meeting drafts linked to hoaMai by party_id!
    const eraseByParty = await app.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: 'hoa.mai@khach.test' },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(eraseByParty.erased.find((e) => e.column === 'ludy_meetings.meeting_brief_draft.body')?.rows).toBe(2);

    // Erase by free text (`xoa.ngay@example.vn`) -> erases the body-matching draft while keeping the unrelated draft (counted anonymously in kept).
    const eraseByBody = await app.execute<PersonalDataErasure>(
      'kernel.personal_data.erase',
      { value: 'xoa.ngay@example.vn' },
      { actor: asMfa(o.owner), orgId: o.orgId, idempotencyKey: randomUUID() },
    );
    expect(eraseByBody.erased.find((e) => e.column === 'ludy_meetings.meeting_brief_draft.body')?.rows).toBe(1);
    expect(eraseByBody.kept.find((k) => k.column === 'ludy_meetings.meeting_brief_draft.body')?.rows).toBe(1);

    // Contact ON DELETE CASCADE removes remaining drafts for that party immediately.
    await rows('DELETE FROM ludy_kernel.party WHERE org_id = $1 AND id = $2', [o.orgId, secondParty]);
    expect((await rows<{ n: string }>('SELECT count(*)::text AS n FROM ludy_meetings.meeting_brief_draft WHERE org_id = $1', [o.orgId]))[0]?.n).toBe('0');
  });

  it('enforces block-level idempotency and NOTES_BODY_MAX truncation/full refusal on meetings.brief_draft.put_to_notes (#5242)', async () => {
    const o = await org();
    const hoaMai = await o.party('Công ty Hoa Mai', { email: 'hoa.mai@khach.test' });
    const created = await o.exec<{ meetingId: string }>(o.host, 'meetings.meeting.create', {
      title: 'Họp kiểm tra ghi chú',
      consentMethod: 'told_at_start',
      visibility: 'org',
      language: 'vi',
      keepVideo: false,
    });

    // Short draft that is a proper substring of an existing note paragraph still appends cleanly, then stays idempotent.
    await o.exec(o.host, 'meetings.notes.save', { meetingId: created.meetingId, body: 'Ghi chú sẵn có' });
    await o.exec(o.host, 'meetings.brief_draft.save', {
      targetKind: 'meeting',
      targetId: created.meetingId,
      partyId: hoaMai,
      body: 'Ghi chú',
    });
    const shortPut1 = await o.exec<{ length: number; truncated: boolean }>(o.host, 'meetings.brief_draft.put_to_notes', {
      targetKind: 'meeting',
      targetId: created.meetingId,
      partyId: hoaMai,
      meetingId: created.meetingId,
    });
    expect(shortPut1.truncated).toBe(false);
    await o.exec(o.host, 'meetings.brief_draft.put_to_notes', {
      targetKind: 'meeting',
      targetId: created.meetingId,
      partyId: hoaMai,
      meetingId: created.meetingId,
    });
    const afterShort = await rows<{ body: string }>(
      'SELECT body FROM ludy_meetings.meeting_note WHERE org_id = $1 AND meeting_id = $2',
      [o.orgId, created.meetingId],
    );
    expect(afterShort[0]?.body).toBe('Ghi chú sẵn có\n\nGhi chú');

    // Multi-paragraph draft is also idempotent across repeat clicks.
    await o.exec(o.host, 'meetings.brief_draft.save', {
      targetKind: 'meeting',
      targetId: created.meetingId,
      partyId: hoaMai,
      body: 'Đoạn một\n\nĐoạn hai',
    });
    await o.exec(o.host, 'meetings.brief_draft.put_to_notes', {
      targetKind: 'meeting',
      targetId: created.meetingId,
      partyId: hoaMai,
      meetingId: created.meetingId,
    });
    await o.exec(o.host, 'meetings.brief_draft.put_to_notes', {
      targetKind: 'meeting',
      targetId: created.meetingId,
      partyId: hoaMai,
      meetingId: created.meetingId,
    });
    const afterMulti = await rows<{ body: string }>(
      'SELECT body FROM ludy_meetings.meeting_note WHERE org_id = $1 AND meeting_id = $2',
      [o.orgId, created.meetingId],
    );
    expect(afterMulti[0]?.body).toBe('Ghi chú sẵn có\n\nGhi chú\n\nĐoạn một\n\nĐoạn hai');

    // Near NOTES_BODY_MAX: partial draft fits and returns truncated: true.
    const latestNotes = await o.query<{ updatedAt: string | null }>(o.host, 'meetings.notes.get', { meetingId: created.meetingId });
    await o.exec(o.host, 'meetings.notes.save', {
      meetingId: created.meetingId,
      body: 'a'.repeat(NOTES_BODY_MAX - 10),
      basedOn: latestNotes.updatedAt,
    });
    await o.exec(o.host, 'meetings.brief_draft.save', {
      targetKind: 'meeting',
      targetId: created.meetingId,
      partyId: hoaMai,
      body: 'b'.repeat(30),
    });
    const partialPut = await o.exec<{ length: number; truncated: boolean }>(o.host, 'meetings.brief_draft.put_to_notes', {
      targetKind: 'meeting',
      targetId: created.meetingId,
      partyId: hoaMai,
      meetingId: created.meetingId,
    });
    expect(partialPut).toMatchObject({ length: NOTES_BODY_MAX, truncated: true });

    // At NOTES_BODY_MAX with a new draft: refuses with BRIEF_DRAFT_NOTES_FULL (422) and leaves existing notes untouched.
    await o.exec(o.host, 'meetings.brief_draft.save', {
      targetKind: 'meeting',
      targetId: created.meetingId,
      partyId: hoaMai,
      body: 'Bản nháp không đủ chỗ',
    });
    await expect(
      o.exec(o.host, 'meetings.brief_draft.put_to_notes', {
        targetKind: 'meeting',
        targetId: created.meetingId,
        partyId: hoaMai,
        meetingId: created.meetingId,
      }),
    ).rejects.toMatchObject({ code: 'BRIEF_DRAFT_NOTES_FULL', status: 422 });
    const fullNote = await rows<{ body: string }>(
      'SELECT body FROM ludy_meetings.meeting_note WHERE org_id = $1 AND meeting_id = $2',
      [o.orgId, created.meetingId],
    );
    expect(fullNote[0]?.body.length).toBe(NOTES_BODY_MAX);
  });
  it('refuses a brief draft save over a draft that changed or went since the form loaded it, and saves as before when the form names none (#5926)', async () => {
    const o = await org();
    const hoaMai = await o.party('Công ty Hoa Mai', { email: 'hoa.mai@khach.test' });
    const connId = await o.agendaConnection(o.host);
    const agendaId = await o.replaceAgenda(connId, 'ext-draft-stale', ['hoa.mai@khach.test']);
    const created = await o.exec<{ meetingId: string }>(o.host, 'meetings.meeting.create', { title: 'Họp nháp', consentMethod: 'told_at_start', visibility: 'org', language: 'vi', keepVideo: false });
    await o.exec(o.host, 'meetings.agenda.link', { agendaId, meetingId: created.meetingId });
    const key = { targetKind: 'agenda' as const, targetId: agendaId, partyId: hoaMai };
    const save = (body: string, over: Record<string, unknown> = {}) => o.exec<{ draft: { updatedAt: string } }>(o.host, 'meetings.brief_draft.save', { ...key, body, ...over });
    const tick = () => new Promise((resolve) => setTimeout(resolve, 8));
    // No draft: the form is given none. A second tab that was given none too saves over a draft that has appeared since: refused.
    const first = await save('Bản một', { basedOn: null });
    await expect(save('Tab thứ hai', { basedOn: null })).rejects.toMatchObject({ code: 'DRAFT_STALE', status: 409 });
    await tick();
    const second = await save('Bản hai', { basedOn: first.draft.updatedAt });
    await tick();
    // The form of the first draft is now out of date.
    await expect(save('Bản cũ', { basedOn: first.draft.updatedAt })).rejects.toMatchObject({ code: 'DRAFT_STALE', status: 409 });
    // A draft that was removed (or erased with its contact) is refused too, and a form that was given none saves.
    await o.exec(o.host, 'meetings.brief_draft.remove', key);
    await expect(save('Sau khi xóa', { basedOn: second.draft.updatedAt })).rejects.toMatchObject({ code: 'DRAFT_STALE', status: 409 });
    await save('Từ đầu', { basedOn: null });
    // A form that names nothing is not checked, as it never was.
    const unchecked = await save('Không kiểm tra');
    expect(unchecked.draft.updatedAt).toEqual(expect.any(String));
  });

  it('refuses a new brief draft for a contact erased on request, and still saves for a live one (#8874)', async () => {
    const o = await org();
    const live = await o.party('Công ty Còn', { email: 'con@khach.test' });
    const erased = await o.party('Công ty Sẽ Xóa', { email: 'xoa@khach.test' });
    const connId = await o.agendaConnection(o.host);
    const agendaId = await o.replaceAgenda(connId, 'ext-draft-erased', ['con@khach.test', 'xoa@khach.test']);
    const save = (partyId: string) => o.exec(o.host, 'meetings.brief_draft.save', { targetKind: 'agenda', targetId: agendaId, partyId, body: 'Ghi chú riêng' });
    await save(erased);
    await rows('UPDATE ludy_kernel.party SET erased_at = now() WHERE org_id = $1 AND id = $2', [o.orgId, erased]);
    await expect(save(erased)).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });
    await save(live);
  });

  it('expires stale brief drafts past BRIEF_DRAFT_RETENTION_DAYS after conversation retention purge (#6046)', async () => {
    const o = await org();
    const partyId = await o.party('Công ty Minh Tâm', { email: 'minh.tam@khach.test' });
    await o.exec(o.owner, 'kernel.conversation.retention_set', { retentionMonths: 6 });

    const excerpt = 'Chị Mai hẹn gửi lại bảng giá chi tiết vào đầu tuần.';
    await o.comment(partyId, excerpt, 60);
    await o.mail(partyId, excerpt, 60);
    const connId = await o.agendaConnection(o.host);
    const start = new Date(Date.now() + 60 * 60_000).toISOString();
    const end = new Date(Date.now() + 120 * 60_000).toISOString();
    await worker.execute(
      'meetings.agenda.replace',
      {
        connectionId: connId,
        from: new Date(Date.now() - 30 * 60_000).toISOString(),
        events: ['ext-past-agenda', 'ext-orphan-agenda', 'ext-fresh-agenda'].map((externalId) => ({
          id: externalId,
          title: 'Họp định kỳ với khách',
          startsAt: start,
          endsAt: end,
          timeZone: VN,
          joinUrl: 'https://meet.google.com/abc-defg-hij',
          invitees: 2,
          attendeeEmails: ['minh.tam@khach.test'],
          series: null,
        })),
      },
      { actor: SYSTEM, orgId: o.orgId },
    );
    const agendaRows = await rows<{ id: string; external_id: string }>(
      `SELECT id, external_id FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND connection_id = $2`,
      [o.orgId, connId],
    );
    const pastAgendaId = agendaRows.find((r) => r.external_id === 'ext-past-agenda')!.id;
    const orphanedAgendaId = agendaRows.find((r) => r.external_id === 'ext-orphan-agenda')!.id;
    const freshAgendaId = agendaRows.find((r) => r.external_id === 'ext-fresh-agenda')!.id;

    const pastMeetingId = (
      await o.exec<{ meetingId: string }>(o.host, 'meetings.meeting.create', {
        title: 'Họp cũ đã quá 30 ngày',
        consentMethod: 'told_at_start',
        visibility: 'org',
        language: 'vi',
        keepVideo: false,
      })
    ).meetingId;
    const freshMeetingId = (
      await o.exec<{ meetingId: string }>(o.host, 'meetings.meeting.create', {
        title: 'Họp gần đây trong hạn 30 ngày',
        consentMethod: 'told_at_start',
        visibility: 'org',
        language: 'vi',
        keepVideo: false,
      })
    ).meetingId;

    const staleBookingId = await o.book(bookableDay(3), 9 * 60, 'minh.tam@khach.test');
    const freshBookingId = await o.book(bookableDay(4), 10 * 60, 'minh.tam@khach.test');

    // Confirm crm.contact.meeting_facts exposes the inbound excerpt before saving drafts.
    const facts = await o.query<MeetingFactsOutput>(o.host, 'crm.contact.meeting_facts', {
      targetKind: 'agenda',
      targetId: pastAgendaId,
    });
    expect(facts.contacts[0]?.messages.some((m) => m.includes('bảng giá chi tiết'))).toBe(true);

    const draftBody = `Trích tin nhắn khách: ${excerpt}`;
    for (const [targetKind, targetId] of [
      ['agenda', pastAgendaId],
      ['agenda', orphanedAgendaId],
      ['agenda', freshAgendaId],
      ['meeting', pastMeetingId],
      ['meeting', freshMeetingId],
      ['booking', staleBookingId],
      ['booking', freshBookingId],
    ] as const) {
      await o.exec(o.host, 'meetings.brief_draft.save', {
        targetKind,
        targetId,
        partyId,
        body: draftBody,
      });
    }

    // Age conversation past 6-month retention, purge expired threads, then age the 4 expired brief targets beyond BRIEF_DRAFT_RETENTION_DAYS (30d).
    const pastDays = BRIEF_DRAFT_RETENTION_DAYS + 5;
    await rows(
      `UPDATE ludy_kernel.conversation
          SET status = 'resolved',
              resolved_at = now() - interval '7 months',
              last_message_at = now() - interval '7 months',
              opened_at = now() - interval '7 months'
        WHERE org_id = $1`,
      [o.orgId],
    );
    const purged = await worker.execute<{ threads: number; messages: number }>(
      'kernel.conversation.purge_expired',
      { limit: 100 },
      { actor: SYSTEM, orgId: o.orgId },
    );
    expect(purged.threads).toBeGreaterThanOrEqual(2);
    expect(purged.messages).toBeGreaterThanOrEqual(2);
    expect((await rows<{ n: string }>('SELECT count(*)::text AS n FROM ludy_kernel.conversation WHERE org_id = $1', [o.orgId]))[0]?.n).toBe('0');

    await rows(
      `UPDATE ludy_meetings.calendar_agenda
          SET starts_at = now() - make_interval(days => $2, hours => 1),
              ends_at = now() - make_interval(days => $2),
              updated_at = now() - make_interval(days => $2)
        WHERE org_id = $1 AND id = $3`,
      [o.orgId, pastDays, pastAgendaId],
    );
    await rows(
      `UPDATE ludy_meetings.calendar_agenda
          SET starts_at = now() + interval '2 days',
              ends_at = now() + interval '2 days' + interval '1 hour'
        WHERE org_id = $1 AND id = $2`,
      [o.orgId, freshAgendaId],
    );
    await rows(`DELETE FROM ludy_meetings.calendar_agenda WHERE org_id = $1 AND id = $2`, [o.orgId, orphanedAgendaId]);
    await rows(`UPDATE ludy_meetings.meeting_brief_draft SET updated_at = now() - make_interval(days => $2) WHERE org_id = $1 AND target_kind = 'agenda' AND target_id = $3`, [o.orgId, pastDays, orphanedAgendaId]);
    await rows(`UPDATE ludy_meetings.meeting SET started_at = now() - make_interval(days => $2 + 1), ended_at = now() - make_interval(days => $2) WHERE org_id = $1 AND id = $3`, [o.orgId, pastDays, pastMeetingId]);
    await rows(`UPDATE ludy_meetings.meeting SET started_at = now() - interval '6 days', ended_at = now() - interval '5 days' WHERE org_id = $1 AND id = $2`, [o.orgId, freshMeetingId]);
    await rows(`UPDATE ludy_meetings.meeting_brief_draft SET updated_at = now() - make_interval(days => $2) WHERE org_id = $1 AND target_kind = 'booking' AND target_id = $3`, [o.orgId, pastDays, staleBookingId]);
    await rows(`UPDATE ludy_meetings.meeting_brief_draft SET updated_at = now() - interval '5 days' WHERE org_id = $1 AND target_kind = 'booking' AND target_id = $2`, [o.orgId, freshBookingId]);

    const deleted = await pruneStaleBriefDrafts({
      workerDb: createDb(workerPool),
      log: { log: () => undefined, error: () => undefined },
    });
    expect(deleted).toBe(4);

    const remaining = await rows<{ target_kind: string; target_id: string }>(
      `SELECT target_kind, target_id FROM ludy_meetings.meeting_brief_draft WHERE org_id = $1 ORDER BY target_kind, target_id`,
      [o.orgId],
    );
    expect(remaining).toEqual(
      [
        { target_kind: 'agenda', target_id: freshAgendaId },
        { target_kind: 'booking', target_id: freshBookingId },
        { target_kind: 'meeting', target_id: freshMeetingId },
      ].sort((a, b) => a.target_kind.localeCompare(b.target_kind) || a.target_id.localeCompare(b.target_id)),
    );

    // Definer hardening checks: app role denied; worker inside org context refused; p_days < 30 and out-of-range limit refused.
    await expect(appPool.query(`SELECT ludy_meetings.meeting_brief_draft_prune_stale(30, 100)`)).rejects.toThrow();

    const wClient = await workerPool.connect();
    let inTx = false;
    try {
      await wClient.query('BEGIN');
      inTx = true;
      await wClient.query('SELECT ludy_kernel.enter_system_context($1::uuid)', [o.orgId]);
      await expect(wClient.query(`SELECT ludy_meetings.meeting_brief_draft_prune_stale(30, 100)`)).rejects.toThrow(/MEETINGS_WORKER_ONLY/);
      await wClient.query('ROLLBACK');
      inTx = false;
    } finally {
      if (inTx) await wClient.query('ROLLBACK').catch(() => undefined);
      wClient.release();
    }

    await expect(workerPool.query(`SELECT ludy_meetings.meeting_brief_draft_prune_stale(15, 100)`)).rejects.toThrow(/BRIEF_DRAFT_PRUNE_DAYS/);
    await expect(workerPool.query(`SELECT ludy_meetings.meeting_brief_draft_prune_stale(0, 100)`)).rejects.toThrow(/BRIEF_DRAFT_PRUNE_DAYS/);
    await expect(workerPool.query(`SELECT ludy_meetings.meeting_brief_draft_prune_stale(30, 0)`)).rejects.toThrow(/BRIEF_DRAFT_PRUNE_LIMIT/);
    await expect(workerPool.query(`SELECT ludy_meetings.meeting_brief_draft_prune_stale(30, 5001)`)).rejects.toThrow(/BRIEF_DRAFT_PRUNE_LIMIT/);
  });

  it('resolves non-calendar meeting_link (party_id and deal_id -> duplicate_of) in crm.contact.meeting_facts, caps at 3, and honors includeLinked: false (#6669)', async () => {
    const o = await org();
    const foreign = await org();
    const today = zonedDate(VN, Date.now());
    const cust = await o.party('A Khách Link Trực Tiếp');
    // Merged into `cust` only after it is linked below: a new link to a merged duplicate is refused (#8874), but a link made before the merge must still resolve to its survivor.
    const custDup = await o.party('A Khách Link (trùng)');
    const dealParty = await o.party('B Khách Qua Cơ Hội');
    const dealPartyDup = await o.party('B Khách Qua Cơ Hội (trùng)', { duplicateOf: dealParty });
    const thirdParty = await o.party('C Khách Thứ Ba');
    const fourthParty = await o.party('D Khách Thứ Tư');

    const linkedDeal = await o.deal(dealPartyDup, 'Cơ hội qua meeting_link', '18000000');
    await o.sale(cust, 'S-LINK-1', addDays(today, -40), '4200000');

    const manualMeeting = (
      await o.exec<{ meetingId: string }>(o.host, 'meetings.meeting.create', {
        title: 'Họp trực tiếp không qua lịch',
        consentMethod: 'told_at_start',
        visibility: 'org',
        language: 'vi',
        keepVideo: false,
      })
    ).meetingId;

    await o.exec(o.host, 'meetings.link.add', { meetingId: manualMeeting, kind: 'party', targetId: custDup });
    await rows('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [o.orgId, custDup, cust]);
    await o.exec(o.host, 'meetings.link.add', { meetingId: manualMeeting, kind: 'party', targetId: thirdParty });
    await o.exec(o.host, 'meetings.link.add', { meetingId: manualMeeting, kind: 'party', targetId: fourthParty });
    await o.exec(o.host, 'meetings.link.add', { meetingId: manualMeeting, kind: 'deal', targetId: linkedDeal.id });

    const out = await o.query<MeetingFactsOutput>(o.host, 'crm.contact.meeting_facts', {
      targetKind: 'meeting',
      targetId: manualMeeting,
    });
    expect(out.contacts).toHaveLength(3);
    expect(out.contacts.map((c) => c.partyId)).toEqual([cust, dealParty, thirdParty]);
    expect(out.contacts[0]?.invoices).toMatchObject({ openCount: 1, overdueAmount: '4200000' });
    expect(out.contacts[1]?.deals.map((d) => d.dealId)).toEqual([linkedDeal.id]);

    const skippedLinked = await o.query<MeetingFactsOutput>(o.host, 'crm.contact.meeting_facts', {
      targetKind: 'meeting',
      targetId: manualMeeting,
      includeLinked: false,
    });
    expect(skippedLinked.contacts).toEqual([]);

    // Cross-org caller cannot resolve another org's manual meeting links.
    await expect(
      foreign.query(foreign.owner, 'crm.contact.meeting_facts', {
        targetKind: 'meeting',
        targetId: manualMeeting,
      }),
    ).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
  });

  it('ignores grant-linked threads in crm.contact.meeting_facts and includes only person-linked threads (#8311)', async () => {
    const o = await org();
    const cust = await o.party('Công ty Chống Giả Mạo', { email: 'chong-gia@khach.test' });
    await o.comment(cust, 'Tin nhắn từ hội thoại do người gắn', 10, 'person');
    await o.comment(cust, 'Tin nhắn tiêm nhiễm từ hội thoại do AI gắn', 2, 'grant');

    const manualMeeting = (
      await o.exec<{ meetingId: string }>(o.host, 'meetings.meeting.create', {
        title: 'Họp kiểm tra liên kết hội thoại',
        consentMethod: 'told_at_start',
        visibility: 'org',
        language: 'vi',
        keepVideo: false,
      })
    ).meetingId;
    await o.exec(o.host, 'meetings.link.add', { meetingId: manualMeeting, kind: 'party', targetId: cust });

    const out = await o.query<MeetingFactsOutput>(o.host, 'crm.contact.meeting_facts', {
      targetKind: 'meeting',
      targetId: manualMeeting,
    });
    expect(out.contacts).toHaveLength(1);
    expect(out.contacts[0]?.messages).toEqual(['Tin nhắn từ hội thoại do người gắn']);
  });
});
