// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for modules/meetings/src/followup.ts (#11021):
//   1. Single batched mailAddressHashes() SQL round trip across followupDraft and followupSend (cap + repeat reuse)
//   2. Deterministic clockNow(ctx) 24h cutoff, SQL COUNT(DISTINCT ...) in sendsToday(), and post-lock recorder/retention checks (403 vs 404 RLS disambiguation)
//   3. Transaction-scoped advisory lock on meetings.followup.note_start after recorder verification and before resolveStageFacts / Vy run start
//   4. Bounded candidates() (.limit(200)), deterministic meeting_link party ordering, NFC recipient names, and bounded LIMIT 1 stageAvailable() probes
//   5. Code-point-safe cleanOrgName() (no lone UTF-16 surrogates, zFollowupMail.org compliant) and safeParse() on corrupt minutes_version.body
//   6. Strictly sequential ctx.trx queries (maxInFlight === 1) and PII-free audit payloads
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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '@ludy/db';
import {
  FOLLOWUP_ADDRESSES_PER_MEMBER_PER_DAY,
  FOLLOWUP_SENDS_PER_MEETING_PER_DAY,
  zFollowupMail,
  zFollowupSend,
} from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  FOLLOWUP_CANDIDATE_QUERY_LIMIT,
  FOLLOWUP_NOTE_FEATURE,
  FOLLOWUP_NOTE_START_LOCK_PREFIX,
  cleanOrgName,
  cleanRecipientName,
  clockNow,
  followupDraft,
  followupNoteStart,
  followupNoteStartLockKey,
  followupNoteStatus,
  followupSend,
} from '../src/followup.ts';
import { hasLoneSurrogate } from '../src/minutes-version.ts';
import { isSummaryEnabled, setSummaryEnabled } from '../src/summary-run.ts';

const ORG_ID = '00000000-0000-7000-8000-0000000000aa';
const MEETING_ID = '00000000-0000-4000-8000-000000000001';
const RECORDER_ID = '00000000-0000-7000-8000-000000000101';
const OTHER_USER_ID = '00000000-0000-7000-8000-000000000102';
const ATTENDEE_A_ID = '00000000-0000-7000-8000-000000000103';
const ATTENDEE_B_ID = '00000000-0000-7000-8000-000000000104';
const PARTY_A_ID = '00000000-0000-7000-8000-000000000201';
const PARTY_B_ID = '00000000-0000-7000-8000-000000000202';
const PARTY_C_ID = '00000000-0000-7000-8000-000000000203';
const RESULT_PUB_ID = '00000000-0000-4000-8000-000000000301';
const RESULT_DRAFT_ID = '00000000-0000-4000-8000-000000000302';
const ITEM_PUB_ID = '00000000-0000-4000-8000-000000000401';
const ITEM_DRAFT_ID = '00000000-0000-4000-8000-000000000402';
const VERSION_EN_ID = '00000000-0000-4000-8000-000000000501';
const RUN_ID = '00000000-0000-4000-8000-000000000901';

const FIXED_NOW = new Date('2026-11-16T08:00:00.000Z');
const FIXED_UPDATED_AT = new Date('2026-11-16T07:00:00.000Z');
const FIXED_STARTED_AT = new Date('2026-11-16T02:00:00.000Z');

const hashOf = (email: string): string => `hash:${email.trim().toLowerCase()}`;

interface MockMeetingRow {
  id: string;
  recorder_user_id: string;
  language: 'vi' | 'en';
  text_day: string | null;
  started_at: Date;
  created_at: Date;
}

interface MockResultRow {
  id: string;
  stage: 'published' | 'draft';
  summary: string;
  decisions: string[];
  updated_at: Date;
  tainted: boolean;
}

interface MockActionItemRow {
  id: string;
  stage: 'published' | 'draft';
  title: string;
  who_drafted: string | null;
  when_drafted: string | null;
  updated_at: Date;
  tainted: boolean;
}

interface MockMinutesVersionRow {
  id: string;
  language: 'vi' | 'en';
  source_hash: string;
  published_at: Date;
  body: unknown;
}

interface MockMemberProfile {
  user_id: string;
  email: string;
  display_name: string | null;
}

interface MockPartyRow {
  id: string;
  name: string;
  email: string | null;
}

interface MockDbState {
  meeting?: MockMeetingRow | null;
  /** Optional override for meeting row returned on unlocked reads AFTER the first openMeeting (e.g., post-lock transfer or expiry). */
  postLockMeeting?: MockMeetingRow | null;
  /** Controls whether `FOR NO KEY UPDATE` returns the meeting id (true) or 0 rows (false, e.g. meeting_update RLS). */
  lockMeetingFound?: boolean;
  results?: MockResultRow[];
  actionItems?: MockActionItemRow[];
  versions?: MockMinutesVersionRow[];
  readers?: string[];
  memberProfiles?: MockMemberProfile[];
  linkedPartyIds?: string[];
  parties?: MockPartyRow[];
  orgName?: string;
  sendsTodayCount?: number;
  mailedTodayHashes?: string[];
  alreadySentHashes?: string[];
  suppressions?: Array<{ to_hash: string; scope: 'all' | 'marketing' }>;
  vyUse?: boolean;
  killSwitch?: boolean;
  budgetExhausted?: boolean;
}

function defaultMeeting(over: Partial<MockMeetingRow> = {}): MockMeetingRow {
  return {
    id: MEETING_ID,
    recorder_user_id: RECORDER_ID,
    language: 'vi',
    text_day: '2026-12-31',
    started_at: FIXED_STARTED_AT,
    created_at: FIXED_STARTED_AT,
    ...over,
  };
}

function defaultPublishedResult(over: Partial<MockResultRow> = {}): MockResultRow {
  return {
    id: RESULT_PUB_ID,
    stage: 'published',
    summary: 'Chot ke hoach quy bon.',
    decisions: ['Giu gia cu'],
    updated_at: FIXED_UPDATED_AT,
    tainted: false,
    ...over,
  };
}

function defaultPublishedItem(over: Partial<MockActionItemRow> = {}): MockActionItemRow {
  return {
    id: ITEM_PUB_ID,
    stage: 'published',
    title: 'Gui bao gia cho khach',
    who_drafted: 'An',
    when_drafted: 'thu sau',
    updated_at: FIXED_UPDATED_AT,
    tainted: false,
    ...over,
  };
}

function createHarness(
  state: MockDbState = {},
  opts: {
    actor?: QueryContext['actor'];
    now?: Date | undefined;
    omitNow?: boolean;
    orgId?: string;
    onRun?: (name: string, input: unknown) => Promise<unknown>;
  } = {},
) {
  const queries: CompiledQuery[] = [];
  const events: string[] = [];
  const audits: Record<string, unknown>[] = [];
  const runCalls: Array<{ name: string; input: unknown }> = [];
  const insertedMails: unknown[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let sawAnyLock = false;

  const conn: DatabaseConnection = {
    executeQuery: async <R>(compiled: CompiledQuery): Promise<QueryResult<R>> => {
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      try {
        // Yield a microtask so any accidental Promise.all on the same trx surfaces immediately as maxInFlight > 1.
        await Promise.resolve();
        queries.push(compiled);
        const lower = compiled.sql.toLowerCase();

        if (lower.includes('pg_advisory_xact_lock')) {
          sawAnyLock = true;
          const lockKey = typeof compiled.parameters[0] === 'string' ? compiled.parameters[0] : '';
          events.push(`advisory_lock:${lockKey}`);
          return { rows: [] as R[] };
        }

        if (lower.includes('ludy_kernel.mail_address_hash')) {
          if (lower.includes('pg_catalog.unnest')) {
            events.push('mail_address_hashes_batch');
            const emails = Array.isArray(compiled.parameters[0]) ? (compiled.parameters[0] as string[]) : [];
            return {
              rows: emails.map((email) => ({ email, hash: hashOf(email) })) as R[],
            };
          }
          events.push('mail_address_hash_single');
          const email = typeof compiled.parameters[0] === 'string' ? compiled.parameters[0] : '';
          return { rows: [{ hash: hashOf(email) }] as R[] };
        }

        if (lower.includes('ludy_kernel.ctx_vy_use')) {
          events.push('vy_use');
          return { rows: [{ ok: state.vyUse ?? true }] as R[] };
        }

        if (lower.includes('ludy_kernel.global_kill_switch_on')) {
          events.push('kill_switch');
          return { rows: [{ stopped: state.killSwitch ?? false }] as R[] };
        }

        if (lower.includes('ludy_kernel.ai_budget_exhausted')) {
          events.push('budget_check');
          return { rows: [{ spent: state.budgetExhausted ?? false }] as R[] };
        }

        if (lower.includes('from "ludy_meetings"."meeting"')) {
          if (lower.includes('for no key update')) {
            sawAnyLock = true;
            events.push('lock_meeting');
            const found = state.lockMeetingFound ?? state.meeting !== null;
            if (!found) return { rows: [] as R[] };
            const row = state.meeting === undefined ? defaultMeeting() : state.meeting;
            return { rows: row ? ([{ id: row.id }] as R[]) : ([] as R[]) };
          }
          events.push(sawAnyLock ? 'read_meeting_post_lock' : 'read_meeting_pre_lock');
          const active =
            sawAnyLock && state.postLockMeeting !== undefined
              ? state.postLockMeeting
              : state.meeting === undefined
                ? defaultMeeting()
                : state.meeting;
          if (!active) return { rows: [] as R[] };
          return { rows: [active] as R[] };
        }

        if (lower.includes('from "ludy_meetings"."meeting_result"')) {
          events.push('read_meeting_result');
          const stage = compiled.parameters[2];
          const results = state.results ?? [defaultPublishedResult()];
          const matched = results.filter((r) => r.stage === stage);
          return { rows: matched as R[] };
        }

        if (lower.includes('from "ludy_meetings"."action_item"')) {
          events.push(lower.includes('limit') ? 'probe_action_item' : 'read_action_item');
          const stage = compiled.parameters[2];
          const items = state.actionItems ?? [defaultPublishedItem()];
          let matched = items.filter((i) => i.stage === stage);
          if (lower.includes('"tainted" =')) {
            const wantTainted = compiled.parameters[3];
            matched = matched.filter((i) => i.tainted === wantTainted);
          }
          if (lower.includes('limit')) {
            const limitParam = compiled.parameters[compiled.parameters.length - 1];
            const limitNum = typeof limitParam === 'number' ? limitParam : 1;
            matched = matched.slice(0, limitNum);
          }
          return { rows: matched as R[] };
        }

        if (lower.includes('from "ludy_meetings"."minutes_version"')) {
          events.push('read_minutes_version');
          const versions = state.versions ?? [];
          if (lower.includes('"language" =')) {
            const lang = compiled.parameters[2];
            return { rows: versions.filter((v) => v.language === lang) as R[] };
          }
          return { rows: versions.map((v) => ({ language: v.language })) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."meeting_reader"')) {
          events.push('read_meeting_readers');
          const readers = state.readers ?? [];
          return { rows: readers.map((user_id) => ({ user_id })) as R[] };
        }

        if (lower.includes('ludy_kernel.member_profiles')) {
          events.push('read_member_profiles');
          const asked = Array.isArray(compiled.parameters[0]) ? new Set(compiled.parameters[0] as string[]) : new Set<string>();
          const profiles = state.memberProfiles ?? [
            { user_id: RECORDER_ID, email: 'recorder@ludy.test', display_name: 'Recorder' },
            { user_id: ATTENDEE_A_ID, email: 'an@ludy.test', display_name: 'An Nguyen' },
          ];
          return { rows: profiles.filter((p) => asked.has(p.user_id)) as R[] };
        }

        if (lower.includes('from "ludy_meetings"."meeting_link"')) {
          events.push('read_meeting_links');
          const ids = state.linkedPartyIds ?? [];
          return { rows: ids.map((party_id) => ({ party_id })) as R[] };
        }

        if (lower.includes('from "ludy_kernel"."party"')) {
          events.push('read_parties');
          return { rows: (state.parties ?? []) as R[] };
        }

        // The org's members, read to find its own mail domains for the external flag (#12169): the members the profiles below describe.
        if (lower.includes('from "ludy_kernel"."tenant_member"')) {
          events.push('read_org_members');
          const profiles = state.memberProfiles ?? [{ user_id: RECORDER_ID }, { user_id: ATTENDEE_A_ID }];
          return { rows: profiles.map((p) => ({ user_id: p.user_id })) as R[] };
        }

        if (lower.includes('from "ludy_kernel"."tenant"')) {
          events.push('read_tenant');
          return { rows: [{ name: state.orgName ?? 'Cong ty Tien Phong' }] as R[] };
        }

        if (lower.includes('insert into "ludy_kernel"."mail_message"')) {
          events.push('insert_mail_message');
          insertedMails.push(compiled.parameters);
          return { rows: [] as R[] };
        }

        if (lower.includes('from "ludy_kernel"."mail_suppression"')) {
          events.push('read_mail_suppression');
          return { rows: (state.suppressions ?? []) as R[] };
        }

        if (lower.includes('count(distinct coalesce(payload')) {
          events.push('sends_today_count');
          return { rows: [{ n: String(state.sendsTodayCount ?? 0) }] as R[] };
        }

        if (lower.includes('select distinct mm.to_hash')) {
          events.push('addresses_mailed_today');
          return { rows: (state.mailedTodayHashes ?? []).map((to_hash) => ({ to_hash })) as R[] };
        }

        if (lower.includes('from "ludy_kernel"."mail_message"')) {
          events.push('already_sent_lookup');
          const sentSet = new Set(state.alreadySentHashes ?? []);
          const matched = compiled.parameters.filter((p): p is string => typeof p === 'string' && sentSet.has(p));
          return { rows: matched.map((to_hash) => ({ to_hash })) as R[] };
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
    actor: opts.actor ?? { type: 'user' as const, userId: RECORDER_ID, aal: 'aal1' as const },
    role: 'member' as const,
    trx,
    audit: (detail: Record<string, unknown>) => {
      events.push('audit');
      audits.push(detail);
    },
    run: async (name: string, input: unknown) => {
      events.push(`run:${name}`);
      runCalls.push({ name, input });
      if (opts.onRun) return opts.onRun(name, input);
      return { runId: RUN_ID };
    },
    // The lookup into another module (#12169: the org's verified sender domain): the email module is not installed in this harness, so its answer is the expected "not installed", and the member domains stand alone.
    query: async (name: string) => ({ status: 'not_installed' as const, module: name.split('.')[0] ?? '' }),
  };
  if (!opts.omitNow) {
    baseCtx.now = opts.now ?? FIXED_NOW;
  }

  return {
    trx,
    queries,
    events,
    audits,
    runCalls,
    insertedMails,
    getMaxInFlight: () => maxInFlight,
    ctx: baseCtx as unknown as CommandContext,
    queryCtx: baseCtx as unknown as QueryContext,
  };
}

async function computePublishedFactsKey(state: MockDbState = {}): Promise<string> {
  const h = createHarness(state);
  const draft = await followupDraft.handler(h.queryCtx, { meetingId: MEETING_ID });
  return draft.factsKey;
}

function makeSendInput(factsKey: string, over: Record<string, unknown> = {}) {
  return zFollowupSend.parse({
    meetingId: MEETING_ID,
    factsKey,
    subject: 'Tom tat cuoc hop',
    greeting: 'Xin chao,',
    lead: 'Cam on ban da tham gia cuoc hop.',
    closing: 'Neu co gi chua dung hay bao lai cho minh.',
    recipients: ['an@ludy.test'],
    confirmedOutsiders: [],
    confirmRepeat: false,
    fromVy: false,
    reviewed: false,
    ...over,
  });
}

let savedSummaryEnabled = false;

beforeEach(() => {
  savedSummaryEnabled = isSummaryEnabled();
  setSummaryEnabled(true);
});

afterEach(() => {
  setSummaryEnabled(savedSummaryEnabled);
});

describe('followup.ts hardening (#11021)', () => {
  describe('1. Batched mailAddressHashes in draft and send paths', () => {
    it('batches all suggested recipient hashes in followupDraft with a single unnest query', async () => {
      const h = createHarness({
        readers: [ATTENDEE_A_ID, ATTENDEE_B_ID],
        memberProfiles: [
          { user_id: ATTENDEE_A_ID, email: 'an@ludy.test', display_name: 'An' },
          { user_id: ATTENDEE_B_ID, email: 'binh@ludy.test', display_name: 'Binh' },
        ],
        linkedPartyIds: [PARTY_A_ID, PARTY_B_ID],
        parties: [
          { id: PARTY_A_ID, name: 'Khach A', email: 'a@client.test' },
          { id: PARTY_B_ID, name: 'Khach B', email: 'b@client.test' },
        ],
        alreadySentHashes: [hashOf('binh@ludy.test'), hashOf('a@client.test')],
      });

      const draft = await followupDraft.handler(h.queryCtx, { meetingId: MEETING_ID });

      expect(h.getMaxInFlight()).toBe(1);
      expect(h.events.filter((e) => e === 'mail_address_hash_single')).toHaveLength(0);
      expect(h.events.filter((e) => e === 'mail_address_hashes_batch')).toHaveLength(1);
      expect(draft.recipients.map((r) => [r.email, r.alreadySent])).toEqual([
        ['an@ludy.test', false],
        ['binh@ludy.test', true],
        ['a@client.test', true],
        ['b@client.test', false],
      ]);
    });

    it('reuses one batched mailAddressHashes Map across daily distinct-address cap and alreadySentTo in followupSend', async () => {
      const state: MockDbState = {
        readers: [ATTENDEE_A_ID, ATTENDEE_B_ID],
        memberProfiles: [
          { user_id: RECORDER_ID, email: 'recorder@ludy.test', display_name: 'Recorder' },
          { user_id: ATTENDEE_A_ID, email: 'an@ludy.test', display_name: 'An' },
          { user_id: ATTENDEE_B_ID, email: 'binh@ludy.test', display_name: 'Binh' },
        ],
        alreadySentHashes: [hashOf('binh@ludy.test')],
      };
      const factsKey = await computePublishedFactsKey(state);
      const h = createHarness(state);

      await expect(
        followupSend.handler(
          h.ctx,
          makeSendInput(factsKey, {
            recipients: ['recorder@ludy.test', 'an@ludy.test', 'binh@ludy.test'],
            confirmRepeat: false,
          }),
        ),
      ).rejects.toMatchObject({ code: 'ALREADY_SENT', status: 409 });

      expect(h.getMaxInFlight()).toBe(1);
      expect(h.events.filter((e) => e === 'mail_address_hash_single')).toHaveLength(0);
      expect(h.events.filter((e) => e === 'mail_address_hashes_batch')).toHaveLength(1);
    });

    it('enforces per-member daily distinct-address cap using the single batched hash lookup and excludes recorder own address', async () => {
      const existingHashes = Array.from({ length: FOLLOWUP_ADDRESSES_PER_MEMBER_PER_DAY }, (_, i) => `hash:prev${i}@client.test`);
      const state: MockDbState = {
        readers: [ATTENDEE_A_ID],
        memberProfiles: [
          { user_id: RECORDER_ID, email: 'recorder@ludy.test', display_name: 'Recorder' },
          { user_id: ATTENDEE_A_ID, email: 'an@ludy.test', display_name: 'An' },
        ],
        mailedTodayHashes: existingHashes,
      };
      const factsKey = await computePublishedFactsKey(state);
      const h = createHarness(state);

      await expect(
        followupSend.handler(
          h.ctx,
          makeSendInput(factsKey, { recipients: ['recorder@ludy.test', 'an@ludy.test'] }),
        ),
      ).rejects.toMatchObject({ code: 'RATE_LIMITED', status: 409 });

      expect(h.getMaxInFlight()).toBe(1);
      expect(h.events.filter((e) => e === 'mail_address_hashes_batch')).toHaveLength(1);
      expect(h.events.filter((e) => e === 'mail_address_hash_single')).toHaveLength(0);
    });
  });

  describe('2. Deterministic clockNow(ctx), 24h cutoff, SQL COUNT(DISTINCT), and post-lock checks', () => {
    it('validates clockNow bounds and falls back to current Date on missing/invalid/out-of-range values', () => {
      const h = createHarness();
      const lower = new Date('0001-01-01T00:00:00.000Z');
      const upper = new Date('9999-12-31T16:59:59.999Z');
      const tooLate = new Date('9999-12-31T17:00:00.000Z');
      const invalid = new Date('invalid');

      expect(clockNow({ trx: h.trx, orgId: ORG_ID, now: lower })).toBe(lower);
      expect(clockNow({ trx: h.trx, orgId: ORG_ID, now: upper })).toBe(upper);
      expect(clockNow({ trx: h.trx, orgId: ORG_ID, now: FIXED_NOW })).toBe(FIXED_NOW);

      const before = Date.now();
      const fbOmitted = clockNow({ trx: h.trx, orgId: ORG_ID });
      const fbInvalid = clockNow({ trx: h.trx, orgId: ORG_ID, now: invalid });
      const fbTooLate = clockNow({ trx: h.trx, orgId: ORG_ID, now: tooLate });
      const after = Date.now();

      for (const d of [fbOmitted, fbInvalid, fbTooLate]) {
        expect(d.getTime()).toBeGreaterThanOrEqual(before);
        expect(d.getTime()).toBeLessThanOrEqual(after);
      }
    });

    it('passes deterministic 24h cutoff to sendsToday SQL COUNT(DISTINCT ...) and never uses pg_catalog.now()', async () => {
      const h = createHarness({ sendsTodayCount: 2 }, { now: FIXED_NOW });
      const draft = await followupDraft.handler(h.queryCtx, { meetingId: MEETING_ID });

      expect(draft.sendsLeft).toBe(FOLLOWUP_SENDS_PER_MEETING_PER_DAY - 2);
      expect(h.getMaxInFlight()).toBe(1);

      const expectedCutoff = new Date(FIXED_NOW.getTime() - 24 * 60 * 60 * 1000);
      const countQuery = h.queries.find((q) => q.sql.toLowerCase().includes('count(distinct coalesce(payload'));
      expect(countQuery).toBeDefined();
      expect(countQuery?.parameters).toContainEqual(expectedCutoff);
      expect(h.queries.some((q) => q.sql.toLowerCase().includes('pg_catalog.now'))).toBe(false);
    });

    it('passes deterministic 24h cutoff to both sendsToday and addressesMailedToday in followupSend and rejects at daily meeting cap', async () => {
      const factsKey = await computePublishedFactsKey();
      const hLimit = createHarness({ sendsTodayCount: FOLLOWUP_SENDS_PER_MEETING_PER_DAY, readers: [ATTENDEE_A_ID] }, { now: FIXED_NOW });

      await expect(followupSend.handler(hLimit.ctx, makeSendInput(factsKey))).rejects.toMatchObject({
        code: 'FOLLOWUP_LIMIT',
        status: 429,
      });

      const expectedCutoff = new Date(FIXED_NOW.getTime() - 24 * 60 * 60 * 1000);
      const hOk = createHarness({ sendsTodayCount: 1, readers: [ATTENDEE_A_ID] }, { now: FIXED_NOW });
      const sent = await followupSend.handler(hOk.ctx, makeSendInput(factsKey));
      expect(sent.queued).toBe(1);
      expect(sent.suppressed).toBe(0);
      expect(hOk.getMaxInFlight()).toBe(1);

      const sendsQ = hOk.queries.find((q) => q.sql.toLowerCase().includes('count(distinct coalesce(payload'));
      const addrQ = hOk.queries.find((q) => q.sql.toLowerCase().includes('select distinct mm.to_hash'));
      expect(sendsQ?.parameters).toContainEqual(expectedCutoff);
      expect(addrQ?.parameters).toContainEqual(expectedCutoff);
      expect(hOk.queries.some((q) => q.sql.toLowerCase().includes('pg_catalog.now'))).toBe(false);

      // Audit hygiene: no email address or text leaked in audit payload.
      expect(hOk.audits).toHaveLength(1);
      const auditJson = JSON.stringify(hOk.audits[0]);
      expect(auditJson).not.toContain('an@ludy.test');
      expect(auditJson).not.toContain('Tom tat cuoc hop');
    });

    it('distinguishes 403 FORBIDDEN from 404 MEETING_NOT_FOUND when FOR NO KEY UPDATE returns 0 rows due to meeting_update RLS', async () => {
      const factsKey = await computePublishedFactsKey();

      // Case A: concurrent recorder transfer -> FOR NO KEY UPDATE returns 0 rows, unlocked re-read still sees unexpired meeting with another recorder -> 403 FORBIDDEN.
      const hTransferred = createHarness({
        meeting: defaultMeeting({ recorder_user_id: RECORDER_ID }),
        lockMeetingFound: false,
        postLockMeeting: defaultMeeting({ recorder_user_id: OTHER_USER_ID }),
      });
      await expect(followupSend.handler(hTransferred.ctx, makeSendInput(factsKey))).rejects.toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });
      expect(hTransferred.getMaxInFlight()).toBe(1);

      // Case B: concurrent deletion -> FOR NO KEY UPDATE returns 0 rows, unlocked re-read returns null -> 404 MEETING_NOT_FOUND.
      const hDeleted = createHarness({
        meeting: defaultMeeting({ recorder_user_id: RECORDER_ID }),
        lockMeetingFound: false,
        postLockMeeting: null,
      });
      await expect(followupSend.handler(hDeleted.ctx, makeSendInput(factsKey))).rejects.toMatchObject({
        code: 'MEETING_NOT_FOUND',
        status: 404,
      });
    });

    it('re-verifies text_retention_date against vnDay(now) and recorder_user_id after acquiring lockMeeting in followupSend', async () => {
      const factsKey = await computePublishedFactsKey();
      // FIXED_NOW = 2026-11-16T08:00:00Z -> Vietnam day = 2026-11-16.
      const hExpiredPostLock = createHarness(
        {
          meeting: defaultMeeting({ text_day: '2026-11-17' }),
          lockMeetingFound: true,
          postLockMeeting: defaultMeeting({ text_day: '2026-11-16' }),
        },
        { now: FIXED_NOW },
      );

      await expect(followupSend.handler(hExpiredPostLock.ctx, makeSendInput(factsKey))).rejects.toMatchObject({
        code: 'MEETING_NOT_FOUND',
        status: 404,
      });

      const hChangedRecorderPostLock = createHarness(
        {
          meeting: defaultMeeting({ recorder_user_id: RECORDER_ID }),
          lockMeetingFound: true,
          postLockMeeting: defaultMeeting({ recorder_user_id: OTHER_USER_ID }),
        },
        { now: FIXED_NOW },
      );

      await expect(followupSend.handler(hChangedRecorderPostLock.ctx, makeSendInput(factsKey))).rejects.toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });
    });

    it('threads clockNow(ctx) into openMeeting for followupDraft and followupNoteStatus', async () => {
      // 2026-11-16T17:00:00Z is 2026-11-17 00:00:00 +07:00 -> text_day 2026-11-17 is expired!
      const vnMidnight = new Date('2026-11-16T17:00:00.000Z');
      const hDraft = createHarness({ meeting: defaultMeeting({ text_day: '2026-11-17' }) }, { now: vnMidnight });
      await expect(followupDraft.handler(hDraft.queryCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({
        code: 'MEETING_NOT_FOUND',
        status: 404,
      });

      const hStatus = createHarness({ meeting: defaultMeeting({ text_day: '2026-11-17' }) }, { now: vnMidnight });
      await expect(followupNoteStatus.handler(hStatus.queryCtx, { meetingId: MEETING_ID })).rejects.toMatchObject({
        code: 'MEETING_NOT_FOUND',
        status: 404,
      });
    });
  });

  describe('3. Advisory lock serialization on meetings.followup.note_start', () => {
    it('formats canonical lowercase advisory lock keys per (org, meeting, user)', () => {
      expect(followupNoteStartLockKey(ORG_ID.toUpperCase(), MEETING_ID.toUpperCase(), RECORDER_ID.toUpperCase())).toBe(
        `${FOLLOWUP_NOTE_START_LOCK_PREFIX}:${ORG_ID}:${MEETING_ID}:${RECORDER_ID}`,
      );
    });

    it('acquires pg_advisory_xact_lock after recorder check and before resolveStageFacts and kernel.member_vy.run.start', async () => {
      const h = createHarness();
      const started = await followupNoteStart.handler(h.ctx, { meetingId: MEETING_ID });

      expect(started).toEqual({ meetingId: MEETING_ID, runId: RUN_ID, stage: 'published' });
      expect(h.getMaxInFlight()).toBe(1);

      const expectedKey = `${FOLLOWUP_NOTE_START_LOCK_PREFIX}:${ORG_ID}:${MEETING_ID}:${RECORDER_ID}`;
      const preReadIdx = h.events.indexOf('read_meeting_pre_lock');
      const lockIdx = h.events.indexOf(`advisory_lock:${expectedKey}`);
      const factsIdx = h.events.indexOf('read_meeting_result');
      const runIdx = h.events.indexOf('run:kernel.member_vy.run.start');

      expect(preReadIdx).toBeGreaterThanOrEqual(0);
      expect(lockIdx).toBeGreaterThan(preReadIdx);
      expect(factsIdx).toBeGreaterThan(lockIdx);
      expect(runIdx).toBeGreaterThan(factsIdx);

      expect(h.runCalls).toEqual([
        {
          name: 'kernel.member_vy.run.start',
          input: { feature: FOLLOWUP_NOTE_FEATURE, subjectType: 'meeting', subjectId: MEETING_ID },
        },
      ]);
      expect(h.audits).toEqual([{ meetingId: MEETING_ID, runId: RUN_ID, stage: 'published' }]);
    });

    it('rejects non-recorder and SUMMARY_OFF before acquiring any advisory lock', async () => {
      const hNonRecorder = createHarness({ meeting: defaultMeeting({ recorder_user_id: OTHER_USER_ID }) });
      await expect(followupNoteStart.handler(hNonRecorder.ctx, { meetingId: MEETING_ID })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });
      expect(hNonRecorder.events.some((e) => e.startsWith('advisory_lock:'))).toBe(false);
      expect(hNonRecorder.runCalls).toHaveLength(0);

      setSummaryEnabled(false);
      const hOff = createHarness();
      await expect(followupNoteStart.handler(hOff.ctx, { meetingId: MEETING_ID })).rejects.toMatchObject({
        code: 'SUMMARY_OFF',
        status: 422,
      });
      expect(hOff.events.some((e) => e.startsWith('advisory_lock:'))).toBe(false);
    });

    it('fails closed with 404 or 403 if meeting expires or recorder changes while waiting on the note_start lock', async () => {
      const hExpired = createHarness(
        {
          meeting: defaultMeeting({ text_day: '2026-11-17' }),
          postLockMeeting: defaultMeeting({ text_day: '2026-11-16' }),
        },
        { now: FIXED_NOW },
      );
      await expect(followupNoteStart.handler(hExpired.ctx, { meetingId: MEETING_ID })).rejects.toMatchObject({
        code: 'MEETING_NOT_FOUND',
        status: 404,
      });
      expect(hExpired.runCalls).toHaveLength(0);

      const hTransferred = createHarness({
        meeting: defaultMeeting({ recorder_user_id: RECORDER_ID }),
        postLockMeeting: defaultMeeting({ recorder_user_id: OTHER_USER_ID }),
      });
      await expect(followupNoteStart.handler(hTransferred.ctx, { meetingId: MEETING_ID })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        status: 403,
      });
      expect(hTransferred.runCalls).toHaveLength(0);
    });
  });

  describe('4. Bounded candidates(), deterministic party ordering, NFC names, and LIMIT 1 stageAvailable()', () => {
    it('applies LIMIT 200 on meeting_reader and meeting_link, preserves meeting_link party order, and NFC-cleans recipient names', async () => {
      const nfdVietnamese = 'Nguye\u0302\u0303n \u200b Va\u0306n\nAn\u202e';
      const nfdCompany = 'Co\u0302ng\t\tty  Kha\u0301ch\u200b B';

      const h = createHarness({
        readers: [ATTENDEE_B_ID, ATTENDEE_A_ID],
        // Deliberately return member profiles in reverse order to verify deterministic reader order.
        memberProfiles: [
          { user_id: ATTENDEE_A_ID, email: 'an@ludy.test', display_name: nfdVietnamese },
          { user_id: ATTENDEE_B_ID, email: 'binh@ludy.test', display_name: 'Bi\u0300nh' },
        ],
        // Links ordered [B, C, A], while party table returns heap order [C, A, B].
        linkedPartyIds: [PARTY_B_ID, PARTY_C_ID, PARTY_A_ID],
        parties: [
          { id: PARTY_C_ID, name: 'Khach C', email: 'c@client.test' },
          { id: PARTY_A_ID, name: 'Khach A', email: 'a@client.test' },
          { id: PARTY_B_ID, name: nfdCompany, email: 'b@client.test' },
        ],
      });

      const draft = await followupDraft.handler(h.queryCtx, { meetingId: MEETING_ID });

      const readerQuery = h.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting_reader"'));
      const linkQuery = h.queries.find((q) => q.sql.toLowerCase().includes('from "ludy_meetings"."meeting_link"'));
      expect(readerQuery?.sql.toLowerCase()).toContain('limit');
      expect(readerQuery?.parameters).toContain(FOLLOWUP_CANDIDATE_QUERY_LIMIT);
      expect(linkQuery?.sql.toLowerCase()).toContain('limit');
      expect(linkQuery?.parameters).toContain(FOLLOWUP_CANDIDATE_QUERY_LIMIT);

      expect(draft.recipients.map((r) => [r.kind, r.id, r.name, r.email])).toEqual([
        ['attendee', ATTENDEE_B_ID, 'Bình', 'binh@ludy.test'],
        ['attendee', ATTENDEE_A_ID, 'Nguyễn Văn An', 'an@ludy.test'],
        ['party', PARTY_B_ID, 'Công ty Khách B', 'b@client.test'],
        ['party', PARTY_C_ID, 'Khach C', 'c@client.test'],
        ['party', PARTY_A_ID, 'Khach A', 'a@client.test'],
      ]);
      for (const r of draft.recipients) {
        expect(r.name).toBe(r.name.normalize('NFC'));
      }
      expect(cleanRecipientName(nfdVietnamese)).toBe('Nguyễn Văn An');
    });

    it('uses bounded LIMIT 1 probes in stageAvailable() without scanning all action_item rows', async () => {
      // Published view checking hasDraft when draft has a clean result but a tainted action_item.
      const hTaintedDraftItem = createHarness({
        results: [
          defaultPublishedResult(),
          { id: RESULT_DRAFT_ID, stage: 'draft', summary: 'Ban nhap', decisions: [], updated_at: FIXED_UPDATED_AT, tainted: false },
        ],
        actionItems: [
          defaultPublishedItem(),
          { id: ITEM_DRAFT_ID, stage: 'draft', title: 'Viec nhap', who_drafted: null, when_drafted: null, updated_at: FIXED_UPDATED_AT, tainted: true },
        ],
      });

      const draft1 = await followupDraft.handler(hTaintedDraftItem.queryCtx, { meetingId: MEETING_ID });
      expect(draft1.hasPublished).toBe(true);
      expect(draft1.hasDraft).toBe(false);
      expect(hTaintedDraftItem.getMaxInFlight()).toBe(1);

      const draftStageItemQueries = hTaintedDraftItem.queries.filter(
        (q) => q.sql.toLowerCase().includes('from "ludy_meetings"."action_item"') && q.parameters[2] === 'draft',
      );
      expect(draftStageItemQueries.length).toBeGreaterThan(0);
      for (const q of draftStageItemQueries) {
        expect(q.sql.toLowerCase()).toContain('limit');
        expect(q.parameters[q.parameters.length - 1]).toBe(1);
      }

      // Draft view checking hasPublished when published has only an action_item (no meeting_result).
      const hPublishedItemOnly = createHarness({
        results: [
          { id: RESULT_DRAFT_ID, stage: 'draft', summary: 'Ban nhap sach', decisions: [], updated_at: FIXED_UPDATED_AT, tainted: false },
        ],
        actionItems: [defaultPublishedItem()],
      });

      const draft2 = await followupDraft.handler(hPublishedItemOnly.queryCtx, { meetingId: MEETING_ID, stage: 'draft' });
      expect(draft2.stage).toBe('draft');
      expect(draft2.hasDraft).toBe(true);
      expect(draft2.hasPublished).toBe(true);

      const pubProbeQueries = hPublishedItemOnly.queries.filter(
        (q) => q.sql.toLowerCase().includes('from "ludy_meetings"."action_item"') && q.parameters[2] === 'published',
      );
      expect(pubProbeQueries).toHaveLength(1);
      expect(pubProbeQueries[0]?.sql.toLowerCase()).toContain('limit');
      expect(pubProbeQueries[0]?.parameters.at(-1)).toBe(1);
    });
  });

  describe('5. Code-point-safe cleanOrgName() and safeParse on minutes_version.body', () => {
    it('slices orgName safely on Unicode code-point boundaries, NFC-normalizes, trims, and stays valid for zFollowupMail', () => {
      const crossingBoundary = `${'a'.repeat(199)}🚀z`;
      const slicedCrossing = cleanOrgName(crossingBoundary);
      expect(hasLoneSurrogate(slicedCrossing)).toBe(false);
      expect(slicedCrossing).toBe('a'.repeat(199));
      expect(slicedCrossing.length).toBeLessThanOrEqual(200);

      const exactFit = `${'a'.repeat(198)}🚀z`;
      const slicedExact = cleanOrgName(exactFit);
      expect(hasLoneSurrogate(slicedExact)).toBe(false);
      expect(slicedExact).toBe(`${'a'.repeat(198)}🚀`);
      expect(slicedExact.length).toBe(200);

      const manyAstrals = '🚀'.repeat(150);
      const slicedAstrals = cleanOrgName(manyAstrals);
      expect(hasLoneSurrogate(slicedAstrals)).toBe(false);
      expect(slicedAstrals.length).toBeLessThanOrEqual(200);

      const trailingSpaceAtLimit = `${'a'.repeat(199)} b`;
      expect(cleanOrgName(trailingSpaceAtLimit)).toBe('a'.repeat(199));

      const nfdDirty = '  Co\u0302ng\u200b ty\nTNHH  ';
      const cleaned = cleanOrgName(nfdDirty);
      expect(cleaned).toBe('Công ty TNHH');
      expect(cleaned).toBe(cleaned.normalize('NFC'));

      // Verify result satisfies zFollowupMail schema max(200) check.
      const mailCheck = zFollowupMail.safeParse({
        style: 'personal_note',
        lang: 'vi',
        org: slicedAstrals,
        batch: RUN_ID,
        body: 'Cam on ban da hop cung nhom.',
      });
      expect(mailCheck.success).toBe(true);
    });

    it('throws MINUTES_VERSION_INCOMPLETE (409) instead of unhandled ZodError when stored minutes_version.body is corrupt', async () => {
      const corruptBodies: unknown[] = [null, { broken: true }, 'not-json-array', [{ key: 'summary' }]];

      for (const body of corruptBodies) {
        const h = createHarness({
          versions: [
            {
              id: VERSION_EN_ID,
              language: 'en',
              source_hash: 'deadbeef',
              published_at: FIXED_UPDATED_AT,
              body,
            },
          ],
        });

        let caught: unknown;
        try {
          await followupDraft.handler(h.queryCtx, { meetingId: MEETING_ID, versionLanguage: 'en' });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(DomainError);
        expect(caught).toMatchObject({
          code: 'MINUTES_VERSION_INCOMPLETE',
          status: 409,
        });
        expect((caught as DomainError).message).toContain('body');
        expect(h.getMaxInFlight()).toBe(1);
      }
    });
  });
});
