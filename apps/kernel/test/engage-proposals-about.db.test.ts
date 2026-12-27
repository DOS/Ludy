// SPDX-License-Identifier: AGPL-3.0-only
// What the Inbox card of an AI coworker's Engage proposal says it is ABOUT (epic #3857, E4, issue #3863): not ids, but what the approver approves, read from the real records as the approver: a booking's guest,
// meeting type and current time; a quote's number, state, total, customer and the customer's own email beside the address the AI proposes; a post's title and channels; an ad launch's campaign, account, state and
// budget. Only owners and admins get the card; an id the database does not know gives no lines and no error. The fixtures (a bookable event type, a sent-ready quote, a post, a live launch) are the ones of the
// CRM, Social and Ads twin tests, copied. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { upsertIdentity } from '@ludy/kernel';
import { isVietnamHoliday, zonedDate, zonedInstant, type Deal, type EventType, type PipelineStage, type Quote } from '@ludy/kernel-contract';
import { emailCommands, emailQueries } from '@ludy/mod-email';
import type { PostView } from '@ludy/mod-social';
import { bookingRequest } from '../src/booking-page.ts';
import { ADMIN, startHarness, type Harness } from './engage-proposals-harness.ts';

const suite = ADMIN ? describe : describe.skip;
const VN = 'Asia/Ho_Chi_Minh';
const DAY = 86_400_000;
const HASH = `sha256:${'b'.repeat(64)}`;
const addDays = (day: string, days: number): string => new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);

// A day at least three days ahead that is not a Vietnamese public holiday, in Vietnam time.
function bookableDay(offset = 3): string {
  let date = zonedDate(VN, Date.now() + offset * DAY);
  while (isVietnamHoliday(date)) date = zonedDate(VN, Date.parse(`${date}T12:00:00Z`) + DAY);
  return date;
}
const at = (date: string, minute: number) => new Date(zonedInstant(VN, date, minute)).toISOString().replace('.000Z', 'Z');
const item = (over: Record<string, unknown> = {}) => ({ kind: 'item' as const, description: 'Gói kế toán năm', unit: 'gói', quantity: '2', unitPrice: '1500000', vatRate: '10%', ...over });

type About = Array<{ label: string; value: string }>;
interface Detail {
  engage: { about: About; fields: Array<{ key: string; value: string }> } | null;
}

suite('what the card of an AI coworker\'s ask is about (#3863)', () => {
  let h: Harness;
  let slug = '';
  let eventTypeId = '';
  let partyId = '';
  let dealId = '';
  let today = '';
  let connectionId = '';
  const day = bookableDay();
  const D = (n: number) => addDays(today, n);
  beforeAll(async () => {
    h = await startHarness('engage_about', { commands: emailCommands, queries: emailQueries });
    slug = (await h.q<{ slug: string }>('SELECT slug FROM ludy_kernel.tenant WHERE org_id = $1', [h.orgId])).rows[0]?.slug as string;
    today = (await h.q<{ d: string }>("SELECT (now() AT TIME ZONE 'UTC')::date::text AS d")).rows[0]?.d as string;
    await exec('kernel.calendar.hours.save', { timeZone: VN, windows: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, start: 0, end: 1440 })) });
    eventTypeId = (
      await exec<EventType>('crm.event_type.create', {
        slug: 'tu-van',
        title: 'Tư vấn thuế',
        description: null,
        durationMin: 30,
        bufferBeforeMin: 0,
        bufferAfterMin: 0,
        minNoticeMin: 0,
        horizonDays: 60,
        dailyLimit: null,
        locationKind: 'video',
        locationValue: 'https://meet.example.test/x',
        hostUserId: h.owner,
      })
    ).id;
    partyId = (await h.q<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind, email, tax_code, address) VALUES ($1, 'Công ty Khách', 'organization', 'khach@example.test', '0312345678', '12 Lê Lợi, Quận 1') RETURNING id", [h.orgId])).rows[0]?.id as string;
    await exec<PipelineStage[]>('crm.pipeline.setup', {});
    dealId = (await exec<Deal>('crm.deal.create', { partyId, title: 'Gói kế toán năm', amount: '15000000', expectedClose: '2026-12-31' })).id;
    connectionId = randomUUID();
    await h.q("INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'sandbox', $3, 'Kênh thử', $4)", [h.orgId, connectionId, `acct-${randomUUID().slice(0, 8)}`, h.owner]);
    await withoutGuard('ludy_ads.ad_org_setting', 'switch_guard', async (c) => {
      await c.query('INSERT INTO ludy_ads.ad_org_setting (org_id, write_enabled, launches_blocked) VALUES ($1, true, false) ON CONFLICT DO NOTHING', [h.orgId]);
      await c.query('UPDATE ludy_ads.ad_org_setting SET write_enabled = true, launches_blocked = false WHERE org_id = $1', [h.orgId]);
    });
  }, 300_000);
  afterAll(async () => {
    await h?.stop();
  });

  const exec = <O = unknown>(command: string, input: unknown) => h.runtime.execute<O>(command, input, { actor: h.person(h.owner), orgId: h.orgId });
  // The card as the owner reads it: the proposal asked through a company grant, then kernel.inbox.get.
  async function cardOf(command: string, payload: Record<string, unknown>): Promise<{ id: string; about: About | undefined; engage: Detail['engage'] }> {
    const { actor } = await h.grant();
    const made = await h.propose(actor, command, payload);
    const detail = await h.runtime.query<Detail>('kernel.inbox.get', { id: made.proposalId }, { actor: h.person(h.owner), orgId: h.orgId });
    return { id: made.proposalId, about: detail.engage?.about, engage: detail.engage };
  }

  async function withoutGuard(table: string, trigger: string | readonly string[], fn: (c: pg.Client) => Promise<void>): Promise<void> {
    const c = new pg.Client({ connectionString: h.adminUrl });
    await c.connect();
    try {
      await c.query('BEGIN');
      const triggers = typeof trigger === 'string' ? [trigger] : trigger;
      for (const t of triggers) await c.query(`ALTER TABLE ${table} DISABLE TRIGGER ${t}`);
      await fn(c);
      for (const t of triggers) await c.query(`ALTER TABLE ${table} ENABLE ALWAYS TRIGGER ${t}`);
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      await c.end();
    }
  }

  // A confirmed booking of the type at `minute` of the day.
  let guests = 0;
  async function booking(minute: number) {
    guests += 1;
    const email = `khach${guests}@example.test`;
    await bookingRequest(h.runtime, slug, 'tu-van', { startsAt: at(day, minute), name: 'Nguyễn Văn Khách', email, phone: '0901234567', note: 'Hỏi về thuế', timeZone: VN });
    const row = (await h.q<{ id: string }>('SELECT id FROM ludy_crm.booking WHERE org_id = $1 AND starts_at = $2', [h.orgId, at(day, minute)])).rows[0];
    const bookingId = row?.id as string;
    await h.system('test.crm.booking', 'crm.booking.confirm', { bookingId });
    return { bookingId, email };
  }

  it('booking move and cancel: the guest, the guest\'s email, the meeting type and the time the booking holds now', async () => {
    const { bookingId, email } = await booking(600);
    const move = await cardOf('crm.booking.move_approved', { bookingId, startsAt: at(day, 720) });
    expect(move.about).toEqual([
      { label: 'guest', value: 'Nguyễn Văn Khách' },
      { label: 'guestEmail', value: email },
      { label: 'eventType', value: 'Tư vấn thuế' },
      { label: 'bookingTime', value: at(day, 600) },
    ]);
    // The new time the AI proposes stays in the card's own fields, beside the one it holds now.
    expect(move.engage?.fields.find((f) => f.key === 'startsAt')?.value).toBe(at(day, 720));
    const cancel = await cardOf('crm.booking.cancel_approved', { bookingId });
    expect(cancel.about).toEqual(move.about);
  });

  it('booking create (#6576): the contact, their email on file, and the meeting type, beside the proposed start time', async () => {
    const card = await cardOf('crm.booking.create_approved', { eventTypeId, partyId, startsAt: at(day, 660), note: 'Trao đổi hợp đồng' });
    expect(card.about).toEqual([
      { label: 'party', value: 'Công ty Khách' },
      { label: 'partyEmail', value: 'khach@example.test' },
      { label: 'eventType', value: 'Tư vấn thuế' },
    ]);
    expect(card.engage?.fields.find((f) => f.key === 'startsAt')?.value).toBe(at(day, 660));
    expect(card.engage?.fields.find((f) => f.key === 'note')?.value).toBe('Trao đổi hợp đồng');

    // Merged duplicate parties are excluded from bookingCreateAbout (#6613).
    const mergedId = (
      await h.q<{ id: string }>(
        "INSERT INTO ludy_kernel.party (org_id, name, kind, email, duplicate_of) VALUES ($1, 'Trùng', 'person', 'dup@example.test', $2) RETURNING id",
        [h.orgId, partyId],
      )
    ).rows[0]?.id as string;
    const mergedCard = await cardOf('crm.booking.create_approved', { eventTypeId, partyId: mergedId, startsAt: at(day, 660) });
    expect(mergedCard.about).toEqual([{ label: 'eventType', value: 'Tư vấn thuế' }]);
  });

  it('quote send: the number, state, total and customer, and the customer\'s own email beside the address the AI proposes', async () => {
    const empty = await exec<Quote>('crm.quote.save', { dealId, lines: [] });
    const quote = await exec<Quote>('crm.quote.save', { quoteId: empty.id, version: empty.version, lines: [item()] });
    const card = await cardOf('crm.quote.send_approved', { quoteId: quote.id, version: quote.version, via: 'email', to: 'someone-else@example.test' });
    // A draft has no number yet: the line is left out. The total is what the database stores with its ISO currency code.
    expect(card.about).toEqual([
      { label: 'quoteStatus', value: 'draft' },
      { label: 'quoteTotal', value: '3300000.0000 VND' },
      { label: 'party', value: 'Công ty Khách' },
      { label: 'partyEmail', value: 'khach@example.test' },
      // The address is not the customer's own on file: flagged (#8200).
      { label: 'recipientMismatch', value: 'yes' },
    ]);
    expect(card.engage?.fields.find((f) => f.key === 'to')?.value).toBe('someone-else@example.test');
    // The customer's own address (any case, with spaces) is no mismatch; so is no address at all (the mail goes to the customer's).
    const same = await cardOf('crm.quote.send_approved', { quoteId: quote.id, version: quote.version, via: 'email', to: ' Khach@Example.test ' });
    expect(same.about?.some((a) => a.label === 'recipientMismatch')).toBe(false);
    // By link the address is not used, so there is nothing to flag.
    const byLink = await cardOf('crm.quote.send_approved', { quoteId: quote.id, version: quote.version, via: 'link', to: 'someone-else@example.test' });
    expect(byLink.about?.some((a) => a.label === 'recipientMismatch')).toBe(false);
    const none = await cardOf('crm.quote.send_approved', { quoteId: quote.id, version: quote.version, via: 'email' });
    expect(none.about?.some((a) => a.label === 'recipientMismatch')).toBe(false);
    // Sent, it has its number.
    await exec('crm.quote.send', { quoteId: quote.id, version: quote.version, via: 'link' });
    const sentNumber = (await h.q<{ number: string }>('SELECT number FROM ludy_crm.quote WHERE org_id = $1 AND id = $2', [h.orgId, quote.id])).rows[0]?.number as string;
    expect(sentNumber).toBeTruthy();
    const again = await cardOf('crm.quote.send_approved', { quoteId: quote.id, version: quote.version + 1, via: 'link' });
    expect(again.about?.slice(0, 2)).toEqual([
      { label: 'quote', value: sentNumber },
      { label: 'quoteStatus', value: 'sent' },
    ]);
  });

  it('quote send above the org\'s discount threshold: flagged with both percents, and not at all when no threshold is set (#11936)', async () => {
    const empty = await exec<Quote>('crm.quote.save', { dealId, lines: [] });
    const quote = await exec<Quote>('crm.quote.save', { quoteId: empty.id, version: empty.version, lines: [item({ discountPercent: '12.5' })] });
    const ask = { quoteId: quote.id, version: quote.version, via: 'link' };
    expect((await cardOf('crm.quote.send_approved', ask)).about?.some((a) => a.label === 'requiresDiscountApproval')).toBe(false);
    const setting = { validDays: 14, defaultVat: '10%', defaultTerms: null };
    await exec('crm.quote_setting.set', { ...setting, discountApprovalThresholdPct: '10' });
    try {
      expect((await cardOf('crm.quote.send_approved', ask)).about).toContainEqual({ label: 'requiresDiscountApproval', value: '12.5% > 10%' });
    } finally {
      await exec('crm.quote_setting.set', { ...setting, discountApprovalThresholdPct: null });
    }
  });

  it('quote send to a customer with no email on file: any address the AI names is flagged (#8200)', async () => {
    const bare = (await h.q<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind, tax_code, address) VALUES ($1, 'Khách không email', 'organization', '0312345679', '1 Lê Lợi') RETURNING id", [h.orgId])).rows[0]?.id as string;
    const bareDeal = (await exec<Deal>('crm.deal.create', { partyId: bare, title: 'Gói nhỏ', amount: '1000000', expectedClose: '2026-12-31' })).id;
    const empty = await exec<Quote>('crm.quote.save', { dealId: bareDeal, lines: [] });
    const quote = await exec<Quote>('crm.quote.save', { quoteId: empty.id, version: empty.version, lines: [item()] });
    const card = await cardOf('crm.quote.send_approved', { quoteId: quote.id, version: quote.version, via: 'email', to: 'new@example.test' });
    expect(card.about?.some((a) => a.label === 'recipientMismatch')).toBe(true);
  });

  it('reply: marked moved once the thread has a newer message than the one the AI read; a private reply names its comment (#8200)', async () => {
    const threadId = `thread-${randomUUID().slice(0, 8)}`;
    const ingest = (text: string, n: number) =>
      h.system('conversations', 'kernel.conversation.ingest', { connectionId, events: [{ kind: 'comment_thread', threadId, postId: 'post-1', messageId: `m-${threadId}-${n}`, direction: 'in', contact: { id: `u-${threadId}`, name: 'Trần Thị Khách' }, text, at: new Date(Date.now() + n * 1000).toISOString() }] });
    await ingest('Còn hàng không shop?', 1);
    const row = async () => (await h.q<{ id: string; last_seq: string }>('SELECT id, last_seq::text FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = $2', [h.orgId, threadId])).rows[0] as { id: string; last_seq: string };
    const first = await row();
    const upToDate = await cardOf('kernel.conversation.reply_approved', { conversationId: first.id, body: 'Dạ còn ạ', lastSeenSeq: Number(first.last_seq) });
    expect(upToDate.about?.some((a) => a.label === 'conversationMoved')).toBe(false);
    await ingest('Mình cần gấp nhé', 2);
    const moved = await cardOf('kernel.conversation.reply_approved', { conversationId: first.id, body: 'Dạ còn ạ', lastSeenSeq: Number(first.last_seq) });
    expect(moved.about).toContainEqual({ label: 'conversationMoved', value: 'yes' });
    // The comment a private reply answers is named as such, not as what the customer last wrote.
    const message = (await h.q<{ id: string }>("SELECT id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2 AND direction = 'in' ORDER BY seq LIMIT 1", [h.orgId, first.id])).rows[0]?.id as string;
    const priv = await cardOf('kernel.conversation.reply_privately_approved', { messageId: message, body: 'Dạ mình nhắn riêng ạ' });
    expect(priv.about).toContainEqual({ label: 'targetComment', value: 'Còn hàng không shop?' });
    expect(priv.about?.some((a) => a.label === 'customerMessage')).toBe(false);
  });

  it('quote accept: the quote, the customer\'s cited message with its channel and contact, and a verdict of the deterministic citation check', async () => {
    const empty = await exec<Quote>('crm.quote.save', { dealId, lines: [] });
    const ready = await exec<Quote>('crm.quote.save', { quoteId: empty.id, version: empty.version, lines: [item()] });
    const quote = (await exec<{ quote: Quote }>('crm.quote.send', { quoteId: ready.id, version: ready.version, via: 'link' })).quote;
    const cited = async (linkTo: string | null, at: Date) => {
      const threadId = `thread-${randomUUID().slice(0, 8)}`;
      const event = { kind: 'comment_thread' as const, threadId, postId: 'post-1', messageId: `m-${threadId}`, direction: 'in' as const, contact: { id: `u-${threadId}`, name: 'Trần Thị Khách' }, text: 'Đồng ý nhé, chốt giúp mình', at: at.toISOString() };
      await h.system('conversations', 'kernel.conversation.ingest', { connectionId, events: [event] });
      const conversation = (await h.q<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND channel_connection_id = $2 AND external_thread_id = $3', [h.orgId, connectionId, threadId])).rows[0]?.id as string;
      if (linkTo) await h.q('UPDATE ludy_kernel.conversation SET party_id = $3, party_linked_by = \'person\' WHERE org_id = $1 AND id = $2', [h.orgId, conversation, linkTo]);
      return (await h.q<{ id: string }>("SELECT id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2 AND direction = 'in'", [h.orgId, conversation])).rows[0]?.id as string;
    };
    const verdict = async (messageId: string) => {
      const card = await cardOf('crm.quote.accept_approved', { quoteId: quote.id, version: quote.version, messageId });
      return card.about?.find((a) => a.label === 'citationState')?.value;
    };
    const good = await cardOf('crm.quote.accept_approved', { quoteId: quote.id, version: quote.version, messageId: await cited(partyId, new Date(Date.now() + 5_000)) });
    expect(good.about).toEqual(
      expect.arrayContaining([
        { label: 'quoteStatus', value: 'sent' },
        { label: 'party', value: 'Công ty Khách' },
        { label: 'channel', value: 'sandbox: Kênh thử' },
        { label: 'contact', value: 'Trần Thị Khách' },
        { label: 'customerMessage', value: 'Đồng ý nhé, chốt giúp mình' },
        { label: 'citationState', value: 'ok' },
      ]),
    );
    expect(await verdict(await cited(null, new Date(Date.now() + 5_000)))).toBe('wrong_thread');
    expect(await verdict(await cited(partyId, new Date(Date.UTC(2020, 0, 1))))).toBe('before_send');
    const skewed = await cited(partyId, new Date(Date.now() + 5_000));
    await h.q(
      'UPDATE ludy_kernel.conversation_message SET received_at = (SELECT sent_at - interval \'1 second\' FROM ludy_crm.quote WHERE org_id = $1 AND id = $2) WHERE org_id = $1 AND id = $3',
      [h.orgId, quote.id, skewed],
    );
    expect(await verdict(skewed)).toBe('before_send');
    expect(await verdict(randomUUID())).toBe('missing');

    // A bio page inquiry (#8160, #8164): the visitor typed the phone number, so even a thread a person linked via kernel.conversation.link_contact is not the customer's verified message.
    const bioInquiryId = randomUUID();
    await h.system('conversations', 'kernel.conversation.bio_inquiry_ingest', { inquiryId: bioInquiryId, pageId: randomUUID(), slug: 'cua-hang-khach', name: 'Trần Thị Khách', phone: '0900 123 456', message: 'Đồng ý nhé, chốt giúp mình', consentVersion: 'v1', consentedAt: new Date(Date.now() + 5_000).toISOString() });
    const bioConversation = (await h.q<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = $2', [h.orgId, `bio:${bioInquiryId}`])).rows[0]?.id as string;
    await exec('kernel.conversation.link_contact', { conversationId: bioConversation, partyId });
    const bioMessage = (await h.q<{ id: string }>("SELECT id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2 AND direction = 'in'", [h.orgId, bioConversation])).rows[0]?.id as string;
    expect(await verdict(bioMessage)).toBe('not_customer');

    // A thread a connected AI app linked to the customer (#8188): the verdict says so, and a person's confirmation turns it to ok.
    const { actor: dy } = await h.grant();
    const appThreadId = `thread-${randomUUID().slice(0, 8)}`;
    await h.system('conversations', 'kernel.conversation.ingest', { connectionId, events: [{ kind: 'comment_thread', threadId: appThreadId, postId: 'post-1', messageId: `m-${appThreadId}`, direction: 'in', contact: { id: `u-${appThreadId}`, name: 'Người lạ' }, text: 'Đồng ý, chốt nhé', at: new Date(Date.now() + 5_000).toISOString() }] });
    const appConversation = (await h.q<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND channel_connection_id = $2 AND external_thread_id = $3', [h.orgId, connectionId, appThreadId])).rows[0]?.id as string;
    const appMessage = (await h.q<{ id: string }>("SELECT id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2 AND direction = 'in'", [h.orgId, appConversation])).rows[0]?.id as string;
    await h.runtime.execute('kernel.mcp.conversation_link_contact', { conversationId: appConversation, partyId }, { actor: dy, orgId: h.orgId });
    expect(await verdict(appMessage)).toBe('linked_by_app');
    await exec('kernel.conversation.link_contact', { conversationId: appConversation, partyId });
    expect(await verdict(appMessage)).toBe('ok');
  });

  it('post submit and variant schedule: the post\'s title (or the start of its text) and the channels of the variants the ask names, all of them when it names none', async () => {
    const second = randomUUID();
    await h.q("INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'sandbox', $3, 'Kênh hai', $4)", [h.orgId, second, `acct-${randomUUID().slice(0, 8)}`, h.owner]);
    const body = `Khuyến mãi tháng 12 ${'x'.repeat(200)}`;
    const { postId } = await exec<{ postId: string }>('social.post.create', { body, channels: [{ connectionId }, { connectionId: second }] });
    const post = await h.runtime.query<PostView>('social.post.get', { postId }, { actor: h.person(h.owner), orgId: h.orgId });
    const first = post.variants[0]?.id as string;
    const named = await cardOf('social.post.submit_approved', { postId, variantIds: [first] });
    expect(named.about).toEqual([
      { label: 'post', value: body.slice(0, 120) },
      { label: 'channels', value: expect.stringMatching(/^Kênh (thử|hai)$/) },
    ]);
    const all = await cardOf('social.post.submit_approved', { postId });
    const channels = all.about?.find((a) => a.label === 'channels')?.value.split(', ').sort();
    expect(channels).toEqual(['Kênh hai', 'Kênh thử']);
    // A title wins over the text.
    await h.q("UPDATE ludy_social.post SET title = 'Tiêu đề bài' WHERE org_id = $1 AND id = $2", [h.orgId, postId]);
    const scheduled = await cardOf('social.variant.schedule_approved', { postId, at: new Date(Date.now() + 4 * 3_600_000).toISOString() });
    expect(scheduled.about?.[0]).toEqual({ label: 'post', value: 'Tiêu đề bài' });
  });

  // A live launch of 100 000 VND a day (begun three days ago, ending in ten), named after its plan, in a named account.
  async function rig(): Promise<string> {
    const connection = randomUUID();
    const account = randomUUID();
    await h.q(`INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, scopes, connected_by) VALUES ($1, $2, 'sandbox_ads', $3, 'Thử', '{}', $4)`, [h.orgId, connection, `acct-${connection.slice(0, 8)}`, h.owner]);
    await h.q(`INSERT INTO ludy_ads.ad_account (org_id, id, channel_connection_id, provider, external_account_id, name, backfill_from, currency, time_zone) VALUES ($1, $2, $3, 'sandbox_ads', $4, 'Tài khoản Tiệm Bánh', '2025-10-01', 'VND', $5)`, [h.orgId, account, connection, `acct-${connection.slice(0, 8)}`, VN]);
    const draft = randomUUID();
    await h.q(`INSERT INTO ludy_ads.ad_campaign_draft (org_id, id, ad_account_id, name, objective, created_by) VALUES ($1, $2, $3, 'Khuyến mãi Tết', 'traffic', $4)`, [h.orgId, draft, account, h.owner]);
    const launch = randomUUID();
    await h.q(
      `INSERT INTO ludy_ads.ad_launch (org_id, id, ad_account_id, draft_id, proposal_id, plan_hash, currency, daily_budget, start_on, end_on, amount, commit_until, created_by, state)
       VALUES ($1, $2, $3, $4, $5, $6, 'VND', '100000', $7, $8, '1400000', $8, $9, 'queued')`,
      [h.orgId, launch, account, draft, randomUUID(), HASH, D(-3), D(10), h.owner],
    );
    await withoutGuard('ludy_ads.ad_launch', 'launch_guard', async (c) => {
      await c.query(`UPDATE ludy_ads.ad_launch SET state = 'launching', step = 'campaign' WHERE org_id = $1 AND id = $2`, [h.orgId, launch]);
      await c.query(`UPDATE ludy_ads.ad_launch SET state = 'live', step = 'live' WHERE org_id = $1 AND id = $2`, [h.orgId, launch]);
    });
    return launch;
  }

  it('ads launch stop and budget lower: the campaign, the account, the state and the budget it holds with its currency', async () => {
    const launch = await rig();
    const expected: About = [
      { label: 'launch', value: 'Khuyến mãi Tết' },
      { label: 'adAccount', value: 'Tài khoản Tiệm Bánh' },
      { label: 'launchState', value: 'live' },
      { label: 'launchBudget', value: '100000 VND' },
    ];
    expect((await cardOf('ads.launch.stop_approved', { launchId: launch })).about).toEqual(expected);
    expect((await cardOf('ads.budget.lower_approved', { launchId: launch, dailyBudget: '60000' })).about).toEqual(expected);
    // A shorter flight also says the day it ends now, beside the proposed one.
    expect((await cardOf('ads.schedule.shorten_approved', { launchId: launch, endOn: D(5) })).about).toEqual([...expected, { label: 'launchEnds', value: D(10) }]);
    // Pausing everything has nothing to read.
    expect((await cardOf('ads.pause_all_approved', {})).about).toEqual([]);
  });

  // A change a person's approved proposal queued, as the table holds it: the insert guard asks the change's own approved proposal, so it is set aside for the one statement.
  async function queued(launch: string, columns: string, values: unknown[]): Promise<string> {
    const account = (await h.q<{ ad_account_id: string }>('SELECT ad_account_id FROM ludy_ads.ad_launch WHERE org_id = $1 AND id = $2', [h.orgId, launch])).rows[0]?.ad_account_id as string;
    const id = randomUUID();
    const marks = values.map((_, i) => `$${i + 7}`).join(', ');
    await withoutGuard('ludy_ads.ad_manage_change', 'manage_change_guard', async (c) => {
      await c.query(`INSERT INTO ludy_ads.ad_manage_change (org_id, id, ad_account_id, launch_id, proposal_id, requested_by, ${columns}) VALUES ($1, $2, $3, $4, $5, $6, ${marks})`, [h.orgId, id, account, launch, randomUUID(), h.owner, ...values]);
    });
    return id;
  }

  it('ads manage cancel (#4181): the launch lines, then the waiting change\'s kind, state and what it would set (a budget with its currency, or a last day)', async () => {
    const launch = await rig();
    const raise = await queued(launch, "kind, slot, level, object_id, from_budget, to_budget", ['budget_raise', 'ad_set', 'ad_set', 'set-x', 100000, 150000]);
    expect((await cardOf('ads.manage.cancel_approved', { changeId: raise })).about).toEqual([
      { label: 'launch', value: 'Khuyến mãi Tết' },
      { label: 'adAccount', value: 'Tài khoản Tiệm Bánh' },
      { label: 'launchState', value: 'live' },
      { label: 'launchBudget', value: '100000 VND' },
      { label: 'changeKind', value: 'budget_raise' },
      { label: 'changeState', value: 'queued' },
      { label: 'changeTo', value: '150000 VND' },
    ]);
    const extend = await queued(launch, 'kind, slot, level, object_id, from_end_on, to_end_on', ['schedule_extend', 'ad_set', 'ad_set', 'set-y', D(10), D(20)]);
    expect((await cardOf('ads.manage.cancel_approved', { changeId: extend })).about?.slice(4)).toEqual([
      { label: 'changeKind', value: 'schedule_extend' },
      { label: 'changeState', value: 'queued' },
      { label: 'changeTo', value: D(20) },
    ]);
  });

  it('follow-up task (#4148): the thread\'s lines, then the title of the seat that gets the task; no seat named, no seat line', async () => {
    const threadId = `thread-${randomUUID().slice(0, 8)}`;
    await h.system('conversations', 'kernel.conversation.ingest', {
      connectionId,
      events: [{ kind: 'comment_thread', threadId, postId: 'post-1', messageId: `m-${threadId}`, direction: 'in', contact: { id: 'u-follow', name: 'Lê Thị Khách' }, text: 'Cho mình xin báo giá', at: new Date().toISOString() }],
    });
    const conversation = (await h.q<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = $2', [h.orgId, threadId])).rows[0]?.id as string;
    const seat = (await h.runtime.execute<{ positionId: string }>('kernel.agent.template.install', { templateKey: 'crm.scheduler' }, { actor: h.person(h.owner, true), orgId: h.orgId })).positionId;
    const title = (await h.q<{ title: string }>('SELECT title FROM ludy_kernel.position WHERE org_id = $1 AND id = $2', [h.orgId, seat])).rows[0]?.title as string;
    const named = (await cardOf('kernel.conversation.follow_up_approved', { conversationId: conversation, title: 'Gửi báo giá', assigneePositionId: seat })).about as About;
    expect(named.map((a) => a.label)).toEqual(['channel', 'contact', 'customerMessage', 'assignee']);
    expect(named.find((a) => a.label === 'contact')?.value).toBe('Lê Thị Khách');
    expect(named.find((a) => a.label === 'assignee')?.value).toBe(title);
    const none = (await cardOf('kernel.conversation.follow_up_approved', { conversationId: conversation, title: 'Gửi báo giá', assigneePositionId: null })).about as About;
    expect(none.map((a) => a.label)).toEqual(['channel', 'contact', 'customerMessage']);
    // An active seat has no state line; a paused or archived one says so (approving an archived seat fails closed, #4370).
    for (const state of ['paused', 'archived'] as const) {
      await h.q("UPDATE ludy_kernel.position SET status = $3 WHERE org_id = $1 AND id = $2", [h.orgId, seat, state]);
      const off = (await cardOf('kernel.conversation.follow_up_approved', { conversationId: conversation, title: 'Gửi báo giá', assigneePositionId: seat })).about as About;
      expect(off.map((a) => a.label)).toEqual(['channel', 'contact', 'customerMessage', 'assignee', 'assigneeState']);
      expect(off.find((a) => a.label === 'assigneeState')?.value).toBe(state);
    }
    await h.q("UPDATE ludy_kernel.position SET status = 'active' WHERE org_id = $1 AND id = $2", [h.orgId, seat]);
  });

  it('shows the lines to owners and admins only: a member and a viewer get no card', async () => {
    const { bookingId } = await booking(540);
    const { actor } = await h.grant();
    const made = await h.propose(actor, 'crm.booking.cancel_approved', { bookingId });
    for (const role of ['member', 'viewer'] as const) {
      const id = await upsertIdentity(h.db, { issuer: 'engage-about', subject: `${role}-${randomUUID()}`, email: `${role}-${randomUUID().slice(0, 8)}@engage-about.test`, name: role });
      await h.q('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [h.orgId, id, role]);
      const asRole = await h.runtime.query<Detail>('kernel.inbox.get', { id: made.proposalId }, { actor: h.person(id), orgId: h.orgId });
      expect(asRole.engage, role).toBeNull();
      expect(JSON.stringify(asRole), role).not.toContain('Nguyễn Văn Khách');
    }
    const admin = await upsertIdentity(h.db, { issuer: 'engage-about', subject: `admin-${randomUUID()}`, email: `admin-${randomUUID().slice(0, 8)}@engage-about.test`, name: 'admin' });
    await h.q("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin')", [h.orgId, admin]);
    const asAdmin = await h.runtime.query<Detail>('kernel.inbox.get', { id: made.proposalId }, { actor: h.person(admin), orgId: h.orgId });
    expect(asAdmin.engage?.about.find((a) => a.label === 'guest')?.value).toBe('Nguyễn Văn Khách');
  });

  it('email campaign send: the campaign\'s name and subject, where it stands now, the audience and the topic it goes to, and no AI line for a campaign a person wrote', async () => {
    const topic = await exec<{ id: string }>('email.topic.create', { name: 'Bản tin tháng', preferenceText: 'Cập nhật mỗi tháng', isDefault: true });
    const audience = await exec<{ id: string }>('email.audience.create', { kind: 'list', name: 'Tệp khách quen' });
    const campaign = await exec<{ id: string }>('email.campaign.create', {
      name: 'Khuyến mãi cuối năm',
      topicId: topic.id,
      audienceId: audience.id,
      locale: 'vi',
      fromLocalPart: 'news',
      subject: 'Ưu đãi cuối năm cho bạn',
      preheader: '',
      blocks: [{ type: 'text', text: 'Xin chào' }],
    });
    const card = await cardOf('email.campaign.schedule_approved', { id: campaign.id });
    expect(card.about).toEqual([
      { label: 'campaign', value: 'Khuyến mãi cuối năm' },
      { label: 'campaignSubject', value: expect.stringContaining('Ưu đãi cuối năm cho bạn') },
      { label: 'campaignState', value: 'draft' },
      { label: 'campaignRevision', value: '1' },
      { label: 'campaignAudience', value: 'Tệp khách quen' },
      { label: 'campaignTopic', value: 'Bản tin tháng' },
    ]);
    // The payload's own fields are shown beside it, in order: the id and the time the AI named.
    const sendAt = new Date(Date.now() + 4 * 3_600_000).toISOString();
    const timed = await cardOf('email.campaign.schedule_approved', { id: campaign.id, sendAt });
    expect(timed.engage?.fields.map((f) => f.key)).toEqual(['id', 'sendAt']);
    // The state is read now: once a person submits it, the card says so.
    await exec('email.campaign.submit', { id: campaign.id });
    expect((await cardOf('email.campaign.schedule_approved', { id: campaign.id })).about?.find((a) => a.label === 'campaignState')?.value).toBe('in_review');
    // Pausing a campaign reuses the same live campaign context.
    expect((await cardOf('email.campaign.pause_approved', { id: campaign.id })).about).toEqual([
      { label: 'campaign', value: 'Khuyến mãi cuối năm' },
      { label: 'campaignSubject', value: expect.stringContaining('Ưu đãi cuối năm cho bạn') },
      { label: 'campaignState', value: 'in_review' },
      { label: 'campaignRevision', value: '1' },
      { label: 'campaignAudience', value: 'Tệp khách quen' },
      { label: 'campaignTopic', value: 'Bản tin tháng' },
    ]);

    // Proposing a new draft drip sequence resolves the live topic name and step count (#10763).
    const seqDraftCard = await cardOf('email.sequence.create_approved', {
      name: 'Chào mừng khách mới',
      topicId: topic.id,
      steps: [
        { stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Bước 1', blocks: [{ type: 'text', text: 'Xin chào' }] },
        { stepOrder: 2, delayHours: 24, locale: 'vi', subject: 'Bước 2', blocks: [{ type: 'text', text: 'Theo dõi' }] },
      ],
    });
    expect(seqDraftCard.about).toEqual([
      { label: 'campaignTopic', value: 'Bản tin tháng' },
      { label: 'sequenceStepCount', value: '2' },
    ]);

    // Pausing an existing sequence resolves live name, status, topic, step count, and AI-drafted flag (#10763).
    const seq = await exec<{ id: string }>('email.sequence.create', {
      name: 'Chuỗi chăm sóc sau mua',
      topicId: topic.id,
      aiDrafted: true,
      steps: [{ stepOrder: 1, delayHours: 0, locale: 'vi', subject: 'Cảm ơn', blocks: [{ type: 'text', text: 'Cảm ơn bạn' }] }],
    });
    expect((await cardOf('email.sequence.pause_approved', { id: seq.id })).about).toEqual([
      { label: 'sequenceName', value: 'Chuỗi chăm sóc sau mua' },
      { label: 'sequenceState', value: 'draft' },
      { label: 'campaignTopic', value: 'Bản tin tháng' },
      { label: 'sequenceStepCount', value: '1' },
      { label: 'campaignAi', value: 'yes' },
    ]);
  });

  it('an id the database does not know gives no lines and no error, for every kind', async () => {
    const ghost = randomUUID();
    const cases: Array<[string, Record<string, unknown>]> = [
      ['crm.booking.create_approved', { eventTypeId: ghost, partyId: ghost, startsAt: at(day, 780) }],
      ['crm.booking.move_approved', { bookingId: ghost, startsAt: at(day, 780) }],
      ['crm.booking.cancel_approved', { bookingId: ghost }],
      ['crm.quote.send_approved', { quoteId: ghost, version: 1, via: 'link' }],
      ['social.post.submit_approved', { postId: ghost }],
      ['social.variant.schedule_approved', { postId: ghost, variantIds: [randomUUID()], at: new Date(Date.now() + 4 * 3_600_000).toISOString() }],
      ['ads.launch.stop_approved', { launchId: ghost }],
      ['ads.object.pause_approved', { launchId: ghost, slot: 'campaign' }],
      ['ads.object.archive_approved', { launchId: ghost, slot: 'campaign' }],
      ['ads.budget.lower_approved', { launchId: ghost, dailyBudget: '60000' }],
      ['ads.schedule.shorten_approved', { launchId: ghost, endOn: D(5) }],
      ['ads.manage.cancel_approved', { changeId: ghost }],
      ['kernel.conversation.follow_up_approved', { conversationId: ghost, title: 'x', assigneePositionId: ghost }],
      ['email.campaign.schedule_approved', { id: ghost }],
      ['email.campaign.pause_approved', { id: ghost }],
      ['email.sequence.pause_approved', { id: ghost }],
    ];
    for (const [command, payload] of cases) {
      const card = await cardOf(command, payload);
      expect(card.engage, command).not.toBeNull();
      expect(card.about, command).toEqual([]);
    }
  });
});
