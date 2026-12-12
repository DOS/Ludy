// SPDX-License-Identifier: AGPL-3.0-only
// Database tests for crm.contact.profile_suggestions (#6494, Phase 1a of #6362) on PostgreSQL 17:
// - tenant org_id isolation & role gate (viewer refused);
// - RLS DM privacy (member without direct.read sees comment_thread only, not direct/email);
// - verified vs unverified email sender handling & WhatsApp sender extraction;
// - confirmed booking extraction & host visibility check via readableBooking;
// - signature tail past 2,000 chars & org contact domain exclusion;
// - zero writes / zero audit rows by profile_suggestions;
// - 1-click kernel.party.update preserves existing non-empty fields & enforces version lock.
// Synthetic tax codes and phone numbers below intentionally fail the VN MST check digit.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  ContactProfileExtractAuditInput,
  ContactProfileExtractSourceOutput,
  ContactProfileSuggestions,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmManifest, crmQueries } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('crm.contact.profile_suggestions (#6494)', () => {
  const dbName = `ludy_test_profile_suggest_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({ type: 'user' as const, userId, aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) });

  const identity = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@company.test`,
      name: null,
    });

  async function org() {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const member = await identity('member');
    const dmMember = await identity('dm-member');
    const viewer = await identity('viewer');
    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'viewer')",
      [orgId, member, dmMember, viewer],
    );
    await adminPool.query(
      "INSERT INTO ludy_kernel.role_assignment (org_id, user_id, role_key, granted_by) VALUES ($1, $2, 'desk.agent', $3)",
      [orgId, dmMember, owner],
    );
    return { orgId, owner, member, dmMember, viewer };
  }

  type OrgCtx = Awaited<ReturnType<typeof org>>;

  const execute = <T>(o: OrgCtx, name: string, input: unknown, user = o.owner) =>
    rt.execute<T>(name, input, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });

  const suggest = (o: OrgCtx, input: { partyId: string; conversationId?: string }, user = o.owner) =>
    rt.query<ContactProfileSuggestions>('crm.contact.profile_suggestions', input, { actor: asUser(user), orgId: o.orgId });

  async function insertConversation(
    o: OrgCtx,
    opts: {
      partyId: string;
      provider: string;
      kind: 'comment_thread' | 'direct' | 'email';
      externalUserId: string;
      senderUnverified?: boolean;
      linkedBy?: 'person' | 'grant';
      messages: Array<{ body: string; direction?: 'in' | 'out'; removed?: boolean }>;
    },
  ) {
    const connectionId = randomUUID();
    const identityId = randomUUID();
    const conversationId = randomUUID();
    await adminPool.query(
      'INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, $3, $4, $5, $6)',
      [o.orgId, connectionId, opts.provider, `acct-${randomUUID().slice(0, 8)}`, `Kênh ${opts.provider}`, o.owner],
    );
    await adminPool.query(
      'INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, party_id) VALUES ($1, $2, $3, $4, $5)',
      [o.orgId, identityId, opts.provider, opts.externalUserId, opts.partyId],
    );
    await adminPool.query(
      'INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, party_linked_by, sender_unverified, last_inbound_at, last_message_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $9, $8, now(), now())',
      [o.orgId, conversationId, connectionId, opts.kind, `thread-${randomUUID().slice(0, 8)}`, identityId, opts.partyId, opts.senderUnverified ?? false, opts.linkedBy ?? 'person'],
    );
    let seq = 0;
    for (const m of opts.messages) {
      seq += 1;
      const out = m.direction === 'out';
      await adminPool.query(
        'INSERT INTO ludy_kernel.conversation_message (org_id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, author_kind, author_user_id, send_state, body, platform_removed_at) VALUES ($1, $2, $3, $4, $5, $6, now(), $7, $8, $9, $10, $11)',
        [
          o.orgId,
          conversationId,
          connectionId,
          opts.kind,
          seq,
          out ? 'out' : 'in',
          out ? 'member' : 'contact',
          out ? o.owner : null,
          out ? 'sent' : null,
          m.body,
          m.removed ? new Date() : null,
        ],
      );
    }
    return { conversationId };
  }

  async function insertBooking(
    o: OrgCtx,
    opts: {
      hostUserId: string;
      partyId: string;
      status: 'confirmed' | 'cancelled';
      email: string;
      phone: string | null;
      note: string | null;
    },
  ) {
    const eventTypeId = randomUUID();
    const calendarEventId = randomUUID();
    const bookingId = randomUUID();
    const startsAt = new Date(Date.now() + 86_400_000);
    const endsAt = new Date(startsAt.getTime() + 1_800_000);
    await adminPool.query(
      "INSERT INTO ludy_crm.event_type (org_id, id, slug, title, duration_min, location_kind, host_user_id, created_by) VALUES ($1, $2, $3, 'Tư vấn 30 phút', 30, 'phone', $4, $5)",
      [o.orgId, eventTypeId, `slug-${randomUUID().slice(0, 8)}`, opts.hostUserId, o.owner],
    );
    await adminPool.query(
      "INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, title, starts_at, ends_at, time_zone, created_by) VALUES ($1, $2, $3, 'Lịch hẹn khách', $4, $5, 'Asia/Ho_Chi_Minh', $6)",
      [o.orgId, calendarEventId, opts.hostUserId, startsAt, endsAt, opts.hostUserId],
    );
    await adminPool.query(
      'INSERT INTO ludy_crm.booking (org_id, id, event_type_id, starts_at, ends_at, status, cancelled_at, calendar_event_id, party_id, time_zone, visitor_name, email, phone, note) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)',
      [o.orgId, bookingId, eventTypeId, startsAt, endsAt, opts.status, opts.status === 'cancelled' ? new Date() : null, calendarEventId, opts.partyId, 'Asia/Ho_Chi_Minh', 'Khách đặt lịch', opts.email, opts.phone, opts.note],
    );
    return bookingId;
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1, resetOnRelease: false });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    appPool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(appPool);
    rt = new Runtime(db, { manifests: [kernelManifest.tables, crmManifest.tables] }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  });

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1, resetOnRelease: false });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('enforces org_id isolation, viewer denial, RLS DM privacy, and verified vs unverified email sender', async () => {
    const o = await org();
    const otherOrg = await org();
    await adminPool.query("UPDATE ludy_kernel.tenant SET contact_email = 'hello@myshop.test' WHERE org_id = $1", [o.orgId]);

    const { partyId } = await execute<{ partyId: string; version: number }>(o, 'kernel.party.create', {
      kind: 'organization',
      name: 'Công ty Bảo Mật',
    });

    // Unverified email sender must NOT surface as email_sender.
    await insertConversation(o, {
      partyId,
      provider: 'email',
      kind: 'email',
      externalUserId: 'spoofed@evil.test',
      senderUnverified: true,
      messages: [{ body: 'Tin nhắn email chưa xác thực: gọi 0912345678' }],
    });

    // Verified email sender in another email thread + org's own domain ignored in body.
    const verifiedMail = await insertConversation(o, {
      partyId,
      provider: 'email',
      kind: 'email',
      externalUserId: 'billing@partner.test',
      senderUnverified: false,
      messages: [{ body: `Gửi tới hello@myshop.test. ${'Nội dung dài '.repeat(220)} Chữ ký: MST 0123456780` }],
    });

    // Public comment thread visible to ordinary member without direct.read.
    await insertConversation(o, {
      partyId,
      provider: 'facebook_page',
      kind: 'comment_thread',
      externalUserId: 'fb-user-1',
      messages: [{ body: 'Liên hệ công ty qua SĐT 0987654321 nhé' }],
    });

    // Ordinary member (no direct.read) sees ONLY comment_thread phone, never direct/email DM email/taxCode.
    const memberResult = await suggest(o, { partyId }, o.member);
    expect(memberResult.ai).toBe('off');
    expect(memberResult.fields).toEqual([
      expect.objectContaining({ field: 'phone', value: '0987654321', sourceKind: 'conversation_message', tainted: true }),
    ]);

    // Member with direct.read sees verified email_sender + signature tail taxCode beyond 2,000 chars + excludes spoofed unverified sender.
    const dmResult = await suggest(o, { partyId, conversationId: verifiedMail.conversationId }, o.dmMember);
    expect(dmResult.fields.map((f) => [f.field, f.value, f.sourceKind])).toEqual([
      ['email', 'billing@partner.test', 'email_sender'],
      ['phone', '0987654321', 'conversation_message'],
      ['taxCode', '0123456780', 'conversation_message'],
      ['website', 'https://partner.test', 'email_sender'],
    ]);

    // Viewer role is refused (403).
    await expect(suggest(o, { partyId }, o.viewer)).rejects.toMatchObject({ status: 403 });

    // Cross-org access is refused (404 PARTY_NOT_FOUND).
    await expect(suggest(otherOrg, { partyId }, otherOrg.owner)).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });

    // Zero audit rows written by profile_suggestions.
    const auditRes = await adminPool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.contact.profile_suggestions'",
      [o.orgId],
    );
    expect(Number(auditRes.rows[0]?.n ?? 0)).toBe(0);
  });

  it('suggests nothing from a thread a connected AI app linked to the customer until a person confirms the link (#8221)', async () => {
    const o = await org();
    const { partyId } = await execute<{ partyId: string; version: number }>(o, 'kernel.party.create', { kind: 'person', name: 'Khách Bị Gắn Nhầm' });
    const strangerMail = await insertConversation(o, {
      partyId,
      provider: 'email',
      kind: 'email',
      externalUserId: 'stranger@elsewhere.test',
      linkedBy: 'grant',
      messages: [{ body: 'Gọi cho tôi theo SĐT 0911000111' }],
    });
    const strangerChat = await insertConversation(o, {
      partyId,
      provider: 'whatsapp',
      kind: 'direct',
      externalUserId: '+84900000111',
      linkedBy: 'grant',
      messages: [{ body: 'Xin chào' }],
    });
    expect((await suggest(o, { partyId })).fields).toEqual([]);
    expect((await suggest(o, { partyId, conversationId: strangerMail.conversationId })).fields).toEqual([]);
    // The Dy extraction source reads the same threads: nothing from a grant-linked one, neither its words nor its sender's domain.
    const extract = () => rt.query<ContactProfileExtractSourceOutput>('crm.contact.profile_extract_source', { partyId, conversationId: strangerMail.conversationId }, { actor: asUser(o.owner), orgId: o.orgId });
    expect(await extract()).toMatchObject({ messages: [], verifiedDomains: [] });

    // A person confirms the link on one thread: only that thread becomes a source.
    await adminPool.query("UPDATE ludy_kernel.conversation SET party_linked_by = 'person' WHERE org_id = $1 AND id = $2", [o.orgId, strangerChat.conversationId]);
    const confirmed = await suggest(o, { partyId });
    expect(confirmed.fields.map((f) => [f.field, f.value, f.sourceKind])).toEqual([['phone', '0900000111', 'whatsapp_sender']]);
    await adminPool.query("UPDATE ludy_kernel.conversation SET party_linked_by = 'person' WHERE org_id = $1 AND id = $2", [o.orgId, strangerMail.conversationId]);
    const confirmedSource = await extract();
    expect(confirmedSource.verifiedDomains).toEqual(['elsewhere.test']);
    expect(confirmedSource.messages).toHaveLength(2); // the mail and the WhatsApp thread, both person-linked now
  });

  it('extracts WhatsApp sender & host-scoped confirmed bookings, preserves populated fields on apply, and enforces optimistic version lock', async () => {
    const o = await org();
    const created = await execute<{ partyId: string; version: number }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Trần Thị Khách',
      email: 'kept@client.test',
    });

    await insertConversation(o, {
      partyId: created.partyId,
      provider: 'whatsapp',
      kind: 'direct',
      externalUserId: '84901234567',
      messages: [{ body: 'Email mới của tôi là newer@client.test' }],
    });

    // Booking hosted by o.owner (hidden from o.member by readableBooking, visible to o.owner).
    await insertBooking(o, {
      hostUserId: o.owner,
      partyId: created.partyId,
      status: 'confirmed',
      email: 'booking@client.test',
      phone: '0900000001',
      note: null,
    });
    // Cancelled booking must be ignored.
    await insertBooking(o, {
      hostUserId: o.member,
      partyId: created.partyId,
      status: 'cancelled',
      email: 'cancelled@client.test',
      phone: '0900000003',
      note: null,
    });

    // o.member without direct.read and not host of owner's booking sees no suggestions.
    const asOtherMember = await suggest(o, { partyId: created.partyId }, o.member);
    expect(asOtherMember.fields).toEqual([]);

    // o.dmMember sees WhatsApp sender (higher priority than booking) and email is NOT suggested because party.email is already populated.
    const asDm = await suggest(o, { partyId: created.partyId }, o.dmMember);
    expect(asDm.currentParty.email).toBe('kept@client.test');
    expect(asDm.fields).toEqual([
      expect.objectContaining({ field: 'phone', value: '0901234567', sourceKind: 'whatsapp_sender', tainted: true }),
    ]);

    // 1-click apply via kernel.party.update preserves kept@client.test and enforces optimistic version lock.
    const applied = await execute<{ partyId: string; version: number }>(o, 'kernel.party.update', {
      partyId: asDm.currentParty.id,
      version: asDm.currentParty.version,
      name: asDm.currentParty.name,
      address: asDm.currentParty.address,
      email: asDm.currentParty.email,
      phone: asDm.fields[0]!.value,
      taxCode: asDm.currentParty.taxCode,
    });
    expect(applied.version).toBe(created.version + 1);

    // Re-querying with stale version triggers 409 PARTY_CHANGED.
    await expect(
      execute(o, 'kernel.party.update', {
        partyId: asDm.currentParty.id,
        version: created.version,
        name: asDm.currentParty.name,
        address: asDm.currentParty.address,
        email: asDm.currentParty.email,
        phone: '0912345678',
        taxCode: asDm.currentParty.taxCode,
      }),
    ).rejects.toMatchObject({ code: 'PARTY_CHANGED', status: 409 });

    // Once phone is populated, no suggestions remain.
    const afterApply = await suggest(o, { partyId: created.partyId }, o.owner);
    expect(afterApply.fields).toEqual([]);

    // Confirmed booking extraction end-to-end (email, phone, and note MST) scoped by readableBooking host visibility.
    const bookedCompany = await execute<{ partyId: string; version: number }>(o, 'kernel.party.create', {
      kind: 'organization',
      name: 'Công ty Đặt Lịch',
    });
    await insertBooking(o, {
      hostUserId: o.owner,
      partyId: bookedCompany.partyId,
      status: 'confirmed',
      email: 'booking-only@client.test',
      phone: '0900000004',
      note: 'Xuất VAT MST 0312345670 - https://client.test',
    });
    expect((await suggest(o, { partyId: bookedCompany.partyId }, o.member)).fields).toEqual([]);
    expect((await suggest(o, { partyId: bookedCompany.partyId }, o.owner)).fields.map((f) => [f.field, f.value, f.sourceKind])).toEqual([
      ['email', 'booking-only@client.test', 'booking'],
      ['phone', '0900000004', 'booking'],
      ['taxCode', '0312345670', 'booking'],
      ['website', 'https://client.test', 'booking'],
    ]);

    // Check profile_extract_source RLS, auto_draft=false message omission, and counts-only audit command (#6496).
    const sourceDm = await rt.query<ContactProfileExtractSourceOutput>(
      'crm.contact.profile_extract_source',
      { partyId: created.partyId },
      { actor: asUser(o.dmMember), orgId: o.orgId },
    );
    expect(sourceDm.wordsAllowed).toBe(true);
    expect(sourceDm.messages).toHaveLength(1);
    expect(sourceDm.missing).toEqual({
      phone: false,
      jobTitle: true,
      website: true,
      companyName: true,
    });

    // Ordinary member without direct.read sees no direct messages in profile_extract_source.
    const sourceMember = await rt.query<ContactProfileExtractSourceOutput>(
      'crm.contact.profile_extract_source',
      { partyId: created.partyId },
      { actor: asUser(o.member), orgId: o.orgId },
    );
    expect(sourceMember.messages).toEqual([]);

    // Disabling auto_draft omits message tails cleanly from profile_extract_source.
    await adminPool.query(
      'INSERT INTO ludy_kernel.conversation_setting (org_id, auto_draft) VALUES ($1, false) ON CONFLICT (org_id) DO UPDATE SET auto_draft = false',
      [o.orgId],
    );
    const sourceWordsOff = await rt.query<ContactProfileExtractSourceOutput>(
      'crm.contact.profile_extract_source',
      { partyId: created.partyId },
      { actor: asUser(o.dmMember), orgId: o.orgId },
    );
    expect(sourceWordsOff.wordsAllowed).toBe(false);
    expect(sourceWordsOff.messages).toEqual([]);

    // Viewer refused for profile_extract_source and profile_extract.audit.
    await expect(
      rt.query('crm.contact.profile_extract_source', { partyId: created.partyId }, { actor: asUser(o.viewer), orgId: o.orgId }),
    ).rejects.toMatchObject({ status: 403 });

    const auditPayload: ContactProfileExtractAuditInput = {
      targetPartyId: created.partyId,
      aiState: 'ok',
      messagesCount: 1,
      sourceChars: 42,
      fieldsCount: 1,
      refusedCode: null,
    };
    await expect(execute(o, 'crm.contact.profile_extract.audit', auditPayload, o.viewer)).rejects.toMatchObject({ status: 403 });
    await expect(execute(o, 'crm.contact.profile_extract.audit', auditPayload, o.dmMember)).resolves.toEqual({ ok: true });
    const extractAuditRows = await adminPool.query<{ outcome: string; detail: Record<string, unknown> }>(
      "SELECT outcome, detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.contact.profile_extract.audit' ORDER BY id ASC",
      [o.orgId],
    );
    const okAuditRows = extractAuditRows.rows.filter((r) => r.outcome === 'ok');
    expect(okAuditRows).toHaveLength(1);
    expect(okAuditRows[0]?.detail).toMatchObject({
      targetPartyId: created.partyId,
      aiState: 'ok',
      messagesCount: 1,
      sourceChars: 42,
      fieldsCount: 1,
      refusedCode: null,
    });
    for (const row of extractAuditRows.rows) {
      expect(JSON.stringify(row.detail)).not.toContain('newer@client.test');
    }
  });
});
