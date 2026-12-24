// SPDX-License-Identifier: AGPL-3.0-only
// Mobile Smart Post-Meeting Share & Audience Suggestions pure model (Issue #12525, ADR-0047 Safe):
// 100% Hermes-safe (zero Unicode property escapes, zero regex lookbehinds, zero kernel-contract imports),
// works 100% offline and with AI off.

import type { Locale } from '../approvals/format.ts';
import type { OrgRole } from '../conversations/model.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import {
  REDACTION_MARK_BY_KIND,
  type MeetingActionItem,
  type MeetingRedactionKind,
  type MeetingResults,
  type OrgMemberSummary,
  type ResolvedMeetingLink,
} from './model.ts';

export const MEETING_ZALO_DRAFT_MAX = 2000;

export const MOBILE_SMART_SHARE_FORMATS = [
  'client_safe',
  'zalo_quick',
  'internal_team',
  'followup_email',
] as const;
export type MobileSmartShareFormat = (typeof MOBILE_SMART_SHARE_FORMATS)[number];

export const MOBILE_SMART_SHARE_LOCALES = ['vi', 'en'] as const;
export type MobileSmartShareLocale = Locale;

export type MobileSmartShareAudienceKind = 'party' | 'deal' | 'project' | 'reader';
export type MobileSmartShareAudienceCategory = 'external' | 'internal';

export interface MobileSmartShareAudienceChip {
  readonly id: string;
  readonly kind: MobileSmartShareAudienceKind;
  readonly category: MobileSmartShareAudienceCategory;
  readonly label: string;
  readonly isFallbackLabel?: boolean | undefined;
  readonly recommendedFormat: MobileSmartShareFormat;
}

export type MobileSmartShareGate =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: 'viewer' | 'unpublished' | 'tainted' };

export interface MobileSmartShareRedactionInfo {
  readonly hasRedactionMarks: boolean;
  readonly kinds: readonly MeetingRedactionKind[];
  readonly marks: readonly string[];
}

export interface MobileSmartSharePackSuccess {
  readonly ok: true;
  readonly format: MobileSmartShareFormat;
  readonly locale: MobileSmartShareLocale;
  readonly subject: string | null;
  readonly body: string;
  readonly text: string;
  readonly charCount: number;
  readonly maxChars: number | null;
  readonly truncated: boolean;
  readonly redaction: MobileSmartShareRedactionInfo;
}

export type MobileSmartSharePackOutcome =
  | MobileSmartSharePackSuccess
  | { readonly ok: false; readonly reason: 'viewer' | 'unpublished' | 'tainted' | 'empty' };

export interface MobileSmartShareLinkedContext {
  readonly parties?: readonly string[] | undefined;
  readonly deals?: readonly string[] | undefined;
  readonly projects?: readonly string[] | undefined;
}

export interface MobileSmartShareCopy {
  readonly title: string;
  readonly subtitle: string;
  readonly publishedOnlyBadge: string;
  readonly offlineReadyBadge: string;
  readonly audiencesHeading: string;
  readonly audiencesHint: string;
  readonly audiencesEmpty: string;
  readonly kindParty: string;
  readonly kindDeal: string;
  readonly kindProject: string;
  readonly kindReader: string;
  readonly formatsHeading: string;
  readonly localeVi: string;
  readonly localeEn: string;
  readonly formatLabels: Readonly<Record<MobileSmartShareFormat, string>>;
  readonly formatHints: Readonly<Record<MobileSmartShareFormat, string>>;
  readonly redactionWarningTitle: string;
  readonly redactionWarningBody: (marks: readonly string[]) => string;
  readonly subjectLabel: string;
  readonly previewHeading: string;
  readonly charCount: (count: number) => string;
  readonly zaloBudget: (count: number, max: number) => string;
  readonly zaloTruncatedNotice: string;
  readonly shareButton: string;
  readonly copyButton: string;
  readonly sharedStatus: string;
  readonly shareDismissedStatus: string;
  readonly shareFailedStatus: string;
  readonly copiedStatus: string;
  readonly copyFailedStatus: string;
  readonly manualSendNotice: string;
  readonly emptyNotice: string;
}

const REDACTION_ENTRIES: ReadonlyArray<readonly [MeetingRedactionKind, string]> = (
  Object.entries(REDACTION_MARK_BY_KIND) as Array<[MeetingRedactionKind, string]>
).map(([kind, mark]) => [kind, mark.normalize('NFC')]);

// Strictly ASCII / explicit BMP ranges only (100% Hermes-safe, zero Unicode property escapes or lookbehind).
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const EMAIL_RE =
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?:(?::\d+)?(?:[/#?][^\s<>]*)?)?/g;
const SCHEME_URL_RE = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s<>]+/gi;
const MEDIA_PATH_RE = /\/api\/[^\s<>]*/gi;
const BARE_HOST_RE =
  /\b((?:[a-z0-9-]{1,63}\.){1,10})([a-z]{2,24}|xn--[a-z0-9-]{1,59})(:\d+)?([/?#][^\s<>]*)?/gi;
const EMAIL_LIKE_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/;
const VN_84_PHONE_RE =
  /(?:\(\+?84\)|\+84|\b84)(?:[ \t.-]?\(0\))?(?:[ \t.-]?[35789](?:[ \t.-]?\d){8}|[ \t.-]?2(?:[ \t.-]?\d){8,9})\b/g;
const INTL_PHONE_RE =
  /(?:\(\+\d{1,3}\)|\+\d{1,3})(?:[ \t.-]?\(0?\d{0,3}\))?(?:[ \t.-]?\d{1,4}(?:[ \t.-]\d{1,4}){1,4}|[ \t.-]?\d{6,12})\b/g;
const LOCAL_PHONE_RE =
  /(?:\(0\d{1,3}\)[ \t.-]?\d(?:[ \t.-]?\d){6,8}\b|\b0(?:[ \t.-]?[35789](?:[ \t.-]?\d){8}|[ \t.-]?2(?:[ \t.-]?\d){8,9}|[ \t.-]?1(?:[ \t.-]?\d){9})\b)/g;
const UNSIGNED_THOUSANDS_RE = /^\d{1,3}(?:\.\d{3}){2,}$/;
const SIGNED_THOUSANDS_RE = /^\+\d{1,3}(?:\.\d{3}){2,}$/;
const CURRENCY_AFTER_RE =
  /^[ \t]*(?:(?:đ|đồng|triệu|tỷ)(?![a-z0-9\u00c0-\u024f\u1e00-\u1eff])|₫|vnd\b|usd\b|eur\b|%)/i;
const DATE_PREFIX_RE = /^(?:0[1-9]|[12]\d|3[01])([.-])(?:0[1-9]|1[0-2])\1(?:19|20)\d{2}(?:$|[\s.-])/;
const ISO_DATE_PREFIX_RE = /^(?:19|20)\d{2}([.-])(?:0[1-9]|1[0-2])\1(?:0[1-9]|[12]\d|3[01])(?:$|[\s.-])/;
const LABELED_ID_RE =
  /\b(?:CCCD|CMND|MST|STK|TK)[^\d\r\n.;!?()[\]|]{0,30}(\d[\d \t.-]{6,18}\d)\b/gi;
const SPELLED_LABELED_ID_RE =
  /(^|[\s(,;:])(?:số[ \t]+tài[ \t]+khoản|mã[ \t]+số[ \t]+thuế|căn[ \t]+cước[ \t]+công[ \t]+dân)[^\d\r\n.;!?()[\]|]{0,30}(\d[\d \t.-]{6,18}\d)\b/gi;
const TWELVE_DIGIT_ID_RE = /\b\d{12}\b/g;

const words = (list: string): ReadonlySet<string> => new Set(list.split(' '));
const TLDS_ANY_CASE = words('com org edu gov biz xyz vn');
const TLDS_COMMON = words('com net org vn io me us app dev ai co so ly gl link info test');
const TLDS_GENERIC = words(
  'net app dev link info test cloud ' +
    'academy agency asia blog business cafe care center chat click club codes company consulting design digital directory ' +
    'education email events exchange express finance fund gle global group guide health help host hosting int international ' +
    'life live marketing market media mil mobi money museum network news one online page partners photos plus press pro ' +
    'run sale school services shop site social software solutions space store studio support systems team tech today ' +
    'tools top training travel video vip watch website wiki work works world zone',
);
const COUNTRY_TLDS = words(
  'ac ad ae af ag ai al am ao aq ar as at au aw ax az ba bb bd be bf bg bh bi bj bm bn bo br bs bt bw by bz ca cc cd cf ' +
    'cg ch ci ck cl cm cn co cr cu cv cw cx cy cz de dj dk dm do dz ec ee eg er es et eu fi fj fk fm fo fr ga gd ge gf ' +
    'gg gh gi gl gm gn gp gq gr gs gt gu gw gy hk hm hn hr ht hu id ie il im in io iq ir is it je jm jo jp ke kg kh ki ' +
    'km kn kp kr kw ky kz la lb lc li lk lr ls lt lu lv ly ma mc md me mg mh mk ml mm mn mo mp mq mr ms mt mu mv mw mx ' +
    'my mz na nc ne nf ng ni nl no np nr nu nz om pa pe pf pg ph pk pl pm pn pr ps pt pw py qa re ro rs ru rw sa sb sc ' +
    'sd se sg sh si sk sl sm sn so sr ss st su sv sx sy sz tc td tf tg th tj tk tl tm tn to tr tt tv tw tz ua ug uk us ' +
    'uy uz va vc ve vg vi vn vu wf ws ye yt za zm zw',
);
const STANDALONE_SINGLE_LABEL_TLDS = words(
  'com net org edu gov biz xyz vn io app dev cloud site online shop store tech info test example invalid localhost',
);
const ABBREVIATIONS = words('tp tt tx q p h kcn kdt mr mrs ms dr ts ths pgs gs');
const FILE_EXTENSIONS = words('md sh py rs pl');
const ACCENTED_RE = /[\u00c0-\u024f\u1e00-\u1eff]|[\u0300-\u036f]/;

function isBareLink(
  labels: readonly string[],
  tld: string,
  tail: string,
  before: string,
  hasPort: boolean,
  after: string,
): boolean {
  if (before === '@' || before === '/' || before === '.') return false;
  if (ACCENTED_RE.test(before)) return false;
  const lower = tld.toLowerCase();
  const isLower = tld === lower;
  const single = labels.length === 1;
  if (tail.length === 0 && !hasPort) {
    if (ACCENTED_RE.test(after)) return false;
    if (labels.every((l) => /^\d+$/.test(l))) return false;
    if (ABBREVIATIONS.has((labels[0] ?? '').toLowerCase())) return false;
    if (single) {
      return isLower && (STANDALONE_SINGLE_LABEL_TLDS.has(lower) || lower.startsWith('xn--'));
    }
    if (TLDS_ANY_CASE.has(lower) || lower.startsWith('xn--')) return true;
    return isLower && (TLDS_COMMON.has(lower) || TLDS_GENERIC.has(lower) || COUNTRY_TLDS.has(lower));
  }
  if (/[?&][\w.-]+=/.test(tail)) return true;
  if (isLower && TLDS_COMMON.has(lower)) return true;
  if (!single && TLDS_ANY_CASE.has(lower)) return true;
  if ((single || !isLower) && ABBREVIATIONS.has((labels[0] ?? '').toLowerCase())) return false;
  if (TLDS_ANY_CASE.has(lower) || lower.startsWith('xn--')) return true;
  const generic = TLDS_GENERIC.has(lower);
  if (!generic && !COUNTRY_TLDS.has(lower)) return false;
  if (isLower) return !(single && FILE_EXTENSIONS.has(lower));
  const parent = (labels[labels.length - 1] ?? '').toLowerCase();
  if (!single) return generic || parent === 'net' || TLDS_ANY_CASE.has(parent);
  const host = [...labels, tld].join('.');
  return generic && host === host.toUpperCase() && host !== 'ASP.NET';
}

function scrubBareLinks(text: string): string {
  let out = '';
  let kept = 0;
  BARE_HOST_RE.lastIndex = 0;
  for (let match = BARE_HOST_RE.exec(text); match; match = BARE_HOST_RE.exec(text)) {
    const [link, labels = '', tld = '', port = '', tail = ''] = match;
    const before = text.charAt(match.index - 1);
    const after = text.charAt(match.index + link.length);
    if (isBareLink(labels.slice(0, -1).split('.'), tld, tail, before, port.length > 0, after)) {
      out += text.slice(kept, match.index);
      kept = match.index + link.length;
    } else {
      const glued = ACCENTED_RE.test(before);
      const nextIdx = match.index + (glued ? labels.indexOf('.') + 1 : link.length - tail.length);
      BARE_HOST_RE.lastIndex = Math.max(match.index + 1, nextIdx);
    }
  }
  return out + text.slice(kept);
}

function stripUnsafeCharsPreserveNewlines(raw: string): string {
  if (raw.length === 0) return '';
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) {
        if (!(code === 0xdb40 && next >= 0xdc00 && next <= 0xdc7f)) {
          out += raw[i]! + raw[i + 1]!;
        }
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if (code === 0x0a) {
      out += '\n';
      continue;
    }
    if (code === 0x0d) {
      if (i + 1 < raw.length && raw.charCodeAt(i + 1) === 0x0a) {
        i += 1;
      }
      out += '\n';
      continue;
    }
    if (code === 0x2028 || code === 0x2029) {
      out += '\n';
      continue;
    }
    if (
      code === 0x09 ||
      code === 0x00a0 ||
      (code >= 0x2000 && code <= 0x200a) ||
      code === 0x202f ||
      code === 0x205f ||
      code === 0x3000
    ) {
      out += ' ';
      continue;
    }
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x00ad ||
      code === 0x034f ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x206f) ||
      code === 0xfeff
    ) {
      continue;
    }
    if ((code >= 0x2010 && code <= 0x2014) || code === 0x2212) {
      out += '-';
      continue;
    }
    out += raw[i]!;
  }
  return out.normalize('NFC');
}

function isSignedGroupedAmount(match: string, after: string): boolean {
  if (!SIGNED_THOUSANDS_RE.test(match)) return false;
  if (CURRENCY_AFTER_RE.test(after)) return true;
  if (match.startsWith('+84.')) return false;
  return match.endsWith('.000');
}

function scrubLabeledIds(text: string): string {
  const isSensitiveNumber = (num: string, after: string): boolean => {
    if (DATE_PREFIX_RE.test(num) || ISO_DATE_PREFIX_RE.test(num)) {
      return false;
    }
    if (UNSIGNED_THOUSANDS_RE.test(num) && CURRENCY_AFTER_RE.test(after)) {
      return false;
    }
    const digits = num.replace(/\D/g, '');
    return digits.length >= 8 && digits.length <= 18;
  };
  return text
    .replace(LABELED_ID_RE, (match, num: string, offset: number, full: string) => {
      const after = full.slice(offset + match.length);
      return isSensitiveNumber(num, after) ? '' : match;
    })
    .replace(
      SPELLED_LABELED_ID_RE,
      (match, prefix: string, num: string, offset: number, full: string) => {
        const after = full.slice(offset + match.length);
        return isSensitiveNumber(num, after) ? prefix : match;
      },
    );
}

function scrubPhoneNumbers(text: string): string {
  return text
    .replace(VN_84_PHONE_RE, (match, offset: number, full: string) => {
      const after = full.slice(offset + match.length);
      if (
        isSignedGroupedAmount(match, after) ||
        UNSIGNED_THOUSANDS_RE.test(match) ||
        DATE_PREFIX_RE.test(match) ||
        ISO_DATE_PREFIX_RE.test(match)
      ) {
        return match;
      }
      return '';
    })
    .replace(INTL_PHONE_RE, (match, offset: number, full: string) => {
      const after = full.slice(offset + match.length);
      if (isSignedGroupedAmount(match, after) || DATE_PREFIX_RE.test(match) || ISO_DATE_PREFIX_RE.test(match)) {
        return match;
      }
      const digits = match.replace(/\D/g, '');
      if (digits.length < 8 || digits.length > 15) return match;
      return '';
    })
    .replace(LOCAL_PHONE_RE, (match) => {
      if (UNSIGNED_THOUSANDS_RE.test(match) || DATE_PREFIX_RE.test(match) || ISO_DATE_PREFIX_RE.test(match)) {
        return match;
      }
      const digits = match.replace(/\D/g, '');
      if (digits.length < 9 || digits.length > 12) return match;
      return '';
    });
}

function normalizeWhitespaceLines(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/[ \t]{2,}/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Hermes-safe external PII/URL/phone/email/UUID scrubber for `client_safe` and `zalo_quick`.
 * Preserves `REDACTION_MARK_BY_KIND` markers so users still see redaction warnings.
 */
export function scrubMobileExternalShareText(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const cleaned = stripUnsafeCharsPreserveNewlines(raw);
  const withoutUrls = scrubBareLinks(
    cleaned.replace(SCHEME_URL_RE, '').replace(EMAIL_RE, ''),
  ).replace(MEDIA_PATH_RE, '');
  const withoutIds = scrubLabeledIds(withoutUrls.replace(UUID_RE, '')).replace(TWELVE_DIGIT_ID_RE, '');
  const withoutPhones = scrubPhoneNumbers(withoutIds);
  return normalizeWhitespaceLines(withoutPhones);
}

/**
 * Hermes-safe internal sanitizer for `internal_team` and `followup_email`.
 */
export function sanitizeMobileInternalShareText(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const cleaned = stripUnsafeCharsPreserveNewlines(raw).replace(MEDIA_PATH_RE, '');
  return normalizeWhitespaceLines(cleaned);
}

function isRawUuidString(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.trim());
}

/**
 * Builds a collision-free scope key combining serverUrl, orgSlug, userId, and meetingId.
 */
export function buildMobileSmartShareScope(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  meetingId: string,
): string {
  return [serverUrl, orgSlug, userId ?? '', meetingId].join('\0');
}

/**
 * Fail-closed user ID comparison for session binding fencing (trimmed, case-insensitive).
 */
export function isStrictSmartShareUserMatch(
  boundUserId: string | null | undefined,
  expectedUserId: string | null | undefined,
): boolean {
  if (typeof boundUserId !== 'string' || typeof expectedUserId !== 'string') return false;
  const a = boundUserId.trim().toLowerCase();
  const b = expectedUserId.trim().toLowerCase();
  return a !== '' && a === b;
}

/**
 * Pure session + epoch + scope fencing check for Mobile async actions and queries.
 */
export function isMobileSmartShareSessionValid(input: {
  activeScope: string;
  currentScope: string;
  startEpoch: number;
  currentEpoch: number;
  sessionStatus: string;
  sessionReadOnly?: boolean | undefined;
  sessionServerUrl?: string | null | undefined;
  sessionOrgSlug?: string | null | undefined;
  boundUserId: string | null | undefined;
  serverUrl: string;
  orgSlug: string;
  userId: string | null | undefined;
  allowReadOnly?: boolean | undefined;
}): boolean {
  if (input.activeScope !== input.currentScope) return false;
  if (input.startEpoch !== input.currentEpoch) return false;
  if (input.sessionStatus !== 'active') return false;
  if (!input.allowReadOnly && input.sessionReadOnly === true) return false;
  if (input.sessionServerUrl !== input.serverUrl) return false;
  if (input.sessionOrgSlug !== input.orgSlug) return false;
  return isStrictSmartShareUserMatch(input.boundUserId, input.userId);
}

/**
 * Hard ADR-0047 visibility and safety gate on Mobile:
 * - Strictly hidden for `viewer` role (0 RPC calls).
 * - Blocked whenever `!results?.published` or `results.published.tainted === true`.
 */
export function canShowMobileSmartShare(input: {
  role: OrgRole | null | undefined;
  results: MeetingResults | null | undefined;
}): MobileSmartShareGate {
  if (!input.role || input.role === 'viewer') {
    return { allowed: false, reason: 'viewer' };
  }
  if (!input.results || !input.results.published) {
    return { allowed: false, reason: 'unpublished' };
  }
  if (input.results.published.tainted === true) {
    return { allowed: false, reason: 'tainted' };
  }
  return { allowed: true };
}

/**
 * Strict ADR-0047 published-only filter for action items on Mobile.
 */
export function filterMobilePublishedShareItems(
  items: readonly MeetingActionItem[] | null | undefined,
): MeetingActionItem[] {
  if (!Array.isArray(items)) return [];
  return items.filter(
    (item) =>
      item.stage === 'published' &&
      item.tainted !== true &&
      item.status !== 'dismissed' &&
      sanitizeHermesDisplayLine(item.title) !== '',
  );
}

/**
 * Detects any `REDACTION_MARK_BY_KIND` markers present in the given strings.
 */
export function detectMobileRedactionMarks(
  texts: readonly (string | null | undefined)[],
): MobileSmartShareRedactionInfo {
  const combined = texts
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .map((v) => v.normalize('NFC'))
    .join('\n');
  if (combined === '') {
    return { hasRedactionMarks: false, kinds: [], marks: [] };
  }
  const kinds: MeetingRedactionKind[] = [];
  const marks: string[] = [];
  for (const [kind, mark] of REDACTION_ENTRIES) {
    if (combined.includes(mark)) {
      kinds.push(kind);
      marks.push(mark);
    }
  }
  return {
    hasRedactionMarks: marks.length > 0,
    kinds,
    marks,
  };
}

function resolveMemberName(
  orgMembers: readonly OrgMemberSummary[],
  userId: string | null | undefined,
  fallback: string = '',
  allowEmailFallback: boolean = true,
): string {
  const cleanFallback = sanitizeHermesDisplayLine(fallback);
  if (typeof userId === 'string' && userId.trim() !== '') {
    const target = userId.trim().toLowerCase();
    const hit = orgMembers.find((m) => m.userId.trim().toLowerCase() === target);
    if (hit) {
      return (
        sanitizeHermesDisplayLine(hit.displayName) ||
        (allowEmailFallback ? sanitizeHermesDisplayLine(hit.email) : '') ||
        cleanFallback
      );
    }
  }
  return cleanFallback;
}

/**
 * Derives deduplicated audience suggestion chips on Mobile from:
 * - `meetings.links.list` (`party`, `deal`, `project`)
 * - `readers` / `orgMembers` (and published action item assignees)
 */
export function extractMobileSmartShareAudiences(input: {
  links?: readonly ResolvedMeetingLink[] | null | undefined;
  readers?: readonly string[] | null | undefined;
  orgMembers?: readonly OrgMemberSummary[] | null | undefined;
  publishedItems?: readonly MeetingActionItem[] | null | undefined;
  visibility?: string | null | undefined;
  locale?: MobileSmartShareLocale | undefined;
}): MobileSmartShareAudienceChip[] {
  const locale = input.locale ?? 'vi';
  const links = Array.isArray(input.links) ? input.links : [];
  const readers = Array.isArray(input.readers) ? input.readers : [];
  const orgMembers = Array.isArray(input.orgMembers) ? input.orgMembers : [];
  const publishedItems = filterMobilePublishedShareItems(input.publishedItems);

  const chips: MobileSmartShareAudienceChip[] = [];
  const seenKeys = new Set<string>();
  const seenNamesByCat = new Set<string>();

  const pushChip = (chip: MobileSmartShareAudienceChip) => {
    const label = sanitizeHermesDisplayLine(chip.label);
    if (label === '' || isRawUuidString(label)) return;
    if (seenKeys.has(chip.id)) return;
    const normKey = `${chip.category}:${label.toLowerCase()}`;
    if (!chip.isFallbackLabel && seenNamesByCat.has(normKey)) return;
    seenKeys.add(chip.id);
    if (!chip.isFallbackLabel) seenNamesByCat.add(normKey);
    chips.push({ ...chip, label });
  };

  for (const link of links) {
    if (link.kind === 'party') {
      const rawLabel = sanitizeHermesDisplayLine(link.displayName);
      const isFallbackLabel = rawLabel === '';
      const label = rawLabel || (locale === 'en' ? 'Linked contact' : 'Khách hàng liên kết');
      pushChip({
        id: `party:${link.targetId}`,
        kind: 'party',
        category: 'external',
        label,
        isFallbackLabel: isFallbackLabel || undefined,
        recommendedFormat: 'client_safe',
      });
    } else if (link.kind === 'deal') {
      const rawLabel = sanitizeHermesDisplayLine(link.displayName);
      const isFallbackLabel = rawLabel === '';
      const label = rawLabel || (locale === 'en' ? 'Linked deal' : 'Cơ hội liên kết');
      pushChip({
        id: `deal:${link.targetId}`,
        kind: 'deal',
        category: 'external',
        label,
        isFallbackLabel: isFallbackLabel || undefined,
        recommendedFormat: 'client_safe',
      });
    } else if (link.kind === 'project') {
      const rawLabel = sanitizeHermesDisplayLine(link.displayName);
      const isFallbackLabel = rawLabel === '';
      const label = rawLabel || (locale === 'en' ? 'Linked project' : 'Dự án liên kết');
      pushChip({
        id: `project:${link.targetId}`,
        kind: 'project',
        category: 'internal',
        label,
        isFallbackLabel: isFallbackLabel || undefined,
        recommendedFormat: 'internal_team',
      });
    }
  }

  for (const readerId of readers) {
    const name = resolveMemberName(orgMembers, readerId);
    if (!name) continue;
    pushChip({
      id: `reader:${readerId.trim().toLowerCase()}`,
      kind: 'reader',
      category: 'internal',
      label: name,
      recommendedFormat: 'internal_team',
    });
  }

  for (const item of publishedItems) {
    if (!item.whoUserId) continue;
    const name = resolveMemberName(orgMembers, item.whoUserId);
    if (!name) continue;
    pushChip({
      id: `reader:${item.whoUserId.trim().toLowerCase()}`,
      kind: 'reader',
      category: 'internal',
      label: name,
      recommendedFormat: 'internal_team',
    });
  }

  if (
    input.visibility === 'org' &&
    readers.length === 0 &&
    chips.filter((c) => c.category === 'internal').length === 0
  ) {
    let added = 0;
    for (const member of orgMembers) {
      if (added >= 4) break;
      const name =
        sanitizeHermesDisplayLine(member.displayName) ||
        sanitizeHermesDisplayLine(member.email);
      if (!name) continue;
      const before = chips.length;
      pushChip({
        id: `reader:${member.userId.trim().toLowerCase()}`,
        kind: 'reader',
        category: 'internal',
        label: name,
        recommendedFormat: 'internal_team',
      });
      if (chips.length > before) added += 1;
    }
  }

  return chips;
}

export function recommendMobileSmartShareFormat(
  audiences: readonly MobileSmartShareAudienceChip[],
): MobileSmartShareFormat {
  if (audiences.some((a) => a.category === 'external')) {
    return 'client_safe';
  }
  return 'internal_team';
}

function truncateCodePointSafe(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  const suffix = '...';
  const budget = Math.max(0, maxChars - suffix.length);
  let out = '';
  for (const cp of text) {
    if (out.length + cp.length > budget) break;
    out += cp;
  }
  return { text: `${out.trimEnd()}${suffix}`, truncated: true };
}

function formatDue(item: Pick<MeetingActionItem, 'when' | 'whenDate'>, external: boolean): string {
  const raw = item.whenDate && item.whenDate.trim() !== '' ? item.whenDate.trim() : item.when;
  return external ? scrubMobileExternalShareText(raw) : sanitizeMobileInternalShareText(raw);
}

function formatAudienceGreetingNames(
  selectedAudiences: readonly MobileSmartShareAudienceChip[] | undefined,
  format: MobileSmartShareFormat,
): string {
  if (!Array.isArray(selectedAudiences) || selectedAudiences.length === 0) return '';
  const external = format === 'client_safe' || format === 'zalo_quick';
  const restrictToPeopleAndParties = format !== 'internal_team';
  const names = selectedAudiences
    .filter((chip) => {
      if (chip.isFallbackLabel === true) return false;
      if (restrictToPeopleAndParties && (chip.kind === 'deal' || chip.kind === 'project')) {
        return false;
      }
      return true;
    })
    .map((chip) => (external ? scrubMobileExternalShareText(chip.label) : sanitizeHermesDisplayLine(chip.label)))
    .filter((name) => name !== '' && !(format === 'followup_email' && EMAIL_LIKE_RE.test(name)));
  if (names.length === 0) return '';
  return names.slice(0, 3).join(', ');
}

/**
 * Builds one of the 4 deterministic VI/EN post-meeting share formats on Mobile,
 * strictly from published non-tainted minutes (100% offline & AI-off safe).
 */
export function buildMobileSmartSharePack(input: {
  role: OrgRole | null | undefined;
  results: MeetingResults | null | undefined;
  format: MobileSmartShareFormat;
  locale: MobileSmartShareLocale;
  title: string | null | undefined;
  heldAtLabel?: string | null | undefined;
  orgMembers?: readonly OrgMemberSummary[] | null | undefined;
  selectedAudiences?: readonly MobileSmartShareAudienceChip[] | undefined;
  linkedContext?: MobileSmartShareLinkedContext | undefined;
}): MobileSmartSharePackOutcome {
  const gate = canShowMobileSmartShare({ role: input.role, results: input.results });
  if (!gate.allowed) {
    return { ok: false, reason: gate.reason };
  }

  const published = input.results!.published!;
  const orgMembers = Array.isArray(input.orgMembers) ? input.orgMembers : [];
  const publishedItems = filterMobilePublishedShareItems(input.results!.items);
  const rawSummary = typeof published.summary === 'string' ? published.summary : '';
  const rawDecisions = Array.isArray(published.decisions)
    ? published.decisions.filter((d): d is string => typeof d === 'string' && d.trim() !== '')
    : [];

  const isExternal = input.format === 'client_safe' || input.format === 'zalo_quick';
  const clean = isExternal ? scrubMobileExternalShareText : sanitizeMobileInternalShareText;

  const rawTitle = sanitizeHermesDisplayLine(input.title);
  const title = clean(rawTitle) || (input.locale === 'en' ? 'Meeting minutes' : 'Biên bản cuộc họp');
  const dateLabel = input.heldAtLabel ? clean(sanitizeHermesDisplayLine(input.heldAtLabel)) : '';
  const summary = clean(rawSummary);
  const decisions = rawDecisions.map((d) => clean(d)).filter((d) => d !== '');
  const allowEmailOwnerFallback = input.format === 'internal_team';
  const items = publishedItems
    .map((item) => {
      const itemTitle = clean(item.title);
      if (itemTitle === '') return null;
      const resolvedOwner = item.whoUserId
        ? resolveMemberName(orgMembers, item.whoUserId, item.who, allowEmailOwnerFallback)
        : item.who;
      const owner = clean(resolvedOwner);
      const due = formatDue(item, isExternal);
      return {
        title: itemTitle,
        owner,
        due,
        accepted: item.status === 'accepted',
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  if (summary === '' && decisions.length === 0 && items.length === 0) {
    return { ok: false, reason: 'empty' };
  }

  const redaction = detectMobileRedactionMarks([
    rawTitle,
    rawSummary,
    ...rawDecisions,
    ...publishedItems.flatMap((i) => [i.title, i.who, i.when]),
  ]);

  const audienceNames = formatAudienceGreetingNames(input.selectedAudiences, input.format);
  const isEn = input.locale === 'en';

  if (input.format === 'client_safe') {
    const sections: string[] = [];
    const header = dateLabel ? `${title} (${dateLabel})` : title;
    const greeting = audienceNames
      ? isEn
        ? `Hello ${audienceNames},`
        : `Xin chào ${audienceNames},`
      : isEn
        ? 'Hello,'
        : 'Xin chào anh/chị,';
    sections.push(header);
    sections.push(
      `${greeting}\n${
        isEn
          ? 'Thank you for joining the meeting. Below is the agreed recap:'
          : 'Cảm ơn anh/chị đã tham dự cuộc họp. Dưới đây là bản tóm tắt các nội dung đã thống nhất:'
      }`,
    );
    if (summary !== '') {
      sections.push(`${isEn ? 'Summary' : 'Tóm tắt chính'}:\n${summary}`);
    }
    if (decisions.length > 0) {
      sections.push(
        `${isEn ? 'Key decisions' : 'Các nội dung đã thống nhất'}:\n${decisions.map((d) => `- ${d}`).join('\n')}`,
      );
    }
    if (items.length > 0) {
      const lines = items.map((item) => {
        const meta = [item.owner, item.due].filter(Boolean).join(' | ');
        return meta ? `- ${item.title} (${meta})` : `- ${item.title}`;
      });
      sections.push(`${isEn ? 'Next steps' : 'Các bước tiếp theo'}:\n${lines.join('\n')}`);
    }
    sections.push(
      isEn
        ? 'Please let us know if anything needs adjustment.'
        : 'Nếu cần điều chỉnh điểm nào, anh/chị vui lòng phản hồi lại giúp nhé.',
    );

    const text = scrubMobileExternalShareText(sections.join('\n\n'));
    return {
      ok: true,
      format: input.format,
      locale: input.locale,
      subject: null,
      body: text,
      text,
      charCount: text.length,
      maxChars: null,
      truncated: false,
      redaction,
    };
  }

  if (input.format === 'zalo_quick') {
    const sections: string[] = [];
    const header = dateLabel
      ? `${isEn ? '[Meeting recap]' : '[Tóm tắt họp]'} ${title} (${dateLabel})`
      : `${isEn ? '[Meeting recap]' : '[Tóm tắt họp]'} ${title}`;
    sections.push(audienceNames ? `${header}\n${isEn ? 'To' : 'Gửi'}: ${audienceNames}` : header);
    if (summary !== '') {
      sections.push(summary);
    }
    if (decisions.length > 0) {
      sections.push(
        `${isEn ? 'Decisions' : 'Đã chốt'}:\n${decisions.map((d) => `- ${d}`).join('\n')}`,
      );
    }
    if (items.length > 0) {
      const lines = items.map((item) => {
        const meta = [item.owner, item.due].filter(Boolean).join(', ');
        return meta ? `- ${item.title} (${meta})` : `- ${item.title}`;
      });
      sections.push(`${isEn ? 'Next steps' : 'Việc tiếp theo'}:\n${lines.join('\n')}`);
    }
    const scrubbed = scrubMobileExternalShareText(sections.join('\n\n'));
    const bounded = truncateCodePointSafe(scrubbed, MEETING_ZALO_DRAFT_MAX);
    return {
      ok: true,
      format: input.format,
      locale: input.locale,
      subject: null,
      body: bounded.text,
      text: bounded.text,
      charCount: bounded.text.length,
      maxChars: MEETING_ZALO_DRAFT_MAX,
      truncated: bounded.truncated,
      redaction,
    };
  }

  if (input.format === 'internal_team') {
    const sections: string[] = [];
    const header = dateLabel
      ? `${isEn ? '[Internal recap]' : '[Nội bộ]'} ${title} (${dateLabel})`
      : `${isEn ? '[Internal recap]' : '[Nội bộ]'} ${title}`;
    const metaLines: string[] = [header];
    if (audienceNames) {
      metaLines.push(`${isEn ? 'Audience' : 'Người nhận'}: ${audienceNames}`);
    }
    const contextParts: string[] = [];
    for (const party of input.linkedContext?.parties ?? []) {
      const name = sanitizeHermesDisplayLine(party);
      if (name) contextParts.push(`${isEn ? 'Customer' : 'Khách hàng'}: ${name}`);
    }
    for (const deal of input.linkedContext?.deals ?? []) {
      const name = sanitizeHermesDisplayLine(deal);
      if (name) contextParts.push(`${isEn ? 'Deal' : 'Cơ hội'}: ${name}`);
    }
    for (const project of input.linkedContext?.projects ?? []) {
      const name = sanitizeHermesDisplayLine(project);
      if (name) contextParts.push(`${isEn ? 'Project' : 'Dự án'}: ${name}`);
    }
    if (contextParts.length > 0) {
      metaLines.push(contextParts.join(' | '));
    }
    sections.push(metaLines.join('\n'));
    if (summary !== '') {
      sections.push(`${isEn ? 'Summary' : 'Tóm tắt'}:\n${summary}`);
    }
    if (decisions.length > 0) {
      sections.push(
        `${isEn ? 'Decisions' : 'Quyết định'}:\n${decisions.map((d) => `- ${d}`).join('\n')}`,
      );
    }
    if (items.length > 0) {
      const lines = items.map((item) => {
        const ownerPart = item.owner || (isEn ? 'Unassigned' : 'Chưa gán người phụ trách');
        const duePart = item.due || (isEn ? 'No deadline' : 'Chưa có hạn');
        const statusTag = item.accepted
          ? isEn
            ? '[Accepted]'
            : '[Đã nhận]'
          : isEn
            ? '[Pending]'
            : '[Chờ nhận]';
        return `- ${statusTag} ${item.title} (${ownerPart} | ${duePart})`;
      });
      sections.push(`${isEn ? 'Action items' : 'Đầu việc cần làm'}:\n${lines.join('\n')}`);
    }
    const text = sanitizeMobileInternalShareText(sections.join('\n\n'));
    return {
      ok: true,
      format: input.format,
      locale: input.locale,
      subject: null,
      body: text,
      text,
      charCount: text.length,
      maxChars: null,
      truncated: false,
      redaction,
    };
  }

  // `followup_email`
  const subject = sanitizeHermesDisplayLine(
    dateLabel
      ? isEn
        ? `Meeting follow-up: ${title} (${dateLabel})`
        : `Tóm tắt sau họp: ${title} (${dateLabel})`
      : isEn
        ? `Meeting follow-up: ${title}`
        : `Tóm tắt sau họp: ${title}`,
  );
  const bodySections: string[] = [];
  const greeting = audienceNames
    ? isEn
      ? `Hi ${audienceNames},`
      : `Chào ${audienceNames},`
    : isEn
      ? 'Hello,'
      : 'Xin chào anh/chị,';
  bodySections.push(
    `${greeting}\n\n${
      isEn
        ? `Thank you for your time in "${title}". Here is the follow-up summary:`
        : `Cảm ơn anh/chị đã tham dự cuộc họp "${title}". Dưới đây là nội dung tổng kết và các đầu việc tiếp theo:`
    }`,
  );
  if (summary !== '') {
    bodySections.push(`${isEn ? '1. Summary' : '1. Tóm tắt cuộc họp'}\n${summary}`);
  }
  if (decisions.length > 0) {
    bodySections.push(
      `${isEn ? '2. Decisions' : '2. Các quyết định đã thống nhất'}\n${decisions.map((d) => `- ${d}`).join('\n')}`,
    );
  }
  if (items.length > 0) {
    const lines = items.map((item) => {
      const ownerPart = item.owner ? `${isEn ? 'Owner' : 'Phụ trách'}: ${item.owner}` : '';
      const duePart = item.due ? `${isEn ? 'Due' : 'Hạn'}: ${item.due}` : '';
      const meta = [ownerPart, duePart].filter(Boolean).join(' | ');
      return meta ? `- ${item.title} (${meta})` : `- ${item.title}`;
    });
    bodySections.push(`${isEn ? '3. Action items' : '3. Đầu việc tiếp theo'}\n${lines.join('\n')}`);
  }
  bodySections.push(
    isEn
      ? 'Please reply if you notice anything missing or needing correction.\n\nBest regards,'
      : 'Nếu có thông tin nào cần bổ sung hoặc điều chỉnh, anh/chị vui lòng phản hồi lại email này nhé.\n\nTrân trọng,',
  );

  const body = sanitizeMobileInternalShareText(bodySections.join('\n\n'));
  const text = `${isEn ? 'Subject' : 'Chủ đề'}: ${subject}\n\n${body}`;
  return {
    ok: true,
    format: input.format,
    locale: input.locale,
    subject,
    body,
    text,
    charCount: text.length,
    maxChars: null,
    truncated: false,
    redaction,
  };
}

const COPY_VI: MobileSmartShareCopy = {
  title: 'Chia sẻ thông minh sau họp',
  subtitle: 'Chọn người nhận gợi ý và định dạng sẵn từ biên bản đã công bố. Dùng được cả khi ngoại tuyến hoặc tắt AI.',
  publishedOnlyBadge: 'Chỉ bản đã công bố',
  offlineReadyBadge: 'Sẵn sàng ngoại tuyến',
  audiencesHeading: 'Người nhận gợi ý',
  audiencesHint: 'Chạm để thêm vào lời chào (không tự động gửi tin nhắn).',
  audiencesEmpty: 'Chưa có khách hàng, cơ hội, dự án hoặc thành viên liên kết cho cuộc họp này.',
  kindParty: 'Khách hàng',
  kindDeal: 'Cơ hội',
  kindProject: 'Dự án',
  kindReader: 'Thành viên',
  formatsHeading: 'Chọn định dạng chia sẻ',
  localeVi: 'Tiếng Việt',
  localeEn: 'English',
  formatLabels: {
    client_safe: 'Gửi khách hàng',
    zalo_quick: 'Tin Zalo nhanh',
    internal_team: 'Nhóm nội bộ',
    followup_email: 'Email theo dõi',
  },
  formatHints: {
    client_safe: 'Tóm tắt gửi khách hàng, tự động lọc email, số điện thoại, đường dẫn và mã định danh.',
    zalo_quick: 'Ngắn gọn, lọc dữ liệu nhạy cảm và giới hạn tối đa 2.000 ký tự cho Zalo.',
    internal_team: 'Tổng hợp nội bộ kèm người phụ trách và hạn hoàn thành từ đầu việc đã công bố.',
    followup_email: 'Gồm tiêu đề và nội dung email sẵn sàng sao chép hoặc chia sẻ.',
  },
  redactionWarningTitle: 'Biên bản có dấu ẩn dữ liệu nhạy cảm',
  redactionWarningBody: (marks) =>
    `Phát hiện nội dung đã ẩn (${marks.join(', ')}). Vui lòng kiểm tra kỹ trước khi chia sẻ ra ngoài.`,
  subjectLabel: 'Tiêu đề',
  previewHeading: 'Xem trước nội dung',
  charCount: (count) => `${count} ký tự`,
  zaloBudget: (count, max) => `${count} / ${max} ký tự Zalo`,
  zaloTruncatedNotice: 'Nội dung đã được rút gọn để không vượt quá 2.000 ký tự của Zalo.',
  shareButton: 'Chia sẻ qua ứng dụng',
  copyButton: 'Sao chép nội dung',
  sharedStatus: 'Đã mở bảng chia sẻ của thiết bị.',
  shareDismissedStatus: 'Bạn đã đóng bảng chia sẻ.',
  shareFailedStatus: 'Không thể mở bảng chia sẻ trên thiết bị này. Hãy thử sao chép nội dung.',
  copiedStatus: 'Đã sao chép nội dung vào bộ nhớ tạm.',
  copyFailedStatus: 'Không thể sao chép vào bộ nhớ tạm.',
  manualSendNotice: 'Ludy không tự động gửi tin nhắn. Bạn luôn tự kiểm tra và bấm gửi.',
  emptyNotice: 'Biên bản đã công bố hiện chưa có đủ nội dung để chia sẻ.',
};

const COPY_EN: MobileSmartShareCopy = {
  title: 'Smart post-meeting share',
  subtitle: 'Pick suggested recipients and a ready-to-send format from published minutes. Works offline and with AI off.',
  publishedOnlyBadge: 'Published only',
  offlineReadyBadge: 'Offline ready',
  audiencesHeading: 'Suggested audience',
  audiencesHint: 'Tap to include in the greeting (never auto-sends).',
  audiencesEmpty: 'No linked customers, deals, projects, or readers found for this meeting.',
  kindParty: 'Customer',
  kindDeal: 'Deal',
  kindProject: 'Project',
  kindReader: 'Member',
  formatsHeading: 'Share format',
  localeVi: 'Tiếng Việt',
  localeEn: 'English',
  formatLabels: {
    client_safe: 'Client-safe',
    zalo_quick: 'Zalo quick',
    internal_team: 'Internal team',
    followup_email: 'Follow-up email',
  },
  formatHints: {
    client_safe: 'Customer-ready recap with emails, phones, URLs, and UUIDs scrubbed automatically.',
    zalo_quick: 'Concise, PII-scrubbed message strictly bounded to 2,000 characters for Zalo.',
    internal_team: 'Internal recap with owners and deadlines from published action items.',
    followup_email: 'Structured email subject and body ready to copy or share.',
  },
  redactionWarningTitle: 'Published minutes contain redaction markers',
  redactionWarningBody: (marks) =>
    `Detected redaction markers (${marks.join(', ')}). Please review carefully before sharing externally.`,
  subjectLabel: 'Subject',
  previewHeading: 'Preview',
  charCount: (count) => `${count} chars`,
  zaloBudget: (count, max) => `${count} / ${max} Zalo chars`,
  zaloTruncatedNotice: 'Message was shortened to stay within the 2,000-character Zalo limit.',
  shareButton: 'Share via device',
  copyButton: 'Copy text',
  sharedStatus: 'Opened native share sheet.',
  shareDismissedStatus: 'Share sheet dismissed.',
  shareFailedStatus: 'Could not open the share sheet on this device. Try copying instead.',
  copiedStatus: 'Copied share text to clipboard.',
  copyFailedStatus: 'Could not copy text to clipboard.',
  manualSendNotice: 'Ludy never auto-sends messages. You always review and send manually.',
  emptyNotice: 'Published minutes do not have enough content to share yet.',
};

export function getMobileSmartShareCopy(locale: MobileSmartShareLocale): MobileSmartShareCopy {
  return locale === 'en' ? COPY_EN : COPY_VI;
}
