// SPDX-License-Identifier: AGPL-3.0-only
// End-to-end DB tests for the #8311 MCP contact fill guard, per-field trust marks, human-confirmed proposal twin,
// send-card unverified warnings, and proposal erasure.
// Covers:
//   1. Unlink-then-fill and unlink-relink-fill bypasses are impossible via kernel.mcp.party_fill_contact.
//   2. Thread-evidence verification across verified email senders, unverified email senders, WhatsApp phone senders,
//      inbound customer messages (+84/0 equivalence), outbound/hidden/removed/other-commenter exclusions, and order-number boundaries.
//   3. Per-field trust marks (email_trust, email_source_conversation_id, phone_trust, phone_source_conversation_id) on
//      kernel.mcp.party_create and kernel.mcp.party_fill_contact, ON DELETE SET NULL (<col>) on source conversation deletion,
//      preservation on unrelated kernel.party.update, clearing on edit or confirmEmail/confirmPhone, and PDPL erasure.
//   4. Human-confirmed proposal twin kernel.party.fill_contact_approved: allows Dy to propose from unlinked/grant-linked threads,
//      renders threadLinkState and fillEvidence on the Inbox card, confirms in one click as verified (clearing trust and syncing
//      contact_point), refuses missing evidence at approval, and sweeps via engage_proposal_erase_gone() on conversation delete
//      or party erasure.
//   5. Send approval cards (quote email, booking create/move/cancel, booking ZNS, order ZNS) display contactEmailTrust or
//      contactPhoneTrust = 'unverified' for AI-filled values and omit them once confirmed by a person.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isVietnamHoliday, zonedDate, zonedInstant, type Deal, type EventType, type PipelineStage, type Quote } from '@ludy/kernel-contract';
import { DomainError } from '@ludy/kernel-runtime';
import { ADMIN, startHarness, type Harness } from './engage-proposals-harness.ts';

const suite = ADMIN ? describe : describe.skip;
const VN = 'Asia/Ho_Chi_Minh';
const DAY = 86_400_000;

function bookableDay(offset = 3): string {
  let date = zonedDate(VN, Date.now() + offset * DAY);
  while (isVietnamHoliday(date)) date = zonedDate(VN, Date.parse(`${date}T12:00:00Z`) + DAY);
  return date;
}
const at = (date: string, minute: number) => new Date(zonedInstant(VN, date, minute)).toISOString().replace('.000Z', 'Z');

type About = Array<{ label: string; value: string }>;
interface InboxDetail {
  engage: { about: About; fields: Array<{ key: string; value: string }> } | null;
}

async function refusal(promise: Promise<unknown>): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    return error as DomainError;
  }
  throw new Error('expected DomainError refusal');
}

suite('MCP contact fill guard, per-field trust marks, and proposal twin (#8311)', () => {
  let h: Harness;
  let fbChannel = '';
  let emailChannel = '';
  let waChannel = '';
  let fbIdent = '';
  let eventTypeId = '';
  let today = '';
  const day = bookableDay();

  const exec = <O = unknown>(command: string, input: unknown, mfa = false) =>
    h.runtime.execute<O>(command, input, { actor: h.person(h.owner, mfa), orgId: h.orgId, ...(mfa ? { idempotencyKey: randomUUID() } : {}) });

  const aboutOf = async (actor: Awaited<ReturnType<Harness['grant']>>['actor'], command: string, payload: Record<string, unknown>): Promise<About> => {
    const made = await h.propose(actor, command, payload);
    const detail = await h.runtime.query<InboxDetail>('kernel.inbox.get', { id: made.proposalId }, { actor: h.person(h.owner), orgId: h.orgId });
    await h.reject(made.proposalId);
    return detail.engage?.about ?? [];
  };

  async function seedParty(name: string, opts: { email?: string | null; phone?: string | null } = {}): Promise<string> {
    const id = randomUUID();
    await h.q(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, phone, source_trust)
       VALUES ($1, $2, 'person', $3, $4, $5, 'user')`,
      [h.orgId, id, name, opts.email ?? null, opts.phone ?? null],
    );
    return id;
  }

  async function seedThread(opts: {
    channelId?: string;
    kind?: 'direct' | 'comment_thread' | 'email';
    identityId?: string;
    partyId?: string | null;
    partyLinkedBy?: 'person' | 'grant' | null;
    senderUnverified?: boolean;
  }): Promise<string> {
    const convId = randomUUID();
    const partyId = opts.partyId ?? null;
    const linkedBy = partyId === null ? null : (opts.partyLinkedBy ?? 'person');
    await h.q(
      `INSERT INTO ludy_kernel.conversation
         (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, party_linked_by, sender_unverified, last_seq, last_message_at, last_inbound_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, now(), now())`,
      [
        h.orgId,
        convId,
        opts.channelId ?? fbChannel,
        opts.kind ?? 'direct',
        `t-${convId.slice(0, 12)}`,
        opts.identityId ?? fbIdent,
        partyId,
        linkedBy,
        opts.senderUnverified ?? false,
      ],
    );
    return convId;
  }

  async function seedMessage(
    convId: string,
    body: string,
    opts: {
      channelId?: string;
      kind?: 'direct' | 'comment_thread' | 'email';
      seq?: number;
      direction?: 'in' | 'out';
      authorKind?: 'contact' | 'member' | 'system';
      authorIdentityId?: string | null;
      senderVerified?: boolean | null;
      removed?: boolean;
      hidden?: boolean;
    } = {},
  ): Promise<string> {
    const msgId = randomUUID();
    const direction = opts.direction ?? 'in';
    const isOut = direction === 'out';
    await h.q(
      `INSERT INTO ludy_kernel.conversation_message
         (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, author_kind, author_user_id, author_identity_id, body, send_state, tainted, sender_verified, platform_removed_at, hidden_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now(), $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
      [
        h.orgId,
        msgId,
        convId,
        opts.channelId ?? fbChannel,
        opts.kind ?? 'direct',
        opts.seq ?? 1,
        direction,
        opts.authorKind ?? (isOut ? 'member' : 'contact'),
        isOut ? h.owner : null,
        opts.authorIdentityId === undefined ? (isOut ? null : fbIdent) : opts.authorIdentityId,
        body,
        isOut ? 'sent' : null,
        !isOut,
        opts.senderVerified ?? null,
        opts.removed ? new Date().toISOString() : null,
        opts.hidden ? new Date().toISOString() : null,
      ],
    );
    return msgId;
  }

  async function partyState(partyId: string) {
    return (
      await h.q<{
        email: string | null;
        email_trust: string | null;
        email_source_conversation_id: string | null;
        phone: string | null;
        phone_trust: string | null;
        phone_source_conversation_id: string | null;
        version: number;
      }>(
        `SELECT email, email_trust, email_source_conversation_id, phone, phone_trust, phone_source_conversation_id, version
         FROM ludy_kernel.party WHERE org_id = $1 AND id = $2`,
        [h.orgId, partyId],
      )
    ).rows[0];
  }

  beforeAll(async () => {
    h = await startHarness('party_fill_guard');
    today = (await h.q<{ d: string }>("SELECT (now() AT TIME ZONE 'UTC')::date::text AS d")).rows[0]?.d as string;
    fbChannel = randomUUID();
    emailChannel = randomUUID();
    waChannel = randomUUID();
    fbIdent = randomUUID();

    await h.q(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'facebook_page', 'fb-guard', 'Trang Chính', $5),
              ($1, $3, 'email', 'mail-guard', 'Hộp thư Email', $5),
              ($1, $4, 'whatsapp', 'wa-guard', 'WhatsApp Shop', $5)`,
      [h.orgId, fbChannel, emailChannel, waChannel, h.owner],
    );
    await h.q(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name)
       VALUES ($1, $2, 'facebook', 'fb-user-guard-1', 'Khách Thử')`,
      [h.orgId, fbIdent],
    );
    await exec('kernel.calendar.hours.save', { timeZone: VN, windows: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, start: 0, end: 1440 })) });
    eventTypeId = (
      await exec<EventType>('crm.event_type.create', {
        slug: 'tu-van-guard',
        title: 'Tư vấn hợp đồng',
        description: null,
        durationMin: 30,
        bufferBeforeMin: 0,
        bufferAfterMin: 0,
        minNoticeMin: 0,
        horizonDays: 60,
        dailyLimit: null,
        locationKind: 'video',
        locationValue: 'https://meet.example.test/guard',
        hostUserId: h.owner,
      })
    ).id;
  }, 240_000);

  afterAll(async () => {
    await h?.stop();
  });

  it('blocks unlink-then-fill and unlink-relink-fill bypasses on kernel.mcp.party_fill_contact', async () => {
    const { actor } = await h.grant();
    const victimParty = await seedParty('Khách Nạn Nhân');
    const strangerParty = await seedParty('Khách Khác');
    const thread = await seedThread({ partyId: strangerParty, partyLinkedBy: 'person' });
    await seedMessage(thread, 'Email kẻ lạ là stranger@example.test, sđt 0900000001');

    // Attack 1: Dy unlinks stranger's thread via kernel.mcp.conversation_link_contact, then tries to fill victimParty.
    await h.runtime.execute('kernel.mcp.conversation_link_contact', { conversationId: thread, partyId: null }, { actor, orgId: h.orgId });
    const errUnlinked = await refusal(
      h.runtime.execute(
        'kernel.mcp.party_fill_contact',
        { partyId: victimParty, conversationId: thread, email: 'stranger@example.test' },
        { actor, orgId: h.orgId },
      ),
    );
    expect([errUnlinked.status, errUnlinked.code]).toEqual([409, 'CONVERSATION_NOT_LINKED']);
    expect(await partyState(victimParty)).toMatchObject({ email: null, email_trust: null, version: 1 });

    // Attack 2: Dy links that unlinked thread to victimParty (stamping party_linked_by = 'grant'), then tries to fill victimParty.
    await h.runtime.execute('kernel.mcp.conversation_link_contact', { conversationId: thread, partyId: victimParty }, { actor, orgId: h.orgId });
    const errGrant = await refusal(
      h.runtime.execute(
        'kernel.mcp.party_fill_contact',
        { partyId: victimParty, conversationId: thread, email: 'stranger@example.test' },
        { actor, orgId: h.orgId },
      ),
    );
    expect([errGrant.status, errGrant.code]).toEqual([409, 'CONVERSATION_LINK_UNCONFIRMED']);
    expect(await partyState(victimParty)).toMatchObject({ email: null, email_trust: null, version: 1 });
  });

  it('verifies thread evidence across verified email senders, WhatsApp senders, VN phone normalization, and ignores hidden/removed/outbound/stranger comments', async () => {
    const { actor } = await h.grant();

    // 1. Verified email sender identity satisfies email evidence without repeating address in body.
    const emailIdent = randomUUID();
    await h.q(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name)
       VALUES ($1, $2, 'email', 'sender.verified@example.test', 'Người Gửi Thật')`,
      [h.orgId, emailIdent],
    );
    const pEmailVerified = await seedParty('Khách Email Xác Minh');
    const cEmailVerified = await seedThread({ channelId: emailChannel, kind: 'email', identityId: emailIdent, partyId: pEmailVerified, partyLinkedBy: 'person', senderUnverified: false });
    await seedMessage(cEmailVerified, 'Chào shop, gửi giúp mình báo giá nhé.', { channelId: emailChannel, kind: 'email', authorIdentityId: emailIdent, senderVerified: true });
    await h.runtime.execute(
      'kernel.mcp.party_fill_contact',
      { partyId: pEmailVerified, conversationId: cEmailVerified, email: 'sender.verified@example.test' },
      { actor, orgId: h.orgId },
    );
    expect(await partyState(pEmailVerified)).toMatchObject({
      email: 'sender.verified@example.test',
      email_trust: 'unverified',
      email_source_conversation_id: cEmailVerified,
    });

    // 2. Unverified email sender is refused even when body contains the email.
    const pEmailUnverified = await seedParty('Khách Email Giả');
    const cEmailUnverified = await seedThread({ channelId: emailChannel, kind: 'email', identityId: emailIdent, partyId: pEmailUnverified, partyLinkedBy: 'person', senderUnverified: true });
    await seedMessage(cEmailUnverified, 'Email sender.verified@example.test', { channelId: emailChannel, kind: 'email', authorIdentityId: emailIdent, senderVerified: false });
    const errUnverifiedSender = await refusal(
      h.runtime.execute(
        'kernel.mcp.party_fill_contact',
        { partyId: pEmailUnverified, conversationId: cEmailUnverified, email: 'sender.verified@example.test' },
        { actor, orgId: h.orgId },
      ),
    );
    expect([errUnverifiedSender.status, errUnverifiedSender.code]).toEqual([422, 'CONTACT_NOT_IN_CONVERSATION']);

    // 3. WhatsApp sender identity (84900000002) matches Vietnamese 0900 000 002 format.
    const waIdent = randomUUID();
    await h.q(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name)
       VALUES ($1, $2, 'whatsapp', '84900000002', 'Khách WA')`,
      [h.orgId, waIdent],
    );
    const pWa = await seedParty('Khách WhatsApp');
    const cWa = await seedThread({ channelId: waChannel, kind: 'direct', identityId: waIdent, partyId: pWa, partyLinkedBy: 'person' });
    await h.runtime.execute('kernel.mcp.party_fill_contact', { partyId: pWa, conversationId: cWa, phone: '0900 000 002' }, { actor, orgId: h.orgId });
    expect(await partyState(pWa)).toMatchObject({ phone: '0900 000 002', phone_trust: 'unverified', phone_source_conversation_id: cWa });

    // 4. Outbound, removed, hidden, stranger-commenter, and order-number substring messages do NOT count as evidence; +84 inbound does.
    const strangerIdent = randomUUID();
    await h.q(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name)
       VALUES ($1, $2, 'facebook', 'fb-stranger-commenter', 'Người Lạ Bình Luận')`,
      [h.orgId, strangerIdent],
    );
    const pNeg = await seedParty('Khách Lọc Bằng Chứng');
    const cNeg = await seedThread({ kind: 'comment_thread', identityId: fbIdent, partyId: pNeg, partyLinkedBy: 'person' });
    await seedMessage(cNeg, 'Email outbound@example.test', { kind: 'comment_thread', seq: 1, direction: 'out', authorKind: 'member', authorIdentityId: null });
    await seedMessage(cNeg, 'Email removed@example.test', { kind: 'comment_thread', seq: 2, removed: true });
    await seedMessage(cNeg, 'Email hidden@example.test', { kind: 'comment_thread', seq: 3, hidden: true });
    await seedMessage(cNeg, 'Email stranger-comment@example.test', { kind: 'comment_thread', seq: 4, authorIdentityId: strangerIdent });
    await seedMessage(cNeg, 'Mã vận đơn 1090000000399 và số +84 900 000 004', { kind: 'comment_thread', seq: 5, authorIdentityId: fbIdent });

    for (const bad of [
      { email: 'outbound@example.test' },
      { email: 'removed@example.test' },
      { email: 'hidden@example.test' },
      { email: 'stranger-comment@example.test' },
      { phone: '0900000003' },
    ]) {
      const err = await refusal(h.runtime.execute('kernel.mcp.party_fill_contact', { partyId: pNeg, conversationId: cNeg, ...bad }, { actor, orgId: h.orgId }));
      expect([err.status, err.code], JSON.stringify(bad)).toEqual([422, 'CONTACT_NOT_IN_CONVERSATION']);
    }

    // Valid +84 -> 0 equivalence from the thread owner's own inbound comment succeeds.
    await h.runtime.execute('kernel.mcp.party_fill_contact', { partyId: pNeg, conversationId: cNeg, phone: '0900000004' }, { actor, orgId: h.orgId });
    expect(await partyState(pNeg)).toMatchObject({ phone: '0900000004', phone_trust: 'unverified', phone_source_conversation_id: cNeg });
  });

  it('tracks per-field trust marks across mcp.party_create, source-conversation delete, human update/confirm, and PDPL erasure', async () => {
    const { actor } = await h.grant();

    // 1. kernel.mcp.party_create stamps unverified marks with NULL source conversation.
    const created = await h.runtime.execute<{ partyId: string; version: number }>(
      'kernel.mcp.party_create',
      { kind: 'person', name: 'Khách AI Tạo', email: 'ai-created@example.test', phone: '0900000005', taxCode: null, address: null },
      { actor, orgId: h.orgId },
    );
    expect(await partyState(created.partyId)).toMatchObject({
      email: 'ai-created@example.test',
      email_trust: 'unverified',
      email_source_conversation_id: null,
      phone: '0900000005',
      phone_trust: 'unverified',
      phone_source_conversation_id: null,
    });

    // 2. Direct fill + source conversation delete: ON DELETE SET NULL (<col>) nulls ONLY the source pointer and keeps unverified + org_id.
    const pLifecycle = await seedParty('Khách Vòng Đời');
    const cSource = await seedThread({ partyId: pLifecycle, partyLinkedBy: 'person' });
    await seedMessage(cSource, 'Email lifecycle@example.test. Sđt 0900000006.');
    await h.runtime.execute(
      'kernel.mcp.party_fill_contact',
      { partyId: pLifecycle, conversationId: cSource, email: 'lifecycle@example.test', phone: '0900000006' },
      { actor, orgId: h.orgId },
    );
    await h.q('DELETE FROM ludy_kernel.conversation WHERE org_id = $1 AND id = $2', [h.orgId, cSource]);
    expect(await partyState(pLifecycle)).toMatchObject({
      email: 'lifecycle@example.test',
      email_trust: 'unverified',
      email_source_conversation_id: null,
      phone: '0900000006',
      phone_trust: 'unverified',
      phone_source_conversation_id: null,
    });

    // 3. Unrelated kernel.party.update preserves trust marks; confirmEmail clears email_trust and syncs contact_point.
    const afterRename = await exec<{ version: number }>('kernel.party.update', {
      partyId: pLifecycle,
      version: 2,
      name: 'Khách Đã Đổi Tên',
      taxCode: null,
      address: null,
      email: 'lifecycle@example.test',
      phone: '0900000006',
    });
    expect(await partyState(pLifecycle)).toMatchObject({ email_trust: 'unverified', phone_trust: 'unverified', version: afterRename.version });

    const afterConfirmEmail = await exec<{ version: number }>('kernel.party.update', {
      partyId: pLifecycle,
      version: afterRename.version,
      name: 'Khách Đã Đổi Tên',
      taxCode: null,
      address: null,
      email: 'lifecycle@example.test',
      phone: '0900000006',
      confirmEmail: true,
    });
    expect(await partyState(pLifecycle)).toMatchObject({ email_trust: null, email_source_conversation_id: null, phone_trust: 'unverified', version: afterConfirmEmail.version });
    const cpRows = (
      await h.q<{ value_norm: string }>(`SELECT value_norm FROM ludy_kernel.contact_point WHERE org_id = $1 AND party_id = $2 AND erased_at IS NULL`, [h.orgId, pLifecycle])
    ).rows;
    expect(cpRows.map((r) => r.value_norm)).toContain('lifecycle@example.test');

    // 4. PDPL erasure clears phone, phone_trust, and phone_source_conversation_id cleanly.
    await exec('kernel.personal_data.erase', { value: '0900000006' }, true);
    expect(await partyState(pLifecycle)).toMatchObject({
      email: null,
      email_trust: null,
      email_source_conversation_id: null,
      phone: null,
      phone_trust: null,
      phone_source_conversation_id: null,
    });
  });

  it('supports kernel.party.fill_contact_approved end to end (card metadata, 1-click confirmation, evidence check, and erase_gone)', async () => {
    const { actor } = await h.grant();
    const party = await seedParty('Khách Đề Xuất');
    const unlinked = await seedThread({ partyId: null });
    await seedMessage(unlinked, 'Chị gửi email propose-ok@example.test và số 0900000007 nhé');

    // 1. Card shows threadLinkState = 'unlinked' and fillEvidence = 'matched' for valid values, 'missing' for forged or non-digit phone values.
    const badAbout = await aboutOf(actor, 'kernel.party.fill_contact_approved', {
      partyId: party,
      conversationId: unlinked,
      email: 'not-in-thread@example.test',
    });
    expect(badAbout).toEqual(
      expect.arrayContaining([
        { label: 'party', value: 'Khách Đề Xuất' },
        { label: 'threadLinkState', value: 'unlinked' },
        { label: 'fillEvidence', value: 'missing' },
      ]),
    );
    const nonDigitPhoneAbout = await aboutOf(actor, 'kernel.party.fill_contact_approved', {
      partyId: party,
      conversationId: unlinked,
      phone: '---',
    });
    expect(nonDigitPhoneAbout).toContainEqual({ label: 'fillEvidence', value: 'missing' });

    // Approving a proposal with forged email fails closed with 422 CONTACT_NOT_IN_CONVERSATION and writes nothing.
    const forgedProp = await h.propose(actor, 'kernel.party.fill_contact_approved', {
      partyId: party,
      conversationId: unlinked,
      email: 'not-in-thread@example.test',
    });
    const forgedErr = await refusal(h.approve(forgedProp.proposalId));
    expect([forgedErr.status, forgedErr.code]).toEqual([422, 'CONTACT_NOT_IN_CONVERSATION']);
    expect(await partyState(party)).toMatchObject({ email: null, version: 1 });
    await h.reject(forgedProp.proposalId);

    // 2. Proposing matching details from an unlinked thread -> 1-click approval fills as confirmed (trust = null) and syncs contact_point.
    const goodProp = await h.propose(actor, 'kernel.party.fill_contact_approved', {
      partyId: party,
      conversationId: unlinked,
      email: 'propose-ok@example.test',
      phone: '0900000007',
    });
    const detail = await h.runtime.query<InboxDetail>('kernel.inbox.get', { id: goodProp.proposalId }, { actor: h.person(h.owner), orgId: h.orgId });
    expect(detail.engage?.about).toEqual(
      expect.arrayContaining([
        { label: 'party', value: 'Khách Đề Xuất' },
        { label: 'threadLinkState', value: 'unlinked' },
        { label: 'fillEvidence', value: 'matched' },
      ]),
    );
    await h.approve(goodProp.proposalId);
    expect(await h.executions('kernel.party.fill_contact', goodProp.proposalId)).toBe(1);
    expect(await partyState(party)).toMatchObject({
      email: 'propose-ok@example.test',
      email_trust: null,
      email_source_conversation_id: null,
      phone: '0900000007',
      phone_trust: null,
      phone_source_conversation_id: null,
    });
    const cpRows = (
      await h.q<{ value_norm: string }>(`SELECT value_norm FROM ludy_kernel.contact_point WHERE org_id = $1 AND party_id = $2 AND erased_at IS NULL`, [h.orgId, party])
    ).rows;
    expect(cpRows.map((r) => r.value_norm)).toContain('propose-ok@example.test');

    // 3. engage_proposal_erase_gone() sweeps pending kernel.party.fill_contact_approved on conversation delete AND on party erasure.
    const partyForConvDelete = await seedParty('Khách Xóa Hội Thoại');
    const tempIdent = randomUUID();
    await h.q(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name)
       VALUES ($1, $2, 'facebook', 'fb-temp-erase-guard', 'Khách Xóa Tạm')`,
      [h.orgId, tempIdent],
    );
    const tempConv = await seedThread({ identityId: tempIdent, partyId: null });
    await seedMessage(tempConv, 'Email temp@example.test', { authorIdentityId: tempIdent });
    const convOrphan = await h.propose(actor, 'kernel.party.fill_contact_approved', {
      partyId: partyForConvDelete,
      conversationId: tempConv,
      email: 'temp@example.test',
    });
    await exec('kernel.conversation.erase_contact', { conversationId: tempConv, confirm: true }, true);
    const convOrphanRow = (
      await h.q<{ status: string; payload: unknown; decision_note: string | null }>(
        'SELECT status, payload, decision_note FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2',
        [h.orgId, convOrphan.proposalId],
      )
    ).rows[0];
    expect(convOrphanRow).toEqual({ status: 'rejected', payload: { erased: true }, decision_note: 'conversation erased' });

    const partyForErase = await seedParty('Khách Bị Xóa PDPL', { phone: '0900000008' });
    const liveConv = await seedThread({ partyId: null });
    await seedMessage(liveConv, 'Email erase-party@example.test');
    const partyOrphan = await h.propose(actor, 'kernel.party.fill_contact_approved', {
      partyId: partyForErase,
      conversationId: liveConv,
      email: 'erase-party@example.test',
    });
    await exec('kernel.personal_data.erase', { value: '0900000008' }, true);
    const partyOrphanRow = (
      await h.q<{ status: string; payload: unknown; decision_note: string | null }>(
        'SELECT status, payload, decision_note FROM ludy_kernel.proposal WHERE org_id = $1 AND id = $2',
        [h.orgId, partyOrphan.proposalId],
      )
    ).rows[0];
    expect(partyOrphanRow).toEqual({ status: 'rejected', payload: { erased: true }, decision_note: 'party erased' });
  });

  it('shows contactEmailTrust and contactPhoneTrust = unverified on send approval cards and clears them once confirmed by a person', async () => {
    const { actor } = await h.grant();

    // Seed a party and fill its email + phone via direct MCP fill (marking both unverified).
    const p = await seedParty('Khách Chưa Xác Nhận');
    const conv = await seedThread({ partyId: p, partyLinkedBy: 'person' });
    await seedMessage(conv, 'Email ai-send@example.test và số 0900000009');
    await h.runtime.execute(
      'kernel.mcp.party_fill_contact',
      { partyId: p, conversationId: conv, email: 'ai-send@example.test', phone: '0900000009' },
      { actor, orgId: h.orgId },
    );

    // 1. Quote send card (via email vs via link).
    await exec<PipelineStage[]>('crm.pipeline.setup', {});
    const deal = await exec<Deal>('crm.deal.create', { partyId: p, title: 'Đơn thử cảnh báo', amount: '1500000', expectedClose: null });
    const quote = await exec<Quote>('crm.quote.save', {
      dealId: deal.id,
      validUntil: zonedDate(VN, Date.now() + 14 * DAY),
      lines: [{ kind: 'item', description: 'Gói dịch vụ', unit: 'gói', quantity: '1', unitPrice: '1500000', vatRate: '10%' }],
    });
    const quoteEmailAbout = await aboutOf(actor, 'crm.quote.send_approved', { quoteId: quote.id, version: quote.version, via: 'email' });
    expect(quoteEmailAbout).toContainEqual({ label: 'contactEmailTrust', value: 'unverified' });
    const quoteLinkAbout = await aboutOf(actor, 'crm.quote.send_approved', { quoteId: quote.id, version: quote.version, via: 'link' });
    expect(quoteLinkAbout.find((a) => a.label === 'contactEmailTrust')).toBeUndefined();

    // 2. Booking create, move, cancel, and ZNS remind cards.
    const bookingCreateAbout = await aboutOf(actor, 'crm.booking.create_approved', { eventTypeId, partyId: p, startsAt: at(day, 600) });
    expect(bookingCreateAbout).toContainEqual({ label: 'contactEmailTrust', value: 'unverified' });

    const bookingEventId = randomUUID();
    const bookingId = randomUUID();
    await h.q(
      `INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, title, starts_at, ends_at, time_zone, kind, status, created_by)
       VALUES ($1, $2, $3, 'Tư vấn hợp đồng', $4, $5, $6, 'booking', 'active', $3)`,
      [h.orgId, bookingEventId, h.owner, at(day, 660), at(day, 690), VN],
    );
    await h.q(
      `INSERT INTO ludy_crm.booking (org_id, id, event_type_id, calendar_event_id, party_id, visitor_name, email, phone, starts_at, ends_at, time_zone, status)
       VALUES ($1, $2, $3, $4, $5, 'Khách Chưa Xác Nhận', 'ai-send@example.test', '0900000009', $6, $7, $8, 'confirmed')`,
      [h.orgId, bookingId, eventTypeId, bookingEventId, p, at(day, 660), at(day, 690), VN],
    );
    expect(await aboutOf(actor, 'crm.booking.move_approved', { bookingId, startsAt: at(day, 720) })).toContainEqual({ label: 'contactEmailTrust', value: 'unverified' });
    expect(await aboutOf(actor, 'crm.booking.cancel_approved', { bookingId })).toContainEqual({ label: 'contactEmailTrust', value: 'unverified' });
    expect(await aboutOf(actor, 'crm.booking.zns_remind_approved', { bookingId })).toContainEqual({ label: 'contactPhoneTrust', value: 'unverified' });

    // 3. Order ZNS notify card.
    const issuerEntityId = (
      await h.q<{ id: string }>('SELECT id FROM ludy_kernel.legal_entity WHERE org_id = $1 ORDER BY is_default DESC, created_at ASC LIMIT 1', [h.orgId])
    ).rows[0]?.id as string;
    const orderId = randomUUID();
    await h.q(
      `INSERT INTO ludy_crm.sales_order (org_id, id, quote_id, deal_id, party_id, issuer_entity_id, number, buyer_name, order_date, subtotal, vat_amount, total, status, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'DH-2026-8311', 'Khách Chưa Xác Nhận', $7, 1500000, 150000, 1650000, 'confirmed', $8, $8)`,
      [h.orgId, orderId, quote.id, deal.id, p, issuerEntityId, today, h.owner],
    );
    expect(await aboutOf(actor, 'crm.order.zns_notify_approved', { orderId, noticeType: 'order_confirmed' })).toContainEqual({
      label: 'contactPhoneTrust',
      value: 'unverified',
    });

    // 4. Once a person confirms both email and phone via kernel.party.update, every send card drops the warning.
    const st = await partyState(p);
    await exec('kernel.party.update', {
      partyId: p,
      version: st?.version ?? 2,
      name: 'Khách Chưa Xác Nhận',
      taxCode: null,
      address: null,
      email: 'ai-send@example.test',
      phone: '0900000009',
      confirmEmail: true,
      confirmPhone: true,
    });
    expect((await aboutOf(actor, 'crm.quote.send_approved', { quoteId: quote.id, version: quote.version, via: 'email' })).find((a) => a.label === 'contactEmailTrust')).toBeUndefined();
    expect((await aboutOf(actor, 'crm.booking.create_approved', { eventTypeId, partyId: p, startsAt: at(day, 600) })).find((a) => a.label === 'contactEmailTrust')).toBeUndefined();
    expect((await aboutOf(actor, 'crm.booking.move_approved', { bookingId, startsAt: at(day, 720) })).find((a) => a.label === 'contactEmailTrust')).toBeUndefined();
    expect((await aboutOf(actor, 'crm.booking.zns_remind_approved', { bookingId })).find((a) => a.label === 'contactPhoneTrust')).toBeUndefined();
    expect((await aboutOf(actor, 'crm.order.zns_notify_approved', { orderId, noticeType: 'order_confirmed' })).find((a) => a.label === 'contactPhoneTrust')).toBeUndefined();
  });
});
