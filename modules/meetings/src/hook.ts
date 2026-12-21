// SPDX-License-Identifier: AGPL-3.0-only
// A member's own webhook for the minutes they publish (meetings integrations A6, issue #3164, plan docs/plan/meetings-integrations.md section 4.5).
//
// - The member sets one https address, ticks the fields and gets a secret once; every time they publish a result (meetings.result.publish) one signed POST is stored for that address in the
//   recorder's own transaction and sent at least once by the worker (apps/kernel/src/meeting-hook.ts), through the egress guard. No model touches it: what leaves is what the person approved.
// - The secret never passes through a command in the clear: the API makes it, seals it with the credential broker and hands the command only the envelope; the audit rows name the host and the
//   fields, never the address, the secret or any text.
// - The body is built only by meetingHookBody (packages/kernel-contract/src/meeting-hook-body.ts), here from rows the recorder reads under row security, and checked again by the database
//   (ludy_meetings.hook_body_ok). The system context cannot read meetings, so the body is built at publish and kept only while the delivery is queued.
// - The owner's switch (ludy_kernel.tenant.meeting_hooks, off by default) gates all of it; turning it off drops every queued delivery in the same transaction.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  MEETING_HOOK_FIELDS,
  mcpWakeUrlProblem,
  meetingHookBody,
  zMeetingHookEventRef,
  zMeetingHookNone,
  zMeetingHookRecord,
  zMeetingHookRotateCommand,
  zMeetingHookSetCommand,
  zMeetingHooksSwitch,
  zMeetingHookTargetRef,
  type MeetingHookField,
  type MeetingHookView, type MeetingHookDeliveryRow, type MeetingHookTargetRow } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, hasFreshMfa, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { ROLES } from './transcript.ts';

type Trx = QueryContext['trx'];

const MIN_ISO_INSTANT_MS = Date.parse('0001-01-01T00:00:00.000Z');
const MAX_ISO_INSTANT_MS = Date.parse('9999-12-31T23:59:59.999Z');
const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const PLAIN_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

// Strip lone surrogates (\p{Cs}), control chars (\p{Cc}), invisible/bidi/format chars (\p{Cf}), Unicode Tags (U+E0000..U+E007F), and U+034F (CGJ, kept outside [...] for lint).
const LONE_SURROGATE_RE = /\p{Cs}+/gu;
const INLINE_BREAK_RE = /[\r\n\t\v\f\u0085\u2028\u2029]+/g;
const UNSAFE_INLINE_RE = /(?:[\p{Cc}\p{Cf}\u{e0000}-\u{e007f}]|\u034f)+/gu;
const UNSAFE_MULTILINE_RE = /(?:(?!\n)\p{Cc}|[\p{Cf}\u{e0000}-\u{e007f}]|\u034f)+/gu;
const UNSAFE_URL_CHARS_RE = /[\s\p{Cc}\p{Cf}\p{Cs}]/u;

const ALLOWED_HOOK_FIELDS = new Set<string>(MEETING_HOOK_FIELDS);
const MAX_DECISIONS = 50;
const MAX_ACTION_ITEMS = 100;

export const MEETING_HOOK_ORG_LOCK_PREFIX = 'meetings.hook.org';

function isValidInstantDate(value: Date): boolean {
  const ms = value.getTime();
  return Number.isFinite(ms) && ms >= MIN_ISO_INSTANT_MS && ms <= MAX_ISO_INSTANT_MS;
}

function isValidGregorianDate(year: number, month: number, day: number): boolean {
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(0);
  check.setUTCFullYear(year, month - 1, day);
  check.setUTCHours(0, 0, 0, 0);
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}

/** Canonical lowercase UUID normalizer for strict lowercase zId matching and advisory lock keys. */
export function normalizeUuid(id: string): string {
  return id.trim().toLowerCase();
}

/** Deterministic clock helper compatible with both CommandContext (ctx.now) and QueryContext (wall-clock fallback). */
export function clockNow(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined }): Date {
  if (ctx.now instanceof Date && isValidInstantDate(ctx.now)) return ctx.now;
  const fallback = new Date();
  return isValidInstantDate(fallback) ? fallback : new Date(0);
}

/** Formats a Date or ISO timestamp into a strict 4-digit-year UTC ISO instant, or null if invalid or out of range. */
export function formatInstant(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  let parsed: Date;
  if (value instanceof Date) {
    parsed = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    parsed = new Date(trimmed);
  } else {
    return null;
  }
  if (!isValidInstantDate(parsed)) return null;
  const formatted = parsed.toISOString();
  return ISO_INSTANT_RE.test(formatted) ? formatted : null;
}

/** Sanitizes text for Postgres ::jsonb persistence (strips NUL/controls, lone surrogates, bidi/invisible chars, NFC-normalizes Vietnamese) and caps to UTF-16 length without splitting surrogate pairs. */
export function clamp(text: string, max: number, multiline = false): string {
  if (max <= 0 || text.length === 0) return '';
  const cleaned = multiline
    ? text
        .replace(LONE_SURROGATE_RE, '')
        .replace(/\r\n?|\u0085|\u2028|\u2029/g, '\n')
        .replace(/\t+/g, ' ')
        .replace(UNSAFE_MULTILINE_RE, '')
    : text.replace(LONE_SURROGATE_RE, '').replace(INLINE_BREAK_RE, ' ').replace(UNSAFE_INLINE_RE, '');
  const normalized = cleaned.normalize('NFC').trim();
  if (normalized.length === 0) return '';
  let cut = normalized.slice(0, max);
  if (cut.length > 0) {
    const lastCode = cut.charCodeAt(cut.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      cut = cut.slice(0, -1);
    }
  }
  return cut.trimEnd();
}

/** Trims, validates, and canonicalizes a webhook HTTPS URL before persistence. */
export function normalizeHookUrl(raw: string): { href: string; hostname: string } {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.includes('#') || UNSAFE_URL_CHARS_RE.test(trimmed) || mcpWakeUrlProblem(trimmed) !== null) {
    throw new DomainError('INVALID', 422, 'Địa chỉ nhận phải là https, dùng tên miền công khai, cổng 443, không kèm tài khoản');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DomainError('INVALID', 422, 'Địa chỉ nhận phải là https, dùng tên miền công khai, cổng 443, không kèm tài khoản');
  }
  const href = parsed.href;
  if (href.includes('#') || mcpWakeUrlProblem(href) !== null) {
    throw new DomainError('INVALID', 422, 'Địa chỉ nhận phải là https, dùng tên miền công khai, cổng 443, không kèm tài khoản');
  }
  return { href, hostname: parsed.hostname };
}

/** Rejects unknown fields, deduplicates, and returns fields in canonical MEETING_HOOK_FIELDS order. */
export function normalizeHookFields(fields: readonly string[]): MeetingHookField[] {
  const seen = new Set<string>();
  for (const field of fields) {
    if (!ALLOWED_HOOK_FIELDS.has(field)) {
      throw new DomainError('INVALID', 422, 'Địa chỉ nhận hoặc các mục gửi không hợp lệ');
    }
    seen.add(field);
  }
  return MEETING_HOOK_FIELDS.filter((f) => seen.has(f));
}

/** Canonical case-folded advisory lock key serializing org-scoped switch, hook mutations, tests, and publish enqueues. */
export function meetingHookOrgLockKey(orgId: string): string {
  return `${MEETING_HOOK_ORG_LOCK_PREFIX}:${normalizeUuid(orgId)}`;
}

async function lockMeetingHookOrg(trx: Trx, orgId: string): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${meetingHookOrgLockKey(orgId)}, 0))`.execute(trx);
}

/**
 * Acquires the per-org meeting hook advisory lock before republish UPDATEs on meeting_result fire hook_drop_queued,
 * keeping a strict lock order (meetings.hook.org -> hook_delivery) against concurrent switch-off / hook mutations.
 * Skips the lock when the org switch is off (zero queued deliveries exist).
 */
export async function lockMeetingHookOrgIfEnabled(trx: Trx, orgId: string): Promise<void> {
  const canonicalOrgId = normalizeUuid(orgId);
  const tenant = await trx.selectFrom('ludy_kernel.tenant').select(['meeting_hooks']).where('org_id', '=', canonicalOrgId).executeTakeFirst();
  if (tenant?.meeting_hooks === true) {
    await lockMeetingHookOrg(trx, canonicalOrgId);
  }
}

function isBenignHookEnqueueRace(error: unknown): boolean {
  const err = error as { message?: unknown; code?: unknown; constraint?: unknown } | null;
  const message = typeof err?.message === 'string' ? err.message : '';
  const code = typeof err?.code === 'string' ? err.code : '';
  const constraint = typeof err?.constraint === 'string' ? err.constraint : '';
  if (message === 'MEETING_HOOK_NOT_FOUND' || message === 'MEETING_HOOKS_OFF') return true;
  if (code === '23503' && (constraint === 'hook_delivery_hook_fk' || message.includes('hook_delivery_hook_fk'))) return true;
  return false;
}

function hookError(error: unknown): never {
  const message = (error as { message?: unknown } | null)?.message;
  switch (message) {
    case 'MEETING_HOOKS_OFF':
      throw new DomainError('MEETING_HOOKS_OFF', 409, 'Chủ sở hữu tổ chức chưa cho phép thành viên gửi biên bản tới địa chỉ riêng');
    case 'MEETING_HOOK_FORBIDDEN':
      throw new DomainError('FORBIDDEN', 403, 'Bạn không cài được địa chỉ nhận biên bản trong tổ chức này');
    case 'MEETING_HOOKS_FORBIDDEN':
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu tổ chức mới bật hoặc tắt được việc gửi biên bản tới địa chỉ riêng');
    case 'MEETING_HOOK_NOT_FOUND':
      throw new DomainError('MEETING_HOOK_NOT_FOUND', 404, 'Bạn chưa có địa chỉ nhận biên bản, hoặc địa chỉ này đang tắt');
    case 'MEETING_HOOK_TOO_SOON':
      throw new DomainError('MEETING_HOOK_TOO_SOON', 429, 'Gửi thử được một lần mỗi phút và tối đa mười lần mỗi giờ');
    case 'MEETING_HOOK_INVALID':
      throw new DomainError('INVALID', 422, 'Địa chỉ nhận hoặc các mục gửi không hợp lệ');
    default:
      throw error;
  }
}

function userOnly(ctx: CommandContext | QueryContext | { actor: CommandContext['actor'] }, what: string): void {
  if (ctx.actor.type !== 'user' || ctx.actor.mcp || typeof ctx.actor.userId !== 'string' || ctx.actor.userId.trim() === '') {
    throw new DomainError('FORBIDDEN', 403, `Chỉ người dùng mới ${what}`);
  }
}

// An address is where meeting text leaves the deployment: a member with a second factor sets it with a fresh one (ADR-0047 point 10).
function stepUp(ctx: CommandContext, what: string): void {
  if (ctx.actor.type === 'user' && ctx.actor.aal === 'aal2' && !hasFreshMfa(ctx.actor)) {
    throw new DomainError('STEP_UP_REQUIRED', 403, `Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để ${what}`);
  }
}

const sealedOf = (c: { keyId: string; envelope: string }) => JSON.stringify({ keyId: c.keyId, envelope: c.envelope });

// ---------------------------------------------------------------------------------------------------------------------------------------------
// The member's setup
// ---------------------------------------------------------------------------------------------------------------------------------------------
type HookRow = {
  url: string;
  fields: string[];
  enabled: boolean;
  paused_reason: 'failing' | null;
  secret_hint: string;
  previous_until: Date | string | null;
  failing_since: Date | string | null;
  consecutive_failures: number;
  last_delivery_at: Date | string | null;
  last_status: 'sent' | 'failed' | null;
  created_at: Date | string | null;
};

async function readHook(trx: Trx, fallbackIso: string): Promise<MeetingHookView | null> {
  const { rows } = await sql<HookRow>`SELECT url, fields, enabled, paused_reason, secret_hint, previous_until, failing_since, consecutive_failures, last_delivery_at, last_status, created_at FROM ludy_meetings.hook_get()`
    .execute(trx)
    .catch(hookError);
  const r = rows[0];
  if (!r) return null;
  const fields = Array.isArray(r.fields) ? MEETING_HOOK_FIELDS.filter((f) => r.fields.includes(f)) : [];
  const consecutiveFailures = Number.isFinite(r.consecutive_failures) && r.consecutive_failures >= 0 ? Math.trunc(r.consecutive_failures) : 0;
  return {
    url: r.url,
    fields,
    enabled: Boolean(r.enabled),
    pausedReason: r.paused_reason === 'failing' ? 'failing' : null,
    secretHint: r.secret_hint,
    previousUntil: formatInstant(r.previous_until),
    failingSince: formatInstant(r.failing_since),
    consecutiveFailures,
    lastDeliveryAt: formatInstant(r.last_delivery_at),
    lastStatus: r.last_status === 'sent' || r.last_status === 'failed' ? r.last_status : null,
    createdAt: formatInstant(r.created_at) ?? fallbackIso,
  };
}

export interface MeetingHookStateRead {
  switchOn: boolean;
  hook: MeetingHookView | null;
}

// The card's state for the member: the owner's switch and the member's own webhook (the secret never). Every member who records reads it.
export const meetingHookGet = defineQuery({
  name: 'meetings.hook.get',
  input: zMeetingHookNone,
  access: ROLES,
  handler: async (ctx): Promise<MeetingHookStateRead> => {
    userOnly(ctx, 'xem được địa chỉ nhận biên bản');
    const orgId = normalizeUuid(ctx.orgId);
    const tenant = await ctx.trx.selectFrom('ludy_kernel.tenant').select(['meeting_hooks']).where('org_id', '=', orgId).executeTakeFirst();
    const hook = await readHook(ctx.trx, clockNow(ctx).toISOString());
    return { switchOn: tenant?.meeting_hooks === true, hook };
  },
});

export const meetingHookSet = defineCommand({
  name: 'meetings.hook.set',
  input: zMeetingHookSetCommand,
  risk: 'R2',
  // The text the member ticked leaves the deployment for the address they set, once a result is published.
  sideEffect: 'external',
  access: ROLES,
  handler: async (ctx, input) => {
    userOnly(ctx, 'cài được địa chỉ nhận biên bản');
    stepUp(ctx, 'cài địa chỉ nhận biên bản');
    const url = normalizeHookUrl(input.url);
    const fields = normalizeHookFields(input.fields);
    await lockMeetingHookOrg(ctx.trx, ctx.orgId);
    const { rows } = await sql<{ created: boolean }>`
      SELECT ludy_meetings.hook_put(${url.href}, ${sealedOf(input.credential)}::jsonb, ${input.credential.hint}, ${fields}::text[], ${input.enabled}) AS created`
      .execute(ctx.trx)
      .catch(hookError);
    const created = rows[0]?.created === true;
    // The host, the fields and the state: never the address (it can carry a token in its path), a secret or the sealed envelope.
    ctx.audit({ host: url.hostname, fields, enabled: input.enabled, created });
    return { created };
  },
});

export const meetingHookRotate = defineCommand({
  name: 'meetings.hook.rotate_secret',
  input: zMeetingHookRotateCommand,
  risk: 'R2',
  sideEffect: 'internal',
  access: ROLES,
  handler: async (ctx, input) => {
    userOnly(ctx, 'đổi được khóa bí mật của địa chỉ nhận biên bản');
    stepUp(ctx, 'đổi khóa bí mật');
    const { rows } = await sql<{ rotated: boolean }>`SELECT ludy_meetings.hook_rotate(${sealedOf(input.credential)}::jsonb, ${input.credential.hint}) AS rotated`.execute(ctx.trx).catch(hookError);
    if (rows[0]?.rotated !== true) throw new DomainError('MEETING_HOOK_NOT_FOUND', 404, 'Bạn chưa có địa chỉ nhận biên bản');
    ctx.audit({ hint: input.credential.hint });
    return { rotated: true as const };
  },
});

export const meetingHookClear = defineCommand({
  name: 'meetings.hook.clear',
  input: zMeetingHookNone,
  risk: 'R2',
  sideEffect: 'internal',
  access: ROLES,
  handler: async (ctx) => {
    userOnly(ctx, 'gỡ được địa chỉ nhận biên bản');
    await lockMeetingHookOrg(ctx.trx, ctx.orgId);
    const { rows } = await sql<{ cleared: boolean }>`SELECT ludy_meetings.hook_clear() AS cleared`.execute(ctx.trx).catch(hookError);
    if (rows[0]?.cleared !== true) throw new DomainError('MEETING_HOOK_NOT_FOUND', 404, 'Bạn chưa có địa chỉ nhận biên bản');
    ctx.audit({});
    return { cleared: true as const };
  },
});

// "Gửi thử": stores a `ping` for the member's own address (the sweep hands it to the queue within a minute). It carries no meeting data.
export const meetingHookTest = defineCommand({
  name: 'meetings.hook.test',
  input: zMeetingHookNone,
  risk: 'R2',
  sideEffect: 'external',
  access: ROLES,
  handler: async (ctx) => {
    userOnly(ctx, 'gửi thử được tới địa chỉ nhận biên bản');
    stepUp(ctx, 'gửi thử');
    await lockMeetingHookOrg(ctx.trx, ctx.orgId);
    const { rows } = await sql<{ id: string }>`SELECT ludy_meetings.hook_test() AS id`.execute(ctx.trx).catch(hookError);
    const rawEventId = rows[0]?.id;
    if (!rawEventId) throw new DomainError('MEETING_HOOK_NOT_FOUND', 404, 'Bạn chưa có địa chỉ nhận biên bản');
    const eventId = normalizeUuid(rawEventId);
    ctx.audit({ eventId });
    return { eventId, queued: true as const };
  },
});

// The owner's switch (off by default). Turning it off drops every queued delivery of the org in the same transaction, so nothing already stored goes out afterwards. The database's guard
// trigger lets only this command's actors (an owner in the org's own context) change the column.
export const meetingHooksSwitchSet = defineCommand({
  name: 'meetings.hooks.switch.set',
  input: zMeetingHooksSwitch,
  risk: 'R2',
  sideEffect: 'internal',
  access: ['owner'],
  handler: async (ctx, input) => {
    userOnly(ctx, 'bật hoặc tắt được việc gửi biên bản tới địa chỉ riêng');
    stepUp(ctx, 'đổi cài đặt này');
    const orgId = normalizeUuid(ctx.orgId);
    await lockMeetingHookOrg(ctx.trx, orgId);
    const tenant = await ctx.trx.selectFrom('ludy_kernel.tenant').select(['meeting_hooks']).where('org_id', '=', orgId).executeTakeFirst();
    const previous = tenant?.meeting_hooks === true;
    await ctx.trx.updateTable('ludy_kernel.tenant').set({ meeting_hooks: input.on }).where('org_id', '=', orgId).execute().catch(hookError);
    let dropped = 0;
    if (!input.on) {
      const { rows } = await sql<{ n: number }>`SELECT ludy_meetings.hooks_drop_all() AS n`.execute(ctx.trx).catch(hookError);
      dropped = rows[0]?.n ?? 0;
    }
    ctx.audit({ on: input.on, previous, dropped });
    return { on: input.on };
  },
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// At publish: the event for the recorder's own webhook, built here from what they read and just published
// ---------------------------------------------------------------------------------------------------------------------------------------------
export interface PublishedMinutes {
  meetingId: string;
  // The published result's id when this publish carried one (a stable event id), else null.
  resultId: string | null;
  summary: string | null;
  decisions: string[] | null;
  items: Array<{ title: string; whoDrafted: string | null; whenParsed: string | Date | null }>;
}

// The owner and due as the receiver gets them: the owner as said in the meeting (text), the due date the one the system read, a real Gregorian YYYY-MM-DD date.
export function dateOnly(value: string | Date | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    if (!isValidInstantDate(value)) return null;
    return value.toISOString().slice(0, 10);
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const plain = PLAIN_DATE_RE.exec(trimmed);
  if (plain) {
    const year = Number(plain[1]);
    const month = Number(plain[2]);
    const day = Number(plain[3]);
    return isValidGregorianDate(year, month, day) ? `${plain[1]}-${plain[2]}-${plain[3]}` : null;
  }
  const iso = ISO_DATE_PREFIX_RE.exec(trimmed);
  if (iso) {
    const year = Number(iso[1]);
    const month = Number(iso[2]);
    const day = Number(iso[3]);
    if (!isValidGregorianDate(year, month, day)) return null;
    return isValidInstantDate(new Date(trimmed)) ? `${iso[1]}-${iso[2]}-${iso[3]}` : null;
  }
  return null;
}

// Stores the event for the recorder's webhook when there is one to send to: the member has an enabled address, the owner's switch is on and they are still in the org. Called by
// meetings.result.publish in its own transaction, after the result and the items are published, so a publish that fails stores nothing and a stored event is for a publish that happened.
export async function enqueueMinutesHook(ctx: CommandContext, published: PublishedMinutes): Promise<boolean> {
  const meetingId = normalizeUuid(published.meetingId);
  const orgId = normalizeUuid(ctx.orgId);
  // Fast path: skip the org lock and extra round-trips when no hook is standing for this recorder.
  const { rows: initial } = await sql<{ hook_id: string; fields: MeetingHookField[] }>`SELECT hook_id, fields FROM ludy_meetings.hook_for_publish(${meetingId}::uuid)`.execute(ctx.trx);
  if (!initial[0]) return false;

  await lockMeetingHookOrg(ctx.trx, orgId);
  // Re-read under the per-org lock so concurrent switch-off, disable, clear, or field narrowing takes effect before building the body.
  const { rows: found } = await sql<{ hook_id: string; fields: MeetingHookField[] }>`SELECT hook_id, fields FROM ludy_meetings.hook_for_publish(${meetingId}::uuid)`.execute(ctx.trx);
  const hook = found[0];
  if (!hook) return false;
  const hookId = normalizeUuid(hook.hook_id);
  const fieldSet = new Set<string>(Array.isArray(hook.fields) ? hook.fields : []);

  const meeting = await ctx.trx.selectFrom('ludy_meetings.meeting').select(['title', 'started_at', 'length_seconds']).where('org_id', '=', orgId).where('id', '=', meetingId).executeTakeFirst();
  if (!meeting) return false;
  const normalizedResultId = typeof published.resultId === 'string' ? normalizeUuid(published.resultId) : '';
  const eventId = normalizedResultId.length > 0 ? normalizedResultId : randomUUID().toLowerCase();
  const publishedAt = clockNow(ctx).toISOString();
  const startedAt = formatInstant(meeting.started_at) ?? publishedAt;
  const data: Record<string, unknown> = {
    meeting_id: meetingId,
    published_at: publishedAt,
    // A meeting without a valid start time falls back to its deterministic publish instant.
    started_at: startedAt,
    // A length the body cannot carry (the meeting row only requires it to be a whole number of seconds, not a day or less) is sent as null: the webhook never blocks a publish.
    length_seconds: typeof meeting.length_seconds === 'number' && Number.isInteger(meeting.length_seconds) && meeting.length_seconds >= 0 && meeting.length_seconds <= 86400 ? meeting.length_seconds : null,
  };
  if (fieldSet.has('title') && typeof meeting.title === 'string') {
    const title = clamp(meeting.title, 300);
    if (title.length > 0) data.title = title;
  }
  if (fieldSet.has('summary') && typeof published.summary === 'string') {
    const summary = clamp(published.summary, 8000, true);
    if (summary.length > 0) data.summary = summary;
  }
  if (fieldSet.has('decisions') && Array.isArray(published.decisions) && published.decisions.length > 0) {
    const decisions: string[] = [];
    for (const raw of published.decisions) {
      if (typeof raw !== 'string') continue;
      const cleaned = clamp(raw, 1000);
      if (cleaned.length === 0) continue;
      decisions.push(cleaned);
      if (decisions.length >= MAX_DECISIONS) break;
    }
    if (decisions.length > 0) data.decisions = decisions;
  }
  if (fieldSet.has('action_items') && Array.isArray(published.items) && published.items.length > 0) {
    const actionItems: Array<{ text: string; owner: string | null; due: string | null }> = [];
    for (const item of published.items) {
      if (!item || typeof item.title !== 'string') continue;
      const text = clamp(item.title, 300);
      if (text.length === 0) continue;
      const cleanedOwner = typeof item.whoDrafted === 'string' ? clamp(item.whoDrafted, 200) : '';
      actionItems.push({
        text,
        owner: cleanedOwner.length > 0 ? cleanedOwner : null,
        due: dateOnly(item.whenParsed),
      });
      if (actionItems.length >= MAX_ACTION_ITEMS) break;
    }
    if (actionItems.length > 0) data.action_items = actionItems;
  }
  // The strict builder: a key or a value that does not fit is refused. The webhook is optional and never blocks the minutes: a body that cannot be built stores nothing and the publish goes on.
  let text: string;
  try {
    text = meetingHookBody({ id: eventId, type: 'meeting.result_published', created_at: publishedAt, org: orgId, data });
  } catch {
    return false;
  }
  await sql`SAVEPOINT meeting_hook_enqueue`.execute(ctx.trx);
  try {
    const { rows } = await sql<{ stored: boolean }>`
      SELECT ludy_meetings.hook_enqueue_publish(${eventId}::uuid, ${hookId}::uuid, ${meetingId}::uuid, ${text}::jsonb) AS stored`
      .execute(ctx.trx);
    await sql`RELEASE SAVEPOINT meeting_hook_enqueue`.execute(ctx.trx);
    return rows[0]?.stored === true;
  } catch (error: unknown) {
    if (isBenignHookEnqueueRace(error)) {
      await sql`ROLLBACK TO SAVEPOINT meeting_hook_enqueue`.execute(ctx.trx);
      await sql`RELEASE SAVEPOINT meeting_hook_enqueue`.execute(ctx.trx);
      return false;
    }
    try {
      await sql`ROLLBACK TO SAVEPOINT meeting_hook_enqueue`.execute(ctx.trx);
      await sql`RELEASE SAVEPOINT meeting_hook_enqueue`.execute(ctx.trx);
    } catch {
      // Connection or transaction already aborted; rethrow the original error below.
    }
    hookError(error);
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// The delivery's own steps: commands and queries of the system actor, run by the worker's sweep and delivery job in the org's system context. None is a procedure of the contract,
// and no user, agent or MCP grant reaches any of them. The address and the secret are never an input of any of them.
// ---------------------------------------------------------------------------------------------------------------------------------------------
function systemOnly(ctx: { actor: CommandContext['actor'] }, what: string): void {
  if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, `Chỉ hệ thống mới ${what}`);
}

export const meetingHookQueued = defineCommand({
  name: 'meetings.hook.queued',
  input: zMeetingHookEventRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    systemOnly(ctx, 'ghi nhận lần chuyển vào hàng đợi');
    const eventId = normalizeUuid(input.id);
    const { rows } = await sql<{ done: boolean }>`SELECT ludy_meetings.hook_touch(${eventId}::uuid) AS done`.execute(ctx.trx).catch(hookError);
    return { id: eventId, touched: rows[0]?.done === true };
  },
});

export const meetingHookRecord = defineCommand({
  name: 'meetings.hook.record',
  runsWhenOff: 'records what a meeting hook delivery answered, so a call already made is not lost when the app is switched off',
  input: zMeetingHookRecord,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input) => {
    systemOnly(ctx, 'ghi nhận kết quả một lần gửi');
    const eventId = normalizeUuid(input.id);
    const { rows } = await sql<{ done: boolean }>`SELECT ludy_meetings.hook_record(${eventId}::uuid, ${input.outcome}, ${input.code ?? null}::int) AS done`.execute(ctx.trx).catch(hookError);
    const done = rows[0]?.done === true;
    // The outcome and the receiver's status code: never the answer, which is not read, and never the body, which is wiped here.
    ctx.audit({ eventId, outcome: input.outcome, code: input.code ?? null, settled: done });
    return { id: eventId, recorded: done };
  },
});

// What the delivery job reads: the delivery by its event id (its body is what the receiver gets), and the address and sealed secrets of the hook while it stands.
export const meetingHookDelivery = defineQuery({
  name: 'meetings.hook.delivery',
  input: zMeetingHookEventRef,
  access: 'system',
  handler: async (ctx, input): Promise<MeetingHookDeliveryRow | null> => {
    systemOnly(ctx, 'đọc một lần gửi biên bản đang chờ');
    const orgId = normalizeUuid(ctx.orgId);
    const eventId = normalizeUuid(input.id);
    const { rows } = await sql<{ id: string; hook_id: string; type: MeetingHookDeliveryRow['type']; body: Record<string, unknown> | null; status: MeetingHookDeliveryRow['status']; attempts: number }>`
      SELECT id, hook_id, type, body, status, attempts FROM ludy_meetings.hook_delivery_get(${orgId}::uuid, ${eventId}::uuid)`.execute(ctx.trx);
    const r = rows[0];
    return r ? { id: normalizeUuid(r.id), hookId: normalizeUuid(r.hook_id), type: r.type, body: r.body, status: r.status, attempts: r.attempts } : null;
  },
});

export const meetingHookTarget = defineQuery({
  name: 'meetings.hook.target',
  input: zMeetingHookTargetRef,
  access: 'system',
  handler: async (ctx, input): Promise<MeetingHookTargetRow | null> => {
    systemOnly(ctx, 'đọc địa chỉ nhận biên bản');
    const hookId = normalizeUuid(input.hookId);
    const { rows } = await sql<{ user_id: string; url: string; secret_sealed: { keyId: string; envelope: string }; previous_sealed: { keyId: string; envelope: string } | null }>`
      SELECT user_id, url, secret_sealed, previous_sealed FROM ludy_meetings.hook_target(${hookId}::uuid)`.execute(ctx.trx);
    const r = rows[0];
    return r ? { userId: normalizeUuid(r.user_id), url: r.url, sealed: r.secret_sealed, previous: r.previous_sealed } : null;
  },
});

export const hookCommands = [meetingHookSet, meetingHookRotate, meetingHookClear, meetingHookTest, meetingHooksSwitchSet, meetingHookQueued, meetingHookRecord];
export const hookQueries = [meetingHookGet, meetingHookDelivery, meetingHookTarget];
