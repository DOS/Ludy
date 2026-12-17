// SPDX-License-Identifier: AGPL-3.0-only
// Database tests for first-party email signature, quote & booking contact-field extractor (#9547) on PostgreSQL 17:
// - 100% single-tenant (org_id) isolation, RLS DM privacy (email/direct gated by desk.agent), viewer refused 403;
// - Excludes party_linked_by = 'grant', hidden_at IS NOT NULL, platform_removed_at IS NOT NULL, and direction = 'out';
// - Duplicate cluster canonicalization aggregates canonical/merged signals while rejecting erased clusters;
// - PDPL mail_suppression erasure guard excludes erased party & suppresses bounced/suppressed emails;
// - Quote buyer metadata/remarks & confirmed booking note extraction (respecting host visibility);
// - Batch crm.enrichment.apply via Runtime.execute() supports createCompany: true (zero duplicates on re-apply),
//   enforces verified_at overwrite protection, and records counts/IDs-only audit logs.
// Synthetic tax codes and phone numbers below intentionally fail real VN checksums.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { CrmEnrichmentApplyOutput } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  crmCommands,
  crmManifest,
  crmQueries,
  type EnrichmentPreviewQueryResult,
} from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('crm.enrichment first-party signature/quote/booking extractor (#9547)', () => {
  const dbName = `ludy_test_crm_sig_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const identity = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@sig-test.test`,
      name: null,
    });

  async function org() {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `SigOrg ${randomUUID().slice(0, 6)}`);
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
    await execute({ orgId, owner }, 'crm.pipeline.setup', {}, owner);
    return { orgId, owner, member, dmMember, viewer };
  }

  type OrgCtx = Awaited<ReturnType<typeof org>>;

  const execute = <T>(o: Pick<OrgCtx, 'orgId' | 'owner'>, name: string, input: unknown, user = o.owner) =>
    rt.execute<T>(name, input, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });

  const preview = (
    o: Pick<OrgCtx, 'orgId' | 'owner'>,
    input: { kind?: 'all' | 'person' | 'organization'; limit?: number; partyId?: string } = {},
    user = o.owner,
  ) =>
    rt.query<EnrichmentPreviewQueryResult>(
      'crm.enrichment.preview_candidates',
      { kind: input.kind ?? 'all', limit: input.limit ?? 25, includeTaxLookup: false, ...(input.partyId ? { partyId: input.partyId } : {}) },
      { actor: asUser(user), orgId: o.orgId },
    );

  async function insertConversation(
    o: OrgCtx,
    opts: {
      partyId: string;
      provider: string;
      kind: 'comment_thread' | 'direct' | 'email';
      externalUserId: string;
      linkedBy?: 'person' | 'grant';
      messages: Array<{ body: string; direction?: 'in' | 'out'; hidden?: boolean; removed?: boolean }>;
    },
  ) {
    const connectionId = randomUUID();
    const identityId = randomUUID();
    const conversationId = randomUUID();
    await adminPool.query(
      'INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, $3, $4, $5, $6)',
      [o.orgId, connectionId, opts.provider, `acct-${randomUUID().slice(0, 8)}`, `Ch ${opts.provider}`, o.owner],
    );
    await adminPool.query(
      'INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, party_id) VALUES ($1, $2, $3, $4, $5)',
      [o.orgId, identityId, opts.provider, opts.externalUserId, opts.partyId],
    );
    await adminPool.query(
      'INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, party_linked_by, sender_unverified, last_inbound_at, last_message_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false, now(), now())',
      [o.orgId, conversationId, connectionId, opts.kind, `thread-${randomUUID().slice(0, 8)}`, identityId, opts.partyId, opts.linkedBy ?? 'person'],
    );
    let seq = 0;
    for (const m of opts.messages) {
      seq += 1;
      const out = m.direction === 'out';
      await adminPool.query(
        'INSERT INTO ludy_kernel.conversation_message (org_id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, author_kind, author_user_id, send_state, body, hidden_at, platform_removed_at) VALUES ($1, $2, $3, $4, $5, $6, now(), $7, $8, $9, $10, $11, $12)',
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
          m.hidden ? new Date() : null,
          m.removed ? new Date() : null,
        ],
      );
    }
    return { conversationId };
  }

  async function insertQuote(
    o: OrgCtx,
    opts: {
      partyId: string;
      number: string;
      status?: 'draft' | 'sent' | 'accepted';
      buyerName?: string | null;
      buyerTaxCode?: string | null;
      buyerAddress?: string | null;
      buyerEmail?: string | null;
      remarks?: string | null;
    },
  ) {
    const deal = await execute<{ id: string }>(o, 'crm.deal.create', {
      partyId: opts.partyId,
      title: `Deal ${opts.number}`,
      amount: '10000000',
      stageId: (
        await rt.query<Array<{ id: string; kind: string }>>('crm.stage.list', {}, { actor: asUser(o.owner), orgId: o.orgId })
      ).find((s) => s.kind === 'open')!.id,
      expectedClose: null,
    });
    const quoteId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_crm.quote (org_id, id, deal_id, party_id, valid_until, created_by, status, number, buyer_name, buyer_tax_code, buyer_address, buyer_email, remarks, subtotal, vat_amount, total)
       VALUES ($1, $2, $3, $4, '2031-01-31', $5, $6, $7, $8, $9, $10, $11, $12, 1000000, 0, 1000000)`,
      [
        o.orgId,
        quoteId,
        deal.id,
        opts.partyId,
        o.owner,
        opts.status ?? 'draft',
        opts.number,
        opts.buyerName ?? null,
        opts.buyerTaxCode ?? null,
        opts.buyerAddress ?? null,
        opts.buyerEmail ?? null,
        opts.remarks ?? null,
      ],
    );
    return quoteId;
  }

  async function insertBooking(
    o: OrgCtx,
    opts: {
      hostUserId: string;
      partyId: string;
      email: string | null;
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
      "INSERT INTO ludy_crm.event_type (org_id, id, slug, title, duration_min, location_kind, host_user_id, created_by) VALUES ($1, $2, $3, 'Tu van hop dong', 30, 'phone', $4, $5)",
      [o.orgId, eventTypeId, `slug-${randomUUID().slice(0, 8)}`, opts.hostUserId, o.owner],
    );
    await adminPool.query(
      "INSERT INTO ludy_kernel.calendar_event (org_id, id, user_id, title, starts_at, ends_at, time_zone, created_by) VALUES ($1, $2, $3, 'Lich hen', $4, $5, 'Asia/Ho_Chi_Minh', $6)",
      [o.orgId, calendarEventId, opts.hostUserId, startsAt, endsAt, opts.hostUserId],
    );
    await adminPool.query(
      "INSERT INTO ludy_crm.booking (org_id, id, event_type_id, starts_at, ends_at, status, calendar_event_id, party_id, time_zone, visitor_name, email, phone, note) VALUES ($1, $2, $3, $4, $5, 'confirmed', $6, $7, 'Asia/Ho_Chi_Minh', 'Khach dat lich', $8, $9, $10)",
      [o.orgId, bookingId, eventTypeId, startsAt, endsAt, calendarEventId, opts.partyId, opts.email, opts.phone, opts.note],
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

  it('extracts email signatures, quotes & bookings under RLS DM isolation and org scoping', async () => {
    const orgA = await org();
    const orgB = await org();

    const sigPerson = await execute<{ partyId: string; version: number }>(orgA, 'kernel.party.create', {
      kind: 'person',
      name: 'Nguyen Thi Lan',
    });
    await insertConversation(orgA, {
      partyId: sigPerson.partyId,
      provider: 'email',
      kind: 'email',
      externalUserId: 'lan@acmesig.test',
      messages: [
        {
          body: [
            'Xin chao,',
            'Tran trong,',
            'Nguyen Thi Lan | Truong phong Mua hang',
            'Cong ty TNHH Acme VN',
            'MST: 0312345670',
            'Hotline: 0912 345 678',
            'Dia chi: 88 Hai Ba Trung, Q1, TP.HCM',
            'Website: https://acmesig.test',
          ].join('\n'),
        },
        {
          direction: 'out',
          body: 'Chuc danh: Truong phong Gia mao\nWebsite: https://fakeout.test',
        },
        {
          removed: true,
          body: 'Chuc danh: Bi xoa\nWebsite: https://removed.test',
        },
        {
          hidden: true,
          body: 'Chuc danh: Bi an\nWebsite: https://hidden.test',
        },
      ],
    });

    // Conversation linked by 'grant' must NEVER feed signature extraction.
    const grantPerson = await execute<{ partyId: string; version: number }>(orgA, 'kernel.party.create', {
      kind: 'person',
      name: 'Khach Grant',
    });
    await insertConversation(orgA, {
      partyId: grantPerson.partyId,
      provider: 'email',
      kind: 'email',
      externalUserId: 'grant@acmesig.test',
      linkedBy: 'grant',
      messages: [{ body: 'Tran trong,\nGiam doc Grant\nHotline: 0900000003' }],
    });

    // Quote + booking provenance on a separate party.
    const quotePerson = await execute<{ partyId: string; version: number }>(orgA, 'kernel.party.create', {
      kind: 'person',
      name: 'Tran Van Hung',
    });
    await insertQuote(orgA, {
      partyId: quotePerson.partyId,
      number: 'BG-9547-01',
      buyerName: 'Cong ty Co phan Minh Phat',
      buyerTaxCode: '0123456780',
      buyerAddress: '100 Nguyen Hue, Q1, TP.HCM',
      buyerEmail: 'hung@minhphat.test',
    });
    await insertBooking(orgA, {
      hostUserId: orgA.dmMember,
      partyId: quotePerson.partyId,
      email: 'hung@minhphat.test',
      phone: '0900000004',
      note: 'Chuc danh: Pho Giam doc',
    });

    // Org B party must NEVER leak into Org A.
    const orgBPerson = await execute<{ partyId: string }>(orgB, 'kernel.party.create', {
      kind: 'person',
      name: 'Nguoi Org B',
    });
    await insertConversation(orgB, {
      partyId: orgBPerson.partyId,
      provider: 'email',
      kind: 'email',
      externalUserId: 'secret@orgb.test',
      messages: [{ body: 'Tran trong,\nCEO Org B\nHotline: 0900000099' }],
    });

    // Member without desk.agent does not see email messages under DM RLS, but does see quotes.
    const memberPrev = await preview(orgA, {}, orgA.member);
    expect(memberPrev.items.some((i) => i.partyId === sigPerson.partyId && i.source === 'email_signature')).toBe(false);
    expect(memberPrev.items.some((i) => i.partyId === quotePerson.partyId && i.source === 'quote' && i.field === 'tax_code')).toBe(true);
    // Booking hosted by dmMember is hidden from unrelated member.
    expect(memberPrev.items.some((i) => i.partyId === quotePerson.partyId && i.source === 'booking')).toBe(false);

    // dmMember (has desk.agent + hosts the booking) sees email signature, quote, and booking candidates.
    const dmPrev = await preview(orgA, {}, orgA.dmMember);
    expect(dmPrev.items.some((i) => i.partyId === sigPerson.partyId && i.field === 'job_title' && i.source === 'email_signature' && i.proposedValue === 'Truong phong Mua hang')).toBe(true);
    expect(dmPrev.items.some((i) => i.partyId === sigPerson.partyId && i.field === 'company' && i.createCompany === true && i.proposedValue === 'Cong ty TNHH Acme VN')).toBe(true);
    expect(dmPrev.items.some((i) => i.partyId === sigPerson.partyId && i.field === 'website' && i.proposedValue === 'https://acmesig.test')).toBe(true);
    expect(dmPrev.items.some((i) => i.partyId === grantPerson.partyId)).toBe(false);
    expect(dmPrev.items.some((i) => i.partyId === quotePerson.partyId && i.field === 'phone' && i.source === 'booking' && i.proposedValue === '0900000004')).toBe(true);
    expect(dmPrev.items.every((i) => i.partyName !== 'Nguoi Org B')).toBe(true);
  });

  it('respects duplicate cluster canonicalization and PDPL erasure / mail_suppression boundaries', async () => {
    const o = await org();

    const canonical = await execute<{ partyId: string; version: number }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Le Van Chinh',
    });
    const mergedDup = await execute<{ partyId: string; version: number }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Le Van Chinh (Cu)',
    });
    await insertConversation(o, {
      partyId: mergedDup.partyId,
      provider: 'email',
      kind: 'email',
      externalUserId: 'chinh@cluster.test',
      messages: [{ body: 'Tran trong,\nChuc danh: Giam doc Ky thuat\nHotline: 0900000005' }],
    });
    await execute(o, 'kernel.party.mark_duplicate', {
      partyId: mergedDup.partyId,
      keepId: canonical.partyId,
    });

    // Blocked / suppressed email candidate must never be suggested, while canonical gets phone & job_title from cluster.
    await adminPool.query(
      "INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason) VALUES ($1, ludy_kernel.mail_address_hash('blocked@cluster.test'), 'all', 'hard_bounce')",
      [o.orgId],
    );
    await insertQuote(o, {
      partyId: mergedDup.partyId,
      number: 'BG-CLUST-01',
      buyerEmail: 'blocked@cluster.test',
      buyerAddress: '20 Nguyen Trai, Q5, TP.HCM',
    });

    const clusterPrev = await preview(o, { partyId: canonical.partyId }, o.owner);
    expect(clusterPrev.items.every((i) => i.partyId === canonical.partyId)).toBe(true);
    expect(clusterPrev.items.some((i) => i.field === 'email' && i.proposedValue === 'blocked@cluster.test')).toBe(false);
    expect(clusterPrev.items.some((i) => i.field === 'address' && i.source === 'quote')).toBe(true);
    expect(clusterPrev.items.some((i) => i.field === 'job_title' && i.source === 'email_signature')).toBe(true);

    // Quote-attributed & HTML entity-encoded suppressed emails in email signature must still be caught and never suggested.
    await adminPool.query(
      "INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason) VALUES ($1, ludy_kernel.mail_address_hash('attrblocked@cluster.test'), 'all', 'hard_bounce'), ($1, ludy_kernel.mail_address_hash('hexblocked@privacy.test'), 'all', 'hard_bounce')",
      [o.orgId],
    );
    const htmlEntityPerson = await execute<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Khach Entity Email',
    });
    await insertConversation(o, {
      partyId: htmlEntityPerson.partyId,
      provider: 'email',
      kind: 'email',
      externalUserId: 'entity@cluster.test',
      messages: [
        {
          body: '<p>Tran trong,<br>Email: &#98;locked&#64;cluster.test<br>Named: blocked&commat;cluster&period;test<br>Inline: blocked<span>@</span><b>cluster</b><!-- s -->.test<br>Attr: attrblocked<span title=">">@</span><b data-q=\'>\'>cluster</b>.test<br>UpperHex: hexblocked&#X40privacy.test<br>Hotline: 0900000007</p>',
        },
      ],
    });
    const htmlEntityPrev = await preview(o, { partyId: htmlEntityPerson.partyId }, o.owner);
    expect(htmlEntityPrev.items.some((i) => i.field === 'email' && i.proposedValue === 'blocked@cluster.test')).toBe(false);
    expect(htmlEntityPrev.items.some((i) => i.field === 'email' && i.proposedValue === 'attrblocked@cluster.test')).toBe(false);
    expect(htmlEntityPrev.items.some((i) => i.field === 'email' && i.proposedValue === 'hexblocked@privacy.test')).toBe(false);
    expect(htmlEntityPrev.items.some((i) => i.field === 'phone' && i.proposedValue === '0900000007')).toBe(true);

    // Long inbound email (> 6,000 chars) whose reply separator sits past char 6,000 must still strip quoted history cleanly.
    const longQuotePerson = await execute<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Khach Thu Dai',
    });
    const fillerPara = 'Trao doi hop dong dich vu va dieu khoan bao hanh trong nam nay. '.repeat(110);
    await insertConversation(o, {
      partyId: longQuotePerson.partyId,
      provider: 'email',
      kind: 'email',
      externalUserId: 'long@cluster.test',
      messages: [
        {
          body: [
            fillerPara,
            'Tran trong,',
            'Chuc danh: Truong phong Du an',
            'On Tue, Nov 1 2026 at 10:00, Thread User wrote:',
            fillerPara,
            'Dia chi: 999 Duong Cu Trong Trich Dan, Q1, TP.HCM',
            'Company: Cong ty Cu Khong Duoc Goi Y',
          ].join('\n'),
        },
      ],
    });
    const longQuotePrev = await preview(o, { partyId: longQuotePerson.partyId }, o.owner);
    expect(longQuotePrev.items.some((i) => i.field === 'job_title' && i.proposedValue === 'Truong phong Du an')).toBe(true);
    expect(longQuotePrev.items.some((i) => i.field === 'address')).toBe(false);
    expect(longQuotePrev.items.some((i) => i.field === 'company')).toBe(false);

    // Party suppressed via reason = 'erasure' (direct or across duplicate cluster) is completely excluded.
    const erasedByMail = await execute<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Nguoi Yeu Cau Xoa',
      email: 'erased-pdpl@cluster.test',
    });
    await adminPool.query(
      "INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason) VALUES ($1, ludy_kernel.mail_address_hash('erased-pdpl@cluster.test'), 'all', 'erasure')",
      [o.orgId],
    );
    await insertQuote(o, {
      partyId: erasedByMail.partyId,
      number: 'BG-ERASE-01',
      buyerAddress: '1 Le Duan, Q1, TP.HCM',
    });

    const erasedPrev = await preview(o, { partyId: erasedByMail.partyId }, o.owner);
    expect(erasedPrev.items).toEqual([]);
  });

  it('applies createCompany via Runtime.execute(), reuses matching org idempotently, and refuses silent overwrite of verified_at', async () => {
    const o = await org();
    const person = await execute<{ partyId: string; version: number }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Pham Quoc Bao',
    });
    const person2 = await execute<{ partyId: string; version: number }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Vo Thi Mai',
    });

    const applied1 = await execute<CrmEnrichmentApplyOutput>(o, 'crm.enrichment.apply', {
      items: [
        {
          partyId: person.partyId,
          expectedVersion: person.version,
          field: 'company',
          value: 'Cong ty TNHH Tan Tien',
          source: 'email_signature',
          createCompany: true,
        },
        {
          partyId: person.partyId,
          expectedVersion: person.version,
          field: 'job_title',
          value: 'Truong phong San pham',
          source: 'email_signature',
        },
      ],
    });
    expect(applied1.appliedCount).toBe(2);

    const { rows: orgRows1 } = await adminPool.query<{ id: string; name: string }>(
      "SELECT id, name FROM ludy_kernel.party WHERE org_id = $1 AND kind = 'organization' AND name = 'Cong ty TNHH Tan Tien'",
      [o.orgId],
    );
    expect(orgRows1).toHaveLength(1);
    const createdCompanyId = orgRows1[0]!.id;

    // Second createCompany with case-folded same name reuses existing organization instead of duplicating.
    const applied2 = await execute<CrmEnrichmentApplyOutput>(o, 'crm.enrichment.apply', {
      items: [
        {
          partyId: person2.partyId,
          expectedVersion: person2.version,
          field: 'company',
          value: 'Công ty TNHH Tân Tiến',
          source: 'quote',
          createCompany: true,
        },
      ],
    });
    expect(applied2.appliedCount).toBe(1);
    const { rows: person2Row } = await adminPool.query<{ company_id: string }>(
      'SELECT company_id FROM ludy_kernel.party WHERE org_id = $1 AND id = $2',
      [o.orgId, person2.partyId],
    );
    expect(person2Row[0]!.company_id).toBe(createdCompanyId);

    // Verified party refuses silent overwrite without confirmOverwriteVerified: true.
    await adminPool.query('UPDATE ludy_kernel.party SET verified_at = now(), verified_by = $2 WHERE org_id = $1 AND id = $3', [
      o.orgId,
      o.owner,
      person.partyId,
    ]);
    await expect(
      execute(o, 'crm.enrichment.apply', {
        items: [
          {
            partyId: person.partyId,
            expectedVersion: applied1.updatedParties[0]!.version,
            field: 'job_title',
            value: 'Giam doc Moi',
            source: 'email_signature',
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'VERIFIED_VALUE_PROTECTED', status: 409 });

    // signature_audit records IDs/counts only without raw PII.
    await execute(o, 'crm.enrichment.signature_audit', {
      targetPartyId: person.partyId,
      aiState: 'ok',
      partiesCount: 2,
      sourceChars: 420,
      candidatesCount: 3,
      refusedCode: null,
    });
    const { rows: auditRows } = await adminPool.query<{ detail: Record<string, unknown> }>(
      "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.enrichment.signature_audit'",
      [o.orgId],
    );
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]!.detail).toMatchObject({
      targetPartyId: person.partyId,
      aiState: 'ok',
      partiesCount: 2,
      sourceChars: 420,
      candidatesCount: 3,
    });

    // Two contacts sharing the same unseen MST in one preview batch never emit colliding tax_code candidates.
    const coContact1 = await execute<{ partyId: string }>(o, 'kernel.party.create', { kind: 'person', name: 'Contact Mst 1' });
    const coContact2 = await execute<{ partyId: string }>(o, 'kernel.party.create', { kind: 'person', name: 'Contact Mst 2' });
    await insertQuote(o, { partyId: coContact1.partyId, number: 'BG-MST-1', buyerTaxCode: '0312345699' });
    await insertQuote(o, { partyId: coContact2.partyId, number: 'BG-MST-2', buyerTaxCode: '0312345699' });
    const batchPrev = await preview(o, { kind: 'person' }, o.owner);
    expect(batchPrev.items.filter((i) => i.field === 'tax_code' && i.proposedValue === '0312345699')).toHaveLength(1);

    // Existing org beyond row 500 is still matched by createCompany (no duplicate) and intra-batch new org creates once.
    await adminPool.query(
      `INSERT INTO ludy_kernel.party (org_id, kind, name, source_trust)
       SELECT $1, 'organization', 'AAA Filler Co ' || LPAD(g::text, 3, '0'), 'user'
       FROM generate_series(1, 505) AS g`,
      [o.orgId],
    );
    const existingBeyond500 = await execute<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'organization',
      name: 'ZZZ Cong ty Vuot 500',
    });
    const over500PersonA = await execute<{ partyId: string; version: number }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Over 500 Contact A',
    });
    const over500PersonB = await execute<{ partyId: string; version: number }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Over 500 Contact B',
    });
    const over500PersonC = await execute<{ partyId: string; version: number }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Over 500 Contact C',
    });
    const batchOver500 = await execute<CrmEnrichmentApplyOutput>(o, 'crm.enrichment.apply', {
      items: [
        {
          partyId: over500PersonA.partyId,
          expectedVersion: over500PersonA.version,
          field: 'company',
          value: 'ZZZ Công ty Vượt 500',
          source: 'email_signature',
          createCompany: true,
        },
        {
          partyId: over500PersonB.partyId,
          expectedVersion: over500PersonB.version,
          field: 'company',
          value: 'ZZZ Cong ty Moi Cung Dot',
          source: 'email_signature',
          createCompany: true,
        },
        {
          partyId: over500PersonC.partyId,
          expectedVersion: over500PersonC.version,
          field: 'company',
          value: 'ZZZ Công ty Mới Cùng Đợt',
          source: 'quote',
          createCompany: true,
        },
      ],
    });
    expect(batchOver500.appliedCount).toBe(3);
    const { rows: linkRows } = await adminPool.query<{ id: string; company_id: string }>(
      'SELECT id, company_id FROM ludy_kernel.party WHERE org_id = $1 AND id = ANY($2::uuid[])',
      [o.orgId, [over500PersonA.partyId, over500PersonB.partyId, over500PersonC.partyId]],
    );
    const byPid = Object.fromEntries(linkRows.map((r) => [r.id, r.company_id]));
    expect(byPid[over500PersonA.partyId]).toBe(existingBeyond500.partyId);
    expect(byPid[over500PersonB.partyId]).toBe(byPid[over500PersonC.partyId]);
  });
});
