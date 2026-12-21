// SPDX-License-Identifier: AGPL-3.0-only
// Source and visibility queries for event-driven Dy Action Bundles on published deal-linked meetings (#9313).
// Preserves ADR-0031 module isolation (`modules/crm` never queries `ludy_meetings.*`) and ADR-0047 point 7
// (`visibility = 'org'`, unexpired `text_retention_date`, published summary/decisions, outward-safe action items,
// and caller-RLS visibility + deal-link checks).
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import { computeMeetingMinutesVersion, parseMeetingActionPairs } from '@ludy/kernel';
import {
  holdsContactDetail,
  MINUTES_PUBLISHED_EVENT,
  zDyBundleMeetingSourceInput,
  zDyBundleMeetingVisibleForUserInput,
  zMinutesPublishedEvent,
  type DyBundleMeetingSource,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { lockDyBundleMeeting } from './followup-erase.ts';
import { vnDay } from './retention.ts';
import { clockNow, stripUnsafeUnicode } from './transcript.ts';

const ALL_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MAX_HELPER_BATCH_IDS = 200;
const MIN_VALID_DATE_MS = Date.parse('0001-01-01T00:00:00Z');
// Keep the +7h Vietnam offset inside 9999-12-31 so vnDay never throws RangeError or leaves 4-digit YYYY-MM-DD.
const MAX_VALID_DATE_MS = Date.parse('9999-12-31T16:59:59.999Z');

/** Canonicalizes a UUID string (trim + lowercase) for consistent SQL, lock ordering, and map/set keys. */
export function canonicalUuid(raw: string): string {
  return raw.trim().toLowerCase();
}

/** Canonicalizes, deduplicates (preserving first-seen order), and caps a UUID list to `max` unique non-empty entries. */
export function canonicalizeUuidList(ids: readonly string[], max = MAX_HELPER_BATCH_IDS): string[] {
  const limit = Math.max(0, Math.trunc(max));
  if (limit === 0) return [];
  const seen = new Set<string>();
  for (const raw of ids) {
    if (typeof raw !== 'string') continue;
    const id = canonicalUuid(raw);
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    if (seen.size >= limit) break;
  }
  return [...seen];
}

/** Parses a Date or timestamp string into a valid in-range Date (`0001-01-01`..`9999-12-31T16:59:59.999Z`), or `null` when invalid. */
export function parseValidDate(value: unknown): Date | null {
  let d: Date;
  if (value instanceof Date) {
    d = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    d = new Date(trimmed);
  } else {
    return null;
  }
  const ms = d.getTime();
  return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS ? d : null;
}

/** Converts a Date or timestamp string to a canonical ISO 8601 UTC string, or `null` without throwing on invalid input. */
export function toSafeIsoTimestamp(value: unknown): string | null {
  const parsed = parseValidDate(value);
  return parsed ? parsed.toISOString() : null;
}

/** Strips lone UTF-16 surrogates, C0/C1 controls, BiDi overrides, and invisible format characters, normalizes NFC, and collapses whitespace. */
export function sanitizeBundleText(value: string): string {
  if (typeof value !== 'string') return '';
  return stripUnsafeUnicode(value).replace(/\s+/gu, ' ').trim();
}

/** Sanitizes bundle prose and truncates safely by Unicode code points without splitting surrogate pairs. */
export function cut(value: string, max: number): string {
  if (max <= 0) return '';
  const cleaned = sanitizeBundleText(value);
  if (cleaned === '') return '';
  return Array.from(cleaned).slice(0, max).join('').trim();
}

function sanitizeOutwardList(raw: unknown, maxTextLen: number, maxItems: number): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const cleaned = sanitizeBundleText(entry);
    if (cleaned === '') continue;
    const truncated = Array.from(cleaned).slice(0, maxTextLen).join('').trim();
    if (truncated === '') continue;
    // Check sanitized full text first (closes zero-width/BiDi obfuscation and truncation-split bypasses),
    // plus truncated output and raw input (closes control-byte token-gluing edge cases).
    if (holdsContactDetail(cleaned) || (truncated !== cleaned && holdsContactDetail(truncated)) || holdsContactDetail(entry)) {
      continue;
    }
    out.push(truncated);
    if (out.length >= maxItems) break;
  }
  return out;
}

export const dyBundleMeetingSourceQuery = defineQuery({
  name: 'meetings.dy_bundle.source',
  input: zDyBundleMeetingSourceInput,
  access: 'system',
  handler: async (ctx, input): Promise<DyBundleMeetingSource | null> => {
    if (ctx.actor.type !== 'system') return null;
    const now = clockNow(ctx);
    let meetingId: string;
    let publishedAt: string;
    if ('eventId' in input) {
      const eventId = canonicalUuid(input.eventId);
      const ev = await ctx.trx
        .selectFrom('ludy_kernel.outbox_event')
        .select(['type', 'payload'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', eventId)
        .executeTakeFirst();
      if (!ev || ev.type !== MINUTES_PUBLISHED_EVENT) return null;
      const parsed = zMinutesPublishedEvent.safeParse(ev.payload);
      if (!parsed.success) return null;
      meetingId = canonicalUuid(parsed.data.meetingId);
      publishedAt = toSafeIsoTimestamp(parsed.data.publishedAt) ?? now.toISOString();
    } else {
      meetingId = canonicalUuid(input.meetingId);
      publishedAt = now.toISOString();
    }

    const roRes = await sql<{ ro: string | null }>`
      SELECT pg_catalog.current_setting('transaction_read_only', true) AS ro`.execute(ctx.trx);
    if (roRes.rows[0]?.ro !== 'on') {
      // Hold SHARED meeting lock before dy_bundle_meeting_source (m -> r) so writable callers (stage / invalidate_republished)
      // serialize strictly with publish / redact / delete / shred in canonical lock order.
      await lockDyBundleMeeting(ctx.trx, ctx.orgId, meetingId, 'read');
    }

    const { rows } = await sql<{
      minutes: {
        meetingId: string;
        title: string;
        startedAt: string | null;
        createdAt: string;
        resultId?: unknown;
        resultUpdatedAt?: unknown;
        summary: string;
        decisions: unknown;
        dealIds: unknown;
        actionItemTitles: unknown;
        publishedActionKeys?: unknown;
        snapshotStamp?: unknown;
      };
    }>`
      SELECT minutes
      FROM ludy_meetings.dy_bundle_meeting_source(${ctx.orgId}::uuid, ${meetingId}::uuid)`.execute(ctx.trx);

    const row = rows[0]?.minutes;
    if (!row || typeof row !== 'object') return null;
    const rawDealIds = Array.isArray(row.dealIds) ? row.dealIds : [];
    const dealIds = canonicalizeUuidList(
      rawDealIds.filter((id): id is string => typeof id === 'string'),
      MAX_HELPER_BATCH_IDS,
    );
    if (dealIds.length === 0) return null;

    const decisions = sanitizeOutwardList(row.decisions, 200, 5);
    const actionItems = sanitizeOutwardList(row.actionItemTitles, 200, 5);

    const publishedActionItems = Array.isArray(row.publishedActionKeys)
      ? row.publishedActionKeys
          .filter((entry): entry is [string, string] => Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string')
          .map(([id, itemTitle]) => ({ id: canonicalUuid(id), title: itemTitle }))
      : [];

    const canonicalMeetingId = typeof row.meetingId === 'string' && canonicalUuid(row.meetingId) !== '' ? canonicalUuid(row.meetingId) : meetingId;
    const heldDate = parseValidDate(row.startedAt) ?? parseValidDate(row.createdAt) ?? now;
    const title = cut(typeof row.title === 'string' ? row.title : '', 160);
    const heldOn = vnDay(heldDate);
    const summary = cut(typeof row.summary === 'string' ? row.summary : '', 600);
    const stampObj = row.snapshotStamp && typeof row.snapshotStamp === 'object' ? (row.snapshotStamp as { meetingUpdatedAt?: unknown }) : null;
    const minutesVersion = computeMeetingMinutesVersion({
      meetingId: canonicalMeetingId,
      meetingTitle: typeof row.title === 'string' ? row.title : '',
      meetingUpdatedAt: typeof stampObj?.meetingUpdatedAt === 'string' ? stampObj.meetingUpdatedAt : '',
      resultId: typeof row.resultId === 'string' ? canonicalUuid(row.resultId) : '',
      resultUpdatedAt: typeof row.resultUpdatedAt === 'string' ? row.resultUpdatedAt : '',
      publishedActionItems,
    });
    const sourceVersion = createHash('sha256')
      .update(
        JSON.stringify({
          minutesVersion,
          meetingId: canonicalMeetingId,
          title,
          heldOn,
          summary,
          decisions,
          actionItems,
          dealIds,
          snapshotStamp: row.snapshotStamp ?? null,
        }),
      )
      .digest('hex');
    return {
      meetingId: canonicalMeetingId,
      title,
      heldOn,
      publishedAt,
      dealIds,
      summary,
      decisions,
      actionItems,
      minutesVersion,
      sourceVersion,
    };
  },
});

export interface PublishedMeetingSnapshot {
  id: string;
  title: string;
  publishedAt: string;
  minutesVersion: string;
}

/** Reads atomic published minutes snapshots (title, publishedAt, minutesVersion) for up to 200 unique visible unexpired meetings (#9313). */
export async function readPublishedMeetingSnapshots(
  trx: QueryContext['trx'],
  orgId: string,
  meetingIds: readonly string[],
  now?: Date,
): Promise<Map<string, PublishedMeetingSnapshot>> {
  const uniqueIds = canonicalizeUuidList(meetingIds, MAX_HELPER_BATCH_IDS).sort();
  if (uniqueIds.length === 0) return new Map();
  const todayVn = vnDay(clockNow({ trx, orgId, now }));
  const { rows } = await sql<{
    meeting_id: string;
    meeting_title: string;
    meeting_updated_at: string;
    result_id: string;
    result_updated_at: string;
    published_at: Date | string | null;
    action_items: unknown;
  }>`
    SELECT m.id AS meeting_id,
           m.title AS meeting_title,
           pg_catalog.to_char(m.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS meeting_updated_at,
           r.id AS result_id,
           pg_catalog.to_char(r.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS result_updated_at,
           r.updated_at AS published_at,
           COALESCE((
             SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(a.id, a.title) ORDER BY a.id::text COLLATE "C")
             FROM ludy_meetings.action_item a
             WHERE a.org_id = m.org_id
               AND a.meeting_id = m.id
               AND a.stage = 'published'
               AND a.flags = '[]'::jsonb
           ), '[]'::jsonb) AS action_items
    FROM ludy_meetings.meeting m
    JOIN ludy_meetings.meeting_result r
      ON r.org_id = m.org_id AND r.meeting_id = m.id AND r.stage = 'published'
    WHERE m.org_id = ${orgId}::uuid
      AND m.id = ANY(${uniqueIds}::uuid[])
      AND (m.text_retention_date IS NULL OR m.text_retention_date > ${todayVn}::date)`.execute(trx);
  const snapshots = new Map<string, PublishedMeetingSnapshot>();
  for (const r of rows) {
    const meetingId = canonicalUuid(r.meeting_id);
    const minutesVersion = computeMeetingMinutesVersion({
      meetingId,
      meetingTitle: r.meeting_title,
      meetingUpdatedAt: r.meeting_updated_at,
      resultId: canonicalUuid(r.result_id),
      resultUpdatedAt: r.result_updated_at,
      publishedActionItems: parseMeetingActionPairs(r.action_items),
    });
    const publishedAt = toSafeIsoTimestamp(r.published_at) ?? toSafeIsoTimestamp(r.result_updated_at) ?? '';
    snapshots.set(meetingId, {
      id: meetingId,
      title: r.meeting_title,
      publishedAt,
      minutesVersion,
    });
  }
  return snapshots;
}

/**
 * Caller-RLS check used by CRM dy_bundle commands/queries: returns `${meetingId}:${dealId}` keys
 * for meetings the caller can currently read, that have published minutes within text retention,
 * and (when required) remain linked to that deal, `restrictedKeys` when visibility is not 'org',
 * plus `versionsByKey` carrying canonical published minutes digests for stale-bundle detection.
 */
export const dyBundleMeetingsVisibleForUserQuery = defineQuery({
  name: 'meetings.dy_bundle.visible_for_user',
  input: zDyBundleMeetingVisibleForUserInput,
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<{ visibleKeys: string[]; restrictedKeys: string[]; versionsByKey: Record<string, string> }> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp !== undefined) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới kiểm tra quyền xem cuộc họp');
    }
    if (input.checks.length === 0) return { visibleKeys: [], restrictedKeys: [], versionsByKey: {} };
    const normalizedChecks = input.checks
      .map((c) => ({
        meetingId: canonicalUuid(c.meetingId),
        dealId: canonicalUuid(c.dealId),
        requireDealLink: c.requireDealLink,
      }))
      .filter((c) => c.meetingId !== '' && c.dealId !== '');
    if (normalizedChecks.length === 0) return { visibleKeys: [], restrictedKeys: [], versionsByKey: {} };
    const sortedMeetingIds = [...new Set(normalizedChecks.map((c) => c.meetingId))].sort();
    const todayVn = vnDay(clockNow(ctx));

    let useLockShare = false;
    if (input.lockShare === true) {
      const roRes = await sql<{ ro: string | null }>`
        SELECT pg_catalog.current_setting('transaction_read_only', true) AS ro`.execute(ctx.trx);
      useLockShare = roRes.rows[0]?.ro !== 'on';
    }
    if (useLockShare) {
      // Check reader visibility under SELECT RLS first so unauthorized callers never hold locks, then take
      // transaction-scoped SHARED advisory locks (avoiding FOR SHARE UPDATE RLS rejection on meeting/meeting_result).
      const { rows: readableMeetings } = await sql<{ id: string }>`
        SELECT m.id
        FROM ludy_meetings.meeting m
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.id = ANY(${sortedMeetingIds}::uuid[])
          AND (m.text_retention_date IS NULL OR m.text_retention_date > ${todayVn}::date)
        ORDER BY m.id`.execute(ctx.trx);
      const readableIds = [...new Set(readableMeetings.map((rm) => canonicalUuid(rm.id)))].sort();
      for (const id of readableIds) {
        await lockDyBundleMeeting(ctx.trx, ctx.orgId, id, 'read');
      }
    }

    const { rows } = await sql<{
      meeting_id: string;
      meeting_title: string;
      meeting_updated_at: string;
      visibility: string;
      result_id: string;
      result_updated_at: string;
      action_items: unknown;
    }>`
      SELECT m.id AS meeting_id,
             m.title AS meeting_title,
             pg_catalog.to_char(m.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS meeting_updated_at,
             m.visibility,
             r.id AS result_id,
             pg_catalog.to_char(r.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS result_updated_at,
             COALESCE((
               SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_array(a.id, a.title) ORDER BY a.id::text COLLATE "C")
               FROM ludy_meetings.action_item a
               WHERE a.org_id = m.org_id
                 AND a.meeting_id = m.id
                 AND a.stage = 'published'
                 AND a.flags = '[]'::jsonb
             ), '[]'::jsonb) AS action_items
      FROM ludy_meetings.meeting m
      JOIN ludy_meetings.meeting_result r
        ON r.org_id = m.org_id AND r.meeting_id = m.id AND r.stage = 'published'
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.id = ANY(${sortedMeetingIds}::uuid[])
        AND (m.text_retention_date IS NULL OR m.text_retention_date > ${todayVn}::date)
      ORDER BY m.id`.execute(ctx.trx);

    const visibilityByMeeting = new Map<string, string>();
    const versionByMeeting = new Map<string, string>();
    for (const r of rows) {
      const meetingId = canonicalUuid(r.meeting_id);
      visibilityByMeeting.set(meetingId, r.visibility);
      versionByMeeting.set(
        meetingId,
        computeMeetingMinutesVersion({
          meetingId,
          meetingTitle: r.meeting_title,
          meetingUpdatedAt: r.meeting_updated_at,
          resultId: canonicalUuid(r.result_id),
          resultUpdatedAt: r.result_updated_at,
          publishedActionItems: parseMeetingActionPairs(r.action_items),
        }),
      );
    }

    const needsLink = normalizedChecks.filter((c) => c.requireDealLink !== false && visibilityByMeeting.has(c.meetingId));
    const linkedSet = new Set<string>();
    if (needsLink.length > 0) {
      const linkMeetingIds = [...new Set(needsLink.map((c) => c.meetingId))].sort();
      const linkDealIds = [...new Set(needsLink.map((c) => c.dealId))].sort();
      const linkRows = await sql<{ meeting_id: string; deal_id: string }>`
        SELECT ml.meeting_id, ml.deal_id
        FROM ludy_meetings.meeting_link ml
        WHERE ml.org_id = ${ctx.orgId}::uuid
          AND ml.meeting_id = ANY(${linkMeetingIds}::uuid[])
          AND ml.deal_id = ANY(${linkDealIds}::uuid[])`.execute(ctx.trx);
      for (const r of linkRows.rows) linkedSet.add(`${canonicalUuid(r.meeting_id)}:${canonicalUuid(r.deal_id)}`);
    }

    const visibleKeys: string[] = [];
    const restrictedKeys: string[] = [];
    const versionsByKey: Record<string, string> = {};
    for (const check of normalizedChecks) {
      const vis = visibilityByMeeting.get(check.meetingId);
      if (!vis) continue;
      const key = `${check.meetingId}:${check.dealId}`;
      if (check.requireDealLink !== false && !linkedSet.has(key)) continue;
      visibleKeys.push(key);
      if (vis !== 'org') restrictedKeys.push(key);
      const version = versionByMeeting.get(check.meetingId);
      if (version) versionsByKey[key] = version;
    }
    return {
      visibleKeys: [...new Set(visibleKeys)],
      restrictedKeys: [...new Set(restrictedKeys)],
      versionsByKey,
    };
  },
});

/** Returns published, org-visible, in-retention meeting IDs from up to 200 unique `meetingIds`, preserving order (#4493, #9313). */
export async function filterOrgPublishedMeetingIds(
  trx: QueryContext['trx'],
  orgId: string,
  meetingIds: readonly string[],
): Promise<string[]> {
  const uniqueIds = canonicalizeUuidList(meetingIds, MAX_HELPER_BATCH_IDS);
  if (uniqueIds.length === 0) return [];
  const { rows } = await sql<{ id: string }>`
    SELECT u.id
    FROM pg_catalog.unnest(${uniqueIds}::uuid[]) WITH ORDINALITY AS u(id, ord)
    WHERE ludy_meetings.is_org_minutes_meeting(${orgId}::uuid, u.id)
    ORDER BY u.ord`.execute(trx);
  return rows.map((r) => canonicalUuid(r.id));
}

/** Reads canonical zero-text minutesVersion SHA-256 hex for one org-visible published meeting in company-MCP contexts (#9313). */
export async function readOrgPublishedMinutesVersionHash(
  trx: QueryContext['trx'],
  orgId: string,
  meetingId: string,
): Promise<string | null> {
  const normalizedId = canonicalUuid(meetingId);
  if (normalizedId === '') return null;
  const { rows } = await sql<{ version_bytes: Uint8Array | null }>`
    SELECT ludy_meetings.org_minutes_version_sha256(${orgId}::uuid, ${normalizedId}::uuid) AS version_bytes`.execute(trx);
  const bytes = rows[0]?.version_bytes;
  return bytes ? Buffer.from(bytes).toString('hex') : null;
}

export const dyBundleSourceQueries = [dyBundleMeetingSourceQuery, dyBundleMeetingsVisibleForUserQuery];
