// SPDX-License-Identifier: AGPL-3.0-only
// Automatic Markdown heading extraction for the Notes Auto-ToC inspector and ISO date cycle helper
// (Wave 18A Slice 1, Refs #8532, Refs #8531).
import { cleanNoteLineText, fenceMarkerOfLine, isClosingFenceLine } from './notes.ts';

export interface NoteTocHeading {
  id: string;
  index: number;
  level: 1 | 2 | 3;
  text: string;
  lineIndex: number;
  charOffset: number;
}

const HEADING_RE = /^(#{1,3})\s+(.*)$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Extracts H1-H3 Markdown headings in O(n) linear time, strictly skipping fenced code blocks. */
export function extractMarkdownHeadings(body: string, idPrefix = 'note-heading'): NoteTocHeading[] {
  if (!body.includes('#')) return [];
  const normalized = body.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const headings: NoteTocHeading[] = [];
  let activeFence: { char: '`' | '~'; len: number } | null = null;
  let offset = 0;

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex]!;
    if (activeFence !== null) {
      if (isClosingFenceLine(line, activeFence)) activeFence = null;
    } else {
      const opened = fenceMarkerOfLine(line);
      if (opened !== null) {
        activeFence = opened;
      } else {
        const match = HEADING_RE.exec(line);
        if (match?.[1] && match[2] !== undefined) {
          const text = cleanNoteLineText(match[2]);
          if (text.length > 0) {
            const index = headings.length;
            headings.push({
              id: `${idPrefix}-${index}`,
              index,
              level: match[1].length as 1 | 2 | 3,
              text,
              lineIndex,
              charOffset: offset,
            });
          }
        }
      }
    }
    offset += line.length + 1;
  }

  return headings;
}

/** Adds `days` calendar days to a YYYY-MM-DD date string in UTC and returns YYYY-MM-DD. */
export function addDaysIsoDate(baseIso: string, days: number): string {
  const match = ISO_DATE_RE.exec(baseIso.trim());
  if (!match) return baseIso;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const dt = new Date(Date.UTC(year, month, day + days));
  const y = String(dt.getUTCFullYear()).padStart(4, '0');
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
