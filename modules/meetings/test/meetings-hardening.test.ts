// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for meetings.ts (#11445), on a mocked connection (the real rows are covered by apps/kernel/test/meetings*.db.test.ts):
//   1. The clock of the call decides every retention day and the recording_now window
//   2. The video retention date is the stored calendar day
//   3. A stop and a delete check the meeting again under their locks, and refuse one that is gone
//   4. Reader changes refuse an expired meeting, and ids in any case are one id
//   5. Media reads are bounded and ordered, and a run of 0xFF bytes is no MP3
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
  type Transaction,
} from 'kysely';
import { describe, expect, it } from 'vitest';
import type { Database } from '@ludy/db';
import type { CommandContext, QueryContext } from '@ludy/kernel-runtime';
import {
  detectMediaContainer,
  meetingAudioRead,
  meetingDelete,
  meetingExtensionStatus,
  meetingGet,
  meetingList,
  meetingMediaMeta,
  meetingOwnerDelete,
  meetingReaderAdd,
  meetingReaderRemove,
  meetingRecordingNow,
  meetingRecordingStopped,
  meetingVideoRead,
  meetingVisibleIds,
} from '../src/meetings.ts';

const ORG_ID = '00000000-0000-7000-8000-00000000000a';
const RECORDER_ID = '00000000-0000-7000-8000-0000000001ab';
const READER_ID = '00000000-0000-7000-8000-0000000001ac';
const MEETING_ID = '00000000-0000-7000-8000-0000000002ab';
const OTHER_MEETING_ID = '00000000-0000-7000-8000-0000000002ac';

// 2026-12-21T00:00:00+07:00 = 2026-12-20T17:00:00.000Z
const BEFORE_MIDNIGHT = new Date('2026-12-20T16:59:59.000Z');
const AT_MIDNIGHT = new Date('2026-12-20T17:00:00.000Z');
const TEXT_DAY = '2026-12-21';

type Row = Record<string, unknown>;

function meetingRow(over: Row = {}): Row {
  return {
    id: MEETING_ID,
    recorder_user_id: RECORDER_ID,
    visibility: 'attendees',
    title: 'Họp tuần',
    language: 'vi',
    status: 'ready',
    started_at: new Date('2026-12-20T02:00:00.000Z'),
    ended_at: null,
    length_seconds: null,
    keep_video: true,
    live_notes: false,
    summary_template: 'general',
    place: null,
    minutes_template_name: null,
    minutes_template_sections: null,
    minutes_template_hash: null,
    consent_method: 'verbal',
    consent_confirmed_by: RECORDER_ID,
    consent_confirmed_at: new Date('2026-12-20T02:00:00.000Z'),
    consent_notice_version: 'v1',
    recording_stop_reason: null,
    platform_transcript_cut: false,
    audio_retention_date: TEXT_DAY,
    text_retention_date: TEXT_DAY,
    created_at: new Date('2026-12-20T02:00:00.000Z'),
    updated_at: new Date('2026-12-20T02:00:00.000Z'),
    extension_token_id: null,
    audio_day: TEXT_DAY,
    text_day: TEXT_DAY,
    ...over,
  };
}

interface MockState {
  // The plain reads of the meeting, in order (the last one repeats); null is a meeting that is gone.
  meeting?: Array<Row | null>;
  recorded?: boolean;
  // Whether the closing UPDATE or DELETE of the meeting still finds its row.
  written?: boolean;
  video?: Row;
  agenda?: Row[];
  audio?: Row[];
}

function setup(state: MockState, now: Date) {
  const executed: Array<{ sql: string; parameters: readonly unknown[] }> = [];
  let meetingReads = 0;
  const file = { fileId: 'f1', storageKey: 'k1', generation: null, sizeBytes: '10', sha256: 'ab', contentType: 'audio/webm', videoDay: TEXT_DAY };

  const answer = (text: string): Row[] => {
    if (text.includes('pg_advisory_xact_lock')) return [];
    if (text.includes('UPDATE ludy_meetings.meeting\n') || text.startsWith('delete from "ludy_meetings"."meeting" ')) return state.written === false ? [] : [{ id: MEETING_ID }];
    if (text.includes('meeting_owner_delete')) return [{ deleted: true }];
    if (text.includes('AS recorded')) return [{ recorded: state.recorded ?? false }];
    if (text.includes('FROM ludy_meetings.audio_segment a ')) return state.audio ?? [];
    if (text.includes('is_meeting_reader')) return [{ ok: true }];
    if (text.includes('media_key_read')) return [{ key_id: 'key', wrapped_key: Buffer.from('00', 'hex') }];
    if (text.includes('"ludy_kernel"."file"')) return [file];
    if (text.includes('from "ludy_meetings"."calendar_agenda"')) return state.agenda ?? [];
    if (text.includes('from "ludy_meetings"."meeting_video"')) return state.video ? [state.video] : [];
    if (text.includes('from "ludy_kernel"."tenant_member"')) return [{ role: 'member' }];
    if (text.startsWith('select') && text.includes('from "ludy_meetings"."meeting" ')) {
      const list = state.meeting ?? [meetingRow()];
      const row = list[Math.min(meetingReads, list.length - 1)] ?? null;
      meetingReads += 1;
      return row ? [row] : [];
    }
    return [];
  };

  const conn: DatabaseConnection = {
    async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
      executed.push({ sql: compiled.sql, parameters: compiled.parameters });
      return { rows: answer(compiled.sql) as R[], numAffectedRows: BigInt(0) };
    },
    async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
      yield* [] as QueryResult<R>[];
    },
  };
  class MockDriver extends DummyDriver implements Driver {
    override async acquireConnection(): Promise<DatabaseConnection> {
      return conn;
    }
  }
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new MockDriver(),
      createIntrospector: (d) => new PostgresIntrospector(d),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  const audits: Row[] = [];
  const ctx = {
    trx: db as unknown as Transaction<Database>,
    orgId: ORG_ID,
    actor: { type: 'user' as const, userId: RECORDER_ID, aal: 'aal1' as const },
    commandId: '00000000-0000-7000-8000-000000009999',
    now,
    audit: (detail: Row) => {
      audits.push(detail);
    },
  };
  return {
    command: ctx as unknown as CommandContext,
    query: ctx as unknown as QueryContext,
    executed,
    audits,
    find: (part: string) => executed.filter((q) => q.sql.includes(part)),
    lockKeys: () => executed.filter((q) => q.sql.includes('pg_advisory_xact_lock')).map((q) => String(q.parameters[0])),
  };
}

const NOT_FOUND = { code: 'MEETING_NOT_FOUND', status: 404 };
const SHREDDED = { code: 'MEDIA_KEY_SHREDDED', status: 404 };

describe('the clock of the call (#11445)', () => {
  const ref = { meetingId: MEETING_ID };
  it.each([
    ['meetings.meeting.get', NOT_FOUND, (ctx: QueryContext) => meetingGet.handler(ctx, ref)],
    ['meetings.meeting.extension_status', NOT_FOUND, (ctx: QueryContext) => meetingExtensionStatus.handler(ctx, ref)],
    ['meetings.meeting.audio_read', SHREDDED, (ctx: QueryContext) => meetingAudioRead.handler(ctx, ref)],
    ['meetings.meeting.video_read', SHREDDED, (ctx: QueryContext) => meetingVideoRead.handler(ctx, ref)],
    ['meetings.meeting.media_meta (audio)', SHREDDED, (ctx: QueryContext) => meetingMediaMeta.handler(ctx, { ...ref, kind: 'audio' })],
    ['meetings.meeting.media_meta (video)', SHREDDED, (ctx: QueryContext) => meetingMediaMeta.handler(ctx, { ...ref, kind: 'video' })],
  ])('%s ends at midnight in Vietnam', async (_name, refusal, run) => {
    await expect(run(setup({}, BEFORE_MIDNIGHT).query)).resolves.toMatchObject({});
    await expect(run(setup({}, AT_MIDNIGHT).query)).rejects.toMatchObject(refusal);
  });

  it.each([
    [BEFORE_MIDNIGHT, '2026-12-20'],
    [AT_MIDNIGHT, '2026-12-21'],
  ])('filters the list, the visible ids and the recording chip by the day of %s', async (now, day) => {
    const list = setup({ meeting: [null] }, now);
    await meetingList.handler(list.query, {});
    expect(list.executed[0]?.parameters).toContain(day);

    const visible = setup({}, now);
    await meetingVisibleIds.handler(visible.query, { meetingIds: [MEETING_ID] });
    expect(visible.executed[0]?.parameters).toContain(day);

    const chip = setup({ meeting: [null] }, now);
    await expect(meetingRecordingNow.handler(chip.query, {})).resolves.toEqual({ recording: null });
    expect(chip.executed[0]?.parameters).toContain(day);
    const since = chip.executed[0]?.parameters.find((p): p is Date => p instanceof Date);
    expect(since!.getTime()).toBeLessThan(now.getTime());
    expect(now.getTime() - since!.getTime()).toBeLessThanOrEqual(24 * 3_600_000);
  });
});

describe('meetings.meeting.get (#11445)', () => {
  it.each([
    ['the text of a DATE', '2027-01-05'],
    ['a Date of that day', new Date('2027-01-05T00:00:00.000Z')],
  ])('gives the video retention day as stored, from %s', async (_name, value) => {
    const m = setup({ video: { id: 'v1', video_retention_date: value } }, BEFORE_MIDNIGHT);
    await expect(meetingGet.handler(m.query, { meetingId: MEETING_ID })).resolves.toMatchObject({ hasVideo: true, videoRetentionDate: '2027-01-05' });
  });
});

describe('meetings.meeting.recording_stopped (#11445)', () => {
  const stop = (m: ReturnType<typeof setup>, over: Row = {}) => meetingRecordingStopped.handler(m.command, { meetingId: MEETING_ID, ...over } as never);

  it.each([
    ['was deleted while it waited', [meetingRow(), null]],
    ['passed its text day', [meetingRow(), meetingRow({ text_day: '2026-12-20' })]],
  ] satisfies Array<[string, Array<Row | null>]>)('refuses and writes nothing when the meeting %s', async (_name, meeting) => {
    const m = setup({ meeting }, BEFORE_MIDNIGHT);
    await expect(stop(m)).rejects.toMatchObject(NOT_FOUND);
    expect(m.lockKeys()).toEqual([`meetings.live:${ORG_ID}:${MEETING_ID}`]);
    expect(m.find('UPDATE ')).toEqual([]);
    expect(m.audits).toEqual([]);
  });

  it('never ends a meeting before its start', async () => {
    const m = setup({}, BEFORE_MIDNIGHT);
    await expect(stop(m, { lengthSeconds: 60 })).resolves.toEqual({ meetingId: MEETING_ID, ended: true });
    const update = m.find('UPDATE ludy_meetings.meeting\n');
    expect(update).toHaveLength(1);
    expect(update[0]!.sql).toMatch(/SET ended_at = GREATEST\(started_at, CASE WHEN .* END\)/);
    expect(update[0]!.parameters).toContain(60);
  });

  it.each([
    ['already has an end', { meeting: [meetingRow({ ended_at: BEFORE_MIDNIGHT })] }],
    ['already has a recording', { recorded: true }],
  ] satisfies Array<[string, MockState]>)('reports no change when the meeting %s', async (_name, state) => {
    const m = setup(state, BEFORE_MIDNIGHT);
    await expect(stop(m)).resolves.toEqual({ meetingId: MEETING_ID, ended: false });
    expect(m.audits).toEqual([{ meetingId: MEETING_ID, changed: false }]);
  });
});

describe('a meeting purged between the check and the write (#11445)', () => {
  it('is not found, never reported as ended', async () => {
    const m = setup({ written: false }, BEFORE_MIDNIGHT);
    await expect(meetingRecordingStopped.handler(m.command, { meetingId: MEETING_ID })).rejects.toMatchObject(NOT_FOUND);
    expect(m.audits).toEqual([]);
  });
});

describe('meetings.meeting.delete (#11445)', () => {
  it('takes the media, follow-up and bundle locks in that order, by the lowercase id, before it shreds', async () => {
    const m = setup({}, AT_MIDNIGHT);
    await expect(meetingDelete.handler(m.command, { meetingId: MEETING_ID.toUpperCase() })).resolves.toEqual({ meetingId: MEETING_ID, shredded: true });
    expect(m.lockKeys().slice(0, 3)).toEqual([`meetings.live:${ORG_ID}:${MEETING_ID}`, `meetings.followup:${ORG_ID}:${MEETING_ID}`, `meetings.dy_bundle:${ORG_ID}:${MEETING_ID}`]);
    const at = (part: string) => m.executed.findIndex((q) => q.sql.includes(part));
    expect(at('media_key_shred')).toBeGreaterThan(at('pg_advisory_xact_lock'));
    expect(at('delete from "ludy_meetings"."meeting" ')).toBeGreaterThan(at('media_key_shred'));
    expect(m.audits).toEqual([{ meetingId: MEETING_ID, shredded: true, mailPayloads: 0 }]);
  });

  it('takes the same locks in the same order for the owner, before the shred', async () => {
    const m = setup({}, BEFORE_MIDNIGHT);
    await expect(meetingOwnerDelete.handler(m.command, { meetingId: MEETING_ID })).resolves.toEqual({ meetingId: MEETING_ID, shredded: true });
    const shred = m.executed.findIndex((q) => q.sql.includes('media_key_shred'));
    expect(m.executed.slice(0, shred).map((q) => q.parameters[0])).toEqual([`meetings.live:${ORG_ID}:${MEETING_ID}`, `meetings.followup:${ORG_ID}:${MEETING_ID}`, `meetings.dy_bundle:${ORG_ID}:${MEETING_ID}`]);
  });

  it('refuses before the shred when the meeting was deleted while it waited', async () => {
    const m = setup({ meeting: [meetingRow(), null] }, BEFORE_MIDNIGHT);
    await expect(meetingDelete.handler(m.command, { meetingId: MEETING_ID })).rejects.toMatchObject(NOT_FOUND);
    expect(m.find('media_key_shred')).toEqual([]);
    expect(m.audits).toEqual([]);
  });

  it('refuses a meeting that now names another recorder, and a delete that found no row', async () => {
    const moved = setup({ meeting: [meetingRow(), meetingRow({ recorder_user_id: READER_ID })] }, BEFORE_MIDNIGHT);
    await expect(meetingDelete.handler(moved.command, { meetingId: MEETING_ID })).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    const raced = setup({ written: false }, BEFORE_MIDNIGHT);
    await expect(meetingDelete.handler(raced.command, { meetingId: MEETING_ID })).rejects.toMatchObject(NOT_FOUND);
    expect(raced.audits).toEqual([]);
  });
});

describe('readers and visible ids (#11445)', () => {
  it.each([
    ['add', meetingReaderAdd, 'insert into "ludy_meetings"."meeting_reader"', 'addedUserId'],
    ['remove', meetingReaderRemove, 'delete from "ludy_meetings"."meeting_reader"', 'removedUserId'],
  ] as const)('%s refuses an expired meeting and writes lowercase ids', async (_name, command, write, field) => {
    const input = { meetingId: MEETING_ID.toUpperCase(), userId: READER_ID.toUpperCase() };
    const late = setup({}, AT_MIDNIGHT);
    await expect(command.handler(late.command, input)).rejects.toMatchObject(NOT_FOUND);
    expect(late.find(write)).toEqual([]);

    const m = setup({}, BEFORE_MIDNIGHT);
    await expect(command.handler(m.command, input)).resolves.toEqual({ meetingId: MEETING_ID, userId: READER_ID });
    expect(m.find(write)[0]?.parameters).toEqual(expect.arrayContaining([MEETING_ID, READER_ID]));
    expect(m.audits).toEqual([{ meetingId: MEETING_ID, [field]: READER_ID }]);
  });

  it('asks for each visible id once', async () => {
    const m = setup({}, BEFORE_MIDNIGHT);
    await expect(meetingVisibleIds.handler(m.query, { meetingIds: [MEETING_ID, MEETING_ID.toUpperCase(), OTHER_MEETING_ID] })).resolves.toEqual({ visibleIds: [MEETING_ID] });
    expect(m.executed[0]?.parameters.filter((p) => p === MEETING_ID)).toHaveLength(1);
    expect(m.executed[0]?.parameters).toContain(OTHER_MEETING_ID);
  });
});

describe('bounded media reads (#11445)', () => {
  it('reads one ordered audio segment', async () => {
    for (const run of [
      (ctx: QueryContext) => meetingAudioRead.handler(ctx, { meetingId: MEETING_ID }),
      (ctx: QueryContext) => meetingMediaMeta.handler(ctx, { meetingId: MEETING_ID, kind: 'audio' }),
    ]) {
      const m = setup({}, BEFORE_MIDNIGHT);
      await run(m.query);
      expect(m.find('"ludy_meetings"."audio_segment"')[0]?.sql).toMatch(/order by "s"\."segment_order" asc, "s"\."id" asc limit \$\d+$/);
    }
  });

  it('asks only whether a recording exists', async () => {
    for (const query of [meetingGet, meetingExtensionStatus]) {
      const m = setup({}, BEFORE_MIDNIGHT);
      await query.handler(m.query, { meetingId: MEETING_ID });
      expect(m.find('from "ludy_meetings"."audio_segment"')[0]?.sql).toMatch(/limit \$\d+$/);
      expect(m.find('from "ludy_meetings"."meeting_video"')[0]?.sql).toMatch(/limit \$\d+$/);
    }
  });

  it('lists by EXISTS, and names the platform of the latest event that has one', async () => {
    const m = setup(
      {
        audio: [{ meeting_id: MEETING_ID }],
        agenda: [
          { meeting_id: MEETING_ID, join_url: null },
          { meeting_id: MEETING_ID, join_url: 'https://meet.google.com/abc-defg-hij' },
          { meeting_id: MEETING_ID, join_url: 'https://zoom.us/j/1234567890' },
        ],
      },
      BEFORE_MIDNIGHT,
    );
    const [item] = await meetingList.handler(m.query, {});
    const latest = setup({ agenda: [{ join_url: 'https://meet.google.com/abc-defg-hij' }] }, BEFORE_MIDNIGHT);
    const detail = await meetingGet.handler(latest.query, { meetingId: MEETING_ID });
    expect(detail.platform).not.toBeNull();
    expect(item).toMatchObject({ hasAudio: true, hasVideo: false, platform: detail.platform });
    expect(m.find('from "ludy_meetings"."audio_segment"')).toEqual([]);
    expect(m.find('from "ludy_meetings"."calendar_agenda"')[0]?.sql).toMatch(/order by "a"\."starts_at" desc, "a"\."id" desc$/);
  });
});

describe('detectMediaContainer (#11445)', () => {
  const bytes = (...head: number[]) => Uint8Array.from([...head, ...Array<number>(12 - head.length).fill(0)]);

  it.each([
    ['MPEG 1 layer III', bytes(0xff, 0xfb, 0x90, 0x64), 'audio/mpeg'],
    ['MPEG 2 layer III', bytes(0xff, 0xf3, 0x40, 0xc4), 'audio/mpeg'],
    ['AAC in MPEG 4 ADTS frames', bytes(0xff, 0xf1, 0x50, 0x80), 'audio/mpeg'],
    ['AAC in MPEG 2 ADTS frames', bytes(0xff, 0xf9, 0x50, 0x80), 'audio/mpeg'],
    ['ID3', bytes(0x49, 0x44, 0x33, 0x04), 'audio/mpeg'],
    ['WebM', bytes(0x1a, 0x45, 0xdf, 0xa3), 'audio/webm'],
    ['MP4', bytes(0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70), 'audio/mp4'],
    ['Ogg', bytes(0x4f, 0x67, 0x67, 0x53), 'audio/ogg'],
    ['WAV', bytes(0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45), 'audio/wav'],
  ])('accepts %s', (_name, head, type) => {
    expect(detectMediaContainer(head, 'audio')).toBe(type);
  });

  it.each([
    ['only 0xFF bytes', new Uint8Array(12).fill(0xff)],
    ['the reserved MPEG version', bytes(0xff, 0xeb, 0x90)],
    ['the reserved layer', bytes(0xff, 0xe1, 0x90)],
    ['an unknown AAC sampling rate', bytes(0xff, 0xf1, 0x7c)],
    ['the invalid bitrate', bytes(0xff, 0xfb, 0xf0)],
    ['the reserved sample rate', bytes(0xff, 0xfb, 0x9c)],
  ])('refuses %s', (_name, head) => {
    expect(detectMediaContainer(head, 'audio')).toBeNull();
  });
});
