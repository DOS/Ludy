// SPDX-License-Identifier: AGPL-3.0-only
// Smart Post-Meeting Share & Audience Suggestions (Issue #12525, ADR-0047 Safe):
// Pure deterministic VI/EN share-pack builder, audience extractor, PII/URL/phone/email/UUID scrubber,
// redaction marker detector, and Vy-only polish prompt builder. Works 100% with AI off.

import {
  MEETING_ZALO_DRAFT_MAX,
  REDACTION_MARK_BY_KIND,
  type ActionItemView,
  type FollowupRecipient,
  type MeetingLink,
  type MeetingResults,
  type RedactionKind,
} from '@ludy/kernel-contract';

export const SMART_SHARE_FORMATS = [
  'client_safe',
  'zalo_quick',
  'internal_team',
  'followup_email',
] as const;
export type SmartShareFormat = (typeof SMART_SHARE_FORMATS)[number];

export const SMART_SHARE_LOCALES = ['vi', 'en'] as const;
export type SmartShareLocale = (typeof SMART_SHARE_LOCALES)[number];

export const SMART_SHARE_ZALO_MAX = MEETING_ZALO_DRAFT_MAX;

export type SmartShareAudienceKind =
  | 'party'
  | 'deal'
  | 'project'
  | 'reader'
  | 'followup_external'
  | 'followup_internal';

export type SmartShareAudienceCategory = 'external' | 'internal';

export interface SmartShareAudienceChip {
  readonly id: string;
  readonly kind: SmartShareAudienceKind;
  readonly category: SmartShareAudienceCategory;
  readonly label: string;
  readonly secondaryLabel?: string | undefined;
  readonly alreadySent?: boolean | undefined;
  readonly isFallbackLabel?: boolean | undefined;
  readonly recommendedFormat: SmartShareFormat;
}

export interface SmartShareMember {
  readonly userId: string;
  readonly displayName: string | null;
  readonly email: string;
}

export type SmartShareGate =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: 'viewer' | 'unpublished' | 'tainted' };

export interface SmartShareRedactionInfo {
  readonly hasRedactionMarks: boolean;
  readonly kinds: readonly RedactionKind[];
  readonly marks: readonly string[];
}

export interface SmartSharePackSuccess {
  readonly ok: true;
  readonly format: SmartShareFormat;
  readonly locale: SmartShareLocale;
  readonly subject: string | null;
  readonly body: string;
  readonly text: string;
  readonly charCount: number;
  readonly maxChars: number | null;
  readonly truncated: boolean;
  readonly redaction: SmartShareRedactionInfo;
}

export type SmartSharePackOutcome =
  | SmartSharePackSuccess
  | { readonly ok: false; readonly reason: 'viewer' | 'unpublished' | 'tainted' | 'empty' };

export interface SmartShareLinkedContext {
  readonly parties?: readonly string[] | undefined;
  readonly deals?: readonly string[] | undefined;
  readonly projects?: readonly string[] | undefined;
}

export interface SmartShareCopy {
  readonly title: string;
  readonly subtitle: string;
  readonly publishedOnlyBadge: string;
  readonly aiOffBadge: string;
  readonly outputLocaleLabel: string;
  readonly localeVi: string;
  readonly localeEn: string;
  readonly audiencesHeading: string;
  readonly audiencesHint: string;
  readonly audiencesEmpty: string;
  readonly audienceKindParty: string;
  readonly audienceKindDeal: string;
  readonly audienceKindProject: string;
  readonly audienceKindReader: string;
  readonly audienceKindExternal: string;
  readonly audienceKindInternal: string;
  readonly alreadySentBadge: string;
  readonly selectedCount: (count: number) => string;
  readonly formatsLabel: string;
  readonly formatLabels: Readonly<Record<SmartShareFormat, string>>;
  readonly formatHints: Readonly<Record<SmartShareFormat, string>>;
  readonly redactionWarningTitle: string;
  readonly redactionWarningBody: (marks: readonly string[]) => string;
  readonly subjectLabel: string;
  readonly previewLabel: string;
  readonly charCount: (count: number) => string;
  readonly zaloBudget: (count: number, max: number) => string;
  readonly zaloTruncatedNotice: string;
  readonly copyButton: string;
  readonly copiedStatus: string;
  readonly copyFailedStatus: string;
  readonly quickShareButton: string;
  readonly vyPolishButton: string;
  readonly vyPolishHint: string;
  readonly manualSendNotice: string;
  readonly emptyNotice: string;
}

const REDACTION_ENTRIES: ReadonlyArray<readonly [RedactionKind, string]> = (
  Object.entries(REDACTION_MARK_BY_KIND) as Array<[RedactionKind, string]>
).map(([kind, mark]) => [kind, mark.normalize('NFC')]);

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
        // Strip Unicode Tag characters (U+E0000..U+E007F).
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
 * Strictly scrubs external-facing share text (`client_safe`, `zalo_quick`, and Vy polish prompts):
 * removes URLs (scheme, www, bare domain links, /api paths), emails, UUIDs, phone numbers,
 * 12-digit IDs / labeled CCCD/MST/STK numbers, control/BiDi chars, and long dashes.
 * Preserves `REDACTION_MARK_BY_KIND` markers so users still see redaction warnings.
 */
export function scrubExternalShareText(raw: string): string {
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
 * Sanitizes internal share text (`internal_team`, `followup_email`):
 * removes control/BiDi chars, lone surrogates, short-lived `/api/` paths, and long dashes.
 */
export function sanitizeInternalShareText(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const cleaned = stripUnsafeCharsPreserveNewlines(raw).replace(MEDIA_PATH_RE, '');
  return normalizeWhitespaceLines(cleaned);
}

function sanitizeSingleLine(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return stripUnsafeCharsPreserveNewlines(raw).replace(/\s+/g, ' ').trim();
}

export function resolveSmartShareLocale(rawLocale: unknown): SmartShareLocale {
  if (typeof rawLocale === 'string' && rawLocale.trim().toLowerCase().startsWith('en')) {
    return 'en';
  }
  return 'vi';
}

/**
 * Hard ADR-0047 visibility and safety gate:
 * - Strictly hidden for `viewer` or unknown/missing role (0 RPC calls).
 * - Blocked whenever `!results?.published` or `results.published.tainted === true`.
 */
export function canShowSmartShare(input: {
  role: string | null | undefined;
  results: MeetingResults | null | undefined;
}): SmartShareGate {
  const role = typeof input.role === 'string' ? input.role.trim().toLowerCase() : '';
  if (role === '' || role === 'viewer') {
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
 * Strict ADR-0047 published-only action item filter:
 * NEVER includes draft, tainted, or dismissed items.
 */
export function filterPublishedShareActionItems(
  items: readonly ActionItemView[] | null | undefined,
): ActionItemView[] {
  if (!Array.isArray(items)) return [];
  return items.filter(
    (item) =>
      item.stage === 'published' &&
      item.tainted !== true &&
      item.status !== 'dismissed' &&
      sanitizeSingleLine(item.title) !== '',
  );
}

/**
 * Detects any `REDACTION_MARK_BY_KIND` markers present in the given strings.
 */
export function detectRedactionMarks(
  texts: readonly (string | null | undefined)[],
): SmartShareRedactionInfo {
  const combined = texts
    .filter((v): v is string => typeof v === 'string' && v.length > 0)
    .map((v) => v.normalize('NFC'))
    .join('\n');
  if (combined === '') {
    return { hasRedactionMarks: false, kinds: [], marks: [] };
  }
  const kinds: RedactionKind[] = [];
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

function isRawUuidString(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.trim());
}

function resolveMemberDisplayName(
  members: readonly SmartShareMember[],
  userId: string | null | undefined,
  fallback: string = '',
  allowEmailFallback: boolean = true,
): { name: string; email?: string | undefined } {
  const normalizedFallback = sanitizeSingleLine(fallback);
  if (typeof userId === 'string' && userId.trim() !== '') {
    const target = userId.trim().toLowerCase();
    const hit = members.find((m) => m.userId.trim().toLowerCase() === target);
    if (hit) {
      const display = sanitizeSingleLine(hit.displayName);
      const email = sanitizeSingleLine(hit.email);
      return {
        name: display || (allowEmailFallback ? email : '') || normalizedFallback,
        email: email || undefined,
      };
    }
  }
  return { name: normalizedFallback };
}

/**
 * Derives deduplicated audience suggestion chips from existing meeting context:
 * - `meetings.links.list` (`party`, `deal`, `project`)
 * - `readers` / `orgMembers` (and published action-item assignees)
 * - Web recorder-only `meetings.followup.draft` recipients (caller must pass undefined for non-recorders)
 */
export function extractSmartShareAudiences(input: {
  links?: readonly MeetingLink[] | null | undefined;
  readers?: readonly string[] | null | undefined;
  orgMembers?: readonly SmartShareMember[] | null | undefined;
  followupRecipients?: readonly FollowupRecipient[] | null | undefined;
  publishedItems?: readonly ActionItemView[] | null | undefined;
  visibility?: 'attendees' | 'org' | undefined;
  locale?: SmartShareLocale | undefined;
}): SmartShareAudienceChip[] {
  const locale = input.locale ?? 'vi';
  const links = Array.isArray(input.links) ? input.links : [];
  const readers = Array.isArray(input.readers) ? input.readers : [];
  const orgMembers = Array.isArray(input.orgMembers) ? input.orgMembers : [];
  const followupRecipients = Array.isArray(input.followupRecipients) ? input.followupRecipients : [];
  const publishedItems = filterPublishedShareActionItems(input.publishedItems);

  const chips: SmartShareAudienceChip[] = [];
  const seenKeys = new Set<string>();
  const seenEmails = new Set<string>();
  const seenNamesByCat = new Set<string>();
  const partyChipIndexById = new Map<string, number>();

  const pushChip = (chip: SmartShareAudienceChip, email?: string): number => {
    const cleanLabel = sanitizeSingleLine(chip.label);
    if (cleanLabel === '' || isRawUuidString(cleanLabel)) return -1;
    if (seenKeys.has(chip.id)) return -1;
    const normEmail = email ? sanitizeSingleLine(email).toLowerCase() : '';
    if (normEmail && seenEmails.has(normEmail)) return -1;
    const normNameKey = `${chip.category}:${cleanLabel.toLowerCase()}`;
    if (!chip.isFallbackLabel && seenNamesByCat.has(normNameKey)) return -1;

    seenKeys.add(chip.id);
    if (normEmail) seenEmails.add(normEmail);
    if (!chip.isFallbackLabel) seenNamesByCat.add(normNameKey);
    const index = chips.length;
    chips.push({ ...chip, label: cleanLabel });
    return index;
  };

  // 1. Linked CRM/Project targets (`party`, `deal`, `project`)
  for (const link of links) {
    if (link.kind === 'party') {
      const rawLabel = sanitizeSingleLine(link.label);
      const isFallbackLabel = rawLabel === '';
      const label = rawLabel || (locale === 'en' ? 'Linked contact' : 'Khách hàng liên kết');
      const idx = pushChip({
        id: `party:${link.targetId}`,
        kind: 'party',
        category: 'external',
        label,
        isFallbackLabel: isFallbackLabel || undefined,
        recommendedFormat: 'client_safe',
      });
      if (idx >= 0) {
        partyChipIndexById.set(link.targetId.trim().toLowerCase(), idx);
      }
    } else if (link.kind === 'deal') {
      const rawLabel = sanitizeSingleLine(link.label);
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
      const rawLabel = sanitizeSingleLine(link.label);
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

  // 2. Recorder-only `meetings.followup.draft` recipients (richer email / alreadySent info).
  // Merge party recipients onto an existing linked party chip by party ID so identical names keep `alreadySent` and email.
  for (const recipient of followupRecipients) {
    const isExternal = recipient.kind === 'party' || recipient.external === true;
    const rawName = sanitizeSingleLine(recipient.name);
    const email = sanitizeSingleLine(recipient.email);
    const normEmail = email.toLowerCase();

    if (recipient.kind === 'party') {
      const existingIdx = partyChipIndexById.get(recipient.id.trim().toLowerCase());
      if (existingIdx !== undefined) {
        const existing = chips[existingIdx]!;
        const upgradedLabel = existing.isFallbackLabel && rawName ? rawName : existing.label;
        const upgradedFallback = existing.isFallbackLabel && rawName ? undefined : existing.isFallbackLabel;
        const secondaryLabel =
          existing.secondaryLabel ??
          (email && normEmail !== upgradedLabel.toLowerCase() ? email : undefined);
        chips[existingIdx] = {
          ...existing,
          label: upgradedLabel,
          isFallbackLabel: upgradedFallback,
          secondaryLabel,
          alreadySent: existing.alreadySent === true || recipient.alreadySent === true,
        };
        if (normEmail) seenEmails.add(normEmail);
        if (!upgradedFallback) {
          seenNamesByCat.add(`${existing.category}:${upgradedLabel.toLowerCase()}`);
        }
        continue;
      }
    }

    const label = rawName || email;
    pushChip(
      {
        id: `followup:${recipient.kind}:${recipient.id}`,
        kind: isExternal ? 'followup_external' : 'followup_internal',
        category: isExternal ? 'external' : 'internal',
        label,
        secondaryLabel: email && normEmail !== label.toLowerCase() ? email : undefined,
        alreadySent: recipient.alreadySent === true,
        recommendedFormat: isExternal ? 'followup_email' : 'internal_team',
      },
      email,
    );
  }

  // 3. Meeting readers resolved via orgMembers
  for (const readerId of readers) {
    const resolved = resolveMemberDisplayName(orgMembers, readerId);
    if (!resolved.name) continue;
    pushChip(
      {
        id: `reader:${readerId.trim().toLowerCase()}`,
        kind: 'reader',
        category: 'internal',
        label: resolved.name,
        secondaryLabel:
          resolved.email && resolved.email.toLowerCase() !== resolved.name.toLowerCase()
            ? resolved.email
            : undefined,
        recommendedFormat: 'internal_team',
      },
      resolved.email,
    );
  }

  // 4. Published action item owners resolved via orgMembers
  for (const item of publishedItems) {
    if (!item.whoUserId) continue;
    const resolved = resolveMemberDisplayName(orgMembers, item.whoUserId);
    if (!resolved.name) continue;
    pushChip(
      {
        id: `reader:${item.whoUserId.trim().toLowerCase()}`,
        kind: 'reader',
        category: 'internal',
        label: resolved.name,
        secondaryLabel:
          resolved.email && resolved.email.toLowerCase() !== resolved.name.toLowerCase()
            ? resolved.email
            : undefined,
        recommendedFormat: 'internal_team',
      },
      resolved.email,
    );
  }

  // 5. Org-visible meeting with no explicit readers: include up to 4 org members as internal suggestions
  if (input.visibility === 'org' && readers.length === 0 && chips.filter((c) => c.category === 'internal').length === 0) {
    let added = 0;
    for (const member of orgMembers) {
      if (added >= 4) break;
      const name = sanitizeSingleLine(member.displayName) || sanitizeSingleLine(member.email);
      const email = sanitizeSingleLine(member.email);
      if (!name) continue;
      const before = chips.length;
      pushChip(
        {
          id: `reader:${member.userId.trim().toLowerCase()}`,
          kind: 'reader',
          category: 'internal',
          label: name,
          secondaryLabel: email && email.toLowerCase() !== name.toLowerCase() ? email : undefined,
          recommendedFormat: 'internal_team',
        },
        email,
      );
      if (chips.length > before) added += 1;
    }
  }

  return chips;
}

export function recommendSmartShareFormat(audiences: readonly SmartShareAudienceChip[]): SmartShareFormat {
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

function formatDueText(item: Pick<ActionItemView, 'when' | 'whenDate'>, external: boolean): string {
  const raw = item.whenDate && item.whenDate.trim() !== '' ? item.whenDate.trim() : item.when;
  return external ? scrubExternalShareText(raw) : sanitizeInternalShareText(raw);
}

function formatAudienceGreetingNames(
  selectedAudiences: readonly SmartShareAudienceChip[] | undefined,
  format: SmartShareFormat,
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
    .map((chip) => (external ? scrubExternalShareText(chip.label) : sanitizeSingleLine(chip.label)))
    .filter((name) => name !== '' && !(format === 'followup_email' && EMAIL_LIKE_RE.test(name)));
  if (names.length === 0) return '';
  return names.slice(0, 3).join(', ');
}

/**
 * Builds one of the 4 deterministic VI/EN post-meeting share formats strictly from published,
 * non-tainted content (100% AI-off compatible, ADR-0047 safe).
 */
export function buildSmartSharePack(input: {
  role: string | null | undefined;
  results: MeetingResults | null | undefined;
  format: SmartShareFormat;
  locale: SmartShareLocale;
  title: string;
  occurredAtLabel?: string | null | undefined;
  orgMembers?: readonly SmartShareMember[] | null | undefined;
  selectedAudiences?: readonly SmartShareAudienceChip[] | undefined;
  linkedContext?: SmartShareLinkedContext | undefined;
}): SmartSharePackOutcome {
  const gate = canShowSmartShare({ role: input.role, results: input.results });
  if (!gate.allowed) {
    return { ok: false, reason: gate.reason };
  }

  const published = input.results!.published!;
  const orgMembers = Array.isArray(input.orgMembers) ? input.orgMembers : [];
  const publishedItems = filterPublishedShareActionItems(input.results!.items);
  const rawSummary = typeof published.summary === 'string' ? published.summary : '';
  const rawDecisions = Array.isArray(published.decisions)
    ? published.decisions.filter((d): d is string => typeof d === 'string' && d.trim() !== '')
    : [];

  const isExternal = input.format === 'client_safe' || input.format === 'zalo_quick';
  const clean = isExternal ? scrubExternalShareText : sanitizeInternalShareText;

  const title = clean(input.title) || (input.locale === 'en' ? 'Meeting minutes' : 'Biên bản cuộc họp');
  const dateLabel = input.occurredAtLabel ? clean(input.occurredAtLabel) : '';
  const summary = clean(rawSummary);
  const decisions = rawDecisions.map((d) => clean(d)).filter((d) => d !== '');
  const allowEmailOwnerFallback = input.format === 'internal_team';
  const items = publishedItems
    .map((item) => {
      const itemTitle = clean(item.title);
      if (itemTitle === '') return null;
      const resolvedOwner = item.whoUserId
        ? resolveMemberDisplayName(orgMembers, item.whoUserId, item.who, allowEmailOwnerFallback).name
        : item.who;
      const owner = clean(resolvedOwner);
      const due = formatDueText(item, isExternal);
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

  const redaction = detectRedactionMarks([
    input.title,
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

    const text = scrubExternalShareText(sections.join('\n\n'));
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
    const scrubbed = scrubExternalShareText(sections.join('\n\n'));
    const bounded = truncateCodePointSafe(scrubbed, SMART_SHARE_ZALO_MAX);
    return {
      ok: true,
      format: input.format,
      locale: input.locale,
      subject: null,
      body: bounded.text,
      text: bounded.text,
      charCount: bounded.text.length,
      maxChars: SMART_SHARE_ZALO_MAX,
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
      const name = sanitizeSingleLine(party);
      if (name) contextParts.push(`${isEn ? 'Customer' : 'Khách hàng'}: ${name}`);
    }
    for (const deal of input.linkedContext?.deals ?? []) {
      const name = sanitizeSingleLine(deal);
      if (name) contextParts.push(`${isEn ? 'Deal' : 'Cơ hội'}: ${name}`);
    }
    for (const project of input.linkedContext?.projects ?? []) {
      const name = sanitizeSingleLine(project);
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
    const text = sanitizeInternalShareText(sections.join('\n\n'));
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
  const subject = sanitizeSingleLine(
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

  const body = sanitizeInternalShareText(bodySections.join('\n\n'));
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

const VY_POLISH_FORMAT_LABELS: Readonly<Record<SmartShareLocale, Readonly<Record<SmartShareFormat, string>>>> = {
  vi: {
    client_safe: 'bản tóm tắt gửi khách hàng',
    zalo_quick: 'tin nhắn Zalo ngắn gọn (tối đa 2000 ký tự)',
    internal_team: 'bản cập nhật nội bộ cho nhóm',
    followup_email: 'email theo dõi sau cuộc họp',
  },
  en: {
    client_safe: 'a client-safe meeting recap',
    zalo_quick: 'a concise Zalo message (under 2000 characters)',
    internal_team: 'an internal team recap',
    followup_email: 'a post-meeting follow-up email',
  },
};

// Coworker chat endpoint enforces a 32,768 UTF-8 byte ceiling; cap title + body cleanly below it.
const MAX_VY_POLISH_TITLE_BYTES = 512;
const MAX_VY_POLISH_BODY_BYTES = 24_000;
const utf8Encoder = new TextEncoder();

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (utf8Encoder.encode(text).byteLength <= maxBytes) return text;
  const suffix = '...';
  const suffixBytes = utf8Encoder.encode(suffix).byteLength;
  const budget = Math.max(0, maxBytes - suffixBytes);
  let out = '';
  let used = 0;
  for (const cp of text) {
    const len = utf8Encoder.encode(cp).byteLength;
    if (used + len > budget) break;
    out += cp;
    used += len;
  }
  return `${out.trimEnd()}${suffix}`;
}

/**
 * Builds a Vy-only polish prompt using ONLY the published, externally scrubbed text.
 * Never includes draft content, raw transcript, emails, URLs, phone numbers, or UUIDs.
 * Bounded strictly below the 32,768-byte coworker chat payload limit.
 */
export function buildSmartShareVyPolishPrompt(input: {
  pack: SmartSharePackSuccess;
  title: string;
  locale: SmartShareLocale;
}): string {
  const safeTitle = truncateUtf8Bytes(scrubExternalShareText(input.title), MAX_VY_POLISH_TITLE_BYTES);
  const safeBody = truncateUtf8Bytes(scrubExternalShareText(input.pack.text), MAX_VY_POLISH_BODY_BYTES);
  const formatDesc = VY_POLISH_FORMAT_LABELS[input.locale][input.pack.format];
  if (input.locale === 'en') {
    return [
      `Help me polish ${formatDesc} for the published meeting "${safeTitle || 'Meeting'}".`,
      'Keep all facts strictly from the published text below, do not invent new promises or numbers, and do not send any message automatically:',
      '',
      safeBody,
    ].join('\n');
  }
  return [
    `Hãy giúp tôi chỉnh lại câu chữ cho tự nhiên và rõ ràng hơn cho ${formatDesc} của cuộc họp "${safeTitle || 'Cuộc họp'}".`,
    'Chỉ dựa trên nội dung đã công bố bên dưới, không thêm cam kết hay số liệu mới và không tự động gửi tin nhắn:',
    '',
    safeBody,
  ].join('\n');
}

const COPY_VI: SmartShareCopy = {
  title: 'Chia sẻ thông minh sau họp',
  subtitle: 'Chọn người nhận gợi ý và định dạng sẵn để sao chép hoặc chia sẻ ngay từ biên bản đã công bố.',
  publishedOnlyBadge: 'Chỉ từ biên bản đã công bố',
  aiOffBadge: 'Chạy sẵn không cần AI',
  outputLocaleLabel: 'Ngôn ngữ bản chia sẻ',
  localeVi: 'Tiếng Việt',
  localeEn: 'English',
  audiencesHeading: 'Người nhận gợi ý',
  audiencesHint: 'Chạm để chọn người nhận đưa vào lời chào (không tự động gửi tin nhắn).',
  audiencesEmpty: 'Chưa có liên kết khách hàng, dự án hoặc người tham dự nào cho cuộc họp này.',
  audienceKindParty: 'Khách hàng',
  audienceKindDeal: 'Cơ hội',
  audienceKindProject: 'Dự án',
  audienceKindReader: 'Thành viên',
  audienceKindExternal: 'Khách ngoài',
  audienceKindInternal: 'Nội bộ',
  alreadySentBadge: 'Đã gửi trước đó',
  selectedCount: (count) => `Đã chọn ${count} người nhận`,
  formatsLabel: 'Định dạng chia sẻ',
  formatLabels: {
    client_safe: 'Gửi khách hàng (an toàn)',
    zalo_quick: 'Tin Zalo nhanh',
    internal_team: 'Nhóm nội bộ',
    followup_email: 'Email theo dõi',
  },
  formatHints: {
    client_safe: 'Tóm tắt gọn gàng gửi khách hàng, tự động lọc bỏ email, số điện thoại, đường dẫn và mã định danh.',
    zalo_quick: 'Ngắn gọn, lọc dữ liệu nhạy cảm và giới hạn tối đa 2.000 ký tự cho Zalo.',
    internal_team: 'Tổng hợp nội bộ kèm người phụ trách và hạn hoàn thành từ các đầu việc đã công bố.',
    followup_email: 'Gồm tiêu đề và nội dung email đầy đủ để sao chép hoặc mở hộp thoại gửi email.',
  },
  redactionWarningTitle: 'Biên bản có nội dung đã ẩn dữ liệu nhạy cảm',
  redactionWarningBody: (marks) =>
    `Phát hiện dấu ẩn dữ liệu (${marks.join(', ')}). Vui lòng kiểm tra kỹ nội dung trước khi chia sẻ ra ngoài.`,
  subjectLabel: 'Tiêu đề email',
  previewLabel: 'Xem trước nội dung chia sẻ',
  charCount: (count) => `${count} ký tự`,
  zaloBudget: (count, max) => `${count} / ${max} ký tự Zalo`,
  zaloTruncatedNotice: 'Nội dung đã được rút gọn tự động để khớp giới hạn 2.000 ký tự của Zalo.',
  copyButton: 'Sao chép nội dung',
  copiedStatus: 'Đã sao chép nội dung vào bộ nhớ tạm.',
  copyFailedStatus: 'Không thể sao chép tự động. Vui lòng chọn đoạn văn bản ở trên để sao chép thủ công.',
  quickShareButton: 'Mở chia sẻ nhanh',
  vyPolishButton: 'Nhờ Vy chỉnh giọng văn',
  vyPolishHint: 'Mở Vy với bản đã lọc dữ liệu nhạy cảm. Không tự động gửi.',
  manualSendNotice: 'Ludy không tự động gửi tin nhắn hay email. Bạn luôn kiểm tra và bấm gửi thủ công.',
  emptyNotice: 'Biên bản đã công bố hiện chưa có đủ nội dung để tạo bản chia sẻ.',
};

const COPY_EN: SmartShareCopy = {
  title: 'Smart post-meeting share',
  subtitle: 'Pick suggested recipients and a ready-to-send format built strictly from published minutes.',
  publishedOnlyBadge: 'Published minutes only',
  aiOffBadge: 'Works with AI off',
  outputLocaleLabel: 'Share output language',
  localeVi: 'Tiếng Việt',
  localeEn: 'English',
  audiencesHeading: 'Suggested audience',
  audiencesHint: 'Select recipients to include in the greeting (never auto-sends).',
  audiencesEmpty: 'No linked customers, projects, or readers found for this meeting yet.',
  audienceKindParty: 'Customer',
  audienceKindDeal: 'Deal',
  audienceKindProject: 'Project',
  audienceKindReader: 'Member',
  audienceKindExternal: 'External',
  audienceKindInternal: 'Internal',
  alreadySentBadge: 'Already sent',
  selectedCount: (count) => `${count} selected`,
  formatsLabel: 'Share format',
  formatLabels: {
    client_safe: 'Client-safe recap',
    zalo_quick: 'Zalo quick',
    internal_team: 'Internal team',
    followup_email: 'Follow-up email',
  },
  formatHints: {
    client_safe: 'Customer-ready recap with emails, phone numbers, URLs, and UUIDs scrubbed automatically.',
    zalo_quick: 'Concise, PII-scrubbed message strictly bounded to 2,000 characters for Zalo.',
    internal_team: 'Internal summary with owners and deadlines from published action items.',
    followup_email: 'Structured email subject and body ready to copy or open in follow-up flow.',
  },
  redactionWarningTitle: 'Published minutes contain redaction markers',
  redactionWarningBody: (marks) =>
    `Detected redaction markers (${marks.join(', ')}). Please review the text carefully before sharing externally.`,
  subjectLabel: 'Email subject',
  previewLabel: 'Share preview',
  charCount: (count) => `${count} chars`,
  zaloBudget: (count, max) => `${count} / ${max} Zalo chars`,
  zaloTruncatedNotice: 'Message was automatically shortened to stay within Zalo 2,000-character limit.',
  copyButton: 'Copy text',
  copiedStatus: 'Copied share text to clipboard.',
  copyFailedStatus: 'Automatic copy failed. Please select the preview text above to copy manually.',
  quickShareButton: 'Open Quick Share',
  vyPolishButton: 'Polish with Vy',
  vyPolishHint: 'Opens Vy with published, scrubbed text only. Never auto-sends.',
  manualSendNotice: 'Ludy never auto-sends messages or emails. You always review and send manually.',
  emptyNotice: 'Published minutes do not have enough content to generate a share draft yet.',
};

export function getSmartShareCopy(locale: SmartShareLocale): SmartShareCopy {
  return locale === 'en' ? COPY_EN : COPY_VI;
}
