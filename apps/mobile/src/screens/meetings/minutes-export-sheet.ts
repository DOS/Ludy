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
// A scheme or `www.` link; a bare lowercase host with a common TLD followed by a port, path, query or
// fragment (lowercase only, so "TP.HCM/..." and "Mr.An/..." stay); and a server media path.
const URL_RES = [
  /\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)[^\s<>]*/gi,
  /\b(?:[a-z0-9-]+\.)+(?:com|net|org|vn|io|me|us|app|dev|ai|co|so|ly|gl|link|info|test)(?::\d+)?[/?#][^\s<>]*/g,
  /\/api\/[^\s<>]*/g,
];

/** Removes email addresses and URLs (media links and tickets included) and replaces long dashes. */
export function scrubExportText(text: string): string {
  return URL_RES.reduce((out, pattern) => out.replace(pattern, ''), text)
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
