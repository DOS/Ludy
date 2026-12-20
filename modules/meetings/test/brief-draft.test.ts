// SPDX-License-Identifier: AGPL-3.0-only
// Unit and mocked-trx handler tests for meetings brief-draft helpers and handlers (#5242, #10531):
//   - block-level idempotency, NOTES_BODY_MAX planning, lone-surrogate normalization, blank/limit guards
//   - deterministic clockNow + vnDay retention checks in briefDraftList, briefDraftSave, briefDraftPutToNotes
//   - briefDraftList target readability, PDPL erased_at filtering, prioritized bounded headroom before 20-cap
//   - briefDraftSave transaction-scoped advisory lock serializing concurrent basedOn: null saves
//   - briefDraftPutToNotes active calendar_connection check, FOR UPDATE 404 check, PDPL erased_at guard, no-op skip on alreadyPresent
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
import { describe, expect, it, vi } from 'vitest';
import type { Database } from '@ludy/db';
import { MEETING_BRIEF_DRAFT_MAX, NOTES_BODY_MAX, type MeetingBriefTargetKind } from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type Lookup, type QueryContext } from '@ludy/kernel-runtime';
import {
  BRIEF_DRAFT_LIST_FETCH_LIMIT,
  BRIEF_DRAFT_LIST_MAX,
  briefDraftAdvisoryKey,
  briefDraftCommands,
  briefDraftList,
  briefDraftPutToNotes,
  briefDraftQueries,
  briefDraftSave,
  clockNow,
  draftAlreadyInNotes,
  isMeetingTextExpired,
  planAppendDraftToNotes,
  sliceCodePoints,
} from '../src/brief-draft.ts';

const ORG_ID = '00000000-0000-7000-8000-000000000001';
const MEETING_ID = '00000000-0000-7000-8000-000000000101';
const AGENDA_ID = '00000000-0000-7000-8000-000000000102';
const BOOKING_ID = '00000000-0000-7000-8000-000000000103';
const RECORDER_ID = '00000000-0000-7000-8000-000000000201';
const OTHER_USER_ID = '00000000-0000-7000-8000-000000000202';
const PARTY_ID = '00000000-0000-7000-8000-000000000301';
const ERASED_PARTY_ID = '00000000-0000-7000-8000-000000000302';
const DRAFT_ID = '00000000-0000-7000-8000-000000000401';

function uuidOf(prefix: string, index: number): string {
  return `00000000-0000-7000-8000-${prefix}${String(index).padStart(8, '0')}`;
}

interface MockMeetingRow {
  id: string;
  recorder_user_id: string;
  text_day: string | null;
}

interface MockAgendaRow {
  id: string;
  meeting_id: string | null;
  connection_status: 'active' | 'revoked';
  read_events: boolean;
}

interface MockPartyRow {
  id: string;
  erased_at: string | null;
}

interface MockDraftRow {
  id: string;
  party_id: string;
  target_kind: MeetingBriefTargetKind;
  target_id: string;
  body: string;
  updated_at: string;
}

interface MockDbState {
  meeting: MockMeetingRow | null;
  lockedMeeting?: MockMeetingRow | null;
  agendas?: MockAgendaRow[];
  parties?: MockPartyRow[];
  drafts?: MockDraftRow[];
  meetingNote?: { body: string } | null;
  meetingLinkExists?: boolean;
  bookingResult?: Lookup<{ readable: boolean; calendarEventId: string | null }>;
  onAdvisoryLock?: (key: string) => void;
}

function createHarness(initial: MockDbState, opts: { userId?: string; now?: Date; omitNow?: boolean } = {}) {
  const state: MockDbState = {
    agendas: [],
    parties: [{ id: PARTY_ID, erased_at: null }],
    drafts: [],
    meetingNote: null,
    meetingLinkExists: true,
    bookingResult: { status: 'ok', value: { readable: true, calendarEventId: 'cal-evt-1' } },
    ...initial,
  };
  const queries: CompiledQuery[] = [];
  const events: string[] = [];
  const defaultNow = new Date('2026-12-19T10:00:00.000Z');
  const activeNow = opts.now ?? defaultNow;

  const isPartyLive = (partyId: string): boolean =>
    (state.parties ?? []).some((p) => p.id === partyId && p.erased_at === null);

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      const lower = compiled.sql.toLowerCase();

      if (lower.includes('pg_advisory_xact_lock')) {
        const key = String(compiled.parameters[0] ?? '');
        events.push(`advisory_lock:${key}`);
        state.onAdvisoryLock?.(key);
        return { rows: [{ pg_advisory_xact_lock: '' }] as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting"') && lower.includes('for update')) {
        events.push('lock_meeting_for_update');
        const row = state.lockedMeeting !== undefined ? state.lockedMeeting : state.meeting;
        return { rows: (row ? [row] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting"')) {
        events.push('read_meeting');
        return { rows: (state.meeting ? [state.meeting] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."calendar_agenda"')) {
        events.push('read_agenda');
        const requiresActiveConn =
          lower.includes('inner join "ludy_kernel"."calendar_connection"') &&
          lower.includes('"c"."status" =') &&
          lower.includes('"c"."read_events" =');
        const matching = (state.agendas ?? []).filter((a) => {
          if (requiresActiveConn && (a.connection_status !== 'active' || !a.read_events)) {
            return false;
          }
          if (lower.includes('"a"."id" =')) {
            return compiled.parameters.includes(a.id);
          }
          if (lower.includes('"a"."meeting_id" =')) {
            return a.meeting_id !== null && compiled.parameters.includes(a.meeting_id);
          }
          return true;
        });
        return { rows: matching.map((a) => ({ id: a.id, meeting_id: a.meeting_id })) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting_link"')) {
        events.push('read_meeting_link');
        return { rows: (state.meetingLinkExists ? [{ id: 'link-1' }] : []) as R[] };
      }

      if (lower.includes('insert into "ludy_meetings"."meeting_brief_draft"')) {
        events.push('upsert_draft');
        const body = String(compiled.parameters[5] ?? '');
        const row: MockDraftRow = {
          id: DRAFT_ID,
          target_kind: compiled.parameters[2] as MeetingBriefTargetKind,
          target_id: String(compiled.parameters[3] ?? ''),
          party_id: String(compiled.parameters[4] ?? ''),
          body,
          updated_at: activeNow.toISOString(),
        };
        const existingIdx = (state.drafts ?? []).findIndex(
          (d) => d.target_kind === row.target_kind && d.target_id === row.target_id && d.party_id === row.party_id,
        );
        if (existingIdx >= 0) {
          state.drafts![existingIdx] = row;
        } else {
          state.drafts = [...(state.drafts ?? []), row];
        }
        return { rows: [row] as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting_brief_draft"') && lower.includes('for no key update')) {
        events.push('read_draft_based_on');
        const targetKind = compiled.parameters[2] as MeetingBriefTargetKind;
        const targetId = String(compiled.parameters[3] ?? '');
        const partyId = String(compiled.parameters[4] ?? '');
        const found = (state.drafts ?? []).find(
          (d) => d.target_kind === targetKind && d.target_id === targetId && d.party_id === partyId,
        );
        return { rows: (found ? [{ updated_at: found.updated_at }] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting_brief_draft"')) {
        const filtersErasedParty =
          lower.includes('inner join "ludy_kernel"."party"') && lower.includes('"p"."erased_at" is null');
        const isSinglePutLookup = lower.includes('"d"."party_id" =');
        events.push(isSinglePutLookup ? 'read_draft_for_put' : 'list_drafts');

        let rows = [...(state.drafts ?? [])];
        if (filtersErasedParty) {
          rows = rows.filter((d) => isPartyLive(d.party_id));
        }

        if (isSinglePutLookup) {
          const targetKind = compiled.parameters[2] as MeetingBriefTargetKind;
          const targetId = String(compiled.parameters[3] ?? '');
          const partyId = String(compiled.parameters[4] ?? '');
          const found = rows.find(
            (d) => d.target_kind === targetKind && d.target_id === targetId && d.party_id === partyId,
          );
          return { rows: (found ? [{ body: found.body }] : []) as R[] };
        }

        const hasPriorityOrder = lower.includes('case when d.target_kind =');
        if (hasPriorityOrder) {
          const preferredKind = compiled.parameters[compiled.parameters.length - 2];
          rows.sort((a, b) => {
            const pa = a.target_kind === preferredKind ? 0 : 1;
            const pb = b.target_kind === preferredKind ? 0 : 1;
            if (pa !== pb) return pa - pb;
            if (a.updated_at !== b.updated_at) return b.updated_at.localeCompare(a.updated_at);
            return b.id.localeCompare(a.id);
          });
        } else {
          rows.sort((a, b) => {
            if (a.updated_at !== b.updated_at) return b.updated_at.localeCompare(a.updated_at);
            return b.id.localeCompare(a.id);
          });
        }

        const limitMatch = lower.match(/\blimit\s+\$(\d+)/);
        if (limitMatch?.[1]) {
          const limitParam = compiled.parameters[Number(limitMatch[1]) - 1];
          if (typeof limitParam === 'number') {
            rows = rows.slice(0, limitParam);
          }
        }
        return { rows: rows as R[] };
      }

      if (lower.includes('from "ludy_kernel"."party"')) {
        events.push('read_party');
        const partyId = String(compiled.parameters[1] ?? '');
        const found = (state.parties ?? []).find((p) => p.id === partyId && p.erased_at === null);
        return { rows: (found ? [{ id: found.id }] : []) as R[] };
      }

      if (lower.includes('insert into "ludy_meetings"."meeting_note"')) {
        events.push('upsert_meeting_note');
        const body = String(compiled.parameters[2] ?? '');
        state.meetingNote = { body };
        return { rows: [] as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting_note"')) {
        events.push('read_meeting_note');
        return { rows: (state.meetingNote ? [state.meetingNote] : []) as R[] };
      }

      return { rows: [] as R[] };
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

  const queryFn = vi.fn(async <O>(name: string, _input: unknown): Promise<Lookup<O>> => {
    events.push(`query:${name}`);
    return (state.bookingResult ?? { status: 'not_installed', module: 'crm' }) as Lookup<O>;
  });

  const audit = vi.fn((detail: Record<string, unknown>) => {
    events.push('audit');
    return detail;
  });

  const queryCtxBase = {
    orgId: ORG_ID,
    actor: { type: 'user' as const, userId: opts.userId ?? RECORDER_ID, aal: 'aal1' as const },
    trx: db as unknown as Transaction<Database>,
    query: queryFn,
    ...(opts.omitNow ? {} : { now: activeNow }),
  };

  const commandCtxBase = {
    ...queryCtxBase,
    now: activeNow,
    audit,
  };

  return {
    state,
    queries,
    events,
    queryFn,
    audit,
    queryCtx: queryCtxBase as unknown as QueryContext,
    commandCtx: commandCtxBase as unknown as CommandContext,
  };
}

async function catchDomainError(fn: () => Promise<unknown>): Promise<DomainError> {
  try {
    await fn();
  } catch (error: unknown) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error('Expected DomainError to be thrown');
}

describe('draftAlreadyInNotes (#5242)', () => {
  it('returns false when draft is only a proper substring of an existing paragraph', () => {
    expect(draftAlreadyInNotes('Ghi chú sẵn có', 'Ghi chú')).toBe(false);
    expect(draftAlreadyInNotes('Hỏi Công ty Hoa Mai về hợp đồng', 'Hoa Mai')).toBe(false);
    expect(draftAlreadyInNotes('Mục 1\nMục 2', 'Mục 1')).toBe(false);
  });

  it('returns true when draft matches an entire paragraph block', () => {
    expect(draftAlreadyInNotes('Ghi chú', 'Ghi chú')).toBe(true);
    expect(draftAlreadyInNotes('Ghi chú sẵn có\n\n  Ghi chú  \n\nKết thúc', 'Ghi chú')).toBe(true);
  });

  it('handles multi-paragraph drafts as a contiguous block sequence', () => {
    const multi = 'Tiêu đề chuẩn bị\n\n- Cơ hội A\n- Báo giá B';
    expect(draftAlreadyInNotes(`Ghi chú mở đầu\n\n${multi}\n\nGhi chú kết`, multi)).toBe(true);
    expect(draftAlreadyInNotes('Tiền tố Tiêu đề chuẩn bị\n\n- Cơ hội A\n- Báo giá B hậu tố', multi)).toBe(false);
  });

  it('normalizes internal CRLF line endings and Vietnamese NFC/NFD forms within blocks', () => {
    const crlfBlock = 'Mục 1\r\nMục 2';
    const lfBlock = 'Mục 1\nMục 2';
    expect(draftAlreadyInNotes(`Ghi chú sẵn có\r\n\r\n${crlfBlock}`, lfBlock)).toBe(true);
    expect(draftAlreadyInNotes(`Ghi chú sẵn có\n\n${lfBlock}`, crlfBlock)).toBe(true);

    const nfc = 'Hỏi Công ty Hoa Mai về báo giá'.normalize('NFC');
    const nfd = nfc.normalize('NFD');
    expect(nfd).not.toBe(nfc);
    expect(draftAlreadyInNotes(`Mở đầu\n\n${nfd}`, nfc)).toBe(true);
    expect(draftAlreadyInNotes(`Mở đầu\n\n${nfc}`, nfd)).toBe(true);
  });
});

describe('planAppendDraftToNotes (#5242, #10531)', () => {
  it('appends a short draft that is a proper substring of existing notes and stays idempotent on repeat', () => {
    const first = planAppendDraftToNotes('Ghi chú sẵn có', 'Ghi chú');
    expect(first).toEqual({
      kind: 'ok',
      nextBody: 'Ghi chú sẵn có\n\nGhi chú',
      truncated: false,
      alreadyPresent: false,
    });

    if (first.kind !== 'ok') throw new Error('expected ok');
    const second = planAppendDraftToNotes(first.nextBody, 'Ghi chú');
    expect(second).toEqual({
      kind: 'ok',
      nextBody: 'Ghi chú sẵn có\n\nGhi chú',
      truncated: false,
      alreadyPresent: true,
    });
  });

  it('marks truncated when partial draft fits before NOTES_BODY_MAX', () => {
    const existing = 'a'.repeat(NOTES_BODY_MAX - 10);
    const draft = 'b'.repeat(30);
    const res = planAppendDraftToNotes(existing, draft);
    expect(res.kind).toBe('ok');
    if (res.kind !== 'ok') throw new Error('expected ok');
    expect(res.truncated).toBe(true);
    expect(res.alreadyPresent).toBe(false);
    expect(Array.from(res.nextBody).length).toBe(NOTES_BODY_MAX);
    expect(res.nextBody).toBe(`${existing}\n\n${'b'.repeat(8)}`);
  });

  it('refuses with full when zero draft characters fit after separator', () => {
    expect(planAppendDraftToNotes('a'.repeat(NOTES_BODY_MAX), 'Bản nháp mới')).toEqual({ kind: 'full' });
    expect(planAppendDraftToNotes('a'.repeat(NOTES_BODY_MAX - 1), 'Bản nháp mới')).toEqual({ kind: 'full' });
    expect(planAppendDraftToNotes('a'.repeat(NOTES_BODY_MAX - 2), 'Bản nháp mới')).toEqual({ kind: 'full' });
  });

  it('keeps repeat idempotent even when notes are at NOTES_BODY_MAX and already contain the draft block', () => {
    const draft = 'Đoạn nháp ngắn';
    const prefix = 'a'.repeat(NOTES_BODY_MAX - draft.length - 2);
    const existing = `${prefix}\n\n${draft}`;
    expect(Array.from(existing).length).toBe(NOTES_BODY_MAX);
    expect(planAppendDraftToNotes(existing, draft)).toEqual({
      kind: 'ok',
      nextBody: existing,
      truncated: false,
      alreadyPresent: true,
    });
  });

  it('truncates cleanly when empty notes receive a draft longer than NOTES_BODY_MAX', () => {
    const oversized = 'c'.repeat(NOTES_BODY_MAX + 25);
    const res = planAppendDraftToNotes('', oversized);
    expect(res).toEqual({
      kind: 'ok',
      nextBody: 'c'.repeat(NOTES_BODY_MAX),
      truncated: true,
      alreadyPresent: false,
    });
  });

  it('guards blank drafts and non-positive or non-finite maxChars so nextBody is never empty', () => {
    expect(planAppendDraftToNotes('', '')).toEqual({ kind: 'empty' });
    expect(planAppendDraftToNotes('', '   \n\t  ')).toEqual({ kind: 'empty' });
    expect(planAppendDraftToNotes('Ghi chú sẵn có', '   ')).toEqual({ kind: 'empty' });

    for (const badLimit of [0, -1, -50, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(planAppendDraftToNotes('', 'Bản nháp hợp lệ', badLimit)).toEqual({ kind: 'full' });
      expect(planAppendDraftToNotes('Ghi chú sẵn có', 'Bản nháp hợp lệ', badLimit)).toEqual({ kind: 'full' });
    }
  });

  it('normalizes lone UTF-16 surrogates in existing and draft text', () => {
    const res = planAppendDraftToNotes('Mở đầu \uD800', 'Nháp \uDC00 tiếp', 100);
    expect(res).toEqual({
      kind: 'ok',
      nextBody: 'Mở đầu \uFFFD\n\nNháp \uFFFD tiếp',
      truncated: false,
      alreadyPresent: false,
    });
  });
});

describe('sliceCodePoints, clockNow, isMeetingTextExpired, and advisory key (#10531)', () => {
  it('guards non-positive and non-finite limits and normalizes lone surrogates in sliceCodePoints', () => {
    for (const badLimit of [0, -1, -10, 0.9, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(sliceCodePoints('Xin chào', badLimit)).toBe('');
    }
    expect(sliceCodePoints('😀😁😂', 2)).toBe('😀😁');
    expect(sliceCodePoints('a\uD800b\uDC00c', 10)).toBe('a\uFFFDb\uFFFDc');
    expect(sliceCodePoints('a\uD800b\uDC00c', 3)).toBe('a\uFFFDb');
    expect(sliceCodePoints('Xin chào', 3.8)).toBe('Xin');
  });

  it('clockNow honors valid ctx.now and falls back when omitted or invalid', () => {
    const fixed = new Date('2026-12-19T16:59:59.000Z');
    const h = createHarness({ meeting: null }, { now: fixed });
    expect(clockNow(h.commandCtx)).toBe(fixed);

    const hOmitted = createHarness({ meeting: null }, { omitNow: true });
    const before = Date.now();
    const resolved = clockNow(hOmitted.queryCtx);
    const after = Date.now();
    expect(resolved.getTime()).toBeGreaterThanOrEqual(before);
    expect(resolved.getTime()).toBeLessThanOrEqual(after);

    const hInvalid = createHarness({ meeting: null }, { now: new Date('not-a-date') });
    expect(Number.isNaN(clockNow(hInvalid.commandCtx).getTime())).toBe(false);
  });

  it('isMeetingTextExpired evaluates text_retention_date on the Vietnam (UTC+7) calendar day boundary', () => {
    expect(isMeetingTextExpired(null, new Date('2099-01-01T00:00:00.000Z'))).toBe(false);
    // 2026-12-19T16:59:59.999Z is 2026-12-19 23:59:59.999+07:00 (VN day 2026-12-19) -> not yet expired for 2026-12-20
    expect(isMeetingTextExpired('2026-12-20', new Date('2026-12-19T16:59:59.999Z'))).toBe(false);
    // 2026-12-19T17:00:00.000Z is 2026-12-20 00:00:00.000+07:00 (VN day 2026-12-20) -> expired for 2026-12-20
    expect(isMeetingTextExpired('2026-12-20', new Date('2026-12-19T17:00:00.000Z'))).toBe(true);
  });

  it('normalizes UUID casing in briefDraftAdvisoryKey and preserves exported command/query names', () => {
    const lower = briefDraftAdvisoryKey(ORG_ID, RECORDER_ID, 'meeting', MEETING_ID, PARTY_ID);
    const upper = briefDraftAdvisoryKey(
      ORG_ID.toUpperCase(),
      RECORDER_ID.toUpperCase(),
      'meeting',
      MEETING_ID.toUpperCase(),
      PARTY_ID.toUpperCase(),
    );
    expect(lower).toBe(upper);
    expect(briefDraftCommands.map((c) => c.name)).toEqual([
      'meetings.brief_draft.save',
      'meetings.brief_draft.remove',
      'meetings.brief_draft.put_to_notes',
    ]);
    expect(briefDraftQueries.map((q) => q.name)).toEqual(['meetings.brief_draft.list']);
  });
});

describe('briefDraftList hardening (#10531)', () => {
  it('enforces target readability and deterministic text_retention_date before listing drafts', async () => {
    // Missing / unreadable meeting -> 404 without querying drafts
    const missing = createHarness({ meeting: null });
    const errMissing = await catchDomainError(() =>
      briefDraftList.handler(missing.queryCtx, { targetKind: 'meeting', targetId: MEETING_ID }),
    );
    expect(errMissing).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(missing.events).toEqual(['read_meeting']);

    // Expired meeting relative to deterministic VN day (2026-12-19T17:00:00Z -> VN 2026-12-20) -> 404
    const expired = createHarness(
      { meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-20' } },
      { now: new Date('2026-12-19T17:00:00.000Z') },
    );
    const errExpired = await catchDomainError(() =>
      briefDraftList.handler(expired.queryCtx, { targetKind: 'meeting', targetId: MEETING_ID }),
    );
    expect(errExpired).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(expired.events).toEqual(['read_meeting']);

    // Inactive calendar connection on agenda -> 404
    const inactiveAgenda = createHarness({
      meeting: null,
      agendas: [{ id: AGENDA_ID, meeting_id: null, connection_status: 'revoked', read_events: true }],
    });
    const errAgenda = await catchDomainError(() =>
      briefDraftList.handler(inactiveAgenda.queryCtx, { targetKind: 'agenda', targetId: AGENDA_ID }),
    );
    expect(errAgenda).toMatchObject({ code: 'AGENDA_NOT_FOUND', status: 404 });
    expect(inactiveAgenda.events).toEqual(['read_agenda']);

    // Unreadable booking -> 404
    const unreadableBooking = createHarness({
      meeting: null,
      bookingResult: { status: 'ok', value: { readable: false, calendarEventId: null } },
    });
    const errBooking = await catchDomainError(() =>
      briefDraftList.handler(unreadableBooking.queryCtx, { targetKind: 'booking', targetId: BOOKING_ID }),
    );
    expect(errBooking).toMatchObject({ code: 'BOOKING_NOT_FOUND', status: 404 });
    expect(unreadableBooking.events).toEqual(['query:crm.booking.brief_target']);
  });

  it('filters out PDPL-erased parties (erased_at IS NOT NULL) from briefDraftList', async () => {
    const h = createHarness(
      {
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-25' },
        parties: [
          { id: PARTY_ID, erased_at: null },
          { id: ERASED_PARTY_ID, erased_at: '2026-12-18T00:00:00.000Z' },
        ],
        drafts: [
          {
            id: uuidOf('4001', 1),
            party_id: PARTY_ID,
            target_kind: 'meeting',
            target_id: MEETING_ID,
            body: 'Bản nháp liên hệ còn sống',
            updated_at: '2026-12-19T09:00:00.000Z',
          },
          {
            id: uuidOf('4001', 2),
            party_id: ERASED_PARTY_ID,
            target_kind: 'meeting',
            target_id: MEETING_ID,
            body: 'Bản nháp liên hệ đã xóa PDPL',
            updated_at: '2026-12-19T09:30:00.000Z',
          },
        ],
      },
      { now: new Date('2026-12-19T10:00:00.000Z') },
    );

    const out = await briefDraftList.handler(h.queryCtx, { targetKind: 'meeting', targetId: MEETING_ID });
    expect(out.drafts).toHaveLength(1);
    expect(out.drafts[0]?.partyId).toBe(PARTY_ID);

    const draftQuery = h.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting_brief_draft"'));
    expect(draftQuery?.sql.toLowerCase()).toContain('inner join "ludy_kernel"."party"');
    expect(draftQuery?.sql.toLowerCase()).toContain('"p"."erased_at" is null');
    expect(draftQuery?.sql.toLowerCase()).toContain('"d"."org_id" =');
    expect(draftQuery?.sql.toLowerCase()).toContain('"d"."user_id" =');
  });

  it('prioritizes direct meeting drafts over newer linked agenda drafts with bounded headroom before capping at 20', async () => {
    const parties: MockPartyRow[] = [];
    const drafts: MockDraftRow[] = [];

    // 25 linked agenda drafts with NEWER timestamps (parties 1..25)
    for (let i = 1; i <= 25; i += 1) {
      const partyId = uuidOf('3000', i);
      parties.push({ id: partyId, erased_at: null });
      drafts.push({
        id: uuidOf('4100', i),
        party_id: partyId,
        target_kind: 'agenda',
        target_id: AGENDA_ID,
        body: `Nháp lịch ${i}`,
        updated_at: `2026-12-19T09:${String(i).padStart(2, '0')}:00.000Z`,
      });
    }

    // 5 direct meeting drafts with OLDER timestamps: 3 overlapping (parties 1..3) and 2 new (parties 26..27)
    for (let i = 1; i <= 3; i += 1) {
      drafts.push({
        id: uuidOf('4200', i),
        party_id: uuidOf('3000', i),
        target_kind: 'meeting',
        target_id: MEETING_ID,
        body: `Nháp cuộc họp ghi đè ${i}`,
        updated_at: `2026-12-19T08:0${i}:00.000Z`,
      });
    }
    for (let i = 26; i <= 27; i += 1) {
      const partyId = uuidOf('3000', i);
      parties.push({ id: partyId, erased_at: null });
      drafts.push({
        id: uuidOf('4200', i),
        party_id: partyId,
        target_kind: 'meeting',
        target_id: MEETING_ID,
        body: `Nháp cuộc họp riêng ${i}`,
        updated_at: `2026-12-19T08:${i}:00.000Z`,
      });
    }

    const h = createHarness(
      {
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-25' },
        agendas: [{ id: AGENDA_ID, meeting_id: MEETING_ID, connection_status: 'active', read_events: true }],
        parties,
        drafts,
      },
      { now: new Date('2026-12-19T10:00:00.000Z') },
    );

    const out = await briefDraftList.handler(h.queryCtx, { targetKind: 'meeting', targetId: MEETING_ID });
    expect(out.drafts).toHaveLength(BRIEF_DRAFT_LIST_MAX);

    // All 5 direct meeting drafts must be present and placed ahead of agenda drafts
    const meetingDrafts = out.drafts.filter((d) => d.targetKind === 'meeting');
    expect(meetingDrafts).toHaveLength(5);
    expect(out.drafts.slice(0, 5).every((d) => d.targetKind === 'meeting')).toBe(true);

    // Every returned partyId is unique (overlapping agenda drafts for parties 1..3 deduplicated)
    const uniqueParties = new Set(out.drafts.map((d) => d.partyId));
    expect(uniqueParties.size).toBe(BRIEF_DRAFT_LIST_MAX);
    for (let i = 1; i <= 3; i += 1) {
      const item = out.drafts.find((d) => d.partyId === uuidOf('3000', i));
      expect(item?.targetKind).toBe('meeting');
      expect(item?.body).toBe(`Nháp cuộc họp ghi đè ${i}`);
    }

    // Verify bounded headroom limit (60) and priority ordering in SQL
    const draftQuery = h.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting_brief_draft"'));
    expect(draftQuery?.sql.toLowerCase()).toContain('case when d.target_kind =');
    expect(draftQuery?.parameters).toContain(BRIEF_DRAFT_LIST_FETCH_LIMIT);
  });
});

describe('briefDraftSave hardening (#10531)', () => {
  it('acquires pg_advisory_xact_lock before basedOn check so concurrent basedOn: null loser gets DRAFT_STALE (409)', async () => {
    const firstTimestamp = '2026-12-19T10:00:00.000Z';
    const h = createHarness(
      {
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-25' },
        drafts: [],
        // Simulate first concurrent writer committing before second writer acquires the advisory lock
        onAdvisoryLock: () => {
          h.state.drafts = [
            {
              id: DRAFT_ID,
              party_id: PARTY_ID,
              target_kind: 'meeting',
              target_id: MEETING_ID,
              body: 'Bản của tab 1',
              updated_at: firstTimestamp,
            },
          ];
        },
      },
      { now: new Date('2026-12-19T10:00:01.000Z') },
    );

    const err = await catchDomainError(() =>
      briefDraftSave.handler(h.commandCtx, {
        targetKind: 'meeting',
        targetId: MEETING_ID,
        partyId: PARTY_ID,
        body: 'Bản của tab 2',
        basedOn: null,
      }),
    );
    expect(err).toMatchObject({ code: 'DRAFT_STALE', status: 409 });

    const expectedKey = briefDraftAdvisoryKey(ORG_ID, RECORDER_ID, 'meeting', MEETING_ID, PARTY_ID);
    const lockIdx = h.events.indexOf(`advisory_lock:${expectedKey}`);
    const basedOnIdx = h.events.indexOf('read_draft_based_on');
    expect(lockIdx).toBeGreaterThan(-1);
    expect(basedOnIdx).toBeGreaterThan(lockIdx);
    expect(h.events).not.toContain('upsert_draft');
  });

  it('normalizes lone UTF-16 surrogates and rejects blank drafts before acquiring lock or writing', async () => {
    // Blank draft rejected with INVALID (422) before lock
    const blankHarness = createHarness({
      meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-25' },
    });
    const errBlank = await catchDomainError(() =>
      briefDraftSave.handler(blankHarness.commandCtx, {
        targetKind: 'meeting',
        targetId: MEETING_ID,
        partyId: PARTY_ID,
        body: '   \n\t  ',
        basedOn: null,
      }),
    );
    expect(errBlank).toMatchObject({ code: 'INVALID', status: 422 });
    expect(blankHarness.events.some((e) => e.startsWith('advisory_lock:'))).toBe(false);
    expect(blankHarness.events).not.toContain('upsert_draft');

    // Lone surrogate normalized via .toWellFormed() and truncated safely
    const surrogateHarness = createHarness(
      {
        meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-25' },
      },
      { now: new Date('2026-12-19T10:00:00.000Z') },
    );
    const out = await briefDraftSave.handler(surrogateHarness.commandCtx, {
      targetKind: 'meeting',
      targetId: MEETING_ID,
      partyId: PARTY_ID,
      body: `  Hỏi báo giá \uD800 ${'x'.repeat(MEETING_BRIEF_DRAFT_MAX)}  `,
      basedOn: null,
    });
    expect(out.draft.body.startsWith('Hỏi báo giá \uFFFD')).toBe(true);
    expect(Array.from(out.draft.body).length).toBe(MEETING_BRIEF_DRAFT_MAX);
  });

  it('evaluates meeting retention deterministically via ctx.now in briefDraftSave', async () => {
    const expired = createHarness(
      { meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-20' } },
      { now: new Date('2026-12-19T17:00:00.000Z') },
    );
    const err = await catchDomainError(() =>
      briefDraftSave.handler(expired.commandCtx, {
        targetKind: 'meeting',
        targetId: MEETING_ID,
        partyId: PARTY_ID,
        body: 'Bản nháp sau hạn lưu giữ',
      }),
    );
    expect(err).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(expired.events).toEqual(['read_meeting']);
  });
});

describe('briefDraftPutToNotes hardening (#10531)', () => {
  it('requires active readable calendar_connection for agenda targets', async () => {
    const revoked = createHarness({
      meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-25' },
      agendas: [{ id: AGENDA_ID, meeting_id: MEETING_ID, connection_status: 'revoked', read_events: true }],
      drafts: [
        {
          id: DRAFT_ID,
          party_id: PARTY_ID,
          target_kind: 'agenda',
          target_id: AGENDA_ID,
          body: 'Nháp từ lịch đã ngắt kết nối',
          updated_at: '2026-12-19T09:00:00.000Z',
        },
      ],
    });
    const errRevoked = await catchDomainError(() =>
      briefDraftPutToNotes.handler(revoked.commandCtx, {
        targetKind: 'agenda',
        targetId: AGENDA_ID,
        partyId: PARTY_ID,
        meetingId: MEETING_ID,
      }),
    );
    expect(errRevoked).toMatchObject({ code: 'BRIEF_DRAFT_TARGET_MISMATCH', status: 400 });
    expect(revoked.events).not.toContain('lock_meeting_for_update');

    const readDisabled = createHarness({
      meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-25' },
      agendas: [{ id: AGENDA_ID, meeting_id: MEETING_ID, connection_status: 'active', read_events: false }],
    });
    const errReadDisabled = await catchDomainError(() =>
      briefDraftPutToNotes.handler(readDisabled.commandCtx, {
        targetKind: 'agenda',
        targetId: AGENDA_ID,
        partyId: PARTY_ID,
        meetingId: MEETING_ID,
      }),
    );
    expect(errReadDisabled).toMatchObject({ code: 'BRIEF_DRAFT_TARGET_MISMATCH', status: 400 });
  });

  it('rejects non-recorder and expired meetings before FOR UPDATE, and never issues FOR SHARE', async () => {
    const nonRecorder = createHarness(
      { meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-25' } },
      { userId: OTHER_USER_ID },
    );
    const errForbidden = await catchDomainError(() =>
      briefDraftPutToNotes.handler(nonRecorder.commandCtx, {
        targetKind: 'meeting',
        targetId: MEETING_ID,
        partyId: PARTY_ID,
        meetingId: MEETING_ID,
      }),
    );
    expect(errForbidden).toMatchObject({ code: 'FORBIDDEN', status: 403 });
    expect(nonRecorder.events).toEqual(['read_meeting']);
    expect(nonRecorder.queries.some((q) => q.sql.toLowerCase().includes('for share'))).toBe(false);

    const expired = createHarness(
      { meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-20' } },
      { now: new Date('2026-12-19T17:00:00.000Z') },
    );
    const errExpired = await catchDomainError(() =>
      briefDraftPutToNotes.handler(expired.commandCtx, {
        targetKind: 'meeting',
        targetId: MEETING_ID,
        partyId: PARTY_ID,
        meetingId: MEETING_ID,
      }),
    );
    expect(errExpired).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(expired.events).toEqual(['read_meeting']);
  });

  it('throws MEETING_NOT_FOUND (404) if the locked meeting vanished before FOR UPDATE completes', async () => {
    const h = createHarness({
      meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-25' },
      lockedMeeting: null,
      drafts: [
        {
          id: DRAFT_ID,
          party_id: PARTY_ID,
          target_kind: 'meeting',
          target_id: MEETING_ID,
          body: 'Nội dung bản nháp',
          updated_at: '2026-12-19T09:00:00.000Z',
        },
      ],
    });

    const err = await catchDomainError(() =>
      briefDraftPutToNotes.handler(h.commandCtx, {
        targetKind: 'meeting',
        targetId: MEETING_ID,
        partyId: PARTY_ID,
        meetingId: MEETING_ID,
      }),
    );
    expect(err).toMatchObject({ code: 'MEETING_NOT_FOUND', status: 404 });
    expect(h.events).toEqual(['read_meeting', 'lock_meeting_for_update']);
  });

  it('blocks copying drafts of PDPL-erased parties (erased_at IS NOT NULL) into shared meeting notes', async () => {
    const h = createHarness({
      meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-25' },
      parties: [{ id: ERASED_PARTY_ID, erased_at: '2026-12-18T00:00:00.000Z' }],
      drafts: [
        {
          id: DRAFT_ID,
          party_id: ERASED_PARTY_ID,
          target_kind: 'meeting',
          target_id: MEETING_ID,
          body: 'Thông tin khách đã yêu cầu xóa',
          updated_at: '2026-12-19T09:00:00.000Z',
        },
      ],
    });

    const err = await catchDomainError(() =>
      briefDraftPutToNotes.handler(h.commandCtx, {
        targetKind: 'meeting',
        targetId: MEETING_ID,
        partyId: ERASED_PARTY_ID,
        meetingId: MEETING_ID,
      }),
    );
    expect(err).toMatchObject({ code: 'BRIEF_DRAFT_NOT_FOUND', status: 404 });
    expect(h.events).not.toContain('upsert_meeting_note');
  });

  it('skips DB write when plan.alreadyPresent is true so meeting_note.updated_at is not bumped', async () => {
    const existingBody = '  Ghi chú sẵn có\n\nHỏi Hoa Mai về hợp đồng  ';
    const h = createHarness({
      meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-25' },
      drafts: [
        {
          id: DRAFT_ID,
          party_id: PARTY_ID,
          target_kind: 'meeting',
          target_id: MEETING_ID,
          body: 'Hỏi Hoa Mai về hợp đồng',
          updated_at: '2026-12-19T09:00:00.000Z',
        },
      ],
      meetingNote: { body: existingBody },
    });

    const out = await briefDraftPutToNotes.handler(h.commandCtx, {
      targetKind: 'meeting',
      targetId: MEETING_ID,
      partyId: PARTY_ID,
      meetingId: MEETING_ID,
    });
    expect(out).toEqual({
      meetingId: MEETING_ID,
      partyId: PARTY_ID,
      length: existingBody.length,
      truncated: false,
    });
    expect(h.events).not.toContain('upsert_meeting_note');
    expect(h.audit).toHaveBeenCalledWith(
      expect.objectContaining({ meetingId: MEETING_ID, partyId: PARTY_ID, length: existingBody.length, alreadyPresent: true }),
    );
  });

  it('appends new draft body to meeting_note and refuses blank stored drafts with INVALID (422)', async () => {
    const appendHarness = createHarness({
      meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-25' },
      drafts: [
        {
          id: DRAFT_ID,
          party_id: PARTY_ID,
          target_kind: 'meeting',
          target_id: MEETING_ID,
          body: 'Bản nháp mới',
          updated_at: '2026-12-19T09:00:00.000Z',
        },
      ],
      meetingNote: { body: 'Ghi chú ban đầu' },
    });

    const out = await briefDraftPutToNotes.handler(appendHarness.commandCtx, {
      targetKind: 'meeting',
      targetId: MEETING_ID,
      partyId: PARTY_ID,
      meetingId: MEETING_ID,
    });
    expect(out).toEqual({
      meetingId: MEETING_ID,
      partyId: PARTY_ID,
      length: 'Ghi chú ban đầu\n\nBản nháp mới'.length,
      truncated: false,
    });
    expect(appendHarness.events).toContain('upsert_meeting_note');
    expect(appendHarness.state.meetingNote?.body).toBe('Ghi chú ban đầu\n\nBản nháp mới');

    const blankDraftHarness = createHarness({
      meeting: { id: MEETING_ID, recorder_user_id: RECORDER_ID, text_day: '2026-12-25' },
      drafts: [
        {
          id: DRAFT_ID,
          party_id: PARTY_ID,
          target_kind: 'meeting',
          target_id: MEETING_ID,
          body: '   \n\t  ',
          updated_at: '2026-12-19T09:00:00.000Z',
        },
      ],
      meetingNote: null,
    });
    const errBlank = await catchDomainError(() =>
      briefDraftPutToNotes.handler(blankDraftHarness.commandCtx, {
        targetKind: 'meeting',
        targetId: MEETING_ID,
        partyId: PARTY_ID,
        meetingId: MEETING_ID,
      }),
    );
    expect(errBlank).toMatchObject({ code: 'INVALID', status: 422 });
    expect(blankDraftHarness.events).not.toContain('upsert_meeting_note');
  });
});
