// SPDX-License-Identifier: AGPL-3.0-only
// The follow-up email after a meeting (L3, issue #2590, plan docs/plan/meetings.md section 11 and 15, ADR-0047; personal note & unpublished draft #4292). The recorder of a meeting with a
// published summary (or, for the recorder alone, a reviewed/manual unpublished draft) opens a follow-up draft, picks either the structured minutes layout or a personal note prose style,
// edits the text and recipients, and sends it:
// - meetings.followup.draft (the recorder): the facts of the chosen stage (published by default when available, else draft), fixed words in the meeting's language, suggested recipients
//   (on published: meeting readers + linked contacts; on unpublished draft: linked external contacts only, never internal members by default) and sends left today.
// - meetings.followup.note_status / meetings.followup.note_start (the recorder): gating and member-scoped Vy run start for drafting a personal note under meetings.followup_note.
// - meetings.followup.send (the recorder; R2, it sends mail): queues one mail per address through the kernel's mail queue, audited with counts and ids only.
// The facts are rebuilt from the chosen stage at send time (refusing STALE_FOLLOWUP if edited or published since), and every text is cleaned and checked in code.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  FOLLOWUP_CLOSING_MAX,
  FOLLOWUP_GREETING_MAX,
  FOLLOWUP_LEAD_MAX,
  FOLLOWUP_MAIL_SOURCE,
  FOLLOWUP_ADDRESSES_PER_MEMBER_PER_DAY,
  FOLLOWUP_MAIL_TEMPLATE,
  FOLLOWUP_RECIPIENTS_MAX,
  FOLLOWUP_SENDS_PER_MEETING_PER_DAY,
  FOLLOWUP_STAMP_MAX,
  followupAddress,
  followupBilingualFixedWords,
  followupClean,
  followupIsExternalAddress,
  followupNoteProblem,
  followupOwnDomainsOf,
  followupSubjectProblem,
  followupWordsProblem,
  zFollowupDraft,
  zFollowupDraftAsk,
  zFollowupMail,
  zFollowupNoteStart,
  zFollowupNoteStarted,
  zFollowupNoteStatus,
  zFollowupSend,
  zMeetingRef,
  zMinutesVersionSegments,
  type FollowupDraft,
  type FollowupFacts,
  type FollowupMail,
  type FollowupRecipient,
  type FollowupSecondary,
  type FollowupSent,
  type FollowupStamp,
  type FollowupStage,
  type FollowupTextProblem,
  type FollowupWords,
} from '@ludy/kernel-contract';
import { createMailMessage, mailAddressHashes } from '@ludy/kernel';
import { DomainError, defineCommand, defineQuery, sha256Hex, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { vyReason } from './ask.ts';
import { lockFollowup } from './followup-erase.ts';
import { followupItemFingerprint } from './followup-stamp.ts';
import { missingVersionKeys, versionIncomplete } from './minutes-version.ts';
import { dayText, vnDay } from './retention.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { lockMeeting, openMeeting, userOf } from './transcript.ts';
import { sourceSegments } from './minutes-segments.ts';

export const FOLLOWUP_NOTE_FEATURE = 'meetings.followup_note';
export const FOLLOWUP_NOTE_START_LOCK_PREFIX = 'meetings.followup_note_start';
export const FOLLOWUP_CANDIDATE_QUERY_LIMIT = 200;

const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
// A mail in these states went (or is going) to the person; a suppressed or failed one did not.
const SENT_STATES = ['queued', 'sending', 'sent', 'delivered', 'ambiguous'] as const;
// The mail table keeps a payload of at most 64 KB; one under this goes in whole.
const PAYLOAD_MAX_BYTES = 60_000;
const ORG_NAME_MAX_LEN = 200;
const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_VALID_DATE_MS = Date.parse('0001-01-01T00:00:00Z');
// Keep the +7h Vietnam offset inside 9999-12-31 so vnDay never throws RangeError or leaves 4-digit YYYY-MM-DD.
const MAX_VALID_DATE_MS = Date.parse('9999-12-31T16:59:59.999Z');

type Lang = 'vi' | 'en';
type Trx = QueryContext['trx'];

function isValidClockDate(value: Date): boolean {
  const ms = value.getTime();
  return Number.isFinite(ms) && ms >= MIN_VALID_DATE_MS && ms <= MAX_VALID_DATE_MS;
}

/** Deterministic clock helper compatible with both CommandContext and QueryContext callers. */
export function clockNow(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined }): Date {
  return ctx.now instanceof Date && isValidClockDate(ctx.now) ? ctx.now : new Date();
}

function cutoff24h(now: Date): Date {
  return new Date(Math.max(MIN_VALID_DATE_MS, now.getTime() - DAY_MS));
}

/** Canonical case-folded advisory lock key serializing concurrent `meetings.followup.note_start` calls per (org, meeting, user). */
export function followupNoteStartLockKey(orgId: string, meetingId: string, userId: string): string {
  return `${FOLLOWUP_NOTE_START_LOCK_PREFIX}:${orgId.toLowerCase()}:${meetingId.toLowerCase()}:${userId.toLowerCase()}`;
}

async function lockFollowupNoteStart(trx: Trx, orgId: string, meetingId: string, userId: string): Promise<void> {
  const key = followupNoteStartLockKey(orgId, meetingId, userId);
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

/**
 * Sanitizes an org display name (NFKC + control/invisible strip via `followupClean`, NFC-normalized, trimmed)
 * and truncates cleanly on Unicode code-point boundaries within the 200-unit `zFollowupMail.org` bound so
 * astral-plane characters are never split into lone UTF-16 surrogates and `zFollowupMail.safeParse` never fails.
 */
export function cleanOrgName(raw: string): string {
  const cleaned = followupClean(raw, true).normalize('NFC');
  let out = '';
  let count = 0;
  for (const cp of cleaned) {
    if (count >= ORG_NAME_MAX_LEN || out.length + cp.length > ORG_NAME_MAX_LEN) break;
    out += cp;
    count += 1;
  }
  return out.trim();
}

/** Sanitizes a recipient display name to one line (NFKC + control/invisible strip, NFC-normalized, trimmed). */
export function cleanRecipientName(name: string): string {
  return followupClean(name, true).normalize('NFC');
}

// The fixed words, the same whatever model is on: what a draft holds with AI off and what a person starts from.
const WORDS: Record<Lang, { subject: (day: string) => string; greeting: string; lead: string; closing: string }> = {
  vi: {
    subject: (day) => `Tóm tắt cuộc họp ${day.slice(8, 10)}/${day.slice(5, 7)}/${day.slice(0, 4)}`,
    greeting: 'Xin chào,',
    lead: 'Cảm ơn bạn đã dành thời gian cho cuộc họp. Dưới đây là tóm tắt, các quyết định và việc cần làm sau cuộc họp.',
    closing: 'Nếu có điều gì chưa đúng, bạn hãy báo lại để mình chỉnh. Cảm ơn bạn.',
  },
  en: {
    subject: (day) => `Meeting summary, ${day}`,
    greeting: 'Hello,',
    lead: 'Thank you for your time in the meeting. Below are the summary, the decisions and the action items from it.',
    closing: 'If anything looks wrong, please let me know. Thank you.',
  },
};

export function followupFixedWords(lang: Lang, day: string): FollowupWords {
  const w = WORDS[lang];
  return { subject: w.subject(day), greeting: w.greeting, lead: w.lead, closing: w.closing };
}

const notFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
const noSummary = () => new DomainError('NO_PUBLISHED_SUMMARY', 409, 'Chia sẻ tóm tắt của cuộc họp trước khi soạn thư cảm ơn');
const noDraft = () => new DomainError('NO_DRAFT_SUMMARY', 409, 'Cuộc họp chưa có bản nháp tóm tắt hoặc việc cần làm để soạn thư cảm ơn');
const staleFollowup = () =>
  new DomainError('STALE_FOLLOWUP', 409, 'Tóm tắt của cuộc họp đã thay đổi từ lúc bạn mở bản nháp; hãy mở lại bản nháp để xem nội dung mới');
const draftNotReviewed = () =>
  new DomainError('DRAFT_NOT_REVIEWED', 409, 'Hãy đọc và xác nhận bản nháp Vy viết trước khi soạn thư cảm ơn');
const versionNotFound = () =>
  new DomainError('MINUTES_VERSION_NOT_FOUND', 404, 'Chưa có bản dịch biên bản được đăng cho ngôn ngữ này');
const versionStageError = () =>
  new DomainError('MINUTES_VERSION_STAGE', 422, 'Bản dịch chỉ dùng được với biên bản đã chia sẻ, không dùng cho bản nháp');

export interface Published {
  facts: FollowupFacts;
  key: string;
}

export interface StageFacts extends Published {
  // The items of the stage and a fingerprint of their words, written into the mail so a reply is judged against what the mail said (#7191).
  stamp: FollowupStamp;
  stage: FollowupStage;
  lang: Lang;
  secondary?: FollowupSecondary | undefined;
}

async function listAvailableVersions(trx: Trx, orgId: string, meetingId: string, originalLang: Lang): Promise<Lang[]> {
  const rows = await trx
    .selectFrom('ludy_meetings.minutes_version')
    .select('language')
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('language', 'in', ['vi', 'en'])
    .orderBy('language')
    .execute();
  return rows.map((r) => r.language).filter((l): l is Lang => (l === 'vi' || l === 'en') && l !== originalLang);
}

async function stageFacts(
  trx: Trx,
  orgId: string,
  meetingId: string,
  stage: FollowupStage,
  opts?: { versionLanguage?: Lang | undefined; bilingual?: boolean | undefined; originalLang?: Lang | undefined; missingVersionAsStale?: boolean | undefined },
): Promise<StageFacts | null> {
  const result = await trx
    .selectFrom('ludy_meetings.meeting_result')
    .select(['id', 'summary', 'decisions', 'updated_at', 'tainted'])
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', stage)
    .executeTakeFirst();
  const items = await trx
    .selectFrom('ludy_meetings.action_item')
    .select(['id', 'title', 'who_drafted', 'when_drafted', 'updated_at', 'tainted'])
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', stage)
    .orderBy('transcript_seconds')
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  if (!result && items.length === 0) return null;
  if (stage === 'draft' && (result?.tainted === true || items.some((i) => i.tainted === true))) {
    throw draftNotReviewed();
  }
  const originalLang: Lang = opts?.originalLang ?? 'vi';
  if ((opts?.versionLanguage !== undefined || opts?.bilingual === true) && stage !== 'published') {
    throw versionStageError();
  }
  const stamp = result ? `${result.id}:${new Date(result.updated_at).toISOString()}` : 'items-only';
  const itemStamps = items.map((i) => `${i.id}:${new Date(i.updated_at).toISOString()}`);
  const itemStampList: FollowupStamp = items.slice(0, FOLLOWUP_STAMP_MAX).map((i) => ({ id: i.id, fp: followupItemFingerprint(i) }));
  const rawDecisions = Array.isArray(result?.decisions) ? (result.decisions as unknown[]) : [];
  const originalFacts: FollowupFacts = {
    summary: result?.summary ?? '',
    decisions: rawDecisions.filter((d): d is string => typeof d === 'string'),
    items: items.map((i) => ({ title: i.title, who: i.who_drafted ?? '', when: i.when_drafted ?? '' })),
  };
  const loadVersionFacts = async (targetLang: Lang) => {
    const version = await trx
      .selectFrom('ludy_meetings.minutes_version')
      .select(['id', 'language', 'source_hash', 'published_at', 'body'])
      .where('org_id', '=', orgId)
      .where('meeting_id', '=', meetingId)
      .where('language', '=', targetLang)
      .executeTakeFirst();
    if (!version) {
      if (opts?.missingVersionAsStale) throw staleFollowup();
      throw versionNotFound();
    }
    const parsedBody = zMinutesVersionSegments.safeParse(version.body);
    if (!parsedBody.success) throw versionIncomplete(['body'], 409);
    const parsedSegments = parsedBody.data;
    const byKey = new Map(parsedSegments.map((s) => [s.key, s.text]));
    // A version that lacks a part of the published minutes is refused (a stored one that predates the whole-text rule of the publish): the mail would leave a decision or an action item out without a word (#5784).
    const missing = missingVersionKeys(sourceSegments(result, items), new Set(byKey.keys()));
    if (missing.length > 0) throw versionIncomplete(missing, 409);
    const facts: FollowupFacts = {
      summary: byKey.get('summary') ?? '',
      decisions: rawDecisions.flatMap((_, idx) => {
        const text = byKey.get(`decision:${idx}`);
        return typeof text === 'string' && text.trim() !== '' ? [text] : [];
      }),
      items: items.flatMap((i) => {
        const title = byKey.get(`item:${i.id}`);
        return title !== undefined && title.trim() !== '' ? [{ title, who: i.who_drafted ?? '', when: i.when_drafted ?? '' }] : [];
      }),
    };
    const versionStamp = [version.language, version.source_hash, new Date(version.published_at).toISOString(), version.id];
    return { lang: (version.language === 'en' ? 'en' : 'vi') as Lang, facts, versionStamp };
  };
  if (opts?.bilingual === true) {
    const otherLang: Lang = originalLang === 'vi' ? 'en' : 'vi';
    const second = await loadVersionFacts(otherLang);
    return {
      stage,
      stamp: itemStampList,
      lang: originalLang,
      facts: originalFacts,
      secondary: { lang: second.lang, facts: second.facts },
      key: sha256Hex(JSON.stringify([stage, stamp, originalFacts, itemStamps, 'bilingual', second.versionStamp, second.facts])),
    };
  }
  if (opts?.versionLanguage !== undefined && opts.versionLanguage !== originalLang) {
    const translated = await loadVersionFacts(opts.versionLanguage);
    return {
      stage,
      stamp: itemStampList,
      lang: translated.lang,
      facts: translated.facts,
      key: sha256Hex(JSON.stringify([stage, stamp, translated.facts, itemStamps, translated.versionStamp])),
    };
  }
  return { stage, stamp: itemStampList, lang: originalLang, facts: originalFacts, key: sha256Hex(JSON.stringify([stage, stamp, originalFacts, itemStamps])) };
}

async function stageAvailable(trx: Trx, orgId: string, meetingId: string, stage: FollowupStage): Promise<boolean> {
  const result = await trx
    .selectFrom('ludy_meetings.meeting_result')
    .select(['id', 'tainted'])
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', stage)
    .limit(1)
    .executeTakeFirst();
  if (stage === 'published') {
    if (result) return true;
    const anyItem = await trx
      .selectFrom('ludy_meetings.action_item')
      .select('id')
      .where('org_id', '=', orgId)
      .where('meeting_id', '=', meetingId)
      .where('stage', '=', stage)
      .limit(1)
      .executeTakeFirst();
    return anyItem !== undefined;
  }
  if (result?.tainted === true) return false;
  if (!result) {
    const anyItem = await trx
      .selectFrom('ludy_meetings.action_item')
      .select(['id', 'tainted'])
      .where('org_id', '=', orgId)
      .where('meeting_id', '=', meetingId)
      .where('stage', '=', stage)
      .limit(1)
      .executeTakeFirst();
    if (!anyItem || anyItem.tainted === true) return false;
  }
  const taintedItem = await trx
    .selectFrom('ludy_meetings.action_item')
    .select('id')
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', stage)
    .where('tainted', '=', true)
    .limit(1)
    .executeTakeFirst();
  return taintedItem === undefined;
}

async function resolveStageFacts(
  trx: Trx,
  orgId: string,
  meetingId: string,
  requested?: FollowupStage | undefined,
  versionLanguage?: Lang | undefined,
  originalLang: Lang = 'vi',
  bilingual?: boolean | undefined,
): Promise<StageFacts> {
  if (requested === 'published') {
    const pub = await stageFacts(trx, orgId, meetingId, 'published', { versionLanguage, bilingual, originalLang });
    if (!pub) throw noSummary();
    return pub;
  }
  if (requested === 'draft') {
    if (versionLanguage !== undefined || bilingual === true) throw versionStageError();
    const draft = await stageFacts(trx, orgId, meetingId, 'draft', { originalLang });
    if (!draft) throw noDraft();
    return draft;
  }
  const pub = await stageFacts(trx, orgId, meetingId, 'published', { versionLanguage, bilingual, originalLang });
  if (pub) return pub;
  // Published minutes_version never falls back silently to an unpublished draft.
  if (versionLanguage !== undefined || bilingual === true) throw noSummary();
  const draft = await stageFacts(trx, orgId, meetingId, 'draft', { originalLang });
  if (draft) return draft;
  throw noSummary();
}

// The facts of the mail from the published result (used by channel posting and tests).
export async function publishedFacts(trx: Trx, orgId: string, meetingId: string): Promise<Published> {
  const pub = await stageFacts(trx, orgId, meetingId, 'published');
  if (!pub) throw noSummary();
  return { facts: pub.facts, key: pub.key };
}

async function memberProfiles(trx: Trx, userIds: readonly string[]): Promise<Array<{ userId: string; email: string; name: string }>> {
  if (userIds.length === 0) return [];
  const { rows } = await sql<{ user_id: string; email: string; display_name: string | null }>`SELECT user_id, email, display_name FROM ludy_kernel.member_profiles(${userIds}::uuid[])`.execute(trx);
  return rows.map((p) => ({ userId: p.user_id, email: p.email, name: p.display_name ?? p.email.split('@')[0] ?? '' }));
}

// The most members read to find the org's own mail domains: a small org has a handful, and the answer is the distinct domains of the members' addresses (#12169).
const OWN_DOMAIN_MEMBER_LIMIT = 1000;

// The org's own mail domains for the external flag (#12169), the one function the draft and the send both call:
// - the domains of the addresses of the members who are NOT `viewer` (owner, admin, member), chosen in SQL. A viewer is how a contractor or a client is let in to read, so a viewer on agency.example does not make that
//   domain the org's own. A person added with the full `member` role does count: that is the org's own choice of who is inside;
// - plus every verified sender domain of the org (the email module's own answer, `email.sender.verified_domains`: names only).
// Free mail is never one (a member's gmail address makes no own domain), and neither is a bare public suffix (com.vn). A deployment without the email module, or a refusal of that query (a DomainError: the module is off for the org,
// the actor has no access), leaves the sender domain out, and an address on a domain left out is flagged as outside: the safe side. Any other failure (a SQL error aborts the transaction, so a swallowed one would only break the
// next statement) is not caught here and surfaces, so the send fails closed. Domains only, never an address, go back to the caller.
async function internalDomains(ctx: { trx: Trx; orgId: string; query: QueryContext['query'] }): Promise<string[]> {
  const members = await ctx.trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('user_id')
    .where('org_id', '=', ctx.orgId)
    .where('role', '<>', 'viewer')
    .orderBy('created_at')
    .orderBy('user_id')
    .limit(OWN_DOMAIN_MEMBER_LIMIT)
    .execute();
  const profiles = await memberProfiles(ctx.trx, members.map((m) => m.user_id));
  const addresses = profiles.map((p) => p.email);
  try {
    // Every verified sender domain is the org's own, the default one included (a second verified domain no longer reads as outside, #12177).
    const verified = await ctx.query<{ domains: string[] }>('email.sender.verified_domains', {});
    if (verified.status === 'ok') for (const domain of verified.value.domains) addresses.push(`sender@${domain}`);
  } catch (error) {
    // No sender domain to add: the members' domains stand alone. Only the module's own refusal is read this way.
    if (!(error instanceof DomainError)) throw error;
  }
  return followupOwnDomainsOf(addresses);
}

interface Candidate {
  kind: 'attendee' | 'party';
  id: string;
  name: string;
  email: string;
}

// The people the draft suggests, and the addresses the mail may go to without a tick:
// - for published minutes: the meeting's readers that are members, then the contacts linked to it (L1);
// - for an unpublished draft: ONLY linked external party contacts with emails (internal org member attendees are not auto-suggested).
// The recorder is the sender, so they are not suggested. A contact is read under the caller's own policies.
async function candidates(trx: Trx, orgId: string, meetingId: string, recorder: string, stage: FollowupStage = 'published'): Promise<Candidate[]> {
  const people =
    stage === 'published'
      ? await (async () => {
          const readers = await trx
            .selectFrom('ludy_meetings.meeting_reader')
            .select('user_id')
            .where('org_id', '=', orgId)
            .where('meeting_id', '=', meetingId)
            .orderBy('created_at')
            .orderBy('id')
            .limit(FOLLOWUP_CANDIDATE_QUERY_LIMIT)
            .execute();
          const readerOrder = new Map<string, number>();
          const readerIds: string[] = [];
          for (const reader of readers) {
            if (reader.user_id !== recorder && !readerOrder.has(reader.user_id)) {
              readerOrder.set(reader.user_id, readerIds.length);
              readerIds.push(reader.user_id);
            }
          }
          const profiles = await memberProfiles(trx, readerIds);
          profiles.sort((a, b) => (readerOrder.get(a.userId) ?? Number.MAX_SAFE_INTEGER) - (readerOrder.get(b.userId) ?? Number.MAX_SAFE_INTEGER));
          return profiles;
        })()
      : [];
  const links = await trx
    .selectFrom('ludy_meetings.meeting_link')
    .select('party_id')
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('party_id', 'is not', null)
    .orderBy('created_at')
    .orderBy('id')
    .limit(FOLLOWUP_CANDIDATE_QUERY_LIMIT)
    .execute();
  const partyOrder = new Map<string, number>();
  const partyIds: string[] = [];
  for (const link of links) {
    if (link.party_id && !partyOrder.has(link.party_id)) {
      partyOrder.set(link.party_id, partyIds.length);
      partyIds.push(link.party_id);
    }
  }
  const fetchedParties =
    partyIds.length === 0
      ? []
      : await trx.selectFrom('ludy_kernel.party').select(['id', 'name', 'email']).where('org_id', '=', orgId).where('id', 'in', partyIds).execute();
  const parties = [...fetchedParties].sort(
    (a, b) => (partyOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (partyOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER),
  );
  const out: Candidate[] = [];
  const seen = new Set<string>();
  const add = (candidate: Candidate) => {
    const email = followupAddress(candidate.email);
    if (email === null || seen.has(email)) return;
    seen.add(email);
    out.push({ ...candidate, name: cleanRecipientName(candidate.name), email });
  };
  for (const p of people) add({ kind: 'attendee', id: p.userId, name: p.name, email: p.email });
  for (const p of parties) if (p.email) add({ kind: 'party', id: p.id, name: p.name, email: p.email });
  return out;
}

// Which of these addresses already got a mail of this meeting (queued, sent or delivered): the repeat needs the recorder's tick.
async function alreadySentTo(
  ctx: { trx: Trx; orgId: string },
  meetingId: string,
  addresses: readonly string[],
  precomputedHashes?: ReadonlyMap<string, string>,
): Promise<Set<string>> {
  const out = new Set<string>();
  if (addresses.length === 0) return out;
  let hashByAddress: ReadonlyMap<string, string>;
  if (precomputedHashes) {
    const missing = addresses.filter((address) => !precomputedHashes.has(address));
    if (missing.length === 0) {
      hashByAddress = precomputedHashes;
    } else {
      const extra = await mailAddressHashes({ trx: ctx.trx }, missing);
      const merged = new Map(precomputedHashes);
      for (const [address, hash] of extra) merged.set(address, hash);
      hashByAddress = merged;
    }
  } else {
    hashByAddress = await mailAddressHashes({ trx: ctx.trx }, addresses);
  }
  const hashes = [...new Set(addresses.map((address) => hashByAddress.get(address)).filter((h): h is string => h !== undefined))];
  if (hashes.length === 0) return out;
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.mail_message')
    .select('to_hash')
    .where('org_id', '=', ctx.orgId)
    .where('source', '=', FOLLOWUP_MAIL_SOURCE)
    .where('source_id', '=', meetingId)
    .where('status', 'in', [...SENT_STATES])
    .where('to_hash', 'in', hashes)
    .execute();
  const sentHashes = new Set(rows.map((row) => row.to_hash));
  for (const address of addresses) {
    const hash = hashByAddress.get(address);
    if (hash !== undefined && sentHashes.has(hash)) out.add(address);
  }
  return out;
}

// The sends (batches) of this meeting in the last 24 hours, each counted once whatever its recipients.
async function sendsToday(ctx: { trx: Trx; orgId: string }, meetingId: string, cutoff: Date): Promise<number> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.mail_message')
    // A mail whose payload was dropped (a redaction, an erasure; #5923) has lost its batch id, but all the mails of one send are made in one transaction and share its time, so that time stands for the batch:
    // the dropped batches of a day are told apart and still count against the cap, not folded into one.
    .select(sql<string>`count(distinct coalesce(payload ->> 'batch', 'dropped:' || created_at::text))::text`.as('n'))
    .where('org_id', '=', ctx.orgId)
    .where('source', '=', FOLLOWUP_MAIL_SOURCE)
    .where('source_id', '=', meetingId)
    .where('created_at', '>', cutoff)
    .executeTakeFirst();
  const parsed = Number(row?.n ?? 0);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

// The distinct addresses (by hash) this member mailed through follow-up in the last 24 hours, across every meeting they recorded (#8885): the per-member cap counts what a member sends out
// however many meetings they make. A mail whose payload was redacted or erased still counts: the hash is on the row, not in the payload.
// Two choices, both accepted by the Meetings PO: it counts every distinct recipient, not only the outsiders (a mail row does not record whether an address was an outsider when it was sent, and the
// payload that could is erasable), which is the stricter side and still far above normal use at 50 a day; and it is a read, not a lock, so two sends from two meetings at the same moment may overshoot by
// a few addresses, which is fine for an abuse cap on a P3 risk.
async function addressesMailedToday(ctx: { trx: Trx; orgId: string }, userId: string, cutoff: Date): Promise<Set<string>> {
  const { rows } = await sql<{ to_hash: string }>`
    SELECT DISTINCT mm.to_hash
    FROM ludy_kernel.mail_message mm
    WHERE mm.org_id = ${ctx.orgId}::uuid
      AND mm.source = ${FOLLOWUP_MAIL_SOURCE}
      AND mm.created_at > ${cutoff}
      AND mm.source_id IN (
        SELECT m.id FROM ludy_meetings.meeting m
        WHERE m.org_id = ${ctx.orgId}::uuid AND m.recorder_user_id = ${userId}::uuid)`.execute(ctx.trx);
  return new Set(rows.map((r) => r.to_hash));
}

export async function meetingFacts(trx: Trx, orgId: string, meetingId: string): Promise<{ lang: Lang; day: string }> {
  const row = await trx.selectFrom('ludy_meetings.meeting').select(['language', 'started_at', 'created_at']).where('org_id', '=', orgId).where('id', '=', meetingId).executeTakeFirstOrThrow();
  return { lang: row.language === 'en' ? 'en' : 'vi', day: vnDay(row.started_at ?? row.created_at) };
}

async function orgName(trx: Trx, orgId: string): Promise<string> {
  const row = await trx.selectFrom('ludy_kernel.tenant').select('name').where('org_id', '=', orgId).executeTakeFirstOrThrow();
  return cleanOrgName(row.name);
}

export const followupDraft = defineQuery({
  name: 'meetings.followup.draft',
  input: zFollowupDraftAsk,
  access: EDITORS,
  // The facts are the meeting's text, so a read of them leaves an audit row naming the meeting.
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<FollowupDraft> => {
    const now = clockNow(ctx);
    const cutoff = cutoff24h(now);
    const userId = userOf(ctx.actor);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    if (meeting.recorder_user_id !== userId) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can write its follow-up');
    const { lang: originalLang, day } = await meetingFacts(ctx.trx, ctx.orgId, input.meetingId);
    const resolved = await resolveStageFacts(ctx.trx, ctx.orgId, input.meetingId, input.stage, input.versionLanguage, originalLang, input.bilingual);
    const hasPublished = resolved.stage === 'published' ? true : await stageAvailable(ctx.trx, ctx.orgId, input.meetingId, 'published');
    const hasDraft = resolved.stage === 'draft' ? true : await stageAvailable(ctx.trx, ctx.orgId, input.meetingId, 'draft');
    const availableVersions = await listAvailableVersions(ctx.trx, ctx.orgId, input.meetingId, originalLang);
    const lang = resolved.lang;
    const suggested = (await candidates(ctx.trx, ctx.orgId, input.meetingId, userId, resolved.stage)).slice(0, FOLLOWUP_RECIPIENTS_MAX);
    const sent = await alreadySentTo(ctx, input.meetingId, suggested.map((c) => c.email));
    // The recipients on a domain outside the org are flagged (#12169): the dialog asks the recorder's tick for each, as the send does.
    const orgDomains = await internalDomains(ctx);
    const recipients: FollowupRecipient[] = suggested.map((c) => ({ kind: c.kind, id: c.id, name: c.name, email: c.email, alreadySent: sent.has(c.email), external: followupIsExternalAddress(c.email, orgDomains) }));
    return zFollowupDraft.parse({
      meetingId: input.meetingId,
      lang,
      org: await orgName(ctx.trx, ctx.orgId),
      stage: resolved.stage,
      hasPublished,
      hasDraft,
      availableVersions,
      ...(resolved.secondary ? { bilingual: true, secondary: resolved.secondary } : {}),
      factsKey: resolved.key,
      facts: resolved.facts,
      words: resolved.secondary ? followupBilingualFixedWords(day) : followupFixedWords(lang, day),
      recipients,
      internalDomains: orgDomains,
      sendsLeft: Math.max(0, FOLLOWUP_SENDS_PER_MEETING_PER_DAY - (await sendsToday(ctx, input.meetingId, cutoff))),
    });
  },
});

// Whether this deployment lets the recorder's Vy draft a personal-note follow-up email.
export const followupNoteStatus = defineQuery({
  name: 'meetings.followup.note_status',
  input: zMeetingRef,
  access: EDITORS,
  handler: async (ctx, input) => {
    const now = clockNow(ctx);
    const userId = userOf(ctx.actor);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    const reason = meeting.recorder_user_id !== userId ? ('not_recorder' as const) : await vyReason(ctx);
    return zFollowupNoteStatus.parse({ meetingId: input.meetingId, enabled: reason === null, reason });
  },
});

// Starts the recorder's own Vy run for drafting a personal-note follow-up email (#4292): recorder only, deployment switch on,
// and facts available (and reviewed if draft stage). The kernel's run.start enforces vy.use, kill switches and budget.
export const followupNoteStart = defineCommand({
  name: 'meetings.followup.note_start',
  input: zFollowupNoteStart,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const now = clockNow(ctx);
    const userId = userOf(ctx.actor);
    if (!isSummaryEnabled()) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
    const meeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    if (meeting.recorder_user_id !== userId) throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy for a follow-up note');
    // Serialize concurrent note_start calls per (org, meeting, recorder) so double clicks cannot launch duplicate metered Vy runs.
    await lockFollowupNoteStart(ctx.trx, ctx.orgId, input.meetingId, userId);
    const lockedMeeting = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['id', 'recorder_user_id', 'language', sql<string | null>`text_retention_date::text`.as('text_day')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .executeTakeFirst();
    if (!lockedMeeting || (lockedMeeting.text_day !== null && dayText(lockedMeeting.text_day) <= vnDay(now))) {
      throw notFound();
    }
    if (lockedMeeting.recorder_user_id !== userId) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy for a follow-up note');
    }
    const originalLang: Lang = lockedMeeting.language === 'en' ? 'en' : 'vi';
    const resolved = await resolveStageFacts(ctx.trx, ctx.orgId, input.meetingId, input.stage, input.versionLanguage, originalLang);
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', {
      feature: FOLLOWUP_NOTE_FEATURE,
      subjectType: 'meeting',
      subjectId: input.meetingId,
    });
    ctx.audit({ meetingId: input.meetingId, runId: started.runId, stage: resolved.stage, ...(input.versionLanguage ? { versionLanguage: input.versionLanguage } : {}) });
    return zFollowupNoteStarted.parse({ meetingId: input.meetingId, runId: started.runId, stage: resolved.stage });
  },
});

const invalidText = (field: string, problem: FollowupTextProblem) =>
  new DomainError('FOLLOWUP_TEXT_INVALID', 422, `Phần "${field}" của thư không dùng được (${problem})`, { field, problem });

export const followupSend = defineCommand({
  name: 'meetings.followup.send',
  input: zFollowupSend,
  // It queues mail to people outside Ludy: a send, an effect outside it (R2), always from the recorder's own click.
  risk: 'R2',
  sideEffect: 'external',
  access: EDITORS,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx: CommandContext, input): Promise<FollowupSent> => {
    const now = clockNow(ctx);
    const cutoff = cutoff24h(now);
    const userId = userOf(ctx.actor);
    const preMeeting = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
    if (preMeeting.recorder_user_id !== userId) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can send its follow-up');
    }
    // One send per meeting at a time: a double click waits here and then meets the first one's mails.
    await lockFollowup(ctx, input.meetingId);
    // Then the meeting row (the order the meeting delete commands and a redaction take: the follow-up lock, then the row), so a redaction running at the same moment has committed before the rows are read below,
    // and its drop of the follow-up mails has already seen every mail this send makes (#5923). A send never reads a draft a redaction is half way through.
    try {
      await lockMeeting(ctx.trx, ctx.orgId, input.meetingId);
    } catch (error: unknown) {
      if (error instanceof DomainError && error.code === 'MEETING_NOT_FOUND') {
        // FOR NO KEY UPDATE evaluates meeting_update RLS (recorder_user_id = ctx_user_id()).
        // Re-read unlocked to distinguish a concurrent recorder transfer on a readable unexpired meeting (403)
        // from a deleted, unreadable, or expired meeting (404).
        const readable = await openMeeting(ctx.trx, ctx.orgId, input.meetingId, now);
        if (readable.recorder_user_id !== userId) {
          throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can send its follow-up');
        }
      }
      throw error;
    }
    const lockedMeeting = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['id', 'recorder_user_id', 'language', sql<string | null>`text_retention_date::text`.as('text_day')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .executeTakeFirst();
    if (!lockedMeeting || (lockedMeeting.text_day !== null && dayText(lockedMeeting.text_day) <= vnDay(now))) {
      throw notFound();
    }
    if (lockedMeeting.recorder_user_id !== userId) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can send its follow-up');
    }

    // The facts are rebuilt from the chosen stage now; the recorder reviewed another version when the key differs (or when a draft was published since).
    if ((input.versionLanguage !== undefined || input.bilingual === true) && input.stage !== 'published') throw versionStageError();
    if (input.bilingual === true && input.style === 'personal_note') {
      throw new DomainError('FOLLOWUP_BILINGUAL_STYLE', 422, 'Thư song ngữ chỉ áp dụng cho bố cục có mục rõ ràng');
    }
    const originalLang: Lang = lockedMeeting.language === 'en' ? 'en' : 'vi';
    let loaded: StageFacts | null;
    if (input.stage === 'published') {
      loaded = await stageFacts(ctx.trx, ctx.orgId, input.meetingId, 'published', {
        versionLanguage: input.versionLanguage,
        bilingual: input.bilingual,
        originalLang,
        missingVersionAsStale: true,
      });
      if (!loaded) throw noSummary();
    } else {
      loaded = await stageFacts(ctx.trx, ctx.orgId, input.meetingId, 'draft', { originalLang });
      if (!loaded) {
        const pub = await stageFacts(ctx.trx, ctx.orgId, input.meetingId, 'published', { originalLang });
        if (pub) throw staleFollowup();
        throw noDraft();
      }
    }
    if (loaded.key !== input.factsKey) throw staleFollowup();
    if (input.stage === 'draft' && !input.confirmUnpublished) {
      throw new DomainError('UNPUBLISHED_NOT_CONFIRMED', 409, 'Bản tóm tắt này chưa chia sẻ với người dự họp; hãy đánh dấu xác nhận gửi từ bản nháp trước khi gửi');
    }

    // The text is checked here, every time, whatever its origin. `fromVy` + `reviewed` is the recorder's statement that they read Vy's words;
    // it adds a requirement and never removes a check, and the audit records it as a claim (fromVyClaimed, reviewedClaimed), not as where the text came from.
    if (input.fromVy && !input.reviewed) throw new DomainError('FOLLOWUP_NOT_REVIEWED', 409, 'Đọc lại phần Vy viết và chọn "Tôi đã đọc" trước khi gửi');
    const subject = followupClean(input.subject, true);
    const subjectProblem = followupSubjectProblem(subject);
    if (subjectProblem) throw invalidText('subject', subjectProblem);

    const lang = loaded.lang;
    const org = await orgName(ctx.trx, ctx.orgId);
    const batchId = randomUUID();
    let payload: FollowupMail;
    if (input.style === 'personal_note') {
      const body = followupClean(input.body ?? '', false);
      const bodyProblem = followupNoteProblem(body);
      if (bodyProblem) throw invalidText('body', bodyProblem);
      payload = { style: 'personal_note', lang, org, batch: batchId, body, stamp: loaded.stamp };
    } else {
      const greeting = followupClean(input.greeting, true);
      const lead = followupClean(input.lead, false);
      const closing = followupClean(input.closing, false);
      for (const [field, text, max] of [
        ['greeting', greeting, FOLLOWUP_GREETING_MAX],
        ['lead', lead, FOLLOWUP_LEAD_MAX],
        ['closing', closing, FOLLOWUP_CLOSING_MAX],
      ] as const) {
        const problem = followupWordsProblem(text, max);
        if (problem) throw invalidText(field, problem);
      }
      payload = {
        lang,
        org,
        batch: batchId,
        greeting,
        lead,
        closing,
        facts: loaded.facts,
        ...(loaded.secondary ? { secondary: loaded.secondary } : {}),
        stamp: loaded.stamp,
      };
    }

    // The recipients: valid mailboxes, each once.
    const addresses: string[] = [];
    for (const raw of input.recipients) {
      const address = followupAddress(raw);
      if (address === null) throw new DomainError('RECIPIENT_INVALID', 422, 'Có địa chỉ email người nhận không hợp lệ');
      if (!addresses.includes(address)) addresses.push(address);
    }
    if (addresses.length > FOLLOWUP_RECIPIENTS_MAX) throw new DomainError('TOO_MANY_RECIPIENTS', 422, `Một thư cảm ơn gửi tối đa cho ${FOLLOWUP_RECIPIENTS_MAX} người`);
    // Anyone who is not a suggested recipient for this stage (and not the recorder) is flagged: the recorder ticks each such address before the send.
    const suggestedNow = await candidates(ctx.trx, ctx.orgId, input.meetingId, userId, input.stage);
    const known = new Set(suggestedNow.map((c) => c.email));
    // A contact linked to the meeting (a person the recorder linked on purpose) is exempt from the domain rule and keeps no tick, but carries the "external" label in the dialog; a contact that is also a reader is read as a reader (#12169).
    const attendees = new Set(suggestedNow.filter((c) => c.kind === 'attendee').map((c) => c.email));
    const linkedContacts = new Set(suggestedNow.filter((c) => c.kind === 'party' && !attendees.has(c.email)).map((c) => c.email));
    const confirmed = new Set(input.confirmedOutsiders.map((a) => followupAddress(a)).filter((a): a is string => a !== null));
    const own = (await memberProfiles(ctx.trx, [userId])).map((p) => followupAddress(p.email));
    // (#12169) A reader on a domain outside the org's own, or on free mail, needs the tick like an address typed or taken from the invite: the flag is the domain's as well as the meeting's, decided here whatever the client sent. The recorder's own
    // address and the contacts linked to the meeting need none.
    const orgDomains = await internalDomains(ctx);
    const notInMeeting = addresses.filter((a) => !own.includes(a) && !linkedContacts.has(a) && !known.has(a));
    // A reader the meeting knows but whose domain is outside: counted apart, so `outsiders` keeps its meaning (not in the meeting).
    const domainFlagged = addresses.filter((a) => !own.includes(a) && !linkedContacts.has(a) && known.has(a) && followupIsExternalAddress(a, orgDomains));
    const outsiders = [...notInMeeting, ...domainFlagged];
    const unconfirmed = outsiders.filter((a) => !confirmed.has(a));
    if (unconfirmed.length > 0) {
      // Counts only: those not in the meeting, and the rest (readers flagged by their domain).
      const unconfirmedNotInMeeting = notInMeeting.filter((a) => !confirmed.has(a));
      throw new DomainError('RECIPIENT_NOT_CONFIRMED', 409, 'Có người nhận ngoài cuộc họp hoặc ngoài tên miền của tổ chức; hãy đánh dấu từng địa chỉ để xác nhận', undefined, { audit: { outsiders: unconfirmedNotInMeeting.length, domainFlagged: unconfirmed.length - unconfirmedNotInMeeting.length } });
    }

    const batches = await sendsToday(ctx, input.meetingId, cutoff);
    if (batches >= FOLLOWUP_SENDS_PER_MEETING_PER_DAY) {
      throw new DomainError('FOLLOWUP_LIMIT', 429, `Cuộc họp này đã gửi thư cảm ơn ${FOLLOWUP_SENDS_PER_MEETING_PER_DAY} lần trong 24 giờ qua; hãy thử lại sau`);
    }
    // The member's own daily cap on distinct addresses, across all their meetings (#8885): an address already mailed today costs nothing more, a new one counts. Refused with the rate-limit code and an
    // audit row of counts (never an address); the per-meeting limit above stays as it was.
    const already = await addressesMailedToday(ctx, userId, cutoff);
    const hashByAddress = await mailAddressHashes({ trx: ctx.trx }, addresses);
    const fresh = new Set<string>();
    for (const address of addresses) {
      if (own.includes(address)) continue;
      const hash = hashByAddress.get(address);
      if (hash && !already.has(hash)) fresh.add(hash);
    }
    if (fresh.size > 0 && already.size + fresh.size > FOLLOWUP_ADDRESSES_PER_MEMBER_PER_DAY) {
      // 409 and not 429 on purpose: the runtime writes the audit row of a refusal only for 403, 404, 409 and 422, and the cap must leave one (the code stays the rate-limit code).
      throw new DomainError(
        'RATE_LIMITED',
        409,
        `Bạn đã gửi thư cảm ơn tới ${already.size} địa chỉ khác nhau trong 24 giờ qua; mỗi người gửi tối đa ${FOLLOWUP_ADDRESSES_PER_MEMBER_PER_DAY} địa chỉ mỗi ngày. Hãy thử lại sau`,
        undefined,
        { audit: { meetingId: input.meetingId, addressesToday: already.size, newAddresses: fresh.size, capPerMemberPerDay: FOLLOWUP_ADDRESSES_PER_MEMBER_PER_DAY } },
      );
    }
    const repeats = await alreadySentTo(ctx, input.meetingId, addresses, hashByAddress);
    if (repeats.size > 0 && !input.confirmRepeat) {
      throw new DomainError('ALREADY_SENT', 409, 'Đã gửi thư cảm ơn của cuộc họp này cho một số người nhận; gửi lại cần xác nhận', undefined, { audit: { repeated: repeats.size } });
    }

    // The worker validates this at render; a mail it would refuse is refused here, before anything is queued or audited as sent.
    if (!zFollowupMail.safeParse(payload).success || Buffer.byteLength(JSON.stringify(payload), 'utf8') > PAYLOAD_MAX_BYTES) {
      throw new DomainError('FOLLOWUP_TOO_LARGE', 422, 'Nội dung thư quá dài để gửi; hãy rút gọn tóm tắt của cuộc họp rồi chia sẻ lại');
    }
    let queued = 0;
    let suppressed = 0;
    for (const address of addresses) {
      const mail = await createMailMessage(ctx, {
        stream: 'transactional',
        source: FOLLOWUP_MAIL_SOURCE,
        sourceId: input.meetingId,
        templateKey: FOLLOWUP_MAIL_TEMPLATE,
        to: address,
        subject,
        payload,
        status: 'queued',
      });
      if (mail.status === 'suppressed') suppressed += 1;
      else queued += 1;
    }
    // Counts, ids and enum metadata only: no address, no word of the mail.
    ctx.audit({
      meetingId: input.meetingId,
      batchId,
      recipientCount: addresses.length,
      outsiders: notInMeeting.length,
      domainFlagged: domainFlagged.length,
      repeated: repeats.size,
      queued,
      suppressed,
      // What the client SAID about the text, never a fact the server knows (#5928): it cannot tell where a text came from, so the audit names the statements and not a provenance.
      fromVyClaimed: input.fromVy,
      reviewedClaimed: input.reviewed,
      style: input.style,
      stage: input.stage,
      ...(input.versionLanguage ? { versionLanguage: input.versionLanguage } : {}),
      ...(loaded.secondary ? { bilingual: true } : {}),
    });
    return { meetingId: input.meetingId, batchId, queued, suppressed };
  },
});

export const followupQueries = [followupDraft, followupNoteStatus];
export const followupCommands = [followupSend, followupNoteStart];
