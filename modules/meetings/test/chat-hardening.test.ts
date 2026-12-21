// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/chat.ts (#10931):
//   1. Canonical lowercase UUID normalization closing CHAT_POST_BUSY and CHAT_ALREADY_POSTED case-bypass gaps
//   2. Org-scoped advisory lock in chatChannelSave/chatChannelRemove preventing CHAT_CHANNELS_MAX TOCTOU races
//   3. Bounded SQL reads (LIMIT 20 on chat_channel, DISTINCT ON summary in chatPreview, channel-scoped aggregate in chatPost)
//   4. Deterministic ctx.now clocks (24h cutoff, retention boundary in Vietnam timezone, channel timestamps)
//   5. MCP rejection on member-facing handlers, chatStatus ownership + retention + explicit filters,
//      chat_channel FOR SHARE lock order, RLS 403-vs-404 lockMeeting fallback, and Unicode NFC/bidi label hygiene
import {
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
import { CHAT_CHANNELS_MAX, CHAT_LABEL_MAX, CHAT_POSTS_PER_MEETING_PER_DAY } from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  CHAT_CHANNEL_LOCK_PREFIX,
  CHAT_POST_LOCK_PREFIX,
  buildChannelSummaryMap,
  chatChannelLockKey,
  chatChannelRemove,
  chatChannelSave,
  chatChannels,
  chatDelivery,
  chatPost,
  chatPostLockKey,
  chatPreview,
  chatQueued,
  chatRecord,
  chatReseal,
  chatStatus,
  chatTarget,
  clockNow,
  directUserOf,
  normalizeChannelLabel,
  normalizeUuid,
  previewLastOfState,
} from '../src/chat.ts';

const ORG_ID = '00000000-0000-7000-8000-00000000001a';
const RECORDER_ID = '00000000-0000-7000-8000-00000000011a';
const OTHER_USER_ID = '00000000-0000-7000-8000-00000000011b';
const MEETING_ID = '00000000-0000-7000-8000-00000000020a';
const CHANNEL_ID = '00000000-0000-7000-8000-00000000030a';
const CHANNEL_ID_UPPER = CHANNEL_ID.toUpperCase();
const POST_ID = '00000000-0000-7000-8000-00000000040a';
const RESULT_ID = '00000000-0000-7000-8000-00000000050a';
const ITEM_ID = '00000000-0000-7000-8000-00000000060a';

const FIXED_NOW = new Date('2026-12-21T04:00:00.000Z'); // 2026-12-21 11:00 Asia/Ho_Chi_Minh
const FIXED_RESULT_UPDATED = new Date('2026-12-21T03:00:00.000Z');

interface MockMeetingRow {
  id: string;
  recorder_user_id: string;
  text_day: string | null;
  title?: string;
  language?: string | null;
  started_at?: Date | null;
  created_at?: Date;
}

interface MockDbState {
  actor?: QueryContext['actor'];
  role?: 'owner' | 'admin' | 'member' | 'viewer';
  now?: Date;
  channels?: Array<{ id: string; kind: 'slack' | 'teams'; label: string; host: string; created_at: Date; created_by?: string }>;
  existingChannel?: { id: string; kind: 'slack' | 'teams'; created_by?: string } | null;
  channelCount?: number;
  deletedChannelId?: string | null;
  targetPutError?: Error;
  meetingRows?: Array<MockMeetingRow | null>;
  lockMeetingMissing?: boolean;
  publishedResult?: { id: string; summary: string; decisions: string[]; updated_at: Date; tainted: boolean } | null;
  actionItems?: Array<{ id: string; title: string; who_drafted: string | null; when_drafted: string | null; updated_at: Date; tainted: boolean }>;
  summaryRows?: Array<{ channel_id: string; state: string; created_at: Date; needs_tick: boolean }>;
  postsLast24hCount?: number;
  channelCounts?: { queued: number; reached: number };
  saverRole?: 'owner' | 'admin' | 'member' | 'viewer' | null;
  insertedPostId?: string;
  enqueueError?: Error;
  statusRow?: { state: string; code: string | null; http_status: number | null; created_at: Date } | null;
  deliveryRow?: {
    id: string;
    channel_id: string;
    kind: 'slack' | 'teams';
    status: 'queued' | 'sent' | 'failed' | 'ambiguous' | 'dropped';
    body: null;
    attempts: number;
  } | null;
  targetRow?: { key_id: string; envelope: Buffer } | null;
  systemBool?: boolean;
}

function defaultMeeting(overrides?: Partial<MockMeetingRow>): MockMeetingRow {
  return {
    id: MEETING_ID,
    recorder_user_id: RECORDER_ID,
    text_day: '2026-12-22',
    title: 'Weekly Sync',
    language: 'vi',
    started_at: FIXED_RESULT_UPDATED,
    created_at: FIXED_RESULT_UPDATED,
    ...overrides,
  };
}

function defaultResult() {
  return {
    id: RESULT_ID,
    summary: 'Approved Q1 roadmap.',
    decisions: ['Ship hardened chat module'],
    updated_at: FIXED_RESULT_UPDATED,
    tainted: false,
  };
}

function defaultActionItems() {
  return [
    {
      id: ITEM_ID,
      title: 'Publish release notes',
      who_drafted: 'An',
      when_drafted: '2026-12-25',
      updated_at: FIXED_RESULT_UPDATED,
      tainted: false,
    },
  ];
}

function createHarness(initial: MockDbState = {}) {
  const queries: CompiledQuery[] = [];
  const audits: Array<Record<string, unknown>> = [];
  let meetingReadIndex = 0;

  const nextMeetingRow = (): MockMeetingRow | null => {
    if (initial.meetingRows && initial.meetingRows.length > 0) {
      const idx = Math.min(meetingReadIndex, initial.meetingRows.length - 1);
      meetingReadIndex += 1;
      return initial.meetingRows[idx] ?? null;
    }
    return defaultMeeting();
  };

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      queries.push(compiled);
      const lower = compiled.sql.toLowerCase();

      if (lower.includes('pg_advisory_xact_lock')) {
        return { rows: [{ pg_advisory_xact_lock: '' }] as R[] };
      }

      if (lower.includes('ludy_meetings.chat_target_put')) {
        if (initial.targetPutError) throw initial.targetPutError;
        return { rows: [{ chat_target_put: '' }] as R[] };
      }

      if (lower.includes('ludy_meetings.chat_post_enqueue')) {
        if (initial.enqueueError) throw initial.enqueueError;
        return { rows: [{ chat_post_enqueue: '' }] as R[] };
      }

      if (lower.includes('ludy_meetings.chat_post_get')) {
        return { rows: (initial.deliveryRow ? [initial.deliveryRow] : []) as R[] };
      }

      if (lower.includes('ludy_meetings.chat_target_get')) {
        return { rows: (initial.targetRow ? [initial.targetRow] : []) as R[] };
      }

      if (
        lower.includes('ludy_meetings.chat_touch') ||
        lower.includes('ludy_meetings.chat_record') ||
        lower.includes('ludy_meetings.chat_target_reseal')
      ) {
        return { rows: [{ ok: initial.systemBool ?? true }] as R[] };
      }

      if (lower.includes('from "ludy_meetings"."meeting"')) {
        if (lower.includes('for no key update')) {
          if (initial.lockMeetingMissing) return { rows: [] as R[] };
          return { rows: [{ id: MEETING_ID }] as R[] };
        }
        if (lower.includes('text_retention_date::text')) {
          const m = nextMeetingRow();
          return { rows: (m ? [{ id: m.id, recorder_user_id: m.recorder_user_id, text_day: m.text_day }] : []) as R[] };
        }
        const m = defaultMeeting();
        const meta = initial.meetingRows?.[0] ?? m;
        return {
          rows: (meta
            ? [
                {
                  title: meta.title ?? 'Weekly Sync',
                  language: meta.language ?? 'vi',
                  started_at: meta.started_at ?? FIXED_RESULT_UPDATED,
                  created_at: meta.created_at ?? FIXED_RESULT_UPDATED,
                },
              ]
            : []) as R[],
        };
      }

      if (lower.includes('from "ludy_meetings"."meeting_result"')) {
        const res = initial.publishedResult === undefined ? defaultResult() : initial.publishedResult;
        return { rows: (res ? [res] : []) as R[] };
      }

      if (lower.includes('from "ludy_meetings"."action_item"')) {
        return { rows: (initial.actionItems ?? defaultActionItems()) as R[] };
      }

      if (lower.includes('delete from "ludy_meetings"."chat_channel"')) {
        return { rows: (initial.deletedChannelId ? [{ id: initial.deletedChannelId }] : []) as R[] };
      }

      if (lower.includes('insert into "ludy_meetings"."chat_channel"') || lower.includes('update "ludy_meetings"."chat_channel"')) {
        return { rows: [] as R[] };
      }

      if (lower.includes('from "ludy_meetings"."chat_channel"')) {
        if (lower.includes('count(*)')) {
          return { rows: [{ n: String(initial.channelCount ?? 0) }] as R[] };
        }
        if (lower.includes('for update') || lower.includes('for share')) {
          const ch = initial.existingChannel === undefined ? { id: CHANNEL_ID, kind: 'slack' as const, created_by: RECORDER_ID } : initial.existingChannel;
          return { rows: (ch ? [{ id: ch.id, kind: ch.kind, created_by: ch.created_by ?? RECORDER_ID }] : []) as R[] };
        }
        return { rows: (initial.channels ?? []) as R[] };
      }

      if (lower.includes('from "ludy_kernel"."tenant_member"')) {
        const role = initial.saverRole === undefined ? 'owner' : initial.saverRole;
        return { rows: (role ? [{ role }] : []) as R[] };
      }

      if (lower.includes('with latest as') && lower.includes('distinct on (channel_id)')) {
        return { rows: (initial.summaryRows ?? []) as R[] };
      }

      if (lower.includes('insert into "ludy_meetings"."chat_post"')) {
        return { rows: [{ id: initial.insertedPostId ?? POST_ID }] as R[] };
      }

      if (lower.includes('from "ludy_meetings"."chat_post"')) {
        if (lower.includes("filter (where state = 'queued')")) {
          const counts = initial.channelCounts ?? { queued: 0, reached: 0 };
          return { rows: [{ queued: String(counts.queued), reached: String(counts.reached) }] as R[] };
        }
        if (lower.includes('count(*)')) {
          return { rows: [{ n: String(initial.postsLast24hCount ?? 0) }] as R[] };
        }
        return { rows: (initial.statusRow ? [initial.statusRow] : []) as R[] };
      }

      return { rows: [] as R[] };
    },
    streamQuery: (() => {
      throw new Error('streamQuery not implemented');
    }) as DatabaseConnection['streamQuery'],
  };

  const driver: Driver = {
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

  const actor: QueryContext['actor'] = initial.actor ?? { type: 'user', userId: RECORDER_ID, aal: 'aal1' };
  const baseCtx: Record<string, unknown> = {
    orgId: ORG_ID,
    actor,
    role: initial.role ?? 'owner',
    now: initial.now ?? FIXED_NOW,
    trx: db as unknown as Transaction<Database>,
    audit: (detail: Record<string, unknown>) => {
      audits.push(detail);
    },
  };

  return {
    queries,
    audits,
    queryCtx: baseCtx as unknown as QueryContext,
    commandCtx: baseCtx as unknown as CommandContext,
  };
}

async function expectDomainError(fn: () => Promise<unknown>, code: string, status: number): Promise<DomainError> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    const domainError = error as DomainError;
    expect(domainError.code).toBe(code);
    expect(domainError.status).toBe(status);
    return domainError;
  }
  throw new Error(`Expected DomainError ${code} (${status}) to be thrown`);
}

function mcpActor(scopes: readonly string[]): QueryContext['actor'] {
  return {
    type: 'user',
    userId: RECORDER_ID,
    aal: 'aal1',
    mcp: { grantId: 'g1', clientId: 'c1', clientName: 'test-client', scopes: [...scopes] },
  };
}

function sampleSaveInput(overrides?: Partial<{ id: string; kind: 'slack' | 'teams'; label: string; host: string; keyId: string; envelope: string }>) {
  return {
    id: CHANNEL_ID,
    kind: 'slack' as const,
    label: '#ops-minutes',
    host: 'hooks.slack.com',
    keyId: 'k1',
    envelope: Buffer.from('sealed-webhook-bytes').toString('base64'),
    ...overrides,
  };
}

describe('chat.ts pure hardening helpers (#10931)', () => {
  it('clockNow returns valid ctx.now and falls back on missing, invalid, or out-of-range dates', () => {
    const h = createHarness({ now: FIXED_NOW });
    expect(clockNow(h.queryCtx).toISOString()).toBe(FIXED_NOW.toISOString());

    const missing = clockNow({ trx: h.queryCtx.trx, orgId: ORG_ID });
    expect(Number.isFinite(missing.getTime())).toBe(true);

    const invalid = clockNow({ trx: h.queryCtx.trx, orgId: ORG_ID, now: new Date('invalid') });
    expect(Number.isFinite(invalid.getTime())).toBe(true);

    const tooFar = clockNow({ trx: h.queryCtx.trx, orgId: ORG_ID, now: new Date('9999-12-31T20:00:00.000Z') });
    expect(tooFar.getUTCFullYear()).toBeLessThan(9999);
  });

  it('normalizeUuid and lock key builders fold case and trim whitespace', () => {
    expect(normalizeUuid(`  ${CHANNEL_ID_UPPER}  `)).toBe(CHANNEL_ID);
    expect(chatChannelLockKey(ORG_ID.toUpperCase())).toBe(`${CHAT_CHANNEL_LOCK_PREFIX}:${ORG_ID}`);
    expect(chatPostLockKey(ORG_ID.toUpperCase(), MEETING_ID.toUpperCase())).toBe(`${CHAT_POST_LOCK_PREFIX}:${ORG_ID}:${MEETING_ID}`);
  });

  it('directUserOf normalizes userId and rejects system, agent, empty userId, and MCP actors', () => {
    expect(directUserOf({ type: 'user', userId: RECORDER_ID.toUpperCase(), aal: 'aal1' })).toBe(RECORDER_ID);

    for (const actor of [
      { type: 'system' },
      { type: 'agent', agentId: 'vy' },
      { type: 'user', userId: '   ', aal: 'aal1' },
      { type: 'user', userId: RECORDER_ID, aal: 'aal1', mcp: { grantId: 'g1', clientId: 'c1', scopes: ['read'] } },
    ] as unknown as QueryContext['actor'][]) {
      expect(() => directUserOf(actor)).toThrowError(DomainError);
      try {
        directUserOf(actor);
      } catch (err) {
        expect((err as DomainError).code).toBe('FORBIDDEN');
        expect((err as DomainError).status).toBe(403);
      }
    }
  });

  it('normalizeChannelLabel normalizes Vietnamese NFD to NFC, strips bidi/control/zero-width/lone surrogates, and rejects blank or overlong labels', () => {
    const nfd = 'Ph\u006f\u0300ng   \u202e\u200bH\u006f\u0323p\n\tNh\u006f\u0301m\u034f\ud800';
    expect(normalizeChannelLabel(nfd)).toBe('Phòng Họp Nhóm'.normalize('NFC'));

    for (const blank of ['', '   ', '\u200b\u202e\u2066\u0007\u2028\u034f', '\ud800', '\udfff', '\udfff\ud800']) {
      expect(() => normalizeChannelLabel(blank)).toThrowError(DomainError);
      try {
        normalizeChannelLabel(blank);
      } catch (err) {
        expect((err as DomainError).code).toBe('INVALID');
        expect((err as DomainError).status).toBe(422);
      }
    }

    const tooLong = 'a'.repeat(CHAT_LABEL_MAX + 1);
    expect(() => normalizeChannelLabel(tooLong)).toThrowError(DomainError);
  });

  it('previewLastOfState and buildChannelSummaryMap map states and fold uppercase channel IDs', () => {
    expect(previewLastOfState('queued')).toBe('busy');
    expect(previewLastOfState('dropped')).toBe('failed');
    expect(previewLastOfState('sent')).toBe('sent');
    expect(previewLastOfState('ambiguous')).toBe('ambiguous');
    expect(previewLastOfState('failed')).toBe('failed');

    const map = buildChannelSummaryMap([
      { channel_id: CHANNEL_ID_UPPER, state: 'queued', created_at: FIXED_NOW, needs_tick: true },
      { channel_id: CHANNEL_ID, state: 'failed', created_at: FIXED_RESULT_UPDATED, needs_tick: false },
    ]);
    expect(map.size).toBe(1);
    expect(map.get(CHANNEL_ID)).toEqual({
      last: 'busy',
      lastAt: FIXED_NOW.toISOString(),
      needsTick: true,
    });
  });
});

describe('chatChannels hardening (#10931)', () => {
  it('rejects MCP actors with 403 FORBIDDEN', async () => {
    const h = createHarness({ actor: mcpActor(['meetings:read']) });
    await expectDomainError(() => chatChannels.handler(h.queryCtx, {}), 'FORBIDDEN', 403);
    expect(h.queries).toHaveLength(0);
  });

  it('caps chat_channel reads to CHAT_CHANNELS_MAX and normalizes returned UUIDs', async () => {
    const h = createHarness({
      channels: [{ id: CHANNEL_ID_UPPER, kind: 'slack', label: '#ops', host: 'hooks.slack.com', created_at: FIXED_NOW }],
    });
    const result = await chatChannels.handler(h.queryCtx, {});
    expect(result.channels).toEqual([
      { id: CHANNEL_ID, kind: 'slack', label: '#ops', host: 'hooks.slack.com', createdAt: FIXED_NOW.toISOString() },
    ]);
    const listQuery = h.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."chat_channel"'));
    expect(listQuery).toBeDefined();
    expect(listQuery!.sql.toLowerCase()).toContain('limit');
    expect(listQuery!.parameters).toContain(CHAT_CHANNELS_MAX);
  });
});

describe('chatChannelSave and chatChannelRemove hardening (#10931)', () => {
  it('acquires org advisory lock before FOR UPDATE and count(*), normalizes UUID/label, uses ctx.now, and redacts label from audit', async () => {
    const h = createHarness({ existingChannel: null, channelCount: 0, now: FIXED_NOW });
    const nfdLabel = 'Ke\u0302nh\u202e  Bie\u0302n Ba\u0309n\u200b';
    const saved = await chatChannelSave.handler(h.commandCtx, sampleSaveInput({ id: CHANNEL_ID_UPPER, label: nfdLabel }));

    const expectedLabel = 'Kênh Biên Bản'.normalize('NFC');
    expect(saved).toEqual({ id: CHANNEL_ID, kind: 'slack', label: expectedLabel, host: 'hooks.slack.com' });

    const lockIdx = h.queries.findIndex((q) => q.sql.toLowerCase().includes('pg_advisory_xact_lock'));
    const selectIdx = h.queries.findIndex((q) => q.sql.toLowerCase().includes('for update'));
    const countIdx = h.queries.findIndex((q) => q.sql.toLowerCase().includes('count(*)'));
    const insertIdx = h.queries.findIndex((q) => q.sql.toLowerCase().includes('insert into "ludy_meetings"."chat_channel"'));
    expect(lockIdx).toBe(0);
    expect(selectIdx).toBeGreaterThan(lockIdx);
    expect(countIdx).toBeGreaterThan(selectIdx);
    expect(insertIdx).toBeGreaterThan(countIdx);

    expect(h.queries[lockIdx]!.parameters).toContain(`${CHAT_CHANNEL_LOCK_PREFIX}:${ORG_ID}`);
    expect(h.queries[insertIdx]!.parameters).toContain(CHANNEL_ID);
    expect(h.queries[insertIdx]!.parameters).toContain(expectedLabel);
    expect(h.queries[insertIdx]!.parameters).toContain(FIXED_NOW);
    expect(h.queries[insertIdx]!.sql.toLowerCase()).not.toContain('pg_catalog.now');

    expect(h.audits).toEqual([{ channelId: CHANNEL_ID, kind: 'slack', created: true }]);
    expect(JSON.stringify(h.audits)).not.toContain(expectedLabel);
    expect(JSON.stringify(h.audits)).not.toContain('sealed-webhook-bytes');
  });

  it('rejects invisible-only channel labels with 422 INVALID before touching the database', async () => {
    const h = createHarness();
    await expectDomainError(
      () => chatChannelSave.handler(h.commandCtx, sampleSaveInput({ label: '\u200b\u202e\u2066' })),
      'INVALID',
      422,
    );
    expect(h.queries).toHaveLength(0);
  });

  it('enforces CHAT_CHANNELS_MAX on insert under advisory lock, while still allowing updates at the cap', async () => {
    const atCapInsert = createHarness({ existingChannel: null, channelCount: CHAT_CHANNELS_MAX });
    await expectDomainError(() => chatChannelSave.handler(atCapInsert.commandCtx, sampleSaveInput()), 'CHAT_CHANNELS_LIMIT', 422);

    const atCapUpdate = createHarness({ existingChannel: { id: CHANNEL_ID, kind: 'slack' }, channelCount: CHAT_CHANNELS_MAX, now: FIXED_NOW });
    const updated = await chatChannelSave.handler(atCapUpdate.commandCtx, sampleSaveInput({ id: CHANNEL_ID_UPPER }));
    expect(updated.id).toBe(CHANNEL_ID);
    const updateQuery = atCapUpdate.queries.find((q) => q.sql.toLowerCase().includes('update "ludy_meetings"."chat_channel"'));
    expect(updateQuery).toBeDefined();
    expect(updateQuery!.parameters).toContain(FIXED_NOW);
    expect(updateQuery!.sql.toLowerCase()).not.toContain('pg_catalog.now');
    expect(atCapUpdate.audits).toEqual([{ channelId: CHANNEL_ID, kind: 'slack', created: false }]);
  });

  it('enforces CHAT_KIND_FIXED and maps CREDENTIAL_FORBIDDEN to 403 FORBIDDEN', async () => {
    const fixedKind = createHarness({ existingChannel: { id: CHANNEL_ID, kind: 'teams' } });
    await expectDomainError(() => chatChannelSave.handler(fixedKind.commandCtx, sampleSaveInput({ kind: 'slack' })), 'CHAT_KIND_FIXED', 409);

    const credDenied = createHarness({ existingChannel: null, targetPutError: new Error('CREDENTIAL_FORBIDDEN') });
    await expectDomainError(() => chatChannelSave.handler(credDenied.commandCtx, sampleSaveInput()), 'FORBIDDEN', 403);
  });

  it('chatChannelSave and chatChannelRemove reject MCP actors and chatChannelRemove locks before deleting', async () => {
    const delegated = mcpActor(['meetings:write']);

    const saveMcp = createHarness({ actor: delegated });
    await expectDomainError(() => chatChannelSave.handler(saveMcp.commandCtx, sampleSaveInput()), 'FORBIDDEN', 403);

    const removeMcp = createHarness({ actor: delegated });
    await expectDomainError(() => chatChannelRemove.handler(removeMcp.commandCtx, { id: CHANNEL_ID }), 'FORBIDDEN', 403);

    const removeOk = createHarness({ deletedChannelId: CHANNEL_ID });
    const removed = await chatChannelRemove.handler(removeOk.commandCtx, { id: CHANNEL_ID_UPPER });
    expect(removed).toEqual({ id: CHANNEL_ID });
    expect(removeOk.queries[0]!.sql.toLowerCase()).toContain('pg_advisory_xact_lock');
    expect(removeOk.queries[1]!.sql.toLowerCase()).toContain('delete from "ludy_meetings"."chat_channel"');
    expect(removeOk.queries[1]!.parameters).toContain(CHANNEL_ID);
    expect(removeOk.audits).toEqual([{ channelId: CHANNEL_ID }]);

    const removeMissing = createHarness({ deletedChannelId: null });
    await expectDomainError(() => chatChannelRemove.handler(removeMissing.commandCtx, { id: CHANNEL_ID }), 'CHAT_CHANNEL_NOT_FOUND', 404);
  });
});

describe('chatPreview hardening (#10931)', () => {
  it('enforces MCP rejection, recorder ownership, and retention date relative to ctx.now', async () => {
    const mcp = createHarness({ actor: mcpActor(['meetings:read']) });
    await expectDomainError(() => chatPreview.handler(mcp.queryCtx, { meetingId: MEETING_ID }), 'FORBIDDEN', 403);

    const nonRecorder = createHarness({
      actor: { type: 'user', userId: OTHER_USER_ID, aal: 'aal1' },
    });
    await expectDomainError(() => chatPreview.handler(nonRecorder.queryCtx, { meetingId: MEETING_ID }), 'FORBIDDEN', 403);

    // FIXED_NOW is 2026-12-21T04:00:00Z -> vnDay is 2026-12-21; text_retention_date = 2026-12-21 is expired (<=).
    const expired = createHarness({
      now: FIXED_NOW,
      meetingRows: [defaultMeeting({ text_day: '2026-12-21' })],
    });
    await expectDomainError(() => chatPreview.handler(expired.queryCtx, { meetingId: MEETING_ID }), 'MEETING_NOT_FOUND', 404);
  });

  it('uses bounded DISTINCT ON SQL, caps channels to 20, matches uppercase IDs, and computes 24h cutoff from ctx.now', async () => {
    const h = createHarness({
      now: FIXED_NOW,
      channels: [{ id: CHANNEL_ID_UPPER, kind: 'slack', label: '#ops', host: 'hooks.slack.com', created_at: FIXED_NOW }],
      summaryRows: [{ channel_id: CHANNEL_ID_UPPER, state: 'queued', created_at: FIXED_NOW, needs_tick: true }],
      postsLast24hCount: 2,
    });

    const preview = await chatPreview.handler(h.queryCtx, { meetingId: MEETING_ID.toUpperCase() });
    expect(preview.meetingId).toBe(MEETING_ID);
    expect(preview.postsLeft).toBe(CHAT_POSTS_PER_MEETING_PER_DAY - 2);
    expect(preview.channels).toEqual([
      {
        id: CHANNEL_ID,
        kind: 'slack',
        label: '#ops',
        host: 'hooks.slack.com',
        last: 'busy',
        lastAt: FIXED_NOW.toISOString(),
        needsTick: true,
      },
    ]);

    const summaryQuery = h.queries.find((q) => q.sql.toLowerCase().includes('distinct on (channel_id)'));
    expect(summaryQuery).toBeDefined();
    expect(summaryQuery!.sql.toLowerCase()).toContain('limit');

    const dayQuery = h.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."chat_post"') && q.sql.toLowerCase().includes('count(*)'));
    expect(dayQuery).toBeDefined();
    expect(dayQuery!.sql.toLowerCase()).not.toContain('pg_catalog.now');
    const expectedCutoff = new Date(FIXED_NOW.getTime() - 24 * 60 * 60 * 1000);
    expect(dayQuery!.parameters).toContainEqual(expectedCutoff);
  });

  it('skips the chat_post summary query when the org has no channels', async () => {
    const h = createHarness({ now: FIXED_NOW, channels: [], postsLast24hCount: 0 });
    const preview = await chatPreview.handler(h.queryCtx, { meetingId: MEETING_ID });
    expect(preview.channels).toEqual([]);
    expect(h.queries.some((q) => q.sql.toLowerCase().includes('distinct on (channel_id)'))).toBe(false);
  });
});

describe('chatPost hardening (#10931)', () => {
  async function computeFactsKey(): Promise<string> {
    const h = createHarness({ now: FIXED_NOW, channels: [] });
    const preview = await chatPreview.handler(h.queryCtx, { meetingId: MEETING_ID });
    return preview.factsKey;
  }

  it('enforces lock order (lockFollowup -> lockMeeting -> lockChat -> chat_channel FOR SHARE), normalizes uppercase IDs, and audits IDs/counts only', async () => {
    const factsKey = await computeFactsKey();
    const h = createHarness({
      now: FIXED_NOW,
      existingChannel: { id: CHANNEL_ID, kind: 'slack', created_by: RECORDER_ID },
      saverRole: 'admin',
      postsLast24hCount: 0,
      channelCounts: { queued: 0, reached: 1 },
      insertedPostId: POST_ID.toUpperCase(),
    });

    const posted = await chatPost.handler(h.commandCtx, {
      meetingId: MEETING_ID.toUpperCase(),
      channelId: CHANNEL_ID_UPPER,
      factsKey,
      confirmRepeat: true,
      link: 'https://app.ludy.vn/meetings/1',
    });

    expect(posted).toEqual({ postId: POST_ID, state: 'queued' });

    const followupLockIdx = h.queries.findIndex(
      (q) => q.sql.toLowerCase().includes('pg_advisory_xact_lock') && q.parameters.some((p) => typeof p === 'string' && p.includes('meetings.followup')),
    );
    const meetingLockIdx = h.queries.findIndex((q) => q.sql.toLowerCase().includes('for no key update'));
    const chatLockIdx = h.queries.findIndex(
      (q) => q.sql.toLowerCase().includes('pg_advisory_xact_lock') && q.parameters.includes(`${CHAT_POST_LOCK_PREFIX}:${ORG_ID}:${MEETING_ID}`),
    );
    const channelShareIdx = h.queries.findIndex(
      (q) => q.sql.toLowerCase().includes('from "ludy_meetings"."chat_channel"') && q.sql.toLowerCase().includes('for share'),
    );
    expect(followupLockIdx).toBeGreaterThan(-1);
    expect(meetingLockIdx).toBeGreaterThan(followupLockIdx);
    expect(chatLockIdx).toBeGreaterThan(meetingLockIdx);
    expect(channelShareIdx).toBeGreaterThan(chatLockIdx);

    const countsQuery = h.queries.find((q) => q.sql.toLowerCase().includes("filter (where state = 'queued')"));
    expect(countsQuery).toBeDefined();
    expect(countsQuery!.parameters).toContain(CHANNEL_ID);

    const insertQuery = h.queries.find((q) => q.sql.toLowerCase().includes('insert into "ludy_meetings"."chat_post"'));
    expect(insertQuery).toBeDefined();
    expect(insertQuery!.parameters).toContain(CHANNEL_ID);
    expect(insertQuery!.parameters).toContain(MEETING_ID);

    expect(h.audits).toEqual([
      { meetingId: MEETING_ID, channelId: CHANNEL_ID, postId: POST_ID, kind: 'slack', repeated: 1 },
    ]);
    expect(JSON.stringify(h.audits)).not.toContain('Approved Q1 roadmap');
  });

  it('prevents uppercase channelId bypass of CHAT_POST_BUSY and CHAT_ALREADY_POSTED', async () => {
    const factsKey = await computeFactsKey();

    const busy = createHarness({ now: FIXED_NOW, channelCounts: { queued: 1, reached: 0 } });
    await expectDomainError(
      () => chatPost.handler(busy.commandCtx, { meetingId: MEETING_ID, channelId: CHANNEL_ID_UPPER, factsKey, confirmRepeat: false, link: null }),
      'CHAT_POST_BUSY',
      409,
    );
    const busyCountsQuery = busy.queries.find((q) => q.sql.toLowerCase().includes("filter (where state = 'queued')"));
    expect(busyCountsQuery).toBeDefined();
    expect(busyCountsQuery!.parameters).toContain(CHANNEL_ID);
    expect(busyCountsQuery!.parameters).not.toContain(CHANNEL_ID_UPPER);

    const repeat = createHarness({ now: FIXED_NOW, channelCounts: { queued: 0, reached: 2 } });
    const err = await expectDomainError(
      () => chatPost.handler(repeat.commandCtx, { meetingId: MEETING_ID, channelId: CHANNEL_ID_UPPER, factsKey, confirmRepeat: false, link: null }),
      'CHAT_ALREADY_POSTED',
      409,
    );
    expect(err.audit).toEqual({ repeats: 2 });
    const repeatCountsQuery = repeat.queries.find((q) => q.sql.toLowerCase().includes("filter (where state = 'queued')"));
    expect(repeatCountsQuery).toBeDefined();
    expect(repeatCountsQuery!.parameters).toContain(CHANNEL_ID);
    expect(repeatCountsQuery!.parameters).not.toContain(CHANNEL_ID_UPPER);
  });

  it('distinguishes concurrent recorder transfer (403) from deletion/expiry (404) when FOR NO KEY UPDATE returns 0 rows under RLS', async () => {
    const factsKey = await computeFactsKey();

    const transferred = createHarness({
      now: FIXED_NOW,
      lockMeetingMissing: true,
      meetingRows: [defaultMeeting({ recorder_user_id: RECORDER_ID }), defaultMeeting({ recorder_user_id: OTHER_USER_ID })],
    });
    await expectDomainError(
      () => chatPost.handler(transferred.commandCtx, { meetingId: MEETING_ID, channelId: CHANNEL_ID, factsKey, confirmRepeat: false, link: null }),
      'FORBIDDEN',
      403,
    );

    const deleted = createHarness({
      now: FIXED_NOW,
      lockMeetingMissing: true,
      meetingRows: [defaultMeeting({ recorder_user_id: RECORDER_ID }), null],
    });
    await expectDomainError(
      () => chatPost.handler(deleted.commandCtx, { meetingId: MEETING_ID, channelId: CHANNEL_ID, factsKey, confirmRepeat: false, link: null }),
      'MEETING_NOT_FOUND',
      404,
    );
  });

  it('enforces MCP rejection, post-lock retention expiry, STALE_CHAT, CHAT_LIMIT (ctx.now), CHAT_CHANNEL_NOT_FOUND, and CHAT_CHANNEL_OWNER_LEFT', async () => {
    const factsKey = await computeFactsKey();

    const mcp = createHarness({ actor: mcpActor(['meetings:write']) });
    await expectDomainError(
      () => chatPost.handler(mcp.commandCtx, { meetingId: MEETING_ID, channelId: CHANNEL_ID, factsKey, confirmRepeat: false, link: null }),
      'FORBIDDEN',
      403,
    );

    const postLockExpired = createHarness({
      now: FIXED_NOW,
      meetingRows: [defaultMeeting({ text_day: '2026-12-22' }), defaultMeeting({ text_day: '2026-12-21' })],
    });
    await expectDomainError(
      () => chatPost.handler(postLockExpired.commandCtx, { meetingId: MEETING_ID, channelId: CHANNEL_ID, factsKey, confirmRepeat: false, link: null }),
      'MEETING_NOT_FOUND',
      404,
    );

    const stale = createHarness({ now: FIXED_NOW });
    await expectDomainError(
      () => chatPost.handler(stale.commandCtx, { meetingId: MEETING_ID, channelId: CHANNEL_ID, factsKey: '0'.repeat(64), confirmRepeat: false, link: null }),
      'STALE_CHAT',
      409,
    );

    const missingChannel = createHarness({ now: FIXED_NOW, existingChannel: null });
    await expectDomainError(
      () => chatPost.handler(missingChannel.commandCtx, { meetingId: MEETING_ID, channelId: CHANNEL_ID, factsKey, confirmRepeat: false, link: null }),
      'CHAT_CHANNEL_NOT_FOUND',
      404,
    );

    const demotedOwner = createHarness({ now: FIXED_NOW, saverRole: 'member' });
    await expectDomainError(
      () => chatPost.handler(demotedOwner.commandCtx, { meetingId: MEETING_ID, channelId: CHANNEL_ID, factsKey, confirmRepeat: false, link: null }),
      'CHAT_CHANNEL_OWNER_LEFT',
      409,
    );

    const dailyLimit = createHarness({ now: FIXED_NOW, postsLast24hCount: CHAT_POSTS_PER_MEETING_PER_DAY });
    await expectDomainError(
      () => chatPost.handler(dailyLimit.commandCtx, { meetingId: MEETING_ID, channelId: CHANNEL_ID, factsKey, confirmRepeat: false, link: null }),
      'CHAT_LIMIT',
      429,
    );

    const enqueueOwnerLeft = createHarness({ now: FIXED_NOW, enqueueError: new Error('CHAT_POST_NOT_FOUND') });
    await expectDomainError(
      () => chatPost.handler(enqueueOwnerLeft.commandCtx, { meetingId: MEETING_ID, channelId: CHANNEL_ID, factsKey, confirmRepeat: false, link: null }),
      'CHAT_CHANNEL_OWNER_LEFT',
      409,
    );
  });
});

describe('chatStatus hardening (#10931)', () => {
  it('enforces MCP rejection, retention boundary, recorder ownership, and explicit org_id/meeting_id/channel_id/user_id filters', async () => {
    const mcp = createHarness({ actor: mcpActor(['meetings:read']) });
    await expectDomainError(() => chatStatus.handler(mcp.queryCtx, { meetingId: MEETING_ID, channelId: CHANNEL_ID }), 'FORBIDDEN', 403);

    const expired = createHarness({ now: FIXED_NOW, meetingRows: [defaultMeeting({ text_day: '2026-12-21' })] });
    await expectDomainError(() => chatStatus.handler(expired.queryCtx, { meetingId: MEETING_ID, channelId: CHANNEL_ID }), 'MEETING_NOT_FOUND', 404);

    const nonRecorder = createHarness({ actor: { type: 'user', userId: OTHER_USER_ID, aal: 'aal1' } });
    await expectDomainError(() => chatStatus.handler(nonRecorder.queryCtx, { meetingId: MEETING_ID, channelId: CHANNEL_ID }), 'FORBIDDEN', 403);

    const ok = createHarness({
      now: FIXED_NOW,
      statusRow: { state: 'sent', code: null, http_status: 200, created_at: FIXED_NOW },
    });
    const status = await chatStatus.handler(ok.queryCtx, { meetingId: MEETING_ID.toUpperCase(), channelId: CHANNEL_ID_UPPER });
    expect(status).toEqual({ state: 'sent', code: null, httpStatus: 200, at: FIXED_NOW.toISOString() });

    const statusQuery = ok.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."chat_post"'));
    expect(statusQuery).toBeDefined();
    const sqlLower = statusQuery!.sql.toLowerCase();
    expect(sqlLower).toContain('"org_id"');
    expect(sqlLower).toContain('"meeting_id"');
    expect(sqlLower).toContain('"channel_id"');
    expect(sqlLower).toContain('"user_id"');
    expect(sqlLower).toContain('limit');
    expect(statusQuery!.parameters).toContain(ORG_ID);
    expect(statusQuery!.parameters).toContain(MEETING_ID);
    expect(statusQuery!.parameters).toContain(CHANNEL_ID);
    expect(statusQuery!.parameters).toContain(RECORDER_ID);
  });
});

describe('system worker endpoints preserve systemOnly and UUID normalization (#10931)', () => {
  it('rejects non-system actors and normalizes UUIDs for system actors', async () => {
    const userHarness = createHarness();
    await expectDomainError(() => chatDelivery.handler(userHarness.queryCtx, { id: POST_ID }), 'FORBIDDEN', 403);
    await expectDomainError(() => chatTarget.handler(userHarness.queryCtx, { channelId: CHANNEL_ID }), 'FORBIDDEN', 403);
    await expectDomainError(() => chatQueued.handler(userHarness.commandCtx, { id: POST_ID }), 'FORBIDDEN', 403);
    await expectDomainError(
      () => chatRecord.handler(userHarness.commandCtx, { id: POST_ID, outcome: 'sent', httpStatus: 200, code: null }),
      'FORBIDDEN',
      403,
    );
    await expectDomainError(
      () =>
        chatReseal.handler(userHarness.commandCtx, {
          channelId: CHANNEL_ID,
          fromKeyId: 'k1',
          fromSha256: 'a'.repeat(64),
          keyId: 'k2',
          envelope: Buffer.from('new-envelope').toString('base64'),
        }),
      'FORBIDDEN',
      403,
    );

    const sys = createHarness({
      actor: { type: 'system', component: 'meetings.chat' },
      deliveryRow: { id: POST_ID.toUpperCase(), channel_id: CHANNEL_ID_UPPER, kind: 'slack', status: 'queued', body: null, attempts: 1 },
      targetRow: { key_id: 'k1', envelope: Buffer.from('cipher') },
      systemBool: true,
    });

    const delivery = await chatDelivery.handler(sys.queryCtx, { id: POST_ID.toUpperCase() });
    expect(delivery?.id).toBe(POST_ID);
    expect(delivery?.channelId).toBe(CHANNEL_ID);

    const target = await chatTarget.handler(sys.queryCtx, { channelId: CHANNEL_ID_UPPER });
    expect(target).toEqual({ keyId: 'k1', envelope: Buffer.from('cipher').toString('base64') });

    const queued = await chatQueued.handler(sys.commandCtx, { id: POST_ID.toUpperCase() });
    expect(queued).toEqual({ id: POST_ID, queued: true });

    const recorded = await chatRecord.handler(sys.commandCtx, { id: POST_ID.toUpperCase(), outcome: 'sent', httpStatus: 200, code: null });
    expect(recorded).toEqual({ id: POST_ID, recorded: true });

    const resealed = await chatReseal.handler(sys.commandCtx, {
      channelId: CHANNEL_ID_UPPER,
      fromKeyId: 'k1',
      fromSha256: 'a'.repeat(64),
      keyId: 'k2',
      envelope: Buffer.from('new-envelope').toString('base64'),
    });
    expect(resealed).toEqual({ channelId: CHANNEL_ID, resealed: true });
    expect(sys.audits).toEqual([
      { postId: POST_ID, outcome: 'sent', status: 200, code: null },
      { channelId: CHANNEL_ID, keyId: 'k2' },
    ]);
  });
});
