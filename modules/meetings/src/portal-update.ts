// SPDX-License-Identifier: AGPL-3.0-only
// Read-only source query for Client Portal status update drafts from linked published project meetings (#6674, Round 4 #932).
// Enforces meeting RLS + text_retention_date via openMeeting, reads ONLY published meeting_result and published+accepted
// action_items (explicitly excluding contact_in_title rows, drafts, internal notes, and transcripts), and resolves linked
// projects through caller-scoped projects.* queries (failing closed on private, off-module, or archived projects).
import { sql } from 'kysely';
import {
  MEETING_PORTAL_UPDATE_BODY_MAX,
  MEETING_PORTAL_UPDATE_DECISIONS_MAX,
  MEETING_PORTAL_UPDATE_ITEMS_MAX,
  MEETING_PORTAL_UPDATE_LINKS_MAX,
  MEETING_PORTAL_UPDATE_PROJECTS_MAX,
  MEETING_PORTAL_UPDATE_TITLE_MAX,
  buildDeterministicPortalUpdateDraft,
  factFlat,
  heldInSentSequence,
  plainLine,
  zMeetingPortalUpdateSource,
  zMeetingPortalUpdateSourceInput,
  type MeetingPortalUpdateAiReason,
  type MeetingPortalUpdateProject,
  type MeetingPortalUpdateSource,
  type ProjectPortalLinkListResult,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import { minuteFactsHeldBack, type MinuteFact } from './minute-facts.ts';
import { vnDay } from './retention.ts';
import { ROLES, clockNow, openMeeting, userOf } from './transcript.ts';

const DAY_RE = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/u;
const SKIP_PROJECT_ERRORS = new Set(['PROJECT_NOT_FOUND', 'FORBIDDEN']);
const ITEMS_FETCH_LIMIT = 100;
const PROJECTS_FETCH_LIMIT = 50;
export const DECISIONS_SCAN_MAX = 200;
const SUMMARY_MAX_UTF16 = 8000;
const DECISION_MAX_UTF16 = 500;
const ITEM_TITLE_MAX_UTF16 = 300;
const SUMMARY_PROMPT_CHARS = 2400;
const DECISION_PROMPT_CHARS = 300;
const ITEM_PROMPT_CHARS = 260;
const MEETING_TITLE_MAX_UTF16 = 300;
const PROJECT_NAME_MAX_UTF16 = 200;
const PORTAL_LINK_LABEL_MAX_UTF16 = 120;

const sentSummary = (summary: string): string =>
  summary
    .replace(/\r\n?/g, '\n')
    .trim()
    .slice(0, SUMMARY_PROMPT_CHARS);
const sentDecision = (decision: string): string => plainLine(decision, DECISION_PROMPT_CHARS);
const sentItem = (item: { title: string }): string => plainLine(item.title, ITEM_PROMPT_CHARS);

// Validates a real Gregorian YYYY-MM-DD calendar date (rejecting impossible dates like 2026-02-31).
export function parseGregorianDay(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const match = DAY_RE.exec(raw);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const dayOfMonth = Number(match[3]);
  if (year < 1 || year > 9999) return null;
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, dayOfMonth);
  probe.setUTCHours(0, 0, 0, 0);
  if (
    !Number.isFinite(probe.getTime()) ||
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== dayOfMonth
  ) {
    return null;
  }
  return raw;
}

function tryVnDay(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const parsed =
    raw instanceof Date
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? new Date(raw)
        : typeof raw === 'number' && Number.isFinite(raw)
          ? new Date(raw)
          : null;
  if (!parsed || !Number.isFinite(parsed.getTime())) return null;
  try {
    return vnDay(parsed);
  } catch {
    return null;
  }
}

// Resolves the meeting's Vietnam calendar day from started_at, falling back to created_at and then fallbackNow on invalid/out-of-range timestamps.
export function safeMeetingVnDay(startedAt: unknown, createdAt: unknown, fallbackNow: Date): string {
  return tryVnDay(startedAt) ?? tryVnDay(createdAt) ?? tryVnDay(fallbackNow) ?? vnDay(new Date());
}

// Truncates a string to at most maxUnits UTF-16 code units without splitting a surrogate pair.
function truncateUtf16(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  if (value.length <= maxUnits) return value;
  let end = maxUnits;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return value.slice(0, end);
}

// Scans at most DECISIONS_SCAN_MAX JSONB entries and stops once MEETING_PORTAL_UPDATE_DECISIONS_MAX clean decisions are collected.
export function extractPortalDecisions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const limit = Math.min(raw.length, DECISIONS_SCAN_MAX);
  const out: string[] = [];
  for (let i = 0; i < limit && out.length < MEETING_PORTAL_UPDATE_DECISIONS_MAX; i += 1) {
    const entry = raw[i];
    if (typeof entry !== 'string') continue;
    const trimmed = truncateUtf16(entry.trim(), DECISION_MAX_UTF16).trimEnd();
    if (trimmed === '') continue;
    out.push(trimmed);
  }
  return out;
}

/**
 * The summary, decisions and accepted action items of one meeting for a portal update, read together through
 * `minuteFactsHeldBack` before capping decisions (and before the caller caps items at `MEETING_PORTAL_UPDATE_ITEMS_MAX`),
 * so contact details split across lines or across a cap boundary are held back (#9110). Pure.
 */
export function portalUpdateFacts(source: {
  summary: string;
  decisions: readonly unknown[];
  items: ReadonlyArray<{ id: string; title: string; whenDate: string | null }>;
}): {
  summary: string;
  decisions: string[];
  items: Array<{ id: string; title: string; whenDate: string | null }>;
  decisionsHeld: number;
  itemsHeld: number;
} {
  const rawSummary = typeof source.summary === 'string' ? source.summary.trim() : '';
  // Use SUMMARY_PROMPT_CHARS (not 1 UTF-16 unit) so a summary starting with an astral emoji (2 UTF-16 units, e.g. "📌 ...") is never treated as blank.
  const shownSummary = rawSummary !== '' && factFlat(rawSummary, SUMMARY_PROMPT_CHARS) !== '' ? sentSummary(rawSummary) : '';

  const rawDecisions = Array.isArray(source.decisions) ? source.decisions : [];
  const decisionScanLimit = Math.min(rawDecisions.length, DECISIONS_SCAN_MAX);
  const decisions: Array<{ raw: string; shown: string }> = [];
  for (let i = 0; i < decisionScanLimit; i += 1) {
    const entry = rawDecisions[i];
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed === '') continue;
    const shown = sentDecision(trimmed);
    if (shown === '') continue;
    decisions.push({ raw: trimmed, shown });
  }

  const items: Array<{ id: string; rawTitle: string; shown: string; whenDate: string | null }> = [];
  for (const item of source.items) {
    const trimmed = item.title.trim();
    if (trimmed === '') continue;
    const shown = sentItem({ title: trimmed });
    if (shown === '') continue;
    items.push({ id: item.id, rawTitle: trimmed, shown, whenDate: item.whenDate });
  }

  const facts: MinuteFact[] = [];
  if (shownSummary !== '') facts.push({ raw: rawSummary, shown: shownSummary });
  for (const d of decisions) facts.push({ raw: d.raw, shown: d.shown });
  for (const item of items) facts.push({ raw: item.rawTitle, shown: item.shown });
  const held = minuteFactsHeldBack(facts);

  let at = 0;
  const heldSummary = shownSummary !== '' && held[at++] === true;
  const keptDecisions: string[] = [];
  let decisionsHeld = 0;
  for (const d of decisions) {
    if (held[at++] === true) {
      // Only count lines held before the display cap is already full (never count lines purely past MEETING_PORTAL_UPDATE_DECISIONS_MAX).
      if (keptDecisions.length < MEETING_PORTAL_UPDATE_DECISIONS_MAX && decisionsHeld < MEETING_PORTAL_UPDATE_DECISIONS_MAX) {
        decisionsHeld += 1;
      }
      continue;
    }
    const clamped = truncateUtf16(d.raw, DECISION_MAX_UTF16).trimEnd();
    if (clamped !== '') keptDecisions.push(clamped);
  }
  const keptItems: Array<{ id: string; title: string; whenDate: string | null }> = [];
  let itemsHeld = 0;
  for (const item of items) {
    if (held[at++] === true) {
      if (keptItems.length < MEETING_PORTAL_UPDATE_ITEMS_MAX && itemsHeld < MEETING_PORTAL_UPDATE_ITEMS_MAX) {
        itemsHeld += 1;
      }
      continue;
    }
    const clamped = truncateUtf16(item.rawTitle, ITEM_TITLE_MAX_UTF16).trimEnd();
    if (clamped !== '') keptItems.push({ id: item.id, title: clamped, whenDate: item.whenDate });
  }

  return {
    summary: shownSummary === '' || heldSummary ? '' : truncateUtf16(rawSummary, SUMMARY_MAX_UTF16).trimEnd(),
    decisions: keptDecisions.slice(0, MEETING_PORTAL_UPDATE_DECISIONS_MAX),
    // Not capped here: the caller slices `MEETING_PORTAL_UPDATE_ITEMS_MAX` after `portalUpdateFacts` has judged all fetched items (ITEMS_FETCH_LIMIT = 100 > cap).
    items: keptItems,
    decisionsHeld,
    itemsHeld,
  };
}

/**
 * Guards the summary, decisions and items of a portal update as the prompt reads them (after the caps, in prompt order:
 * summary, decisions, items, each in its sent form) against contact details alone or across neighbours (#9110). Pure.
 */
export function guardSentPortal(facts: {
  summary: string;
  decisions: readonly string[];
  items: ReadonlyArray<{ id: string; title: string; whenDate: string | null }>;
}): {
  summary: string;
  decisions: string[];
  items: Array<{ id: string; title: string; whenDate: string | null }>;
  decisionsHeld: number;
  itemsHeld: number;
} {
  const held = heldInSentSequence([
    sentSummary(facts.summary),
    ...facts.decisions.map(sentDecision),
    ...facts.items.map(sentItem),
  ]);
  const decisions = facts.decisions.filter((_d, index) => held[1 + index] !== true);
  const items = facts.items.filter((_item, index) => held[1 + facts.decisions.length + index] !== true);
  return {
    summary: held[0] === true ? '' : facts.summary,
    decisions,
    items,
    decisionsHeld: facts.decisions.length - decisions.length,
    itemsHeld: facts.items.length - items.length,
  };
}

export const portalUpdateSource = defineQuery({
  name: 'meetings.portal_update.source',
  input: zMeetingPortalUpdateSourceInput,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<MeetingPortalUpdateSource> => {
    userOf(ctx.actor);
    const now = clockNow(ctx);
    await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);

    const meetingRow = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['id', 'title', 'language', 'started_at', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .executeTakeFirst();
    if (!meetingRow) {
      throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
    }

    const publishedResult = await ctx.trx
      .selectFrom('ludy_meetings.meeting_result')
      .select(['summary', 'decisions'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', '=', 'published')
      .executeTakeFirst();

    const acceptedItemRows = await ctx.trx
      .selectFrom('ludy_meetings.action_item')
      .select(['id', 'title', sql<string | null>`when_parsed::text`.as('when_parsed')])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', '=', 'published')
      .where('status', '=', 'accepted')
      .where(sql<boolean>`NOT pg_catalog.jsonb_exists(flags, 'contact_in_title')`)
      .orderBy('transcript_seconds')
      .orderBy('created_at')
      .orderBy('id')
      .limit(ITEMS_FETCH_LIMIT)
      .execute();

    const aiMetaRows = await sql<{ ai_stopped: boolean; vy_allowed: boolean; budget_spent: boolean }>`
      SELECT
        (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
            WHERE k.org_id = ${ctx.orgId}::uuid
              AND k.released_at IS NULL
              AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'meetings'))
          )
        ) AS ai_stopped,
        ludy_kernel.ctx_vy_use() AS vy_allowed,
        ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'meetings', NULL::uuid) AS budget_spent`.execute(ctx.trx);

    const read = portalUpdateFacts({
      summary: publishedResult?.summary ?? '',
      decisions: Array.isArray(publishedResult?.decisions) ? (publishedResult.decisions as unknown[]) : [],
      items: acceptedItemRows.map((row) => ({
        id: row.id,
        title: row.title,
        whenDate: parseGregorianDay(row.when_parsed),
      })),
    });
    // The caps are applied to the ones that are kept, then what the prompt will read is judged once more as one sequence (the caps can make new neighbours).
    const sent = guardSentPortal({
      summary: read.summary,
      decisions: read.decisions,
      items: read.items.slice(0, MEETING_PORTAL_UPDATE_ITEMS_MAX),
    });
    const { summary, decisions, items } = sent;
    const decisionsHeld = Math.min(MEETING_PORTAL_UPDATE_DECISIONS_MAX, read.decisionsHeld + sent.decisionsHeld);
    const itemsHeld = Math.min(MEETING_PORTAL_UPDATE_ITEMS_MAX, read.itemsHeld + sent.itemsHeld);
    const linesHeld = decisionsHeld + itemsHeld;

    const rawPublishedSummary = truncateUtf16((publishedResult?.summary ?? '').trim(), SUMMARY_MAX_UTF16).trimEnd();
    const hasPublishedMinutes =
      (publishedResult !== undefined && (rawPublishedSummary !== '' || summary !== '' || decisions.length > 0 || decisionsHeld > 0)) ||
      items.length > 0 ||
      itemsHeld > 0;

    const aiMeta = aiMetaRows.rows[0];
    const aiReason: MeetingPortalUpdateAiReason | null =
      aiMeta?.ai_stopped === true || aiMeta?.vy_allowed !== true
        ? 'paused'
        : aiMeta?.budget_spent === true
          ? 'budget'
          : null;

    if (!hasPublishedMinutes) {
      return zMeetingPortalUpdateSource.parse({
        meetingId: input.meetingId,
        hasPublishedMinutes: false,
        projects: [],
        defaultDraft: null,
        ai: { enabled: aiReason === null, reason: aiReason, estimate: null },
        minutes: null,
      });
    }

    const linkRows = await ctx.trx
      .selectFrom('ludy_meetings.meeting_link')
      .select('project_id')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('project_id', 'is not', null)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(PROJECTS_FETCH_LIMIT)
      .execute();

    const seenProjects = new Set<string>();
    const projects: MeetingPortalUpdateProject[] = [];
    for (const row of linkRows) {
      const rawProjectId = row.project_id?.trim();
      if (!rawProjectId) continue;
      const projectId = rawProjectId.toLowerCase();
      if (seenProjects.has(projectId)) continue;
      seenProjects.add(projectId);

      try {
        const linksRes = await ctx.query<ProjectPortalLinkListResult>('projects.portal.link.list', { projectId });
        if (linksRes.status !== 'ok') break;
        if (!linksRes.value.canWrite) continue;

        const liveLinks = linksRes.value.links
          .filter((l) => l.state === 'live' && l.canManage)
          .slice(0, MEETING_PORTAL_UPDATE_LINKS_MAX)
          .map((l) => ({
            portalLinkId: l.id,
            label: truncateUtf16(l.label.trim(), PORTAL_LINK_LABEL_MAX_UTF16).trimEnd(),
          }));
        if (liveLinks.length === 0) continue;

        const projRes = await ctx.query<{ id: string; name: string; status: string }>('projects.project.get', {
          id: projectId,
        });
        if (projRes.status !== 'ok') break;
        if (projRes.value.status === 'archived') continue;

        projects.push({
          projectId: projRes.value.id,
          projectName: truncateUtf16(projRes.value.name.trim(), PROJECT_NAME_MAX_UTF16).trimEnd(),
          links: liveLinks,
        });
        if (projects.length >= MEETING_PORTAL_UPDATE_PROJECTS_MAX) break;
      } catch (error: unknown) {
        if (error instanceof DomainError && error.code === 'MODULE_OFF') {
          break;
        }
        if (error instanceof DomainError && SKIP_PROJECT_ERRORS.has(error.code)) {
          continue;
        }
        throw error;
      }
    }

    const language: 'vi' | 'en' = meetingRow.language === 'en' ? 'en' : 'vi';
    const meetingDate = safeMeetingVnDay(meetingRow.started_at, meetingRow.created_at, now);
    const rawMeetingTitle = meetingRow.title.trim();
    const minutes = {
      title: truncateUtf16(rawMeetingTitle, MEETING_TITLE_MAX_UTF16).trimEnd(),
      date: meetingDate,
      language,
      summary,
      decisions,
      items,
    };
    const rawDraft = buildDeterministicPortalUpdateDraft({
      language,
      meetingTitle: rawMeetingTitle,
      meetingDate: minutes.date,
      // The summary is never copied into the deterministic draft, only reported as left out: a held summary is still reported.
      summary: rawPublishedSummary,
      decisions: minutes.decisions,
      items: minutes.items,
      decisionsKeptOut: linesHeld,
    });
    const defaultDraft = {
      ...rawDraft,
      title: truncateUtf16(rawDraft.title, MEETING_PORTAL_UPDATE_TITLE_MAX).trimEnd(),
      bodyMd: truncateUtf16(rawDraft.bodyMd, MEETING_PORTAL_UPDATE_BODY_MAX).trimEnd(),
    };

    return zMeetingPortalUpdateSource.parse({
      meetingId: input.meetingId,
      hasPublishedMinutes: true,
      projects,
      defaultDraft,
      ai: { enabled: aiReason === null, reason: aiReason, estimate: null },
      minutes,
    });
  },
});

export const portalUpdateQueries = [portalUpdateSource] as const;
