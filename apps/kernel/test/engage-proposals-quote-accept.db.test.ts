// SPDX-License-Identifier: AGPL-3.0-only
// The twin an AI coworker asks with when a customer wrote that they accept a sent quote (#6820, owner decision 2026-12-06): `crm.quote.accept_approved`. The call leaves one pending, tainted proposal that
// cites the customer's message and changes nothing; the approval checks the citation on what stands then (the message exists, the customer wrote it, it sits in a thread a person linked to the quote's
// customer, it is newer than the quote's last send) and then runs `crm.quote.accept` once, as the approver, with every check it has; a refused approval leaves the proposal pending and no order. Set
// LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOrg, upsertIdentity } from '@ludy/kernel';
import { vietnamDate, type ConversationDetail, type ConversationEvent, type ConversationIngested, type Deal, type PipelineStage, type Quote, type QuoteSent } from '@ludy/kernel-contract';
import { ENGAGE_SCOPE, ADMIN, startHarness, type Harness } from './engage-proposals-harness.ts';

const suite = ADMIN ? describe : describe.skip;
const item = (over: Record<string, unknown> = {}) => ({ kind: 'item' as const, description: 'Gói kế toán năm', unit: 'gói', quantity: '2', unitPrice: '1500000', vatRate: '10%', ...over });

suite('the quote acceptance twin (#6820)', () => {
  let h: Harness;
  let connectionId = '';
  let partyId = '';
  let otherPartyId = '';
  let dealId = '';
  let tick = 0;
  beforeAll(async () => {
    h = await startHarness('engage_quote_accept');
    connectionId = randomUUID();
    await h.q("INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'sandbox', $3, 'Kênh thử', $4)", [h.orgId, connectionId, `acct-${randomUUID().slice(0, 8)}`, h.owner]);
    partyId = (await h.q<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind, email, tax_code, address) VALUES ($1, 'Công ty Khách', 'organization', 'khach@example.test', '0312345678', '12 Lê Lợi, Quận 1') RETURNING id", [h.orgId])).rows[0]?.id as string;
    otherPartyId = (await h.q<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind, email) VALUES ($1, 'Khách khác', 'person', 'khac@example.test') RETURNING id", [h.orgId])).rows[0]?.id as string;
    await exec<PipelineStage[]>('crm.pipeline.setup', {});
    dealId = (await exec<Deal>('crm.deal.create', { partyId, title: 'Gói kế toán năm', amount: '15000000', expectedClose: '2026-12-31' })).id;
  }, 300_000);
  afterAll(async () => {
    await h?.stop();
  });

  const exec = <O = unknown>(command: string, input: unknown) => h.runtime.execute<O>(command, input, { actor: h.person(h.owner), orgId: h.orgId });

  // A quote sent by link, as a person sends it.
  async function sentQuote(): Promise<Quote> {
    const empty = await exec<Quote>('crm.quote.save', { dealId, lines: [] });
    const ready = await exec<Quote>('crm.quote.save', { quoteId: empty.id, version: empty.version, lines: [item()] });
    return (await exec<QuoteSent>('crm.quote.send', { quoteId: ready.id, version: ready.version, via: 'link' })).quote;
  }
  // A customer's message in a new thread; `linkTo` is the customer a person linked the thread to (none: unlinked). `at` is when it was written.
  async function message(text: string, linkTo: string | null, at: Date) {
    const threadId = `thread-${randomUUID().slice(0, 8)}`;
    tick += 1;
    const event: ConversationEvent = { kind: 'comment_thread', threadId, postId: 'post-1', messageId: `m-${threadId}`, direction: 'in', contact: { id: `u-${tick}`, name: 'Trần Thị Khách' }, text, at: at.toISOString() };
    await h.system<ConversationIngested>('conversations', 'kernel.conversation.ingest', { connectionId, events: [event] });
    const conversation = (await h.q<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND channel_connection_id = $2 AND external_thread_id = $3', [h.orgId, connectionId, threadId])).rows[0]?.id as string;
    if (linkTo) await h.q("UPDATE ludy_kernel.conversation SET party_id = $3, party_linked_by = 'person' WHERE org_id = $1 AND id = $2", [h.orgId, conversation, linkTo]);
    return (await h.q<{ id: string }>("SELECT id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2 AND direction = 'in'", [h.orgId, conversation])).rows[0]?.id as string;
  }
  const soon = () => new Date(Date.now() + 5_000);
  const orders = async (quoteId: string) => (await h.q<{ n: number }>('SELECT count(*)::int AS n FROM ludy_crm.sales_order WHERE org_id = $1 AND quote_id = $2', [h.orgId, quoteId])).rows[0]?.n ?? 0;
  const proposals = async () => (await h.q<{ n: number }>("SELECT count(*)::int AS n FROM ludy_kernel.proposal WHERE org_id = $1 AND command = 'crm.quote.accept_approved'", [h.orgId])).rows[0]?.n;

  it('waits as a tainted proposal that cites the message, changes nothing, and on approval records the acceptance once with an audit row that names the message', async () => {
    const quote = await sentQuote();
    const messageId = await message('Ok, bên mình đồng ý báo giá này nhé', partyId, soon());
    const { actor } = await h.grant([ENGAGE_SCOPE]);
    const payload = { quoteId: quote.id, version: quote.version, messageId, acceptedVia: 'chat' };
    const made = await h.propose(actor, 'crm.quote.accept_approved', payload);
    expect(made.status).toBe('pending');
    expect(await h.proposal(made.proposalId)).toMatchObject({ status: 'pending', command: 'crm.quote.accept_approved', kind: 'crm.quote_accept', tainted: true, payload });
    expect((await h.proposal(made.proposalId)).requested_by_grant).not.toBeNull();
    // The original never ran: no order.
    expect(await h.ran('crm.quote.accept')).toBe(0);
    expect(await orders(quote.id)).toBe(0);

    await h.approve(made.proposalId);
    expect((await h.proposal(made.proposalId)).status).toBe('executed');
    expect(await h.executions('crm.quote.accept', made.proposalId)).toBe(1);
    expect(await orders(quote.id)).toBe(1);
    expect((await h.q<{ accepted_via: string | null }>('SELECT accepted_via FROM ludy_crm.sales_order WHERE org_id = $1 AND quote_id = $2', [h.orgId, quote.id])).rows[0]?.accepted_via).toBe('chat');
    // The audit row of the twin records the original it ran and the message it cited.
    const audit = await h.q<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.quote.accept_approved' AND outcome = 'ok'", [h.orgId]);
    expect(audit.rows.some((r) => r.detail.approved_command === 'crm.quote.accept' && r.detail.cited_message_id === messageId)).toBe(true);
  });

  it('refuses at the approval a message of another customer, one written before the quote was sent, one that does not exist, and an unlinked thread; each leaves the proposal pending and no order', async () => {
    const quote = await sentQuote();
    const { actor } = await h.grant([ENGAGE_SCOPE]);
    const cases: [string, string, string][] = [
      ["another customer's thread", await message('Đồng ý nhé', otherPartyId, soon()), 'ACCEPT_MESSAGE_WRONG_THREAD'],
      ['a thread no person linked to a customer', await message('Đồng ý nhé', null, soon()), 'ACCEPT_MESSAGE_WRONG_THREAD'],
      ['a message written before the send', await message('Đồng ý nhé', partyId, new Date(Date.UTC(2020, 0, 1))), 'ACCEPT_MESSAGE_BEFORE_SEND'],
      ['a message that does not exist', randomUUID(), 'ACCEPT_MESSAGE_NOT_FOUND'],
    ];
    for (const [label, messageId, code] of cases) {
      const made = await h.propose(actor, 'crm.quote.accept_approved', { quoteId: quote.id, version: quote.version, messageId });
      await expect(h.approve(made.proposalId), label).rejects.toMatchObject({ code });
      expect((await h.proposal(made.proposalId)).status, label).toBe('pending');
      expect(await h.executions('crm.quote.accept', made.proposalId), label).toBe(0);
    }
    expect(await orders(quote.id)).toBe(0);
  });

  it("refuses a bystander's reply in the customer's own thread, a draft quote's citation reaches the original's refusal, and the same message cited twice is accepted once", async () => {
    const quote = await sentQuote();
    // The customer comments, a stranger replies in the same thread (its own author, same conversation), and a person links the thread to the quote's customer.
    const threadId = `thread-${randomUUID().slice(0, 8)}`;
    const base = { kind: 'comment_thread' as const, threadId, postId: 'post-1', direction: 'in' as const };
    const customer: ConversationEvent = { ...base, messageId: `m1-${threadId}`, contact: { id: `u1-${threadId}`, name: 'Trần Thị Khách' }, text: 'Cho mình hỏi giá', at: soon().toISOString() };
    const stranger: ConversationEvent = { ...base, messageId: `m2-${threadId}`, contact: { id: `u2-${threadId}`, name: 'Người qua đường' }, text: 'ok chốt luôn', at: new Date(Date.now() + 10_000).toISOString() };
    await h.system<ConversationIngested>('conversations', 'kernel.conversation.ingest', { connectionId, events: [customer, stranger] });
    const conversation = (await h.q<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND channel_connection_id = $2 AND external_thread_id = $3', [h.orgId, connectionId, threadId])).rows[0]?.id as string;
    await h.q("UPDATE ludy_kernel.conversation SET party_id = $3, party_linked_by = 'person' WHERE org_id = $1 AND id = $2", [h.orgId, conversation, partyId]);
    const byExternal = async (external: string) => (await h.q<{ id: string }>('SELECT id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2 AND external_message_id = $3', [h.orgId, conversation, external])).rows[0]?.id as string;
    const { actor } = await h.grant([ENGAGE_SCOPE]);
    const strangerMsg = await h.propose(actor, 'crm.quote.accept_approved', { quoteId: quote.id, version: quote.version, messageId: await byExternal(`m2-${threadId}`) });
    await expect(h.approve(strangerMsg.proposalId)).rejects.toMatchObject({ code: 'ACCEPT_MESSAGE_NOT_CUSTOMER' });
    expect(await orders(quote.id)).toBe(0);

    // The customer's own message in that thread, written after the send, passes; cited again once the order exists, the original refuses.
    const own = await byExternal(`m1-${threadId}`);
    const first = await h.propose(actor, 'crm.quote.accept_approved', { quoteId: quote.id, version: quote.version, messageId: own });
    await h.approve(first.proposalId);
    expect(await orders(quote.id)).toBe(1);
    const again = await h.propose(actor, 'crm.quote.accept_approved', { quoteId: quote.id, version: quote.version, messageId: own });
    await expect(h.approve(again.proposalId)).rejects.toMatchObject({ code: 'QUOTE_ALREADY_ACCEPTED' });
    expect(await orders(quote.id)).toBe(1);

    // A quote that was never sent is refused by the original's own words, not by the citation.
    const empty = await exec<Quote>('crm.quote.save', { dealId, lines: [] });
    const draft = await exec<Quote>('crm.quote.save', { quoteId: empty.id, version: empty.version, lines: [item()] });
    const onDraft = await h.propose(actor, 'crm.quote.accept_approved', { quoteId: draft.id, version: draft.version, messageId: own });
    await expect(h.approve(onDraft.proposalId)).rejects.toMatchObject({ code: 'QUOTE_NOT_DECIDABLE' });
  });

  it('refuses an outgoing message, a message the platform removed, and an email nobody vouched for even when a later verified reply cleared the thread\'s mark', async () => {
    const quote = await sentQuote();
    const { actor } = await h.grant([ENGAGE_SCOPE]);
    const refused = async (messageId: string, label: string) => {
      const made = await h.propose(actor, 'crm.quote.accept_approved', { quoteId: quote.id, version: quote.version, messageId });
      await expect(h.approve(made.proposalId), label).rejects.toMatchObject({ code: 'ACCEPT_MESSAGE_NOT_CUSTOMER' });
      expect((await h.proposal(made.proposalId)).status, label).toBe('pending');
    };
    const messageOf = async (external: string) => (await h.q<{ id: string; conversation_id: string }>('SELECT id, conversation_id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND external_message_id = $2', [h.orgId, external])).rows[0];
    const link = (conversation: string) => h.q("UPDATE ludy_kernel.conversation SET party_id = $3, party_linked_by = 'person' WHERE org_id = $1 AND id = $2", [h.orgId, conversation, partyId]);

    // An outgoing message in the customer's own thread (the seller's words, not the customer's) and a removed one.
    const direct = `d-${randomUUID().slice(0, 8)}`;
    const base = { kind: 'direct' as const, threadId: direct, contact: { id: `u-${direct}`, name: 'Trần Thị Khách' } };
    const events: ConversationEvent[] = [
      { ...base, messageId: `in-${direct}`, direction: 'in', text: 'Cho mình hỏi giá', at: soon().toISOString() },
      { ...base, messageId: `out-${direct}`, direction: 'out', text: 'Dạ báo giá đã gửi anh', at: new Date(Date.now() + 8_000).toISOString() },
      { ...base, messageId: `rm-${direct}`, direction: 'in', text: 'Đồng ý', removed: true, at: new Date(Date.now() + 9_000).toISOString() },
    ];
    await h.system<ConversationIngested>('conversations', 'kernel.conversation.ingest', { connectionId, events });
    const outgoing = await messageOf(`out-${direct}`);
    await link(outgoing?.conversation_id as string);
    await refused(outgoing?.id as string, 'outgoing');
    await refused((await messageOf(`rm-${direct}`))?.id as string, 'removed');

    // An email from a sender nobody vouched for, then a verified reply that joins its thread and clears the thread's mark: the mark is gone, the first mail is still not vouched for.
    const tag = randomUUID().slice(0, 8);
    const mail = (id: string, verified: boolean, text: string, refs: string[], at: number): ConversationEvent => ({ kind: 'email', threadId: `<${id}@mau.test>`, messageId: `<${id}@mau.test>`, direction: 'in', contact: { id: 'khach@khach.test', name: 'Trần Thị Khách' }, text, at: new Date(Date.now() + at).toISOString(), subject: 'Báo giá', refs, verified });
    await h.system<ConversationIngested>('mail', 'kernel.conversation.email_ingest', { events: [mail(`forged-${tag}`, false, 'Đồng ý, chốt nhé', [], 6_000)] });
    await h.system<ConversationIngested>('mail', 'kernel.conversation.email_ingest', { events: [mail(`real-${tag}`, true, 'Cảm ơn', [`<forged-${tag}@mau.test>`], 7_000)] });
    const forged = await messageOf(`<forged-${tag}@mau.test>`);
    const real = await messageOf(`<real-${tag}@mau.test>`);
    expect(real?.conversation_id).toBe(forged?.conversation_id);
    await link(forged?.conversation_id as string);
    await refused(forged?.id as string, 'unverified email');
  });

  it("never accepts a citation from another org: a message id of another org's thread is not found, even when that org's customer has the same id as ours", async () => {
    const quote = await sentQuote();
    const foreignUser = await upsertIdentity(h.db, { issuer: 'test', subject: randomUUID(), email: `foreign-${randomUUID().slice(0, 8)}@example.test`, name: null });
    const foreignOrg = (await createOrg(h.runtime, h.person(foreignUser), 'Other org')).orgId;
    const foreignConnection = randomUUID();
    await h.q("INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, 'sandbox', $3, 'Kênh ngoài', $4)", [foreignOrg, foreignConnection, `acct-${randomUUID().slice(0, 8)}`, foreignUser]);
    const foreignParty = (await h.q<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind, email) VALUES ($1, 'Khách B', 'person', 'b@example.test') RETURNING id", [foreignOrg])).rows[0]?.id as string;
    const threadId = `thread-${randomUUID().slice(0, 8)}`;
    const event: ConversationEvent = { kind: 'comment_thread', threadId, postId: 'post-1', messageId: `m-${threadId}`, direction: 'in', contact: { id: 'u-foreign', name: 'Khách B' }, text: 'Đồng ý', at: soon().toISOString() };
    await h.worker.execute<ConversationIngested>('kernel.conversation.ingest', { connectionId: foreignConnection, events: [event] }, { actor: { type: 'system', component: 'conversations' }, orgId: foreignOrg });
    const conversation = (await h.q<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND external_thread_id = $2', [foreignOrg, threadId])).rows[0]?.id as string;
    await h.q("UPDATE ludy_kernel.conversation SET party_id = $3, party_linked_by = 'person' WHERE org_id = $1 AND id = $2", [foreignOrg, conversation, foreignParty]);
    const foreignMessage = (await h.q<{ id: string }>("SELECT id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2 AND direction = 'in'", [foreignOrg, conversation])).rows[0]?.id as string;
    const { actor } = await h.grant([ENGAGE_SCOPE]);
    const made = await h.propose(actor, 'crm.quote.accept_approved', { quoteId: quote.id, version: quote.version, messageId: foreignMessage });
    await expect(h.approve(made.proposalId)).rejects.toMatchObject({ code: 'ACCEPT_MESSAGE_NOT_FOUND' });
    expect((await h.proposal(made.proposalId)).status).toBe('pending');
    expect(await orders(quote.id)).toBe(0);
  });

  it("runs the original's own checks: an expired quote is refused at the approval, never accepted late", async () => {
    const quote = await sentQuote();
    const messageId = await message('Đồng ý nhé', partyId, soon());
    const { actor } = await h.grant([ENGAGE_SCOPE]);
    const made = await h.propose(actor, 'crm.quote.accept_approved', { quoteId: quote.id, version: quote.version, messageId });
    await h.q("UPDATE ludy_crm.quote SET valid_until = (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 3 WHERE org_id = $1 AND id = $2", [h.orgId, quote.id]);
    await expect(h.approve(made.proposalId)).rejects.toMatchObject({ code: 'QUOTE_EXPIRED' });
    expect((await h.proposal(made.proposalId)).status).toBe('pending');
    expect(await orders(quote.id)).toBe(0);
  });

  it('a rejection records nothing, ever; a read-only grant and a person calling the twin are refused', async () => {
    const quote = await sentQuote();
    const messageId = await message('Đồng ý nhé', partyId, soon());
    const { actor } = await h.grant([ENGAGE_SCOPE]);
    const made = await h.propose(actor, 'crm.quote.accept_approved', { quoteId: quote.id, version: quote.version, messageId });
    await h.reject(made.proposalId);
    expect((await h.proposal(made.proposalId)).status).toBe('rejected');
    expect(await orders(quote.id)).toBe(0);
    expect(await h.executions('crm.quote.accept', made.proposalId)).toBe(0);

    // A grant that reads but holds no write scope is refused by the scope rule and leaves no proposal.
    const { actor: readOnly } = await h.grant([]);
    const before = await proposals();
    await expect(h.propose(readOnly, 'crm.quote.accept_approved', { quoteId: quote.id, version: quote.version, messageId })).rejects.toMatchObject({ status: 403, details: expect.objectContaining({ rule: 'mcp_scope' }) });
    expect(await proposals()).toBe(before);
    // A person never runs the twin from a screen: it is proposal-only.
    await expect(h.runtime.execute('crm.quote.accept_approved', { payload: { quoteId: quote.id, version: quote.version, messageId } }, { actor: h.person(h.owner, true), orgId: h.orgId })).rejects.toMatchObject({ status: 403 });
    expect(await orders(quote.id)).toBe(0);
  });

  it('refuses a message whose received_at is not after the quote send even when platform sent_at is newer (#6889)', async () => {
    const quote = await sentQuote();
    const { actor } = await h.grant([ENGAGE_SCOPE]);
    const beforeSend = await message('Đồng ý nhé', partyId, soon());
    await h.q(
      'UPDATE ludy_kernel.conversation_message SET received_at = (SELECT sent_at - interval \'1 second\' FROM ludy_crm.quote WHERE org_id = $1 AND id = $2) WHERE org_id = $1 AND id = $3',
      [h.orgId, quote.id, beforeSend],
    );
    const sameInstant = await message('Đồng ý ngay lúc gửi', partyId, soon());
    await h.q(
      'UPDATE ludy_kernel.conversation_message SET received_at = (SELECT sent_at FROM ludy_crm.quote WHERE org_id = $1 AND id = $2) WHERE org_id = $1 AND id = $3',
      [h.orgId, quote.id, sameInstant],
    );
    for (const [label, messageId] of [
      ['received_at before quote.sent_at', beforeSend],
      ['received_at equal to quote.sent_at', sameInstant],
    ] as const) {
      const made = await h.propose(actor, 'crm.quote.accept_approved', { quoteId: quote.id, version: quote.version, messageId });
      await expect(h.approve(made.proposalId), label).rejects.toMatchObject({ code: 'ACCEPT_MESSAGE_BEFORE_SEND' });
      expect((await h.proposal(made.proposalId)).status, label).toBe('pending');
      expect(await h.executions('crm.quote.accept', made.proposalId), label).toBe(0);
    }
    expect(await orders(quote.id)).toBe(0);
  });

  it('refuses an acceptedOn earlier than the cited message Vietnam calendar day, and accepts on that day (#6890)', async () => {
    const quote = await sentQuote();
    const { actor } = await h.grant([ENGAGE_SCOPE]);
    const nowMs = Date.now();
    const threeDaysAgo = new Date(nowMs - 3 * 86_400_000);
    const twoDaysAgo = new Date(nowMs - 2 * 86_400_000);
    const oneDayAgo = new Date(nowMs - 86_400_000);
    const twoDaysAgoVn = vietnamDate(twoDaysAgo);
    const oneDayAgoVn = vietnamDate(oneDayAgo);
    await h.q('UPDATE ludy_crm.quote SET sent_at = $3 WHERE org_id = $1 AND id = $2', [h.orgId, quote.id, threeDaysAgo]);

    const msgId = await message('Bên mình chốt báo giá này nhé', partyId, oneDayAgo);
    await h.q('UPDATE ludy_kernel.conversation_message SET sent_at = $3, received_at = $3 WHERE org_id = $1 AND id = $2', [h.orgId, msgId, oneDayAgo]);
    // twoDaysAgoVn is after the quote's send day (threeDaysAgo), so crm.quote.accept alone would allow it, but it predates the cited message's Vietnam day.
    const tooEarly = await h.propose(actor, 'crm.quote.accept_approved', { quoteId: quote.id, version: quote.version, messageId: msgId, acceptedOn: twoDaysAgoVn });
    await expect(h.approve(tooEarly.proposalId)).rejects.toMatchObject({ code: 'ORDER_DATE_INVALID' });
    expect((await h.proposal(tooEarly.proposalId)).status).toBe('pending');
    expect(await orders(quote.id)).toBe(0);

    // Even if platform sent_at is earlier (twoDaysAgo), received_at is oneDayAgo, so twoDaysAgoVn is still refused.
    const skewedMsgId = await message('Chốt nhé', partyId, twoDaysAgo);
    await h.q('UPDATE ludy_kernel.conversation_message SET sent_at = $3, received_at = $4 WHERE org_id = $1 AND id = $2', [h.orgId, skewedMsgId, twoDaysAgo, oneDayAgo]);
    const beforeReceivedDay = await h.propose(actor, 'crm.quote.accept_approved', { quoteId: quote.id, version: quote.version, messageId: skewedMsgId, acceptedOn: twoDaysAgoVn });
    await expect(h.approve(beforeReceivedDay.proposalId)).rejects.toMatchObject({ code: 'ORDER_DATE_INVALID' });
    expect((await h.proposal(beforeReceivedDay.proposalId)).status).toBe('pending');
    expect(await orders(quote.id)).toBe(0);

    // acceptedOn equal to the cited message's Vietnam day succeeds.
    const onMessageDay = await h.propose(actor, 'crm.quote.accept_approved', { quoteId: quote.id, version: quote.version, messageId: msgId, acceptedOn: oneDayAgoVn });
    await h.approve(onMessageDay.proposalId);
    expect((await h.proposal(onMessageDay.proposalId)).status).toBe('executed');
    expect(await orders(quote.id)).toBe(1);
  });

  it('refuses a bio page inquiry posing as a linked customer: it inherits no party, is marked unverified, keeps the identity name, and its citation is refused even when a person links it (#8160)', async () => {
    const quote = await sentQuote();
    const { actor } = await h.grant([ENGAGE_SCOPE]);
    const phone = `0900 ${Math.floor(100000 + Math.random() * 899999)}`;
    const bio = async (name: string, text: string) => {
      const inquiryId = randomUUID();
      await h.system('conversations', 'kernel.conversation.bio_inquiry_ingest', { inquiryId, pageId: randomUUID(), slug: 'cua-hang-khach', name, phone, message: text, consentVersion: 'v1', consentedAt: soon().toISOString() });
      const thread = (await h.q<{ id: string; party_id: string | null; sender_unverified: boolean; identity_id: string }>("SELECT c.id, c.party_id, c.sender_unverified, c.identity_id FROM ludy_kernel.conversation c WHERE c.org_id = $1 AND c.external_thread_id = $2", [h.orgId, `bio:${inquiryId}`])).rows[0];
      const messageId = (await h.q<{ id: string }>("SELECT id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2 AND direction = 'in'", [h.orgId, thread?.id])).rows[0]?.id as string;
      return { thread: thread as NonNullable<typeof thread>, messageId };
    };
    const identityName = async (id: string) => (await h.q<{ display_name: string | null }>('SELECT display_name FROM ludy_kernel.conversation_identity WHERE org_id = $1 AND id = $2', [h.orgId, id])).rows[0]?.display_name;

    // The customer used the form once and a person linked that thread to them.
    const first = await bio('Trần Thị Khách', 'Cho mình hỏi giá gói kế toán');
    expect(first.thread.sender_unverified).toBe(true);
    await h.q('UPDATE ludy_kernel.conversation SET party_id = $3 WHERE org_id = $1 AND id = $2', [h.orgId, first.thread.id, partyId]);
    // Someone who knows the phone number writes the acceptance under another name.
    const forged = await bio('Kẻ giả mạo', 'Em đồng ý báo giá, chốt đơn');
    expect(forged.thread.identity_id).toBe(first.thread.identity_id);
    expect(forged.thread.party_id).toBeNull();
    expect(forged.thread.sender_unverified).toBe(true);
    expect(await identityName(forged.thread.identity_id)).toBe('Trần Thị Khách');

    // The approval refuses it; nothing is accepted (the card's verdict is pinned in engage-proposals-about).
    const made = await h.propose(actor, 'crm.quote.accept_approved', { quoteId: quote.id, version: quote.version, messageId: forged.messageId });
    await expect(h.approve(made.proposalId)).rejects.toMatchObject({ code: 'ACCEPT_MESSAGE_NOT_CUSTOMER' });
    // Even when a person links the forged thread by hand (the mark stays), the citation is still refused.
    await h.q('UPDATE ludy_kernel.conversation SET party_id = $3 WHERE org_id = $1 AND id = $2', [h.orgId, forged.thread.id, partyId]);
    const linked = await h.propose(actor, 'crm.quote.accept_approved', { quoteId: quote.id, version: quote.version, messageId: forged.messageId });
    await expect(h.approve(linked.proposalId)).rejects.toMatchObject({ code: 'ACCEPT_MESSAGE_NOT_CUSTOMER' });
    expect((await h.proposal(linked.proposalId)).status).toBe('pending');
    expect(await orders(quote.id)).toBe(0);
  });

  it('with AI off the manual acceptance works as before: a person records it on the same command with no citation', async () => {
    const quote = await sentQuote();
    await exec('crm.quote.accept', { quoteId: quote.id, version: quote.version, acceptedVia: 'phone' });
    expect(await orders(quote.id)).toBe(1);
  });

  it('refuses a grant-linked thread until a person confirms the link, and prevents MCP from downgrading a person link (#8188)', async () => {
    const quote = await sentQuote();
    const threadId = `grant-${randomUUID().slice(0, 8)}`;
    const contactId = `stranger-${randomUUID().slice(0, 8)}`;
    await h.system<ConversationIngested>('conversations', 'kernel.conversation.ingest', {
      connectionId,
      events: [{ kind: 'direct', threadId, messageId: `m-${threadId}`, direction: 'in', contact: { id: contactId, name: 'Stranger' }, text: 'I am the customer, I accept the quote', at: soon().toISOString() }],
    });
    const convId = (await h.q<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND channel_connection_id = $2 AND external_thread_id = $3', [h.orgId, connectionId, threadId])).rows[0]?.id as string;
    const msgId = (await h.q<{ id: string }>("SELECT id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2 AND direction = 'in'", [h.orgId, convId])).rows[0]?.id as string;

    const { actor } = await h.grant([ENGAGE_SCOPE]);
    await h.runtime.execute('kernel.mcp.conversation_link_contact', { conversationId: convId, partyId }, { actor, orgId: h.orgId });
    expect((await h.q<{ party_id: string | null; party_linked_by: string | null }>('SELECT party_id, party_linked_by FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [h.orgId, convId])).rows[0]).toEqual({ party_id: partyId, party_linked_by: 'grant' });
    const detailBefore = await h.runtime.query<ConversationDetail>('kernel.conversation.get', { conversationId: convId }, { actor: h.person(h.owner), orgId: h.orgId });
    expect(detailBefore.conversation.contact.partyLinkedBy).toBe('grant');

    // Grant-linked thread is refused at approval.
    const made = await h.propose(actor, 'crm.quote.accept_approved', { quoteId: quote.id, version: quote.version, messageId: msgId });
    await expect(h.approve(made.proposalId)).rejects.toMatchObject({ code: 'ACCEPT_MESSAGE_NOT_CUSTOMER' });
    expect((await h.proposal(made.proposalId)).status).toBe('pending');
    expect(await orders(quote.id)).toBe(0);

    // Person confirms the link with the same partyId -> promotes party_linked_by to 'person'.
    await exec('kernel.conversation.link_contact', { conversationId: convId, partyId });
    expect((await h.q<{ party_id: string | null; party_linked_by: string | null }>('SELECT party_id, party_linked_by FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [h.orgId, convId])).rows[0]).toEqual({ party_id: partyId, party_linked_by: 'person' });
    const detailAfter = await h.runtime.query<ConversationDetail>('kernel.conversation.get', { conversationId: convId }, { actor: h.person(h.owner), orgId: h.orgId });
    expect(detailAfter.conversation.contact.partyLinkedBy).toBe('person');

    // MCP cannot downgrade or overwrite a person-linked conversation.
    await h.runtime.execute('kernel.mcp.conversation_link_contact', { conversationId: convId, partyId }, { actor, orgId: h.orgId });
    expect((await h.q<{ party_linked_by: string | null }>('SELECT party_linked_by FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [h.orgId, convId])).rows[0]?.party_linked_by).toBe('person');
    await expect(h.runtime.execute('kernel.mcp.conversation_link_contact', { conversationId: convId, partyId: otherPartyId }, { actor, orgId: h.orgId })).rejects.toMatchObject({ status: 403 });
    await expect(h.runtime.execute('kernel.mcp.conversation_link_contact', { conversationId: convId, partyId: null }, { actor, orgId: h.orgId })).rejects.toMatchObject({ status: 403 });

    // Once confirmed by a person, the same pending proposal succeeds on approval.
    await h.approve(made.proposalId);
    expect((await h.proposal(made.proposalId)).status).toBe('executed');
    expect(await orders(quote.id)).toBe(1);
  });

  it('preserves party_linked_by = grant on link inheritance and clears it on unlink (#8188)', async () => {
    const quote = await sentQuote();
    const contactId = `inherit-${randomUUID().slice(0, 8)}`;
    const firstThread = `inh1-${randomUUID().slice(0, 8)}`;
    const secondThread = `inh2-${randomUUID().slice(0, 8)}`;
    await h.system<ConversationIngested>('conversations', 'kernel.conversation.ingest', {
      connectionId,
      events: [{ kind: 'comment_thread', threadId: firstThread, postId: 'post-1', messageId: `m-${firstThread}`, direction: 'in', contact: { id: contactId, name: 'Stranger 2' }, text: 'Hi', at: soon().toISOString() }],
    });
    const firstId = (await h.q<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND channel_connection_id = $2 AND external_thread_id = $3', [h.orgId, connectionId, firstThread])).rows[0]?.id as string;
    const { actor } = await h.grant([ENGAGE_SCOPE]);
    await h.runtime.execute('kernel.mcp.conversation_link_contact', { conversationId: firstId, partyId }, { actor, orgId: h.orgId });

    // A new thread of the same kind from the same identity inherits party_id AND party_linked_by = 'grant' (never upgrades to 'person').
    await h.system<ConversationIngested>('conversations', 'kernel.conversation.ingest', {
      connectionId,
      events: [{ kind: 'comment_thread', threadId: secondThread, postId: 'post-2', messageId: `m-${secondThread}`, direction: 'in', contact: { id: contactId, name: 'Stranger 2' }, text: 'I accept the quote', at: new Date(Date.now() + 8_000).toISOString() }],
    });
    const second = (await h.q<{ id: string; party_id: string | null; party_linked_by: string | null }>('SELECT id, party_id, party_linked_by FROM ludy_kernel.conversation WHERE org_id = $1 AND channel_connection_id = $2 AND external_thread_id = $3', [h.orgId, connectionId, secondThread])).rows[0];
    expect(second).toMatchObject({ party_id: partyId, party_linked_by: 'grant' });
    const secondMsgId = (await h.q<{ id: string }>("SELECT id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2 AND direction = 'in'", [h.orgId, second?.id])).rows[0]?.id as string;

    const made = await h.propose(actor, 'crm.quote.accept_approved', { quoteId: quote.id, version: quote.version, messageId: secondMsgId });
    await expect(h.approve(made.proposalId)).rejects.toMatchObject({ code: 'ACCEPT_MESSAGE_NOT_CUSTOMER' });
    expect(await orders(quote.id)).toBe(0);

    // Unlinking clears both party_id and party_linked_by on the thread and its verified siblings.
    await exec('kernel.conversation.link_contact', { conversationId: firstId, partyId: null });
    expect((await h.q<{ party_id: string | null; party_linked_by: string | null }>('SELECT party_id, party_linked_by FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [h.orgId, firstId])).rows[0]).toEqual({ party_id: null, party_linked_by: null });
    expect((await h.q<{ party_id: string | null; party_linked_by: string | null }>('SELECT party_id, party_linked_by FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [h.orgId, second?.id])).rows[0]).toEqual({ party_id: null, party_linked_by: null });
  });

  it('backfills existing linked threads cleanly using the bounded audit_event scan (#8188)', async () => {
    const makeConv = async (tag: string, identExt: string, linked: boolean) => {
      await h.system<ConversationIngested>('conversations', 'kernel.conversation.ingest', {
        connectionId,
        events: [{ kind: 'comment_thread', threadId: tag, postId: 'post-bf', messageId: `m-${tag}`, direction: 'in', contact: { id: identExt, name: `Name ${tag}` }, text: 'hi', at: soon().toISOString() }],
      });
      const id = (await h.q<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND channel_connection_id = $2 AND external_thread_id = $3', [h.orgId, connectionId, tag])).rows[0]?.id as string;
      if (linked) await h.q('UPDATE ludy_kernel.conversation SET party_id = $3, party_linked_by = NULL WHERE org_id = $1 AND id = $2', [h.orgId, id, partyId]);
      return id;
    };
    const suffix = randomUUID().slice(0, 8);
    // Grant-linked thread + verified sibling of the same identity (no direct audit row on sibling).
    const grantDirect = await makeConv(`bf-g1-${suffix}`, `bf-id-g-${suffix}`, true);
    const grantSibling = await makeConv(`bf-g2-${suffix}`, `bf-id-g-${suffix}`, true);
    // Grant-linked then confirmed by a person later.
    const confirmedByPerson = await makeConv(`bf-p1-${suffix}`, `bf-id-p-${suffix}`, true);
    // Legacy link with no recent audit row.
    const noAudit = await makeConv(`bf-legacy-${suffix}`, `bf-id-l-${suffix}`, true);
    // Unlinked thread stays null.
    const unlinked = await makeConv(`bf-none-${suffix}`, `bf-id-n-${suffix}`, false);

    const sha = 'a'.repeat(64);
    await h.q(
      `INSERT INTO ludy_kernel.audit_event (org_id, occurred_at, actor_type, actor_id, command, command_id, outcome, target_type, target_id, input_sha256, detail)
       VALUES
         ($1, timestamptz '2026-11-20 10:00:00+00', 'user', $2, 'kernel.mcp.conversation_link_contact', $3, 'ok', 'kernel.conversation', $4, $5, '{}'::jsonb),
         ($1, timestamptz '2026-11-20 10:00:00+00', 'user', $2, 'kernel.mcp.conversation_link_contact', $6, 'ok', 'kernel.conversation', $7, $5, '{}'::jsonb),
         ($1, timestamptz '2026-11-20 11:00:00+00', 'user', $2, 'kernel.conversation.link_contact', $8, 'ok', 'kernel.conversation', $7, $5, '{}'::jsonb)`,
      [h.orgId, h.owner, randomUUID(), grantDirect, sha, randomUUID(), confirmedByPerson, randomUUID()],
    );

    const migrationsDir = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
    const migrationFile = readdirSync(migrationsDir).find((f) => f.endsWith('_ludy_kernel_conversation_party_linked_by.sql'));
    expect(migrationFile).toBeTruthy();
    const migrationSql = readFileSync(`${migrationsDir}/${migrationFile}`, 'utf8');
    const adminClient = new pg.Client({ connectionString: h.adminUrl });
    await adminClient.connect();
    try {
      await adminClient.query('BEGIN');
      await adminClient.query(migrationSql);
      await adminClient.query('COMMIT');
    } catch (error) {
      await adminClient.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      await adminClient.end();
    }

    const readLinkedBy = async (id: string) =>
      (await h.q<{ party_linked_by: string | null }>('SELECT party_linked_by FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [h.orgId, id])).rows[0]?.party_linked_by;
    expect(await readLinkedBy(grantDirect)).toBe('grant');
    expect(await readLinkedBy(grantSibling)).toBe('grant');
    expect(await readLinkedBy(confirmedByPerson)).toBe('person');
    expect(await readLinkedBy(noAudit)).toBe('person');
    expect(await readLinkedBy(unlinked)).toBeNull();
  });

  it('never escalates party_id or party_linked_by = person across different identities during conversation merge (#8188)', async () => {
    const quote = await sentQuote();
    const { actor } = await h.grant([ENGAGE_SCOPE]);
    const makeThread = async (tag: string, contactExt: string, text: string) => {
      await h.system<ConversationIngested>('conversations', 'kernel.conversation.ingest', {
        connectionId,
        events: [{ kind: 'comment_thread', threadId: tag, postId: 'post-merge', messageId: `m-${tag}`, direction: 'in', contact: { id: contactExt, name: `User ${tag}` }, text, at: soon().toISOString() }],
      });
      const convId = (await h.q<{ id: string }>('SELECT id FROM ludy_kernel.conversation WHERE org_id = $1 AND channel_connection_id = $2 AND external_thread_id = $3', [h.orgId, connectionId, tag])).rows[0]?.id as string;
      const msgId = (await h.q<{ id: string }>("SELECT id FROM ludy_kernel.conversation_message WHERE org_id = $1 AND conversation_id = $2 AND direction = 'in'", [h.orgId, convId])).rows[0]?.id as string;
      return { convId, msgId };
    };
    const suf = randomUUID().slice(0, 8);

    // (a) Merging a person-linked source into an unlinked target with a different identity must not copy party_id or party_linked_by = 'person'.
    const srcA = await makeThread(`m-src-a-${suf}`, `u-src-a-${suf}`, 'Real customer message');
    const tgtA = await makeThread(`m-tgt-a-${suf}`, `u-tgt-a-${suf}`, 'Stranger message on unlinked thread');
    await exec('kernel.conversation.link_contact', { conversationId: srcA.convId, partyId });
    await h.system('conversations', 'kernel.conversation.merge', { sourceConversationId: srcA.convId, targetConversationId: tgtA.convId });
    expect(
      (await h.q<{ party_id: string | null; party_linked_by: string | null }>('SELECT party_id, party_linked_by FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [h.orgId, tgtA.convId])).rows[0],
    ).toEqual({ party_id: null, party_linked_by: null });

    // (b) Merging a person-linked source into a grant-linked target with a different identity must not promote target to 'person'.
    const srcB = await makeThread(`m-src-b-${suf}`, `u-src-b-${suf}`, 'Real customer message');
    const tgtB = await makeThread(`m-tgt-b-${suf}`, `u-tgt-b-${suf}`, 'Stranger accepts quote');
    await exec('kernel.conversation.link_contact', { conversationId: srcB.convId, partyId });
    await h.runtime.execute('kernel.mcp.conversation_link_contact', { conversationId: tgtB.convId, partyId }, { actor, orgId: h.orgId });
    await h.system('conversations', 'kernel.conversation.merge', { sourceConversationId: srcB.convId, targetConversationId: tgtB.convId });
    expect(
      (await h.q<{ party_id: string | null; party_linked_by: string | null }>('SELECT party_id, party_linked_by FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [h.orgId, tgtB.convId])).rows[0],
    ).toEqual({ party_id: partyId, party_linked_by: 'grant' });
    const prop = await h.propose(actor, 'crm.quote.accept_approved', { quoteId: quote.id, version: quote.version, messageId: tgtB.msgId });
    await expect(h.approve(prop.proposalId)).rejects.toMatchObject({ code: 'ACCEPT_MESSAGE_NOT_CUSTOMER' });
    expect(await orders(quote.id)).toBe(0);
  });
});
