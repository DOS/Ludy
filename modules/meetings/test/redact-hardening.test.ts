// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for redact.ts and followup-erase.ts (#11414), on a mocked connection (the real rows are covered by apps/kernel/test/meetings-redact.db.test.ts):
//   1. The command clock decides the text period, and the recorder and the period are checked again on the row held by the meeting lock
//   2. Ids in any case are one id: duplicates, published and stale checks, lock maps, writes, the audit row and the advisory keys
//   3. The live preview is blanked by one DELETE ... RETURNING, with exact microseconds and batched writes
//   4. A malformed decisions value neither breaks the scan nor is emptied by a summary redaction
//   5. Notes and labels are written by one statement each, in id order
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
import { REDACTION_MARK_BY_KIND, type RedactionSelection } from '@ludy/kernel-contract';
import type { CommandContext, QueryContext } from '@ludy/kernel-runtime';
import { dyBundleMeetingAdvisoryKey, lockFollowup } from '../src/followup-erase.ts';
import { LIVE_LINE_REWRITE_BATCH, createRedactCommands, transcriptRedactCandidates } from '../src/redact.ts';

const ORG_ID = '00000000-0000-7000-8000-00000000000a';
const RECORDER_ID = '00000000-0000-7000-8000-0000000001ab';
const OTHER_ID = '00000000-0000-7000-8000-0000000001ac';
const MEETING_ID = '00000000-0000-7000-8000-0000000002ab';
const NOTE_ID = '00000000-0000-7000-8000-0000000003ab';
const LABEL_A = '00000000-0000-7000-8000-0000000004aa';
const LABEL_B = '00000000-0000-7000-8000-0000000004bb';
const SEGMENT_ID = '00000000-0000-7000-8000-0000000005ab';
const RESULT_ID = '00000000-0000-7000-8000-0000000006ab';
const ITEM_ID = '00000000-0000-7000-8000-0000000007ab';
const VERSION = '2026-12-20T01:02:03.456789Z';

// 2026-12-21T00:00:00+07:00 = 2026-12-20T17:00:00.000Z
const BEFORE_MIDNIGHT = new Date('2026-12-20T16:59:59.000Z');
const AT_MIDNIGHT = new Date('2026-12-20T17:00:00.000Z');
const TEXT_DAY = '2026-12-21';

interface OpenRow {
  id: string;
  recorder_user_id: string;
  text_day: string | null;
}

interface LiveRow {
  seq: number;
  start_seconds: number;
  end_seconds: number;
  source_run_id: string | null;
  created_at: string;
}

interface MockState {
  // The plain reads of the meeting, in order (the last one repeats).
  open?: Array<OpenRow | null>;
  // The row the meeting lock answers; null: the update policy shows none.
  locked?: Partial<OpenRow> | null;
  published?: boolean;
  segmentStage?: string;
  itemStatus?: 'suggested' | 'accepted';
  decisions?: unknown;
  liveRows?: LiveRow[];
}

interface Captured {
  sql: string;
  parameters: readonly unknown[];
}

const openRow = (over: Partial<OpenRow> = {}): OpenRow => ({ id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: TEXT_DAY, ...over });

function createMockTrx(state: MockState = {}) {
  const executed: Captured[] = [];
  let openReads = 0;

  const answer = (text: string, parameters: readonly unknown[]): unknown[] => {
    if (text.includes('WITH raw_hits')) return [];
    if (text.includes('from "ludy_meetings"."meeting"') && text.includes('text_retention_date')) {
      const list = state.open ?? [openRow()];
      const row = list[Math.min(openReads, list.length - 1)] ?? null;
      openReads += 1;
      return row ? [row] : [];
    }
    if (text.includes('FROM ludy_meetings.meeting\n') && text.includes('FOR NO KEY UPDATE')) {
      return state.locked === null ? [] : [{ ...openRow(), title: 'Họp', place: 'Quán 0912 345 678', version: VERSION, ...state.locked }];
    }
    if (text.includes('AS published')) return [{ published: state.published ?? false }];
    if (text.includes('SELECT id, stage FROM ludy_meetings.transcript_segment')) return [{ id: SEGMENT_ID, stage: state.segmentStage ?? 'draft' }];
    if (text.includes('FROM ludy_meetings.transcript_segment') && text.includes('FOR NO KEY UPDATE')) {
      return [{ id: SEGMENT_ID, stage: 'draft', text: 'Gọi 0912 345 678', speaker_label: 'An', version: VERSION }];
    }
    if (text.includes('SELECT id, stage FROM ludy_meetings.meeting_result')) return [{ id: RESULT_ID, stage: 'draft' }];
    if (text.includes('FROM ludy_meetings.meeting_result') && text.includes('FOR NO KEY UPDATE')) {
      return [{ id: RESULT_ID, stage: 'draft', summary: 'Gọi 0912 345 678', decisions: state.decisions ?? ['Giữ giá'], version: VERSION }];
    }
    if (text.includes('SELECT id, stage, status FROM ludy_meetings.action_item')) return [{ id: ITEM_ID, stage: 'draft', status: state.itemStatus ?? 'suggested' }];
    if (text.includes('ludy_meetings.action_item_redact_lock')) return [{ item_id: ITEM_ID }];
    if (text.includes('ludy_meetings.action_item_redact_write')) return [{ n: 1 }];
    if (text.includes('FROM ludy_meetings.action_item') && text.includes('who_drafted')) {
      const accepted = state.itemStatus === 'accepted';
      // The update policy hides an accepted item from the locking read; the plain read under the definer's lock shows it.
      if (accepted && text.includes('FOR NO KEY UPDATE')) return [];
      return [{ id: ITEM_ID, stage: 'draft', status: state.itemStatus ?? 'suggested', task_id: null, title: 'Gọi 0912 345 678', who_drafted: '', when_drafted: '', flags: [], version: VERSION }];
    }
    if (text.includes('FROM ludy_meetings.meeting_note') && text.includes('FOR NO KEY UPDATE')) return [{ id: NOTE_ID, body: 'Gọi 0912 345 678', version: VERSION }];
    if (text.includes('DELETE FROM ludy_meetings.meeting_label')) {
      return [
        { id: LABEL_B, label: 'B 0912 345 678', created_at: '2026-12-01 08:00:00.000002+00', version: VERSION },
        { id: LABEL_A, label: 'A 0912 345 678', created_at: '2026-12-01 08:00:00.000001+00', version: VERSION },
      ];
    }
    if (text.includes('jsonb_to_recordset')) {
      const tasks = JSON.parse(parameters[0] as string) as Array<{ idx: number; text: string; marks: string[] }>;
      return tasks.map((t) => ({ idx: t.idx, has_mismatch: false, redacted: t.text.replace('0912 345 678', t.marks[0]!), too_long: false }));
    }
    if (text.includes('DELETE FROM ludy_meetings.live_line')) return state.liveRows ?? [];
    if (text.trim().endsWith(' AS n')) return [{ n: 0 }];
    if (text.includes('from "ludy_kernel"."mail_message"')) return [{ n: '0' }];
    return [];
  };

  const conn: DatabaseConnection = {
    async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
      executed.push({ sql: compiled.sql, parameters: compiled.parameters });
      return { rows: answer(compiled.sql, compiled.parameters) as R[], numAffectedRows: BigInt(0) };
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
  const find = (part: string) => executed.filter((q) => q.sql.includes(part));
  return { trx: db as unknown as Transaction<Database>, executed, find };
}

const [transcriptRedact] = createRedactCommands(async () => 0);

function selection(over: Partial<RedactionSelection> = {}): RedactionSelection {
  return { surface: 'meeting_note.body', targetId: NOTE_ID, decisionIndex: null, kind: 'phone', startPos: 5, version: VERSION, ...over };
}

async function redact(state: MockState, items: RedactionSelection[], opts: { meetingId?: string; now?: Date } = {}) {
  const mock = createMockTrx(state);
  const audits: Array<Record<string, unknown>> = [];
  const runs: Array<{ name: string; input: unknown }> = [];
  const ctx = {
    trx: mock.trx,
    orgId: ORG_ID,
    actor: { type: 'user' as const, userId: RECORDER_ID, aal: 'aal1' as const },
    commandId: '00000000-0000-7000-8000-000000009999',
    now: opts.now ?? BEFORE_MIDNIGHT,
    audit: (detail: Record<string, unknown>) => {
      audits.push(detail);
    },
    run: async (name: string, input: unknown) => {
      runs.push({ name, input });
      return { cancelled: 0, removed: 0 };
    },
  } as unknown as CommandContext;
  const outcome = await transcriptRedact!.handler(ctx, { meetingId: opts.meetingId ?? MEETING_ID, confirmed: true, items }).then(
    (value) => ({ value, error: undefined }),
    (error: unknown) => ({ value: undefined, error }),
  );
  return { ...mock, ...outcome, audits, runs };
}

function scan(state: MockState, now: Date, meetingId = MEETING_ID) {
  const mock = createMockTrx(state);
  const ctx = { trx: mock.trx, orgId: ORG_ID, actor: { type: 'user' as const, userId: RECORDER_ID, aal: 'aal1' as const }, now } as unknown as QueryContext;
  return { ...mock, result: transcriptRedactCandidates.handler(ctx, { meetingId }) };
}

const PHONE = REDACTION_MARK_BY_KIND.phone;

describe('redaction clock and checks under the meeting lock (#11414)', () => {
  it('ends the text period by the clock of the call, for the scan and for the command', async () => {
    await expect(scan({}, BEFORE_MIDNIGHT).result).resolves.toMatchObject({ meetingId: MEETING_ID, candidates: [] });
    await expect(scan({}, AT_MIDNIGHT).result).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

    expect((await redact({}, [selection()])).error).toBeUndefined();
    const late = await redact({}, [selection()], { now: AT_MIDNIGHT });
    expect(late.error).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(late.find('pg_advisory_xact_lock')).toEqual([]);
  });

  it.each([
    ['the text period ended while it waited', { locked: { text_day: '2026-12-20' } }, 'MEETING_NOT_FOUND', 404],
    ['the locked row names another recorder', { locked: { recorder_user_id: OTHER_ID } }, 'FORBIDDEN', 403],
    ['the policy hides the row from a recorder who changed', { locked: null, open: [openRow(), openRow({ recorder_user_id: OTHER_ID })] }, 'FORBIDDEN', 403],
    ['the meeting was deleted', { locked: null, open: [openRow(), null] }, 'MEETING_NOT_FOUND', 404],
  ] satisfies Array<[string, MockState, string, number]>)('refuses and writes nothing when %s', async (_name, state, code, status) => {
    const { error, executed, audits, runs } = await redact(state, [selection()]);
    expect(error).toMatchObject({ code, status });
    expect(executed.filter((q) => /^\s*(UPDATE|DELETE|INSERT)\b/i.test(q.sql))).toEqual([]);
    expect(audits).toEqual([]);
    expect(runs).toEqual([]);
  });
});

describe('ids in any case (#11414)', () => {
  it('refuses the same target named twice in two cases', async () => {
    const { error } = await redact({}, [selection(), selection({ targetId: NOTE_ID.toUpperCase() })]);
    expect(error).toMatchObject({ code: 'REDACTION_DUPLICATE_SELECTION', status: 422 });
  });

  it('says published, not stale, for a published row named in upper case', async () => {
    const { error } = await redact({ segmentStage: 'published' }, [selection({ surface: 'transcript_segment.text', targetId: SEGMENT_ID.toUpperCase() })]);
    expect(error).toMatchObject({ code: 'REDACTION_PUBLISHED_IMMUTABLE', status: 409 });
  });

  it('matches the meeting, the locked rows and the audit row, and answers the canonical id', async () => {
    const { value, error, audits, runs, find } = await redact(
      {},
      [
        selection({ surface: 'meeting.place', targetId: MEETING_ID.toUpperCase() }),
        selection({ targetId: NOTE_ID.toUpperCase() }),
        selection({ surface: 'transcript_segment.text', targetId: SEGMENT_ID.toUpperCase() }),
      ],
      { meetingId: MEETING_ID.toUpperCase() },
    );
    expect(error).toBeUndefined();
    expect(value).toMatchObject({ meetingId: MEETING_ID, redactedCount: 3 });
    expect(audits).toEqual([expect.objectContaining({ meetingId: MEETING_ID, targetIds: [MEETING_ID, NOTE_ID, SEGMENT_ID] })]);
    expect(runs).toEqual([{ name: 'kernel.member_vy.subject_results.drop', input: { subjectType: 'meeting', subjectId: MEETING_ID } }]);
    expect(find('UPDATE ludy_meetings.transcript_segment')[0]?.parameters).toEqual([[SEGMENT_ID], [`Gọi ${PHONE}`], ['An'], ORG_ID, MEETING_ID]);
  });

  it('keys the spans of an accepted action item by the canonical id, as the definer compares them', async () => {
    const { error, find } = await redact({ itemStatus: 'accepted' }, [selection({ surface: 'action_item.title', targetId: ITEM_ID.toUpperCase() })]);
    expect(error).toBeUndefined();
    const write = find('ludy_meetings.action_item_redact_write')[0]!;
    expect(write.parameters.slice(0, 3)).toEqual([MEETING_ID, [ITEM_ID], [VERSION]]);
    expect(JSON.parse(write.parameters[3] as string)).toEqual({ [ITEM_ID]: { title: [{ start: 5, kind: 'phone' }] } });
  });

  it('takes one follow-up lock whatever the case of the org or the meeting', async () => {
    const { trx, executed } = createMockTrx();
    await lockFollowup({ trx, orgId: ORG_ID }, MEETING_ID);
    await lockFollowup({ trx, orgId: ORG_ID.toUpperCase() }, MEETING_ID.toUpperCase());
    expect(executed.map((q) => q.parameters)).toEqual([[`meetings.followup:${ORG_ID}:${MEETING_ID}`], [`meetings.followup:${ORG_ID}:${MEETING_ID}`]]);
    expect(dyBundleMeetingAdvisoryKey(ORG_ID.toUpperCase(), MEETING_ID.toUpperCase())).toBe(`meetings.dy_bundle:${ORG_ID}:${MEETING_ID}`);
  });
});

describe('the live preview (#11414)', () => {
  it('blanks the lines with one DELETE ... RETURNING, keeps the microseconds, and writes them back in batches in seq order', async () => {
    const total = LIVE_LINE_REWRITE_BATCH * 2 + 1;
    const liveRows = Array.from({ length: total }, (_, seq) => ({
      seq,
      start_seconds: seq * 10,
      end_seconds: seq * 10 + 10,
      source_run_id: null,
      created_at: `2026-12-20 01:02:03.${String(seq + 1).padStart(6, '0')}+00`,
    }));
    const { error, find, audits } = await redact({ liveRows: [...liveRows].reverse() }, [selection()]);
    expect(error).toBeUndefined();
    const taken = find('ludy_meetings.live_line').filter((q) => !q.sql.includes('INSERT INTO'));
    expect(taken).toHaveLength(1);
    expect(taken[0]!.sql).toMatch(/DELETE FROM ludy_meetings\.live_line[\s\S]*RETURNING seq, start_seconds, end_seconds, source_run_id, created_at::text AS created_at/);
    const writes = find('INSERT INTO ludy_meetings.live_line');
    expect(writes.map((q) => (q.parameters[2] as number[]).length)).toEqual([LIVE_LINE_REWRITE_BATCH, LIVE_LINE_REWRITE_BATCH, 1]);
    expect(writes.flatMap((q) => q.parameters[2] as number[])).toEqual(liveRows.map((r) => r.seq));
    expect(writes.flatMap((q) => q.parameters[6] as string[])).toEqual(liveRows.map((r) => r.created_at));
    expect(audits[0]).toMatchObject({ clearedLiveLines: total });
  });

  it('writes nothing back when no line held text', async () => {
    const { find, audits } = await redact({}, [selection()]);
    expect(find('INSERT INTO ludy_meetings.live_line')).toEqual([]);
    expect(audits[0]).toMatchObject({ clearedLiveLines: 0 });
  });
});

describe('malformed decisions (#11414)', () => {
  it('unnests the decisions only of a row that holds an array', async () => {
    const { result, find } = scan({}, BEFORE_MIDNIGHT);
    await result;
    expect(find('WITH raw_hits')[0]!.sql).toMatch(
      /jsonb_array_elements\(\s*CASE WHEN pg_catalog\.jsonb_typeof\(r\.decisions\) = 'array' THEN r\.decisions ELSE '\[\]'::jsonb END\s*\)/,
    );
  });

  it('keeps decisions it cannot read when it redacts the summary of the same row', async () => {
    const { error, find } = await redact({ decisions: ['Giữ giá', 7] }, [selection({ surface: 'meeting_result.summary', targetId: RESULT_ID })]);
    expect(error).toBeUndefined();
    const write = find('UPDATE ludy_meetings.meeting_result')[0]!;
    expect(write.sql).toContain('COALESCE(u.decisions::jsonb, r.decisions)');
    expect(write.parameters.slice(0, 3)).toEqual([[RESULT_ID], [`Gọi ${PHONE}`], [null]]);
  });
});

describe('batched note and label writes (#11414)', () => {
  it('writes the notes and the labels with one statement each, the labels in id order with their creation times', async () => {
    const { error, find } = await redact({}, [
      selection({ surface: 'meeting_label.label', targetId: LABEL_B }),
      selection(),
      selection({ surface: 'meeting_label.label', targetId: LABEL_A }),
    ]);
    expect(error).toBeUndefined();
    const notes = find('UPDATE ludy_meetings.meeting_note');
    expect(notes).toHaveLength(1);
    expect(notes[0]!.parameters.slice(0, 2)).toEqual([[NOTE_ID], [`Gọi ${PHONE}`]]);
    const labels = find('INSERT INTO ludy_meetings.meeting_label');
    expect(labels).toHaveLength(1);
    expect(labels[0]!.sql).toContain('ON CONFLICT DO NOTHING');
    expect(labels[0]!.parameters).toEqual([
      ORG_ID,
      MEETING_ID,
      RECORDER_ID,
      [`A ${PHONE}`, `B ${PHONE}`],
      ['2026-12-01 08:00:00.000001+00', '2026-12-01 08:00:00.000002+00'],
    ]);
  });
});
