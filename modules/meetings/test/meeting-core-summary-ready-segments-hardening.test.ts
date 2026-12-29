// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/meeting-core.ts, modules/meetings/src/summary-ready.ts,
// and modules/meetings/src/minutes-segments.ts (#11425):
//   1. meeting-core.ts: UUID normalization (recorder + readers), mixed-case dedupe & self-reader removal,
//      single batched multi-row meeting_reader insert with ON CONFLICT DO NOTHING, and strict Date / lengthSeconds / UUID bounds.
//   2. summary-ready.ts: case-insensitive recorder check, canonical lowercase event/audit UUIDs, clean 404 NOT_FOUND on missing meeting row,
//      safeParse on outbox payload, safe missing-tenant handling, NFC/BiDi/surrogate-safe org display name clamping, trimmed/control-safe
//      email validation, and zSummaryReadyMail.safeParse guard before createMailMessage with zero draft/title/email leakage.
//   3. minutes-segments.ts: zero-import invariant, runtime shape guards on result/items, invisible-only blank filtering while preserving
//      exact text and decision:${index} slots, and blank/invisible item.id guard + case-insensitive item:<id> deduplication.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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
import { SUMMARY_READY_EVENT, zSummaryReadyMail } from '@ludy/kernel-contract';
import { DomainError, type CommandContext } from '@ludy/kernel-runtime';
import { createMeetingRow, normalizeMeetingReaderIds, type NewMeeting } from '../src/meeting-core.ts';
import { sourceSegments } from '../src/minutes-segments.ts';
import {
  sanitizeSummaryReadyEmail,
  sanitizeSummaryReadyOrgName,
  summaryReady,
  summaryReadyNotice,
} from '../src/summary-ready.ts';

const ORG_ID = '00000000-0000-7000-8000-0000000000aa';
const RECORDER_UPPER = '00000000-0000-7000-8000-0000000001AA';
const RECORDER_LOWER = RECORDER_UPPER.toLowerCase();
const READER_A_UPPER = '00000000-0000-7000-8000-0000000002AA';
const READER_A_LOWER = READER_A_UPPER.toLowerCase();
const READER_B_UPPER = '00000000-0000-7000-8000-0000000002BB';
const READER_B_LOWER = READER_B_UPPER.toLowerCase();
const OTHER_USER = '00000000-0000-7000-8000-0000000003cc';
const MEETING_UPPER = '00000000-0000-7000-8000-0000000004AA';
const MEETING_LOWER = MEETING_UPPER.toLowerCase();
const RUN_UPPER = '00000000-0000-7000-8000-0000000005AA';
const RUN_LOWER = RUN_UPPER.toLowerCase();
const EVENT_UPPER = '00000000-0000-7000-8000-0000000006AA';
const EVENT_LOWER = EVENT_UPPER.toLowerCase();
const NOTIF_ID = '00000000-0000-7000-8000-000000000701';
const ITEM_A_UPPER = '0198A0B4-3C5D-7E6F-8A9B-0C1D2E3F4A5B';
const ITEM_A_LOWER = ITEM_A_UPPER.toLowerCase();
const ITEM_B_LOWER = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c';

const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const UNSAFE_ORG_RE = /[\p{Cc}\p{Cf}\u034f\u115f\u1160\u180e\u2800\u3164\uffa0\ufff9-\ufffb\u{e0000}-\u{e007f}]/u;

interface MockDbState {
  consentPolicy?: 'standard' | 'strict';
  retentionSettings?: {
    meeting_audio_retention_days: number;
    meeting_video_retention_days: number;
    meeting_text_retention_days: number;
  };
  validMemberIds?: string[];
  openMeetingRow?: { id: string; recorder_user_id: string; text_day: string | null } | null;
  meetingLanguageRow?: { language: 'vi' | 'en' } | null;
  outboxRow?: { id: string; type: string; payload: unknown; actor_type: string; actor_id: string | null } | null;
  notifyUsers?: string[];
  notifyInserted?: boolean;
  tenantRow?: { slug: string; name: string } | null;
  memberEmail?: string | null;
}

function extractInsertColumn(compiled: CompiledQuery, columnName: string): unknown {
  const match = /\(([^)]+)\)\s+values\s+\(([^)]+)\)/i.exec(compiled.sql);
  if (!match) return undefined;
  const cols = (match[1] ?? '').split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
  const vals = (match[2] ?? '').split(',').map((v) => v.trim());
  const idx = cols.indexOf(columnName);
  if (idx === -1) return undefined;
  const placeholder = /^\$(\d+)$/.exec(vals[idx] ?? '');
  if (!placeholder) return undefined;
  return compiled.parameters[Number(placeholder[1]) - 1];
}

function createHarness(
  state: MockDbState = {},
  opts: {
    actor?: CommandContext['actor'];
    now?: Date;
    orgId?: string;
  } = {},
) {
  const queries: CompiledQuery[] = [];
  const audits: Array<Record<string, unknown>> = [];
  const emitted: Array<{ type: string; payload: unknown }> = [];
  const mailInserts: Array<{ to: unknown; subject: unknown; payload: Record<string, unknown> | null }> = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        await Promise.resolve();
        queries.push(compiled);
        const lower = compiled.sql.toLowerCase();

        if (lower.includes('select "meeting_consent_policy" from "ludy_kernel"."tenant"')) {
          return { rows: [{ meeting_consent_policy: state.consentPolicy ?? 'standard' }] as R[] };
        }

        if (lower.includes('select "meeting_audio_retention_days"')) {
          return {
            rows: [
              state.retentionSettings ?? {
                meeting_audio_retention_days: 30,
                meeting_video_retention_days: 7,
                meeting_text_retention_days: 365,
              },
            ] as R[],
          };
        }

        if (lower.includes('select "user_id" from "ludy_kernel"."tenant_member"')) {
          const valid = state.validMemberIds ?? [READER_A_LOWER, READER_B_LOWER];
          return { rows: valid.map((user_id) => ({ user_id })) as R[] };
        }

        if (lower.includes('insert into "ludy_meetings"."meeting"')) {
          return { rows: [] as R[] };
        }

        if (lower.includes('insert into "ludy_meetings"."meeting_reader"')) {
          return { rows: [] as R[] };
        }

        if (lower.includes('select "id", "recorder_user_id"') && lower.includes('from "ludy_meetings"."meeting"')) {
          const row =
            state.openMeetingRow === undefined
              ? { id: MEETING_LOWER, recorder_user_id: RECORDER_LOWER, text_day: '2027-12-20' }
              : state.openMeetingRow;
          return { rows: (row ? [row] : []) as R[] };
        }

        if (lower.includes('select "language" from "ludy_meetings"."meeting"')) {
          const row = state.meetingLanguageRow === undefined ? { language: 'vi' as const } : state.meetingLanguageRow;
          return { rows: (row ? [row] : []) as R[] };
        }

        if (lower.includes('from "ludy_kernel"."outbox_event"')) {
          const row = state.outboxRow === undefined ? null : state.outboxRow;
          return { rows: (row ? [row] : []) as R[] };
        }

        if (lower.includes('end as entity') && lower.includes('from ludy_kernel.tenant_member')) {
          return { rows: [{ entity: null }] as R[] };
        }

        if (lower.includes('from ludy_kernel.tenant_member') && lower.includes('notification_mute')) {
          const users = state.notifyUsers ?? [RECORDER_LOWER];
          return { rows: users.map((user_id) => ({ user_id })) as R[] };
        }

        if (lower.includes('insert into "ludy_kernel"."notification"')) {
          return { rows: (state.notifyInserted !== false ? [{ id: NOTIF_ID }] : []) as R[] };
        }

        if (lower.includes('delete from ludy_kernel.notification')) {
          return { rows: [] as R[] };
        }

        if (lower.includes('select "slug", "name" from "ludy_kernel"."tenant"')) {
          const row =
            state.tenantRow === undefined ? { slug: 'acme-vn', name: 'Công ty Acme' } : state.tenantRow;
          return { rows: (row ? [row] : []) as R[] };
        }

        if (lower.includes('ludy_kernel.member_emails')) {
          const email = state.memberEmail === undefined ? 'recorder@acme.test' : state.memberEmail;
          return { rows: (email === null ? [] : [{ email }]) as R[] };
        }

        if (lower.includes('ludy_kernel.mail_address_hash')) {
          const addrs = Array.isArray(compiled.parameters[0]) ? (compiled.parameters[0] as string[]) : [];
          return { rows: addrs.map((email) => ({ email, hash: `hash:${email}` })) as R[] };
        }

        if (lower.includes('from "ludy_kernel"."mail_suppression"')) {
          return { rows: [] as R[] };
        }

        if (lower.includes('insert into "ludy_kernel"."mail_message"')) {
          const rawPayload = extractInsertColumn(compiled, 'payload');
          mailInserts.push({
            to: extractInsertColumn(compiled, 'to_address'),
            subject: extractInsertColumn(compiled, 'subject'),
            payload: typeof rawPayload === 'string' ? (JSON.parse(rawPayload) as Record<string, unknown>) : null,
          });
          return { rows: [] as R[] };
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

  const ctx = {
    orgId: opts.orgId ?? ORG_ID,
    actor: opts.actor ?? { type: 'user' as const, userId: RECORDER_LOWER, aal: 'aal1' as const },
    role: 'member' as const,
    trx: db as unknown as Transaction<Database>,
    now: opts.now ?? new Date('2026-12-21T10:00:00.000Z'),
    installed: () => false,
    audit: (detail: Record<string, unknown>) => {
      audits.push(detail);
    },
    emit: async (type: string, payload: unknown) => {
      emitted.push({ type, payload });
    },
    query: async () => ({ status: 'not_installed' as const }),
    run: async () => undefined,
  } as unknown as CommandContext;

  return {
    ctx,
    queries,
    audits,
    emitted,
    mailInserts,
    get maxInFlight() {
      return maxInFlight;
    },
  };
}

function baseNewMeeting(overrides: Partial<NewMeeting> = {}): NewMeeting {
  return {
    userId: RECORDER_LOWER,
    title: 'Weekly sync',
    language: 'vi',
    visibility: 'attendees',
    startedAt: new Date('2026-12-21T09:00:00.000Z'),
    retentionFrom: new Date('2026-12-21T10:00:00.000Z'),
    lengthSeconds: 1800,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: 'general',
    consentMethod: 'told_at_start',
    consentNoticeVersion: '1.0',
    readerUserIds: undefined,
    extensionTokenId: null,
    ...overrides,
  };
}

describe('meeting-core.ts hardening (#11425)', () => {
  it('normalizes mixed-case/whitespace UUIDs, strips uppercase self-reader, deduplicates readers, and batches meeting_reader inserts into one query', async () => {
    const h = createHarness({ validMemberIds: [READER_A_LOWER, READER_B_LOWER] });
    const meetingId = await createMeetingRow(
      h.ctx,
      baseNewMeeting({
        userId: `  ${RECORDER_UPPER}  `,
        readerUserIds: [
          ` ${RECORDER_LOWER} `,
          RECORDER_UPPER,
          READER_A_UPPER,
          `  ${READER_A_LOWER}  `,
          ` ${READER_B_UPPER} `,
          READER_B_LOWER,
        ],
      }),
    );

    expect(meetingId).toMatch(/^[0-9a-f-]{36}$/);
    expect(h.maxInFlight).toBe(1);

    const meetingInsert = h.queries.find((q) => q.sql.toLowerCase().includes('insert into "ludy_meetings"."meeting"'));
    expect(meetingInsert).toBeDefined();
    expect(extractInsertColumn(meetingInsert!, 'recorder_user_id')).toBe(RECORDER_LOWER);
    expect(extractInsertColumn(meetingInsert!, 'consent_confirmed_by')).toBe(RECORDER_LOWER);

    const memberSelect = h.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_kernel"."tenant_member"'));
    expect(memberSelect).toBeDefined();
    expect(memberSelect!.parameters).toContain(READER_A_LOWER);
    expect(memberSelect!.parameters).toContain(READER_B_LOWER);
    expect(memberSelect!.parameters).not.toContain(RECORDER_LOWER);
    expect(memberSelect!.parameters).not.toContain(RECORDER_UPPER);

    const readerInserts = h.queries.filter((q) =>
      q.sql.toLowerCase().includes('insert into "ludy_meetings"."meeting_reader"'),
    );
    expect(readerInserts).toHaveLength(1);
    const sqlLower = readerInserts[0]!.sql.toLowerCase();
    expect(sqlLower).toContain('on conflict ("org_id", "meeting_id", "user_id") do nothing');
    expect(readerInserts[0]!.parameters.filter((p) => p === READER_A_LOWER)).toHaveLength(1);
    expect(readerInserts[0]!.parameters.filter((p) => p === READER_B_LOWER)).toHaveLength(1);
    expect(readerInserts[0]!.parameters).not.toContain(RECORDER_LOWER);
  });

  it('skips member validation and meeting_reader insert when readerUserIds only contains the recorder in uppercase', async () => {
    const h = createHarness();
    await createMeetingRow(
      h.ctx,
      baseNewMeeting({
        userId: RECORDER_LOWER,
        readerUserIds: [RECORDER_UPPER, `  ${RECORDER_LOWER}  `],
      }),
    );

    expect(h.queries.filter((q) => q.sql.toLowerCase().includes('tenant_member'))).toHaveLength(0);
    expect(h.queries.filter((q) => q.sql.toLowerCase().includes('meeting_reader'))).toHaveLength(0);
  });

  it('rejects non-member readers with INVALID_READER (400) without inserting meeting_reader rows', async () => {
    const h = createHarness({ validMemberIds: [READER_A_LOWER] });
    await expect(
      createMeetingRow(
        h.ctx,
        baseNewMeeting({
          readerUserIds: [READER_A_UPPER, READER_B_UPPER],
        }),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_READER', status: 400 });

    expect(h.queries.filter((q) => q.sql.toLowerCase().includes('meeting_reader'))).toHaveLength(0);
  });

  it('validates startedAt, retentionFrom, lengthSeconds, and UUIDs with DomainError(INVALID, 400)', async () => {
    const h = createHarness();
    const invalidCases: Array<Partial<NewMeeting>> = [
      { startedAt: new Date('invalid') },
      { startedAt: '2026-12-21T09:00:00.000Z' as unknown as Date },
      { startedAt: new Date('10000-01-01T00:00:00.000Z') },
      { retentionFrom: new Date(Number.NaN) },
      { retentionFrom: null as unknown as Date },
      { retentionFrom: new Date('9999-12-31T20:00:00.000Z') },
      { lengthSeconds: -1 },
      { lengthSeconds: 12.5 },
      { lengthSeconds: Number.NaN },
      { lengthSeconds: Number.POSITIVE_INFINITY },
      { lengthSeconds: 2_147_483_648 },
      { userId: 'not-a-uuid' },
      { readerUserIds: ['not-a-uuid'] },
    ];

    for (const overrides of invalidCases) {
      let caught: unknown = null;
      try {
        await createMeetingRow(h.ctx, baseNewMeeting(overrides));
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect(caught).toMatchObject({ code: 'INVALID', status: 400 });
    }
    // Fail-fast before touching DB.
    expect(h.queries).toHaveLength(0);

    // Boundary valid values pass cleanly.
    const validHarness = createHarness();
    await expect(
      createMeetingRow(validHarness.ctx, baseNewMeeting({ lengthSeconds: null })),
    ).resolves.toMatch(/^[0-9a-f-]{36}$/);
    await expect(
      createMeetingRow(validHarness.ctx, baseNewMeeting({ lengthSeconds: 0 })),
    ).resolves.toMatch(/^[0-9a-f-]{36}$/);
    expect(normalizeMeetingReaderIds(RECORDER_UPPER, [RECORDER_LOWER, READER_A_UPPER, READER_A_LOWER])).toEqual([
      READER_A_LOWER,
    ]);
  });
});

describe('summary-ready.ts hardening (#11425)', () => {
  it('matches recorder case-insensitively and emits/audits canonical lowercase UUIDs in summaryReady', async () => {
    const h = createHarness(
      {
        openMeetingRow: { id: MEETING_LOWER, recorder_user_id: RECORDER_UPPER, text_day: '2027-12-20' },
        meetingLanguageRow: { language: 'en' },
      },
      { actor: { type: 'user', userId: ` ${RECORDER_LOWER} `, aal: 'aal1' } },
    );

    const out = await summaryReady.handler(h.ctx, { meetingId: MEETING_UPPER, runId: RUN_UPPER });
    expect(out).toEqual({ queued: true });
    expect(h.maxInFlight).toBe(1);
    expect(h.emitted).toEqual([
      {
        type: SUMMARY_READY_EVENT,
        payload: {
          meetingId: MEETING_LOWER,
          runId: RUN_LOWER,
          recorderUserId: RECORDER_LOWER,
          language: 'en',
        },
      },
    ]);
    expect(h.audits).toEqual([{ meetingId: MEETING_LOWER, runId: RUN_LOWER }]);
    expect(summaryReady.target?.({ meetingId: MEETING_UPPER, runId: RUN_UPPER })).toEqual({
      type: 'meetings.meeting',
      id: MEETING_LOWER,
    });
  });

  it('refuses a non-recorder with FORBIDDEN (403) and throws clean NOT_FOUND (404) if meeting language row disappeared', async () => {
    const forbidden = createHarness(
      { openMeetingRow: { id: MEETING_LOWER, recorder_user_id: RECORDER_UPPER, text_day: '2027-12-20' } },
      { actor: { type: 'user', userId: OTHER_USER, aal: 'aal1' } },
    );
    await expect(summaryReady.handler(forbidden.ctx, { meetingId: MEETING_LOWER, runId: RUN_LOWER })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      status: 403,
    });

    const missing = createHarness(
      {
        openMeetingRow: { id: MEETING_LOWER, recorder_user_id: RECORDER_LOWER, text_day: '2027-12-20' },
        meetingLanguageRow: null,
      },
      { actor: { type: 'user', userId: RECORDER_UPPER, aal: 'aal1' } },
    );
    let err: unknown = null;
    try {
      await summaryReady.handler(missing.ctx, { meetingId: MEETING_LOWER, runId: RUN_LOWER });
    } catch (caught) {
      err = caught;
    }
    expect(err).toBeInstanceOf(DomainError);
    expect(err).toMatchObject({ code: 'NOT_FOUND', status: 404 });
    expect(missing.emitted).toHaveLength(0);
  });

  it('returns { notified: false, mailed: false } without throwing when outbox payload is malformed', async () => {
    const malformedPayloads: unknown[] = [
      null,
      'not-an-object',
      { meetingId: MEETING_LOWER, runId: RUN_LOWER, recorderUserId: RECORDER_LOWER, language: 'fr' },
      { meetingId: 'bad-uuid', runId: RUN_LOWER, recorderUserId: RECORDER_LOWER, language: 'vi' },
      { meetingId: MEETING_LOWER, runId: RUN_LOWER, recorderUserId: RECORDER_LOWER, language: 'vi', title: 'Leaked' },
    ];

    for (const payload of malformedPayloads) {
      const h = createHarness(
        {
          outboxRow: {
            id: EVENT_LOWER,
            type: SUMMARY_READY_EVENT,
            payload,
            actor_type: 'user',
            actor_id: RECORDER_LOWER,
          },
        },
        { actor: { type: 'system', component: 'worker' } },
      );
      await expect(summaryReadyNotice.handler(h.ctx, { eventId: EVENT_UPPER })).resolves.toEqual({
        notified: false,
        mailed: false,
      });
      expect(h.mailInserts).toHaveLength(0);
      expect(h.audits).toHaveLength(0);
    }
  });

  it('returns { notified: true, mailed: false } with audit row when tenant is missing', async () => {
    const h = createHarness(
      {
        outboxRow: {
          id: EVENT_LOWER,
          type: SUMMARY_READY_EVENT,
          payload: { meetingId: MEETING_UPPER, runId: RUN_UPPER, recorderUserId: RECORDER_UPPER, language: 'vi' },
          actor_type: 'user',
          actor_id: RECORDER_LOWER,
        },
        tenantRow: null,
      },
      { actor: { type: 'system', component: 'worker' } },
    );

    const out = await summaryReadyNotice.handler(h.ctx, { eventId: EVENT_UPPER });
    expect(out).toEqual({ notified: true, mailed: false });
    expect(h.mailInserts).toHaveLength(0);
    expect(h.audits).toEqual([{ meetingId: MEETING_LOWER, runId: RUN_LOWER, mailed: false }]);
  });

  it('sanitizes NFD, BiDi, controls, invisible fillers, and astral surrogate clamping on org display name and trims valid email', async () => {
    const nfdWithJunk = `Co\u0302ng\u200b ty\u202e \u034f\u3164\uffa0\ud800\x00\u{e0001}A\n${'x'.repeat(190)}🚀`;
    const sanitized = sanitizeSummaryReadyOrgName(nfdWithJunk, 'acme-vn');
    expect(sanitized.startsWith('Công ty A ')).toBe(true);
    expect(sanitized.length).toBeLessThanOrEqual(200);
    expect(LONE_SURROGATE_RE.test(sanitized)).toBe(false);
    expect(UNSAFE_ORG_RE.test(sanitized)).toBe(false);

    // Exact boundary: 199 ASCII chars + 1 astral emoji (UTF-16 length 2) must clamp to 199 without splitting surrogate pair.
    const boundary = sanitizeSummaryReadyOrgName(`${'a'.repeat(199)}🚀`, 'acme-vn');
    expect(boundary).toBe('a'.repeat(199));
    expect(LONE_SURROGATE_RE.test(boundary)).toBe(false);

    // Invisible-only org name falls back to slug.
    expect(sanitizeSummaryReadyOrgName(' \u200b\u202e\u3164\ud800\u{e0020} ', 'acme-vn')).toBe('acme-vn');

    const h = createHarness(
      {
        outboxRow: {
          id: EVENT_LOWER,
          type: SUMMARY_READY_EVENT,
          payload: { meetingId: MEETING_UPPER, runId: RUN_UPPER, recorderUserId: RECORDER_UPPER, language: 'vi' },
          actor_type: 'user',
          actor_id: RECORDER_LOWER,
        },
        tenantRow: { slug: 'acme-vn', name: nfdWithJunk },
        memberEmail: '  Recorder@Acme.TEST  ',
      },
      { actor: { type: 'system', component: 'worker' } },
    );

    const out = await summaryReadyNotice.handler(h.ctx, { eventId: EVENT_UPPER });
    expect(out).toEqual({ notified: true, mailed: true });
    expect(h.maxInFlight).toBe(1);
    expect(h.mailInserts).toHaveLength(1);
    expect(h.mailInserts[0]!.to).toBe('recorder@acme.test');
    const payload = h.mailInserts[0]!.payload;
    expect(payload).not.toBeNull();
    expect(zSummaryReadyMail.safeParse(payload).success).toBe(true);
    expect(Object.keys(payload!).sort()).toEqual(['lang', 'org', 'path', 'recipientUserId', 'runId']);
    expect(payload!.runId).toBe(RUN_LOWER);
    expect(payload!.recipientUserId).toBe(RECORDER_LOWER);
    expect(payload!.path).toBe(`/acme-vn/meetings/${MEETING_LOWER}`);
    expect(LONE_SURROGATE_RE.test(String(payload!.org))).toBe(false);
    expect(UNSAFE_ORG_RE.test(String(payload!.org))).toBe(false);
    // Audit row carries only ids and mailed flag (never email or org name).
    expect(h.audits).toEqual([{ meetingId: MEETING_LOWER, runId: RUN_LOWER, mailed: true }]);
    expect(JSON.stringify(h.audits)).not.toContain('recorder@acme.test');
  });

  it('skips mail safely on empty, whitespace, control-char, or invalid emails and malformed org slugs without rolling back notice', async () => {
    const badEmails: Array<string | null> = [
      null,
      '',
      '   ',
      'recorder@acme.test\r\nBcc:evil@x.test',
      'recorder@acme.test\n',
      'recorder\x00@acme.test',
      'recorder\u200b@acme.test',
      'a@acme.test,b@acme.test',
      'not-an-email',
    ];

    for (const email of badEmails) {
      expect(sanitizeSummaryReadyEmail(email)).toBeNull();
      const h = createHarness(
        {
          outboxRow: {
            id: EVENT_LOWER,
            type: SUMMARY_READY_EVENT,
            payload: { meetingId: MEETING_LOWER, runId: RUN_LOWER, recorderUserId: RECORDER_LOWER, language: 'en' },
            actor_type: 'user',
            actor_id: RECORDER_LOWER,
          },
          tenantRow: { slug: 'acme-vn', name: 'Acme' },
          memberEmail: email,
        },
        { actor: { type: 'system', component: 'worker' } },
      );
      await expect(summaryReadyNotice.handler(h.ctx, { eventId: EVENT_LOWER })).resolves.toEqual({
        notified: true,
        mailed: false,
      });
      expect(h.mailInserts).toHaveLength(0);
      expect(h.audits).toEqual([{ meetingId: MEETING_LOWER, runId: RUN_LOWER, mailed: false }]);
    }

    // Malformed org slug fails zSummaryReadyMail.safeParse cleanly without calling createMailMessage.
    const badSlugHarness = createHarness(
      {
        outboxRow: {
          id: EVENT_LOWER,
          type: SUMMARY_READY_EVENT,
          payload: { meetingId: MEETING_LOWER, runId: RUN_LOWER, recorderUserId: RECORDER_LOWER, language: 'vi' },
          actor_type: 'user',
          actor_id: RECORDER_LOWER,
        },
        tenantRow: { slug: '../evil', name: 'Acme' },
        memberEmail: 'recorder@acme.test',
      },
      { actor: { type: 'system', component: 'worker' } },
    );
    await expect(summaryReadyNotice.handler(badSlugHarness.ctx, { eventId: EVENT_LOWER })).resolves.toEqual({
      notified: true,
      mailed: false,
    });
    expect(badSlugHarness.mailInserts).toHaveLength(0);
    expect(badSlugHarness.audits).toEqual([{ meetingId: MEETING_LOWER, runId: RUN_LOWER, mailed: false }]);
  });
});

describe('minutes-segments.ts hardening (#11425)', () => {
  it('keeps ZERO imports in modules/meetings/src/minutes-segments.ts (translation-isolation invariant)', () => {
    const sourcePath = fileURLToPath(new URL('../src/minutes-segments.ts', import.meta.url));
    const source = readFileSync(sourcePath, 'utf8');
    expect(source).not.toMatch(/^\s*import\b/m);
    expect(source).not.toMatch(/\brequire\s*\(/);
  });

  it('guards non-object/array result and non-array/malformed items safely', () => {
    expect(sourceSegments([] as unknown as { summary?: string }, null as unknown as [])).toEqual([]);
    expect(sourceSegments('bad' as unknown as { summary?: string }, 'bad' as unknown as [])).toEqual([]);
    expect(
      sourceSegments(
        { summary: 'Keep summary', decisions: ['First'] },
        [
          null,
          undefined,
          'str',
          123,
          [],
          { id: 123, title: 'Bad id' },
          { id: ITEM_A_LOWER, title: 456 },
          { id: ITEM_A_LOWER, title: 'Valid item' },
        ] as unknown as Array<{ id: string; title: string }>,
      ),
    ).toEqual([
      { key: 'summary', text: 'Keep summary' },
      { key: 'decision:0', text: 'First' },
      { key: `item:${ITEM_A_LOWER}`, text: 'Valid item' },
    ]);
  });

  it('skips invisible-only summary, decisions, and item titles while preserving original text and decision:${index} slots', () => {
    const invisibleSamples = [
      '\x00\x07\x1b',
      '\u200b\u200c\u200d\ufeff\u202e',
      '\ud800',
      '\udc00',
      '\u034f',
      '\u115f\u1160',
      '\u180e',
      '\u3164\uffa0',
      '\ufff9\ufffa\ufffb',
      '\u{e0001}\u{e007f}',
      ' \t\r\n ',
    ];

    for (const sample of invisibleSamples) {
      expect(sourceSegments({ summary: sample, decisions: [sample] }, [{ id: ITEM_A_LOWER, title: sample }])).toEqual([]);
    }

    expect(
      sourceSegments(
        {
          // Join with spaces so lone high/low surrogates stay unpaired instead of forming U+10000.
          summary: invisibleSamples.join(' '),
          decisions: [
            'Decision zero',
            '\u200b\u034f\u3164',
            '\ud800\u{e0020}',
            '  Decision three with padding  ',
            '\ufff9\ufffa\ufffb\u180e\u115f\u1160\uffa0',
            '🚀 Launch Q1',
          ],
        },
        [
          { id: ITEM_A_LOWER, title: '\u200b\u202e\ud800' },
          { id: ITEM_B_LOWER, title: '  Keep exact title  ' },
        ],
      ),
    ).toEqual([
      { key: 'decision:0', text: 'Decision zero' },
      { key: 'decision:3', text: '  Decision three with padding  ' },
      { key: 'decision:5', text: '🚀 Launch Q1' },
      { key: `item:${ITEM_B_LOWER}`, text: '  Keep exact title  ' },
    ]);
  });

  it('skips blank/invisible item.id and deduplicates item:<id> keys case-insensitively keeping first valid occurrence', () => {
    const segments = sourceSegments(null, [
      { id: '', title: 'Blank id' },
      { id: '   ', title: 'Whitespace id' },
      { id: '\u200b\u034f\u3164\ud800', title: 'Invisible id' },
      { id: `${ITEM_A_LOWER}\u200b`, title: 'Control/invisible tainted id' },
      // Blank title on first occurrence must not shadow the valid entry with the same id.
      { id: ITEM_A_LOWER, title: '  \u200b  ' },
      { id: `  ${ITEM_A_UPPER}  `, title: 'First valid occurrence' },
      { id: ITEM_A_LOWER, title: 'Duplicate lowercase collision' },
      { id: ITEM_A_UPPER, title: 'Duplicate uppercase collision' },
      { id: ITEM_B_LOWER, title: 'Distinct item' },
    ]);

    expect(segments).toEqual([
      { key: `item:${ITEM_A_LOWER}`, text: 'First valid occurrence' },
      { key: `item:${ITEM_B_LOWER}`, text: 'Distinct item' },
    ]);
  });
});
