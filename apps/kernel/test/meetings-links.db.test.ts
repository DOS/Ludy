// SPDX-License-Identifier: AGPL-3.0-only
// Links of a meeting to a party, a deal and a calendar event (L1, #2587, ADR-0024, ADR-0047) on PostgreSQL 17: the recorder sets and removes them (removal audited with
// ids only), a deal is checked through the CRM module and cannot be linked without it, a meeting has at most one deal, a party's, a deal's or an event's page reads only
// the meetings its viewer reads (a non-reader, a viewer and an agent get no row and no title of an attendees-only meeting), and deleting the meeting deletes its links.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type { Deal, MeetingLink, MeetingLinkSuggested, MeetingLinkTargets, MeetingOfTarget, ProjectMeeting } from '@ludy/kernel-contract';
import { DomainError, Runtime, defineQuery } from '@ludy/kernel-runtime';
import { crmCommands, crmQueries } from '@ludy/mod-crm';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SECRET_TITLE = 'Họp kín về lương của anh Tuấn';

suite('meeting links on PostgreSQL (#2587)', () => {
  const dbName = `ludy_test_meeting_links_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let db: ReturnType<typeof createDb>;
  let rt: Runtime;
  let rtNoCrm: Runtime;
  let orgId = '';
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const exec = <T>(who: string, name: string, input: unknown, runtime = rt) => runtime.execute<T>(name, input, { actor: asUser(who), orgId });
  const query = <T>(who: string, name: string, input: unknown, runtime = rt) => runtime.query<T>(name, input, { actor: asUser(who), orgId });
  const refuses = async (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => (error as { code?: string }).code ?? 'ERR');

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  const meeting = async (recorder: string, title: string, visibility: 'attendees' | 'org' = 'attendees'): Promise<string> => {
    const id = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
         VALUES ($1, $2, $3, 'vi', now(), $4, $5, 'ready', 'told_at_start', $4, now(), '1.0', current_date + 30, current_date + 365)`,
        [orgId, id, title, users[recorder], visibility],
      ),
    );
    return id;
  };
  const party = (name: string) => admin((c) => c.query<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, $2, 'organization') RETURNING id", [orgId, name]).then((r) => r.rows[0]!.id));
  const event = (who: string) =>
    admin((c) =>
      c.query<{ id: string }>(
        "INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, title, kind, created_by) VALUES ($1, $2, now(), now() + interval '1 hour', 'Asia/Ho_Chi_Minh', 'Gặp khách', 'manual', $2) RETURNING id",
        [orgId, users[who]],
      ).then((r) => r.rows[0]!.id),
    );
  const deal = async (who: string, partyId: string) => {
    await exec(who, 'crm.pipeline.setup', {});
    return (await exec<Deal>(who, 'crm.deal.create', { partyId, title: 'Gói kế toán năm', amount: '15000000', expectedClose: '2026-12-31' })).id;
  };
  const linkCount = (meetingId: string) => admin((c) => c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_meetings.meeting_link WHERE org_id = $1 AND meeting_id = $2', [orgId, meetingId]).then((r) => Number(r.rows[0]!.n)));
  const audits = (command: string, meetingId: string) =>
    admin((c) => c.query<{ detail: Record<string, unknown>; actor_id: string | null }>(`SELECT detail, actor_id FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = $2 AND detail ->> 'meetingId' = $3 ORDER BY occurred_at`, [orgId, command, meetingId]).then((r) => r.rows));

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
    const login = new URL(adminUrl);
    login.username = 'ludy_app';
    login.password = 'test-app-pw';
    pool = createPool({ connectionString: login.toString(), max: 4 });
    db = createDb(pool);
    rt = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands, ...crmCommands, ...meetingsCommands, ...projectsCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries, ...meetingsQueries, ...projectsQueries],
    });
    // A deployment without the CRM module (and without Projects): their queries are not installed.
    rtNoCrm = new Runtime(db, { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] });
    for (const key of ['owner', 'recorder', 'attendee', 'other', 'viewer']) {
      users[key] = await upsertIdentity(db, { issuer: 'links', subject: key, email: `${key}@links.test`, name: null });
    }
    orgId = (await createOrg(rt, asUser('owner'), 'Links')).orgId;
    await admin((c) =>
      c.query("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'member'), ($1, $5, 'viewer')", [orgId, users.recorder, users.attendee, users.other, users.viewer]),
    );
  }, 300_000);

  afterAll(async () => {
    await pool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('links a meeting to a party, a deal and a calendar event, and each target lists the meeting', async () => {
    const m = await meeting('recorder', 'Họp báo giá');
    const p = await party('Công ty ABC');
    const d = await deal('recorder', p);
    const e = await event('recorder');
    const linkParty = await exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: m, kind: 'party', targetId: p });
    const linkDeal = await exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: m, kind: 'deal', targetId: d });
    const linkEvent = await exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: m, kind: 'calendar_event', targetId: e });
    expect(linkParty).toMatchObject({ meetingId: m, kind: 'party', targetId: p, createdBy: users.recorder });
    expect(linkDeal).toMatchObject({ kind: 'deal', targetId: d });
    expect(linkEvent).toMatchObject({ kind: 'calendar_event', targetId: e });
    expect((await query<MeetingLink[]>('recorder', 'meetings.link.list', { meetingId: m })).map((l) => l.kind).sort()).toEqual(['calendar_event', 'deal', 'party']);
    // The list names a party and an event for display; a deal is named by the CRM module.
    const listed = await query<MeetingLink[]>('recorder', 'meetings.link.list', { meetingId: m });
    expect(listed.find((l) => l.kind === 'party')?.label).toBe('Công ty ABC');
    expect(listed.find((l) => l.kind === 'deal')?.label).toBeNull();
    for (const [kind, targetId] of [['party', p], ['deal', d], ['calendar_event', e]] as const) {
      const page = await query<MeetingOfTarget[]>('recorder', 'meetings.link.by_target', { kind, targetId });
      expect(page, kind).toEqual([expect.objectContaining({ meetingId: m, title: 'Họp báo giá', recorderUserId: users.recorder })]);
    }
    // The same link again is the same link: no second row, no second audit row.
    expect((await exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: m, kind: 'party', targetId: p })).id).toBe(linkParty.id);
    expect(await linkCount(m)).toBe(3);
    expect((await audits('meetings.link.add', m)).length).toBe(3);
  });

  it("Vy's suggestion names the contacts and deals the transcript says, for the recorder only, and links nothing", async () => {
    const m = await meeting('recorder', 'Họp với khách');
    const acme = await party('Công ty Á Châu');
    const quiet = await party('Công ty Không Nhắc');
    await party('AB');
    const d = await deal('recorder', acme);
    await exec('recorder', 'meetings.transcript.draft_store', {
      meetingId: m,
      segments: [
        { startSeconds: 0, endSeconds: 5, speakerLabel: 'A', text: 'Chào anh, bên công ty á châu muốn xem gói kế toán năm.' },
        { startSeconds: 5, endSeconds: 9, speakerLabel: 'B', text: 'Công ty Á Châu, đúng rồi. AB thì không liên quan.' },
      ],
    });
    const before = await linkCount(m);
    const got = await query<MeetingLinkSuggested>('recorder', 'meetings.link.suggest', { meetingId: m });
    expect(got.tainted).toBe(true);
    expect(got.ai).toBe('off');
    expect(got.parties).toEqual([{ partyId: acme, name: 'Công ty Á Châu', mentions: 2, invited: false }]);
    expect(got.parties.map((p) => p.partyId)).not.toContain(quiet);
    expect(got.deals).toEqual([expect.objectContaining({ dealId: d, partyId: acme })]);
    // It reads: no link was written.
    expect(await linkCount(m)).toBe(before);
    // Linked items are left out, and a meeting with a deal is offered no deal.
    await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'party', targetId: acme });
    await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'deal', targetId: d });
    expect(await query<MeetingLinkSuggested>('recorder', 'meetings.link.suggest', { meetingId: m })).toEqual({ tainted: true, ai: 'off', parties: [], deals: [] });
    // Nobody but the recorder gets a suggestion (or learns the meeting exists).
    expect(await refuses(query('attendee', 'meetings.link.suggest', { meetingId: m }))).toMatch(/FORBIDDEN|MEETING_NOT_FOUND/);
    expect(await refuses(query('other', 'meetings.link.suggest', { meetingId: m }))).toMatch(/FORBIDDEN|MEETING_NOT_FOUND/);
    expect(await refuses(query('viewer', 'meetings.link.suggest', { meetingId: m }))).not.toBeNull();
  });

  it('suggests the contacts and open deals the calendar invitees name, with no transcript, ahead of the names the transcript says, and links nothing (#6057)', async () => {
    const m = await meeting('recorder', 'Họp theo lịch');
    const invited = await party('Công ty Lời Mời');
    const named = await party('Công ty Chỉ Được Nhắc');
    const notInvited = await party('Công ty Không Mời');
    const email = 'lien.he@loimoi.test';
    await admin((c) => c.query('UPDATE ludy_kernel.party SET email = $3 WHERE org_id = $1 AND id = $2', [orgId, invited, email]));
    await admin((c) => c.query('UPDATE ludy_kernel.party SET email = $3 WHERE org_id = $1 AND id = $2', [orgId, notInvited, 'khac@khongmoi.test']));
    const invitedDeal = await deal('recorder', invited);
    // A member's own calendar event (read switched on) linked to a meeting, with the invitee's keyed email hash. A meeting has at most one linked event.
    const agenda = async (who: string, address: string, meetingId: string) => {
      const connectionId = randomUUID();
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_kernel.calendar_connection (org_id, id, user_id, provider, external_account, display_name, scopes, read_events)
           VALUES ($1, $2, $3, 'google', $4, $4, ARRAY['https://www.googleapis.com/auth/calendar.freebusy'], true)`,
          [orgId, connectionId, users[who], `${who}-${connectionId.slice(0, 6)}@gmail.test`],
        ),
      );
      await admin((c) =>
        c.query(
          `INSERT INTO ludy_meetings.calendar_agenda (org_id, id, connection_id, user_id, external_id, title, starts_at, ends_at, time_zone, invitee_count, meeting_id, attendee_email_hashes)
           VALUES ($1, $2, $3, $4, $5, 'Họp theo lịch', now(), now() + interval '30 minutes', 'Asia/Ho_Chi_Minh', 2, $6, ARRAY[ludy_kernel.email_exact_hash($7)])`,
          [orgId, randomUUID(), connectionId, users[who], `ev-${randomUUID().slice(0, 8)}`, meetingId, address],
        ),
      );
    };
    await agenda('recorder', email, m);
    // Another member's event is linked to another meeting of the recorder's and names another contact: it is never read for the recorder, so nothing is suggested from it.
    const other = await meeting('recorder', 'Họp lịch của người khác');
    await agenda('attendee', 'khac@khongmoi.test', other);
    expect(await query<MeetingLinkSuggested>('recorder', 'meetings.link.suggest', { meetingId: other })).toEqual({ tainted: true, ai: 'off', parties: [], deals: [] });

    // No transcript yet: the invitee's contact and its open deal are suggested, flagged as invited; another member's calendar is not read.
    const before = await linkCount(m);
    const first = await query<MeetingLinkSuggested>('recorder', 'meetings.link.suggest', { meetingId: m });
    expect(first.parties).toEqual([{ partyId: invited, name: 'Công ty Lời Mời', mentions: 0, invited: true }]);
    expect(first.deals).toEqual([{ dealId: invitedDeal, title: 'Gói kế toán năm', partyId: invited, partyName: 'Công ty Lời Mời', invited: true }]);
    expect(first.parties.map((p) => p.partyId)).not.toContain(notInvited);
    expect(await linkCount(m)).toBe(before);

    // With a transcript the invitee's contact stays first (with its mentions), and a contact only the transcript names follows it.
    await exec('recorder', 'meetings.transcript.draft_store', {
      meetingId: m,
      segments: [{ startSeconds: 0, endSeconds: 6, speakerLabel: 'A', text: 'Công ty Chỉ Được Nhắc hỏi giá, công ty lời mời đồng ý.' }],
    });
    const second = await query<MeetingLinkSuggested>('recorder', 'meetings.link.suggest', { meetingId: m });
    expect(second.parties).toEqual([
      { partyId: invited, name: 'Công ty Lời Mời', mentions: 1, invited: true },
      { partyId: named, name: 'Công ty Chỉ Được Nhắc', mentions: 1, invited: false },
    ]);

    // A linked contact is left out, but its open deal is still offered (the contact is the natural first click, #7441); a meeting with a deal is offered none.
    await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'party', targetId: invited });
    const contactOnly = await query<MeetingLinkSuggested>('recorder', 'meetings.link.suggest', { meetingId: m });
    expect(contactOnly.parties.map((p) => p.partyId)).toEqual([named]);
    expect(contactOnly.deals).toEqual([{ dealId: invitedDeal, title: 'Gói kế toán năm', partyId: invited, partyName: 'Công ty Lời Mời', invited: true }]);
    await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'deal', targetId: invitedDeal });
    const third = await query<MeetingLinkSuggested>('recorder', 'meetings.link.suggest', { meetingId: m });
    expect(third.parties.map((p) => p.partyId)).toEqual([named]);
    expect(third.deals).toEqual([]);

    // Without the CRM module nothing is suggested from the invitees and the answer does not fail; the transcript part still answers.
    const bare = await query<MeetingLinkSuggested>('recorder', 'meetings.link.suggest', { meetingId: m }, rtNoCrm);
    expect(bare.parties.every((p) => p.invited === false)).toBe(true);

    // A manual meeting linked only to a deal (with no calendar invitees) must NOT mark that deal's party as invited: true (#6669).
    const manualDealOnly = await meeting('recorder', 'Họp thủ công gắn cơ hội');
    await exec('recorder', 'meetings.link.add', { meetingId: manualDealOnly, kind: 'deal', targetId: invitedDeal });
    const manualSuggest = await query<MeetingLinkSuggested>('recorder', 'meetings.link.suggest', { meetingId: manualDealOnly });
    expect(manualSuggest.parties).toEqual([]);
    expect(manualSuggest.deals).toEqual([]);
  });

  it("Vy's suggestion offers no contact or deal the recorder cannot read, and no transcript but the recorder's own", async () => {
    const m = await meeting('recorder', 'Họp có khách ẩn');
    const visible = await party('Công ty Nhìn Thấy');
    const hidden = await party('Công ty Bị Ẩn');
    const hiddenDeal = await deal('recorder', hidden);
    await exec('recorder', 'meetings.transcript.draft_store', {
      meetingId: m,
      segments: [{ startSeconds: 0, endSeconds: 4, speakerLabel: 'A', text: 'Công ty Nhìn Thấy và Công ty Bị Ẩn đều có mặt, nói về gói kế toán năm.' }],
    });
    // A restrictive policy on party stands in for the legal-entity policy to come (#1538): the recorder's own reads do not see this row.
    await admin((c) => c.query(`CREATE POLICY test_hide_party_suggest ON ludy_kernel.party AS RESTRICTIVE FOR SELECT TO ludy_tenant USING (id <> '${hidden}'::uuid)`));
    try {
      const got = await query<MeetingLinkSuggested>('recorder', 'meetings.link.suggest', { meetingId: m });
      expect(got.parties.map((p) => p.partyId)).toEqual([visible]);
      expect(JSON.stringify(got)).not.toContain('Bị Ẩn');
      expect(got.deals.map((d) => d.dealId)).not.toContain(hiddenDeal);
    } finally {
      await admin((c) => c.query('DROP POLICY IF EXISTS test_hide_party_suggest ON ludy_kernel.party'));
    }
    // The transcript is the recorder's: a reader who may read the meeting still gets no suggestion from it.
    await admin((c) => c.query("INSERT INTO ludy_meetings.meeting_reader (org_id, meeting_id, user_id) VALUES ($1, $2, $3)", [orgId, m, users.attendee]));
    expect(await refuses(query('attendee', 'meetings.link.suggest', { meetingId: m }))).toBe('FORBIDDEN');
  });

  it("Vy's suggestion counts a repeated name, finds a capital Đ, offers no deal that is not open and nothing once the text period has ended", async () => {
    const m = await meeting('recorder', 'Họp lặp tên');
    const dong = await party('ĐÔNG PHƯƠNG');
    const d = await deal('recorder', dong);
    await exec('recorder', 'meetings.transcript.draft_store', {
      meetingId: m,
      segments: [{ startSeconds: 0, endSeconds: 4, speakerLabel: 'A', text: 'Đông Phương, đông phương, ĐÔNG PHƯƠNG đông phương. Gói kế toán năm.' }],
    });
    const got = await query<MeetingLinkSuggested>('recorder', 'meetings.link.suggest', { meetingId: m });
    expect(got.parties).toEqual([{ partyId: dong, name: 'ĐÔNG PHƯƠNG', mentions: 4, invited: false }]);
    expect(got.deals.map((x) => x.dealId)).toEqual([d]);
    // A deal that is lost is not offered.
    await exec('recorder', 'crm.deal.move', { dealId: d, version: 1, stageId: (await exec<Array<{ id: string; kind: string }>>('recorder', 'crm.pipeline.setup', {})).find((x) => x.kind === 'lost')?.id });
    expect((await query<MeetingLinkSuggested>('recorder', 'meetings.link.suggest', { meetingId: m })).deals).toEqual([]);
    // The sensitive read is audited like the transcript's own.
    const read = await admin((c) => c.query("SELECT 1 FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.link.suggest' AND detail ->> 'read' = 'sensitive'", [orgId]));
    expect(read.rowCount).toBeGreaterThan(0);
    // Past its text day the transcript is gone from the meeting: nothing is derived from it.
    await admin((c) => c.query('UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2', [orgId, m]));
    expect(await refuses(query('recorder', 'meetings.link.suggest', { meetingId: m }))).toBe('MEETING_NOT_FOUND');
  });

  it("reads the calendar invitees' contacts as the caller: a contact or a deal the recorder cannot read is not suggested, and an org without the CRM gets the transcript part only (#7440)", async () => {
    const m = await meeting('recorder', 'Họp lời mời ẩn');
    const shown = await party('Công ty Mời Thấy');
    const hiddenParty = await party('Công ty Mời Ẩn');
    const dealOnly = await party('Công ty Mời Cơ Hội Ẩn');
    for (const [id, address] of [[shown, 'thay@moi.test'], [hiddenParty, 'an@moi.test'], [dealOnly, 'codan@moi.test']] as const) {
      await admin((c) => c.query('UPDATE ludy_kernel.party SET email = $3 WHERE org_id = $1 AND id = $2', [orgId, id, address]));
    }
    const shownDeal = await deal('recorder', shown);
    const hiddenPartyDeal = await deal('recorder', hiddenParty);
    const hiddenDeal = await deal('recorder', dealOnly);
    // The recorder's own calendar event (read switched on), linked to the meeting, names the three contacts' addresses by their keyed hashes.
    const connectionId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.calendar_connection (org_id, id, user_id, provider, external_account, display_name, scopes, read_events)
         VALUES ($1, $2, $3, 'google', $4, $4, ARRAY['https://www.googleapis.com/auth/calendar.freebusy'], true)`,
        [orgId, connectionId, users.recorder, `recorder-${connectionId.slice(0, 6)}@gmail.test`],
      ),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_meetings.calendar_agenda (org_id, id, connection_id, user_id, external_id, title, starts_at, ends_at, time_zone, invitee_count, meeting_id, attendee_email_hashes)
         VALUES ($1, $2, $3, $4, $5, 'Họp lời mời ẩn', now(), now() + interval '30 minutes', 'Asia/Ho_Chi_Minh', 4, $6, ARRAY(SELECT ludy_kernel.email_exact_hash(a) FROM unnest($7::text[]) AS a))`,
        [orgId, randomUUID(), connectionId, users.recorder, `ev-${randomUUID().slice(0, 8)}`, m, ['thay@moi.test', 'an@moi.test', 'codan@moi.test']],
      ),
    );
    const partyIds = (got: MeetingLinkSuggested) => got.parties.map((x) => x.partyId).sort();
    const dealIds = (got: MeetingLinkSuggested) => got.deals.map((x) => x.dealId).sort();
    const suggest = () => query<MeetingLinkSuggested>('recorder', 'meetings.link.suggest', { meetingId: m });

    // Read in the recorder's own context all three contacts and their deals are offered, flagged as invited.
    const all = await suggest();
    expect(partyIds(all)).toEqual([shown, hiddenParty, dealOnly].sort());
    expect(all.parties.every((x) => x.invited)).toBe(true);
    expect(dealIds(all)).toEqual([shownDeal, hiddenPartyDeal, hiddenDeal].sort());

    // A contact the recorder cannot read is not offered, nor its deal, and its name is nowhere in the answer.
    await admin((c) => c.query(`CREATE POLICY test_hide_invited_party ON ludy_kernel.party AS RESTRICTIVE FOR SELECT TO ludy_tenant USING (id <> '${hiddenParty}'::uuid)`));
    try {
      const got = await suggest();
      expect(partyIds(got)).toEqual([shown, dealOnly].sort());
      expect(dealIds(got)).toEqual([shownDeal, hiddenDeal].sort());
      expect(JSON.stringify(got)).not.toContain('Mời Ẩn');
    } finally {
      await admin((c) => c.query('DROP POLICY IF EXISTS test_hide_invited_party ON ludy_kernel.party'));
    }

    // A deal the recorder cannot read is not offered, while its contact (whom they can read) still is.
    await admin((c) => c.query(`CREATE POLICY test_hide_invited_deal ON ludy_crm.deal AS RESTRICTIVE FOR SELECT TO ludy_tenant USING (id <> '${hiddenDeal}'::uuid)`));
    try {
      const got = await suggest();
      expect(partyIds(got)).toEqual([shown, hiddenParty, dealOnly].sort());
      expect(dealIds(got)).toEqual([shownDeal, hiddenPartyDeal].sort());
    } finally {
      await admin((c) => c.query('DROP POLICY IF EXISTS test_hide_invited_deal ON ludy_crm.deal'));
    }

    // An org that switched the CRM off gets no invitee suggestion and no error; the transcript part still answers.
    const named = await party('Công ty Chỉ Trong Bản Ghi');
    await exec('recorder', 'meetings.transcript.draft_store', { meetingId: m, segments: [{ startSeconds: 0, endSeconds: 6, speakerLabel: 'A', text: 'Công ty Chỉ Trong Bản Ghi hỏi giá.' }] });
    const mfa = { type: 'user' as const, userId: users.owner as string, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) };
    await rt.execute('kernel.org.set_app', { module: 'crm', enabled: false }, { actor: mfa, orgId });
    try {
      const off = await suggest();
      expect(off.parties).toEqual([{ partyId: named, name: 'Công ty Chỉ Trong Bản Ghi', mentions: 1, invited: false }]);
      expect(off.parties.every((x) => !x.invited)).toBe(true);
      expect(off.deals).toEqual([]);
    } finally {
      await rt.execute('kernel.org.set_app', { module: 'crm', enabled: true }, { actor: mfa, orgId });
    }
    // Switched back on, the invitees are offered again, ahead of the contact only the transcript names.
    const back = await suggest();
    expect(partyIds(back)).toEqual([shown, hiddenParty, dealOnly, named].sort());
    expect(back.parties.filter((x) => x.invited).map((x) => x.partyId).sort()).toEqual([shown, hiddenParty, dealOnly].sort());
    // Nothing was linked by any of the reads.
    expect(await linkCount(m)).toBe(0);
  });

  it("suggests the contact of a confirmed booking whose calendar event the meeting is linked to, to a recorder who may read that booking and to nobody else (#7440)", async () => {
    // A contact whose email is the visitor's address of a confirmed booking, with an open deal.
    const visitor = 'khach.dat.lich@booking.test';
    const contact = await party('Công ty Đặt Lịch');
    await admin((c) => c.query('UPDATE ludy_kernel.party SET email = $3 WHERE org_id = $1 AND id = $2', [orgId, contact, visitor]));
    const contactDeal = await deal('recorder', contact);
    // The booking: an event type led by the recorder, a confirmed booking of it, and the event it holds on the recorder's own calendar (days away from the other cases' events).
    const typeId = await admin((c) =>
      c.query<{ id: string }>(`INSERT INTO ludy_crm.event_type (org_id, slug, title, duration_min, host_user_id, created_by) VALUES ($1, $2, 'Tư vấn', 30, $3, $3) RETURNING id`, [orgId, `tu-van-${randomUUID().slice(0, 8)}`, users.recorder]).then((r) => r.rows[0]!.id),
    );
    const heldEvent = await admin((c) =>
      c
        .query<{ id: string }>(
          `INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, title, kind, created_by) VALUES ($1, $2, now() + interval '3 days', now() + interval '3 days 1 hour', 'Asia/Ho_Chi_Minh', 'Tư vấn', 'manual', $2) RETURNING id`,
          [orgId, users.recorder],
        )
        .then((r) => r.rows[0]!.id),
    );
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_crm.booking (org_id, event_type_id, starts_at, ends_at, status, calendar_event_id, visitor_name, email, time_zone)
         VALUES ($1, $2, now() + interval '3 days', now() + interval '3 days 30 minutes', 'confirmed', $3, 'Chị Mai', $4, 'Asia/Ho_Chi_Minh')`,
        [orgId, typeId, heldEvent, visitor],
      ),
    );
    const suggest = (who: string, meetingId: string) => query<MeetingLinkSuggested>(who, 'meetings.link.suggest', { meetingId });
    const linkEvent = (meetingId: string, who: string) =>
      admin((c) => c.query('INSERT INTO ludy_meetings.meeting_link (org_id, meeting_id, calendar_event_id, created_by) VALUES ($1, $2, $3, $4)', [orgId, meetingId, heldEvent, users[who]]));

    // The recorder who leads the type: the meeting is linked to the booking's event by the command, and the booking's contact and its open deal are suggested as invited, with no transcript.
    const mine = await meeting('recorder', 'Họp từ lịch hẹn');
    await exec('recorder', 'meetings.link.add', { meetingId: mine, kind: 'calendar_event', targetId: heldEvent });
    const got = await suggest('recorder', mine);
    expect(got.parties).toEqual([{ partyId: contact, name: 'Công ty Đặt Lịch', mentions: 0, invited: true }]);
    expect(got.deals).toEqual([expect.objectContaining({ dealId: contactDeal, partyId: contact, invited: true })]);
    expect(await linkCount(mine)).toBe(1);

    // An owner reads every booking of the org, so the same meeting of an owner is offered the same contact; another member who neither leads the type nor owns the event reads no such booking and is offered nothing.
    const ownerMeeting = await meeting('owner', 'Họp của chủ sở hữu');
    await linkEvent(ownerMeeting, 'owner');
    expect(
      (await suggest('owner', ownerMeeting)).parties.map((x) => [x.partyId, x.invited]),
    ).toEqual([[contact, true]]);
    const strangerMeeting = await meeting('attendee', 'Họp của người không phụ trách');
    await linkEvent(strangerMeeting, 'attendee');
    expect(await suggest('attendee', strangerMeeting)).toEqual({ tainted: true, ai: 'off', parties: [], deals: [] });

    // A cancelled booking is not a reason to suggest its contact.
    await admin((c) => c.query(`UPDATE ludy_crm.booking SET status = 'cancelled', cancelled_at = now() WHERE org_id = $1 AND calendar_event_id = $2`, [orgId, heldEvent]));
    expect(await suggest('recorder', mine)).toEqual({ tainted: true, ai: 'off', parties: [], deals: [] });
    expect(await linkCount(ownerMeeting)).toBe(1);
  });

  it('allows one deal per meeting and refuses a target that is not there', async () => {
    const m = await meeting('recorder', 'Họp hai cơ hội');
    const p = await party('Công ty XYZ');
    const d1 = await deal('recorder', p);
    const d2 = await deal('recorder', p);
    await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'deal', targetId: d1 });
    expect(await refuses(exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'deal', targetId: d2 }))).toBe('MEETING_HAS_DEAL');
    // Two parties are fine.
    await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'party', targetId: p });
    await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'party', targetId: await party('Công ty thứ hai') });
    expect(await refuses(exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'party', targetId: randomUUID() }))).toBe('LINK_TARGET_NOT_FOUND');
    expect(await refuses(exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'deal', targetId: randomUUID() }))).toBe('LINK_TARGET_NOT_FOUND');
    expect(await refuses(exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'calendar_event', targetId: randomUUID() }))).toBe('LINK_TARGET_NOT_FOUND');
    // Someone else's calendar event is not the recorder's to link (the calendar's own policy hides it).
    expect(await refuses(exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'calendar_event', targetId: await event('other') }))).toBe('LINK_TARGET_NOT_FOUND');
    expect(await linkCount(m)).toBe(3);
  });

  it('refuses a non-manual calendar block as the meeting\'s event, and replaces the link to a deleted deal', async () => {
    const m = await meeting('recorder', 'Họp lịch đồng bộ');
    // Only an event the recorder made (manual or a booking's) can be the meeting's: a time-off block, like a synced busy block (kinds the calendar rewrites), cannot.
    const timeOff = await admin((c) =>
      c.query<{ id: string }>(
        "INSERT INTO ludy_kernel.calendar_event (org_id, user_id, starts_at, ends_at, time_zone, title, kind, created_by) VALUES ($1, $2, now(), now() + interval '1 hour', 'Asia/Ho_Chi_Minh', NULL, 'time_off', $2) RETURNING id",
        [orgId, users.recorder],
      ).then((r) => r.rows[0]!.id),
    );
    expect(await refuses(exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'calendar_event', targetId: timeOff }))).toBe('LINK_TARGET_NOT_FOUND');
    // A deal that is deleted leaves its link: a new deal replaces it instead of being refused.
    const p = await party('Công ty có cơ hội bị xóa');
    const d1 = await deal('recorder', p);
    const first = await exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: m, kind: 'deal', targetId: d1 });
    await exec('recorder', 'crm.deal.delete', { dealId: d1, version: 1 });
    const d2 = await deal('recorder', p);
    expect((await exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: m, kind: 'deal', targetId: d2 })).targetId).toBe(d2);
    // The audit of that add names the link that went and its deal apart from the new link (#5933).
    const droppedDeal = (await audits('meetings.link.add', m)).filter((a) => a.detail.removed === true);
    expect(droppedDeal).toHaveLength(1);
    expect(droppedDeal[0]!.detail).toMatchObject({ kind: 'deal', reason: 'DEAL_DELETED', droppedLinkId: first.id, droppedTargetId: d1 });
    expect((await query<MeetingLink[]>('recorder', 'meetings.link.list', { meetingId: m })).filter((l) => l.kind === 'deal').map((l) => l.targetId)).toEqual([d2]);
  });

  it('cannot link a deal in a deployment without the CRM module', async () => {
    const m = await meeting('recorder', 'Họp không CRM');
    expect(await refuses(exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'deal', targetId: randomUUID() }, rtNoCrm))).toBe('DEAL_LINK_UNAVAILABLE');
    // A party still links.
    await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'party', targetId: await party('Công ty không CRM') }, rtNoCrm);
    expect(await linkCount(m)).toBe(1);
  });

  it('is the recorder\'s to set and remove: a reader, a non-reader and a viewer are refused', async () => {
    const m = await meeting('recorder', 'Họp của người ghi');
    const p = await party('Công ty riêng');
    await exec('recorder', 'meetings.reader.add', { meetingId: m, userId: users.attendee });
    expect(await refuses(exec('attendee', 'meetings.link.add', { meetingId: m, kind: 'party', targetId: p }))).toBe('FORBIDDEN');
    // A member who does not read the meeting cannot tell it exists.
    expect(await refuses(exec('other', 'meetings.link.add', { meetingId: m, kind: 'party', targetId: p }))).toBe('MEETING_NOT_FOUND');
    expect(await refuses(exec('viewer', 'meetings.link.add', { meetingId: m, kind: 'party', targetId: p }))).toBe('FORBIDDEN');
    // The owner of the org does not read an attendees-only meeting either, so cannot link or unlink it.
    expect(await refuses(exec('owner', 'meetings.link.add', { meetingId: m, kind: 'party', targetId: p }))).toBe('MEETING_NOT_FOUND');
    const link = await exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: m, kind: 'party', targetId: p });
    expect(await refuses(exec('attendee', 'meetings.link.remove', { meetingId: m, linkId: link.id }))).toBe('FORBIDDEN');
    expect(await refuses(exec('other', 'meetings.link.remove', { meetingId: m, linkId: link.id }))).toBe('MEETING_NOT_FOUND');
    expect(await linkCount(m)).toBe(1);
  });

  it('removes a link with an audit row of ids only, and refuses one that is not there', async () => {
    const m = await meeting('recorder', SECRET_TITLE);
    const p = await party('Công ty gỡ liên kết');
    const link = await exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: m, kind: 'party', targetId: p });
    expect(await exec('recorder', 'meetings.link.remove', { meetingId: m, linkId: link.id })).toEqual({ meetingId: m, linkId: link.id, removed: true });
    expect(await linkCount(m)).toBe(0);
    expect(await refuses(exec('recorder', 'meetings.link.remove', { meetingId: m, linkId: link.id }))).toBe('LINK_NOT_FOUND');
    const removed = await audits('meetings.link.remove', m);
    expect(removed).toHaveLength(1);
    expect(removed[0]).toMatchObject({ actor_id: users.recorder, detail: { meetingId: m, linkId: link.id, kind: 'party', targetId: p, removed: true } });
    // Neither audit row holds the title.
    for (const row of [...removed, ...(await audits('meetings.link.add', m))]) expect(JSON.stringify(row.detail)).not.toContain('lương');
  });

  it('shows a target\'s page only the meetings its viewer reads: no row and no title of an attendees-only meeting for anyone else', async () => {
    const p = await party('Công ty trang khách');
    const d = await deal('recorder', p);
    const secret = await meeting('recorder', SECRET_TITLE, 'attendees');
    const shared = await meeting('recorder', 'Họp chung', 'org');
    // Both meetings are linked to the party and the deal.
    for (const m of [secret, shared]) {
      await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'deal', targetId: d });
      await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'party', targetId: p });
    }
    const seen = async (who: string) => (await query<MeetingOfTarget[]>(who, 'meetings.link.by_target', { kind: 'party', targetId: p })).map((r) => r.title).sort();
    // The recorder reads both. A member who is not a reader reads the shared one only, the owner too (an owner has no extra right to an attendees-only meeting).
    expect(await seen('recorder')).toEqual(['Họp chung', SECRET_TITLE].sort());
    expect(await seen('other')).toEqual(['Họp chung']);
    expect(await seen('owner')).toEqual(['Họp chung']);
    const dealPage = async (who: string) => (await query<MeetingOfTarget[]>(who, 'meetings.link.by_target', { kind: 'deal', targetId: d })).map((r) => r.title).sort();
    // The deal page, which is the acceptance criterion: its readers see their meetings, and nobody else sees a row or a title of the others.
    expect(await dealPage('recorder')).toEqual(['Họp chung', SECRET_TITLE].sort());
    expect(await dealPage('other')).toEqual(['Họp chung']);
    expect(await dealPage('owner')).toEqual(['Họp chung']);
    expect(JSON.stringify(await dealPage('other'))).not.toContain('lương');
    // A reader added by the recorder sees it; one removed no longer does.
    await exec('recorder', 'meetings.reader.add', { meetingId: secret, userId: users.attendee });
    expect(await seen('attendee')).toEqual(['Họp chung', SECRET_TITLE].sort());
    expect(await dealPage('attendee')).toEqual(['Họp chung', SECRET_TITLE].sort());
    await exec('recorder', 'meetings.reader.remove', { meetingId: secret, userId: users.attendee });
    expect(await seen('attendee')).toEqual(['Họp chung']);
    // The links of a meeting are its readers' alone as well.
    expect(await query<MeetingLink[]>('other', 'meetings.link.list', { meetingId: secret })).toEqual([]);
    // A viewer and an agent (any other actor) read nothing at all.
    expect(await refuses(query('viewer', 'meetings.link.by_target', { kind: 'party', targetId: p }))).toBe('FORBIDDEN');
    expect(await refuses(rt.query('meetings.link.by_target', { kind: 'party', targetId: p }, { actor: { type: 'system', component: 'test' }, orgId }))).not.toBeNull();
    // Another org reads none of it.
    const otherOrg = (await createOrg(rt, asUser('other'), 'Another')).orgId;
    expect(await rt.query('meetings.link.by_target', { kind: 'party', targetId: p }, { actor: asUser('other'), orgId: otherOrg })).toEqual([]);
  });

  it('deletes the links with the meeting', async () => {
    const m = await meeting('recorder', 'Họp sắp xóa');
    await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'party', targetId: await party('Công ty xóa') });
    expect(await linkCount(m)).toBe(1);
    await exec('recorder', 'meetings.meeting.delete', { meetingId: m });
    expect(await linkCount(m)).toBe(0);
  });

  it('links a meeting to a project (#5887): one project a meeting, checked through the Projects module as the caller, and gone with the meeting', async () => {
    const m = await meeting('recorder', 'Họp khởi động dự án', 'org');
    const project = (await exec<{ projectId: string }>('recorder', 'projects.project.create', { name: 'Dự án website', visibility: 'org' })).projectId;
    const link = await exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: m, kind: 'project', targetId: project });
    expect(link).toMatchObject({ meetingId: m, kind: 'project', targetId: project, createdBy: users.recorder });
    expect((await query<MeetingLink[]>('recorder', 'meetings.link.list', { meetingId: m })).map((l) => l.kind)).toEqual(['project']);
    // The same link again is the same link; a second project is refused until the first is removed.
    expect((await exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: m, kind: 'project', targetId: project })).id).toBe(link.id);
    const second = (await exec<{ projectId: string }>('recorder', 'projects.project.create', { name: 'Dự án hai', visibility: 'org' })).projectId;
    expect(await refuses(exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'project', targetId: second }))).toBe('MEETING_HAS_PROJECT');
    expect(await linkCount(m)).toBe(1);
    // A project that is not there, one the recorder cannot open (a private project of another member) and a deployment without Projects are each refused with their own word.
    const m2 = await meeting('recorder', 'Họp thứ hai', 'org');
    expect(await refuses(exec('recorder', 'meetings.link.add', { meetingId: m2, kind: 'project', targetId: randomUUID() }))).toBe('LINK_TARGET_NOT_FOUND');
    const secret = (await exec<{ projectId: string }>('other', 'projects.project.create', { name: 'Dự án riêng', visibility: 'private', memberUserIds: [] })).projectId;
    expect(await refuses(exec('recorder', 'meetings.link.add', { meetingId: m2, kind: 'project', targetId: secret }))).toBe('LINK_TARGET_NOT_FOUND');
    expect(await refuses(exec('recorder', 'meetings.link.add', { meetingId: m2, kind: 'project', targetId: project }, rtNoCrm))).toBe('PROJECT_LINK_UNAVAILABLE');
    expect(await linkCount(m2)).toBe(0);
    // Only the recorder links, as for every kind.
    expect(await refuses(exec('attendee', 'meetings.link.add', { meetingId: m2, kind: 'project', targetId: project }))).toMatch(/FORBIDDEN|MEETING_NOT_FOUND/);
    // Removal is audited with ids only, and the link goes with the meeting.
    await exec('recorder', 'meetings.link.remove', { meetingId: m, linkId: link.id });
    expect(await linkCount(m)).toBe(0);
    await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'project', targetId: project });
    await exec('recorder', 'meetings.meeting.delete', { meetingId: m });
    expect(await linkCount(m)).toBe(0);
    // A link whose project the recorder can no longer open (here a private project of another member, written in by the admin) is dropped when the recorder links another project, and the audit names it as
    // a project not open to the recorder, never as a deletion (the module does not say whether it is gone or only closed).
    const closed = (await exec<{ projectId: string }>('other', 'projects.project.create', { name: 'Dự án đã đóng với người ghi', visibility: 'private', memberUserIds: [] })).projectId;
    const m3 = await meeting('recorder', 'Họp có liên kết dự án không còn mở được');
    const closedLinkId = randomUUID();
    await admin((c) => c.query('INSERT INTO ludy_meetings.meeting_link (org_id, id, meeting_id, project_id, created_by) VALUES ($1, $2, $3, $4, $5)', [orgId, closedLinkId, m3, closed, users.recorder]));
    await exec('recorder', 'meetings.link.add', { meetingId: m3, kind: 'project', targetId: project });
    expect(await linkCount(m3)).toBe(1);
    const dropped = (await audits('meetings.link.add', m3)).filter((a) => a.detail.removed === true);
    expect(dropped).toHaveLength(1);
    // The command's audit rows are one detail (a later field wins), so the dropped link's ids carry their own names (#5933): the row names which link and which project went.
    expect(dropped[0]!.detail).toMatchObject({ kind: 'project', removed: true, reason: 'PROJECT_NOT_OPEN', droppedLinkId: closedLinkId, droppedTargetId: closed });
  });

  it('draws the project card from the meetings its viewer reads, with the counts of published decisions and still-open items (#5887)', async () => {
    const project = (await exec<{ projectId: string }>('recorder', 'projects.project.create', { name: 'Dự án có họp', visibility: 'org' })).projectId;
    const shared = await meeting('recorder', 'Họp chung của dự án', 'org');
    const closed = await meeting('recorder', SECRET_TITLE, 'attendees');
    for (const m of [shared, closed]) await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'project', targetId: project });
    await admin(async (c) => {
      // The shared meeting: two published decisions (one blank), a draft decision that is not counted, one published item still open and one draft item that is not counted.
      await c.query(`INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage) VALUES ($1, $2, 'Tóm tắt', '["Chốt phạm vi", "  "]'::jsonb, 'manual', 'published')`, [orgId, shared]);
      await c.query(`INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage) VALUES ($1, $2, 'Nháp', '["Chỉ là nháp"]'::jsonb, 'manual', 'draft')`, [orgId, shared]);
      for (const stage of ['published', 'draft']) {
        await c.query(
          `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, stage, status, task_id, tainted, transcript_seconds)
           VALUES ($1, $2, $3, $4, 'Lan', $5, 'thứ sáu', $6, 'suggested', NULL, false, 10)`,
          [orgId, randomUUID(), shared, `Việc ${stage}`, users.recorder, stage],
        );
      }
    });
    const card = async (who: string) => query<ProjectMeeting[]>(who, 'meetings.link.project_card', { projectId: project });
    // The recorder reads both meetings; the shared one carries its counts, counts per meeting.
    const mine = await card('recorder');
    expect(mine.map((r) => r.title).sort()).toEqual([SECRET_TITLE, 'Họp chung của dự án'].sort());
    expect(mine.find((r) => r.meetingId === shared)).toMatchObject({ decisions: 1, openItems: 1, visibility: 'org' });
    expect(mine.find((r) => r.meetingId === closed)).toMatchObject({ decisions: 0, openItems: 0 });
    // Another member reads the org-shared meeting only: no row and no title of the attendees-only one.
    const theirs = await card('other');
    expect(theirs.map((r) => r.meetingId)).toEqual([shared]);
    expect(JSON.stringify(theirs)).not.toContain('lương');
    // A project the caller cannot open has no card, as one with no meetings (the link of a private project is not confirmed): the owner of a private project links to it, a member outside it reads [].
    const hidden = (await exec<{ projectId: string }>('other', 'projects.project.create', { name: 'Dự án kín', visibility: 'private', memberUserIds: [] })).projectId;
    const hiddenMeeting = await meeting('other', 'Họp của dự án kín', 'org');
    await exec('other', 'meetings.link.add', { meetingId: hiddenMeeting, kind: 'project', targetId: hidden });
    expect((await query<ProjectMeeting[]>('other', 'meetings.link.project_card', { projectId: hidden })).map((r) => r.meetingId)).toEqual([hiddenMeeting]);
    expect(await query<ProjectMeeting[]>('recorder', 'meetings.link.project_card', { projectId: hidden })).toEqual([]);
    // The generic page of the kind answers the same way: the owner lists the meeting, a member outside the private project learns neither its id nor its meetings.
    expect((await query<MeetingOfTarget[]>('other', 'meetings.link.by_target', { kind: 'project', targetId: hidden })).map((r) => r.meetingId)).toEqual([hiddenMeeting]);
    expect(await query<MeetingOfTarget[]>('recorder', 'meetings.link.by_target', { kind: 'project', targetId: hidden })).toEqual([]);
    // A deployment without Projects lists nothing for a project, as for one with no meetings.
    expect(await rtNoCrm.query('meetings.link.by_target', { kind: 'project', targetId: project }, { actor: asUser('recorder'), orgId })).toEqual([]);
    // A viewer and a project with no linked meeting get nothing (a viewer is refused as for every target page).
    expect(await refuses(card('viewer'))).toBe('FORBIDDEN');
    expect(await query<ProjectMeeting[]>('recorder', 'meetings.link.project_card', { projectId: randomUUID() })).toEqual([]);
    // The page of the kind lists the same meetings through the generic query.
    expect((await query<MeetingOfTarget[]>('other', 'meetings.link.by_target', { kind: 'project', targetId: project })).map((r) => r.meetingId)).toEqual([shared]);
  });

  it('lists a meeting with no start time under the day it was made, and leaves out one past its text day, on the card and on the page of the kind (#7515, #7516)', async () => {
    const project = (await exec<{ projectId: string }>('recorder', 'projects.project.create', { name: 'Dự án ngày họp', visibility: 'org' })).projectId;
    const live = await meeting('recorder', 'Họp còn hạn', 'org');
    const undated = await meeting('recorder', 'Họp chưa có giờ bắt đầu', 'org');
    const expired = await meeting('recorder', 'Họp quá hạn lưu văn bản', 'org');
    for (const m of [live, undated, expired]) await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'project', targetId: project });
    // One meeting has no start time, so its day is the day it was made; another is past its text day, which the nightly job has not run for.
    await admin((c) => c.query("UPDATE ludy_meetings.meeting SET started_at = NULL, created_at = '2026-03-04T05:06:07Z' WHERE org_id = $1 AND id = $2", [orgId, undated]));
    await admin((c) => c.query('UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2', [orgId, expired]));
    const card = await query<ProjectMeeting[]>('recorder', 'meetings.link.project_card', { projectId: project });
    // The newest first, the undated one with its creation day (never without a day), and no row, no title of the expired one.
    expect(card.map((r) => r.meetingId)).toEqual([live, undated]);
    expect(card[1]).toMatchObject({ title: 'Họp chưa có giờ bắt đầu', startedAt: '2026-03-04T05:06:07.000Z' });
    expect(card[0]!.startedAt).toEqual(expect.any(String));
    expect(JSON.stringify(card)).not.toContain('quá hạn');
    // The page of the kind leaves the expired meeting out the same way.
    const page = await query<MeetingOfTarget[]>('recorder', 'meetings.link.by_target', { kind: 'project', targetId: project });
    expect(page.map((r) => r.meetingId)).toEqual([live, undated]);
    expect(JSON.stringify(page)).not.toContain('quá hạn');
  });

  it("gives a contact's and a deal's meetings the counts of the project's card: published decisions and published open items, per meeting, only for the meetings the caller reads (L47)", async () => {
    const p = await party('Công ty Số Đếm');
    const d = await deal('recorder', p);
    const shared = await meeting('recorder', 'Họp có quyết định', 'org');
    const quiet = await meeting('recorder', 'Họp chưa có kết quả', 'org');
    const closed = await meeting('recorder', SECRET_TITLE, 'attendees');
    for (const m of [shared, quiet, closed]) {
      await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'party', targetId: p });
      await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'deal', targetId: d });
    }
    await admin(async (c) => {
      // The shared meeting: two published decisions (one blank), a draft decision that is not counted, one published item still open and one draft item that is not counted. The attendees-only one has its own.
      await c.query(`INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage) VALUES ($1, $2, 'Tóm tắt', '["Chốt giá", "Chốt ngày", "  "]'::jsonb, 'manual', 'published')`, [orgId, shared]);
      await c.query(`INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage) VALUES ($1, $2, 'Nháp', '["Chỉ là nháp"]'::jsonb, 'manual', 'draft')`, [orgId, shared]);
      await c.query(`INSERT INTO ludy_meetings.meeting_result (org_id, meeting_id, summary, decisions, feature, stage) VALUES ($1, $2, 'Kín', '["Chuyện nội bộ"]'::jsonb, 'manual', 'published')`, [orgId, closed]);
      for (const stage of ['published', 'draft']) {
        await c.query(
          `INSERT INTO ludy_meetings.action_item (org_id, id, meeting_id, title, who_drafted, who_parsed, when_drafted, stage, status, task_id, tainted, transcript_seconds)
           VALUES ($1, $2, $3, $4, 'Lan', $5, 'thứ sáu', $6, 'suggested', NULL, false, 10)`,
          [orgId, randomUUID(), shared, `Việc ${stage}`, users.recorder, stage],
        );
      }
    });
    for (const [kind, targetId] of [['party', p], ['deal', d]] as const) {
      // The recorder reads all three: counts per meeting, zero where nothing is published.
      const mine = await query<MeetingOfTarget[]>('recorder', 'meetings.link.by_target', { kind, targetId });
      expect(mine.find((r) => r.meetingId === shared), kind).toMatchObject({ decisions: 2, openItems: 1 });
      expect(mine.find((r) => r.meetingId === quiet), kind).toMatchObject({ decisions: 0, openItems: 0 });
      expect(mine.find((r) => r.meetingId === closed), kind).toMatchObject({ decisions: 1, openItems: 0 });
      // Another member reads the org-shared meetings only: no row, no title and no count of the attendees-only one.
      const theirs = await query<MeetingOfTarget[]>('other', 'meetings.link.by_target', { kind, targetId });
      expect(theirs.map((r) => r.meetingId).sort(), kind).toEqual([quiet, shared].sort());
      expect(theirs.find((r) => r.meetingId === shared), kind).toMatchObject({ decisions: 2, openItems: 1 });
      expect(JSON.stringify(theirs)).not.toContain('Chuyện nội bộ');
      expect(JSON.stringify(theirs)).not.toContain(SECRET_TITLE);
    }
    // No text of a decision or an item reaches the answer, only the numbers.
    expect(JSON.stringify(await query<MeetingOfTarget[]>('recorder', 'meetings.link.by_target', { kind: 'party', targetId: p }))).not.toContain('Chốt giá');
    // The card of a project and this page say the same numbers (one helper).
    const project = (await exec<{ projectId: string }>('recorder', 'projects.project.create', { name: 'Dự án đếm', visibility: 'org' })).projectId;
    await exec('recorder', 'meetings.link.add', { meetingId: shared, kind: 'project', targetId: project });
    const card = await query<ProjectMeeting[]>('recorder', 'meetings.link.project_card', { projectId: project });
    const page = await query<MeetingOfTarget[]>('recorder', 'meetings.link.by_target', { kind: 'project', targetId: project });
    expect(page.map((r) => [r.meetingId, r.decisions, r.openItems])).toEqual(card.map((r) => [r.meetingId, r.decisions, r.openItems]));
  });

  it('lists active readable projects and caller-recorded non-expired customers for pre-tagging, and links atomically on create (#8723)', async () => {
    const activeProject = (await exec<{ projectId: string }>('recorder', 'projects.project.create', { name: 'Dự án đang chạy', visibility: 'org' })).projectId;
    const archivedProject = (await exec<{ projectId: string }>('recorder', 'projects.project.create', { name: 'Dự án đã lưu trữ', visibility: 'org' })).projectId;
    await exec('recorder', 'projects.project.archive', { projectId: archivedProject });
    const privateProject = (await exec<{ projectId: string }>('other', 'projects.project.create', { name: 'Dự án riêng người khác', visibility: 'private', memberUserIds: [] })).projectId;

    const myCustomer = await party('Khách hàng A');
    const otherRecorderCustomer = await party('Khách hàng của người khác');
    const expiredCustomer = await party('Khách hàng đã hết hạn');
    const dupCustomer = await party('Khách hàng trùng');

    const myLive = await meeting('recorder', 'Họp gần đây', 'attendees');
    const myExpired = await meeting('recorder', 'Họp đã hết hạn', 'attendees');
    const othersMeeting = await meeting('other', 'Họp của người khác', 'org');
    await exec('recorder', 'meetings.link.add', { meetingId: myLive, kind: 'party', targetId: myCustomer });
    await exec('recorder', 'meetings.link.add', { meetingId: myLive, kind: 'party', targetId: dupCustomer });
    // Merged into another customer after it was linked (a new link to a duplicate is refused, #8874): the picker must not offer it.
    await admin((c) => c.query('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [orgId, dupCustomer, myCustomer]));
    await exec('recorder', 'meetings.link.add', { meetingId: myExpired, kind: 'party', targetId: expiredCustomer });
    await exec('other', 'meetings.link.add', { meetingId: othersMeeting, kind: 'party', targetId: otherRecorderCustomer });
    await admin((c) => c.query('UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2', [orgId, myExpired]));

    const targets = await query<MeetingLinkTargets>('recorder', 'meetings.meeting.link_targets', {});
    expect(targets.projects.map((p) => p.id)).toContain(activeProject);
    expect(targets.projects.map((p) => p.id)).not.toContain(archivedProject);
    expect(targets.projects.map((p) => p.id)).not.toContain(privateProject);
    expect(targets.parties.map((p) => p.id)).toContain(myCustomer);
    expect(targets.parties.map((p) => p.id)).not.toContain(otherRecorderCustomer);
    expect(targets.parties.map((p) => p.id)).not.toContain(expiredCustomer);
    expect(targets.parties.map((p) => p.id)).not.toContain(dupCustomer);

    // Without Projects module installed, projects is empty and parties still returns cleanly.
    const noProjects = await query<MeetingLinkTargets>('recorder', 'meetings.meeting.link_targets', {}, rtNoCrm);
    expect(noProjects.projects).toEqual([]);
    expect(noProjects.parties.map((p) => p.id)).toContain(myCustomer);

    // Atomic create with projectId + partyId links both rows and audits ids only.
    const created = await exec<{ meetingId: string }>('recorder', 'meetings.meeting.create', {
      title: 'Họp tạo kèm gắn nhanh',
      consentMethod: 'told_at_start',
      visibility: 'attendees',
      language: 'vi',
      keepVideo: false,
      projectId: activeProject,
      partyId: myCustomer,
    });
    const links = await query<MeetingLink[]>('recorder', 'meetings.link.list', { meetingId: created.meetingId });
    expect(links.map((l) => [l.kind, l.targetId]).sort()).toEqual([
      ['party', myCustomer],
      ['project', activeProject],
    ]);

    // Refuses projectId when Projects module is absent and refuses viewer role.
    expect(
      await refuses(
        exec('recorder', 'meetings.meeting.create', { title: 'Họp không có Projects', consentMethod: 'told_at_start', projectId: activeProject }, rtNoCrm),
      ),
    ).toBe('PROJECT_LINK_UNAVAILABLE');
    expect(await refuses(query('viewer', 'meetings.meeting.link_targets', {}))).toBe('FORBIDDEN');
  });

  it('does not list, link or pre-tag a customer erased on request (#8858)', async () => {
    const erased = await party('Khách sẽ bị xóa');
    const kept = await party('Khách còn lại');
    const linkedMeeting = await meeting('recorder', 'Họp có khách sắp xóa', 'attendees');
    await exec('recorder', 'meetings.link.add', { meetingId: linkedMeeting, kind: 'party', targetId: erased });
    await exec('recorder', 'meetings.link.add', { meetingId: linkedMeeting, kind: 'party', targetId: kept });
    const before = await query<MeetingLinkTargets>('recorder', 'meetings.meeting.link_targets', {});
    expect(before.parties.map((p) => p.id)).toContain(erased);

    // Erasure keeps the row and the existing link, and replaces the name.
    await admin((c) => c.query("UPDATE ludy_kernel.party SET erased_at = now(), name = 'Đã xóa theo yêu cầu' WHERE org_id = $1 AND id = $2", [orgId, erased]));

    const after = await query<MeetingLinkTargets>('recorder', 'meetings.meeting.link_targets', {});
    expect(after.parties.map((p) => p.id)).not.toContain(erased);
    expect(after.parties.map((p) => p.id)).toContain(kept);

    const meetingsBefore = Number((await admin((c) => c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_meetings.meeting WHERE org_id = $1', [orgId]))).rows[0]!.n);
    expect(
      await refuses(exec('recorder', 'meetings.meeting.create', { title: 'Họp khách đã xóa', consentMethod: 'told_at_start', partyId: erased })),
    ).toBe('LINK_TARGET_NOT_FOUND');
    const meetingsAfter = Number((await admin((c) => c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_meetings.meeting WHERE org_id = $1', [orgId]))).rows[0]!.n);
    expect(meetingsAfter).toBe(meetingsBefore);

    const another = await meeting('recorder', 'Họp muốn gắn khách đã xóa', 'attendees');
    expect(await refuses(exec('recorder', 'meetings.link.add', { meetingId: another, kind: 'party', targetId: erased }))).toBe('LINK_TARGET_NOT_FOUND');
    const ok = await exec<{ meetingId: string }>('recorder', 'meetings.meeting.create', { title: 'Họp khách còn', consentMethod: 'told_at_start', partyId: kept });
    expect(ok.meetingId).toBeTruthy();
  });

  it('refuses a merged duplicate party as a link target, as the create pre-tag does (#8874)', async () => {
    const survivor = await party('Công ty Gốc');
    const duplicate = await party('Công ty Gốc (trùng)');
    await admin((c) => c.query('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [orgId, duplicate, survivor]));
    const m = await meeting('recorder', 'Họp gắn bản trùng', 'attendees');
    expect(await refuses(exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'party', targetId: duplicate }))).toBe('LINK_TARGET_NOT_FOUND');
    expect(await refuses(exec('recorder', 'meetings.meeting.create', { title: 'Họp tạo gắn bản trùng', consentMethod: 'told_at_start', partyId: duplicate }))).toBe('LINK_TARGET_NOT_FOUND');
    expect((await exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: m, kind: 'party', targetId: survivor })).targetId).toBe(survivor);
  });

  it("Vy's suggestion never offers a customer erased on request (#8858)", async () => {
    const m = await meeting('recorder', 'Họp nhắc khách đã xóa');
    const live = await party('Công ty Hải Phòng');
    const erased = await party('Công ty Đà Lạt');
    await exec('recorder', 'meetings.transcript.draft_store', {
      meetingId: m,
      segments: [{ startSeconds: 0, endSeconds: 5, speakerLabel: 'A', text: 'Công ty Hải Phòng và công ty Đà Lạt đều muốn xem báo giá.' }],
    });
    const before = await query<MeetingLinkSuggested>('recorder', 'meetings.link.suggest', { meetingId: m });
    expect(before.parties.map((p) => p.partyId).sort()).toEqual([live, erased].sort());
    // Only the erasure mark differs: the name is kept, so the filter, not the placeholder name, is what hides it.
    await admin((c) => c.query('UPDATE ludy_kernel.party SET erased_at = now() WHERE org_id = $1 AND id = $2', [orgId, erased]));
    const after = await query<MeetingLinkSuggested>('recorder', 'meetings.link.suggest', { meetingId: m });
    expect(after.parties.map((p) => p.partyId)).toEqual([live]);
  });

  it('accepts uppercase UUID projectId on meeting create pre-tag and still rejects unknown or inaccessible uppercase UUIDs (#8756)', async () => {
    const activeProject = (await exec<{ projectId: string }>('recorder', 'projects.project.create', { name: 'Dự án UUID chữ hoa', visibility: 'org' })).projectId;
    const privateProject = (await exec<{ projectId: string }>('other', 'projects.project.create', { name: 'Dự án riêng UUID chữ hoa', visibility: 'private', memberUserIds: [] })).projectId;

    const created = await exec<{ meetingId: string }>('recorder', 'meetings.meeting.create', {
      title: 'Họp gắn dự án UUID chữ hoa',
      consentMethod: 'told_at_start',
      visibility: 'attendees',
      language: 'vi',
      keepVideo: false,
      projectId: activeProject.toUpperCase(),
    });
    const links = await query<MeetingLink[]>('recorder', 'meetings.link.list', { meetingId: created.meetingId });
    expect(links.map((l) => [l.kind, l.targetId])).toEqual([['project', activeProject]]);
    const createAudits = await audits('meetings.meeting.create', created.meetingId);
    expect(createAudits).toHaveLength(1);
    expect(createAudits[0]!.detail).toMatchObject({ meetingId: created.meetingId, projectId: activeProject });

    expect(
      await refuses(
        exec('recorder', 'meetings.meeting.create', {
          title: 'Họp dự án không tồn tại UUID chữ hoa',
          consentMethod: 'told_at_start',
          projectId: randomUUID().toUpperCase(),
        }),
      ),
    ).toBe('LINK_TARGET_NOT_FOUND');

    expect(
      await refuses(
        exec('recorder', 'meetings.meeting.create', {
          title: 'Họp dự án riêng UUID chữ hoa',
          consentMethod: 'told_at_start',
          projectId: privateProject.toUpperCase(),
        }),
      ),
    ).toBe('LINK_TARGET_NOT_FOUND');

    expect(
      await refuses(
        exec(
          'recorder',
          'meetings.meeting.create',
          {
            title: 'Họp không có Projects UUID chữ hoa',
            consentMethod: 'told_at_start',
            projectId: activeProject.toUpperCase(),
          },
          rtNoCrm,
        ),
      ),
    ).toBe('PROJECT_LINK_UNAVAILABLE');
  });

  it('pre-tags dealId atomically with projectId and partyId on browser create, handles uppercase UUIDs, and rolls back cleanly on invalid, erased, cross-org, or extension-token dealId (#8913)', async () => {
    const project = (await exec<{ projectId: string }>('recorder', 'projects.project.create', { name: 'Dự án gắn cơ hội', visibility: 'org' })).projectId;
    const customer = await party('Khách hàng gắn cơ hội');
    const activeDeal = await deal('recorder', customer);
    const deletedDeal = await deal('recorder', customer);
    await exec('recorder', 'crm.deal.delete', { dealId: deletedDeal, version: 1 });

    const erasedCustomer = await party('Khách hàng sẽ xóa có cơ hội');
    const erasedCustomerDeal = await deal('recorder', erasedCustomer);
    await admin((c) => c.query("UPDATE ludy_kernel.party SET erased_at = now(), name = 'Đã xóa theo yêu cầu' WHERE org_id = $1 AND id = $2", [orgId, erasedCustomer]));

    // Separate org with its own deal to assert cross-org RLS isolation.
    const otherOrgId = (await createOrg(rt, asUser('other'), 'Other Org 8913')).orgId;
    const foreignParty = (
      await admin((c) => c.query<{ id: string }>("INSERT INTO ludy_kernel.party (org_id, name, kind) VALUES ($1, 'Khách tổ chức khác', 'organization') RETURNING id", [otherOrgId]))
    ).rows[0]!.id;
    await rt.execute('crm.pipeline.setup', {}, { actor: asUser('other'), orgId: otherOrgId });
    const foreignDeal = (
      await rt.execute<Deal>(
        'crm.deal.create',
        { partyId: foreignParty, title: 'Cơ hội tổ chức khác', amount: '9000000', expectedClose: '2026-12-31' },
        { actor: asUser('other'), orgId: otherOrgId },
      )
    ).id;

    // Combined atomic create with projectId + partyId + dealId (including uppercase UUIDs).
    const created = await exec<{ meetingId: string }>('recorder', 'meetings.meeting.create', {
      title: 'Họp chốt hợp đồng quý 4',
      consentMethod: 'told_at_start',
      visibility: 'attendees',
      language: 'vi',
      keepVideo: false,
      projectId: project.toUpperCase(),
      partyId: customer.toUpperCase(),
      dealId: activeDeal.toUpperCase(),
    });
    const links = await query<MeetingLink[]>('recorder', 'meetings.link.list', { meetingId: created.meetingId });
    expect(links.map((l) => [l.kind, l.targetId]).sort()).toEqual([
      ['deal', activeDeal],
      ['party', customer],
      ['project', project],
    ]);
    const dealMeetings = await query<MeetingOfTarget[]>('recorder', 'meetings.link.by_target', { kind: 'deal', targetId: activeDeal });
    expect(dealMeetings.map((m) => m.meetingId)).toContain(created.meetingId);
    const createAudits = await audits('meetings.meeting.create', created.meetingId);
    expect(createAudits).toHaveLength(1);
    expect(createAudits[0]!.detail).toMatchObject({
      meetingId: created.meetingId,
      projectId: project,
      partyId: customer,
      dealId: activeDeal,
    });

    // Extension token setup to verify extension/desktop tokens never gain a dealId pre-tag surface.
    const extTokenId = randomUUID();
    await admin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.extension_token (org_id, id, user_id, token_hash, device_name, scopes, client, created_at, expires_at, created_by)
         VALUES ($1, $2, $3, $4, 'Test ext 8913', ARRAY['meetings']::text[], 'extension', now(), now() + interval '30 days', $3)`,
        [orgId, extTokenId, users.recorder, createHash('sha256').update(randomBytes(32)).digest()],
      ),
    );
    const extActor = { type: 'user' as const, userId: users.recorder as string, aal: 'aal1' as const, mfaAt: null, extension: { tokenId: extTokenId, scopes: ['meetings'], client: 'extension' as const } };

    const countMeetings = () => admin((c) => c.query<{ n: string }>('SELECT count(*)::text AS n FROM ludy_meetings.meeting WHERE org_id = $1', [orgId]).then((r) => Number(r.rows[0]!.n)));
    const beforeRefusals = await countMeetings();

    // Unknown uppercase UUID, deleted deal, erased-customer deal, cross-org deal, and extension-token dealId must all refuse and roll back atomically (zero orphan rows).
    expect(await refuses(exec('recorder', 'meetings.meeting.create', { title: 'Cơ hội không tồn tại', consentMethod: 'told_at_start', projectId: project, dealId: randomUUID().toUpperCase() }))).toBe('LINK_TARGET_NOT_FOUND');
    expect(await refuses(exec('recorder', 'meetings.meeting.create', { title: 'Cơ hội đã xóa', consentMethod: 'told_at_start', partyId: customer, dealId: deletedDeal }))).toBe('LINK_TARGET_NOT_FOUND');
    expect(await refuses(exec('recorder', 'meetings.meeting.create', { title: 'Cơ hội khách đã xóa', consentMethod: 'told_at_start', dealId: erasedCustomerDeal }))).toBe('LINK_TARGET_NOT_FOUND');
    expect(await refuses(exec('recorder', 'meetings.meeting.create', { title: 'Cơ hội tổ chức khác', consentMethod: 'told_at_start', dealId: foreignDeal }))).toBe('LINK_TARGET_NOT_FOUND');
    expect(await refuses(rt.execute('meetings.meeting.create', { title: 'Tiện ích gắn cơ hội', consentMethod: 'told_at_start', dealId: activeDeal }, { actor: extActor, orgId }))).toBe('LINK_TARGET_NOT_FOUND');
    expect(await refuses(exec('recorder', 'meetings.meeting.create', { title: 'Không có CRM', consentMethod: 'told_at_start', dealId: activeDeal }, rtNoCrm))).toBe('DEAL_LINK_UNAVAILABLE');

    expect(await countMeetings()).toBe(beforeRefusals);
  });

  it('enforces target read authorization in meetings.link.by_target for party, deal, and calendar_event (#10069)', async () => {
    const m = await meeting('recorder', 'Họp công khai để kiểm tra quyền đích', 'org');
    const pActive = await party('Công ty Hợp Lệ 10069');
    const pErased = await party('Công ty Bị Xóa 10069');
    const pDup = await party('Công ty Trùng 10069');
    const pHidden = await party('Công ty Ẩn RLS 10069');
    const dActive = await deal('recorder', pActive);
    const dHidden = await deal('recorder', pActive);
    const dDeleted = await deal('recorder', pActive);
    const eRecorder = await event('recorder');
    const eCancelled = await event('recorder');

    const mHiddenDeal = await meeting('recorder', 'Họp gắn cơ hội ẩn', 'org');
    const mDeletedDeal = await meeting('recorder', 'Họp gắn cơ hội đã xóa', 'org');

    for (const p of [pActive, pErased, pDup, pHidden]) {
      await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'party', targetId: p });
    }
    await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'deal', targetId: dActive });
    await exec('recorder', 'meetings.link.add', { meetingId: mHiddenDeal, kind: 'deal', targetId: dHidden });
    await exec('recorder', 'meetings.link.add', { meetingId: mDeletedDeal, kind: 'deal', targetId: dDeleted });
    await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'calendar_event', targetId: eRecorder });
    await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'calendar_event', targetId: eCancelled });

    // Mutate targets after linking so links remain in ludy_meetings.meeting_link.
    await admin((c) => c.query("UPDATE ludy_kernel.party SET erased_at = now(), name = 'Đã xóa theo yêu cầu' WHERE org_id = $1 AND id = $2", [orgId, pErased]));
    await admin((c) => c.query('UPDATE ludy_kernel.party SET duplicate_of = $3 WHERE org_id = $1 AND id = $2', [orgId, pDup, pActive]));
    await exec('recorder', 'crm.deal.delete', { dealId: dDeleted, version: 1 });
    await admin((c) => c.query("UPDATE ludy_kernel.calendar_event SET status = 'cancelled', cancelled_at = now() WHERE org_id = $1 AND id = $2", [orgId, eCancelled]));

    // Active targets work (including uppercase UUIDs).
    expect((await query<MeetingOfTarget[]>('other', 'meetings.link.by_target', { kind: 'party', targetId: pActive.toUpperCase() })).map((r) => r.meetingId)).toEqual([m]);
    expect((await query<MeetingOfTarget[]>('other', 'meetings.link.by_target', { kind: 'deal', targetId: dActive.toUpperCase() })).map((r) => r.meetingId)).toEqual([m]);
    expect((await query<MeetingOfTarget[]>('recorder', 'meetings.link.by_target', { kind: 'calendar_event', targetId: eRecorder.toUpperCase() })).map((r) => r.meetingId)).toEqual([m]);

    // Erased and merged duplicate parties never leak linked meetings.
    expect(await query<MeetingOfTarget[]>('recorder', 'meetings.link.by_target', { kind: 'party', targetId: pErased })).toEqual([]);
    expect(await query<MeetingOfTarget[]>('other', 'meetings.link.by_target', { kind: 'party', targetId: pErased })).toEqual([]);
    expect(await query<MeetingOfTarget[]>('recorder', 'meetings.link.by_target', { kind: 'party', targetId: pDup })).toEqual([]);
    expect(await query<MeetingOfTarget[]>('other', 'meetings.link.by_target', { kind: 'party', targetId: pDup })).toEqual([]);

    // Deleted deal, uninstalled CRM, and org-disabled CRM never leak linked meetings.
    expect(await query<MeetingOfTarget[]>('other', 'meetings.link.by_target', { kind: 'deal', targetId: dDeleted })).toEqual([]);
    expect(await query<MeetingOfTarget[]>('other', 'meetings.link.by_target', { kind: 'deal', targetId: dActive }, rtNoCrm)).toEqual([]);

    const mfa = { type: 'user' as const, userId: users.owner as string, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) };
    await rt.execute('kernel.org.set_app', { module: 'crm', enabled: false }, { actor: mfa, orgId });
    try {
      expect(await query<MeetingOfTarget[]>('other', 'meetings.link.by_target', { kind: 'deal', targetId: dActive })).toEqual([]);
    } finally {
      await rt.execute('kernel.org.set_app', { module: 'crm', enabled: true }, { actor: mfa, orgId });
    }
    expect((await query<MeetingOfTarget[]>('other', 'meetings.link.by_target', { kind: 'deal', targetId: dActive })).map((r) => r.meetingId)).toEqual([m]);

    // Cross-member calendar_event isolation and cancelled event exclusion: other/owner cannot probe recorder's calendarEventId even on an org-visible meeting.
    expect(await query<MeetingOfTarget[]>('other', 'meetings.link.by_target', { kind: 'calendar_event', targetId: eRecorder })).toEqual([]);
    expect(await query<MeetingOfTarget[]>('owner', 'meetings.link.by_target', { kind: 'calendar_event', targetId: eRecorder })).toEqual([]);
    expect(await query<MeetingOfTarget[]>('recorder', 'meetings.link.by_target', { kind: 'calendar_event', targetId: eCancelled })).toEqual([]);

    // Restrictive RLS policies on party and deal prevent link probing.
    await admin((c) => c.query(`CREATE POLICY test_hide_party_target_10069 ON ludy_kernel.party AS RESTRICTIVE FOR SELECT TO ludy_tenant USING (id <> '${pHidden}'::uuid)`));
    await admin((c) => c.query(`CREATE POLICY test_hide_deal_target_10069 ON ludy_crm.deal AS RESTRICTIVE FOR SELECT TO ludy_tenant USING (id <> '${dHidden}'::uuid)`));
    try {
      expect(await query<MeetingOfTarget[]>('other', 'meetings.link.by_target', { kind: 'party', targetId: pHidden })).toEqual([]);
      expect(await query<MeetingOfTarget[]>('other', 'meetings.link.by_target', { kind: 'deal', targetId: dHidden })).toEqual([]);
    } finally {
      await admin((c) => c.query('DROP POLICY IF EXISTS test_hide_party_target_10069 ON ludy_kernel.party'));
      await admin((c) => c.query('DROP POLICY IF EXISTS test_hide_deal_target_10069 ON ludy_crm.deal'));
    }
  });

  it('degrades cleanly on MODULE_OFF and FORBIDDEN in projectIsOpen, meetingsOfTarget, project_card, and suggest (#10069)', async () => {
    const proj = (await exec<{ projectId: string }>('recorder', 'projects.project.create', { name: 'Dự án 10069', visibility: 'org' })).projectId;
    const p = await party('Công ty Bền Vững 10069');
    const d = await deal('recorder', p);
    const m = await meeting('recorder', 'Họp kiểm tra MODULE_OFF và FORBIDDEN', 'org');
    await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'project', targetId: proj });
    await exec('recorder', 'meetings.link.add', { meetingId: m, kind: 'deal', targetId: d });
    const mSuggest = await meeting('recorder', 'Họp gợi ý khi CRM tắt hoặc bị chặn');
    await exec('recorder', 'meetings.transcript.draft_store', {
      meetingId: mSuggest,
      segments: [{ startSeconds: 0, endSeconds: 5, speakerLabel: 'A', text: 'Công ty Bền Vững 10069 hỏi về gói kế toán năm.' }],
    });

    // Org-disabled Projects app: by_target, project_card, and link_targets degrade cleanly.
    const mfa = { type: 'user' as const, userId: users.owner as string, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) };
    await rt.execute('kernel.org.set_app', { module: 'projects', enabled: false }, { actor: mfa, orgId });
    try {
      expect(await query<MeetingOfTarget[]>('recorder', 'meetings.link.by_target', { kind: 'project', targetId: proj })).toEqual([]);
      expect(await query<ProjectMeeting[]>('recorder', 'meetings.link.project_card', { projectId: proj })).toEqual([]);
      expect((await query<MeetingLinkTargets>('recorder', 'meetings.meeting.link_targets', {})).projects).toEqual([]);
    } finally {
      await rt.execute('kernel.org.set_app', { module: 'projects', enabled: true }, { actor: mfa, orgId });
    }

    // Simulated thrown FORBIDDEN and MODULE_OFF from Projects and CRM subqueries.
    const makeRefusingRuntime = (code: 'FORBIDDEN' | 'MODULE_OFF', status: 403 | 404) =>
      new Runtime(db, { manifests: TEST_MANIFESTS }).register({
        commands: [...kernelCommands, ...meetingsCommands],
        queries: [
          ...kernelQueries({ inboundDomain: null }),
          ...meetingsQueries,
          defineQuery({
            name: 'projects.project.titles',
            input: z.strictObject({ projectIds: z.array(z.string()) }),
            access: ['owner', 'admin', 'member', 'viewer'],
            handler: async () => {
              throw new DomainError(code, status, `Projects ${code}`);
            },
          }),
          defineQuery({
            name: 'projects.project.extension_link_targets',
            input: z.strictObject({ projectId: z.string().optional() }),
            access: ['owner', 'admin', 'member', 'viewer'],
            handler: async () => {
              throw new DomainError(code, status, `Projects ${code}`);
            },
          }),
          defineQuery({
            name: 'crm.deal.titles',
            input: z.strictObject({ dealIds: z.array(z.string()) }),
            access: ['owner', 'admin', 'member', 'viewer'],
            handler: async () => {
              throw new DomainError(code, status, `CRM ${code}`);
            },
          }),
          defineQuery({
            name: 'crm.party.deals',
            input: z.strictObject({ partyId: z.string() }),
            access: ['owner', 'admin', 'member', 'viewer'],
            handler: async () => {
              throw new DomainError(code, status, `CRM ${code}`);
            },
          }),
          defineQuery({
            name: 'crm.contact.meeting_facts',
            input: z.strictObject({ targetKind: z.string(), targetId: z.string(), includeLinked: z.boolean() }),
            access: ['owner', 'admin', 'member', 'viewer'],
            handler: async () => {
              throw new DomainError(code, status, `CRM ${code}`);
            },
          }),
        ],
      });

    for (const [label, refusingRt] of [
      ['FORBIDDEN', makeRefusingRuntime('FORBIDDEN', 403)],
      ['MODULE_OFF', makeRefusingRuntime('MODULE_OFF', 404)],
    ] as const) {
      expect(await query<MeetingOfTarget[]>('recorder', 'meetings.link.by_target', { kind: 'project', targetId: proj }, refusingRt), label).toEqual([]);
      expect(await query<MeetingOfTarget[]>('recorder', 'meetings.link.by_target', { kind: 'deal', targetId: d }, refusingRt), label).toEqual([]);
      expect(await query<ProjectMeeting[]>('recorder', 'meetings.link.project_card', { projectId: proj }, refusingRt), label).toEqual([]);
      expect((await query<MeetingLinkTargets>('recorder', 'meetings.meeting.link_targets', {}, refusingRt)).projects, label).toEqual([]);
      const suggested = await query<MeetingLinkSuggested>('recorder', 'meetings.link.suggest', { meetingId: mSuggest }, refusingRt);
      expect(suggested.parties.map((x) => x.partyId), label).toEqual([p]);
      expect(suggested.deals, label).toEqual([]);
    }
  });

  it('rejects retention-expired meetings, serializes concurrent meetingLinkAdd without 500, and locks Dy bundle on stale replacement (#10069)', async () => {
    const p1 = await party('Công ty Đồng Thời 1');
    const p2 = await party('Công ty Đồng Thời 2');
    const d1 = await deal('recorder', p1);
    const d2 = await deal('recorder', p1);
    const proj1 = (await exec<{ projectId: string }>('recorder', 'projects.project.create', { name: 'Dự án Đồng Thời 1', visibility: 'org' })).projectId;
    const proj2 = (await exec<{ projectId: string }>('recorder', 'projects.project.create', { name: 'Dự án Đồng Thời 2', visibility: 'org' })).projectId;

    // 1. Retention-expired meetings are refused by both link.add and link.remove.
    const mExpired = await meeting('recorder', 'Họp hết hạn lưu văn bản 10069');
    const existingLink = await exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: mExpired, kind: 'party', targetId: p1 });
    await admin((c) => c.query('UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2', [orgId, mExpired]));
    expect(await refuses(exec('recorder', 'meetings.link.add', { meetingId: mExpired, kind: 'party', targetId: p2 }))).toBe('MEETING_NOT_FOUND');
    expect(await refuses(exec('recorder', 'meetings.link.remove', { meetingId: mExpired, linkId: existingLink.id }))).toBe('MEETING_NOT_FOUND');

    // Text retention date equal to today (VN day) is also expired per openMeeting.
    const mTodayExpired = await meeting('recorder', 'Họp hết hạn hôm nay 10069');
    await admin((c) =>
      c.query("UPDATE ludy_meetings.meeting SET text_retention_date = (now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date WHERE org_id = $1 AND id = $2", [orgId, mTodayExpired]),
    );
    expect(await refuses(exec('recorder', 'meetings.link.add', { meetingId: mTodayExpired, kind: 'party', targetId: p1 }))).toBe('MEETING_NOT_FOUND');

    // 2. Concurrent duplicate adds for same (kind, targetId) resolve idempotently with one row and one audit.
    const mDup = await meeting('recorder', 'Họp gắn trùng đồng thời 10069');
    const dupParties = await Promise.all([
      exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: mDup, kind: 'party', targetId: p1 }),
      exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: mDup, kind: 'party', targetId: p1 }),
      exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: mDup, kind: 'party', targetId: p1 }),
    ]);
    expect(new Set(dupParties.map((l) => l.id)).size).toBe(1);
    expect(await linkCount(mDup)).toBe(1);
    expect((await audits('meetings.link.add', mDup)).length).toBe(1);

    const dupDeals = await Promise.all([
      exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: mDup, kind: 'deal', targetId: d1 }),
      exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: mDup, kind: 'deal', targetId: d1 }),
      exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: mDup, kind: 'deal', targetId: d1 }),
    ]);
    expect(new Set(dupDeals.map((l) => l.id)).size).toBe(1);

    const dupProjects = await Promise.all([
      exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: mDup, kind: 'project', targetId: proj1 }),
      exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: mDup, kind: 'project', targetId: proj1 }),
      exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: mDup, kind: 'project', targetId: proj1 }),
    ]);
    expect(new Set(dupProjects.map((l) => l.id)).size).toBe(1);
    expect(await linkCount(mDup)).toBe(3);

    // 3. Concurrent competing deal and project adds yield 1 success + 1 deterministic 409 conflict (never HTTP 500).
    const mRace = await meeting('recorder', 'Họp tranh chấp liên kết đơn 10069');
    const dealRace = await Promise.allSettled([
      exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: mRace, kind: 'deal', targetId: d1 }),
      exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: mRace, kind: 'deal', targetId: d2 }),
    ]);
    const dealFulfilled = dealRace.filter((r): r is PromiseFulfilledResult<MeetingLink> => r.status === 'fulfilled');
    const dealRejected = dealRace.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(dealFulfilled).toHaveLength(1);
    expect(dealRejected).toHaveLength(1);
    expect(dealRejected[0]!.reason).toMatchObject({ code: 'MEETING_HAS_DEAL', status: 409 });

    const projectRace = await Promise.allSettled([
      exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: mRace, kind: 'project', targetId: proj1 }),
      exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: mRace, kind: 'project', targetId: proj2 }),
    ]);
    const projectFulfilled = projectRace.filter((r): r is PromiseFulfilledResult<MeetingLink> => r.status === 'fulfilled');
    const projectRejected = projectRace.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(projectFulfilled).toHaveLength(1);
    expect(projectRejected).toHaveLength(1);
    expect(projectRejected[0]!.reason).toMatchObject({ code: 'MEETING_HAS_PROJECT', status: 409 });

    // 4. Stale deal replacement acquires lockDyBundleMeeting('write') before modifying links.
    const mBundle = await meeting('recorder', 'Họp thay thế cơ hội có khóa Dy 10069');
    const dStale = await deal('recorder', p1);
    await exec('recorder', 'meetings.link.add', { meetingId: mBundle, kind: 'deal', targetId: dStale });
    await exec('recorder', 'crm.deal.delete', { dealId: dStale, version: 1 });

    const lockClient = new pg.Client({ connectionString: adminUrl });
    await lockClient.connect();
    let replacementFinished = false;
    let replacementPromise: Promise<MeetingLink> | null = null;
    try {
      await lockClient.query('BEGIN');
      const lockKey = `meetings.dy_bundle:${orgId.toLowerCase()}:${mBundle.toLowerCase()}`;
      await lockClient.query('SELECT pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended($1, 0))', [lockKey]);

      replacementPromise = exec<MeetingLink>('recorder', 'meetings.link.add', { meetingId: mBundle, kind: 'deal', targetId: d2 }).then((res) => {
        replacementFinished = true;
        return res;
      });

      // Wait briefly until the add transaction blocks on the exclusive advisory lock in this test database.
      let sawWaitingLock = false;
      for (let i = 0; i < 40; i += 1) {
        const waiting = await admin((c) =>
          c.query<{ n: string }>(
            "SELECT count(*)::text AS n FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) AND mode = 'ExclusiveLock' AND granted = false",
          ),
        );
        if (Number(waiting.rows[0]!.n) > 0) {
          sawWaitingLock = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(sawWaitingLock).toBe(true);
      expect(replacementFinished).toBe(false);
      await lockClient.query('COMMIT');
    } catch (err) {
      await lockClient.query('ROLLBACK').catch(() => {});
      await replacementPromise?.catch(() => {});
      throw err;
    } finally {
      await lockClient.end();
    }

    const replaced = await replacementPromise!;
    expect(replaced.targetId).toBe(d2);
    expect(replacementFinished).toBe(true);
  });

  it('truncates long transcripts safely without bisecting a UTF-16 surrogate pair at TRANSCRIPT_SCAN_MAX (#10069)', async () => {
    const m = await meeting('recorder', 'Họp ranh giới UTF-16 10069');
    const targetParty = await party('Công ty Ranh Giới');
    const prefix = 'Công ty Ranh Giới ';
    const chunkLen = 4000;
    const segments: Array<{ startSeconds: number; endSeconds: number; speakerLabel: string; text: string }> = [];
    // 99 segments of 4000 UTF-16 units joined by single spaces occupy 99 * 4000 + 99 = 396,099 units before segment 99.
    // Segment 99 puts a 2-unit emoji at offset 3900, placing its high surrogate at index 399,999 and low surrogate at 400,000.
    for (let i = 0; i < 99; i += 1) {
      const text = i === 0 ? `${prefix}${'a'.repeat(chunkLen - prefix.length)}` : 'a'.repeat(chunkLen);
      segments.push({ startSeconds: i, endSeconds: i + 1, speakerLabel: 'A', text });
    }
    segments.push({
      startSeconds: 99,
      endSeconds: 100,
      speakerLabel: 'A',
      text: `${'b'.repeat(3900)}🚀${'c'.repeat(10)}`,
    });

    const joined = segments.map((s) => s.text).join(' ');
    expect(joined.charCodeAt(400_000 - 1)).toBe(0xd83d);
    expect(joined.charCodeAt(400_000)).toBe(0xde80);

    await exec('recorder', 'meetings.transcript.draft_store', { meetingId: m, segments });
    const suggested = await query<MeetingLinkSuggested>('recorder', 'meetings.link.suggest', { meetingId: m });
    expect(suggested.parties).toEqual([{ partyId: targetParty, name: 'Công ty Ranh Giới', mentions: 1, invited: false }]);
  });
});
