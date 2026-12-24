// SPDX-License-Identifier: AGPL-3.0-only
// Pure preset formatters and guards for the mobile minutes export sheet (issue #12394). Only published,
// hand-checked content is ever formatted; emails and URLs are removed from the final text.

import type { Locale } from '../approvals/format.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import { copyHighlightText, linesOf, type HighlightedLine, type HighlightRange } from './highlights.ts';
import { reelText } from './i18n-reel-export.ts';
import { formatPublishedMinutesForShare, REDACTION_MARK_BY_KIND, type MeetingResults } from './model.ts';

export const MINUTES_EXPORT_PRESETS = ['executive', 'formal', 'checklist'] as const;
export type MinutesExportPreset = (typeof MINUTES_EXPORT_PRESETS)[number];

export type MinutesExportOutcome =
  | { ok: true; text: string; redacted: boolean }
  | { ok: false; reason: 'unpublished' | 'tainted' | 'empty' };

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+/g;
// A scheme or `www.` link, and a server media path. Links without a scheme go through isBareLink.
const URL_RES = [/\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s<>]*/gi, /\/api\/[^\s<>]*/g];
// Bounded, so a long run of dots or hyphens stays cheap. Groups: the labels before the last one, the last label (TLD), and the path, query or fragment.
const BARE_HOST_RE = /\b((?:[a-z0-9-]{1,63}\.){1,10})([a-z]{2,24}|xn--[a-z0-9-]{1,59})(?::\d+)?([/?#][^\s<>]*)/gi;

const words = (list: string): ReadonlySet<string> => new Set(list.split(' '));
// Never a name or an abbreviation after a dot, so any letter case is a link.
const TLDS_ANY_CASE = words('com net org edu gov info biz app dev cloud link xyz test vn io');
// Also names or words ("Ms.Ly/Mr.An", "Ms.Ai/..."): lowercase only.
const TLDS_LOWERCASE = words('me us ai co so ly gl');
// Everyday words too: all lowercase or all uppercase only, so a missing space ("xong.Team/...") stays.
const TLDS_WORD = words(
  'academy agency asia blog business cafe care center chat click club codes company consulting design digital directory ' +
    'education email events exchange express finance fund global group guide health help host hosting int international ' +
    'life live marketing market media mil mobi money network news one online page partners photos plus press pro ' +
    'run sale school services shop site social software solutions space store studio support systems team tech today ' +
    'tools top training travel video vip website wiki work works world zone',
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

/** Whether "labels.tld/tail" is a link, and not an abbreviation or a name like "TP.HCM/..." or "Mr.An/...". */
function isBareLink(labels: readonly string[], tld: string, tail: string): boolean {
  const lower = tld.toLowerCase();
  if (TLDS_ANY_CASE.has(lower) || lower.startsWith('xn--')) return true;
  if (tld === lower && TLDS_LOWERCASE.has(lower)) return true;
  // A query with a value ("?ticket=abc") is never prose, whatever the TLD.
  if (/[?&][\w.-]+=/.test(tail)) return true;
  const parent = labels[labels.length - 1] ?? '';
  if (labels.length >= 2 && (parent.length >= 4 || TLDS_ANY_CASE.has(parent.toLowerCase()))) return true;
  // "TP.HN/..." and "Mr.My/..." also end in a country code: ask for a longer name and a TLD in one letter case.
  const oneCase = tld === lower || tld === tld.toUpperCase();
  return oneCase && (TLDS_WORD.has(lower) || (COUNTRY_TLDS.has(lower) && parent.length >= 4));
}

/** Removes email addresses and URLs (media links and tickets included) and replaces long dashes. */
export function scrubExportText(text: string): string {
  return URL_RES.reduce((out, pattern) => out.replace(pattern, ''), text)
    .replace(BARE_HOST_RE, (link: string, labels: string, tld: string, tail: string) =>
      isBareLink(labels.slice(0, -1).split('.'), tld, tail) ? '' : link,
    )
    .replace(EMAIL_RE, '')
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

export function buildMinutesExport(input: {
  preset: MinutesExportPreset;
  title: string;
  heldAtLabel: string | null;
  results: MeetingResults | null | undefined;
  locale: Locale;
  highlightsIndex?: string;
}): MinutesExportOutcome {
  const published = input.results?.published;
  if (!input.results || !published) return { ok: false, reason: 'unpublished' };
  if (published.tainted === true) return { ok: false, reason: 'tainted' };

  const results: MeetingResults = {
    ...input.results,
    items: input.results.items.filter((item) => item.stage === 'published' && item.tainted !== true && item.status !== 'dismissed'),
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
