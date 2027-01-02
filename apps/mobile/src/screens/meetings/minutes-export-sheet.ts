// SPDX-License-Identifier: AGPL-3.0-only
// Pure preset formatters and guards for the mobile minutes export sheet (issue #12394). Only published,
// hand-checked content is ever formatted; emails and URLs are removed from the final text.

import type { Locale } from '../approvals/format.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import { copyHighlightText, linesOf, type HighlightedLine, type HighlightRange } from './highlights.ts';
import { reelText } from './i18n-reel-export.ts';
import {
  formatPublishedMinutesForShare,
  REDACTION_MARK_BY_KIND,
  type MeetingActionItem,
  type MeetingResults,
} from './model.ts';

export const MINUTES_EXPORT_PRESETS = ['executive', 'formal', 'checklist'] as const;
export type MinutesExportPreset = (typeof MINUTES_EXPORT_PRESETS)[number];

export type MinutesExportOutcome =
  | { ok: true; text: string; redacted: boolean }
  | { ok: false; reason: 'unpublished' | 'tainted' | 'empty' };

// With the rest of a link that has a user part and a query ("an@files.example.com/report?ticket=abc").
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+(?:(?::\d+)?(?:[/#][^\s<>?]*)?\?[^\s<>=]*=[^\s<>]*)?/g;
const SCHEME_URL_RE = /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s<>]*/gi;
const MEDIA_PATH_RE = /\/api\/[^\s<>]*/g;
// "host.tld/tail", judged by isBareLink. Bounded, so a long run of dots or hyphens stays cheap. Groups: the labels
// before the last one, the last label (TLD), and the path, query or fragment.
const BARE_HOST_RE = /\b((?:[a-z0-9-]{1,63}\.){1,10})([a-z]{2,24}|xn--[a-z0-9-]{1,59})(?::\d+)?([/?#][^\s<>]*)/gi;
// Well-known meeting and shortener hosts that are links in any letter case, with or without a path tail.
const KNOWN_BARE_HOST_RE =
  /\b((?:[a-z0-9-]{1,63}\.){0,10})(zoom\.us|forms\.gle|goo\.gl|bit\.ly|youtu\.be|zalo\.me|we\.tl|t\.me|meet\.jit\.si)(?::\d+)?([/?#][^\s<>]*)?/gi;

const words = (list: string): ReadonlySet<string> => new Set(list.split(' '));
// Not a word or a name, so any letter case is a link.
const TLDS_ANY_CASE = words('com org edu gov biz xyz vn gle');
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
// Shorthand that comes before a name or a place: "TP.HN/...", "Mr.My/...".
const ABBREVIATIONS = words('tp tt tx q p h kcn kdt mr mrs ms dr ts ths pgs gs');
// Country codes that are also file extensions: "README.md/...".
const FILE_EXTENSIONS = words('md sh py rs pl');
const ACCENTED_RE = /[\u00c0-\u024f\u1e00-\u1eff]|[\u0300-\u036f]/;

/**
 * Whether "labels.tld/tail" is a link. Letter case tells a link from prose: a phone capitalizes the first letter of
 * a link, not its TLD, while "Mr.Tuan.Anh/...", "Team.HN/..." and a missing space ("xong.Team/...") have a capital there.
 */
function isBareLink(labels: readonly string[], tld: string, tail: string, before: string): boolean {
  // A query with a value ("?ticket=abc") is never prose, whatever the TLD.
  if (/[?&][\w.-]+=/.test(tail)) return true;
  const lower = tld.toLowerCase();
  const isLower = tld === lower;
  if (isLower && TLDS_COMMON.has(lower)) return true;
  // \b also matches inside a Vietnamese word: "gửi.Link/..." is seen as "i.Link/...".
  if (ACCENTED_RE.test(before)) return false;
  const single = labels.length === 1;
  if (!single && TLDS_ANY_CASE.has(lower)) return true;
  if ((single || !isLower) && ABBREVIATIONS.has((labels[0] ?? '').toLowerCase())) return false;
  if (TLDS_ANY_CASE.has(lower) || lower.startsWith('xn--')) return true;
  const generic = TLDS_GENERIC.has(lower);
  if (!generic && !COUNTRY_TLDS.has(lower)) return false;
  if (isLower) return !(single && FILE_EXTENSIONS.has(lower));
  // Capitals: a country code alone proves nothing ("01.2026.TT/BTC", "Team.Sales.HN/..."), "FILES.COM.SG/..." does.
  const parent = (labels[labels.length - 1] ?? '').toLowerCase();
  if (!single) return generic || parent === 'net' || TLDS_ANY_CASE.has(parent);
  // One name: only an all-uppercase generic host, the .NET platform aside.
  const host = [...labels, tld].join('.');
  return generic && host === host.toUpperCase() && host !== 'ASP.NET';
}

function scrubBareLinks(text: string): string {
  let out = '';
  let kept = 0;
  BARE_HOST_RE.lastIndex = 0;
  for (let match = BARE_HOST_RE.exec(text); match; match = BARE_HOST_RE.exec(text)) {
    const [link, labels = '', tld = '', tail = ''] = match;
    if (isBareLink(labels.slice(0, -1).split('.'), tld, tail, text.charAt(match.index - 1))) {
      out += text.slice(kept, match.index);
      kept = match.index + link.length;
    } else {
      // Not a link: its tail can still hold one ("Mr.An/zalo.me/..."), or its later labels when the first one is the
      // end of a Vietnamese word ("gửi.files.example.cloud/...").
      const glued = ACCENTED_RE.test(text.charAt(match.index - 1));
      BARE_HOST_RE.lastIndex = match.index + (glued ? labels.indexOf('.') + 1 : link.length - tail.length);
    }
  }
  return out + text.slice(kept);
}

function scrubKnownBareHosts(text: string): string {
  let out = '';
  let kept = 0;
  KNOWN_BARE_HOST_RE.lastIndex = 0;
  for (let match = KNOWN_BARE_HOST_RE.exec(text); match; match = KNOWN_BARE_HOST_RE.exec(text)) {
    const [link, labels = '', host = '', tail = ''] = match;
    const after = text.charAt(match.index + link.length);
    const afterDot = after === '.' ? text.charAt(match.index + link.length + 1) : '';
    const before = text.charAt(match.index - 1);
    const gluedSuffix = tail === '' && (/[A-Za-z0-9_-]/.test(after) || (after === '.' && /[A-Za-z0-9-]/.test(afterDot)));
    const hyphenPrefix = labels === '' && before === '-';
    const abbrPrefix =
      labels === '' &&
      before === '.' &&
      ABBREVIATIONS.has(
        (text.slice(Math.max(0, match.index - 32), match.index - 1).match(/[A-Za-z]+$/)?.[0] ?? '').toLowerCase(),
      );
    const firstLabel = labels ? (labels.slice(0, -1).split('.')[0] ?? '').toLowerCase() : '';
    const isAbbrHost = firstLabel !== '' && tail === '' && ABBREVIATIONS.has(firstLabel);
    const isAbbrTme = host.toLowerCase() === 't.me' && ((firstLabel !== '' && ABBREVIATIONS.has(firstLabel)) || abbrPrefix);
    if (gluedSuffix || hyphenPrefix || isAbbrTme || isAbbrHost) {
      KNOWN_BARE_HOST_RE.lastIndex = match.index + link.length;
      continue;
    }
    out += text.slice(kept, match.index);
    kept = match.index + link.length;
  }
  return out + text.slice(kept);
}

/** Removes email addresses and URLs (media links and tickets included) and replaces long dashes. */
export function scrubExportText(text: string): string {
  return scrubBareLinks(scrubKnownBareHosts(text.replace(SCHEME_URL_RE, '').replace(EMAIL_RE, '')))
    .replace(MEDIA_PATH_RE, '')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[ \t]+$/gm, '');
}

export function hasRedactionMark(text: string): boolean {
  return Object.values(REDACTION_MARK_BY_KIND).some((mark) => text.includes(mark));
}

/** "[mm:ss] Speaker: text" index built from published transcript lines only. */
export function formatHighlightsIndex(
  highlights: readonly HighlightRange[],
  segments: readonly (HighlightedLine & { stage: string })[],
): string {
  const published = segments.filter((segment) => segment.stage === 'published');
  // Members can mark the same or overlapping ranges: each line is listed once.
  const marked = new Set(highlights.flatMap((range) => linesOf(range, published)));
  return copyHighlightText([...marked].sort((a, b) => a.startSeconds - b.startSeconds));
}

function publishedNonDismissedItems(results: MeetingResults | null | undefined): MeetingActionItem[] {
  if (!results) return [];
  return results.items.filter(
    (item) => item.stage === 'published' && item.status !== 'dismissed' && item.title.trim().length > 0,
  );
}

/** Whether the export sheet can open: published summary/decisions or published non-dismissed action items exist. */
export function canOpenMinutesExport(
  results: MeetingResults | null | undefined,
  hasPublishedMinutes: boolean,
): boolean {
  if (hasPublishedMinutes) return true;
  return publishedNonDismissedItems(results).length > 0;
}

/** Default preset when opening the export sheet: Checklist when only action items are published. */
export function defaultMinutesExportPreset(results: MeetingResults | null | undefined): MinutesExportPreset {
  const hasSummary = Boolean(results?.published?.summary?.trim());
  const hasDecisions = Boolean(results?.published?.decisions?.some((d) => d.trim().length > 0));
  if (!hasSummary && !hasDecisions && publishedNonDismissedItems(results).length > 0) return 'checklist';
  return 'executive';
}

export function buildMinutesExport(input: {
  preset: MinutesExportPreset;
  title: string;
  heldAtLabel: string | null;
  results: MeetingResults | null | undefined;
  locale: Locale;
  highlightsIndex?: string;
}): MinutesExportOutcome {
  if (!input.results) return { ok: false, reason: 'unpublished' };
  const published = input.results.published;
  const publishedItems = publishedNonDismissedItems(input.results);
  const cleanItems = publishedItems.filter((item) => item.tainted !== true);

  if (!published) {
    if (input.preset !== 'checklist' || publishedItems.length === 0) {
      return { ok: false, reason: 'unpublished' };
    }
    if (cleanItems.length === 0) return { ok: false, reason: 'tainted' };
  } else if (published.tainted === true) {
    return { ok: false, reason: 'tainted' };
  }

  const results: MeetingResults = {
    ...input.results,
    items: cleanItems,
  };
  const title = sanitizeHermesDisplayLine(input.title);
  const format = (part: MeetingResults, withTitle: boolean) =>
    formatPublishedMinutesForShare({
      title: withTitle ? title : '',
      heldAtLabel: withTitle ? input.heldAtLabel : null,
      results: part,
      locale: input.locale,
    });

  let body: string | null;
  if (input.preset === 'formal') {
    body = format(results, true);
  } else if (input.preset === 'executive') {
    body = format({ ...results, items: [] }, true);
  } else {
    const items = format({ ...results, published: null }, false);
    const header = [title, input.heldAtLabel?.trim() ?? ''].filter(Boolean).join('\n');
    body = items === null ? null : [header, items.replace(/^- /gm, '[ ] ')].filter(Boolean).join('\n\n');
  }
  if (body === null) return { ok: false, reason: 'empty' };

  const index = input.highlightsIndex?.trim() ?? '';
  if (index !== '') body = `${body}\n\n${reelText(input.locale, 'highlightsHeading')}:\n${index}`;
  const text = scrubExportText(body);
  return { ok: true, text, redacted: hasRedactionMark(text) };
}
