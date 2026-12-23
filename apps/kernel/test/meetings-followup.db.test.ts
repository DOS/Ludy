// SPDX-License-Identifier: AGPL-3.0-only
// The follow-up email after a meeting (L3, #2590, ADR-0047) on PostgreSQL 17: the recorder's draft from the published summary, and the send that queues one mail per
// recipient. The send checks every text the same way whatever its origin, flags an address outside the meeting until the recorder ticks it, asks a tick to send again, refuses
// a draft the published result has moved past, caps the sends per meeting per day, runs once per idempotency key, and audits counts and ids only.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { FOLLOWUP_ADDRESSES_PER_MEMBER_PER_DAY, FOLLOWUP_RECIPIENTS_MAX, FOLLOWUP_SENDS_PER_MEETING_PER_DAY, type FollowupDraft, type FollowupSent, type TranslationSource } from '@ludy/kernel-contract';
import { Runtime, sha256Hex } from '@ludy/kernel-runtime';
import { emailQueries } from '@ludy/mod-email';
import { meetingsCommands, meetingsQueries, setSummaryEnabled } from '@ludy/mod-meetings';
import { renderFollowupMail } from '../src/followup-mail.ts';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('the follow-up email of a meeting (#2590)', () => {
  const dbName = `ludy_test_followup_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let runtime: Runtime;
  let orgId = '';
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const exec = <O = unknown>(who: string, name: string, input: unknown, idempotencyKey?: string) => runtime.execute<O>(name, input, { actor: asUser(who), orgId, ...(idempotencyKey ? { idempotencyKey } : {}) });
  const query = <O = unknown>(who: string, name: string, input: unknown) => runtime.query<O>(name, input, { actor: asUser(who), orgId });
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
  const sqlAdmin = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params));

  // A meeting recorded by `recorder`, shared with `readers`, with a published summary, one decision and one action item.
  async function seedPublished(readers: string[], summary = 'Chốt báo giá tuần này.'): Promise<string> {
    const meetingId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, 'Họp tuần', 'vi', now(), now() + interval '30 minutes', 1800, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
      [orgId, meetingId, users.recorder],
    );
    for (const reader of readers) await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), meetingId, users[reader]]);
    await publish(meetingId, summary);
    return meetingId;
  }
  async function publish(meetingId: string, summary: string): Promise<void> {
    await exec('recorder', 'meetings.summary.save', { meetingId, summary, decisions: ['Giữ giá cũ'] });
    await exec('recorder', 'meetings.action_item.create', { meetingId, title: 'Gửi báo giá cho khách', who: 'An', whoUserId: users.attendee, when: 'thứ sáu', whenDate: '2026-11-13', transcriptSeconds: 120 });
    await exec('recorder', 'meetings.result.publish', { meetingId, confirmed: true });
  }
  const WORDS = { greeting: 'Xin chào,', lead: 'Cảm ơn mọi người đã dành thời gian cho cuộc họp.', closing: 'Nếu có gì chưa đúng, mọi người báo lại giúp. Cảm ơn.' };
  const send = async (meetingId: string, over: Record<string, unknown> = {}, who = 'recorder', key: string = randomUUID()) => {
    const draft = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId });
    return exec<FollowupSent>(
      who,
      'meetings.followup.send',
      { meetingId, factsKey: draft.factsKey, subject: 'Tóm tắt cuộc họp', ...WORDS, recipients: ['attendee@followup.test'], confirmedOutsiders: [], confirmRepeat: false, fromVy: false, reviewed: false, ...over },
      key,
    );
  };
  // What the send writes into the mail's merge data about the items it carried (#7191, #7508): the id of each published item and a 32 character fingerprint of its words (title, who, when as stored), which a later reply
  // is judged against. Pinned here for both styles of mail, with the formula written out once so a change of it is seen (the replies test copies it to seed a sent mail).
  async function expectStampOf(meetingId: string, payload: unknown): Promise<void> {
    const items = (
      await sqlAdmin<{ id: string; title: string; who_drafted: string | null; when_drafted: string | null }>(
        "SELECT id, title, who_drafted, when_drafted FROM ludy_meetings.action_item WHERE org_id = $1 AND meeting_id = $2 AND stage = 'published' ORDER BY id",
        [orgId, meetingId],
      )
    ).rows;
    expect(items.length).toBeGreaterThan(0);
    const stamp = (payload as { stamp?: Array<{ id: string; fp: string }> }).stamp;
    expect(stamp).toBeDefined();
    expect([...(stamp ?? [])].sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      items.map((i) => ({ id: i.id, fp: sha256Hex(JSON.stringify([i.title, i.who_drafted ?? '', i.when_drafted ?? ''])).slice(0, 32) })),
    );
  }
  const mails = (meetingId: string) =>
    sqlAdmin<{ to_address: string; status: string; source: string; source_id: string; template_key: string; payload: Record<string, unknown> }>(
      "SELECT to_address, status, source, source_id, template_key, payload FROM ludy_kernel.mail_message WHERE org_id = $1 AND source_id = $2 AND source = 'meetings.followup' ORDER BY created_at, to_address, id",
      [orgId, meetingId],
    ).then((r) => r.rows);

  // A test of its own: a fresh org (its own owner, the recorder, the attendee and `other` as members), so what it adds (members, a sender domain, a linked contact) never reaches another test (#12169).
  async function inOwnOrg<T>(fn: () => Promise<T>): Promise<T> {
    const saved = orgId;
    try {
      const subject = `owner-${randomUUID()}`;
      users[subject] = await upsertIdentity(createDb(pool), { issuer: 'followup', subject, email: `${subject}@followup.test`, name: null });
      orgId = (await createOrg(runtime, asUser(subject), 'Công ty Riêng')).orgId;
      await sqlAdmin("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member')", [orgId, users.recorder, users.attendee, users.other]);
      return await fn();
    } finally {
      orgId = saved;
    }
  }
  // A member of the current org with an address of their own and a role, who reads the meeting.
  async function addReader(meetingId: string, key: string, email: string, role: 'owner' | 'admin' | 'member' | 'viewer'): Promise<void> {
    users[key] = await upsertIdentity(createDb(pool), { issuer: 'followup', subject: key, email, name: null });
    await sqlAdmin('INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, users[key], role]);
    await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), meetingId, users[key]]);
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
    const url = new URL(adminUrl);
    url.username = 'ludy_app';
    url.password = 'test-app-pw';
    pool = createPool({ connectionString: url.toString(), max: 4 });
    runtime = new Runtime(createDb(pool), { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...meetingsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries, ...emailQueries],
    });
    for (const key of ['owner', 'recorder', 'attendee', 'other']) {
      users[key] = await upsertIdentity(createDb(pool), { issuer: 'followup', subject: key, email: `${key}@followup.test`, name: null });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Tiên Phong')).orgId;
    await sqlAdmin("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member')", [orgId, users.recorder, users.attendee, users.other]);
  }, 300_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('drafts from the published summary for the recorder only, with the fixed words and the people who took part', async () => {
    const meetingId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, 'Họp chưa chia sẻ', 'vi', now(), $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
      [orgId, meetingId, users.recorder],
    );
    // Nothing is published yet: no draft of a mail from words nobody read.
    expect(await refuses(query('recorder', 'meetings.followup.draft', { meetingId }))).toBe('NO_PUBLISHED_SUMMARY');
    const m = await seedPublished(['attendee']);
    const partyId = (await sqlAdmin<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind, email) VALUES ($1, 'Công ty Khách', 'organization', 'Khach@KhachHang.test') RETURNING id", [orgId])).rows[0]!.id;
    await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'party', targetId: partyId });
    const draft = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m });
    expect(draft).toMatchObject({ meetingId: m, lang: 'vi', org: 'Công ty Tiên Phong', sendsLeft: FOLLOWUP_SENDS_PER_MEETING_PER_DAY });
    expect(draft.facts).toEqual({ summary: 'Chốt báo giá tuần này.', decisions: ['Giữ giá cũ'], items: [{ title: 'Gửi báo giá cho khách', who: 'An', when: 'thứ sáu' }] });
    expect(draft.words.greeting).toBe('Xin chào,');
    expect(draft.recipients.map((r) => [r.kind, r.email, r.alreadySent])).toEqual([
      ['attendee', 'attendee@followup.test', false],
      ['party', 'khach@khachhang.test', false],
    ]);
    // Nobody but the recorder reads a draft of the follow-up.
    expect(await refuses(query('attendee', 'meetings.followup.draft', { meetingId: m }))).toBe('FORBIDDEN');
    expect(await refuses(query('other', 'meetings.followup.draft', { meetingId: m }))).toBe('MEETING_NOT_FOUND');
  });

  // #7449: a meeting past its text date is gone for everyone (openMeeting), though the nightly purge may not have run yet: the recorder can neither draft, send nor start Vy's note on it.
  it('refuses the draft, the send and the Vy note of a meeting whose text period has ended, and queues no mail', async () => {
    const m = await seedPublished(['attendee']);
    const draft = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m });
    await sqlAdmin(`UPDATE ludy_meetings.meeting SET text_retention_date = (timezone('Asia/Ho_Chi_Minh', now()))::date WHERE id = $1`, [m]);
    expect(await refuses(query('recorder', 'meetings.followup.draft', { meetingId: m }))).toBe('MEETING_NOT_FOUND');
    expect(
      await refuses(
        exec(
          'recorder',
          'meetings.followup.send',
          { meetingId: m, factsKey: draft.factsKey, subject: 'Tóm tắt cuộc họp', ...WORDS, recipients: ['attendee@followup.test'], confirmedOutsiders: [], confirmRepeat: false, fromVy: false, reviewed: false },
          randomUUID(),
        ),
      ),
    ).toBe('MEETING_NOT_FOUND');
    // Vy's note: the switch is on for this check, so the refusal is the meeting's and not "Vy is off". It comes before any run starts.
    setSummaryEnabled(true);
    try {
      expect(await refuses(exec('recorder', 'meetings.followup.note_start', { meetingId: m }))).toBe('MEETING_NOT_FOUND');
    } finally {
      setSummaryEnabled(false);
    }
    expect(await mails(m)).toEqual([]);
  });

  it('queues one mail per recipient from the published facts, audits counts only, and stores nothing before the click', async () => {
    const m = await seedPublished(['attendee']);
    expect(await mails(m)).toEqual([]);
    const sent = await send(m, { recipients: ['attendee@followup.test', 'ATTENDEE@followup.test '] });
    expect(sent).toMatchObject({ meetingId: m, queued: 1, suppressed: 0 });
    const rows = await mails(m);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ to_address: 'attendee@followup.test', status: 'queued', source: 'meetings.followup', source_id: m, template_key: 'meetings.followup' });
    expect(rows[0]?.payload).toMatchObject({ lang: 'vi', batch: sent.batchId, facts: { summary: 'Chốt báo giá tuần này.' } });
    await expectStampOf(m, rows[0]?.payload);
    const audit = await sqlAdmin<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.followup.send' AND detail ->> 'meetingId' = $2", [orgId, m]);
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]?.detail).toMatchObject({ meetingId: m, batchId: sent.batchId, recipientCount: 1, queued: 1, suppressed: 0 });
    // No address and no word of the mail in the audit row.
    const text = JSON.stringify(audit.rows[0]?.detail);
    expect(text).not.toContain('followup.test');
    expect(text).not.toContain('Cảm ơn');
    expect(text).not.toContain('báo giá');
    // Only the recorder sends.
    expect(await refuses(send(m, {}, 'attendee'))).toBe('FORBIDDEN');
    expect(await refuses(send(m, {}, 'other'))).toBe('MEETING_NOT_FOUND');
  });

  it('checks every text the same way whatever its origin: a figure, a link, an empty or a too long text is refused, and a text from Vy needs the recorder\'s tick', async () => {
    const m = await seedPublished(['attendee']);
    const bad = async (over: Record<string, unknown>) => refuses(send(m, over));
    expect(await bad({ lead: 'Bạn thanh toán 5.000.000 đồng nhé.' })).toBe('FOLLOWUP_TEXT_INVALID');
    expect(await bad({ closing: 'Hãy trả lời trong hai mươi ngày.' })).toBe('FOLLOWUP_TEXT_INVALID');
    expect(await bad({ lead: 'Xem thêm tại https://example.test/abc' })).toBe('FOLLOWUP_TEXT_INVALID');
    expect(await bad({ greeting: 'Gửi mail về a@b.test' })).toBe('FOLLOWUP_TEXT_INVALID');
    expect(await bad({ greeting: '   ' })).toBe('FOLLOWUP_TEXT_INVALID');
    expect(await bad({ lead: 'Cảm ơn bạn. '.repeat(100) })).toBe('FOLLOWUP_TEXT_INVALID');
    expect(await bad({ subject: 'Xem www.evil.test' })).toBe('FOLLOWUP_TEXT_INVALID');
    // Said to be Vy's, the same checks apply, and the tick is required first.
    expect(await bad({ fromVy: true, reviewed: false })).toBe('FOLLOWUP_NOT_REVIEWED');
    expect(await bad({ fromVy: true, reviewed: true, lead: 'Thanh toán 100 đồng.' })).toBe('FOLLOWUP_TEXT_INVALID');
    expect(await mails(m)).toEqual([]);
    expect(await send(m, { fromVy: true, reviewed: true })).toMatchObject({ queued: 1 });
    // The audit keeps what the client said as a claim, never as the text's provenance (#5928): the server cannot know where a text came from.
    const audit = await sqlAdmin<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.followup.send' AND detail ->> 'meetingId' = $2", [orgId, m]);
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]?.detail).toMatchObject({ fromVyClaimed: true, reviewedClaimed: true });
    expect(audit.rows[0]?.detail).not.toHaveProperty('fromVy');
  });

  it('flags an address outside the meeting until the recorder ticks it, one address at a time', async () => {
    const m = await seedPublished(['attendee']);
    expect(await refuses(send(m, { recipients: ['attendee@followup.test', 'ngoai@ngoai.test'] }))).toBe('RECIPIENT_NOT_CONFIRMED');
    // A tick on another address does not cover this one.
    expect(await refuses(send(m, { recipients: ['ngoai@ngoai.test'], confirmedOutsiders: ['khac@ngoai.test'] }))).toBe('RECIPIENT_NOT_CONFIRMED');
    expect(await refuses(send(m, { recipients: ['không phải thư'] }))).toBe('RECIPIENT_INVALID');
    expect(await mails(m)).toEqual([]);
    // The refusal row (the first of its code for this recorder, so the tally always writes it) carries the count of unticked outsiders (options.audit), never an address.
    const refused = await sqlAdmin<{ detail: Record<string, unknown> }>(
      "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.followup.send' AND outcome = 'failed' AND detail ->> 'code' = 'RECIPIENT_NOT_CONFIRMED' ORDER BY occurred_at",
      [orgId],
    );
    expect(refused.rows.length, `refusal rows: ${JSON.stringify(refused.rows)}`).toBeGreaterThan(0);
    expect(refused.rows[0]?.detail).toMatchObject({ outsiders: expect.any(Number) });
    expect(Number(refused.rows[0]?.detail.outsiders)).toBeGreaterThan(0);
    expect(JSON.stringify(refused.rows[0]?.detail)).not.toContain('ngoai@ngoai.test');
    expect(await send(m, { recipients: ['attendee@followup.test', 'ngoai@ngoai.test'], confirmedOutsiders: ['Ngoai@ngoai.test'] })).toMatchObject({ queued: 2 });
    const audit = await sqlAdmin<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.followup.send' AND detail ->> 'meetingId' = $2", [orgId, m]);
    expect(audit.rows[0]?.detail).toMatchObject({ recipientCount: 2, outsiders: 1 });
  });

  it('flags a recipient on a domain outside the org: a linked contact is labelled and needs no tick, a reader on free mail and a typed address do (#12169)', () =>
    inOwnOrg(async () => {
      const m = await seedPublished(['attendee']);
      const FREE_MAIL = ['lan.free', 'gmail.com'].join('@');
      const partyId = (await sqlAdmin<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind, email) VALUES ($1, 'Khách Ngoài Miền', 'organization', 'Khach+Biz@Ngoai-Mien.test') RETURNING id", [orgId])).rows[0]!.id;
      await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'party', targetId: partyId });
      // A member on free mail: a reader of this meeting, but their domain is no own domain of the org.
      await addReader(m, 'freemail', FREE_MAIL, 'member');

      const draft = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m });
      // The own domains are the members' domains, free mail left out; domains only, never an address.
      expect(draft.internalDomains).toEqual(['followup.test']);
      // Every recipient on a domain outside the org carries the label, the linked contact too.
      expect(Object.fromEntries(draft.recipients.map((r) => [r.email, [r.kind, r.external]]))).toEqual({
        'attendee@followup.test': ['attendee', false],
        [FREE_MAIL]: ['attendee', true],
        'khach+biz@ngoai-mien.test': ['party', true],
      });
      // No change for a reader on the org's domain: no tick.
      expect(await send(m, { recipients: ['attendee@followup.test'] })).toMatchObject({ queued: 1 });
      // The free-mail reader and a typed address outside the org are refused until each is ticked, whatever the client sent; a tick on another address does not cover them.
      expect(await refuses(send(m, { recipients: [FREE_MAIL] }))).toBe('RECIPIENT_NOT_CONFIRMED');
      expect(await refuses(send(m, { recipients: ['typed@ngoai-khac.test'] }))).toBe('RECIPIENT_NOT_CONFIRMED');
      expect(await refuses(send(m, { recipients: [FREE_MAIL, 'typed@ngoai-khac.test'], confirmedOutsiders: [FREE_MAIL] }))).toBe('RECIPIENT_NOT_CONFIRMED');
      expect(await refuses(send(m, { recipients: [FREE_MAIL], confirmedOutsiders: ['typed@ngoai-khac.test'] }))).toBe('RECIPIENT_NOT_CONFIRMED');
      expect((await mails(m)).map((r) => r.to_address)).toEqual(['attendee@followup.test']);
      // The linked contact on another domain goes out with no tick.
      expect(await send(m, { recipients: ['khach+biz@ngoai-mien.test'] })).toMatchObject({ queued: 1 });
      expect(await send(m, { recipients: [FREE_MAIL, 'typed@ngoai-khac.test'], confirmedOutsiders: [FREE_MAIL, 'Typed@Ngoai-Khac.test'] })).toMatchObject({ queued: 2 });
      expect((await mails(m)).map((r) => r.to_address).sort()).toEqual(['attendee@followup.test', 'khach+biz@ngoai-mien.test', 'typed@ngoai-khac.test', FREE_MAIL].sort());
    }));

  it('counts only the domains of members who are not viewers as the org\'s own: a viewer reader on another domain needs the tick, a member on the org\'s domain needs none (#12169)', () =>
    inOwnOrg(async () => {
      const m = await seedPublished(['attendee']);
      const AGENCY = 'contractor@agency.test';
      await addReader(m, 'agency', AGENCY, 'viewer');
      // Another member added with the full member role on a domain of its own: that is the org's own choice, so the domain is the org's.
      await addReader(m, 'partner', 'pm@partner-co.test', 'member');
      const draft = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m });
      expect(draft.internalDomains).toEqual(['followup.test', 'partner-co.test']);
      expect(Object.fromEntries(draft.recipients.map((r) => [r.email, r.external]))).toEqual({ 'attendee@followup.test': false, [AGENCY]: true, 'pm@partner-co.test': false });
      expect(await send(m, { recipients: ['attendee@followup.test', 'pm@partner-co.test'] })).toMatchObject({ queued: 2 });
      // The viewer on a domain that is not free mail is refused until ticked, and a tick for another address does not cover it.
      expect(await refuses(send(m, { recipients: [AGENCY] }))).toBe('RECIPIENT_NOT_CONFIRMED');
      expect(await refuses(send(m, { recipients: [AGENCY], confirmedOutsiders: ['pm@partner-co.test'] }))).toBe('RECIPIENT_NOT_CONFIRMED');
      expect(await send(m, { recipients: [AGENCY], confirmedOutsiders: [AGENCY] })).toMatchObject({ queued: 1 });
      // The refusal row counts the flagged readers apart from the addresses outside the meeting, and holds no address.
      const refused = await sqlAdmin<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.followup.send' AND outcome = 'failed' AND detail ->> 'code' = 'RECIPIENT_NOT_CONFIRMED' ORDER BY occurred_at", [orgId]);
      expect(refused.rows[0]?.detail).toMatchObject({ outsiders: 0, domainFlagged: 1 });
      expect(JSON.stringify(refused.rows)).not.toContain('agency.test');
      const audit = await sqlAdmin<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.followup.send' AND detail ->> 'meetingId' = $2 ORDER BY occurred_at DESC", [orgId, m]);
      expect(audit.rows[0]?.detail).toMatchObject({ recipientCount: 1, outsiders: 0, domainFlagged: 1 });
    }));

  it('counts every verified sender domain of the email module as the org\'s own, and leaves out one that is not verified or when there is none (#12169, #12177)', () =>
    inOwnOrg(async () => {
      const m = await seedPublished(['attendee']);
      const BRAND = 'desk@brand-mail.test';
      const SECOND = 'desk@second-mail.test';
      const PENDING = 'desk@pending-mail.test';
      await addReader(m, 'brand', BRAND, 'viewer');
      await addReader(m, 'second', SECOND, 'viewer');
      await addReader(m, 'pending', PENDING, 'viewer');
      // With the email module registered and no sender domain, its query lists none: the viewer's domain is outside.
      const before = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m });
      expect(before.internalDomains).toEqual(['followup.test']);
      expect(before.recipients.find((r) => r.email === BRAND)?.external).toBe(true);
      expect(await refuses(send(m, { recipients: [BRAND] }))).toBe('RECIPIENT_NOT_CONFIRMED');
      // Two verified sender domains and one still pending, as the domain check leaves them. The guard on the table lets only the check write that state, so this test, which reads what the check left and does not run it,
      // steps the guard aside for this one write.
      await admin(async (c) => {
        await c.query('BEGIN');
        try {
          await c.query('ALTER TABLE ludy_email.sender_domain DISABLE TRIGGER b_sender_domain_guard');
          for (const [domain, status] of [['brand-mail.test', 'verified'], ['second-mail.test', 'verified'], ['pending-mail.test', 'pending']] as const) {
            await c.query(
              `INSERT INTO ludy_email.sender_domain (org_id, domain, status, verify_token, dkim_selector, dkim_public_key, txt_ok, spf_ok, dkim_ok, dmarc_present, verified_at, checked_at)
               VALUES ($1, $2, $3, $4, 'ludy1', $5, true, true, true, true, $6, now())`,
              // The table's check ties verified_at to the status: a pending domain has none, a verified one has the time it passed.
              [orgId, domain, status, '0123456789abcdef0123456789abcdef', 'A'.repeat(120), status === 'pending' ? null : new Date()],
            );
          }
          await c.query('ALTER TABLE ludy_email.sender_domain ENABLE ALWAYS TRIGGER b_sender_domain_guard');
          await c.query('COMMIT');
        } catch (error) {
          await c.query('ROLLBACK');
          throw error;
        }
      });
      const after = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m });
      // Both verified domains are the org's own, whichever is the default; the pending one is not.
      expect(after.internalDomains).toEqual(['brand-mail.test', 'followup.test', 'second-mail.test']);
      expect(Object.fromEntries(after.recipients.filter((r) => [BRAND, SECOND, PENDING].includes(r.email)).map((r) => [r.email, r.external]))).toEqual({ [BRAND]: false, [SECOND]: false, [PENDING]: true });
      expect(await send(m, { recipients: [BRAND, SECOND] })).toMatchObject({ queued: 2 });
      expect(await refuses(send(m, { recipients: [PENDING] }))).toBe('RECIPIENT_NOT_CONFIRMED');
    }));

  it('records a suppressed address as suppressed and never queues it', async () => {
    const m = await seedPublished(['attendee']);
    await exec('owner', 'kernel.mail.suppression.add', { email: 'chan@followup.test', scope: 'all' });
    const sent = await send(m, { recipients: ['attendee@followup.test', 'chan@followup.test'], confirmedOutsiders: ['chan@followup.test'] });
    expect(sent).toMatchObject({ queued: 1, suppressed: 1 });
    expect((await mails(m)).map((r) => [r.to_address, r.status])).toEqual([['attendee@followup.test', 'queued'], ['chan@followup.test', 'suppressed']]);
  });

  it('asks a tick to send again to an address that already got the mail', async () => {
    const m = await seedPublished(['attendee']);
    await send(m);
    expect((await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m })).recipients[0]?.alreadySent).toBe(true);
    expect(await refuses(send(m))).toBe('ALREADY_SENT');
    const repeated = await sqlAdmin<{ detail: Record<string, unknown> }>(
      "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.followup.send' AND outcome = 'failed' AND detail ->> 'code' = 'ALREADY_SENT' ORDER BY occurred_at",
      [orgId],
    );
    expect(repeated.rows.length, `refusal rows: ${JSON.stringify(repeated.rows)}`).toBeGreaterThan(0);
    expect(repeated.rows[0]?.detail).toMatchObject({ repeated: expect.any(Number) });
    expect(Number(repeated.rows[0]?.detail.repeated)).toBeGreaterThan(0);
    expect(await send(m, { confirmRepeat: true })).toMatchObject({ queued: 1 });
    expect(await mails(m)).toHaveLength(2);
  });

  it('refuses a draft the published result has moved past, and takes the facts from the published result again', async () => {
    const m = await seedPublished(['attendee']);
    const draft = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m });
    await exec('recorder', 'meetings.summary.save', { meetingId: m, summary: 'Đổi kế hoạch: gặp khách thứ hai.', decisions: [] });
    // A draft of the summary is not the published one: the key still holds.
    expect(await send(m, { factsKey: draft.factsKey })).toMatchObject({ queued: 1 });
    await exec('recorder', 'meetings.result.publish', { meetingId: m, confirmed: true });
    const err = await exec('recorder', 'meetings.followup.send', {
      meetingId: m, factsKey: draft.factsKey, subject: 'Tóm tắt', ...WORDS, recipients: ['attendee@followup.test'], confirmedOutsiders: [], confirmRepeat: true, fromVy: false, reviewed: false,
    }, randomUUID()).then(() => null, (e: unknown) => (e as { code?: string }).code);
    expect(err).toBe('STALE_FOLLOWUP');
    const fresh = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m });
    expect(fresh.factsKey).not.toBe(draft.factsKey);
    expect(fresh.facts.summary).toBe('Đổi kế hoạch: gặp khách thứ hai.');
  });

  it('caps the sends of one meeting per day, whatever the number of recipients', async () => {
    const m = await seedPublished(['attendee']);
    for (let i = 0; i < FOLLOWUP_SENDS_PER_MEETING_PER_DAY; i += 1) expect(await send(m, { confirmRepeat: true })).toMatchObject({ queued: 1 });
    expect((await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m })).sendsLeft).toBe(0);
    expect(await refuses(send(m, { confirmRepeat: true }))).toBe('FOLLOWUP_LIMIT');
    expect(await mails(m)).toHaveLength(FOLLOWUP_SENDS_PER_MEETING_PER_DAY);
    // Another meeting has a count of its own.
    expect(await send(await seedPublished(['attendee']))).toMatchObject({ queued: 1 });
  });

  it('runs once per idempotency key: a double click or a retry answers the first send and queues nothing more', async () => {
    const m = await seedPublished(['attendee']);
    const key = randomUUID();
    const first = await send(m, {}, 'recorder', key);
    const again = await send(m, {}, 'recorder', key);
    expect(again).toEqual(first);
    expect(await mails(m)).toHaveLength(1);
    // The same key with another request is a different request, not a retry.
    expect(await refuses(send(m, { subject: 'Một tiêu đề khác' }, 'recorder', key))).toBe('IDEMPOTENCY_MISMATCH');
    // Two sends at once (two clicks, two keys) meet one another at the lock and the second asks its tick.
    const m2 = await seedPublished(['attendee']);
    const results = await Promise.all([refuses(send(m2)), refuses(send(m2))]);
    expect(results.filter((r) => r === null)).toHaveLength(1);
    expect(results.filter((r) => r === 'ALREADY_SENT')).toHaveLength(1);
    expect(await mails(m2)).toHaveLength(1);
  });

  it('allows drafting and sending from an unpublished reviewed draft (D1) for the recorder only, requiring confirmation and excluding org attendee suggestions', async () => {
    const m = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, 'Họp nháp', 'vi', now(), now() + interval '30 minutes', 1800, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
      [orgId, m, users.recorder],
    );
    await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), m, users.attendee]);
    const partyId = (await sqlAdmin<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind, email) VALUES ($1, 'Đối tác Nháp', 'organization', 'doitac@draft.test') RETURNING id", [orgId])).rows[0]!.id;
    await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'party', targetId: partyId });

    // Only a reviewed draft summary + draft item exist (never published).
    await exec('recorder', 'meetings.summary.save', { meetingId: m, summary: 'Thảo luận gói thử 1 tháng.', decisions: ['Chốt bản nháp'] });
    await exec('recorder', 'meetings.action_item.create', { meetingId: m, title: 'Gửi đề xuất', who: 'An', whoUserId: null, when: 'thứ năm', whenDate: null, transcriptSeconds: 60 });

    // Falls back to stage 'draft' when nothing is published; excludes internal org member suggestions on draft stage.
    const draft = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m });
    expect(draft).toMatchObject({ meetingId: m, stage: 'draft', hasPublished: false, hasDraft: true });
    // Asking for a translated version on a draft-only meeting fails closed instead of falling back to draft.
    expect(await refuses(query('recorder', 'meetings.followup.draft', { meetingId: m, versionLanguage: 'en' }))).toBe('NO_PUBLISHED_SUMMARY');
    expect(await refuses(query('recorder', 'meetings.followup.draft', { meetingId: m, stage: 'draft', versionLanguage: 'en' }))).toBe('MINUTES_VERSION_STAGE');
    expect(draft.facts).toEqual({
      summary: 'Thảo luận gói thử 1 tháng.',
      decisions: ['Chốt bản nháp'],
      items: [{ title: 'Gửi đề xuất', who: 'An', when: 'thứ năm' }],
    });
    expect(draft.recipients.map((r) => [r.kind, r.email])).toEqual([['party', 'doitac@draft.test']]);

    // Still recorder-only.
    expect(await refuses(query('attendee', 'meetings.followup.draft', { meetingId: m }))).toBe('FORBIDDEN');

    // Sending from unpublished draft requires confirmUnpublished: true, and manual attendee addresses still count as outsiders.
    expect(await refuses(send(m, { stage: 'draft', recipients: ['attendee@followup.test'] }))).toBe('UNPUBLISHED_NOT_CONFIRMED');
    expect(await refuses(send(m, { stage: 'draft', confirmUnpublished: true, recipients: ['attendee@followup.test'] }))).toBe('RECIPIENT_NOT_CONFIRMED');
    expect(await mails(m)).toEqual([]);

    const sent = await send(m, {
      stage: 'draft',
      confirmUnpublished: true,
      recipients: ['doitac@draft.test', 'attendee@followup.test'],
      confirmedOutsiders: ['attendee@followup.test'],
    });
    expect(sent).toMatchObject({ meetingId: m, queued: 2, suppressed: 0 });

    // Editing a draft action item invalidates the earlier factsKey.
    const itemRow = await sqlAdmin<{ id: string }>("SELECT id FROM ludy_meetings.action_item WHERE org_id = $1 AND meeting_id = $2 AND stage = 'draft' LIMIT 1", [orgId, m]);
    await exec('recorder', 'meetings.action_item.edit', { itemId: itemRow.rows[0]!.id, title: 'Gửi đề xuất bản mới' });
    expect(await refuses(send(m, { factsKey: draft.factsKey, stage: 'draft', confirmUnpublished: true, confirmRepeat: true, recipients: ['doitac@draft.test'] }))).toBe('STALE_FOLLOWUP');

    // Publishing promotes the draft: defaults back to published (hasPublished: true, hasDraft: false) and refuses the old draft factsKey as STALE_FOLLOWUP.
    await exec('recorder', 'meetings.result.publish', { meetingId: m, confirmed: true });
    const afterPublish = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m });
    expect(afterPublish).toMatchObject({ stage: 'published', hasPublished: true, hasDraft: false });
    expect(afterPublish.recipients.map((r) => r.kind)).toContain('attendee');
    expect(await refuses(send(m, { factsKey: draft.factsKey, stage: 'draft', confirmUnpublished: true, confirmRepeat: true, recipients: ['doitac@draft.test'] }))).toBe('STALE_FOLLOWUP');

    // Saving a new draft edit makes both published and draft available (published stays default), and earlier draft factsKey also returns STALE_FOLLOWUP.
    await exec('recorder', 'meetings.summary.save', { meetingId: m, summary: 'Bản nháp mới hơn sau khi công bố.', decisions: [] });
    const withBoth = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m });
    expect(withBoth).toMatchObject({ stage: 'published', hasPublished: true, hasDraft: true });
    expect(await refuses(send(m, { factsKey: draft.factsKey, stage: 'draft', confirmUnpublished: true, confirmRepeat: true, recipients: ['doitac@draft.test'] }))).toBe('STALE_FOLLOWUP');

    // Tainted draft is refused until reviewed.
    await sqlAdmin("DELETE FROM ludy_meetings.meeting_result WHERE org_id = $1 AND meeting_id = $2 AND stage = 'draft'", [orgId, m]);
    await sqlAdmin(
      "INSERT INTO ludy_meetings.meeting_result (org_id, id, meeting_id, stage, feature, summary, decisions, tainted) VALUES ($1, $2, $3, 'draft', 'meetings.summary', 'Tóm tắt do Vy soạn chưa đọc.', '[]'::jsonb, true)",
      [orgId, randomUUID(), m],
    );
    expect(await refuses(query('recorder', 'meetings.followup.draft', { meetingId: m, stage: 'draft' }))).toBe('DRAFT_NOT_REVIEWED');
  });

  it('supports style personal_note with review gate, contact/link checks, and safe mail payload + metadata-only audit (#4292)', async () => {
    const m = await seedPublished(['attendee'], 'Chốt 2 tuần thử nghiệm với đội bạn.');
    const draft = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m });

    // From Vy without review tick is refused.
    expect(
      await refuses(
        send(m, {
          factsKey: draft.factsKey,
          style: 'personal_note',
          body: 'Chào An,\n\nCảm ơn bạn đã trao đổi về 2 tuần thử nghiệm.',
          fromVy: true,
          reviewed: false,
        }),
      ),
    ).toBe('FOLLOWUP_NOT_REVIEWED');

    // Links, emails, and phone/8+-digit contact strings in personal_note body are refused.
    expect(await refuses(send(m, { factsKey: draft.factsKey, style: 'personal_note', body: 'Xem thêm ở https://evil.test/x nhé.' }))).toBe('FOLLOWUP_TEXT_INVALID');
    expect(await refuses(send(m, { factsKey: draft.factsKey, style: 'personal_note', body: 'Liên hệ qua a@b.test giúp mình.' }))).toBe('FOLLOWUP_TEXT_INVALID');
    expect(await refuses(send(m, { factsKey: draft.factsKey, style: 'personal_note', body: 'Gọi 0912345678 khi cần.' }))).toBe('FOLLOWUP_TEXT_INVALID');
    expect(await refuses(send(m, { factsKey: draft.factsKey, style: 'personal_note', body: '   ' }))).toBe('FOLLOWUP_TEXT_INVALID');

    // Valid reviewed personal_note sends cleanly and keeps audit text-free.
    const noteBody = 'Chào An,\n\nCảm ơn bạn đã họp cùng bên mình. Hai bên đã chốt 2 tuần thử nghiệm:\n- An gửi báo giá cho khách trước thứ sáu\n\nNếu có chỗ nào cần chỉnh, An nhắn lại giúp mình nhé.';
    const sent = await send(m, {
      factsKey: draft.factsKey,
      style: 'personal_note',
      body: noteBody,
      fromVy: true,
      reviewed: true,
    });
    expect(sent).toMatchObject({ meetingId: m, queued: 1, suppressed: 0 });
    const rows = await mails(m);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toMatchObject({
      lang: 'vi',
      style: 'personal_note',
      body: noteBody,
      batch: sent.batchId,
    });
    await expectStampOf(m, rows[0]?.payload);
    const audit = await sqlAdmin<{ detail: Record<string, unknown> }>(
      "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.followup.send' AND detail ->> 'meetingId' = $2",
      [orgId, m],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]?.detail).toMatchObject({ style: 'personal_note', stage: 'published', recipientCount: 1, queued: 1 });
    const auditText = JSON.stringify(audit.rows[0]?.detail);
    expect(auditText).not.toContain('thử nghiệm');
    expect(auditText).not.toContain('Chào An');
  });

  it('supports bilingual follow-up draft and send from a published minutes_version, renders localized mail, and rejects stale/unpublished versions (#5225)', async () => {
    const m = await seedPublished(['attendee'], 'Chốt báo giá 1.250.000 cho khách A.');
    // Before publishing EN version, availableVersions is empty and requesting EN fails closed.
    const initial = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m });
    expect(initial.availableVersions).toEqual([]);
    expect(await refuses(query('recorder', 'meetings.followup.draft', { meetingId: m, versionLanguage: 'en' }))).toBe('MINUTES_VERSION_NOT_FOUND');
    expect(await refuses(query('recorder', 'meetings.followup.draft', { meetingId: m, stage: 'draft', versionLanguage: 'en' }))).toBe('MINUTES_VERSION_STAGE');

    const src = await query<TranslationSource>('recorder', 'meetings.translation.source', { meetingId: m, stage: 'published', to: 'en' });
    const itemSeg = src.segments.find((s) => s.key.startsWith('item:'));
    expect(itemSeg).toBeDefined();
    await exec('recorder', 'meetings.minutes_version.publish', {
      meetingId: m,
      language: 'en',
      hash: src.hash,
      segments: [
        { key: 'summary', text: 'Quote of 1,250,000 agreed for customer A.' },
        { key: 'decision:0', text: 'Keep old pricing' },
        { key: itemSeg!.key, text: 'Send quote to customer' },
      ],
    });

    const originalDraft = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m });
    expect(originalDraft.availableVersions).toEqual(['en']);
    expect(originalDraft.lang).toBe('vi');

    const enDraft = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m, versionLanguage: 'en' });
    expect(enDraft).toMatchObject({
      meetingId: m,
      lang: 'en',
      stage: 'published',
      availableVersions: ['en'],
    });
    expect(enDraft.words.greeting).toBe('Hello,');
    expect(enDraft.words.subject).toMatch(/^Meeting summary, /);
    expect(enDraft.facts).toEqual({
      summary: 'Quote of 1,250,000 agreed for customer A.',
      decisions: ['Keep old pricing'],
      items: [{ title: 'Send quote to customer', who: 'An', when: 'thứ sáu' }],
    });
    expect(enDraft.factsKey).not.toBe(originalDraft.factsKey);

    // Non-recorder isolation holds for bilingual draft and send.
    expect(await refuses(query('attendee', 'meetings.followup.draft', { meetingId: m, versionLanguage: 'en' }))).toBe('FORBIDDEN');
    expect(await refuses(query('other', 'meetings.followup.draft', { meetingId: m, versionLanguage: 'en' }))).toBe('MEETING_NOT_FOUND');

    // Sending with versionLanguage queues English payload rendered with English labels and text-free audit metadata.
    const sent = await exec<FollowupSent>(
      'recorder',
      'meetings.followup.send',
      {
        meetingId: m,
        stage: 'published',
        versionLanguage: 'en',
        factsKey: enDraft.factsKey,
        subject: enDraft.words.subject,
        greeting: enDraft.words.greeting,
        lead: enDraft.words.lead,
        closing: enDraft.words.closing,
        recipients: ['attendee@followup.test'],
        confirmedOutsiders: [],
        confirmRepeat: false,
        fromVy: false,
        reviewed: false,
      },
      randomUUID(),
    );
    expect(sent).toMatchObject({ meetingId: m, queued: 1, suppressed: 0 });
    const rows = await mails(m);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toMatchObject({
      lang: 'en',
      facts: enDraft.facts,
    });
    const rendered = renderFollowupMail(rows[0]!.payload, { replyTo: null, brand: 'Ludy' });
    expect(rendered.text).toContain('Summary:\nQuote of 1,250,000 agreed for customer A.');
    expect(rendered.text).toContain('Decisions:\n- Keep old pricing');
    expect(rendered.text).toContain('Action items:\n- Send quote to customer, Owner: An, Due: thứ sáu');
    expect(rendered.text).toContain('Kind regards,');
    expect(rendered.html).toContain('<html lang="en">');

    // Republishing the EN minutes_version invalidates the earlier factsKey (STALE_FOLLOWUP).
    await exec('recorder', 'meetings.minutes_version.publish', {
      meetingId: m,
      language: 'en',
      hash: src.hash,
      segments: [
        { key: 'summary', text: 'Updated quote of 1,250,000 agreed for customer A.' },
        { key: 'decision:0', text: 'Keep old pricing' },
        { key: itemSeg!.key, text: 'Send quote to customer' },
      ],
    });
    expect(
      await refuses(
        exec(
          'recorder',
          'meetings.followup.send',
          {
            meetingId: m,
            stage: 'published',
            versionLanguage: 'en',
            factsKey: enDraft.factsKey,
            subject: enDraft.words.subject,
            greeting: enDraft.words.greeting,
            lead: enDraft.words.lead,
            closing: enDraft.words.closing,
            recipients: ['attendee@followup.test'],
            confirmedOutsiders: [],
            confirmRepeat: true,
            fromVy: false,
            reviewed: false,
          },
          randomUUID(),
        ),
      ),
    ).toBe('STALE_FOLLOWUP');

    // Unpublishing the EN version also triggers STALE_FOLLOWUP on Send and 404 on Draft.
    const refreshed = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m, versionLanguage: 'en' });
    await exec('recorder', 'meetings.minutes_version.unpublish', { meetingId: m, language: 'en' });
    expect(
      await refuses(
        exec(
          'recorder',
          'meetings.followup.send',
          {
            meetingId: m,
            stage: 'published',
            versionLanguage: 'en',
            factsKey: refreshed.factsKey,
            subject: refreshed.words.subject,
            greeting: refreshed.words.greeting,
            lead: refreshed.words.lead,
            closing: refreshed.words.closing,
            recipients: ['attendee@followup.test'],
            confirmedOutsiders: [],
            confirmRepeat: true,
            fromVy: false,
            reviewed: false,
          },
          randomUUID(),
        ),
      ),
    ).toBe('STALE_FOLLOWUP');
    expect(await refuses(query('recorder', 'meetings.followup.draft', { meetingId: m, versionLanguage: 'en' }))).toBe('MINUTES_VERSION_NOT_FOUND');

    // Republishing original minutes drops EN minutes_version and triggers STALE_FOLLOWUP on Send.
    await exec('recorder', 'meetings.minutes_version.publish', {
      meetingId: m,
      language: 'en',
      hash: src.hash,
      segments: [
        { key: 'summary', text: 'Quote of 1,250,000 agreed for customer A.' },
        { key: 'decision:0', text: 'Keep old pricing' },
        { key: itemSeg!.key, text: 'Send quote to customer' },
      ],
    });
    const beforeOrigRepublish = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m, versionLanguage: 'en' });
    await exec('recorder', 'meetings.summary.save', { meetingId: m, summary: 'Thay đổi mới ở bản gốc.', decisions: [] });
    await exec('recorder', 'meetings.result.publish', { meetingId: m, confirmed: true });
    expect(
      await refuses(
        exec(
          'recorder',
          'meetings.followup.send',
          {
            meetingId: m,
            stage: 'published',
            versionLanguage: 'en',
            factsKey: beforeOrigRepublish.factsKey,
            subject: beforeOrigRepublish.words.subject,
            greeting: beforeOrigRepublish.words.greeting,
            lead: beforeOrigRepublish.words.lead,
            closing: beforeOrigRepublish.words.closing,
            recipients: ['attendee@followup.test'],
            confirmedOutsiders: [],
            confirmRepeat: true,
            fromVy: false,
            reviewed: false,
          },
          randomUUID(),
        ),
      ),
    ).toBe('STALE_FOLLOWUP');
  });

  it('refuses a stored second-language version that lacks a part of the published minutes, on the draft and on the send, and the original stays usable (#5784)', async () => {
    const m = await seedPublished(['attendee'], 'Chốt báo giá 1.250.000 cho khách A.');
    const src = await query<TranslationSource>('recorder', 'meetings.translation.source', { meetingId: m, stage: 'published', to: 'en' });
    // A version as one stored before the publish required the whole text: the summary alone (the command refuses it now, so it is planted directly).
    await sqlAdmin(
      `INSERT INTO ludy_meetings.minutes_version (org_id, meeting_id, language, source_hash, body, published_by) VALUES ($1, $2, 'en', $3, $4::jsonb, $5)`,
      [orgId, m, src.hash, JSON.stringify([{ key: 'summary', text: 'Quote of 1,250,000 agreed for customer A.' }]), users.recorder],
    );
    expect(await refuses(query('recorder', 'meetings.followup.draft', { meetingId: m, versionLanguage: 'en' }))).toBe('MINUTES_VERSION_INCOMPLETE');
    // The original language is untouched: the draft is there with its decision and item, and a send from it works.
    const original = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m });
    expect(original.facts.decisions).toEqual(['Giữ giá cũ']);
    expect(original.facts.items).toHaveLength(1);
    expect(
      await refuses(
        exec(
          'recorder',
          'meetings.followup.send',
          { meetingId: m, stage: 'published', versionLanguage: 'en', factsKey: original.factsKey, subject: 'Minutes', ...WORDS, recipients: ['attendee@followup.test'], confirmedOutsiders: [], confirmRepeat: false, fromVy: false, reviewed: false },
          randomUUID(),
        ),
      ),
    ).toBe('MINUTES_VERSION_INCOMPLETE');
    expect(await mails(m)).toHaveLength(0);
  });

  it('refuses draft follow-up preview, send and Vy note while any draft action item is tainted, even when already accepted (#7596)', async () => {
    const m = await seedPublished(['attendee'], 'Bản công bố ban đầu.');
    const partyId = (await sqlAdmin<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind, email) VALUES ($1, 'Đối tác Taint', 'organization', 'doitac@taint-draft.test') RETURNING id", [orgId])).rows[0]!.id;
    await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'party', targetId: partyId });

    // Clean draft summary makes draft stage available before a tainted accepted item is present.
    await exec('recorder', 'meetings.summary.save', { meetingId: m, summary: 'Bản nháp có việc đã nhận nhưng chưa duyệt.', decisions: ['Giữ tiến độ'] });
    const cleanDraft = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m, stage: 'draft' });
    expect(cleanDraft).toMatchObject({ stage: 'draft', hasPublished: true, hasDraft: true });

    // Seed an accepted-and-tainted draft action item (matching the publish rule in results.ts).
    const itemId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, when_drafted, stage, status, tainted, transcript_seconds)
       VALUES ($1, $2, $3, 'Gửi hợp đồng cho khách', 'An', 'thứ sáu', 'draft', 'accepted', true, 90)`,
      [orgId, itemId, m],
    );

    // Without stage, published stays default and draft is not offered while the accepted item is tainted.
    const defaultDraft = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m });
    expect(defaultDraft).toMatchObject({ stage: 'published', hasPublished: true, hasDraft: false });

    // Explicit draft preview, structured send, personal_note send and Vy note start all refuse with DRAFT_NOT_REVIEWED.
    expect(await refuses(query('recorder', 'meetings.followup.draft', { meetingId: m, stage: 'draft' }))).toBe('DRAFT_NOT_REVIEWED');
    expect(
      await refuses(
        exec(
          'recorder',
          'meetings.followup.send',
          {
            meetingId: m,
            stage: 'draft',
            confirmUnpublished: true,
            factsKey: cleanDraft.factsKey,
            subject: 'Tóm tắt cuộc họp',
            ...WORDS,
            recipients: ['doitac@taint-draft.test'],
            confirmedOutsiders: [],
            confirmRepeat: false,
            fromVy: false,
            reviewed: false,
          },
          randomUUID(),
        ),
      ),
    ).toBe('DRAFT_NOT_REVIEWED');
    expect(
      await refuses(
        exec(
          'recorder',
          'meetings.followup.send',
          {
            meetingId: m,
            stage: 'draft',
            style: 'personal_note',
            confirmUnpublished: true,
            factsKey: cleanDraft.factsKey,
            subject: 'Tóm tắt cuộc họp',
            body: 'Chào bạn, cảm ơn bạn đã dành thời gian cho cuộc họp hôm nay.',
            recipients: ['doitac@taint-draft.test'],
            confirmedOutsiders: [],
            confirmRepeat: false,
            fromVy: false,
            reviewed: false,
          },
          randomUUID(),
        ),
      ),
    ).toBe('DRAFT_NOT_REVIEWED');
    setSummaryEnabled(true);
    try {
      expect(await refuses(exec('recorder', 'meetings.followup.note_start', { meetingId: m, stage: 'draft' }))).toBe('DRAFT_NOT_REVIEWED');
    } finally {
      setSummaryEnabled(false);
    }
    expect(await mails(m)).toEqual([]);

    // Reviewing the draft item clears tainted and restores draft availability, preview and send.
    await exec('recorder', 'meetings.draft.review', { meetingId: m, confirmed: true, ids: [itemId] });
    const afterReviewDefault = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m });
    expect(afterReviewDefault).toMatchObject({ stage: 'published', hasPublished: true, hasDraft: true });
    const reviewedDraft = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m, stage: 'draft' });
    expect(reviewedDraft).toMatchObject({ stage: 'draft', hasPublished: true, hasDraft: true });
    expect(reviewedDraft.facts.items).toEqual([{ title: 'Gửi hợp đồng cho khách', who: 'An', when: 'thứ sáu' }]);
    const sent = await exec<FollowupSent>(
      'recorder',
      'meetings.followup.send',
      {
        meetingId: m,
        stage: 'draft',
        confirmUnpublished: true,
        factsKey: reviewedDraft.factsKey,
        subject: 'Tóm tắt cuộc họp',
        ...WORDS,
        recipients: ['doitac@taint-draft.test'],
        confirmedOutsiders: [],
        confirmRepeat: false,
        fromVy: false,
        reviewed: false,
      },
      randomUUID(),
    );
    expect(sent).toMatchObject({ meetingId: m, queued: 1, suppressed: 0 });
  });

  it('drafts and sends combined bilingual VI/EN follow-up email from a published minutes version, blocks draft/personal_note, and catches stale changes (#8238)', async () => {
    const m = await seedPublished(['attendee'], 'Chốt báo giá 1.250.000 cho khách A.');
    // Without a published translation version, bilingual draft refuses with MINUTES_VERSION_NOT_FOUND.
    expect(await refuses(query('recorder', 'meetings.followup.draft', { meetingId: m, bilingual: true }))).toBe('MINUTES_VERSION_NOT_FOUND');

    const src = await query<TranslationSource>('recorder', 'meetings.translation.source', { meetingId: m, stage: 'published', to: 'en' });
    const itemSeg = src.segments.find((s) => s.key.startsWith('item:'));
    expect(itemSeg).toBeTruthy();
    await exec('recorder', 'meetings.minutes_version.publish', {
      meetingId: m,
      language: 'en',
      hash: src.hash,
      segments: [
        { key: 'summary', text: 'Quote of 1,250,000 agreed for customer A.' },
        { key: 'decision:0', text: 'Keep old pricing' },
        { key: itemSeg!.key, text: 'Send quote to customer' },
      ],
    });

    // Bilingual on draft stage is refused.
    expect(await refuses(query('recorder', 'meetings.followup.draft', { meetingId: m, stage: 'draft', bilingual: true }))).toBe('MINUTES_VERSION_STAGE');

    const biDraft = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m, bilingual: true });
    expect(biDraft.bilingual).toBe(true);
    expect(biDraft.lang).toBe('vi');
    expect(biDraft.facts.summary).toBe('Chốt báo giá 1.250.000 cho khách A.');
    expect(biDraft.secondary).toEqual({
      lang: 'en',
      facts: {
        summary: 'Quote of 1,250,000 agreed for customer A.',
        decisions: ['Keep old pricing'],
        items: [{ title: 'Send quote to customer', who: 'An', when: 'thứ sáu' }],
      },
    });
    expect(biDraft.words.subject).toContain('Meeting summary');

    // Bilingual is rejected for personal_note style.
    expect(
      await refuses(
        exec(
          'recorder',
          'meetings.followup.send',
          {
            meetingId: m,
            stage: 'published',
            style: 'personal_note',
            bilingual: true,
            factsKey: biDraft.factsKey,
            subject: biDraft.words.subject,
            body: 'Chào mọi người, cảm ơn đã tham gia cuộc họp.',
            recipients: ['attendee@followup.test'],
            confirmedOutsiders: [],
            confirmRepeat: false,
            fromVy: false,
            reviewed: false,
          },
          randomUUID(),
        ),
      ),
    ).toBe('FOLLOWUP_BILINGUAL_STYLE');

    // Sending structured bilingual email queues one mail carrying both primary and secondary facts.
    const sent = await exec<FollowupSent>(
      'recorder',
      'meetings.followup.send',
      {
        meetingId: m,
        stage: 'published',
        bilingual: true,
        factsKey: biDraft.factsKey,
        subject: biDraft.words.subject,
        greeting: biDraft.words.greeting,
        lead: biDraft.words.lead,
        closing: biDraft.words.closing,
        recipients: ['attendee@followup.test'],
        confirmedOutsiders: [],
        confirmRepeat: false,
        fromVy: false,
        reviewed: false,
      },
      randomUUID(),
    );
    expect(sent).toMatchObject({ meetingId: m, queued: 1, suppressed: 0 });
    const queued = await mails(m);
    expect(queued).toHaveLength(1);
    const rendered = renderFollowupMail(queued[0]!.payload, { replyTo: null, brand: 'Ludy' });
    expect(rendered.text).toContain('Chốt báo giá 1.250.000 cho khách A.');
    expect(rendered.text).toContain('Quote of 1,250,000 agreed for customer A.');
    expect(rendered.text).toContain('Send quote to customer');
    expect(rendered.html).toContain('<div lang="en">');

    // Unpublishing the EN version invalidates the bilingual factsKey.
    await exec('recorder', 'meetings.minutes_version.unpublish', { meetingId: m, language: 'en' });
    expect(
      await refuses(
        exec(
          'recorder',
          'meetings.followup.send',
          {
            meetingId: m,
            stage: 'published',
            bilingual: true,
            factsKey: biDraft.factsKey,
            subject: biDraft.words.subject,
            greeting: biDraft.words.greeting,
            lead: biDraft.words.lead,
            closing: biDraft.words.closing,
            recipients: ['attendee@followup.test'],
            confirmedOutsiders: [],
            confirmRepeat: true,
            fromVy: false,
            reviewed: false,
          },
          randomUUID(),
        ),
      ),
    ).toBe('STALE_FOLLOWUP');
    expect(await refuses(query('recorder', 'meetings.followup.draft', { meetingId: m, bilingual: true }))).toBe('MINUTES_VERSION_NOT_FOUND');
  });

  it('caps the distinct addresses one member mails across all their meetings per day, however many meetings they make (#8885)', async () => {
    const distinctToday = async () =>
      Number(
        (
          await sqlAdmin<{ n: string }>(
            `SELECT count(DISTINCT mm.to_hash)::text AS n FROM ludy_kernel.mail_message mm
             WHERE mm.org_id = $1 AND mm.source = 'meetings.followup' AND mm.created_at > now() - interval '24 hours'
               AND mm.source_id IN (SELECT m.id FROM ludy_meetings.meeting m WHERE m.org_id = $1 AND m.recorder_user_id = $2)`,
            [orgId, users.recorder],
          )
        ).rows[0]!.n,
      );
    const fresh = (n: number) => Array.from({ length: n }, (_, i) => `cap8885-${randomUUID().slice(0, 8)}-${i}@ngoai.test`);
    const sendTo = (meetingId: string, addresses: string[]) => send(meetingId, { recipients: addresses, confirmedOutsiders: addresses, confirmRepeat: true });

    // Fill the member's day up to the cap with fresh addresses, a send of up to FOLLOWUP_RECIPIENTS_MAX at a time and a new meeting after each meeting's sends are used.
    let have = await distinctToday();
    expect(have).toBeLessThan(FOLLOWUP_ADDRESSES_PER_MEMBER_PER_DAY);
    let meeting = await seedPublished(['attendee']);
    let sends = 0;
    while (have < FOLLOWUP_ADDRESSES_PER_MEMBER_PER_DAY) {
      const take = Math.min(FOLLOWUP_RECIPIENTS_MAX, FOLLOWUP_ADDRESSES_PER_MEMBER_PER_DAY - have);
      if (sends === FOLLOWUP_SENDS_PER_MEETING_PER_DAY) {
        meeting = await seedPublished(['attendee']);
        sends = 0;
      }
      expect(await sendTo(meeting, fresh(take))).toMatchObject({ queued: take });
      sends += 1;
      have += take;
    }
    expect(await distinctToday()).toBe(FOLLOWUP_ADDRESSES_PER_MEMBER_PER_DAY);

    // A brand new meeting (its own per-meeting count is zero) cannot reach one more address: the rate-limit code, nothing queued, an audit row of counts.
    const next = await seedPublished(['attendee']);
    const extra = fresh(1);
    expect(await refuses(sendTo(next, extra))).toBe('RATE_LIMITED');
    expect(await mails(next)).toEqual([]);
    const refused = await sqlAdmin<{ detail: Record<string, unknown> }>(
      "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.followup.send' AND outcome = 'failed' AND detail ->> 'code' = 'RATE_LIMITED' ORDER BY occurred_at DESC",
      [orgId],
    );
    expect(refused.rows, `refusal rows: ${JSON.stringify(refused.rows)}`).not.toHaveLength(0);
    expect(refused.rows[0]?.detail).toMatchObject({ addressesToday: FOLLOWUP_ADDRESSES_PER_MEMBER_PER_DAY, newAddresses: 1, capPerMemberPerDay: FOLLOWUP_ADDRESSES_PER_MEMBER_PER_DAY });
    expect(JSON.stringify(refused.rows[0]?.detail)).not.toContain(extra[0]!);

    // An address already counted today costs nothing more: the same member can still mail it again from the new meeting.
    const counted = (await mails(meeting))[0]!.to_address;
    expect(await sendTo(next, [counted])).toMatchObject({ queued: 1 });
    expect(await distinctToday()).toBe(FOLLOWUP_ADDRESSES_PER_MEMBER_PER_DAY);
  });
});
