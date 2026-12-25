// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic engine for the Meeting Detail Ludy Context Bridge & 1-Click Smart Entity Auto-Suggest (#12633).
// 100% AI-off compatible (zero LLM calls), Vietnamese diacritic-folded title matching via search-fold.ts,
// explicit writable-role RBAC allowlist, BiDi/control/UUID sanitization, and ADR-0047 taint-safe hint selection.
import type {
  Deal,
  MeetingLink,
  MeetingLinkSuggested,
  MeetingResults,
  PartyChoice,
  ProjectSummary,
  QuoteSummary,
  SignEnvelopeBySourceItem,
} from '@ludy/kernel-contract';
import { scrubIds } from './meeting-series-workbench.ts';
import { foldWord } from './search-fold.ts';

export type SmartLinkBridgeLocale = 'vi' | 'en';

export type SmartLinkCandidateKind = 'party' | 'deal' | 'project';

export type SmartLinkCandidateReason =
  | 'calendar_invitee'
  | 'transcript_mention'
  | 'title_match'
  | 'linked_party_open_deal'
  | 'linked_party_title_match';

export interface SmartLinkCandidate {
  kind: SmartLinkCandidateKind;
  targetId: string;
  label: string;
  secondaryLabel: string | null;
  reason: SmartLinkCandidateReason;
  score: number;
  mentions: number;
  invited: boolean;
}

export interface LinkedEntitiesSummary {
  parties: readonly MeetingLink[];
  deal: MeetingLink | null;
  project: MeetingLink | null;
  linkedPartyIds: ReadonlySet<string>;
  linkedDealIds: ReadonlySet<string>;
  linkedProjectIds: ReadonlySet<string>;
  missingParty: boolean;
  missingDeal: boolean;
  missingProject: boolean;
  hasMissingCoreLink: boolean;
}

export interface BuildSmartLinkCandidatesInput {
  meetingTitle: string | null | undefined;
  links: readonly MeetingLink[];
  suggest?: MeetingLinkSuggested | null | undefined;
  projects?: readonly ProjectSummary[] | null | undefined;
  partySearchResults?: readonly PartyChoice[] | null | undefined;
  partySearchQuery?: string | null | undefined;
  dealsByLinkedParty?: readonly Deal[] | null | undefined;
  modules: {
    crm: boolean;
    projects: boolean;
  };
}

export const SMART_LINK_MAX_CANDIDATES = 3;
export const SMART_LINK_TITLE_QUERY_MAX_CHARS = 60;
export const SMART_LINK_WRITABLE_ROLES: ReadonlySet<string> = new Set(['owner', 'admin', 'member']);

const VIETNAMESE_LOCALE_RE = /^vi(?:[-_][a-z0-9]{1,8})*$/i;
const LINE_BREAK_OR_SPACE_CTRL_RE = /[\t\n\r\v\f\u0085\u2028\u2029]+/gu;
const UNSAFE_DISPLAY_RE =
  /(\u{1F3F4}[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]{2,6}\u{E007F})|((?!\u200D)\p{Cf}|(?<!\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)\u200D|\u200D(?!\p{Extended_Pictographic})|\p{Cc}|\p{Cs}|[\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]|\u034F)/gu;
const VARIATION_SELECTORS_RE = /[\uFE00-\uFE0F]/gu;
const WHITESPACE_RUN_RE = /\s+/gu;
const WORD_TOKEN_RE = /[\p{L}\p{N}]+/gu;
const PURE_DIGITS_RE = /^\d+$/;
const DATE_OR_TIME_SEGMENT_RE =
  /\b(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}(?:[-/.]\d{2,4})?|\d{1,2}[:h]\d{2}(?:\s?(?:am|pm))?|(?:q|quy|t|thang|w|wk|tuan)\s*\d{1,2})\b/giu;

const MEETING_STOP_WORDS: ReadonlySet<string> = new Set([
  // Vietnamese meeting & filler words (folded)
  'hop',
  'cuoc',
  'trao',
  'doi',
  'lam',
  'viec',
  'thao',
  'luan',
  'bao',
  'cao',
  'gia',
  'du',
  'an',
  'khach',
  'hang',
  'tac',
  'dong',
  'bien',
  'ban',
  'trien',
  'khai',
  'cap',
  'nhat',
  'tien',
  'do',
  'ke',
  'hoach',
  'tong',
  'ket',
  'noi',
  'bo',
  'tuan',
  'thang',
  'quy',
  'nam',
  'ngay',
  'thu',
  'sang',
  'chieu',
  'toi',
  'hom',
  'nay',
  'voi',
  'cung',
  've',
  'cho',
  'cua',
  'va',
  'tai',
  'tu',
  'den',
  'moi',
  'lan',
  'so',
  'ghi',
  'chu',
  'lich',
  'hen',
  'chao',
  'van',
  'ho',
  'tro',
  // English meeting & filler words
  'meeting',
  'meetings',
  'sync',
  'call',
  'weekly',
  'daily',
  'monthly',
  'quarterly',
  'biweekly',
  'standup',
  'stand',
  'checkin',
  'check',
  'kickoff',
  'kick',
  'review',
  'retro',
  'retrospective',
  'planning',
  'plan',
  'update',
  'updates',
  'status',
  'follow',
  'followup',
  'intro',
  'introduction',
  'demo',
  'onboarding',
  'catchup',
  'catch',
  'touchbase',
  'touch',
  'discussion',
  'discuss',
  'session',
  'notes',
  'minutes',
  'agenda',
  'brief',
  'debrief',
  'alignment',
  'align',
  'internal',
  'external',
  'client',
  'customer',
  'partner',
  'project',
  'deal',
  'quote',
  'proposal',
  'contract',
  'sales',
  'team',
  'with',
  'for',
  'about',
  'from',
  'into',
  'onto',
  'over',
  'the',
  'and',
  're',
  'fw',
  'fwd',
  'jan',
  'feb',
  'mar',
  'apr',
  'may',
  'jun',
  'jul',
  'aug',
  'sep',
  'sept',
  'oct',
  'nov',
  'dec',
  'mon',
  'tue',
  'wed',
  'thu',
  'fri',
  'sat',
  'sun',
  'am',
  'pm',
]);

const LEGAL_ENTITY_WORDS: ReadonlySet<string> = new Set([
  'cong',
  'ty',
  'cty',
  'tnhh',
  'cp',
  'co',
  'phan',
  'tap',
  'doan',
  'doanh',
  'nghiep',
  'mtv',
  'tm',
  'dv',
  'sx',
  'xnk',
  'corp',
  'corporation',
  'inc',
  'llc',
  'ltd',
  'limited',
  'jsc',
  'company',
  'group',
  'holdings',
]);

const KIND_PRIORITY: Record<SmartLinkCandidateKind, number> = {
  party: 0,
  deal: 1,
  project: 2,
};

function normalizeId(raw: string | null | undefined): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

/** Resolves UI locale to 'vi' or 'en' for self-contained Context Bridge copy. */
export function resolveSmartLinkLocale(locale: string | null | undefined): SmartLinkBridgeLocale {
  if (typeof locale !== 'string') return 'vi';
  return VIETNAMESE_LOCALE_RE.test(locale.trim()) ? 'vi' : 'en';
}

/** Explicit writable org role allowlist (fail-closed for viewer, null, undefined, or unknown roles). */
export function isWritableOrgRole(orgRole: string | null | undefined): boolean {
  if (typeof orgRole !== 'string') return false;
  return SMART_LINK_WRITABLE_ROLES.has(orgRole.trim());
}

/** Smart Entity Auto-Suggest is recorder-only AND requires an explicit writable org role. */
export function canSuggestSmartLinks(isRecorder: boolean, orgRole: string | null | undefined): boolean {
  return isRecorder === true && isWritableOrgRole(orgRole);
}

/** Strips unsafe controls, BiDi marks, invisible fillers, and raw UUIDs for safe plain-text UI rendering. */
export function sanitizeSmartLinkText(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const cleaned = raw
    .replace(LINE_BREAK_OR_SPACE_CTRL_RE, ' ')
    .replace(UNSAFE_DISPLAY_RE, (_match, emojiTagSeq: string | undefined) => emojiTagSeq ?? '')
    .normalize('NFC')
    .replace(WHITESPACE_RUN_RE, ' ')
    .trim();
  if (cleaned === '' || cleaned.replace(VARIATION_SELECTORS_RE, '').trim() === '') return '';
  const scrubbed = scrubIds(cleaned).replace(WHITESPACE_RUN_RE, ' ').trim();
  return scrubbed;
}

/** Returns sanitized display text or fallback when empty or only a scrubbed UUID. */
export function displaySmartLinkLabel(raw: string | null | undefined, fallback: string): string {
  const clean = sanitizeSmartLinkText(raw);
  return clean !== '' ? clean : fallback;
}

/** Summarizes current links on a meeting and whether party, deal, or project is still missing. */
export function analyzeLinkedEntities(links: readonly MeetingLink[]): LinkedEntitiesSummary {
  const parties: MeetingLink[] = [];
  const linkedPartyIds = new Set<string>();
  const linkedDealIds = new Set<string>();
  const linkedProjectIds = new Set<string>();
  let deal: MeetingLink | null = null;
  let project: MeetingLink | null = null;

  for (const link of links) {
    const key = normalizeId(link.targetId);
    if (key === '') continue;
    if (link.kind === 'party') {
      if (!linkedPartyIds.has(key)) {
        linkedPartyIds.add(key);
        parties.push(link);
      }
    } else if (link.kind === 'deal') {
      linkedDealIds.add(key);
      if (deal === null) deal = link;
    } else if (link.kind === 'project') {
      linkedProjectIds.add(key);
      if (project === null) project = link;
    }
  }

  const missingParty = parties.length === 0;
  const missingDeal = deal === null;
  const missingProject = project === null;

  return {
    parties,
    deal,
    project,
    linkedPartyIds,
    linkedDealIds,
    linkedProjectIds,
    missingParty,
    missingDeal,
    missingProject,
    hasMissingCoreLink: missingParty || missingDeal || missingProject,
  };
}

interface TokenInfo {
  raw: string;
  folded: string;
}

function tokenizePreservingOriginal(text: string): TokenInfo[] {
  const clean = sanitizeSmartLinkText(text);
  if (clean === '') return [];
  const matches = clean.match(WORD_TOKEN_RE) ?? [];
  const tokens: TokenInfo[] = [];
  for (const raw of matches) {
    const folded = foldWord(raw);
    if (folded !== '') tokens.push({ raw, folded });
  }
  return tokens;
}

function stripDatesForKeywordExtraction(text: string): string {
  const clean = sanitizeSmartLinkText(text);
  if (clean === '') return '';
  return clean.replace(DATE_OR_TIME_SEGMENT_RE, ' ');
}

function extractMeaningfulFoldedTokens(text: string, stripLegalWords: boolean): string[] {
  const tokens = tokenizePreservingOriginal(stripDatesForKeywordExtraction(text));
  const nonStop = tokens.filter(
    (tok) => !MEETING_STOP_WORDS.has(tok.folded) && !PURE_DIGITS_RE.test(tok.folded) && tok.folded.length >= 2,
  );
  if (!stripLegalWords) return nonStop.map((tok) => tok.folded);
  const withoutLegal = nonStop.filter((tok) => !LEGAL_ENTITY_WORDS.has(tok.folded));
  return (withoutLegal.length > 0 ? withoutLegal : nonStop).map((tok) => tok.folded);
}

function containsBoundedPhrase(haystackFolded: string, needleFolded: string): boolean {
  if (needleFolded === '' || haystackFolded === '') return false;
  return ` ${haystackFolded} `.includes(` ${needleFolded} `);
}

function joinFoldedWords(text: string): string {
  return tokenizePreservingOriginal(text)
    .map((tok) => tok.folded)
    .join(' ');
}

/**
 * Deterministically extracts a compact keyword query from a meeting title for bounded `crm.parties.search`.
 * Strips dates/times, VI/EN meeting stop-words, and Vietnamese/English legal prefixes when entity words remain.
 * Returns null when the title has no meaningful entity keywords (avoiding wasteful RPCs).
 */
export function extractMeetingTitleSearchQuery(title: string | null | undefined): string | null {
  if (typeof title !== 'string') return null;
  const cleaned = stripDatesForKeywordExtraction(title);
  if (cleaned === '') return null;
  const tokens = tokenizePreservingOriginal(cleaned);
  if (tokens.length === 0) return null;

  const nonStop = tokens.filter(
    (tok) => !MEETING_STOP_WORDS.has(tok.folded) && !PURE_DIGITS_RE.test(tok.folded) && tok.folded.length >= 2,
  );
  if (nonStop.length === 0) return null;

  const core = nonStop.filter((tok) => !LEGAL_ENTITY_WORDS.has(tok.folded));
  const selected = (core.length > 0 ? core : nonStop).slice(0, 3);
  if (selected.length === 0) return null;

  const seen = new Set<string>();
  const dedupedRaw: string[] = [];
  for (const tok of selected) {
    if (seen.has(tok.folded)) continue;
    seen.add(tok.folded);
    dedupedRaw.push(tok.raw);
  }

  const joined = dedupedRaw.join(' ').trim();
  if (joined.length < 2) return null;

  if (joined.length <= SMART_LINK_TITLE_QUERY_MAX_CHARS) return joined;
  let capped = '';
  for (const ch of joined) {
    if (capped.length + ch.length > SMART_LINK_TITLE_QUERY_MAX_CHARS) break;
    capped += ch;
  }
  const trimmed = capped.trim();
  return trimmed.length >= 2 ? trimmed : null;
}

/**
 * Deterministic Vietnamese diacritic-folded project title matching against active/on-hold projects.
 * Never calls an LLM; skips already-linked projects and non-active/non-on-hold projects.
 */
export function matchProjectsByMeetingTitle(
  meetingTitle: string | null | undefined,
  projects: readonly ProjectSummary[],
  linkedProjectIds: ReadonlySet<string>,
): SmartLinkCandidate[] {
  if (typeof meetingTitle !== 'string' || projects.length === 0) return [];
  const foldedTitle = joinFoldedWords(meetingTitle);
  if (foldedTitle === '') return [];
  const titleTokenSet = new Set(extractMeaningfulFoldedTokens(meetingTitle, false));
  const allTitleTokenSet = new Set(foldedTitle.split(' ').filter((w) => w !== ''));
  if (titleTokenSet.size === 0) return [];

  const matches: SmartLinkCandidate[] = [];
  for (const project of projects) {
    if (project.status !== 'active' && project.status !== 'on_hold') continue;
    const key = normalizeId(project.id);
    if (key === '' || linkedProjectIds.has(key)) continue;

    const cleanName = sanitizeSmartLinkText(project.name);
    if (cleanName === '') continue;

    const foldedProjectName = joinFoldedWords(cleanName);
    const projectTokens = extractMeaningfulFoldedTokens(cleanName, false);
    if (projectTokens.length === 0) continue;

    const uniqueProjectTokens = Array.from(new Set(projectTokens));
    let matchedCount = 0;
    let longestMatched = 0;
    for (const tok of uniqueProjectTokens) {
      if (titleTokenSet.has(tok) || allTitleTokenSet.has(tok)) {
        matchedCount += 1;
        if (tok.length > longestMatched) longestMatched = tok.length;
      }
    }
    if (matchedCount === 0) continue;

    let score = 0;
    if (uniqueProjectTokens.length >= 2 && containsBoundedPhrase(foldedTitle, foldedProjectName)) {
      score = 95;
    } else if (uniqueProjectTokens.length >= 2 && matchedCount === uniqueProjectTokens.length) {
      score = 90;
    } else if (uniqueProjectTokens.length >= 2 && matchedCount >= 2 && matchedCount * 2 >= uniqueProjectTokens.length) {
      score = 76 + Math.min(10, matchedCount * 2);
    } else if (
      uniqueProjectTokens.length === 1 &&
      uniqueProjectTokens[0] !== undefined &&
      uniqueProjectTokens[0].length >= 4 &&
      titleTokenSet.has(uniqueProjectTokens[0])
    ) {
      score = 82;
    } else if (
      uniqueProjectTokens.length === 2 &&
      matchedCount === 1 &&
      longestMatched >= 5 &&
      containsBoundedPhrase(foldedTitle, uniqueProjectTokens.find((t) => titleTokenSet.has(t)) ?? '')
    ) {
      score = 70;
    }

    if (score > 0) {
      matches.push({
        kind: 'project',
        targetId: project.id,
        label: cleanName,
        secondaryLabel: null,
        reason: 'title_match',
        score,
        mentions: 0,
        invited: false,
      });
    }
  }

  return matches;
}

/**
 * Scores CRM party search results against the meeting title and extracted search query using `foldWord`.
 * Keeps only high-confidence deterministic matches and excludes already-linked parties.
 */
export function scorePartySearchCandidates(
  meetingTitle: string | null | undefined,
  searchQuery: string | null | undefined,
  parties: readonly PartyChoice[],
  linkedPartyIds: ReadonlySet<string>,
): SmartLinkCandidate[] {
  if (parties.length === 0) return [];
  const foldedTitle = typeof meetingTitle === 'string' ? joinFoldedWords(meetingTitle) : '';
  const titleCoreTokens = new Set(
    typeof meetingTitle === 'string' ? extractMeaningfulFoldedTokens(meetingTitle, true) : [],
  );
  const queryCoreTokens = new Set(
    typeof searchQuery === 'string' ? extractMeaningfulFoldedTokens(searchQuery, true) : [],
  );
  if (titleCoreTokens.size === 0 && queryCoreTokens.size === 0) return [];

  const matches: SmartLinkCandidate[] = [];
  for (const party of parties) {
    const key = normalizeId(party.id);
    if (key === '' || linkedPartyIds.has(key)) continue;

    const cleanName = sanitizeSmartLinkText(party.name);
    if (cleanName === '') continue;

    const coreTokens = Array.from(new Set(extractMeaningfulFoldedTokens(cleanName, true)));
    if (coreTokens.length === 0) continue;

    const foldedCorePhrase = coreTokens.join(' ');
    let matchedTitleCount = 0;
    let longestMatched = 0;
    for (const tok of coreTokens) {
      if (titleCoreTokens.has(tok) || queryCoreTokens.has(tok)) {
        matchedTitleCount += 1;
        if (tok.length > longestMatched) longestMatched = tok.length;
      }
    }
    if (matchedTitleCount === 0) continue;

    let score = 0;
    if (foldedTitle !== '' && coreTokens.length >= 2 && containsBoundedPhrase(foldedTitle, foldedCorePhrase)) {
      score = 88;
    } else if (coreTokens.length >= 2 && matchedTitleCount === coreTokens.length) {
      score = 84;
    } else if (coreTokens.length >= 2 && matchedTitleCount >= 2 && matchedTitleCount * 2 >= coreTokens.length) {
      score = 74;
    } else if (coreTokens.length === 1 && coreTokens[0] !== undefined && coreTokens[0].length >= 3) {
      score = coreTokens[0].length >= 4 ? 78 : 70;
    } else if (matchedTitleCount >= 1 && longestMatched >= 4 && coreTokens.length <= 3) {
      score = 68;
    }

    if (score > 0) {
      matches.push({
        kind: 'party',
        targetId: party.id,
        label: cleanName,
        secondaryLabel: null,
        reason: 'title_match',
        score,
        mentions: 0,
        invited: false,
      });
    }
  }

  return matches;
}

/**
 * Selects open deals belonging to already-linked CRM parties when no deal is linked yet.
 * Deals whose title also overlaps with the meeting title receive a higher deterministic score.
 */
export function selectDealsByLinkedParties(
  meetingTitle: string | null | undefined,
  deals: readonly Deal[],
  linkedDealIds: ReadonlySet<string>,
): SmartLinkCandidate[] {
  if (deals.length === 0) return [];
  const foldedTitle = typeof meetingTitle === 'string' ? joinFoldedWords(meetingTitle) : '';
  const titleTokens = new Set(
    typeof meetingTitle === 'string' ? extractMeaningfulFoldedTokens(meetingTitle, true) : [],
  );

  const seen = new Set<string>();
  const matches: SmartLinkCandidate[] = [];
  for (const deal of deals) {
    if (deal.stageKind !== 'open') continue;
    const key = normalizeId(deal.id);
    if (key === '' || linkedDealIds.has(key) || seen.has(key)) continue;
    seen.add(key);

    const cleanTitle = sanitizeSmartLinkText(deal.title);
    if (cleanTitle === '') continue;
    const cleanParty = sanitizeSmartLinkText(deal.partyName);

    const dealTokens = Array.from(new Set(extractMeaningfulFoldedTokens(cleanTitle, true)));
    let matchedCount = 0;
    for (const tok of dealTokens) {
      if (titleTokens.has(tok)) matchedCount += 1;
    }
    const phraseMatch = foldedTitle !== '' && dealTokens.length >= 2 && containsBoundedPhrase(foldedTitle, dealTokens.join(' '));
    const titleMatched = phraseMatch || matchedCount >= 2 || (dealTokens.length === 1 && matchedCount === 1 && (dealTokens[0]?.length ?? 0) >= 4);

    matches.push({
      kind: 'deal',
      targetId: deal.id,
      label: cleanTitle,
      secondaryLabel: cleanParty !== '' ? cleanParty : null,
      reason: titleMatched ? 'linked_party_title_match' : 'linked_party_open_deal',
      score: titleMatched ? 86 : 66,
      mentions: 0,
      invited: false,
    });
  }

  return matches;
}

/** Counts unlinked parties and deals returned by `meetings.links.suggest` to gate fallback queries. */
export function countUnlinkedSuggestEntities(
  suggest: MeetingLinkSuggested | null | undefined,
  linked: Pick<LinkedEntitiesSummary, 'linkedPartyIds' | 'linkedDealIds'>,
): { parties: number; deals: number } {
  if (!suggest) return { parties: 0, deals: 0 };
  const partySeen = new Set<string>();
  let parties = 0;
  for (const item of suggest.parties) {
    const key = normalizeId(item.partyId);
    if (key !== '' && !linked.linkedPartyIds.has(key) && !partySeen.has(key)) {
      partySeen.add(key);
      parties += 1;
    }
  }
  const dealSeen = new Set<string>();
  let deals = 0;
  for (const item of suggest.deals) {
    const key = normalizeId(item.dealId);
    if (key !== '' && !linked.linkedDealIds.has(key) && !dealSeen.has(key)) {
      dealSeen.add(key);
      deals += 1;
    }
  }
  return { parties, deals };
}

function compareCandidates(a: SmartLinkCandidate, b: SmartLinkCandidate): number {
  if (b.score !== a.score) return b.score - a.score;
  const kindDiff = KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind];
  if (kindDiff !== 0) return kindDiff;
  const labelDiff = foldWord(a.label).localeCompare(foldWord(b.label));
  if (labelDiff !== 0) return labelDiff;
  return a.targetId.localeCompare(b.targetId);
}

/**
 * Merges all deterministic smart-link suggestion sources, deduplicates by (kind, targetId),
 * balances across missing entity kinds, and caps to top 3 high-confidence candidates.
 */
export function buildSmartLinkCandidates(input: BuildSmartLinkCandidatesInput): SmartLinkCandidate[] {
  const linked = analyzeLinkedEntities(input.links);
  if (!linked.hasMissingCoreLink) return [];

  const pool: SmartLinkCandidate[] = [];
  const unlinkedSuggestCounts = countUnlinkedSuggestEntities(input.suggest, linked);

  // 1. Server deterministic suggestions (calendar invitees + transcript mentions)
  if (input.modules.crm && input.suggest) {
    if (linked.missingParty) {
      for (const party of input.suggest.parties) {
        const key = normalizeId(party.partyId);
        if (key === '' || linked.linkedPartyIds.has(key)) continue;
        const cleanName = sanitizeSmartLinkText(party.name);
        if (cleanName === '') continue;
        const mentions = Math.max(0, Math.trunc(party.mentions));
        pool.push({
          kind: 'party',
          targetId: party.partyId,
          label: cleanName,
          secondaryLabel: null,
          reason: party.invited ? 'calendar_invitee' : 'transcript_mention',
          score: 85 + (party.invited ? 10 : 0) + Math.min(mentions, 5) * 2,
          mentions,
          invited: party.invited,
        });
      }
    }
    if (linked.missingDeal) {
      for (const deal of input.suggest.deals) {
        const key = normalizeId(deal.dealId);
        if (key === '' || linked.linkedDealIds.has(key)) continue;
        const cleanTitle = sanitizeSmartLinkText(deal.title);
        if (cleanTitle === '') continue;
        const cleanParty = sanitizeSmartLinkText(deal.partyName);
        pool.push({
          kind: 'deal',
          targetId: deal.dealId,
          label: cleanTitle,
          secondaryLabel: cleanParty !== '' ? cleanParty : null,
          reason: deal.invited ? 'calendar_invitee' : 'transcript_mention',
          score: 84 + (deal.invited ? 10 : 0),
          mentions: 0,
          invited: deal.invited,
        });
      }
    }
  }

  // 2. Deterministic Vietnamese diacritic-folded project title match (only when missing project)
  if (input.modules.projects && linked.missingProject && input.projects && input.projects.length > 0) {
    pool.push(...matchProjectsByMeetingTitle(input.meetingTitle, input.projects, linked.linkedProjectIds));
  }

  // 3. Bounded title-keyword party search fallback (only when missing party and suggest returned 0 unlinked parties)
  if (
    input.modules.crm &&
    linked.missingParty &&
    unlinkedSuggestCounts.parties === 0 &&
    input.partySearchResults &&
    input.partySearchResults.length > 0
  ) {
    pool.push(
      ...scorePartySearchCandidates(
        input.meetingTitle,
        input.partySearchQuery,
        input.partySearchResults,
        linked.linkedPartyIds,
      ),
    );
  }

  // 4. Linked-party open deal fallback (only when party linked, deal missing, and suggest returned 0 unlinked deals)
  if (
    input.modules.crm &&
    !linked.missingParty &&
    linked.missingDeal &&
    unlinkedSuggestCounts.deals === 0 &&
    input.dealsByLinkedParty &&
    input.dealsByLinkedParty.length > 0
  ) {
    pool.push(...selectDealsByLinkedParties(input.meetingTitle, input.dealsByLinkedParty, linked.linkedDealIds));
  }

  if (pool.length === 0) return [];

  // Deduplicate by (kind, normalizedId), keeping the highest-scoring entry.
  const deduped = new Map<string, SmartLinkCandidate>();
  for (const candidate of pool) {
    const dedupeKey = `${candidate.kind}:${normalizeId(candidate.targetId)}`;
    const existing = deduped.get(dedupeKey);
    if (!existing || compareCandidates(candidate, existing) < 0) {
      deduped.set(dedupeKey, candidate);
    }
  }

  const sorted = Array.from(deduped.values()).sort(compareCandidates);
  if (sorted.length <= SMART_LINK_MAX_CANDIDATES) return sorted;

  // Preserve cross-entity diversity when more than 3 candidates exist: take top 1 per kind first, then fill by score.
  const picked: SmartLinkCandidate[] = [];
  const pickedKeys = new Set<string>();
  const kinds: readonly SmartLinkCandidateKind[] = ['party', 'deal', 'project'];
  for (const kind of kinds) {
    const bestOfKind = sorted.find((c) => c.kind === kind);
    if (bestOfKind) {
      const k = `${bestOfKind.kind}:${normalizeId(bestOfKind.targetId)}`;
      picked.push(bestOfKind);
      pickedKeys.add(k);
    }
  }
  for (const candidate of sorted) {
    if (picked.length >= SMART_LINK_MAX_CANDIDATES) break;
    const k = `${candidate.kind}:${normalizeId(candidate.targetId)}`;
    if (!pickedKeys.has(k)) {
      picked.push(candidate);
      pickedKeys.add(k);
    }
  }

  return picked.slice(0, SMART_LINK_MAX_CANDIDATES).sort(compareCandidates);
}

/** Picks the most relevant current quote summary for a linked deal (preferring non-superseded active quotes). */
export function pickLatestQuoteSummary(quotes: readonly QuoteSummary[] | null | undefined): QuoteSummary | null {
  if (!Array.isArray(quotes) || quotes.length === 0) return null;
  const active = quotes.filter((q) => q.status !== 'superseded');
  const pool = active.length > 0 ? active : quotes;
  const sorted = [...pool].sort((a, b) => {
    const revDiff = (b.revision ?? 0) - (a.revision ?? 0);
    if (revDiff !== 0) return revDiff;
    const updatedA = typeof a.updatedAt === 'string' ? a.updatedAt : '';
    const updatedB = typeof b.updatedAt === 'string' ? b.updatedAt : '';
    if (updatedB !== updatedA) return updatedB.localeCompare(updatedA);
    return b.id.localeCompare(a.id);
  });
  return sorted[0] ?? null;
}

/** Picks the latest eSign envelope matching the meeting ID from `sign.envelope.by_source`. */
export function pickMeetingMinutesEnvelope(
  items: readonly SignEnvelopeBySourceItem[] | null | undefined,
  meetingId: string,
): SignEnvelopeBySourceItem | null {
  if (!Array.isArray(items) || items.length === 0) return null;
  const target = normalizeId(meetingId);
  const matching = items.filter((item) => normalizeId(item.sourceId) === target);
  if (matching.length === 0) return null;
  const sorted = [...matching].sort((a, b) => {
    const updatedA = typeof a.updatedAt === 'string' ? a.updatedAt : '';
    const updatedB = typeof b.updatedAt === 'string' ? b.updatedAt : '';
    if (updatedB !== updatedA) return updatedB.localeCompare(updatedA);
    return b.envelopeId.localeCompare(a.envelopeId);
  });
  return sorted[0] ?? null;
}

/** True when the meeting has published minutes (summary or published action item) eligible for eSign status lookup. */
export function hasPublishedMeetingMinutes(results: Pick<MeetingResults, 'published' | 'items'> | null | undefined): boolean {
  if (!results) return false;
  if (results.published !== null && results.published !== undefined) return true;
  return Array.isArray(results.items) && results.items.some((item) => item.stage === 'published');
}

/**
 * Counts open action items from already-loaded MeetingResults (0 extra RPCs).
 * Respects ADR-0047 visibility: non-recorders only count published open items; recorders see draft + published.
 */
export function countOpenActionItems(
  results: Pick<MeetingResults, 'items'> | null | undefined,
  isRecorder: boolean,
): number {
  if (!results || !Array.isArray(results.items)) return 0;
  let count = 0;
  for (const item of results.items) {
    if (item.status !== 'suggested') continue;
    if (!isRecorder && item.stage !== 'published') continue;
    count += 1;
  }
  return count;
}

export interface SmartLinkBridgeCopy {
  bridgeTitle: string;
  kindParty: string;
  kindDeal: string;
  kindProject: string;
  kindQuote: string;
  kindSign: string;
  unnamedParty: string;
  unnamedDeal: string;
  unnamedProject: string;
  unnamedQuote: string;
  dealStageOpen: string;
  dealStageWon: string;
  dealStageLost: string;
  projectStatusActive: string;
  projectStatusOnHold: string;
  projectStatusDone: string;
  projectStatusArchived: string;
  quoteStatusDraft: string;
  quoteStatusSent: string;
  quoteStatusAccepted: string;
  quoteStatusDeclined: string;
  quoteStatusSuperseded: string;
  quoteExpired: string;
  signStatusDraft: string;
  signStatusSent: string;
  signStatusInProgress: string;
  signStatusCompleted: string;
  signStatusDeclined: string;
  signStatusVoided: string;
  signStatusExpired: string;
  signStale: string;
  openActionsLabel: (count: number) => string;
  moreParties: (count: number) => string;
  suggestTitle: string;
  suggestHint: string;
  suggestDismiss: string;
  suggestLinkNow: string;
  suggestLinking: string;
  suggestReasonInvitee: string;
  suggestReasonMention: (mentions: number) => string;
  suggestReasonTitleMatch: string;
  suggestReasonLinkedPartyDeal: string;
  suggestLinkedToast: (kindLabel: string, name: string) => string;
  suggestLinkedAnnouncement: (kindLabel: string, name: string) => string;
}

export const SMART_LINK_BRIDGE_COPY: Record<SmartLinkBridgeLocale, SmartLinkBridgeCopy> = {
  vi: {
    bridgeTitle: 'Ngữ cảnh Ludy',
    kindParty: 'Khách hàng',
    kindDeal: 'Cơ hội',
    kindProject: 'Dự án',
    kindQuote: 'Báo giá',
    kindSign: 'Ký biên bản',
    unnamedParty: 'Khách hàng chưa đặt tên',
    unnamedDeal: 'Cơ hội chưa đặt tên',
    unnamedProject: 'Dự án chưa đặt tên',
    unnamedQuote: 'Báo giá',
    dealStageOpen: 'Đang mở',
    dealStageWon: 'Chốt thành công',
    dealStageLost: 'Thất bại',
    projectStatusActive: 'Đang chạy',
    projectStatusOnHold: 'Tạm dừng',
    projectStatusDone: 'Hoàn thành',
    projectStatusArchived: 'Lưu trữ',
    quoteStatusDraft: 'Nháp',
    quoteStatusSent: 'Đã gửi',
    quoteStatusAccepted: 'Đã duyệt',
    quoteStatusDeclined: 'Từ chối',
    quoteStatusSuperseded: 'Đã thay thế',
    quoteExpired: 'Hết hạn',
    signStatusDraft: 'Nháp',
    signStatusSent: 'Chờ ký',
    signStatusInProgress: 'Đang ký',
    signStatusCompleted: 'Đã ký đủ',
    signStatusDeclined: 'Từ chối',
    signStatusVoided: 'Đã hủy',
    signStatusExpired: 'Hết hạn',
    signStale: 'Bản cũ',
    openActionsLabel: (count) => `${count} đầu việc đang mở`,
    moreParties: (count) => `+${count} liên hệ khác`,
    suggestTitle: 'Gợi ý gắn hồ sơ Ludy',
    suggestHint: 'Gợi ý tự động từ tiêu đề, lời mời lịch và nội dung họp. Bạn chọn gắn thủ công, hệ thống không tự thay đổi.',
    suggestDismiss: 'Ẩn gợi ý',
    suggestLinkNow: 'Gắn ngay',
    suggestLinking: 'Đang gắn...',
    suggestReasonInvitee: 'Khớp khách mời lịch họp',
    suggestReasonMention: (mentions) => (mentions > 1 ? `Nhắc ${mentions} lần trong cuộc họp` : 'Có nhắc trong cuộc họp'),
    suggestReasonTitleMatch: 'Khớp tiêu đề cuộc họp',
    suggestReasonLinkedPartyDeal: 'Cơ hội đang mở của khách hàng đã gắn',
    suggestLinkedToast: (kindLabel, name) => `Đã gắn ${kindLabel.toLowerCase()}: ${name}`,
    suggestLinkedAnnouncement: (kindLabel, name) => `Đã gắn ${kindLabel.toLowerCase()} ${name} vào cuộc họp.`,
  },
  en: {
    bridgeTitle: 'Ludy context',
    kindParty: 'Contact',
    kindDeal: 'Deal',
    kindProject: 'Project',
    kindQuote: 'Quote',
    kindSign: 'Minutes eSign',
    unnamedParty: 'Unnamed contact',
    unnamedDeal: 'Unnamed deal',
    unnamedProject: 'Unnamed project',
    unnamedQuote: 'Quote',
    dealStageOpen: 'Open',
    dealStageWon: 'Won',
    dealStageLost: 'Lost',
    projectStatusActive: 'Active',
    projectStatusOnHold: 'On hold',
    projectStatusDone: 'Done',
    projectStatusArchived: 'Archived',
    quoteStatusDraft: 'Draft',
    quoteStatusSent: 'Sent',
    quoteStatusAccepted: 'Accepted',
    quoteStatusDeclined: 'Declined',
    quoteStatusSuperseded: 'Superseded',
    quoteExpired: 'Expired',
    signStatusDraft: 'Draft',
    signStatusSent: 'Sent',
    signStatusInProgress: 'In progress',
    signStatusCompleted: 'Completed',
    signStatusDeclined: 'Declined',
    signStatusVoided: 'Voided',
    signStatusExpired: 'Expired',
    signStale: 'Outdated',
    openActionsLabel: (count) => (count === 1 ? '1 open action item' : `${count} open action items`),
    moreParties: (count) => `+${count} more contacts`,
    suggestTitle: 'Suggested Ludy records',
    suggestHint: 'Deterministic suggestions from the title, calendar invitees, and transcript. Nothing links until you click Link now.',
    suggestDismiss: 'Dismiss',
    suggestLinkNow: 'Link now',
    suggestLinking: 'Linking...',
    suggestReasonInvitee: 'Matches calendar invitee',
    suggestReasonMention: (mentions) => (mentions > 1 ? `Mentioned ${mentions} times` : 'Mentioned in meeting'),
    suggestReasonTitleMatch: 'Matches meeting title',
    suggestReasonLinkedPartyDeal: 'Open deal for linked contact',
    suggestLinkedToast: (kindLabel, name) => `Linked ${kindLabel.toLowerCase()}: ${name}`,
    suggestLinkedAnnouncement: (kindLabel, name) => `Linked ${kindLabel.toLowerCase()} ${name} to this meeting.`,
  },
};

export function getSmartLinkBridgeCopy(locale: SmartLinkBridgeLocale): SmartLinkBridgeCopy {
  return SMART_LINK_BRIDGE_COPY[locale];
}
