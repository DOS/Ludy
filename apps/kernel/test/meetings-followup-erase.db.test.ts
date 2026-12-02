// SPDX-License-Identifier: AGPL-3.0-only
// The copy of a meeting's text in its follow-up mails goes with the meeting (#3016, ADR-0047 point 7) on PostgreSQL 17: the recorder's delete, the owner's compliance delete, the
// text retention purge and the archive replay each drop the payload of the follow-up mails of that meeting (and nothing else: the mail row, its status and its counts stay, another
// meeting's mails and a mail of another source are untouched), a meeting not yet due keeps its mails' payloads, and the audit row holds a count only.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { MORNING_MAIL_SOURCE, SUMMARY_READY_MAIL_SOURCE, type FollowupDraft, type PersonalDataErasure, type PersonalDataResult, type TranscriptRedactCandidates, type TranslationSource } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { TEST_MANIFESTS } from './invariant/fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const SYSTEM = { type: 'system' as const, component: 'test.followup-erase' };

suite('follow-up mails and the erasure of a meeting (#3016)', () => {
  const dbName = `ludy_test_followup_erase_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let runtime: Runtime;
  let worker: Runtime;
  let orgId = '';
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const exec = <O = unknown>(who: string, name: string, input: unknown, idempotencyKey?: string) => runtime.execute<O>(name, input, { actor: asUser(who), orgId, ...(idempotencyKey ? { idempotencyKey } : {}) });
  const query = <O = unknown>(who: string, name: string, input: unknown) => runtime.query<O>(name, input, { actor: asUser(who), orgId });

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

  // A meeting with a shared summary, and one follow-up mail sent for it.
  async function seedSent(opts: { recorder?: string; summary?: string; subject?: string; fromDraft?: boolean } = {}): Promise<string> {
    const recorder = opts.recorder ?? 'recorder';
    const meetingId = randomUUID();
    await sqlAdmin(
      `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
       VALUES ($1, $2, 'Họp tuần', 'vi', now(), now() + interval '30 minutes', 1800, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
      [orgId, meetingId, users[recorder]],
    );
    await sqlAdmin('INSERT INTO ludy_meetings.meeting_reader (org_id, id, meeting_id, user_id) VALUES ($1, $2, $3, $4)', [orgId, randomUUID(), meetingId, users.attendee]);
    await exec(recorder, 'meetings.summary.save', { meetingId, summary: opts.summary ?? 'Chốt báo giá tuần này.', decisions: ['Giữ giá cũ'] });
    // `fromDraft`: the follow-up is sent from the draft summary, which is not published (the recorder confirms it).
    if (!opts.fromDraft) await exec(recorder, 'meetings.result.publish', { meetingId, confirmed: true });
    const draft = await query<FollowupDraft>(recorder, 'meetings.followup.draft', { meetingId });
    await exec(
      recorder,
      'meetings.followup.send',
      { meetingId, factsKey: draft.factsKey, subject: opts.subject ?? 'Tóm tắt', greeting: 'Xin chào,', lead: 'Cảm ơn mọi người.', closing: 'Cảm ơn.', recipients: ['attendee@erase.test'], confirmedOutsiders: opts.fromDraft ? ['attendee@erase.test'] : [], confirmRepeat: false, fromVy: false, reviewed: false, ...(opts.fromDraft ? { stage: 'draft', confirmUnpublished: true } : {}) },
      randomUUID(),
    );
    return meetingId;
  }
  const mail = (meetingId: string) =>
    sqlAdmin<{ payload: unknown; status: string; to_address: string | null; subject: string | null }>("SELECT payload, status, to_address, subject FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'meetings.followup' AND source_id = $2", [orgId, meetingId]).then((r) => r.rows);
  const audit = (command: string, meetingId: string) =>
    sqlAdmin<{ detail: Record<string, unknown> }>('SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = $2 AND target_id = $3', [orgId, command, meetingId]).then((r) => r.rows);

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
      const url = new URL(adminUrl);
      url.username = user;
      url.password = password;
      return url.toString();
    };
    const appPool = createPool({ connectionString: login('ludy_app', 'test-app-pw'), max: 4 });
    const workerPool = createPool({ connectionString: login('ludy_worker', 'test-worker-pw'), max: 4 });
    pools.push(appPool, workerPool);
    const registry = { commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] };
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register(registry);
    worker = new Runtime(createDb(workerPool), { manifests: TEST_MANIFESTS }).register(registry);
    for (const key of ['owner', 'admin', 'recorder', 'attendee']) {
      users[key] = await upsertIdentity(createDb(appPool), { issuer: 'erase', subject: key, email: `${key}@erase.test`, name: null });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Xóa')).orgId;
    await sqlAdmin("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member'), ($1, $4, 'admin')", [orgId, users.recorder, users.attendee, users.admin]);
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('the recorder\'s delete drops the payload of that meeting\'s follow-up mails only, and the audit row holds a count', async () => {
    const gone = await seedSent();
    const kept = await seedSent();
    expect((await mail(gone))[0]?.payload).not.toBeNull();
    await exec('recorder', 'meetings.meeting.delete', { meetingId: gone });
    const after = await mail(gone);
    expect(after).toHaveLength(1);
    // The payload and the subject (which the recorder can type meeting content into) both go; the row and its status stay.
    expect(after[0]).toMatchObject({ payload: null, subject: null, status: 'queued' });
    expect((await mail(kept))[0]?.payload).not.toBeNull();
    expect((await mail(kept))[0]?.subject).toBe('Tóm tắt');
    const rows = await audit('meetings.meeting.delete', gone);
    expect(rows[0]?.detail).toMatchObject({ meetingId: gone, mailPayloads: 1 });
    expect(JSON.stringify(rows[0]?.detail)).not.toContain('báo giá');
  });

  it('a redaction of the draft drops the follow-up mails sent from it (the payload and the subject), and leaves those of another meeting (#5923)', async () => {
    const phone = '0987 654 321';
    const redacted = await seedSent({ fromDraft: true, summary: `Gọi ${phone} để chốt báo giá.` });
    const other = await seedSent();
    expect((await mail(redacted))[0]?.payload).not.toBeNull();
    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId: redacted });
    expect(scan.candidates.length).toBeGreaterThanOrEqual(1);
    const done = await exec<{ droppedQueuedMails: number }>('recorder', 'meetings.transcript.redact', {
      meetingId: redacted,
      confirmed: true,
      items: scan.candidates.map((c) => ({ surface: c.surface, targetId: c.targetId, decisionIndex: c.decisionIndex, kind: c.kind, startPos: c.startPos, version: c.version })),
    });
    // The result says how many mails still waiting will not go out (#5945): the one queued mail of this meeting.
    expect(done.droppedQueuedMails).toBe(1);
    // The row and its status stay; the copy of the text goes, so a mail still queued fails to render rather than send the number.
    expect((await mail(redacted))[0]).toMatchObject({ payload: null, subject: null, status: 'queued' });
    expect((await mail(other))[0]?.payload).not.toBeNull();
    const rows = await audit('meetings.transcript.redact', redacted);
    expect(rows[0]?.detail).toMatchObject({ meetingId: redacted, mailPayloads: 1 });
    expect(JSON.stringify(rows[0]?.detail)).not.toContain(phone);
  });

  it('a redaction counts only the follow-up mails not yet sent: a mail already sent is not counted, though its text goes too (#5945)', async () => {
    const sent = await seedSent({ fromDraft: true, summary: 'Gọi 0987 654 321 để chốt báo giá.' });
    // The mail guard allows only the queue's own steps (queued, then sending, then sent) and a sent mail carries its send time.
    await sqlAdmin("UPDATE ludy_kernel.mail_message SET status = 'sending' WHERE org_id = $1 AND source = 'meetings.followup' AND source_id = $2", [orgId, sent]);
    await sqlAdmin("UPDATE ludy_kernel.mail_message SET status = 'sent', sent_at = now() WHERE org_id = $1 AND source = 'meetings.followup' AND source_id = $2", [orgId, sent]);
    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId: sent });
    const done = await exec<{ droppedQueuedMails: number }>('recorder', 'meetings.transcript.redact', {
      meetingId: sent,
      confirmed: true,
      items: scan.candidates.map((c) => ({ surface: c.surface, targetId: c.targetId, decisionIndex: c.decisionIndex, kind: c.kind, startPos: c.startPos, version: c.version })),
    });
    expect(done.droppedQueuedMails).toBe(0);
    expect((await mail(sent))[0]).toMatchObject({ payload: null, subject: null, status: 'sent' });
  });

  it('the draft retention purge drops the follow-up mails sent from the draft when it deleted rows, and leaves them when no draft is due (#5945)', async () => {
    const due = await seedSent({ fromDraft: true });
    const young = await seedSent({ fromDraft: true });
    await sqlAdmin("UPDATE ludy_meetings.meeting_result SET created_at = now() - interval '31 days' WHERE org_id = $1 AND meeting_id = $2", [orgId, due]);
    expect(await worker.execute('meetings.retention.shred', { meetingId: young, kind: 'draft' }, { actor: SYSTEM, orgId })).toMatchObject({ applied: false });
    expect((await mail(young))[0]?.payload).not.toBeNull();
    expect(await worker.execute('meetings.retention.shred', { meetingId: due, kind: 'draft' }, { actor: SYSTEM, orgId })).toMatchObject({ applied: true });
    expect((await mail(due))[0]).toMatchObject({ payload: null, subject: null, status: 'queued' });
    expect((await audit('meetings.retention.shred', due))[0]?.detail).toMatchObject({ applied: true, mailPayloads: 1 });
    expect((await audit('meetings.retention.shred', young))[0]?.detail).toMatchObject({ applied: false, mailPayloads: 0 });
  });

  // The send of a follow-up from the draft of `meetingId`, as the recorder's screen sends it (recipient confirmed, a repeat allowed).
  const sendFromDraft = (meetingId: string, factsKey: string) =>
    exec(
      'recorder',
      'meetings.followup.send',
      { meetingId, factsKey, subject: 'Tóm tắt', greeting: 'Xin chào,', lead: 'Cảm ơn mọi người.', closing: 'Cảm ơn.', recipients: ['attendee@erase.test'], confirmedOutsiders: ['attendee@erase.test'], confirmRepeat: true, fromVy: false, reviewed: false, stage: 'draft', confirmUnpublished: true },
      randomUUID(),
    );
  const refuses = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => (error as { code?: string }).code ?? 'ERR');
  async function waitForBlockedOnPid(holdPid: number): Promise<void> {
    for (let i = 0; i < 400; i += 1) {
      const blocked = await sqlAdmin<{ pid: number }>('SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))', [holdPid]);
      if (blocked.rows.length >= 1) return;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`Nothing blocked on pid ${holdPid}`);
  }
  // A second connection that holds the follow-up lock of the meeting in an open transaction, as a redaction or a send running at that moment does.
  async function holdFollowupLock(meetingId: string): Promise<{ client: pg.Client; pid: number }> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    const pid = Number((await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid);
    await client.query('BEGIN');
    await client.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [`meetings.followup:${orgId}:${meetingId}`]);
    return { client, pid };
  }

  it('a send waits for a redaction that has not committed, and then finds the draft changed: no mail goes out with the old text (#5923)', async () => {
    const phone = '0987 654 321';
    const m = await seedSent({ fromDraft: true, summary: `Gọi ${phone} để chốt báo giá.` });
    const before = (await mail(m)).length;
    const draft = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m });
    // The redaction, not yet committed: it holds the follow-up lock and the meeting row, and has rewritten the draft summary.
    const { client, pid } = await holdFollowupLock(m);
    try {
      await client.query('SELECT 1 FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [orgId, m]);
      await client.query("UPDATE ludy_meetings.meeting_result SET summary = 'Gọi [số điện thoại] để chốt báo giá.', updated_at = now() + interval '1 second' WHERE org_id = $1 AND meeting_id = $2 AND stage = 'draft'", [orgId, m]);
      const sending = refuses(sendFromDraft(m, draft.factsKey));
      await waitForBlockedOnPid(pid);
      await client.query('COMMIT');
      // The send was waiting, read the rewritten draft after the commit and refused the key it was sent with.
      expect(await sending).toBe('STALE_FOLLOWUP');
    } finally {
      await client.end();
    }
    expect(await mail(m)).toHaveLength(before);
  });

  it('a redaction waits for a send that has not committed, and drops the mail that send made (#5923)', async () => {
    const phone = '0987 654 321';
    const m = await seedSent({ fromDraft: true, summary: `Gọi ${phone} để chốt báo giá.` });
    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId: m });
    expect(scan.candidates.length).toBeGreaterThanOrEqual(1);
    // The send, not yet committed: it holds the follow-up lock and has queued one more mail of the draft.
    const { client, pid } = await holdFollowupLock(m);
    try {
      await client.query(
        `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status)
         SELECT org_id, stream, source, source_id, template_key, 'late@erase.test', repeat('d', 64), subject, payload, '<late-' || gen_random_uuid() || '@erase.test>', 'queued'
           FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'meetings.followup' AND source_id = $2 LIMIT 1`,
        [orgId, m],
      );
      const redacting = exec('recorder', 'meetings.transcript.redact', {
        meetingId: m,
        confirmed: true,
        items: scan.candidates.map((c) => ({ surface: c.surface, targetId: c.targetId, decisionIndex: c.decisionIndex, kind: c.kind, startPos: c.startPos, version: c.version })),
      });
      await waitForBlockedOnPid(pid);
      await client.query('COMMIT');
      await redacting;
    } finally {
      await client.end();
    }
    // The redaction ran after the send committed, so its drop saw the late mail as well.
    const mails = await mail(m);
    expect(mails).toHaveLength(2);
    expect(mails.every((x) => x.payload === null && x.subject === null)).toBe(true);
  });

  it('batches whose payload was dropped still count against the sends a day (#5923)', async () => {
    const m = await seedSent({ fromDraft: true, summary: 'Gọi 0987 654 321 để chốt báo giá.' });
    for (let i = 0; i < 2; i += 1) {
      const draft = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m });
      await sendFromDraft(m, draft.factsKey);
    }
    // Three batches today; the redaction drops all their payloads, which must not fold them into one.
    const scan = await query<TranscriptRedactCandidates>('recorder', 'meetings.transcript.redact_candidates', { meetingId: m });
    await exec('recorder', 'meetings.transcript.redact', {
      meetingId: m,
      confirmed: true,
      items: scan.candidates.map((c) => ({ surface: c.surface, targetId: c.targetId, decisionIndex: c.decisionIndex, kind: c.kind, startPos: c.startPos, version: c.version })),
    });
    expect((await mail(m)).every((x) => x.payload === null)).toBe(true);
    const draft = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m });
    expect(await refuses(sendFromDraft(m, draft.factsKey))).toBe('FOLLOWUP_LIMIT');
  });

  it('the owner\'s compliance delete does the same', async () => {
    const gone = await seedSent();
    // An R3 command: the owner's second factor is fresh.
    await runtime.execute('meetings.meeting.owner_delete', { meetingId: gone }, { actor: { ...asUser('owner'), aal: 'aal2' as const, mfaAt: Math.floor(Date.now() / 1000) }, orgId });
    expect((await mail(gone))[0]).toMatchObject({ payload: null, subject: null });
    expect((await audit('meetings.meeting.owner_delete', gone))[0]?.detail).toMatchObject({ mailPayloads: 1 });
  });

  it('the text retention purge drops it when the meeting is due, and keeps it when it is not', async () => {
    const early = await seedSent();
    const due = await seedSent();
    // Not due yet: nothing is purged and the mails keep their payload.
    expect(await worker.execute('meetings.retention.shred', { meetingId: early, kind: 'text' }, { actor: SYSTEM, orgId })).toMatchObject({ applied: false });
    expect((await mail(early))[0]?.payload).not.toBeNull();
    await sqlAdmin('UPDATE ludy_meetings.meeting SET text_retention_date = current_date - 1 WHERE org_id = $1 AND id = $2', [orgId, due]);
    expect(await worker.execute('meetings.retention.shred', { meetingId: due, kind: 'text' }, { actor: SYSTEM, orgId })).toMatchObject({ applied: true });
    expect((await mail(due))[0]).toMatchObject({ payload: null, subject: null });
    expect((await audit('meetings.retention.shred', due))[0]?.detail).toMatchObject({ applied: true, mailPayloads: 1 });
    expect((await mail(early))[0]?.payload).not.toBeNull();
  });

  it('the archive replay of a shred drops it too', async () => {
    const gone = await seedSent();
    expect(await worker.execute('meetings.shred.replay', { meetingId: gone }, { actor: SYSTEM, orgId })).toMatchObject({ deleted: true });
    expect((await mail(gone))[0]).toMatchObject({ payload: null, subject: null });
    // Again: nothing left, nothing changes.
    expect(await worker.execute('meetings.shred.replay', { meetingId: gone }, { actor: SYSTEM, orgId })).toMatchObject({ deleted: false });
  });

  it('a send running at the same moment as a delete is not left with a mail that holds the text', async () => {
    const m = await seedSent();
    const draft = await query<FollowupDraft>('recorder', 'meetings.followup.draft', { meetingId: m });
    const send = exec('recorder', 'meetings.followup.send', { meetingId: m, factsKey: draft.factsKey, subject: 'Tóm tắt', greeting: 'Xin chào,', lead: 'Cảm ơn mọi người.', closing: 'Cảm ơn.', recipients: ['attendee@erase.test'], confirmedOutsiders: [], confirmRepeat: true, fromVy: false, reviewed: false }, randomUUID()).then(() => 'sent', (e: unknown) => (e as { code?: string }).code ?? 'ERR');
    const del = exec('recorder', 'meetings.meeting.delete', { meetingId: m }).then(() => 'deleted', (e: unknown) => (e as { code?: string }).code ?? 'ERR');
    await Promise.all([send, del]);
    // Whichever ran first, no mail of the meeting still holds the text.
    expect((await mail(m)).filter((r) => r.payload !== null || r.subject !== null)).toEqual([]);
  });

  it('leaves a mail of another source with the same id untouched', async () => {
    const m = await seedSent();
    const other = (await sqlAdmin<{ id: string }>(
      "INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status) VALUES ($1, 'transactional', 'finance.payment_reminder.notice1', $2, 'x.y', 'a@b.test', repeat('a', 64), 's', '{\"keep\":true}', '<x@y.test>', 'queued') RETURNING id",
      [orgId, m],
    )).rows[0]!.id;
    await exec('recorder', 'meetings.meeting.delete', { meetingId: m });
    const kept = await sqlAdmin<{ payload: unknown }>('SELECT payload FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = $2', [orgId, other]);
    expect(kept.rows[0]?.payload).toEqual({ keep: true });
  });

  // The org export (#4533): the mail log is exported, but not the follow-up mails of a meeting (their payload holds the meeting's text, which an attendees-only meeting keeps out of the export).
  it('leaves the follow-up mails out of the org export and keeps the mail of every other source', async () => {
    const SECRET = `Bi-mat-cuoc-hop-${randomUUID()}`;
    const m = await seedSent({ summary: SECRET, subject: `Cam on ${SECRET}` });
    const OTHER_SUBJECT = `Nhac-thanh-toan-${randomUUID()}`;
    const other = (await sqlAdmin<{ id: string }>(
      "INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status) VALUES ($1, 'transactional', 'finance.payment_reminder.notice1', $2, 'x.y', 'a@b.test', repeat('a', 64), $3, '{\"keep\":true}', '<export@y.test>', 'queued') RETURNING id",
      [orgId, m, OTHER_SUBJECT],
    )).rows[0]!.id;
    // The follow-up mail of the meeting is there to be left out.
    expect((await sqlAdmin<{ n: string }>("SELECT count(*)::text AS n FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'meetings.followup'", [orgId])).rows[0]?.n).not.toBe('0');
    const lines: string[] = [];
    await worker.stream('kernel.org.export.snapshot', { table: 'kernel.mail_message' }, { actor: SYSTEM, orgId }, async (raw) => {
      lines.push(...(raw as { lines: string[] }).lines);
    });
    const rows = lines.map((l) => JSON.parse(l) as { id: string; source: string });
    expect(rows.map((r) => r.id)).toContain(other);
    expect(rows.filter((r) => r.source === 'meetings.followup')).toEqual([]);
    expect(lines.join('\n')).not.toContain(SECRET);
  });

  // The personal-data finder (kernel.personal_data.find, owners and admins): a follow-up mail is found by its address, but the row shown holds only its id, address, status and time, not the payload, the subject
  // or the meeting id that name a meeting an owner or admin may not read (an attendees-only meeting). A mail of any other source is shown whole, as before.
  it('shows a follow-up mail found by its address as id, address, status and time only, and shows the mail of every other source whole', async () => {
    const SECRET = `Bi-mat-cuoc-hop-${randomUUID()}`;
    const m = await seedSent({ summary: SECRET, subject: `Cam on ${SECRET}` });
    // The address of a mail is written once (mail_message_guard), so the follow-up mail is found by the address it was sent to.
    const sent = (await sqlAdmin<{ id: string; to_address: string }>("SELECT id, to_address FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'meetings.followup' AND source_id = $2 LIMIT 1", [orgId, m])).rows[0]!;
    const followup = sent.id;
    const address = sent.to_address;
    const other = (await sqlAdmin<{ id: string }>(
      "INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status) VALUES ($1, 'transactional', 'finance.payment_reminder.notice1', $2, 'x.y', $3, repeat('a', 64), 'Nhac thanh toan', '{\"keep\":true}', $4, 'queued') RETURNING id",
      [orgId, randomUUID(), address, `<finder-${randomUUID()}@y.test>`],
    )).rows[0]!.id;
    const found = await runtime.execute<PersonalDataResult>('kernel.personal_data.find', { value: address }, { actor: asUser('owner'), orgId, idempotencyKey: randomUUID() });
    const mails = found.matches.filter((x) => x.column === 'ludy_kernel.mail_message.to_address');
    const ofFollowup = mails.find((x) => x.rowId === followup);
    const ofOther = mails.find((x) => x.rowId === other);
    // Findable and erasable still.
    expect(ofFollowup).toMatchObject({ handling: 'erase' });
    expect(Object.keys(ofFollowup!.row).sort()).toEqual(['created_at', 'id', 'status', 'to_address']);
    expect(ofFollowup!.row).toMatchObject({ id: followup, to_address: address, status: 'queued' });
    expect(JSON.stringify(found)).not.toContain(SECRET);
    expect(JSON.stringify(found)).not.toContain(m);
    // The other mail keeps its whole row.
    expect(ofOther!.row).toMatchObject({ id: other, subject: 'Nhac thanh toan', payload: { keep: true } });
  });

  // The weekly meetings notice's mail (#4967) is a left-out source too: found by its address, shown as id, address, status and time only, so the member's counts in its payload and its subject do not reach an owner or admin.
  it('shows a weekly notice mail found by its address as id, address, status and time only', async () => {
    const address = `weekly-${randomUUID()}@finder.test`;
    const COUNT_CANARY = 8_765_432;
    const weekly = (await sqlAdmin<{ id: string }>(
      "INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status) VALUES ($1, 'transactional', 'meetings.weekly', NULL, 'meetings.weekly', $2, repeat('e', 64), 'Tong ket tuan', $3::jsonb, $4, 'queued') RETURNING id",
      [orgId, address, JSON.stringify({ lang: 'vi', org: 'X', meetings: 3, decisions: 4, open: 5, overdue: COUNT_CANARY, cut: false, path: '/o/x/meetings?tool=digest' }), `<finder-weekly-${randomUUID()}@y.test>`],
    )).rows[0]!.id;
    const found = await runtime.execute<PersonalDataResult>('kernel.personal_data.find', { value: address }, { actor: asUser('owner'), orgId, idempotencyKey: randomUUID() });
    const ofWeekly = found.matches.filter((x) => x.column === 'ludy_kernel.mail_message.to_address').find((x) => x.rowId === weekly);
    expect(ofWeekly).toMatchObject({ handling: 'erase' });
    expect(Object.keys(ofWeekly!.row).sort()).toEqual(['created_at', 'id', 'status', 'to_address']);
    expect(ofWeekly!.row).toMatchObject({ id: weekly, to_address: address, status: 'queued' });
    expect(JSON.stringify(found)).not.toContain(String(COUNT_CANARY));
    expect(JSON.stringify(found)).not.toContain('Tong ket tuan');
  });

  // The delivery events of the mail log (#4577) follow their mail: an event of a left-out follow-up mail is left out too, so no exported event points at a message the snapshot does not hold.
  it('leaves the delivery events of the follow-up mails out of the org export and keeps those of every other mail', async () => {
    const m = await seedSent({});
    const other = (await sqlAdmin<{ id: string }>(
      "INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status) VALUES ($1, 'transactional', 'finance.payment_reminder.notice1', $2, 'x.y', 'a@b.test', repeat('c', 64), 's', '{\"keep\":true}', '<export-event@y.test>', 'queued') RETURNING id",
      [orgId, m],
    )).rows[0]!.id;
    const followups = (await sqlAdmin<{ id: string }>("SELECT id FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'meetings.followup' AND source_id = $2", [orgId, m])).rows.map((r) => r.id);
    expect(followups.length).toBeGreaterThan(0);
    const event = async (messageId: string, kind: string) =>
      (await sqlAdmin<{ id: string }>(
        "INSERT INTO ludy_kernel.mail_event (org_id, message_id, provider, provider_event_id, kind, occurred_at) VALUES ($1, $2, 'test', $3, $4, now()) RETURNING id",
        [orgId, messageId, randomUUID(), kind],
      )).rows[0]!.id;
    const leftOut = await Promise.all(followups.map((f) => event(f, 'delivered')));
    const kept = await event(other, 'delivered');
    const lines: string[] = [];
    await worker.stream('kernel.org.export.snapshot', { table: 'kernel.mail_event' }, { actor: SYSTEM, orgId }, async (raw) => {
      lines.push(...(raw as { lines: string[] }).lines);
    });
    const ids = lines.map((l) => (JSON.parse(l) as { id: string }).id);
    expect(ids).toContain(kept);
    for (const id of leftOut) expect(ids).not.toContain(id);
    // Every exported event has its message in the exported message table.
    const messages: string[] = [];
    await worker.stream('kernel.org.export.snapshot', { table: 'kernel.mail_message' }, { actor: SYSTEM, orgId }, async (raw) => {
      messages.push(...(raw as { lines: string[] }).lines.map((l) => (JSON.parse(l) as { id: string }).id));
    });
    for (const l of lines) expect(messages).toContain((JSON.parse(l) as { message_id: string }).message_id);
  });

  // The weekly meetings notice (#4967): its mail's payload holds a member's own counts of the attendees-only meetings and decisions they read, so the owner's export leaves the mail, its delivery events and the pointer
  // of a suppression row at it out, as it does for a follow-up mail, and keeps every other mail.
  it('leaves the weekly notice mails, their delivery events and the pointers at them out of the org export', async () => {
    const COUNT_CANARY = 7_654_321;
    const weekly = (await sqlAdmin<{ id: string }>(
      "INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status) VALUES ($1, 'transactional', 'meetings.weekly', NULL, 'meetings.weekly', 'w@b.test', repeat('7', 64), 'Tong ket', $2::jsonb, '<export-weekly@y.test>', 'queued') RETURNING id",
      [orgId, JSON.stringify({ lang: 'vi', org: 'X', meetings: 3, decisions: 4, open: 5, overdue: COUNT_CANARY, cut: false, path: '/o/x/meetings?tool=digest' })],
    )).rows[0]!.id;
    const other = (await sqlAdmin<{ id: string }>(
      "INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status) VALUES ($1, 'transactional', 'finance.payment_reminder.notice1', NULL, 'x.y', 'a@b.test', repeat('8', 64), 's', '{\"keep\":true}', '<export-weekly-other@y.test>', 'queued') RETURNING id",
      [orgId],
    )).rows[0]!.id;
    const event = async (messageId: string) =>
      (await sqlAdmin<{ id: string }>("INSERT INTO ludy_kernel.mail_event (org_id, message_id, provider, provider_event_id, kind, occurred_at) VALUES ($1, $2, 'test', $3, 'delivered', now()) RETURNING id", [orgId, messageId, randomUUID()])).rows[0]!.id;
    const weeklyEvent = await event(weekly);
    const otherEvent = await event(other);
    const suppress = async (hash: string, sourceMessageId: string) =>
      (await sqlAdmin<{ id: string }>("INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason, source_message_id) VALUES ($1, repeat($2, 64), 'all', 'hard_bounce', $3) RETURNING id", [orgId, hash, sourceMessageId])).rows[0]!.id;
    const ofWeekly = await suppress('9', weekly);
    const ofOther = await suppress('a', other);
    const dump = async (table: string) => {
      const lines: string[] = [];
      await worker.stream('kernel.org.export.snapshot', { table }, { actor: SYSTEM, orgId }, async (raw) => {
        lines.push(...(raw as { lines: string[] }).lines);
      });
      return lines;
    };
    const messages = await dump('kernel.mail_message');
    const messageIds = messages.map((l) => (JSON.parse(l) as { id: string }).id);
    expect(messageIds).toContain(other);
    expect(messageIds).not.toContain(weekly);
    expect(messages.join('\n')).not.toContain(String(COUNT_CANARY));
    const events = (await dump('kernel.mail_event')).map((l) => (JSON.parse(l) as { id: string }).id);
    expect(events).toContain(otherEvent);
    expect(events).not.toContain(weeklyEvent);
    const suppressions = new Map((await dump('kernel.mail_suppression')).map((l) => JSON.parse(l) as { id: string; source_message_id: string | null }).map((r) => [r.id, r]));
    expect(suppressions.get(ofWeekly)).toMatchObject({ reason: 'hard_bounce', source_message_id: null });
    expect(suppressions.get(ofOther)).toMatchObject({ source_message_id: other });
  });

  // The suppression list (#4584): a hard bounce or a complaint of a follow-up mail suppresses the address and names that mail in source_message_id. The mail is left out of the export (#4533), so the pointer goes; the row stays.
  it('keeps a suppression row of a follow-up mail in the org export but without its pointer at the mail, and keeps the pointer at every other mail', async () => {
    const m = await seedSent({});
    const other = (await sqlAdmin<{ id: string }>(
      "INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status) VALUES ($1, 'transactional', 'finance.payment_reminder.notice1', $2, 'x.y', 'a@b.test', repeat('c', 64), 's', '{\"keep\":true}', '<export-suppression@y.test>', 'queued') RETURNING id",
      [orgId, m],
    )).rows[0]!.id;
    const followup = (await sqlAdmin<{ id: string }>("SELECT id FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'meetings.followup' AND source_id = $2 LIMIT 1", [orgId, m])).rows[0]?.id;
    expect(followup).toBeDefined();
    const suppress = async (hash: string, reason: string, sourceMessageId: string | null) =>
      (await sqlAdmin<{ id: string }>(
        "INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason, source_message_id) VALUES ($1, repeat($2, 64), 'all', $3, $4) RETURNING id",
        [orgId, hash, reason, sourceMessageId],
      )).rows[0]!.id;
    const ofFollowup = await suppress('d', 'hard_bounce', followup!);
    const ofOther = await suppress('e', 'complaint', other);
    const ofNothing = await suppress('f', 'manual', null);
    const dump = async (table: string) => {
      const lines: string[] = [];
      await worker.stream('kernel.org.export.snapshot', { table }, { actor: SYSTEM, orgId }, async (raw) => {
        lines.push(...(raw as { lines: string[] }).lines);
      });
      return lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    };
    const rows = await dump('kernel.mail_suppression');
    const byId = new Map(rows.map((r) => [r.id as string, r]));
    // The row is there, with its hash and reason, and the key is present with null (not missing).
    expect(byId.get(ofFollowup)).toMatchObject({ to_hash: 'd'.repeat(64), reason: 'hard_bounce', source_message_id: null });
    expect(Object.keys(byId.get(ofFollowup)!)).toContain('source_message_id');
    expect(byId.get(ofOther)).toMatchObject({ reason: 'complaint', source_message_id: other });
    expect(byId.get(ofNothing)).toMatchObject({ reason: 'manual', source_message_id: null });
    // Every pointer left in the snapshot names a mail the snapshot holds.
    const messageIds = new Set((await dump('kernel.mail_message')).map((r) => r.id as string));
    for (const r of rows) if (r.source_message_id !== null) expect(messageIds.has(r.source_message_id as string), String(r.id)).toBe(true);
  });

  // Summary-ready and morning meeting mails (#5018) join MAIL_SOURCES_LEFT_OUT: omitted from the org export (mail_message, mail_event, and mail_suppression.source_message_id) and shown in personal_data.find as id, to_address, status and created_at only for both owner and admin.
  it('leaves summary_ready and morning mails out of the org export and limits finder rows for both owner and admin (#5018)', async () => {
    const meetingId = randomUUID();
    const address = `leftout-${randomUUID()}@erase.test`;
    const SUMMARY_SECRET = `Tom-tat-san-sang-${randomUUID()}`;
    const MORNING_SECRET = `Lich-hop-sang-${randomUUID()}`;
    const insertMail = async (source: string, sourceId: string | null, templateKey: string, subject: string, payload: unknown) =>
      (await sqlAdmin<{ id: string }>(
        "INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status) VALUES ($1, 'transactional', $2, $3, $4, $5, repeat('1', 64), $6, $7::jsonb, '<' || gen_random_uuid()::text || '@erase.test>', 'queued') RETURNING id",
        [orgId, source, sourceId, templateKey, address, subject, JSON.stringify(payload)],
      )).rows[0]!.id;
    const summaryReadyId = await insertMail(
      SUMMARY_READY_MAIL_SOURCE,
      meetingId,
      SUMMARY_READY_MAIL_SOURCE,
      SUMMARY_SECRET,
      { lang: 'vi', org: 'Công ty Xóa', path: `/o/cong-ty-xoa/meetings/${meetingId}` },
    );
    const morningId = await insertMail(
      MORNING_MAIL_SOURCE,
      null,
      MORNING_MAIL_SOURCE,
      MORNING_SECRET,
      { lang: 'vi', org: 'Công ty Xóa', count: 7, path: '/o/cong-ty-xoa/meetings' },
    );
    const controlId = await insertMail(
      'finance.payment_reminder.notice1',
      randomUUID(),
      'x.y',
      'Nhac thanh toan',
      { keep: true },
    );
    const insertEvent = async (messageId: string) =>
      (await sqlAdmin<{ id: string }>(
        "INSERT INTO ludy_kernel.mail_event (org_id, message_id, provider, provider_event_id, kind, occurred_at) VALUES ($1, $2, 'test', $3, 'delivered', now()) RETURNING id",
        [orgId, messageId, randomUUID()],
      )).rows[0]!.id;
    const summaryEventId = await insertEvent(summaryReadyId);
    const morningEventId = await insertEvent(morningId);
    const controlEventId = await insertEvent(controlId);
    const insertSuppression = async (hashChar: string, sourceMessageId: string) =>
      (await sqlAdmin<{ id: string }>(
        "INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason, source_message_id) VALUES ($1, repeat($2, 64), 'all', 'hard_bounce', $3) RETURNING id",
        [orgId, hashChar, sourceMessageId],
      )).rows[0]!.id;
    const summarySupId = await insertSuppression('2', summaryReadyId);
    const morningSupId = await insertSuppression('3', morningId);
    const controlSupId = await insertSuppression('4', controlId);

    const dump = async (table: string) => {
      const lines: string[] = [];
      await worker.stream('kernel.org.export.snapshot', { table }, { actor: SYSTEM, orgId }, async (raw) => {
        lines.push(...(raw as { lines: string[] }).lines);
      });
      return lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    };

    const exportedMessages = await dump('kernel.mail_message');
    const exportedMessageIds = new Set(exportedMessages.map((r) => r.id as string));
    expect(exportedMessageIds.has(summaryReadyId)).toBe(false);
    expect(exportedMessageIds.has(morningId)).toBe(false);
    expect(exportedMessageIds.has(controlId)).toBe(true);

    const exportedEvents = await dump('kernel.mail_event');
    const exportedEventIds = new Set(exportedEvents.map((r) => r.id as string));
    expect(exportedEventIds.has(summaryEventId)).toBe(false);
    expect(exportedEventIds.has(morningEventId)).toBe(false);
    expect(exportedEventIds.has(controlEventId)).toBe(true);

    const exportedSuppressions = new Map((await dump('kernel.mail_suppression')).map((r) => [r.id as string, r]));
    expect(exportedSuppressions.get(summarySupId)).toMatchObject({ to_hash: '2'.repeat(64), source_message_id: null });
    expect(exportedSuppressions.get(morningSupId)).toMatchObject({ to_hash: '3'.repeat(64), source_message_id: null });
    expect(exportedSuppressions.get(controlSupId)).toMatchObject({ to_hash: '4'.repeat(64), source_message_id: controlId });

    for (const caller of ['owner', 'admin'] as const) {
      const found = await runtime.execute<PersonalDataResult>('kernel.personal_data.find', { value: address }, { actor: asUser(caller), orgId, idempotencyKey: randomUUID() });
      const mails = found.matches.filter((x) => x.column === 'ludy_kernel.mail_message.to_address');
      const ofSummaryReady = mails.find((x) => x.rowId === summaryReadyId);
      const ofMorning = mails.find((x) => x.rowId === morningId);
      const ofControl = mails.find((x) => x.rowId === controlId);
      expect(ofSummaryReady).toMatchObject({ handling: 'erase' });
      expect(Object.keys(ofSummaryReady!.row).sort()).toEqual(['created_at', 'id', 'status', 'to_address']);
      expect(ofSummaryReady!.row).toMatchObject({ id: summaryReadyId, to_address: address, status: 'queued' });
      expect(ofMorning).toMatchObject({ handling: 'erase' });
      expect(Object.keys(ofMorning!.row).sort()).toEqual(['created_at', 'id', 'status', 'to_address']);
      expect(ofMorning!.row).toMatchObject({ id: morningId, to_address: address, status: 'queued' });
      const serialized = JSON.stringify(found);
      expect(serialized).not.toContain(meetingId);
      expect(serialized).not.toContain('/o/cong-ty-xoa/meetings');
      expect(serialized).not.toContain('"count"');
      expect(serialized).not.toContain(SUMMARY_SECRET);
      expect(serialized).not.toContain(MORNING_SECRET);
      expect(ofControl!.row).toMatchObject({ id: controlId, subject: 'Nhac thanh toan', payload: { keep: true } });
    }
  });

  // The erasure of a mention (#3020, ADR-0047 point 7): kernel.personal_data.erase redacts the meeting's rows, and the copy in its follow-up mails goes with them.
  describe('kernel.personal_data.erase', () => {
    const MENTION = 'khach.hang@erase.test';
    const asMfa = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal2' as const, sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) });
    const OTHER = 'nguoi.khac@erase.test';
    const erase = (value = MENTION) => runtime.execute<PersonalDataErasure>('kernel.personal_data.erase', { value }, { actor: asMfa('owner'), orgId, idempotencyKey: randomUUID() });
    const lastAudit = () =>
      sqlAdmin<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.personal_data.erase' ORDER BY id DESC LIMIT 1", [orgId]).then((r) => r.rows[0]?.detail);

    it('drops the payload and the subject of the follow-up mails of a meeting whose rows it changed, and only those', async () => {
      // The owner records these meetings, so the erasure may redact them at once.
      const touched = await seedSent({ recorder: 'owner', summary: `Gửi báo giá cho ${MENTION} trước thứ sáu.`, subject: "Tóm tắt họp với anh Khách" });
      const untouched = await seedSent({ recorder: 'owner', summary: 'Chốt kế hoạch quý.' });
      const other = (await sqlAdmin<{ id: string }>(
        "INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status) VALUES ($1, 'transactional', 'finance.payment_reminder.notice1', $2, 'x.y', 'a@b.test', repeat('b', 64), 's', '{\"keep\":true}', '<erase-other@y.test>', 'queued') RETURNING id",
        [orgId, touched],
      )).rows[0]!.id;
      const before = (await mail(touched))[0];
      expect(before?.payload).not.toBeNull();
      expect(before?.subject).not.toBeNull();

      const result = await erase();
      expect(result.erased.find((e) => e.column === 'ludy_meetings.meeting_result.summary')?.rows).toBe(1);

      const after = await mail(touched);
      expect(after).toHaveLength(1);
      // The row, its status and its recipient stay; the two copies of the text are gone.
      expect(after[0]).toMatchObject({ payload: null, subject: null, status: 'queued', to_address: 'attendee@erase.test' });
      const left = await mail(untouched);
      expect(left[0]?.payload).not.toBeNull();
      expect(left[0]?.subject).toBe('Tóm tắt');
      expect((await sqlAdmin<{ payload: unknown }>('SELECT payload FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = $2', [orgId, other])).rows[0]?.payload).toEqual({ keep: true });
      // The audit row holds a count, never the text.
      const detail = await lastAudit();
      expect(detail).toMatchObject({ follow_up_mails: 1 });
      expect(JSON.stringify(detail)).not.toContain('báo giá');
      expect(JSON.stringify(detail)).not.toContain(MENTION);
    });

    it('drops nothing when the erasure changed no row of the meeting', async () => {
      // A meeting the owner cannot read (another recorder's, the owner is no reader): the mention stays there, counted, and so does the mail.
      const hidden = await seedSent({ recorder: 'recorder', summary: `Nhắc ${OTHER} ký hợp đồng.`, subject: 'Tóm tắt' });
      const result = await erase(OTHER);
      expect(result.erased.find((e) => e.column === 'ludy_meetings.meeting_result.summary')).toBeUndefined();
      const kept = (await mail(hidden))[0];
      expect(kept?.payload).not.toBeNull();
      expect(kept?.subject).toBe('Tóm tắt');
      expect(await lastAudit()).toMatchObject({ follow_up_mails: 0 });
    });

    it('answers a retry and changes nothing while a send of that meeting holds the follow-up lock', async () => {
      const BUSY = 'dang.ban@erase.test';
      const busy = await seedSent({ recorder: 'owner', summary: `Gửi ${BUSY} bản ghi.` });
      const holder = new pg.Client({ connectionString: adminUrl });
      await holder.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [`meetings.followup:${orgId}:${busy}`]);
        await expect(erase(BUSY)).rejects.toMatchObject({ code: 'PERSONAL_DATA_BUSY' });
      } finally {
        await holder.query('ROLLBACK');
        await holder.end();
      }
      // The whole erasure rolled back: the summary still holds the value and the mail its copy.
      expect((await sqlAdmin<{ summary: string }>('SELECT summary FROM ludy_meetings.meeting_result WHERE org_id = $1 AND meeting_id = $2', [orgId, busy])).rows[0]?.summary).toContain(BUSY);
      expect((await mail(busy))[0]?.payload).not.toBeNull();
      // Asked again once the lock is free, it goes through.
      await erase(BUSY);
      expect((await mail(busy))[0]).toMatchObject({ payload: null, subject: null });
    });

    // #3025: mails whose own text mentions the value are dropped whether or not the meeting's rows changed.
    describe('by the mail\'s own text (#3025)', () => {
      const LEFT = 'con.lai@erase.test';
      // The send refuses an address, a link or a figure in the subject, so a value gets into a subject only past that check (a form it does not catch): seeded as the superuser, guard set aside.
      const setSubject = (meetingId: string, subject: string) =>
        admin(async (c) => {
          await c.query('BEGIN');
          await c.query('SET LOCAL session_replication_role = replica');
          await c.query("UPDATE ludy_kernel.mail_message SET subject = $3 WHERE org_id = $1 AND source = 'meetings.followup' AND source_id = $2", [orgId, meetingId, subject]);
          await c.query('COMMIT');
        });
      const deliver = async (meetingId: string) => {
        await sqlAdmin("UPDATE ludy_kernel.mail_message SET status = 'sending' WHERE org_id = $1 AND source = 'meetings.followup' AND source_id = $2", [orgId, meetingId]);
        await sqlAdmin("UPDATE ludy_kernel.mail_message SET status = 'sent', sent_at = now() WHERE org_id = $1 AND source = 'meetings.followup' AND source_id = $2", [orgId, meetingId]);
      };

      it('drops the mail when the recorder edited the value out of the meeting after the send, so the meeting has no hit', async () => {
        const value = 'da.sua@erase.test';
        const edited = await seedSent({ recorder: 'owner', summary: `Gửi ${value} bản chốt.`, subject: 'Tóm tắt tuần' });
        await sqlAdmin("UPDATE ludy_meetings.meeting_result SET summary = 'Gửi bản chốt.' WHERE org_id = $1 AND meeting_id = $2", [orgId, edited]);
        expect((await mail(edited))[0]?.payload).not.toBeNull();
        const out = await erase(value);
        expect(out.erased.find((e) => e.column === 'ludy_meetings.meeting_result.summary')).toBeUndefined();
        expect((await mail(edited))[0]).toMatchObject({ payload: null, subject: null, status: 'queued', to_address: 'attendee@erase.test' });
        expect(await lastAudit()).toMatchObject({ follow_up_mails: 1 });
      });

      // The payload is matched as its jsonb text, in which a quote and a backslash are escaped (\" and \\): the value must still be found next to them, in Vietnamese text, and a phone
      // number with the spaces and dots people write.
      it('finds the value in the payload next to quotes, backslashes and Vietnamese text, for an address and for a phone number', async () => {
        const value = 'trich.dan@erase.test';
        const quoted = await seedSent({ recorder: 'owner', summary: `Khách nói: "${value}" là địa chỉ đúng; đường dẫn C:\\thu\\${value}\\ và 'nháy đơn'.` });
        const phone = '0912345678';
        const phoned = await seedSent({ recorder: 'owner', summary: 'Gọi khách theo số 091 234 5678 hoặc 0912.345.678 sau 3 giờ chiều.' });
        // The meetings no longer mention either (the recorders edited them out), so only the mail's own text holds the value.
        await sqlAdmin("UPDATE ludy_meetings.meeting_result SET summary = 'Đã sửa.' WHERE org_id = $1 AND meeting_id = ANY ($2::uuid[])", [orgId, [quoted, phoned]]);
        expect(JSON.stringify((await mail(quoted))[0]?.payload)).toContain(value);
        // The text form the database matches really holds the escapes.
        const escaped = await sqlAdmin<{ q: boolean; b: boolean }>("SELECT position(E'\\\\\"' in payload::text) > 0 AS q, position(E'\\\\\\\\' in payload::text) > 0 AS b FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'meetings.followup' AND source_id = $2", [orgId, quoted]);
        expect(escaped.rows[0]).toEqual({ q: true, b: true });
        await erase(value);
        expect((await mail(quoted))[0]).toMatchObject({ payload: null, subject: null });
        expect((await mail(phoned))[0]?.payload).not.toBeNull();
        await erase(phone);
        expect((await mail(phoned))[0]).toMatchObject({ payload: null, subject: null });
      });

      it('drops the mail when the value is only in its subject', async () => {
        const value = 'chi.tieu.de@erase.test';
        const subjectOnly = await seedSent({ recorder: 'owner', summary: 'Chốt kế hoạch quý.' });
        await setSubject(subjectOnly, `Gửi ${value}`);
        const out = await erase(value);
        expect(out.erased.filter((e) => e.column.startsWith('ludy_meetings.'))).toEqual([]);
        expect((await mail(subjectOnly))[0]).toMatchObject({ payload: null, subject: null });
      });

      it('leaves every other mail alone: one without the value, another source, another org, and a mail of the same meeting that does not mention it', async () => {
        const value = 'chi.mot@erase.test';
        const clean = await seedSent({ recorder: 'owner', summary: 'Chốt kế hoạch quý.' });
        const same = await seedSent({ recorder: 'owner', summary: 'Chốt kế hoạch quý.' });
        await setSubject(same, `Gửi ${value}`);
        // A second mail of the same meeting, with text that does not mention the value.
        await sqlAdmin(
          `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status)
           SELECT org_id, stream, source, source_id, template_key, 'khac@erase.test', repeat('c', 64), 'Không có giá trị', '{"summary":"Chốt"}'::jsonb, '<' || gen_random_uuid()::text || '@erase.test>', 'queued' FROM ludy_kernel.mail_message WHERE org_id = $1 AND source = 'meetings.followup' AND source_id = $2 LIMIT 1`,
          [orgId, same],
        );
        const foreign = (await sqlAdmin<{ id: string }>(
          `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status) VALUES ($1, 'transactional', 'finance.payment_reminder.notice1', $2, 'x.y', 'a@b.test', repeat('d', 64), $3, '{"keep":true}'::jsonb, '<' || gen_random_uuid()::text || '@erase.test>', 'queued') RETURNING id`,
          [orgId, same, `Gửi ${value}`],
        )).rows[0]!.id;
        await erase(value);
        expect((await mail(clean))[0]?.payload).not.toBeNull();
        const rows = await mail(same);
        expect(rows.filter((r) => r.payload === null && r.subject === null)).toHaveLength(1);
        expect(rows.filter((r) => r.subject === 'Không có giá trị')).toHaveLength(1);
        expect((await sqlAdmin<{ subject: string | null; payload: unknown }>('SELECT subject, payload FROM ludy_kernel.mail_message WHERE org_id = $1 AND id = $2', [orgId, foreign])).rows[0]).toEqual({ subject: `Gửi ${value}`, payload: { keep: true } });
      });

      it('keeps the mail of a meeting the owner cannot read, counts it with the reason, and a delete then clears payload and subject', async () => {
        const value = 'phong.kin@erase.test';
        const hidden = await seedSent({ recorder: 'recorder', summary: 'Chốt kế hoạch quý.' });
        await setSubject(hidden, `Gửi ${value}`);
        const out = await erase(value);
        expect((await mail(hidden))[0]?.subject).toBe(`Gửi ${value}`);
        expect(out.kept.find((k) => k.column === 'ludy_meetings.followup_mail')).toMatchObject({ rows: 1, reason: expect.stringContaining('cannot read') });
        expect(await lastAudit()).toMatchObject({ follow_up_mails: 0 });
        // The recorder's own delete takes both copies of the text at once (payload and subject, #3063).
        await exec('recorder', 'meetings.meeting.delete', { meetingId: hidden });
        expect((await mail(hidden))[0]).toMatchObject({ payload: null, subject: null });
        const again = await erase(value);
        expect(again.kept.find((k) => k.column === 'ludy_meetings.followup_mail')).toBeUndefined();
        expect(await lastAudit()).toMatchObject({ follow_up_mails: 0 });
        // A mail from before the delete paths cleared the subject (the subject left behind, payload gone) is still cleared by erasing the value again.
        await setSubject(hidden, `Gửi ${value}`);
        await erase(value);
        expect((await mail(hidden))[0]).toMatchObject({ payload: null, subject: null });
        expect(await lastAudit()).toMatchObject({ follow_up_mails: 1 });
      });

      it('drops the subject of a mail whose payload is already gone, and a payload when the subject is empty', async () => {
        const value = 'cu.va.moi@erase.test';
        const purged = await seedSent({ recorder: 'owner', summary: 'Chốt kế hoạch quý.' });
        await setSubject(purged, `Gửi ${value}`);
        await sqlAdmin("UPDATE ludy_kernel.mail_message SET payload = NULL WHERE org_id = $1 AND source = 'meetings.followup' AND source_id = $2", [orgId, purged]);
        const noSubject = await seedSent({ recorder: 'owner', summary: `Gửi ${value} bản chốt.` });
        await sqlAdmin('UPDATE ludy_meetings.meeting_result SET summary = $3 WHERE org_id = $1 AND meeting_id = $2', [orgId, noSubject, 'Đã sửa.']);
        await admin(async (c) => {
          await c.query('BEGIN');
          await c.query('SET LOCAL session_replication_role = replica');
          await c.query("UPDATE ludy_kernel.mail_message SET subject = NULL WHERE org_id = $1 AND source = 'meetings.followup' AND source_id = $2", [orgId, noSubject]);
          await c.query('COMMIT');
        });
        expect((await mail(noSubject))[0]).toMatchObject({ subject: null });
        expect((await mail(noSubject))[0]?.payload).not.toBeNull();
        await erase(value);
        expect((await mail(purged))[0]).toMatchObject({ payload: null, subject: null });
        expect((await mail(noSubject))[0]).toMatchObject({ payload: null, subject: null });
      });

      it('says that a mail already delivered cannot be recalled, and says it only when one was dropped', async () => {
        const value = 'da.gui@erase.test';
        const sent = await seedSent({ recorder: 'owner', summary: 'Chốt kế hoạch quý.' });
        await setSubject(sent, `Gửi ${value}`);
        await deliver(sent);
        const unsure = await seedSent({ recorder: 'owner', summary: 'Chốt kế hoạch quý.' });
        await setSubject(unsure, `Gửi ${value}`);
        await sqlAdmin("UPDATE ludy_kernel.mail_message SET status = 'sending' WHERE org_id = $1 AND source = 'meetings.followup' AND source_id = $2", [orgId, unsure]);
        await sqlAdmin("UPDATE ludy_kernel.mail_message SET status = 'ambiguous' WHERE org_id = $1 AND source = 'meetings.followup' AND source_id = $2", [orgId, unsure]);
        const failed = await seedSent({ recorder: 'owner', summary: 'Chốt kế hoạch quý.' });
        await setSubject(failed, `Gửi ${value}`);
        await sqlAdmin("UPDATE ludy_kernel.mail_message SET status = 'sending' WHERE org_id = $1 AND source = 'meetings.followup' AND source_id = $2", [orgId, failed]);
        await sqlAdmin("UPDATE ludy_kernel.mail_message SET status = 'failed' WHERE org_id = $1 AND source = 'meetings.followup' AND source_id = $2", [orgId, failed]);
        const queued = await seedSent({ recorder: 'owner', summary: 'Chốt kế hoạch quý.' });
        await setSubject(queued, `Gửi ${LEFT}`);
        const out = await erase(value);
        expect((await mail(sent))[0]).toMatchObject({ payload: null, subject: null, status: 'sent' });
        const note = out.kept.find((k) => k.column === 'ludy_kernel.mail_message.payload');
        // The sent one and the one whose outcome is unknown (ambiguous) count; the one that failed never reached a recipient.
        expect(note).toMatchObject({ rows: 2 });
        expect((await mail(failed))[0]).toMatchObject({ payload: null, subject: null, status: 'failed' });
        expect(note?.reason).toMatch(/cannot be recalled/);
        expect(note?.reason).toMatch(/mailboxes/);
        // A queued mail is dropped (and fails to render), with no such line.
        const second = await erase(LEFT);
        expect((await mail(queued))[0]).toMatchObject({ payload: null, subject: null, status: 'queued' });
        expect(second.kept.find((k) => k.column === 'ludy_kernel.mail_message.payload')).toBeUndefined();
        expect(JSON.stringify(await lastAudit())).not.toContain('cannot be recalled');
      });

      // #3063: a number of fewer than 10 digits may be a date or a figure; the mail pass leaves such mails and counts them.
      it('leaves a mail alone for a number of fewer than 10 digits, counts it, and still drops one for a 10-digit number', async () => {
        const dated = await seedSent({ recorder: 'owner', summary: 'Hẹn ngày 2026-11-12 hoặc 20261112 gửi báo giá 12345678 đồng.' });
        await sqlAdmin("UPDATE ludy_meetings.meeting_result SET summary = 'Đã sửa.' WHERE org_id = $1 AND meeting_id = $2", [orgId, dated]);
        const short = await erase('20261112');
        expect((await mail(dated))[0]?.payload).not.toBeNull();
        expect(short.kept.find((k) => k.column === 'ludy_meetings.followup_mail')).toMatchObject({ rows: 1, reason: expect.stringContaining('fewer than 10 digits') });
        expect(await lastAudit()).toMatchObject({ follow_up_mails: 0 });
        const long = await seedSent({ recorder: 'owner', summary: 'Gọi 0912345678 sau 3 giờ.' });
        await sqlAdmin("UPDATE ludy_meetings.meeting_result SET summary = 'Đã sửa.' WHERE org_id = $1 AND meeting_id = $2", [orgId, long]);
        const out = await erase('0912345678');
        expect((await mail(long))[0]).toMatchObject({ payload: null, subject: null });
        expect(out.kept.find((k) => k.column === 'ludy_meetings.followup_mail')).toBeUndefined();
      });

      // #3064: the meeting rows of a short number are not redacted either, so the per-meeting pass finds no changed row and drops nothing: the mail keeps its payload and subject.
      it('keeps the follow-up mail of a meeting whose rows hold a number of fewer than 10 digits, as the rows themselves are kept', async () => {
        const dated = await seedSent({ recorder: 'owner', summary: 'Hẹn ngày 2026-11-12 gửi báo giá.', subject: 'Báo giá hạn 2026-11-12' });
        const out = await erase('20261112');
        expect(await sqlAdmin<{ summary: string }>('SELECT summary FROM ludy_meetings.meeting_result WHERE org_id = $1 AND meeting_id = $2', [orgId, dated]).then((r) => r.rows[0]?.summary)).toBe('Hẹn ngày 2026-11-12 gửi báo giá.');
        expect((await mail(dated))[0]).toMatchObject({ subject: 'Báo giá hạn 2026-11-12' });
        expect((await mail(dated))[0]?.payload).not.toBeNull();
        expect(await lastAudit()).toMatchObject({ follow_up_mails: 0 });
        expect(out.erased.filter((r) => r.column.startsWith('ludy_meetings.'))).toEqual([]);
      });

      // The scan runs under a statement timeout of its own: one the timeout stops skips the by-text pass and says so, and the rest of the erasure is done. The timeout is made to bite
      // deterministically, not by data volume (#3073): for the test only, the database's matcher (ludy_kernel.text_mentions) is wrapped so that it sleeps for 30 s on one marker text, and
      // one follow-up mail carries that marker as its subject. The scan must evaluate the matcher on that mail, so it can never finish inside the 2 s timeout below, however fast the runner.
      // The wrapper changes nothing for any other text, and the real matcher is put back when the test ends (each run has its own database).
      it('skips the by-text pass and says so when the scan hits the statement timeout, and still erases the rest', async () => {
        const value = 'cham.qua@erase.test';
        const small = await seedSent({ recorder: 'owner', summary: `Gửi ${value} bản chốt.` });
        const leftover = await seedSent({ recorder: 'owner', summary: `Gửi ${value} bản hai.` });
        await sqlAdmin("UPDATE ludy_meetings.meeting_result SET summary = 'Đã sửa.' WHERE org_id = $1 AND meeting_id = $2", [orgId, leftover]);
        const slow = randomUUID();
        const SLOW_MARKER = 'slow-scan-marker-3073';
        await admin(async (c) => {
          await c.query('BEGIN');
          await c.query('ALTER FUNCTION ludy_kernel.text_mentions(text, text, text) RENAME TO text_mentions_real');
          await c.query(
            `CREATE FUNCTION ludy_kernel.text_mentions(p_text text, p_kind text, p_value text) RETURNS boolean LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, pg_temp AS $f$
             BEGIN
               IF p_text = '${SLOW_MARKER}' THEN PERFORM pg_catalog.pg_sleep(30); END IF;
               RETURN ludy_kernel.text_mentions_real(p_text, p_kind, p_value);
             END $f$`,
          );
          await c.query('GRANT EXECUTE ON FUNCTION ludy_kernel.text_mentions(text, text, text) TO ludy_tenant');
          await c.query('SET LOCAL session_replication_role = replica');
          await c.query(
            `INSERT INTO ludy_kernel.mail_message (org_id, stream, source, source_id, template_key, to_address, to_hash, subject, payload, message_id_header, status)
             VALUES ($1, 'transactional', 'meetings.followup', $2, 'x.y', 'cham@erase.test', repeat('e', 64), $3, jsonb_build_object('t', 'khong co gi o day'), '<' || gen_random_uuid()::text || '@erase.test>', 'queued')`,
            [orgId, slow, SLOW_MARKER],
          );
          await c.query('COMMIT');
        });
        try {
          const url = new URL(adminUrl);
          url.username = 'ludy_app';
          url.password = 'test-app-pw';
          // 2 s: far above what the other statements of the erasure need, far below the 30 s the marker mail makes the scan wait.
          const fast = createPool({ connectionString: url.toString(), max: 2, statementTimeoutMs: 2000 });
          pools.push(fast);
          const quick = new Runtime(createDb(fast), { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] });
          const out = await quick.execute<PersonalDataErasure>('kernel.personal_data.erase', { value }, { actor: asMfa('owner'), orgId, idempotencyKey: randomUUID() });
          // The first pass (the meeting whose rows changed) was done; the by-text pass was skipped and said so; the leftover mail stays.
          expect((await mail(small))[0]).toMatchObject({ payload: null, subject: null });
          expect(out.kept.find((k) => k.column === 'ludy_meetings.followup_mail')).toMatchObject({ rows: 0, reason: expect.stringContaining('too many to search in time') });
          expect((await mail(leftover))[0]?.payload).not.toBeNull();
          expect(await lastAudit()).toMatchObject({ follow_up_mails: 1 });
        } finally {
          await admin(async (c) => {
            await c.query('BEGIN');
            await c.query('SET LOCAL session_replication_role = replica');
            await c.query('DELETE FROM ludy_kernel.mail_message WHERE org_id = $1 AND source_id = $2', [orgId, slow]);
            await c.query('DROP FUNCTION ludy_kernel.text_mentions(text, text, text)');
            await c.query('ALTER FUNCTION ludy_kernel.text_mentions_real(text, text, text) RENAME TO text_mentions');
            await c.query('COMMIT');
          });
        }
        // Asked again without the large mail, the leftover goes.
        await erase(value);
        expect((await mail(leftover))[0]).toMatchObject({ payload: null, subject: null });
      });

      it('finds the leftover when the same erasure is run again, and answers a retry while a send holds the lock', async () => {
        const value = 'chay.lai@erase.test';
        const again = await seedSent({ recorder: 'owner', summary: `Gửi ${value} bản chốt.` });
        await sqlAdmin("UPDATE ludy_meetings.meeting_result SET summary = 'Gửi bản chốt.' WHERE org_id = $1 AND meeting_id = $2", [orgId, again]);
        const holder = new pg.Client({ connectionString: adminUrl });
        await holder.connect();
        try {
          await holder.query('BEGIN');
          await holder.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))', [`meetings.followup:${orgId}:${again}`]);
          await expect(erase(value)).rejects.toMatchObject({ code: 'PERSONAL_DATA_BUSY' });
        } finally {
          await holder.query('ROLLBACK');
          await holder.end();
        }
        expect((await mail(again))[0]?.payload).not.toBeNull();
        await erase(value);
        expect((await mail(again))[0]).toMatchObject({ payload: null, subject: null });
        // A second run finds nothing more.
        await erase(value);
        expect(await lastAudit()).toMatchObject({ follow_up_mails: 0 });
      });

      it('drops payload and subject of personal_note mails sent from unpublished draft meetings on delete and personal_data.erase (#4292)', async () => {
        const seedDraftPersonal = async (recorder: string, summary: string) => {
          const meetingId = randomUUID();
          await sqlAdmin(
            `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
             VALUES ($1, $2, 'Họp nháp xóa', 'vi', now(), now() + interval '30 minutes', 1800, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
            [orgId, meetingId, users[recorder]],
          );
          await exec(recorder, 'meetings.summary.save', { meetingId, summary, decisions: [] });
          const draft = await query<FollowupDraft>(recorder, 'meetings.followup.draft', { meetingId, stage: 'draft' });
          await exec(
            recorder,
            'meetings.followup.send',
            {
              meetingId,
              factsKey: draft.factsKey,
              stage: 'draft',
              style: 'personal_note',
              confirmUnpublished: true,
              subject: 'Ghi chú sau họp',
              body: 'Chào An,\n\nCảm ơn bạn đã trao đổi hôm nay.\n\nNhắn lại giúp mình nhé.',
              recipients: ['attendee@erase.test'],
              confirmedOutsiders: ['attendee@erase.test'],
              confirmRepeat: false,
              fromVy: true,
              reviewed: true,
            },
            randomUUID(),
          );
          return meetingId;
        };

        const deletedDraft = await seedDraftPersonal('recorder', 'Trao đổi bản nháp trước khi chốt.');
        expect((await mail(deletedDraft))[0]?.payload).not.toBeNull();
        await exec('recorder', 'meetings.meeting.delete', { meetingId: deletedDraft });
        expect((await mail(deletedDraft))[0]).toMatchObject({ payload: null, subject: null, status: 'queued' });

        const PERSONAL_NOTE_MENTION = 'khach.note.draft@erase.test';
        const erasedDraft = await seedDraftPersonal('owner', `Gửi lại ghi chú nháp cho ${PERSONAL_NOTE_MENTION} tuần này.`);
        expect((await mail(erasedDraft))[0]?.payload).toMatchObject({ style: 'personal_note' });
        await erase(PERSONAL_NOTE_MENTION);
        expect((await mail(erasedDraft))[0]).toMatchObject({ payload: null, subject: null, status: 'queued' });
      });

      it('drops queued bilingual follow-up mail payload and subject on meeting delete and personal_data.erase (#5225)', async () => {
        const seedBilingualSent = async (recorder: string, viSummary: string, enSummary: string) => {
          const meetingId = randomUUID();
          await sqlAdmin(
            `INSERT INTO ludy_meetings.meeting (org_id, id, title, language, started_at, ended_at, length_seconds, recorder_user_id, visibility, status, consent_method, consent_confirmed_by, consent_confirmed_at, consent_notice_version, audio_retention_date, text_retention_date)
             VALUES ($1, $2, 'Họp song ngữ xóa', 'vi', now(), now() + interval '30 minutes', 1800, $3, 'attendees', 'ready', 'told_at_start', $3, now(), '1.0', current_date + 30, current_date + 365)`,
            [orgId, meetingId, users[recorder]],
          );
          await exec(recorder, 'meetings.summary.save', { meetingId, summary: viSummary, decisions: [] });
          await exec(recorder, 'meetings.result.publish', { meetingId, confirmed: true });
          const src = await query<TranslationSource>(recorder, 'meetings.translation.source', { meetingId, stage: 'published', to: 'en' });
          await exec(recorder, 'meetings.minutes_version.publish', {
            meetingId,
            language: 'en',
            hash: src.hash,
            segments: [{ key: 'summary', text: enSummary }],
          });
          const enDraft = await query<FollowupDraft>(recorder, 'meetings.followup.draft', { meetingId, versionLanguage: 'en' });
          await exec(
            recorder,
            'meetings.followup.send',
            {
              meetingId,
              stage: 'published',
              versionLanguage: 'en',
              factsKey: enDraft.factsKey,
              subject: enDraft.words.subject,
              greeting: enDraft.words.greeting,
              lead: enDraft.words.lead,
              closing: enDraft.words.closing,
              recipients: ['attendee@erase.test'],
              confirmedOutsiders: ['attendee@erase.test'],
              confirmRepeat: false,
              fromVy: false,
              reviewed: false,
            },
            randomUUID(),
          );
          return meetingId;
        };

        const deletedBilingual = await seedBilingualSent('recorder', 'Chốt báo giá.', 'Quote agreed.');
        expect((await mail(deletedBilingual))[0]?.payload).toMatchObject({ lang: 'en' });
        await exec('recorder', 'meetings.meeting.delete', { meetingId: deletedBilingual });
        expect((await mail(deletedBilingual))[0]).toMatchObject({ payload: null, subject: null, status: 'queued' });

        const BILINGUAL_MENTION = 'khach.song.ngu@erase.test';
        const erasedBilingual = await seedBilingualSent(
          'owner',
          `Chốt báo giá cho ${BILINGUAL_MENTION}.`,
          `Quote agreed for ${BILINGUAL_MENTION}.`,
        );
        expect((await mail(erasedBilingual))[0]?.payload).toMatchObject({ lang: 'en' });
        await erase(BILINGUAL_MENTION);
        const remainingVersions = await sqlAdmin<{ id: string }>(
          'SELECT id FROM ludy_meetings.minutes_version WHERE org_id = $1 AND meeting_id = $2',
          [orgId, erasedBilingual],
        );
        expect(remainingVersions.rows).toEqual([]);
        expect((await mail(erasedBilingual))[0]).toMatchObject({ payload: null, subject: null, status: 'queued' });
      });
    });
  });
});
