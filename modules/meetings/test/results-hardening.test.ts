// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/results.ts (#11609):
//   1. Deterministic clockNow(ctx) retention checks and updated_at writes; safe stampOf without RangeError
//   2. Post-lock TOCTOU checks (FOR NO KEY UPDATE, explicit 404/403 instead of NoResultError), item-cap lock, and stage-scoped draft mutations
//   3. UUID case normalization across recorder checks, checkAttendee, seatsOf, and personal-todo filtering
//   4. Bounded queries (seatsOf, action_item, meeting_result, meeting_chapter) and strictly sequential ctx.trx execution
//   5. actionItemAcceptClean parity with acceptItem (title trim, live contact-detail re-check, and clean flag alignment)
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
import { ITEMS_PER_MEETING_MAX } from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  ACTION_ITEMS_READ_LIMIT,
  CHAPTERS_READ_LIMIT,
  MEETING_RESULTS_READ_LIMIT,
  SEATS_LOOKUP_LIMIT,
  actionItemAccept,
  actionItemAcceptClean,
  actionItemCreate,
  actionItemDelete,
  actionItemDismiss,
  actionItemEdit,
  actionItemSource,
  meetingResultGet,
  meetingSummarySave,
  meetingTemplateSet,
  recorderMeeting,
  resultPublish,
  seatsOf,
  stampOf,
} from '../src/results.ts';

const ORG_ID = '00000000-0000-7000-8000-0000000000aa';
const RECORDER_LOWER = '00000000-0000-7000-8000-0000000001ab';
const RECORDER_UPPER = RECORDER_LOWER.toUpperCase();
const ATTENDEE_LOWER = '00000000-0000-7000-8000-0000000002cd';
const ATTENDEE_UPPER = ATTENDEE_LOWER.toUpperCase();
const OTHER_USER = '00000000-0000-7000-8000-0000000003ef';
const MEETING_ID = '10000000-0000-4000-8000-000000000001';
const RESULT_ID = '20000000-0000-4000-8000-000000000001';
const ITEM_ID_1 = '30000000-0000-4000-8000-000000000001';
const ITEM_ID_2 = '30000000-0000-4000-8000-000000000002';
const ITEM_ID_3 = '30000000-0000-4000-8000-000000000003';
const POSITION_ID_1 = '40000000-0000-4000-8000-000000000001';
const CHAPTER_ID_1 = '50000000-0000-4000-8000-000000000001';
const TASK_ID_1 = '60000000-0000-4000-8000-000000000001';
const NOTE_ID_1 = '70000000-0000-4000-8000-000000000001';
const TODO_ID_1 = '80000000-0000-4000-8000-000000000001';

// 2026-12-20T16:30:00Z is 2026-12-20 23:30+07:00 in Vietnam.
const VN_DEC_20 = new Date('2026-12-20T16:30:00.000Z');
// 2026-12-20T17:30:00Z is 2026-12-21 00:30+07:00 in Vietnam.
const VN_DEC_21 = new Date('2026-12-20T17:30:00.000Z');

interface MeetingMock {
  id: string;
  title: string;
  recorder_user_id: string;
  text_day: string | null;
  visibility: 'attendees' | 'org';
  summary_template: string;
  minutes_template_sections: unknown;
  started_at: Date | null;
  created_at: Date;
}

interface ActionItemMock {
  id: string;
  meeting_id: string;
  stage: 'draft' | 'published';
  status: 'suggested' | 'accepted' | 'dismissed';
  title: string;
  who_drafted: string;
  who_parsed: string | null;
  when_drafted: string;
  when_parsed: string | null;
  transcript_seconds: number | null;
  flags: string[];
  tainted: boolean;
  source_run_id: string | null;
  task_id: string | null;
  updated_at: string;
}

interface ResultMock {
  id: string;
  feature: 'manual' | 'meetings.summary';
  stage: 'draft' | 'published';
  summary: string;
  decisions: string[];
  tainted: boolean;
  updated_at: string;
}

interface PositionMock {
  id: string;
  title: string;
  holder_user_id: string | null;
}

interface MockState {
  openMeeting?: MeetingMock | null;
  lockedMeeting?: MeetingMock | null;
  meetingReaders?: string[];
  actionItemCount?: number;
  insertedItemId?: string;
  editItem?: ActionItemMock | null;
  deleteItem?: { meeting_id: string } | null;
  acceptItem?: ActionItemMock | null;
  dismissItem?: ActionItemMock | null;
  sourceItem?: { meeting_id: string } | null;
  actionItems?: ActionItemMock[];
  publishedItems?: ActionItemMock[];
  meetingResults?: ResultMock[];
  draftResultStamp?: string | null;
  draftResultId?: string | null;
  publishedResultReturn?: { summary: string; decisions: string[]; updated_at: Date } | null;
  draftChapters?: Array<{ id: string; start_seconds: number }>;
  publishedChapters?: Array<{ start_seconds: number }>;
  anchoredSeconds?: number[];
  transcriptPublishCount?: number;
  acceptedPublishIds?: string[];
  positions?: PositionMock[];
  meetingHooksEnabled?: boolean;
  notesEnabled?: boolean;
  updatedRows?: bigint;
  deletedRows?: bigint;
  onMeetingLock?: () => void;
}

function defaultMeeting(over: Partial<MeetingMock> = {}): MeetingMock {
  return {
    id: MEETING_ID,
    title: 'Hop tuan',
    recorder_user_id: RECORDER_LOWER,
    text_day: '2026-12-21',
    visibility: 'attendees',
    summary_template: 'general',
    minutes_template_sections: null,
    started_at: VN_DEC_20,
    created_at: VN_DEC_20,
    ...over,
  };
}

function defaultItem(over: Partial<ActionItemMock> = {}): ActionItemMock {
  return {
    id: ITEM_ID_1,
    meeting_id: MEETING_ID,
    stage: 'draft',
    status: 'suggested',
    title: 'Gui bao gia cho khach',
    who_drafted: 'An',
    who_parsed: ATTENDEE_LOWER,
    when_drafted: 'thu sau',
    when_parsed: '2026-12-25',
    transcript_seconds: 120,
    flags: [],
    tainted: false,
    source_run_id: null,
    task_id: null,
    updated_at: '2026-12-20T16:00:00.000Z',
    ...over,
  };
}

function createHarness(
  state: MockState = {},
  opts: {
    orgId?: string;
    userId?: string;
    now?: Date | undefined;
    omitNow?: boolean;
  } = {},
) {
  const queries: CompiledQuery[] = [];
  const events: string[] = [];
  const emitted: Array<{ name: string; payload: unknown }> = [];
  const audits: Array<Record<string, unknown>> = [];
  const tryRunCalls: Array<{ name: string; input: unknown }> = [];
  const runCalls: Array<{ name: string; input: unknown }> = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        await Promise.resolve();
        queries.push(compiled);
        const normalized = compiled.sql.toLowerCase().replaceAll('"', '').replace(/\s+/g, ' ').trim();

        if (normalized.includes('pg_advisory_xact_lock')) {
          const key = String(compiled.parameters[0] ?? '');
          const kind = normalized.includes('pg_advisory_xact_lock_shared') ? 'shared' : 'exclusive';
          events.push(`lock:${kind}:${key}`);
          return { rows: [] as R[] };
        }

        if (normalized.startsWith('select') && normalized.includes('from ludy_meetings.meeting ') && normalized.includes('for no key update')) {
          events.push('lock:meeting:for_no_key_update');
          state.onMeetingLock?.();
          const locked = state.lockedMeeting === undefined ? (state.openMeeting === undefined ? defaultMeeting() : state.openMeeting) : state.lockedMeeting;
          return { rows: (locked ? [locked] : []) as R[] };
        }

        if (normalized.startsWith('select') && normalized.includes('from ludy_meetings.meeting ') && !normalized.includes('for ')) {
          events.push('select:meeting');
          const m = state.openMeeting === undefined ? defaultMeeting() : state.openMeeting;
          return { rows: (m ? [m] : []) as R[] };
        }

        if (normalized.startsWith('update ludy_meetings.meeting ')) {
          events.push('update:meeting');
          return { rows: [] as R[], numAffectedRows: state.updatedRows ?? 1n };
        }

        if (normalized.startsWith('select') && normalized.includes('from ludy_meetings.meeting_reader')) {
          events.push('select:meeting_reader');
          const requestedUser = String(compiled.parameters[2] ?? '').toLowerCase();
          const found = (state.meetingReaders ?? []).some((u) => u.toLowerCase() === requestedUser);
          return { rows: (found ? [{ id: 'reader-row-1' }] : []) as R[] };
        }

        if (normalized.startsWith('select') && normalized.includes('from ludy_kernel.tenant')) {
          events.push('select:tenant');
          return { rows: [{ meeting_hooks: state.meetingHooksEnabled ?? false }] as R[] };
        }

        if (normalized.includes('ludy_meetings.hook_for_publish')) {
          events.push('fn:hook_for_publish');
          return { rows: [] as R[] };
        }

        if (normalized.includes('ludy_meetings.action_item_publish_accepted')) {
          events.push('fn:action_item_publish_accepted');
          return { rows: (state.acceptedPublishIds ?? []).map((item_id) => ({ item_id })) as R[] };
        }

        if (normalized.includes('ludy_meetings.transcript_publish')) {
          events.push('fn:transcript_publish');
          return { rows: [{ n: state.transcriptPublishCount ?? 0 }] as R[] };
        }

        if (normalized.includes('ludy_meetings.draft_review')) {
          events.push('fn:draft_review');
          return { rows: [] as R[] };
        }

        if (normalized.includes('ludy_meetings.action_item_accept')) {
          events.push('fn:action_item_accept');
          return { rows: [] as R[] };
        }

        if (normalized.includes('ludy_meetings.action_item_dismiss')) {
          events.push('fn:action_item_dismiss');
          return { rows: [] as R[] };
        }

        if (normalized.startsWith('select') && normalized.includes('from ludy_meetings.transcript_segment')) {
          events.push('select:transcript_segment');
          if (normalized.includes('as second')) {
            return { rows: (state.anchoredSeconds ?? [0]).map((second) => ({ second })) as R[] };
          }
          if (normalized.includes('count(*)')) {
            return { rows: [{ draft: '0', unread: '0', key: null }] as R[] };
          }
          return { rows: [] as R[] };
        }

        if (normalized.startsWith('select') && normalized.includes('from ludy_meetings.meeting_result')) {
          if (normalized.includes('union all')) {
            events.push('select:unread_union');
            return { rows: [] as R[] };
          }
          if (normalized.includes('for update')) {
            events.push('select:meeting_result:for_update');
            return { rows: (state.draftResultId ? [{ id: state.draftResultId }] : []) as R[] };
          }
          if (normalized.includes('updated_at::text as updated_at') && !normalized.includes('summary')) {
            events.push('select:meeting_result:stamp');
            return { rows: (state.draftResultStamp !== undefined && state.draftResultStamp !== null ? [{ updated_at: state.draftResultStamp }] : []) as R[] };
          }
          events.push('select:meeting_result');
          return { rows: (state.meetingResults ?? []) as R[] };
        }

        if (normalized.startsWith('delete from ludy_meetings.meeting_result')) {
          events.push('delete:meeting_result');
          return { rows: [] as R[], numAffectedRows: 1n };
        }

        if (normalized.startsWith('insert into ludy_meetings.meeting_result')) {
          events.push('insert:meeting_result');
          return { rows: [] as R[], numAffectedRows: 1n };
        }

        if (normalized.startsWith('update ludy_meetings.meeting_result')) {
          events.push('update:meeting_result');
          const ret = state.publishedResultReturn ?? {
            summary: 'Tom tat tuan nay',
            decisions: ['Chot gia'],
            updated_at: opts.now ?? VN_DEC_20,
          };
          return { rows: [ret] as R[] };
        }

        if (normalized.startsWith('select') && normalized.includes('from ludy_meetings.meeting_chapter')) {
          events.push(normalized.includes('for update') ? 'select:meeting_chapter:for_update' : 'select:meeting_chapter');
          if (normalized.includes('tainted')) return { rows: [] as R[] };
          if (normalized.includes('for update')) return { rows: (state.draftChapters ?? []) as R[] };
          return { rows: (state.publishedChapters ?? []) as R[] };
        }

        if (normalized.startsWith('delete from ludy_meetings.meeting_chapter')) {
          events.push('delete:meeting_chapter');
          return { rows: [] as R[], numAffectedRows: 1n };
        }

        if (normalized.startsWith('update ludy_meetings.meeting_chapter')) {
          events.push('update:meeting_chapter');
          return { rows: (state.draftChapters ?? []).map((c) => ({ id: c.id })) as R[] };
        }

        if (normalized.startsWith('select') && normalized.includes('from ludy_meetings.action_item')) {
          if (normalized.includes('count(*)')) {
            events.push('select:action_item:count');
            return { rows: [{ n: String(state.actionItemCount ?? 0) }] as R[] };
          }
          if (normalized.includes('for no key update')) {
            events.push('select:action_item:for_no_key_update');
            if (normalized.includes('select meeting_id from')) {
              const delItem = state.deleteItem === undefined ? { meeting_id: MEETING_ID } : state.deleteItem;
              return { rows: (delItem ? [delItem] : []) as R[] };
            }
            const editItem = state.editItem === undefined ? defaultItem() : state.editItem;
            return { rows: (editItem ? [editItem] : []) as R[] };
          }
          if (normalized.includes('select title from')) {
            events.push('select:action_item:held_title');
            const item = state.acceptItem === undefined ? defaultItem() : state.acceptItem;
            return { rows: (item ? [{ title: item.title }] : []) as R[] };
          }
          if (normalized.includes('select id, meeting_id, stage, status, task_id')) {
            events.push('select:action_item:dismiss');
            const item = state.dismissItem === undefined ? defaultItem({ stage: 'published' }) : state.dismissItem;
            return { rows: (item ? [item] : []) as R[] };
          }
          if (normalized.includes('select id, meeting_id, title, status, tainted')) {
            events.push('select:action_item:accept');
            const item = state.acceptItem === undefined ? defaultItem() : state.acceptItem;
            return { rows: (item ? [item] : []) as R[] };
          }
          if (normalized.includes('select meeting_id from')) {
            events.push('select:action_item:source');
            const item = state.sourceItem === undefined ? { meeting_id: MEETING_ID } : state.sourceItem;
            return { rows: (item ? [item] : []) as R[] };
          }
          if (normalized.includes('where org_id = $1 and meeting_id = $2 and stage = $3')) {
            events.push('select:action_item:published_list');
            return { rows: (state.publishedItems ?? state.actionItems ?? []) as R[] };
          }
          events.push('select:action_item:list');
          return { rows: (state.actionItems ?? []) as R[] };
        }

        if (normalized.startsWith('insert into ludy_meetings.action_item')) {
          events.push('insert:action_item');
          return { rows: [{ id: state.insertedItemId ?? ITEM_ID_1 }] as R[] };
        }

        if (normalized.startsWith('update ludy_meetings.action_item')) {
          events.push('update:action_item');
          if (normalized.includes('returning')) {
            return { rows: (state.actionItems ?? []) as R[] };
          }
          return { rows: [] as R[], numAffectedRows: state.updatedRows ?? 1n };
        }

        if (normalized.startsWith('delete from ludy_meetings.action_item')) {
          events.push('delete:action_item');
          return { rows: [] as R[], numAffectedRows: state.deletedRows ?? 1n };
        }

        if (normalized.startsWith('select') && normalized.includes('from ludy_kernel.position')) {
          events.push('select:position');
          return { rows: (state.positions ?? []) as R[] };
        }

        return { rows: [] as R[] };
      } finally {
        inFlight -= 1;
      }
    },
    streamQuery: (() => {
      throw new Error('streamQuery not implemented');
    }) as DatabaseConnection['streamQuery'],
  };

  const baseDriver = new DummyDriver();
  const driver: Driver = {
    ...baseDriver,
    init: async () => undefined,
    acquireConnection: async () => conn,
    beginTransaction: async () => undefined,
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    releaseConnection: async () => undefined,
    destroy: async () => undefined,
  };

  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createDriver: () => driver,
    },
  });

  const trx = db as unknown as Transaction<Database>;
  const baseCtx: Record<string, unknown> = {
    orgId: opts.orgId ?? ORG_ID,
    actor: { type: 'user' as const, userId: opts.userId ?? RECORDER_LOWER, aal: 'aal1' as const },
    role: 'member' as const,
    trx,
    audit: (detail: Record<string, unknown>) => {
      events.push('audit');
      audits.push(detail);
    },
    emit: async (name: string, payload: unknown) => {
      events.push(`emit:${name}`);
      emitted.push({ name, payload });
    },
    appEnabled: async (mod: string) => (mod === 'notes' ? (state.notesEnabled ?? false) : false),
    installed: (mod: string) => (mod === 'notes' ? (state.notesEnabled ?? false) : false),
    run: async (name: string, input: unknown) => {
      events.push(`run:${name}`);
      runCalls.push({ name, input });
      return { taskId: TASK_ID_1 };
    },
    tryRun: async (name: string, input: unknown) => {
      events.push(`tryRun:${name}`);
      tryRunCalls.push({ name, input });
      if (name === 'meetings.action_item.accept') {
        const req = input as { itemId: string };
        return { status: 'ok' as const, value: { itemId: req.itemId, taskId: TASK_ID_1 } };
      }
      if (name === 'notes.note.from_meeting_summary') {
        return { status: 'ok' as const, value: { noteId: NOTE_ID_1 } };
      }
      if (name === 'notes.todo.from_meeting_action_item') {
        return { status: 'ok' as const, value: { todos: [{ todoId: TODO_ID_1 }] } };
      }
      return { status: 'ok' as const, value: {} };
    },
  };
  if (!opts.omitNow) {
    baseCtx.now = opts.now ?? VN_DEC_20;
  }

  return {
    queries,
    events,
    emitted,
    audits,
    tryRunCalls,
    runCalls,
    getMaxInFlight: () => maxInFlight,
    ctx: baseCtx as unknown as CommandContext,
    queryCtx: baseCtx as unknown as QueryContext,
  };
}

function assertNoForShare(queries: readonly CompiledQuery[]): void {
  for (const q of queries) {
    expect(q.sql.toLowerCase()).not.toContain('for share');
  }
}

describe('results.ts hardening (#11609)', () => {
  describe('stampOf safety and fail-closed basedOn checks', () => {
    it('formats valid timestamps to ISO 8601 and returns empty string instead of throwing RangeError on invalid dates', () => {
      expect(stampOf('2026-12-20T16:30:00.123Z')).toBe('2026-12-20T16:30:00.123Z');
      expect(stampOf('2026-12-20 16:30:00.123456+00')).toBe('2026-12-20T16:30:00.123Z');
      expect(stampOf('not-a-date')).toBe('');
      expect(stampOf('')).toBe('');
      expect(stampOf('999999-99-99')).toBe('');
    });

    it('fails closed with DRAFT_STALE when a stored updated_at is invalid even if caller passes empty basedOn', async () => {
      const hSummary = createHarness({ draftResultStamp: 'corrupt-timestamp' }, { now: VN_DEC_20 });
      await expect(
        meetingSummarySave.handler(hSummary.ctx, {
          meetingId: MEETING_ID,
          summary: 'Tom tat moi',
          sections: [],
          decisions: [],
          basedOn: '',
        }),
      ).rejects.toMatchObject({ code: 'DRAFT_STALE', status: 409 });

      const hEdit = createHarness({ editItem: defaultItem({ updated_at: 'corrupt-timestamp' }) }, { now: VN_DEC_20 });
      await expect(
        actionItemEdit.handler(hEdit.ctx, {
          itemId: ITEM_ID_1,
          title: 'Tieu de moi',
          basedOn: '',
        }),
      ).rejects.toMatchObject({ code: 'DRAFT_STALE', status: 409 });

      const hAccept = createHarness({ acceptItem: defaultItem({ updated_at: 'corrupt-timestamp' }) }, { now: VN_DEC_20 });
      await expect(
        actionItemAccept.handler(hAccept.ctx, {
          itemId: ITEM_ID_1,
          confirmed: true,
          title: 'Gui bao gia cho khach',
          due: null,
          positionId: POSITION_ID_1,
          basedOn: '',
        }),
      ).rejects.toMatchObject({ code: 'DRAFT_STALE', status: 409 });
    });
  });

  describe('deterministic clockNow(ctx) retention and updated_at writes', () => {
    it('enforces text_retention_date against ctx.now across Vietnam midnight in recorderMeeting, meetingResultGet, and actionItemSource', async () => {
      const hOpen = createHarness({ openMeeting: defaultMeeting({ text_day: '2026-12-21' }) }, { now: VN_DEC_20 });
      await expect(recorderMeeting(hOpen.ctx, MEETING_ID, 'write its summary')).resolves.toMatchObject({ userId: RECORDER_LOWER });

      const hExpired = createHarness({ openMeeting: defaultMeeting({ text_day: '2026-12-21' }) }, { now: VN_DEC_21 });
      await expect(recorderMeeting(hExpired.ctx, MEETING_ID, 'write its summary')).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

      const hGetOpen = createHarness({ openMeeting: defaultMeeting({ text_day: '2026-12-21' }) }, { now: VN_DEC_20 });
      await expect(meetingResultGet.handler(hGetOpen.queryCtx, { meetingId: MEETING_ID })).resolves.toMatchObject({ meetingId: MEETING_ID, isRecorder: true });

      const hGetExpired = createHarness({ openMeeting: defaultMeeting({ text_day: '2026-12-21' }) }, { now: VN_DEC_21 });
      await expect(meetingResultGet.handler(hGetExpired.queryCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

      const hSourceExpired = createHarness({ openMeeting: defaultMeeting({ text_day: '2026-12-21' }) }, { now: VN_DEC_21 });
      await expect(actionItemSource.handler(hSourceExpired.queryCtx, { itemId: ITEM_ID_1 })).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    });

    it('enforces ctx.now retention in actionItemEdit, actionItemDelete, actionItemAccept, actionItemDismiss, and actionItemAcceptClean', async () => {
      const expired = defaultMeeting({ text_day: '2026-12-21' });

      await expect(
        actionItemEdit.handler(createHarness({ openMeeting: expired }, { now: VN_DEC_21 }).ctx, { itemId: ITEM_ID_1, title: 'Sua' }),
      ).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

      await expect(
        actionItemDelete.handler(createHarness({ openMeeting: expired }, { now: VN_DEC_21 }).ctx, { itemId: ITEM_ID_1 }),
      ).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

      await expect(
        actionItemAccept.handler(createHarness({ openMeeting: expired }, { now: VN_DEC_21 }).ctx, {
          itemId: ITEM_ID_1,
          confirmed: true,
          title: 'Gui bao gia cho khach',
          due: null,
          positionId: POSITION_ID_1,
        }),
      ).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

      await expect(
        actionItemDismiss.handler(createHarness({ openMeeting: expired }, { now: VN_DEC_21 }).ctx, { itemId: ITEM_ID_1, confirmed: true }),
      ).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

      await expect(
        actionItemAcceptClean.handler(createHarness({ openMeeting: expired }, { now: VN_DEC_21 }).ctx, { meetingId: MEETING_ID, confirmed: true }),
      ).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    });

    it('writes clockNow(ctx) instead of pg_catalog.now() for updated_at in actionItemEdit, resultPublish, and meetingTemplateSet', async () => {
      const hEdit = createHarness({ openMeeting: defaultMeeting(), editItem: defaultItem() }, { now: VN_DEC_20 });
      await actionItemEdit.handler(hEdit.ctx, { itemId: ITEM_ID_1, title: 'Cap nhat moi' });
      const editUpdate = hEdit.queries.find((q) => q.sql.toLowerCase().startsWith('update "ludy_meetings"."action_item"'));
      expect(editUpdate).toBeDefined();
      expect(editUpdate?.sql.toLowerCase()).not.toContain('pg_catalog.now()');
      expect(editUpdate?.parameters).toContainEqual(VN_DEC_20);

      const hPublish = createHarness(
        {
          openMeeting: defaultMeeting({ visibility: 'org' }),
          draftResultId: RESULT_ID,
          draftChapters: [{ id: CHAPTER_ID_1, start_seconds: 0 }],
          actionItems: [defaultItem()],
        },
        { now: VN_DEC_20 },
      );
      await resultPublish.handler(hPublish.ctx, { meetingId: MEETING_ID, confirmed: true });
      const publishUpdates = hPublish.queries.filter((q) => q.sql.toLowerCase().startsWith('update '));
      expect(publishUpdates.length).toBeGreaterThanOrEqual(2);
      for (const q of publishUpdates) {
        expect(q.sql.toLowerCase()).not.toContain('pg_catalog.now()');
        expect(q.parameters).toContainEqual(VN_DEC_20);
      }

      const hTemplate = createHarness({ openMeeting: defaultMeeting({ text_day: null }) }, { now: new Date(Number.NaN) });
      await meetingTemplateSet.handler(hTemplate.ctx, { meetingId: MEETING_ID, summaryTemplate: 'briefing' });
      const templateUpdate = hTemplate.queries.find((q) => q.sql.toLowerCase().startsWith('update "ludy_meetings"."meeting"'));
      expect(templateUpdate).toBeDefined();
      expect(templateUpdate?.parameters.some((p) => p instanceof Date && !Number.isNaN(p.getTime()))).toBe(true);

      const hTemplateGone = createHarness({ openMeeting: defaultMeeting({ text_day: null }), updatedRows: 0n }, { omitNow: true });
      await expect(meetingTemplateSet.handler(hTemplateGone.ctx, { meetingId: MEETING_ID, summaryTemplate: 'briefing' })).rejects.toMatchObject({
        code: 'MEETING_NOT_FOUND',
        status: 404,
      });
      expect(hTemplateGone.audits).toHaveLength(0);
    });
  });

  describe('post-lock TOCTOU gates, item-cap lock, and stage-scoped mutations', () => {
    it('meetingSummarySave locks with FOR NO KEY UPDATE (never FOR UPDATE/FOR SHARE) and throws 404/403 post-lock instead of NoResultError', async () => {
      const hGone = createHarness({ openMeeting: defaultMeeting(), lockedMeeting: null }, { now: VN_DEC_20 });
      const goneErr = await meetingSummarySave
        .handler(hGone.ctx, { meetingId: MEETING_ID, summary: 'Tom tat', sections: [], decisions: [] })
        .catch((e: unknown) => e);
      expect(goneErr).toBeInstanceOf(DomainError);
      expect(goneErr).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
      const lockQuery = hGone.queries.find((q) => q.sql.toLowerCase().includes('for no key update'));
      expect(lockQuery).toBeDefined();
      expect(hGone.queries.some((q) => q.sql.toLowerCase().includes('for update'))).toBe(false);
      assertNoForShare(hGone.queries);

      const hExpired = createHarness(
        { openMeeting: defaultMeeting({ text_day: '2026-12-21' }), lockedMeeting: defaultMeeting({ text_day: '2026-12-20' }) },
        { now: VN_DEC_20 },
      );
      await expect(
        meetingSummarySave.handler(hExpired.ctx, { meetingId: MEETING_ID, summary: 'Tom tat', sections: [], decisions: [] }),
      ).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

      const transferState: MockState = {
        openMeeting: defaultMeeting({ recorder_user_id: RECORDER_LOWER }),
        lockedMeeting: null,
        onMeetingLock: () => {
          transferState.openMeeting = defaultMeeting({ recorder_user_id: OTHER_USER });
        },
      };
      const hTransferred = createHarness(transferState, { now: VN_DEC_20 });
      await expect(
        meetingSummarySave.handler(hTransferred.ctx, { meetingId: MEETING_ID, summary: 'Tom tat', sections: [], decisions: [] }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    });

    it('actionItemCreate locks meeting FOR NO KEY UPDATE before counting and re-verifies retention/recorder post-lock', async () => {
      const hCap = createHarness({ openMeeting: defaultMeeting(), actionItemCount: ITEMS_PER_MEETING_MAX }, { now: VN_DEC_20 });
      await expect(
        actionItemCreate.handler(hCap.ctx, {
          meetingId: MEETING_ID,
          title: 'Viec thu 101',
          who: 'Toi',
          whoUserId: RECORDER_LOWER,
          when: '',
          whenDate: null,
          transcriptSeconds: null,
        }),
      ).rejects.toMatchObject({ code: 'TOO_MANY_ITEMS', status: 422 });
      const lockIdx = hCap.events.indexOf('lock:meeting:for_no_key_update');
      const countIdx = hCap.events.indexOf('select:action_item:count');
      expect(lockIdx).toBeGreaterThanOrEqual(0);
      expect(countIdx).toBeGreaterThan(lockIdx);
      expect(hCap.getMaxInFlight()).toBe(1);
      assertNoForShare(hCap.queries);

      const hGone = createHarness({ openMeeting: defaultMeeting(), lockedMeeting: null }, { now: VN_DEC_20 });
      await expect(
        actionItemCreate.handler(hGone.ctx, {
          meetingId: MEETING_ID,
          title: 'Viec moi',
          who: '',
          whoUserId: null,
          when: '',
          whenDate: null,
          transcriptSeconds: null,
        }),
      ).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

      const hExpired = createHarness(
        { openMeeting: defaultMeeting({ text_day: '2026-12-21' }), lockedMeeting: defaultMeeting({ text_day: '2026-12-20' }) },
        { now: VN_DEC_20 },
      );
      await expect(
        actionItemCreate.handler(hExpired.ctx, {
          meetingId: MEETING_ID,
          title: 'Viec moi',
          who: '',
          whoUserId: null,
          when: '',
          whenDate: null,
          transcriptSeconds: null,
        }),
      ).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

      const transferState: MockState = {
        openMeeting: defaultMeeting({ recorder_user_id: RECORDER_LOWER }),
        lockedMeeting: null,
        onMeetingLock: () => {
          transferState.openMeeting = defaultMeeting({ recorder_user_id: OTHER_USER });
        },
      };
      const hTransferred = createHarness(transferState, { now: VN_DEC_20 });
      await expect(
        actionItemCreate.handler(hTransferred.ctx, {
          meetingId: MEETING_ID,
          title: 'Viec moi',
          who: '',
          whoUserId: null,
          when: '',
          whenDate: null,
          transcriptSeconds: null,
        }),
      ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });
    });

    it('actionItemEdit always locks draft row FOR NO KEY UPDATE even without basedOn and scopes UPDATE to stage = draft', async () => {
      const h = createHarness({ openMeeting: defaultMeeting(), editItem: defaultItem(), updatedRows: 1n }, { now: VN_DEC_20 });
      await expect(actionItemEdit.handler(h.ctx, { itemId: ITEM_ID_1, title: 'Sua khong basedOn' })).resolves.toEqual({ itemId: ITEM_ID_1 });

      const selectLock = h.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."action_item"') && q.sql.toLowerCase().includes('for no key update'));
      expect(selectLock).toBeDefined();
      const updateQ = h.queries.find((q) => q.sql.toLowerCase().startsWith('update "ludy_meetings"."action_item"'));
      expect(updateQ).toBeDefined();
      expect(updateQ?.sql.toLowerCase()).toContain('"stage" = $');
      expect(updateQ?.parameters).toContain('draft');
      assertNoForShare(h.queries);

      const hZero = createHarness({ openMeeting: defaultMeeting(), editItem: defaultItem(), updatedRows: 0n }, { now: VN_DEC_20 });
      await expect(actionItemEdit.handler(hZero.ctx, { itemId: ITEM_ID_1, title: 'Da bi xoa' })).rejects.toMatchObject({ code: 'ACTION_ITEM_NOT_FOUND', status: 404 });
      expect(hZero.audits).toHaveLength(0);
    });

    it('actionItemDelete locks draft row FOR NO KEY UPDATE, scopes DELETE to stage = draft, and throws 404 instead of auditing a no-op', async () => {
      const hOk = createHarness({ openMeeting: defaultMeeting(), deleteItem: { meeting_id: MEETING_ID }, deletedRows: 1n }, { now: VN_DEC_20 });
      await expect(actionItemDelete.handler(hOk.ctx, { itemId: ITEM_ID_1 })).resolves.toEqual({ itemId: ITEM_ID_1, deleted: true });
      const lockQ = hOk.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."action_item"') && q.sql.toLowerCase().includes('for no key update'));
      expect(lockQ).toBeDefined();
      const deleteQ = hOk.queries.find((q) => q.sql.toLowerCase().startsWith('delete from "ludy_meetings"."action_item"'));
      expect(deleteQ).toBeDefined();
      expect(deleteQ?.sql.toLowerCase()).toContain('"stage" = $');
      expect(deleteQ?.parameters).toContain('draft');
      expect(hOk.audits).toHaveLength(1);
      assertNoForShare(hOk.queries);

      const hNoop = createHarness({ openMeeting: defaultMeeting(), deleteItem: { meeting_id: MEETING_ID }, deletedRows: 0n }, { now: VN_DEC_20 });
      await expect(actionItemDelete.handler(hNoop.ctx, { itemId: ITEM_ID_1 })).rejects.toMatchObject({ code: 'ACTION_ITEM_NOT_FOUND', status: 404 });
      expect(hNoop.audits).toHaveLength(0);
    });

    it('resultPublish preserves the lock DAG, fails closed post-lock without NoResultError, and avoids extra unlocked visibility query', async () => {
      const hGone = createHarness({ openMeeting: defaultMeeting(), lockedMeeting: null }, { now: VN_DEC_20 });
      const goneErr = await resultPublish.handler(hGone.ctx, { meetingId: MEETING_ID, confirmed: true }).catch((e: unknown) => e);
      expect(goneErr).toBeInstanceOf(DomainError);
      expect(goneErr).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

      const hExpired = createHarness(
        { openMeeting: defaultMeeting({ text_day: '2026-12-21' }), lockedMeeting: defaultMeeting({ text_day: '2026-12-20' }) },
        { now: VN_DEC_20 },
      );
      await expect(resultPublish.handler(hExpired.ctx, { meetingId: MEETING_ID, confirmed: true })).rejects.toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });

      const transferState: MockState = {
        openMeeting: defaultMeeting({ recorder_user_id: RECORDER_LOWER }),
        lockedMeeting: null,
        onMeetingLock: () => {
          transferState.openMeeting = defaultMeeting({ recorder_user_id: OTHER_USER });
        },
      };
      const hTransferred = createHarness(transferState, { now: VN_DEC_20 });
      await expect(resultPublish.handler(hTransferred.ctx, { meetingId: MEETING_ID, confirmed: true })).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

      const hDag = createHarness(
        {
          openMeeting: defaultMeeting({ visibility: 'org' }),
          draftResultId: RESULT_ID,
          meetingHooksEnabled: true,
          notesEnabled: true,
          publishedItems: [defaultItem({ stage: 'published', who_parsed: RECORDER_UPPER })],
        },
        { now: VN_DEC_20, userId: RECORDER_LOWER },
      );
      const res = await resultPublish.handler(hDag.ctx, {
        meetingId: MEETING_ID,
        confirmed: true,
        createNote: true,
        createPersonalTodos: true,
      });
      expect(res).toMatchObject({ meetingId: MEETING_ID, results: 1, handoff: { noteId: NOTE_ID_1, todoIds: [TODO_ID_1] } });

      // Lock DAG order: notes.erase SHARED -> dy_bundle EXCLUSIVE -> meeting FOR NO KEY UPDATE -> meetings.lines EXCLUSIVE -> meetings.hook.org EXCLUSIVE.
      const idxNotesErase = hDag.events.indexOf(`lock:shared:notes.erase:${ORG_ID}`);
      const idxDyBundle = hDag.events.indexOf(`lock:exclusive:meetings.dy_bundle:${ORG_ID}:${MEETING_ID}`);
      const idxMeeting = hDag.events.indexOf('lock:meeting:for_no_key_update');
      const idxLines = hDag.events.indexOf(`lock:exclusive:meetings.lines:${ORG_ID}:${MEETING_ID}`);
      const idxHookOrg = hDag.events.indexOf(`lock:exclusive:meetings.hook.org:${ORG_ID}`);
      expect(idxNotesErase).toBeGreaterThanOrEqual(0);
      expect(idxDyBundle).toBeGreaterThan(idxNotesErase);
      expect(idxMeeting).toBeGreaterThan(idxDyBundle);
      expect(idxLines).toBeGreaterThan(idxMeeting);
      expect(idxHookOrg).toBeGreaterThan(idxLines);

      // No extra unlocked SELECT visibility FROM ludy_meetings.meeting query: visibility came from locked meetingRow.
      const unlockedVisibilityQueries = hDag.queries.filter(
        (q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting"') && q.sql.toLowerCase().includes('"visibility"') && !q.sql.toLowerCase().includes('for no key update'),
      );
      expect(unlockedVisibilityQueries).toHaveLength(0);
      expect(hDag.emitted.some((e) => e.name === 'meetings.minutes.published')).toBe(true);
      expect(hDag.getMaxInFlight()).toBe(1);
      assertNoForShare(hDag.queries);
    });
  });

  describe('UUID case normalization', () => {
    it('accepts uppercase/lowercase UUID differences across recorder checks, checkAttendee, seatsOf, and meetingResultGet', async () => {
      const upperMeeting = defaultMeeting({ recorder_user_id: RECORDER_UPPER });

      const hRec = createHarness({ openMeeting: upperMeeting }, { userId: RECORDER_LOWER, now: VN_DEC_20 });
      await expect(recorderMeeting(hRec.ctx, MEETING_ID, 'write its summary')).resolves.toMatchObject({ userId: RECORDER_LOWER });

      // Recorder named as attendee with opposite case skips meeting_reader lookup.
      const hCreate = createHarness({ openMeeting: upperMeeting }, { userId: RECORDER_LOWER, now: VN_DEC_20 });
      await expect(
        actionItemCreate.handler(hCreate.ctx, {
          meetingId: MEETING_ID,
          title: 'Viec cua toi',
          who: 'Toi',
          whoUserId: RECORDER_UPPER,
          when: '',
          whenDate: null,
          transcriptSeconds: null,
        }),
      ).resolves.toEqual({ itemId: ITEM_ID_1 });
      expect(hCreate.events).not.toContain('select:meeting_reader');

      const hEdit = createHarness({ openMeeting: upperMeeting, editItem: defaultItem() }, { userId: RECORDER_LOWER, now: VN_DEC_20 });
      await expect(actionItemEdit.handler(hEdit.ctx, { itemId: ITEM_ID_1, whoUserId: RECORDER_UPPER })).resolves.toEqual({ itemId: ITEM_ID_1 });

      const hDelete = createHarness({ openMeeting: upperMeeting, deleteItem: { meeting_id: MEETING_ID } }, { userId: RECORDER_LOWER, now: VN_DEC_20 });
      await expect(actionItemDelete.handler(hDelete.ctx, { itemId: ITEM_ID_1 })).resolves.toEqual({ itemId: ITEM_ID_1, deleted: true });

      const hDismiss = createHarness({ openMeeting: upperMeeting, dismissItem: defaultItem({ stage: 'published' }) }, { userId: RECORDER_LOWER, now: VN_DEC_20 });
      await expect(actionItemDismiss.handler(hDismiss.ctx, { itemId: ITEM_ID_1, confirmed: true })).resolves.toEqual({ itemId: ITEM_ID_1, dismissed: true });

      const hGet = createHarness(
        {
          openMeeting: upperMeeting,
          actionItems: [defaultItem({ who_parsed: ATTENDEE_UPPER })],
          positions: [{ id: POSITION_ID_1, title: 'Ban hang', holder_user_id: ATTENDEE_LOWER }],
        },
        { userId: RECORDER_LOWER, now: VN_DEC_20 },
      );
      const view = await meetingResultGet.handler(hGet.queryCtx, { meetingId: MEETING_ID });
      expect(view.isRecorder).toBe(true);
      expect(view.items[0]?.positions).toEqual([{ id: POSITION_ID_1, title: 'Ban hang' }]);
      expect(view.items[0]?.clean).toBe(true);
    });
  });

  describe('bounded queries, deduplicated seatsOf, and strictly sequential ctx.trx', () => {
    it('deduplicates mixed-case userIds in seatsOf, enforces SEATS_LOOKUP_LIMIT, and keys results in lowercase', async () => {
      const h = createHarness({
        positions: [
          { id: POSITION_ID_1, title: 'Ban hang', holder_user_id: ATTENDEE_UPPER },
        ],
      });
      const map = await seatsOf(h.ctx.trx, ORG_ID, [ATTENDEE_UPPER, ATTENDEE_LOWER, `  ${ATTENDEE_UPPER}  `, '']);
      expect(map.get(ATTENDEE_LOWER)).toEqual([{ id: POSITION_ID_1, title: 'Ban hang' }]);
      expect(h.queries).toHaveLength(1);
      const q = h.queries[0];
      expect(q?.sql.toLowerCase()).toContain('limit $');
      expect(q?.parameters).toContain(SEATS_LOOKUP_LIMIT);
      // Only one deduplicated lowercase UUID parameter is passed in the IN clause.
      const uuidParams = q?.parameters.filter((p) => p === ATTENDEE_LOWER || p === ATTENDEE_UPPER);
      expect(uuidParams).toEqual([ATTENDEE_LOWER]);
    });

    it('adds explicit LIMIT bounds on meetingResultGet, actionItemAcceptClean, and resultPublish queries and executes strictly sequentially', async () => {
      const hGet = createHarness(
        {
          openMeeting: defaultMeeting(),
          meetingResults: [{ id: RESULT_ID, feature: 'manual', stage: 'draft', summary: 'Tom tat', decisions: [], tainted: false, updated_at: '2026-12-20T16:00:00.000Z' }],
          actionItems: [defaultItem()],
          positions: [{ id: POSITION_ID_1, title: 'Ban hang', holder_user_id: ATTENDEE_LOWER }],
        },
        { now: VN_DEC_20 },
      );
      await meetingResultGet.handler(hGet.queryCtx, { meetingId: MEETING_ID });
      const resQ = hGet.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting_result"'));
      expect(resQ?.parameters).toContain(MEETING_RESULTS_READ_LIMIT);
      const itemsQ = hGet.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."action_item"'));
      expect(itemsQ?.parameters).toContain(ACTION_ITEMS_READ_LIMIT);
      expect(hGet.getMaxInFlight()).toBe(1);

      const hPubDone = createHarness(
        {
          openMeeting: defaultMeeting(),
          draftResultId: RESULT_ID,
          transcriptPublishCount: 2,
          acceptedPublishIds: [ITEM_ID_1],
          draftChapters: [],
          publishedChapters: [{ start_seconds: 0 }],
          anchoredSeconds: [0],
          notesEnabled: true,
        },
        { now: VN_DEC_20 },
      );
      await resultPublish.handler(hPubDone.ctx, { meetingId: MEETING_ID, confirmed: true, createNote: true });
      const chapterQueries = hPubDone.queries.filter((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting_chapter"') && !q.sql.toLowerCase().includes('tainted'));
      expect(chapterQueries.length).toBeGreaterThanOrEqual(2);
      for (const cq of chapterQueries) {
        expect(cq.parameters).toContain(CHAPTERS_READ_LIMIT);
      }
      const actionItemSelects = hPubDone.queries.filter((q) => q.sql.toLowerCase().startsWith('select') && q.sql.toLowerCase().includes('from "ludy_meetings"."action_item"') && !q.sql.toLowerCase().includes('union all'));
      expect(actionItemSelects.length).toBeGreaterThanOrEqual(3);
      for (const aq of actionItemSelects) {
        expect(aq.parameters).toContain(ACTION_ITEMS_READ_LIMIT);
      }
      expect(hPubDone.getMaxInFlight()).toBe(1);
    });
  });

  describe('actionItemAcceptClean parity with acceptItem and live contact-detail re-check', () => {
    it('re-checks live contact details even when stored flags are empty, trims titles, skips blank titles, and bounds the query', async () => {
      const h = createHarness(
        {
          openMeeting: defaultMeeting(),
          actionItems: [
            // Stored flags are empty, but live contact-detail check catches phone number in title.
            defaultItem({ id: ITEM_ID_1, title: 'Goi 0912 345 678 gap', flags: [], who_parsed: ATTENDEE_UPPER }),
            // Clean item with stray leading/trailing spaces must be passed trimmed so acceptItem does not reject with DRAFT_STALE.
            defaultItem({ id: ITEM_ID_2, title: '  Gui bao gia ban cuoi  ', flags: [], who_parsed: ATTENDEE_UPPER }),
            // Whitespace-only title is skipped rather than failing nested schema validation.
            defaultItem({ id: ITEM_ID_3, title: '   ', flags: [], who_parsed: ATTENDEE_UPPER }),
          ],
          positions: [{ id: POSITION_ID_1, title: 'Ban hang', holder_user_id: ATTENDEE_LOWER }],
        },
        { now: VN_DEC_20 },
      );
      const done = await actionItemAcceptClean.handler(h.ctx, { meetingId: MEETING_ID, confirmed: true });
      expect(done).toEqual({ meetingId: MEETING_ID, accepted: 1, taskIds: [TASK_ID_1] });
      expect(h.tryRunCalls).toEqual([
        {
          name: 'meetings.action_item.accept',
          input: {
            itemId: ITEM_ID_2,
            confirmed: true,
            title: 'Gui bao gia ban cuoi',
            due: '2026-12-25',
            positionId: POSITION_ID_1,
          },
        },
      ]);
      const listQ = h.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."action_item"'));
      expect(listQ?.parameters).toContain(ACTION_ITEMS_READ_LIMIT);
      expect(h.getMaxInFlight()).toBe(1);

      // meetingResultGet aligns clean=false for items failing live contact-detail check even with stored flags=[].
      const hGet = createHarness(
        {
          openMeeting: defaultMeeting(),
          actionItems: [
            defaultItem({ id: ITEM_ID_1, title: 'Goi 0912 345 678 gap', flags: [], who_parsed: ATTENDEE_UPPER }),
            defaultItem({ id: ITEM_ID_2, title: '  Gui bao gia ban cuoi  ', flags: [], who_parsed: ATTENDEE_UPPER }),
          ],
          positions: [{ id: POSITION_ID_1, title: 'Ban hang', holder_user_id: ATTENDEE_LOWER }],
        },
        { now: VN_DEC_20 },
      );
      const view = await meetingResultGet.handler(hGet.queryCtx, { meetingId: MEETING_ID });
      expect(view.items.find((i) => i.id === ITEM_ID_1)?.clean).toBe(false);
      expect(view.items.find((i) => i.id === ITEM_ID_2)?.clean).toBe(true);
    });
  });
});
