// SPDX-License-Identifier: AGPL-3.0-only
// The minutes templates of a meeting (Meetings A4, #3162, plan docs/plan/meetings-integrations.md section 4.3). Five templates, shipped in code: no editor and no
// templates made by an org. A template is a list of sections, each with a stable key, the heading Vietnamese offices write over it, and a hint for Vy (the same
// `meetings.summary` run fills the sections, no new feature key). The meeting stores only the template's code (ludy_meetings.meeting.summary_template).
//
// The text of the sections is stored in the existing `summary` column of the meeting's result, as headings and paragraphs (sectionsToText), and read back by
// the headings (textToSections). Nothing but code decides the headings, so the summary column stays plain text for everything that reads it (the translation, the
// follow-up mail, the search, the personal-data finders and the erasure) and no new free-text column exists.
import { z } from 'zod';

// The five templates shipped in code: what the pickers list, and the only codes a meeting can be created or imported with.
export const MEETING_SUMMARY_TEMPLATES = ['general', 'briefing', 'customer', 'supplier', 'one_on_one'] as const;
export type BuiltInSummaryTemplate = (typeof MEETING_SUMMARY_TEMPLATES)[number];
// A meeting on a template its organization wrote (#3578): the code says only "custom"; the sections are the meeting's own copy (ludy_meetings.meeting.minutes_template_sections),
// never read from the org's live template, so an edit or archive later changes no published result. Code that has no copy at hand treats it as the general summary (no sections).
export const CUSTOM_SUMMARY_TEMPLATE = 'custom' as const;
export type MeetingSummaryTemplate = BuiltInSummaryTemplate | typeof CUSTOM_SUMMARY_TEMPLATE;
export const DEFAULT_SUMMARY_TEMPLATE: BuiltInSummaryTemplate = 'general';
export const zBuiltInSummaryTemplate = z.enum(MEETING_SUMMARY_TEMPLATES);
export const zMeetingSummaryTemplate = z.enum([...MEETING_SUMMARY_TEMPLATES, CUSTOM_SUMMARY_TEMPLATE]);

export interface TemplateSection {
  // Stable, snake_case, unique inside its template. The model and the screens name a section by it; the heading may change wording, the key never does.
  key: string;
  // The heading written over the section, in Vietnamese (the layout is the one Vietnamese offices use).
  title: string;
  // What belongs in the section, for Vy (English instruction text; the model writes in the meeting's language).
  hint: string;
}

// 'general' (Tóm tắt chung) has no sections: it is today's summary and decisions, unchanged. The others fill their sections and the decisions.
export const SUMMARY_TEMPLATE_SECTIONS: Readonly<Record<BuiltInSummaryTemplate, readonly TemplateSection[]>> = {
  general: [],
  briefing: [
    { key: 'progress', title: 'Kết quả công việc kỳ trước', hint: 'What was reported as done or moved forward since the last meeting.' },
    { key: 'issues', title: 'Vướng mắc, tồn tại', hint: 'Problems, delays and blockers that were raised.' },
    { key: 'plan', title: 'Kế hoạch kỳ tới', hint: 'What each person or team said they plan to do next.' },
    { key: 'requests', title: 'Đề xuất, kiến nghị', hint: 'Requests and proposals made to the manager or to other teams.' },
  ],
  customer: [
    { key: 'needs', title: 'Nhu cầu của khách hàng', hint: 'What the customer said they need or want.' },
    { key: 'discussed', title: 'Nội dung trao đổi', hint: 'What was offered, explained or shown to the customer. Prices, quantities and dates only as said.' },
    { key: 'feedback', title: 'Ý kiến, băn khoăn của khách hàng', hint: 'Concerns, objections and feedback the customer gave.' },
    { key: 'next_steps', title: 'Bước tiếp theo đã thống nhất', hint: 'What both sides agreed to do next, without inventing owners or dates.' },
  ],
  supplier: [
    { key: 'supply', title: 'Tình hình cung ứng', hint: 'Goods or services, quantities, delivery progress and dates, only as said.' },
    { key: 'terms', title: 'Giá và điều khoản', hint: 'Prices, payment terms and conditions that were discussed, only as said.' },
    { key: 'issues', title: 'Vấn đề, khiếu nại', hint: 'Quality problems, delays and complaints that were raised.' },
    { key: 'commitments', title: 'Cam kết của nhà cung cấp', hint: 'What the supplier promised to do or to change.' },
  ],
  one_on_one: [
    { key: 'updates', title: 'Cập nhật công việc', hint: 'What the person reported about their work.' },
    { key: 'feedback', title: 'Trao đổi, góp ý', hint: 'Feedback given in either direction.' },
    { key: 'support', title: 'Khó khăn và hỗ trợ cần thiết', hint: 'Difficulties and the help the person asked for.' },
    { key: 'goals', title: 'Mục tiêu tiếp theo', hint: 'Goals or priorities agreed for the coming period.' },
  ],
};

export const SECTION_TEXT_MAX = 1200;
export const SECTIONS_MAX = 8;

export const zSectionEntry = z.strictObject({
  key: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
  text: z.string().trim().max(SECTION_TEXT_MAX),
});
export type SectionEntry = z.infer<typeof zSectionEntry>;

const LINE_BREAK_RE = /\r\n?|\u2028|\u2029/g;
const HAS_LINE_BREAK_RE = /[\r\n\u2028\u2029]/;

function normalizeLineBreaks(text: string): string {
  return text.replace(LINE_BREAK_RE, '\n');
}

function safeOwnProp(obj: object, prop: string): { ok: true; value: unknown } | { ok: false } {
  try {
    if (!Object.hasOwn(obj, prop)) return { ok: true, value: undefined };
    return { ok: true, value: (obj as Record<string, unknown>)[prop] };
  } catch {
    return { ok: false };
  }
}

// Hermes-safe invisible, BiDi, control, and variation-selector classifier (no Unicode property escapes or lookbehinds).
function isStrippedHeadingCode(cp: number): boolean {
  return (
    cp <= 0x0008 ||
    cp === 0x000b ||
    cp === 0x000c ||
    (cp >= 0x000e && cp <= 0x001f) ||
    (cp >= 0x007f && cp <= 0x009f) ||
    cp === 0x00ad ||
    cp === 0x034f ||
    cp === 0x061c ||
    cp === 0x115f ||
    cp === 0x1160 ||
    (cp >= 0x180b && cp <= 0x180e) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x2028 && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    cp === 0x2800 ||
    cp === 0x3164 ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    cp === 0xfeff ||
    cp === 0xffa0 ||
    (cp >= 0xfff9 && cp <= 0xfffb) ||
    (cp >= 0x1d173 && cp <= 0x1d17a) ||
    (cp >= 0xe0000 && cp <= 0xe007f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  );
}

function stripHeadingInvisibles(text: string): string {
  let out = '';
  let chunkStart = 0;
  let dirty = false;
  for (let i = 0; i < text.length; i += 1) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        const cp = ((unit - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        if (isStrippedHeadingCode(cp)) {
          dirty = true;
          out += text.slice(chunkStart, i);
          chunkStart = i + 2;
        }
        i += 1;
      }
      continue;
    }
    if (isStrippedHeadingCode(unit)) {
      dirty = true;
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
    }
  }
  return dirty ? out + text.slice(chunkStart) : text;
}

function normalizeHeading(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  return stripHeadingInvisibles(trimmed).trim().normalize('NFC');
}

function snapshotCustomSections(copy: readonly TemplateSection[] | null): readonly TemplateSection[] {
  if (!Array.isArray(copy)) return [];
  const out: TemplateSection[] = [];
  for (let i = 0; i < copy.length; i += 1) {
    let entry: unknown;
    try {
      if (!Object.hasOwn(copy, i)) continue;
      entry = copy[i];
    } catch {
      continue;
    }
    if (entry === null || typeof entry !== 'object') continue;
    const keyRes = safeOwnProp(entry, 'key');
    if (!keyRes.ok || typeof keyRes.value !== 'string') continue;
    const key = keyRes.value.trim();
    if (key === '') continue;
    const titleRes = safeOwnProp(entry, 'title');
    if (!titleRes.ok || typeof titleRes.value !== 'string') continue;
    if (HAS_LINE_BREAK_RE.test(titleRes.value)) continue;
    const title = titleRes.value.trim();
    if (normalizeHeading(title) === '') continue;
    const hintRes = safeOwnProp(entry, 'hint');
    if (!hintRes.ok) continue;
    if (hintRes.value !== undefined && typeof hintRes.value !== 'string') continue;
    out.push({ key, title, hint: hintRes.value ?? '' });
  }
  return out;
}

// The sections a meeting is read against: a built-in template's are code's; a custom meeting's are its own copy (#3578), never the org's live template. A custom meeting handed no copy reads
// as the general summary (no sections), so a helper never fails on one.
export function templateSections(template: MeetingSummaryTemplate, copy: readonly TemplateSection[] | null = null): readonly TemplateSection[] {
  if (typeof template !== 'string') return [];
  if (template === CUSTOM_SUMMARY_TEMPLATE) return snapshotCustomSections(copy);
  return Object.hasOwn(SUMMARY_TEMPLATE_SECTIONS, template) ? SUMMARY_TEMPLATE_SECTIONS[template as BuiltInSummaryTemplate] : [];
}

// A line of a section's text that equals a heading of the template (or starts with one or more ESCAPE prefixes before a heading) would collide on read-back: prepend one ESCAPE on encode and peel one on decode.
const ESCAPE = '· ';

interface HeadingIndex {
  normalizedTitles: ReadonlySet<string>;
  titleEscapeCounts: readonly number[];
}

function countLeadingEscapes(line: string): number {
  let count = 0;
  let offset = 0;
  while (line.startsWith(ESCAPE, offset)) {
    count += 1;
    offset += ESCAPE.length;
  }
  return count;
}

function buildHeadingIndex(defs: readonly TemplateSection[]): { index: HeadingIndex; defNorms: readonly string[] } {
  const normalizedTitles = new Set<string>();
  const escapeCounts = new Set<number>([0]);
  const defNorms: string[] = [];
  for (const def of defs) {
    const norm = normalizeHeading(def.title);
    defNorms.push(norm);
    if (norm !== '') {
      normalizedTitles.add(norm);
      escapeCounts.add(countLeadingEscapes(norm));
    }
  }
  return { index: { normalizedTitles, titleEscapeCounts: Array.from(escapeCounts) }, defNorms };
}

function matchesEscapedHeading(line: string, index: HeadingIndex, requireAtLeastOneEscape: boolean): boolean {
  const totalEscapes = countLeadingEscapes(line);
  if (requireAtLeastOneEscape && totalEscapes === 0) return false;
  const minPeels = requireAtLeastOneEscape ? 1 : 0;
  for (const keep of index.titleEscapeCounts) {
    const peels = totalEscapes - keep;
    if (peels < minPeels) continue;
    const candidate = peels === 0 ? line : line.slice(peels * ESCAPE.length);
    if (index.normalizedTitles.has(normalizeHeading(candidate))) return true;
  }
  return false;
}

function escapeLines(text: string, index: HeadingIndex): string {
  const trimmed = normalizeLineBreaks(text).trim();
  if (trimmed === '') return '';
  return trimmed
    .split('\n')
    .map((line) => {
      const trimmedEnd = line.trimEnd();
      return matchesEscapedHeading(trimmedEnd, index, false) ? `${ESCAPE}${trimmedEnd}` : trimmedEnd;
    })
    .join('\n');
}

/**
 * The text a meeting's result keeps for the filled sections: each non-empty section as its heading on one line and its text below, in the template's order,
 * separated by a blank line. A key the template does not have is left out, a repeated key keeps the first. 'general' has no sections: the empty string.
 */
export function sectionsToText(template: MeetingSummaryTemplate, entries: readonly SectionEntry[], copy: readonly TemplateSection[] | null = null): string {
  const defs = templateSections(template, copy);
  if (defs.length === 0 || !Array.isArray(entries)) return '';
  const { index } = buildHeadingIndex(defs);
  const byKey = new Map<string, string>();
  for (let i = 0; i < entries.length; i += 1) {
    let entry: unknown;
    try {
      if (!Object.hasOwn(entries, i)) continue;
      entry = entries[i];
    } catch {
      continue;
    }
    if (entry === null || typeof entry !== 'object') continue;
    const keyRes = safeOwnProp(entry, 'key');
    if (!keyRes.ok || typeof keyRes.value !== 'string') continue;
    const textRes = safeOwnProp(entry, 'text');
    if (!textRes.ok || typeof textRes.value !== 'string') continue;
    if (!byKey.has(keyRes.value)) byKey.set(keyRes.value, textRes.value);
  }
  const blocks: string[] = [];
  for (const def of defs) {
    const text = escapeLines(byKey.get(def.key) ?? '', index);
    if (text !== '') blocks.push(`${def.title}\n${text}`);
  }
  return blocks.join('\n\n');
}

/**
 * Reads the sections back from a result's text, by the template's headings in the template's order. Every section of the template comes back (an empty text when
 * it was not filled). Null when the text is not in this template's form (the template changed since, or the text was typed for another one): the caller then shows
 * the whole text as it is.
 */
export function textToSections(template: MeetingSummaryTemplate, text: string, copy: readonly TemplateSection[] | null = null): SectionEntry[] | null {
  if (typeof text !== 'string') return null;
  const defs = templateSections(template, copy);
  if (defs.length === 0) return null;
  const { index, defNorms } = buildHeadingIndex(defs);
  const lines = normalizeLineBreaks(text).split('\n');
  const found = new Map<string, string[]>();
  let current: string[] | null = null;
  let next = 0;
  for (const line of lines) {
    // A heading is the exact normalized title line of a section that comes after the one before it, at the start or after a blank line.
    const after = current === null || current.length === 0 || current[current.length - 1] === '';
    let at = -1;
    if (after) {
      const norm = normalizeHeading(line);
      if (index.normalizedTitles.has(norm)) {
        const trimmedLine = line.trim();
        for (let i = next; i < defs.length; i += 1) {
          if ((defs[i] as TemplateSection).title === trimmedLine) {
            at = i;
            break;
          }
        }
        if (at < 0) {
          for (let i = next; i < defNorms.length; i += 1) {
            if (defNorms[i] === norm) {
              at = i;
              break;
            }
          }
        }
      }
    }
    if (at >= 0) {
      current = [];
      found.set((defs[at] as TemplateSection).key, current);
      next = at + 1;
      continue;
    }
    if (current === null) {
      if (line.trim() !== '') return null;
      continue;
    }
    current.push(matchesEscapedHeading(line, index, true) ? line.slice(ESCAPE.length) : line);
  }
  if (found.size === 0) return null;
  return defs.map((d) => ({ key: d.key, text: (found.get(d.key) ?? []).join('\n').trim() }));
}
