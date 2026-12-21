// SPDX-License-Identifier: AGPL-3.0-only
// "Sửa ở mọi dòng" on PostgreSQL 17 (#6190, slice 1): the recorder fixes a misheard word on the draft lines they tick, and nowhere else.
// - the offer lists the draft lines that hold the word whole and exactly as typed (a different tone mark, another case and the word inside a longer word are not matches; a decomposed (NFD) spelling is);
// - the rewrite changes exactly the ticked lines, keeps their times, marks them corrected, and its audit row holds ids and counts, never a word;
// - a line that changed since the offer, a published transcript, a member who is not the recorder, a new text that would hold personal data the old one did not, an invalid or unchanged word and a repeated key are handled as stated.
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run makes its own database.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { TRANSCRIPT_SEGMENTS_MAX, type TranscriptWordMatches, type TranscriptWordMatchesBatch } from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { meetingsCommands, meetingsQueries } from '@ludy/mod-meetings';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

interface Line {
  id: string;
  text: string;
  start_seconds: string;
  end_seconds: string;
  corrected: boolean;
  stage: string;
  speaker_label: string;
}

suite('fix a misheard word on every chosen draft line on PostgreSQL (#6190)', () => {
  const dbName = `ludy_test_transcript_replace_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  const pools: pg.Pool[] = [];
  let orgId = '';
  let runtime: Runtime;
  const users: Record<string, string> = {};
  const asUser = (who: string) => ({ type: 'user' as const, userId: users[who] as string, aal: 'aal1' as const });
  const refuses = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => (error as { code?: string }).code ?? 'ERR');

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }
  const sql = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin(async (c) => (await c.query<R>(text, params)).rows);
  const lines = (meetingId: string) =>
    sql<Line>('SELECT id, text, start_seconds::text, end_seconds::text, corrected, stage, speaker_label FROM ludy_meetings.transcript_segment WHERE org_id = $1 AND meeting_id = $2 ORDER BY start_seconds, id', [orgId, meetingId]);

  // A meeting of the recorder with these draft lines, one every ten seconds.
  async function meetingWith(texts: string[]): Promise<{ meetingId: string; lines: Line[] }> {
    const { meetingId } = await runtime.execute<{ meetingId: string }>(
      'meetings.meeting.create',
      { title: `Họp ${randomUUID().slice(0, 8)}`, language: 'vi', visibility: 'org', keepVideo: false, liveNotes: false, summaryTemplate: 'general', consentMethod: 'told_at_start' },
      { actor: asUser('recorder'), orgId },
    );
    await runtime.execute(
      'meetings.transcript.draft_store',
      { meetingId, segments: texts.map((text, i) => ({ startSeconds: i * 10, endSeconds: i * 10 + 9, speakerLabel: 'Người nói 1', text })) },
      { actor: asUser('recorder'), orgId },
    );
    return { meetingId, lines: await lines(meetingId) };
  }
  const matches = (who: string, meetingId: string, from: string) =>
    runtime.query<TranscriptWordMatches>('meetings.transcript.word_matches', { meetingId, from }, { actor: asUser(who), orgId });
  const matchesBatch = (who: string, meetingId: string, tokens: string[]) =>
    runtime.query<TranscriptWordMatchesBatch>('meetings.transcript.word_matches_batch', { meetingId, tokens }, { actor: asUser(who), orgId });
  const waitForBlockedLock = async (blockerPid: number): Promise<void> => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const waiting = await sql<{ waiting: number }>(
        `SELECT count(*)::int AS waiting
         FROM pg_catalog.pg_stat_activity a
         WHERE a.datname = current_database()
           AND $1::int = ANY(pg_catalog.pg_blocking_pids(a.pid))`,
        [blockerPid],
      );
      if ((waiting[0]?.waiting ?? 0) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('Timed out waiting for concurrent command to block on lock');
  };
  const replace = (who: string, meetingId: string, from: string, to: string, chosen: Array<{ segmentId: string; version: string }>, idempotencyKey?: string) =>
    runtime.execute<{ meetingId: string; segments: number; occurrences: number }>(
      'meetings.transcript.replace_word',
      { meetingId, from, to, segments: chosen },
      { actor: asUser(who), orgId, ...(idempotencyKey === undefined ? {} : { idempotencyKey }) },
    );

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
    pools.push(appPool);
    runtime = new Runtime(createDb(appPool), { manifests: TEST_MANIFESTS }).register({ commands: [...kernelCommands, ...meetingsCommands], queries: [...kernelQueries({ inboundDomain: null }), ...meetingsQueries] });
    for (const key of ['owner', 'recorder', 'other']) {
      users[key] = await upsertIdentity(createDb(appPool), { issuer: 'transcript-replace', subject: key, email: `${key}@transcript-replace.test`, name: null });
    }
    orgId = (await createOrg(runtime, asUser('owner'), 'Công ty Sửa từ')).orgId;
    await sql("INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'member')", [orgId, users.recorder, users.other]);
  }, 300_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('offers the lines that hold the word whole and exactly, rewrites only the ticked ones, keeps their times, and audits ids and counts only', async () => {
    const decomposed = 'Crôp mới ra mắt'; // "Crôp" written with a combining circumflex
    const made = await meetingWith([
      'Crôp ra mắt hôm nay, Crôp rất tốt', // 2
      'Anh Thanh nói về Crôp', // 1; "Thanh" is not "Thành"
      'Crôpx và Thành duyệt', // 0: inside a longer word
      'crôp viết thường', // 0: another case
      'Thành duyệt Crôp.', // 1, not ticked
      decomposed, // 1: the decomposed spelling
    ]);
    const [a, b, c, d, e, f] = made.lines as [Line, Line, Line, Line, Line, Line];

    const offer = await matches('recorder', made.meetingId, 'Crôp');
    expect(offer.capped).toBe(false);
    expect(offer.matches.map((m) => [m.segmentId, m.occurrences])).toEqual([[a.id, 2], [b.id, 1], [e.id, 1], [f.id, 1]]);
    // A different tone mark is not the same word.
    expect((await matches('recorder', made.meetingId, 'Thanh')).matches.map((m) => m.segmentId)).toEqual([b.id]);
    expect((await matches('recorder', made.meetingId, 'Thành')).matches.map((m) => m.segmentId)).toEqual([c.id, e.id]);

    // The recorder ticks three of the four offered lines.
    const version = (id: string) => offer.matches.find((m) => m.segmentId === id)!.version;
    const done = await replace('recorder', made.meetingId, 'Crôp', 'Crove', [a, b, f].map((l) => ({ segmentId: l.id, version: version(l.id) })));
    expect(done).toEqual({ meetingId: made.meetingId, segments: 3, occurrences: 4 });

    const after = new Map((await lines(made.meetingId)).map((l) => [l.id, l]));
    expect(after.get(a.id)?.text).toBe('Crove ra mắt hôm nay, Crove rất tốt');
    expect(after.get(b.id)?.text).toBe('Anh Thanh nói về Crove');
    expect(after.get(f.id)?.text).toBe('Crove mới ra mắt');
    // The line that was not ticked, the longer word, the other case and the other tone mark are as they were; the times of every line are as they were.
    for (const untouched of [c, d, e]) expect(after.get(untouched.id)?.text).toBe(untouched.text);
    for (const line of made.lines) {
      expect(after.get(line.id)?.start_seconds).toBe(line.start_seconds);
      expect(after.get(line.id)?.end_seconds).toBe(line.end_seconds);
      // The speaker of a line is kept, rewritten or not.
      expect(after.get(line.id)?.speaker_label).toBe('Người nói 1');
    }
    expect([a, b, f].every((l) => after.get(l.id)?.corrected === true)).toBe(true);
    expect([c, d, e].every((l) => after.get(l.id)?.corrected === false)).toBe(true);

    // The audit row names the meeting, the lines and the counts, and no word.
    const audits = await sql<{ detail: Record<string, unknown> }>("SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.transcript.replace_word' AND outcome = 'ok'", [orgId]);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.detail).toEqual(expect.objectContaining({ meetingId: made.meetingId, segmentIds: [a.id, b.id, f.id].sort(), segments: 3, occurrences: 4 }));
    const detail = JSON.stringify(audits[0]?.detail);
    expect(detail).not.toContain('Crôp');
    expect(detail).not.toContain('Crove');
    expect(detail).not.toContain('Cro\u0302p');
  });

  it('refuses a member who is not the recorder, a changed line, a published transcript, a duplicate line and a word that may not be written', async () => {
    const made = await meetingWith(['Crôp một', 'Crôp hai']);
    const [x, y] = made.lines as [Line, Line];
    const offer = await matches('recorder', made.meetingId, 'Crôp');
    const chosen = offer.matches.map((m) => ({ segmentId: m.segmentId, version: m.version }));

    // Not the recorder: the same answer as for a meeting that is not there, for the offer and for the rewrite.
    expect(await refuses(matches('other', made.meetingId, 'Crôp'))).toBe('MEETING_NOT_FOUND');
    expect(await refuses(replace('other', made.meetingId, 'Crôp', 'Crove', chosen))).toBe('MEETING_NOT_FOUND');
    expect(await refuses(replace('owner', made.meetingId, 'Crôp', 'Crove', chosen))).toBe('MEETING_NOT_FOUND');

    // A word that may not be written, an unchanged word, a line named twice, and a line of another meeting.
    expect(await refuses(replace('recorder', made.meetingId, 'Crôp', 'Cr<b>ove', chosen))).toBe('TRANSCRIPT_WORD_INVALID');
    expect(await refuses(replace('recorder', made.meetingId, 'Crôp', 'Cro\u200bve', chosen))).toBe('TRANSCRIPT_WORD_INVALID');
    // Invisible marks that are not format characters: the combining grapheme joiner and the variation selectors.
    for (const hidden of ['Cro\u034fve', 'Crove\ufe0f', 'Crove\ufe00', 'Crove\u{e0101}']) {
      expect(await refuses(replace('recorder', made.meetingId, 'Crôp', hidden, chosen)), hidden).toBe('TRANSCRIPT_WORD_INVALID');
    }
    // A word that holds a square bracket (#7568): a placeholder of a redacted value is written by the redaction only, so a rewrite cannot forge one for data that was never there.
    for (const forged of ['[đã ẩn: số điện thoại]', '[đã ẩn: email]', '[đã ẩn: CCCD]', 'Crove]', '[Crove', 'Cro[v]e']) {
      expect(await refuses(replace('recorder', made.meetingId, 'Crôp', forged, chosen)), forged).toBe('TRANSCRIPT_WORD_INVALID');
    }
    expect((await lines(made.meetingId)).map((l) => l.text)).toEqual(['Crôp một', 'Crôp hai']);
    expect(await refuses(replace('recorder', made.meetingId, 'Crôp', 'Crôp', chosen))).toBe('TRANSCRIPT_WORD_UNCHANGED');
    expect(await refuses(replace('recorder', made.meetingId, 'Crôp', 'Crove', [chosen[0]!, chosen[0]!]))).not.toBeNull();
    const other = await meetingWith(['Crôp ở họp khác']);
    expect(await refuses(replace('recorder', made.meetingId, 'Crôp', 'Crove', [{ segmentId: other.lines[0]!.id, version: chosen[0]!.version }]))).toBe('TRANSCRIPT_SEGMENT_NOT_FOUND');
    // A chosen line that was fixed by hand since the offer no longer holds the word: it is refused as changed, and the offer lists the other line only.
    await runtime.execute('meetings.transcript.correct', { segmentId: y.id, text: 'Giờ là Crove hai' }, { actor: asUser('recorder'), orgId });
    expect(await refuses(replace('recorder', made.meetingId, 'Crôp', 'Crove', [{ segmentId: y.id, version: chosen[1]!.version }]))).toBe('TRANSCRIPT_SEGMENT_STALE');
    const fresh = (await matches('recorder', made.meetingId, 'Crôp')).matches;
    expect(fresh.map((m) => m.segmentId)).toEqual([x.id]);

    // A line that changed since the offer is refused, and nothing is written for any line of the call.
    await runtime.execute('meetings.transcript.correct', { segmentId: x.id, text: 'Crôp một, đã sửa tay' }, { actor: asUser('recorder'), orgId });
    expect(await refuses(replace('recorder', made.meetingId, 'Crôp', 'Crove', [{ segmentId: x.id, version: fresh[0]!.version }]))).toBe('TRANSCRIPT_SEGMENT_STALE');
    expect((await lines(made.meetingId)).find((l) => l.id === x.id)?.text).toBe('Crôp một, đã sửa tay');

    // A published transcript: not offered, not rewritten.
    const published = await meetingWith(['Crôp đã công bố']);
    await sql("UPDATE ludy_meetings.transcript_segment SET stage = 'published' WHERE org_id = $1 AND meeting_id = $2", [orgId, published.meetingId]);
    expect((await matches('recorder', published.meetingId, 'Crôp')).matches).toEqual([]);
    expect(await refuses(replace('recorder', published.meetingId, 'Crôp', 'Crove', [{ segmentId: published.lines[0]!.id, version: chosen[0]!.version }]))).toBe('TRANSCRIPT_NOT_DRAFT');
    expect((await lines(published.meetingId))[0]?.text).toBe('Crôp đã công bố');
  });

  it('refuses a new text that holds personal data the old one did not, and lets a line that already held it be fixed', async () => {
    const made = await meetingWith(['Gửi Crôp cho lan@example.com', 'Crôp thứ hai']);
    const [p, q] = made.lines as [Line, Line];
    const offer = (await matches('recorder', made.meetingId, 'Crôp')).matches;
    const version = (id: string) => offer.find((m) => m.segmentId === id)!.version;

    // The new word is an email address: the detector finds a value the old text did not hold.
    expect(await refuses(replace('recorder', made.meetingId, 'Crôp', 'minh@example.com', [{ segmentId: q.id, version: version(q.id) }]))).toBe('TRANSCRIPT_REPLACEMENT_HAS_PERSONAL_DATA');
    expect((await lines(made.meetingId)).find((l) => l.id === q.id)?.text).toBe('Crôp thứ hai');

    // A line that already holds an address is fixed as any other: the count of personal values does not grow.
    expect(await replace('recorder', made.meetingId, 'Crôp', 'Crove', [{ segmentId: p.id, version: version(p.id) }])).toMatchObject({ segments: 1, occurrences: 1 });
    expect((await lines(made.meetingId)).find((l) => l.id === p.id)?.text).toBe('Gửi Crove cho lan@example.com');
  });

  it('refuses to match or turn the placeholder of a redacted value back into an address', async () => {
    const made = await meetingWith(['Liên hệ [đã ẩn: email] nhé']);
    const [line] = made.lines as [Line];
    // Words inside a redaction marker are skipped so a bulk word fix can neither match nor corrupt a redacted placeholder.
    expect((await matches('recorder', made.meetingId, 'email')).matches).toEqual([]);
    // Even if the caller passes the line's current version directly, replacing a word inside the marker is refused;
    // and replacing a word outside the marker with an address is still blocked by the personal-data detector.
    const outside = (await matches('recorder', made.meetingId, 'nhé')).matches;
    const chosen = [{ segmentId: line.id, version: outside[0]!.version }];
    expect(await refuses(replace('recorder', made.meetingId, 'email', 'khach@example.com', chosen))).toBe('TRANSCRIPT_WORD_NOT_FOUND');
    expect(await refuses(replace('recorder', made.meetingId, 'nhé', 'khach@example.com', chosen))).toBe('TRANSCRIPT_REPLACEMENT_HAS_PERSONAL_DATA');
    expect((await lines(made.meetingId))[0]?.text).toBe('Liên hệ [đã ẩn: email] nhé');
  });

  it('refuses a rewrite that would make a line longer than a line may be, and writes nothing for any line of the call (#7570)', async () => {
    // 3,990 characters with the word at both ends: an 80-character word makes it 4,142, a short one 3,992.
    const long = `Crôp ${'a'.repeat(3_980)} Crôp`;
    expect(long).toHaveLength(3_990);
    const made = await meetingWith([long, 'Crôp ngắn']);
    const [big, small] = made.lines as [Line, Line];
    const offer = (await matches('recorder', made.meetingId, 'Crôp')).matches;
    const chosen = offer.map((m) => ({ segmentId: m.segmentId, version: m.version }));
    expect(await refuses(replace('recorder', made.meetingId, 'Crôp', 'x'.repeat(80), chosen))).toBe('TRANSCRIPT_TEXT_TOO_LONG');
    const untouched = await lines(made.meetingId);
    expect(untouched.find((l) => l.id === big.id)?.text).toBe(long);
    expect(untouched.find((l) => l.id === small.id)?.text).toBe('Crôp ngắn');
    expect(untouched.every((l) => l.corrected === false)).toBe(true);
    // The same call with a word that fits goes through.
    expect(await replace('recorder', made.meetingId, 'Crôp', 'Crove', chosen)).toMatchObject({ segments: 2, occurrences: 3 });
    expect((await lines(made.meetingId)).find((l) => l.id === big.id)?.text).toBe(long.replaceAll('Crôp', 'Crove'));
  });

  it('lets one of two rewrites of the same line at the same offer win and refuses the other as changed (#7570)', async () => {
    const made = await meetingWith(['Crôp một lần']);
    const [x] = made.lines as [Line];
    const offer = (await matches('recorder', made.meetingId, 'Crôp')).matches;
    const chosen = offer.map((m) => ({ segmentId: m.segmentId, version: m.version }));
    // Two calls at once, as two open windows of the recorder would send them: the meeting row lock puts one after the other, and the second finds the line changed.
    const codes = await Promise.all([refuses(replace('recorder', made.meetingId, 'Crôp', 'Crove', chosen)), refuses(replace('recorder', made.meetingId, 'Crôp', 'Cơ rốp', chosen))]);
    expect(codes.filter((code) => code === null)).toHaveLength(1);
    expect(codes.filter((code) => code === 'TRANSCRIPT_SEGMENT_STALE')).toHaveLength(1);
    const text = (await lines(made.meetingId)).find((l) => l.id === x.id)?.text;
    expect(text).toBe(codes[0] === null ? 'Crove một lần' : 'Cơ rốp một lần');
  });

  it('refuses to write a redaction mark by hand: a word fix, a correction or a merge that raises the count of marks (#7630)', async () => {
    const made = await meetingWith(['Gọi [đã ẩn: Crôp] nhé', 'Gọi [đã ẩn: email] nhé', 'Gọi [đã ẩn:', 'email] nhé', 'Một dòng thường']);
    const [fake, real, half, rest, plain] = made.lines as [Line, Line, Line, Line, Line];
    const texts = () => lines(made.meetingId).then((rows) => rows.map((l) => l.text));
    const original = ['Gọi [đã ẩn: Crôp] nhé', 'Gọi [đã ẩn: email] nhé', 'Gọi [đã ẩn:', 'email] nhé', 'Một dòng thường'];

    // A word fix: "Crôp" inside a bracket pair that only looks like a mark becomes the word of a real one.
    const offer = (await matches('recorder', made.meetingId, 'Crôp')).matches;
    expect(offer.map((m) => m.segmentId)).toEqual([fake.id]);
    expect(await refuses(replace('recorder', made.meetingId, 'Crôp', 'email', offer.map((m) => ({ segmentId: m.segmentId, version: m.version }))))).toBe('TRANSCRIPT_REDACTION_MARK_FORGED');
    expect(await texts()).toEqual(original);

    // A correction: any text is accepted by the command, so it is the count that decides.
    const correct = (segmentId: string, text: string) => runtime.execute('meetings.transcript.correct', { segmentId, text }, { actor: asUser('recorder'), orgId });
    expect(await refuses(correct(plain.id, 'Gọi [đã ẩn: số điện thoại] nhé'))).toBe('TRANSCRIPT_REDACTION_MARK_FORGED');
    expect(await refuses(correct(real.id, 'Gọi [đã ẩn: email] và [đã ẩn: CCCD] nhé'))).toBe('TRANSCRIPT_REDACTION_MARK_FORGED');
    expect(await texts()).toEqual(original);
    // A line with a real mark is fixed around it, and a mark can be taken out by hand.
    await correct(real.id, 'Gọi anh Nam [đã ẩn: email] nhé');
    await correct(fake.id, 'Gọi [đã ẩn: Crôp nhé');
    expect((await texts())[0]).toBe('Gọi [đã ẩn: Crôp nhé');
    await correct(real.id, 'Gọi anh Nam nhé');
    expect((await texts())[1]).toBe('Gọi anh Nam nhé');

    // A merge: the two halves of a mark joined into one line.
    const merge = (firstSegmentId: string, secondSegmentId: string) =>
      runtime.execute('meetings.transcript.merge_lines', { meetingId: made.meetingId, firstSegmentId, secondSegmentId }, { actor: asUser('recorder'), orgId });
    expect(await refuses(merge(half.id, rest.id))).toBe('TRANSCRIPT_REDACTION_MARK_FORGED');
    expect(await texts()).toEqual(['Gọi [đã ẩn: Crôp nhé', 'Gọi anh Nam nhé', 'Gọi [đã ẩn:', 'email] nhé', 'Một dòng thường']);
    // Two lines that are not halves of a mark merge as before.
    await merge(rest.id, plain.id);
    expect((await texts()).at(-1)).toBe('email] nhé Một dòng thường');
  });

  it('refuses a word fix that makes a bracket pair open like a mark, by a colon written after "ẩn" (#7630)', async () => {
    const made = await meetingWith(['Gọi [đã ẩn Crôp] nhé', 'Một dòng thường']);
    const [fake] = made.lines as [Line, Line];
    const offer = (await matches('recorder', made.meetingId, 'ẩn')).matches;
    const chosen = offer.filter((m) => m.segmentId === fake.id).map((m) => ({ segmentId: m.segmentId, version: m.version }));
    expect(chosen).toHaveLength(1);
    expect(await refuses(replace('recorder', made.meetingId, 'ẩn', 'ẩn:', chosen))).toBe('TRANSCRIPT_REDACTION_MARK_FORGED');
    expect((await lines(made.meetingId)).map((l) => l.text)).toEqual(['Gọi [đã ẩn Crôp] nhé', 'Một dòng thường']);
  });

  it('counts a mark on its folded form: a zero-width space, a no-break space, a full-width colon or bracket, a look-alike bracket and a Cyrillic letter do not get one past the refusal (#7630)', async () => {
    const made = await meetingWith(['Một dòng thường', 'Dòng thứ hai']);
    const [plain] = made.lines as [Line, Line];
    const correct = (segmentId: string, text: string) => runtime.execute('meetings.transcript.correct', { segmentId, text }, { actor: asUser('recorder'), orgId });
    for (const forged of [
      'Gọi [đã\u200b ẩn: email] nhé',
      'Gọi [đã\u00a0ẩn: email] nhé',
      'Gọi [đã ẩn\uff1a email] nhé',
      'Gọi \uff3bđã ẩn: email\uff3d nhé',
      'Gọi \u3010đã ẩn: email\u3011 nhé',
      'Gọi \u301ađã ẩn: email\u301b nhé',
      'Gọi [đã ẩn: em\u0430il] nhé',
      'Gọi [đã ẩn: tên] nhé',
      'Gọi [ĐÃ ẨN: EMAIL] nhé',
    ]) {
      expect(await refuses(correct(plain.id, forged)), JSON.stringify(forged)).toBe('TRANSCRIPT_REDACTION_MARK_FORGED');
    }
    expect((await lines(made.meetingId))[0]?.text).toBe('Một dòng thường');
  });

  it('checks the speaker label too: a correction or a rename that adds a mark is refused, one that keeps or removes a mark is not (#7630)', async () => {
    const { meetingId } = await runtime.execute<{ meetingId: string }>(
      'meetings.meeting.create',
      { title: `Họp ${randomUUID().slice(0, 8)}`, language: 'vi', visibility: 'org', keepVideo: false, liveNotes: false, summaryTemplate: 'general', consentMethod: 'told_at_start' },
      { actor: asUser('recorder'), orgId },
    );
    // draft_store writes whole drafts and is not checked: a redacted export that is brought back carries its marks.
    await runtime.execute(
      'meetings.transcript.draft_store',
      {
        meetingId,
        segments: [
          { startSeconds: 0, endSeconds: 9, speakerLabel: 'Người nói 1', text: 'Xin chào' },
          { startSeconds: 10, endSeconds: 19, speakerLabel: 'Anh [đã ẩn: email]', text: 'Chào anh' },
          { startSeconds: 20, endSeconds: 29, speakerLabel: 'Người nói 3', text: 'Tạm biệt' },
        ],
      },
      { actor: asUser('recorder'), orgId },
    );
    const [one, marked] = await lines(meetingId);
    const correctLabel = (segmentId: string, speakerLabel: string) => runtime.execute('meetings.transcript.correct', { segmentId, speakerLabel }, { actor: asUser('recorder'), orgId });
    const rename = (label: string, name: string, confirmMerge?: boolean) =>
      runtime.execute('meetings.speaker.name', { meetingId, label, name, ...(confirmMerge === undefined ? {} : { confirmMerge }) }, { actor: asUser('recorder'), orgId });
    const labels = () => lines(meetingId).then((rows) => rows.map((l) => l.speaker_label));

    // A mark added to a label that had none: by a correction, and by a rename (also in a folded form).
    expect(await refuses(correctLabel(one!.id, 'Anh [đã ẩn: email]'))).toBe('TRANSCRIPT_REDACTION_MARK_FORGED');
    expect(await refuses(correctLabel(one!.id, 'Anh \uff3bđã ẩn: email\uff3d'))).toBe('TRANSCRIPT_REDACTION_MARK_FORGED');
    expect(await refuses(rename('Người nói 1', 'Anh [đã ẩn: số điện thoại]'))).toBe('TRANSCRIPT_REDACTION_MARK_FORGED');
    expect(await refuses(rename('Người nói 3', 'Anh [đã\u200b ẩn: CCCD]'))).toBe('TRANSCRIPT_REDACTION_MARK_FORGED');
    expect(await labels()).toEqual(['Người nói 1', 'Anh [đã ẩn: email]', 'Người nói 3']);

    // A label that already holds a mark keeps it, or loses it.
    await correctLabel(marked!.id, 'Anh Nam [đã ẩn: email]');
    await rename('Anh Nam [đã ẩn: email]', 'Anh Nam');
    expect(await labels()).toEqual(['Người nói 1', 'Anh Nam', 'Người nói 3']);
    await rename('Người nói 3', 'Chị Lan');
    expect(await labels()).toEqual(['Người nói 1', 'Anh Nam', 'Chị Lan']);
  });

  it('refuses relabeling or swapping a redaction mark kind and folds confusable prefixes on the skeleton (#7635)', async () => {
    const made = await meetingWith([
      'Gọi [đã ẩn: email] nhé',
      '[đã ẩn: email] gọi anh Nam',
      'Gọi [đã ẩn: EMAIL] nhé',
      'Một dòng thường',
      'Số giấy tờ [đã ẩn: CCCD] đã nhận',
    ]);
    const [relabelLine, swapLine, upperEmailLine, plainLine, cccdLine] = made.lines as [Line, Line, Line, Line, Line];
    const texts = () => lines(made.meetingId).then((rows) => rows.map((l) => l.text));
    const original = [
      'Gọi [đã ẩn: email] nhé',
      '[đã ẩn: email] gọi anh Nam',
      'Gọi [đã ẩn: EMAIL] nhé',
      'Một dòng thường',
      'Số giấy tờ [đã ẩn: CCCD] đã nhận',
    ];
    const correct = (segmentId: string, text: string) => runtime.execute('meetings.transcript.correct', { segmentId, text }, { actor: asUser('recorder'), orgId });
    const merge = (firstSegmentId: string, secondSegmentId: string) =>
      runtime.execute('meetings.transcript.merge_lines', { meetingId: made.meetingId, firstSegmentId, secondSegmentId }, { actor: asUser('recorder'), orgId });

    // Relabeling or swapping a real kind via `correct` is refused.
    expect(await refuses(correct(relabelLine.id, 'Gọi [đã ẩn: CCCD] nhé'))).toBe('TRANSCRIPT_REDACTION_MARK_FORGED');
    expect(await refuses(correct(swapLine.id, 'gọi anh Nam [đã ẩn: số điện thoại]'))).toBe('TRANSCRIPT_REDACTION_MARK_FORGED');

    // `word_matches` skips exact REDACTION_MARK_BY_KIND spans (`[đã ẩn: email]`), while an uppercase variant (`[đã ẩn: EMAIL]`) is matched and relabeling it via `replace_word` (`EMAIL` -> `CCCD`) is refused.
    const exactOffer = (await matches('recorder', made.meetingId, 'email')).matches;
    expect(exactOffer.map((m) => m.segmentId)).not.toContain(relabelLine.id);
    const upperOffer = (await matches('recorder', made.meetingId, 'EMAIL')).matches;
    expect(upperOffer.map((m) => m.segmentId)).toEqual([upperEmailLine.id]);
    const relabelTarget = upperOffer.map((m) => ({ segmentId: m.segmentId, version: m.version }));
    expect(await refuses(replace('recorder', made.meetingId, 'EMAIL', 'CCCD', relabelTarget))).toBe('TRANSCRIPT_REDACTION_MARK_FORGED');

    // Confusable prefix homoglyphs via `correct` are refused.
    expect(await refuses(correct(plainLine.id, 'Gọi [đ\u0430\u0303 \u0430\u0302\u0309\u043d: email] nhé'))).toBe('TRANSCRIPT_REDACTION_MARK_FORGED');
    expect(await refuses(correct(plainLine.id, 'Gọi [đã ẩn\u2236 tên] nhé'))).toBe('TRANSCRIPT_REDACTION_MARK_FORGED');
    expect(await texts()).toEqual(original);

    // Control: keeping the same kind while editing surrounding words succeeds.
    await correct(relabelLine.id, 'Gọi anh Minh [đã ẩn: email] nhé');
    expect((await texts())[0]).toBe('Gọi anh Minh [đã ẩn: email] nhé');

    // Control: merging two adjacent lines that already carry `[đã ẩn: email]` and `[đã ẩn: CCCD]` succeeds.
    const mergePair = await meetingWith(['Gửi [đã ẩn: email]', 'và [đã ẩn: CCCD]']);
    const [firstMark, secondMark] = mergePair.lines as [Line, Line];
    await runtime.execute(
      'meetings.transcript.merge_lines',
      { meetingId: mergePair.meetingId, firstSegmentId: firstMark.id, secondSegmentId: secondMark.id },
      { actor: asUser('recorder'), orgId },
    );
    expect((await lines(mergePair.meetingId)).map((l) => l.text)).toEqual(['Gửi [đã ẩn: email] và [đã ẩn: CCCD]']);
    // Also verify the untouched lines in `made` remain intact (and `merge` helper is exercised if needed).
    expect(await refuses(merge(plainLine.id, cccdLine.id))).toBeNull();
  });

  it('refuses the look-alikes of the square brackets in a new word as it does the ASCII ones (#7630)', async () => {
    const made = await meetingWith(['Crôp một', 'Crôp hai']);
    const chosen = (await matches('recorder', made.meetingId, 'Crôp')).matches.map((m) => ({ segmentId: m.segmentId, version: m.version }));
    for (const forged of ['\uff3bCrove', 'Crove\uff3d', '\u3010Crove\u3011', '\u3014Crove', 'Crove\u3015', '\u2045Crove', 'Crove\u2046', '\u27e6Crove', 'Crove\u27e7', '\u2772Crove', 'Crove\u2773']) {
      expect(await refuses(replace('recorder', made.meetingId, 'Crôp', forged, chosen)), forged).toBe('TRANSCRIPT_WORD_INVALID');
    }
    expect((await lines(made.meetingId)).map((l) => l.text)).toEqual(['Crôp một', 'Crôp hai']);
  });

  it('writes the whole line as NFC, not only the word that was chosen (#7569)', async () => {
    // Words typed with combining marks (a legacy NFD row in storage): matching is done on the NFC text, so the line is stored as NFC and the untouched words are normalised with the chosen one.
    const decomposed = 'Vie\u0323\u0302t Cro\u0302p và Cro\u0302p';
    const made = await meetingWith([decomposed]);
    const [x] = made.lines as [Line];
    // draft_store normalizes new writes to NFC (#11006); seed a legacy NFD row directly to verify replace_word normalizes pre-existing NFD lines.
    await sql('UPDATE ludy_meetings.transcript_segment SET text = $1 WHERE org_id = $2 AND id = $3', [decomposed, orgId, x.id]);
    expect((await lines(made.meetingId))[0]?.text).toBe(decomposed);
    const offer = (await matches('recorder', made.meetingId, 'Crôp')).matches;
    expect(offer.map((m) => m.occurrences)).toEqual([2]);
    await replace('recorder', made.meetingId, 'Crôp', 'Crove', offer.map((m) => ({ segmentId: m.segmentId, version: m.version })));
    const stored = (await lines(made.meetingId))[0];
    expect(stored?.text).toBe('Việt Crove và Crove'.normalize('NFC'));
    expect(stored?.text).toBe(stored?.text.normalize('NFC'));
    expect(stored?.speaker_label).toBe('Người nói 1');
    expect(stored?.start_seconds).toBe(x.start_seconds);
  });

  it('writes once for a repeated key', async () => {
    const made = await meetingWith(['Crôp lặp lại']);
    const [r] = made.lines as [Line];
    const offer = (await matches('recorder', made.meetingId, 'Crôp')).matches;
    const chosen = [{ segmentId: r.id, version: offer[0]!.version }];
    const key = randomUUID();
    const before = (await sql<{ n: string }>("SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.transcript.replace_word' AND target_id = $2", [orgId, made.meetingId]))[0]?.n;
    const first = await replace('recorder', made.meetingId, 'Crôp', 'Crove', chosen, key);
    const stamp = (await lines(made.meetingId))[0];
    const second = await replace('recorder', made.meetingId, 'Crôp', 'Crove', chosen, key);
    expect(second).toEqual(first);
    expect((await lines(made.meetingId))[0]).toEqual(stamp);
    const afterRows = (await sql<{ n: string }>("SELECT count(*)::text AS n FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'meetings.transcript.replace_word' AND target_id = $2", [orgId, made.meetingId]))[0]?.n;
    expect(Number(afterRows) - Number(before)).toBe(1);
  });

  it('re-verifies text retention and recorder ownership under FOR NO KEY UPDATE in replace_word (#10552)', async () => {
    // Case 1: retention expires while replace_word waits for the meeting row lock.
    const expiring = await meetingWith(['Crôp sắp hết hạn']);
    const expiringOffer = (await matches('recorder', expiring.meetingId, 'Crôp')).matches;
    const expiringChosen = expiringOffer.map((m) => ({ segmentId: m.segmentId, version: m.version }));
    const blocker1 = new pg.Client({ connectionString: adminUrl });
    await blocker1.connect();
    try {
      const pid1 = (await blocker1.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]!.pid;
      await blocker1.query('BEGIN');
      await blocker1.query('SELECT id FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [orgId, expiring.meetingId]);
      await blocker1.query(
        "UPDATE ludy_meetings.meeting SET text_retention_date = ((now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date - 1) WHERE org_id = $1 AND id = $2",
        [orgId, expiring.meetingId],
      );
      const pending = refuses(replace('recorder', expiring.meetingId, 'Crôp', 'Crove', expiringChosen));
      await waitForBlockedLock(pid1);
      await blocker1.query('COMMIT');
      expect(await pending).toBe('MEETING_NOT_FOUND');
    } finally {
      await blocker1.query('ROLLBACK').catch(() => undefined);
      await blocker1.end();
    }
    expect((await lines(expiring.meetingId))[0]?.text).toBe('Crôp sắp hết hạn');

    // Case 2: recorder ownership transfers while replace_word waits for the meeting row lock.
    const transferred = await meetingWith(['Crôp chuyển quyền']);
    const transferOffer = (await matches('recorder', transferred.meetingId, 'Crôp')).matches;
    const transferChosen = transferOffer.map((m) => ({ segmentId: m.segmentId, version: m.version }));
    const blocker2 = new pg.Client({ connectionString: adminUrl });
    await blocker2.connect();
    try {
      const pid2 = (await blocker2.query<{ pid: number }>('SELECT pg_catalog.pg_backend_pid() AS pid')).rows[0]!.pid;
      await blocker2.query('BEGIN');
      await blocker2.query('SELECT id FROM ludy_meetings.meeting WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE', [orgId, transferred.meetingId]);
      await blocker2.query('UPDATE ludy_meetings.meeting SET recorder_user_id = $3 WHERE org_id = $1 AND id = $2', [orgId, transferred.meetingId, users.other]);
      const pending = refuses(replace('recorder', transferred.meetingId, 'Crôp', 'Crove', transferChosen));
      await waitForBlockedLock(pid2);
      await blocker2.query('COMMIT');
      expect(await pending).toBe('MEETING_NOT_FOUND');
    } finally {
      await blocker2.query('ROLLBACK').catch(() => undefined);
      await blocker2.end();
    }
    expect((await lines(transferred.meetingId))[0]?.text).toBe('Crôp chuyển quyền');
  });

  it('bounds readDraftLines with LIMIT + 1 sentinel and caches NFC-equivalent tokens in word_matches_batch (#10552)', async () => {
    // NFC/NFD equivalence and duplicates in word_matches_batch.
    const nfcMeeting = await meetingWith(['Crôp bản một', 'Cro\u0302p bản hai', 'Crove bản ba']);
    const batch = await matchesBatch('recorder', nfcMeeting.meetingId, ['Crôp', 'Cro\u0302p', 'Crôp', 'Crove']);
    expect(batch.results.map((r) => r.token)).toEqual(['Crôp', 'Cro\u0302p', 'Crôp', 'Crove']);
    expect(batch.results[0]?.matches).toEqual(batch.results[1]?.matches);
    expect(batch.results[0]?.matches).toEqual(batch.results[2]?.matches);
    expect(batch.results[0]?.matches).toHaveLength(2);
    expect(batch.results[3]?.matches).toHaveLength(1);
    expect(batch.results.every((r) => r.capped === false)).toBe(true);

    // Oversized draft (TRANSCRIPT_SEGMENTS_MAX + 1 rows): row 1 matches, row 5001 is past the read bound, and capped is true.
    const { meetingId: giantId } = await runtime.execute<{ meetingId: string }>(
      'meetings.meeting.create',
      { title: `Họp lớn ${randomUUID().slice(0, 8)}`, language: 'vi', visibility: 'org', keepVideo: false, liveNotes: false, summaryTemplate: 'general', consentMethod: 'told_at_start' },
      { actor: asUser('recorder'), orgId },
    );
    const totalRows = TRANSCRIPT_SEGMENTS_MAX + 1;
    await sql(
      `INSERT INTO ludy_meetings.transcript_segment (org_id, id, meeting_id, speaker_label, text, start_seconds, end_seconds, stage, tainted)
       SELECT $1, gen_random_uuid(), $2, 'Lan',
              CASE WHEN g IN (1, $3) THEN 'Crôp biên' ELSE 'Dòng thường' END,
              g, g, 'draft', false
       FROM generate_series(1, $3) AS g`,
      [orgId, giantId, totalRows],
    );
    const boundedSingle = await matches('recorder', giantId, 'Crôp');
    expect(boundedSingle.capped).toBe(true);
    expect(boundedSingle.matches).toHaveLength(1);

    const boundedBatch = await matchesBatch('recorder', giantId, ['Crôp', 'Cro\u0302p']);
    expect(boundedBatch.results).toHaveLength(2);
    expect(boundedBatch.results.every((r) => r.capped === true && r.matches.length === 1)).toBe(true);
  });
});
