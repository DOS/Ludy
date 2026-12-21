// SPDX-License-Identifier: AGPL-3.0-only
// The Word file of a meeting's published minutes (#4774): the pure part, with no database and no library. A .docx is a zip of a few XML files, so this file holds a small zip writer (node:zlib's raw
// deflate and crc32) and the WordprocessingML of the one-page layout Vietnamese offices use (A4, Times New Roman 13 pt, 3 cm left margin), the same sheet as the printable page
// (apps/app/src/routes/meeting-minutes.tsx): company, title and subject, time, place, attendees, the content under the template's headings, the conclusions, the action items in a table with owner and
// due date, and two blank signature blocks (Ludy signs for no one). Every text is cleaned of characters XML cannot hold and of the invisible and bidirectional controls (INVISIBLE_PATTERN), then
// escaped, so no text can break the file or reorder a line. The file is deterministic: the same minutes give the same bytes.
import { crc32, deflateRawSync } from 'node:zlib';
import { INVISIBLE_PATTERN, MINUTES_DOCX_NAME_MAX, type MeetingLanguage } from '@ludy/kernel-contract';

/** A day and a time as Vietnamese offices write them, in Vietnam time. */
export interface VnMoment {
  day: string;
  month: string;
  year: string;
  time: string;
}
const VN = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
// An invalid Date (NaN time) would make Intl throw a RangeError: the sheet shows a blank to fill by hand instead (#10945).
const BLANK_MOMENT: VnMoment = { day: '…', month: '…', year: '…', time: '…' };
export function vnMoment(at: Date): VnMoment {
  if (!(at instanceof Date) || !Number.isFinite(at.getTime())) return { ...BLANK_MOMENT };
  const parts = Object.fromEntries(VN.formatToParts(at).map((p) => [p.type, p.value]));
  return { day: parts.day as string, month: parts.month as string, year: parts.year as string, time: `${parts.hour}:${parts.minute}` };
}

/** A strict "YYYY-MM-DD" that is a real Gregorian day (no 2026-02-31, no month or day 00), as its parts; null otherwise. */
export function gregorianDay(day: unknown): { year: string; month: string; day: string } | null {
  if (typeof day !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  // A UTC round trip: an impossible day rolls over to the next month, so the parts no longer match (setUTCFullYear, unlike Date.UTC, keeps years 0..99 as written).
  const at = new Date(0);
  at.setUTCFullYear(y, mo - 1, d);
  if (y < 1 || !Number.isFinite(at.getTime()) || at.getUTCFullYear() !== y || at.getUTCMonth() !== mo - 1 || at.getUTCDate() !== d) return null;
  return { year: m[1] as string, month: m[2] as string, day: m[3] as string };
}

/** "2026-11-14" as 14/11/2026; null, a malformed or an impossible day give null (the file has a dotted line to fill by hand). */
export function dueText(day: string | null): string | null {
  const parts = gregorianDay(day);
  return parts ? `${parts.day}/${parts.month}/${parts.year}` : null;
}

export interface MinutesDocSection {
  // The heading over the section ("1. Nhu cầu của khách hàng"), null for the general summary's one block.
  heading: string | null;
  text: string;
}
export interface MinutesDocAction {
  title: string;
  owner: string | null;
  due: string | null;
}
export interface MinutesDocSecondary {
  language: MeetingLanguage;
  sections: MinutesDocSection[];
  conclusions: string[];
  actionTitles: string[];
}
export interface MinutesDoc {
  language?: MeetingLanguage;
  company: string;
  title: string;
  from: VnMoment;
  to: VnMoment | null;
  place: string;
  attendees: string[];
  // An org-wide meeting has no reader rows, so only the recorder is known: the sheet prints a line for a person to fill in the other attendees by hand (#7421).
  otherAttendees?: boolean;
  sections: MinutesDocSection[];
  conclusions: string[];
  actions: MinutesDocAction[];
  secondary?: MinutesDocSecondary;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// The zip writer
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

export interface ZipEntry {
  name: string;
  data: Uint8Array;
}
// A fixed time (2026-01-01 00:00) keeps the bytes the same for the same minutes.
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
const DOS_TIME = 0;
const UTF8_NAMES = 0x0800;

const U16_MAX = 0xffff;
const U32_MAX = 0xffffffff;

/** Why a zip entry name is refused (empty, NUL, absolute, backslash, a "." or ".." segment, an empty segment), or null when it is a plain relative path. */
function zipNameProblem(name: unknown): string | null {
  if (typeof name !== 'string' || name === '') return 'empty';
  if (name.includes('\u0000')) return 'NUL byte';
  if (name.startsWith('/')) return 'absolute path';
  if (name.includes('\\')) return 'backslash';
  if (name.split('/').some((segment) => segment === '..' || segment === '.' || segment === '')) return 'traversal or empty segment';
  return null;
}

/** A zip archive of the entries, each deflated, in the order given. The names are relative paths of this file's own; a name that could escape the archive's root, a repeated name or a size a plain zip
 *  cannot record throws (#10945). */
export function zipFiles(entries: readonly ZipEntry[]): Uint8Array {
  if (entries.length > U16_MAX) throw new RangeError(`zipFiles: ${entries.length} entries exceed the zip count limit`);
  const seen = new Set<string>();
  for (const entry of entries) {
    const problem = zipNameProblem(entry.name);
    if (problem !== null) throw new Error(`zipFiles: invalid entry name (${problem})`);
    if (seen.has(entry.name)) throw new Error('zipFiles: duplicate entry name');
    seen.add(entry.name);
  }
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    if (name.length > U16_MAX) throw new RangeError('zipFiles: entry name too long');
    // A view over the caller's bytes, not a copy.
    const data = Buffer.from(entry.data.buffer, entry.data.byteOffset, entry.data.byteLength);
    if (data.length > U32_MAX || offset > U32_MAX) throw new RangeError('zipFiles: entry too large for a zip without zip64');
    const packed = deflateRawSync(data);
    const crc = crc32(data);
    if (packed.length > U32_MAX) throw new RangeError('zipFiles: entry too large for a zip without zip64');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8_NAMES, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    parts.push(local, name, packed);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(20, 6);
    head.writeUInt16LE(UTF8_NAMES, 8);
    head.writeUInt16LE(8, 10);
    head.writeUInt16LE(DOS_TIME, 12);
    head.writeUInt16LE(DOS_DATE, 14);
    head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(packed.length, 20);
    head.writeUInt32LE(data.length, 24);
    head.writeUInt16LE(name.length, 28);
    head.writeUInt32LE(offset, 42);
    central.push(head, name);
    offset += local.length + name.length + packed.length;
  }
  const directory = Buffer.concat(central);
  if (offset > U32_MAX || directory.length > U32_MAX) throw new RangeError('zipFiles: archive too large for a zip without zip64');
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...parts, directory, end]));
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const HIDDEN = new RegExp(INVISIBLE_PATTERN, 'gu');
// What one line of the file holds: the characters XML 1.0 allows from U+0020, except the surrogates, the non-characters U+FDD0..U+FDEF and the last two code points of every plane (U+xFFFE, U+xFFFF,
// which XML 1.0 Appendix B says to avoid). Tab, line feed and carriage return are line structure, not text, and are dropped too (cleanLines splits on line breaks first). Walking the code points (a lone
// surrogate comes out as one) drops what it cannot hold, a lone surrogate included, with no replacement character left in the file.
function xmlChars(text: string): string {
  let out = '';
  for (const ch of text) {
    const c = ch.codePointAt(0) as number;
    if (c < 0x20 || (c >= 0xd800 && c <= 0xdfff) || c > 0x10ffff) continue;
    if ((c >= 0xfdd0 && c <= 0xfdef) || (c & 0xfffe) === 0xfffe) continue;
    out += ch;
  }
  return out;
}

/** One line of text as the file may hold it: NFC (Vietnamese diacritics precomposed), no control, invisible or bidirectional character, no XML non-character, no lone surrogate, spaces kept as typed. */
export function cleanLine(raw: string): string {
  return xmlChars(String(raw ?? '').replace(HIDDEN, '')).normalize('NFC');
}
/** The lines of a text, each cleaned; a line break is the only thing that separates them. */
export function cleanLines(raw: string): string[] {
  return String(raw ?? '').split(/\r\n|\r|\n/u).map(cleanLine);
}
/** The cleaned, trimmed text, or the blank to fill by hand when nothing visible is left (an invisible- or bidi-only string counts as empty). */
const orBlank = (raw: string | null | undefined, blank: string): string => {
  const clean = raw === null || raw === undefined ? '' : cleanLine(raw).trim();
  return clean === '' ? blank : clean;
};
const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };
export function xmlEscape(text: string): string {
  return text.replace(/[&<>"']/gu, (c) => ESCAPES[c] as string);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
// WordprocessingML
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const DOTS = '………………………………';
// A blank to fill by hand inside a narrow table cell.
const CELL_DOTS = '…………';
// A4 (11906 x 16838 twentieths of a point), margins of a Vietnamese administrative text: 2 cm top and bottom, 3 cm left, 2 cm right.
const MARGIN = { top: 1134, bottom: 1134, left: 1701, right: 1134 };
const CONTENT_WIDTH = 11906 - MARGIN.left - MARGIN.right;

export interface RunStyle {
  bold?: boolean;
  italic?: boolean;
  // Half points.
  size?: number;
}
// A measure written into an attribute: a finite, non-negative whole number, or undefined so the attribute is left out (never NaN, a negative or "undefined" in the file).
function measure(value: unknown, min = 0): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const n = Math.round(value);
  return n >= min && n <= 0x7fffffff ? n : undefined;
}
export const run = (text: string, style: RunStyle = {}): string => {
  const size = measure(style.size, 1);
  const props = `${style.bold ? '<w:b/><w:bCs/>' : ''}${style.italic ? '<w:i/><w:iCs/>' : ''}${size !== undefined ? `<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>` : ''}`;
  return `<w:r>${props === '' ? '' : `<w:rPr>${props}</w:rPr>`}<w:t xml:space="preserve">${xmlEscape(cleanLine(text))}</w:t></w:r>`;
};
export interface ParagraphStyle {
  align?: 'center' | 'left';
  before?: number;
  after?: number;
  // A hanging indent for a bullet (twentieths of a point).
  bullet?: boolean;
  // Left indent in twentieths of a point (used for bilingual sub-lines beneath bullets).
  indent?: number;
  keepNext?: boolean;
}
export const paragraph = (runs: string, style: ParagraphStyle = {}): string => {
  const before = measure(style.before);
  const after = measure(style.after);
  const left = measure(style.indent);
  const spacing = before !== undefined || after !== undefined ? `<w:spacing${before !== undefined ? ` w:before="${before}"` : ''}${after !== undefined ? ` w:after="${after}"` : ''}/>` : '';
  const indent = style.bullet ? '<w:ind w:left="567" w:hanging="283"/>' : left !== undefined ? `<w:ind w:left="${left}"/>` : '';
  const props = `${style.keepNext ? '<w:keepNext/>' : ''}${spacing}${indent}${style.align === 'center' ? '<w:jc w:val="center"/>' : ''}`;
  return `<w:p>${props === '' ? '' : `<w:pPr>${props}</w:pPr>`}${runs}</w:p>`;
};
export const text = (value: string, style: RunStyle = {}, para: ParagraphStyle = {}) => paragraph(run(value, style), para);
const labelled = (label: string, value: string) => paragraph(run(`${label}: `, { bold: true }) + run(value));
const heading = (value: string) => text(value, { bold: true }, { before: 200, keepNext: true });
const bullet = (value: string) => paragraph(run(`• ${value}`), { bullet: true });
// A multi-line text: one paragraph for each line, an empty line kept as an empty paragraph.
const block = (value: string, style: RunStyle = {}) => cleanLines(value).map((line) => paragraph(line === '' ? '' : run(line, style))).join('');

const BORDER = (name: string) => `<w:${name} w:val="single" w:sz="4" w:space="0" w:color="auto"/>`;
const NO_BORDER = (name: string) => `<w:${name} w:val="nil"/>`;
function table(widths: readonly number[], rows: readonly string[][], opts: { borders: boolean; header?: boolean }): string {
  const edge = opts.borders ? BORDER : NO_BORDER;
  const borders = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(edge).join('');
  const safe = widths.map((w) => measure(w) ?? 0);
  const grid = safe.map((w) => `<w:gridCol w:w="${w}"/>`).join('');
  // A cell with no valid width of its own (or past the end of the widths) is sized by Word: type "auto".
  const tcW = (c: number) => {
    const w = measure(widths[c]);
    return w === undefined ? '<w:tcW w:w="0" w:type="auto"/>' : `<w:tcW w:w="${w}" w:type="dxa"/>`;
  };
  const body = rows
    .map((cells, r) => {
      const trPr = `<w:trPr><w:cantSplit/>${opts.header && r === 0 ? '<w:tblHeader/>' : ''}</w:trPr>`;
      // The borders are set on each cell as well as on the table, so Word and LibreOffice both draw them.
      const tcBorders = opts.borders ? `<w:tcBorders>${['top', 'left', 'bottom', 'right'].map(BORDER).join('')}</w:tcBorders>` : '';
      return `<w:tr>${trPr}${cells.map((cell, c) => `<w:tc><w:tcPr>${tcW(c)}${tcBorders}</w:tcPr>${cell}</w:tc>`).join('')}</w:tr>`;
    })
    .join('');
  return `<w:tbl><w:tblPr><w:tblW w:w="${safe.reduce((a, b) => a + b, 0)}" w:type="dxa"/><w:tblBorders>${borders}</w:tblBorders><w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${body}</w:tbl>`;
}

const sameDay = (a: VnMoment, b: VnMoment) => a.day === b.day && a.month === b.month && a.year === b.year;

type Chrome = (typeof CHROME)[MeetingLanguage];
/** The language as one of the two keys: anything but 'en' (a prototype name such as "__proto__", a stray value, undefined) fails closed to Vietnamese. */
const langOf = (language: unknown): MeetingLanguage => (language === 'en' ? 'en' : 'vi');
/** The chrome of a language, looked up only by an own key of CHROME. */
const chromeOf = (language: unknown): Chrome => CHROME[langOf(language)];

const CHROME: Record<
  MeetingLanguage,
  {
    heading: string;
    subject: (title: string) => string;
    timeLabel: string;
    clockRange: (from: VnMoment, to: VnMoment) => string;
    clockStart: (from: VnMoment) => string;
    placeLabel: string;
    attendeesLabel: string;
    otherAttendeesLabel: string;
    recorder: string;
    sectionSummary: string;
    noSummary: string;
    sectionDecisions: string;
    noDecisions: string;
    sectionActions: string;
    noActions: string;
    colNo: string;
    colTask: string;
    colOwner: string;
    colDue: string;
    signRecorder: string;
    signChair: string;
    signHint: string;
    filenamePrefix: string;
    bilingualPrefix: string;
    filenameFallback: string;
    languageName: string;
  }
> = {
  vi: {
    heading: 'BIÊN BẢN CUỘC HỌP',
    subject: (title) => `V/v: ${title}`,
    timeLabel: 'Thời gian',
    clockRange: (from, to) =>
      sameDay(from, to)
        ? `Từ ${from.time} đến ${to.time}, ngày ${from.day} tháng ${from.month} năm ${from.year}`
        : `Từ ${from.time} ngày ${from.day} tháng ${from.month} năm ${from.year} đến ${to.time} ngày ${to.day} tháng ${to.month} năm ${to.year}`,
    clockStart: (from) => `Từ ${from.time}, ngày ${from.day} tháng ${from.month} năm ${from.year}`,
    placeLabel: 'Địa điểm',
    attendeesLabel: 'Thành phần tham dự:',
    otherAttendeesLabel: 'Thành phần khác',
    recorder: 'Người ghi biên bản',
    sectionSummary: 'I. NỘI DUNG CUỘC HỌP',
    noSummary: 'Chưa có nội dung được chia sẻ.',
    sectionDecisions: 'II. KẾT LUẬN',
    noDecisions: 'Chưa có kết luận được ghi.',
    sectionActions: 'III. CÔNG VIỆC CẦN THỰC HIỆN',
    noActions: 'Không có công việc nào được giao.',
    colNo: 'STT',
    colTask: 'Nội dung công việc',
    colOwner: 'Người phụ trách',
    colDue: 'Hạn hoàn thành',
    signRecorder: 'NGƯỜI GHI BIÊN BẢN',
    signChair: 'CHỦ TRÌ CUỘC HỌP',
    signHint: '(Ký, ghi rõ họ tên)',
    filenamePrefix: 'Biên bản họp',
    bilingualPrefix: 'Biên bản họp song ngữ',
    filenameFallback: 'cuộc họp',
    languageName: 'Tiếng Việt',
  },
  en: {
    heading: 'MEETING MINUTES',
    subject: (title) => `Re: ${title}`,
    timeLabel: 'Time',
    clockRange: (from, to) =>
      sameDay(from, to)
        ? `From ${from.time} to ${to.time}, ${from.day}/${from.month}/${from.year}`
        : `From ${from.time}, ${from.day}/${from.month}/${from.year} to ${to.time}, ${to.day}/${to.month}/${to.year}`,
    clockStart: (from) => `From ${from.time}, ${from.day}/${from.month}/${from.year}`,
    placeLabel: 'Place',
    attendeesLabel: 'Attendees:',
    otherAttendeesLabel: 'Other attendees',
    recorder: 'Minute taker',
    sectionSummary: 'I. MEETING SUMMARY',
    noSummary: 'No content has been shared yet.',
    sectionDecisions: 'II. DECISIONS',
    noDecisions: 'No decisions were recorded.',
    sectionActions: 'III. ACTION ITEMS',
    noActions: 'No action items were assigned.',
    colNo: '#',
    colTask: 'Task',
    colOwner: 'Assignee',
    colDue: 'Due date',
    signRecorder: 'MINUTE TAKER',
    signChair: 'CHAIR OF THE MEETING',
    signHint: '(Signature and full name)',
    filenamePrefix: 'Meeting minutes',
    bilingualPrefix: 'Bilingual meeting minutes',
    filenameFallback: 'meeting',
    languageName: 'English',
  },
};

/** The word/document.xml of the minutes. */
export function documentXml(doc: MinutesDoc): string {
  const c = chromeOf(doc.language);
  const sec = doc.secondary;
  const c2 = sec ? chromeOf(sec.language) : null;
  // A secondary text in the primary's own language repeats every label: say each once.
  const sameLang = sec !== undefined && langOf(sec.language) === langOf(doc.language);
  const both = (a: string, b: string) => (sameLang || a === b ? a : `${a} / ${b}`);
  const from = doc.from;
  const clock = doc.to ? c.clockRange(from, doc.to) : c.clockStart(from);
  const clock2 = c2 ? (doc.to ? c2.clockRange(from, doc.to) : c2.clockStart(from)) : null;
  const place = orBlank(doc.place, DOTS);
  const out: string[] = [];
  out.push(text(doc.company.trim().toUpperCase(), { bold: true }));
  if (sec && c2) {
    out.push(text(c.heading, { bold: true, size: 30 }, { align: 'center', before: 120, after: sameLang ? 40 : 20 }));
    if (!sameLang) out.push(text(c2.heading, { bold: true, italic: true, size: 26 }, { align: 'center', after: 40 }));
    out.push(text(both(c.subject(doc.title), c2.subject(doc.title)), { bold: true }, { align: 'center', after: 200 }));
    out.push(labelled(both(c.timeLabel, c2.timeLabel), sameLang || clock === clock2 ? clock : `${clock} (${clock2})`));
    out.push(labelled(both(c.placeLabel, c2.placeLabel), place));
    out.push(text(sameLang ? c.attendeesLabel : `${c.attendeesLabel.replace(/:$/u, '')} / ${c2.attendeesLabel}`, { bold: true }, { keepNext: true }));
    doc.attendees.forEach((name, i) => out.push(bullet(i === 0 ? `${name} (${both(c.recorder, c2.recorder)})` : name)));
    if (doc.otherAttendees) out.push(labelled(both(c.otherAttendeesLabel, c2.otherAttendeesLabel), DOTS));

    out.push(heading(sameLang ? c.sectionSummary : `${c.sectionSummary} / ${c2.sectionSummary.replace(/^I\.\s*/u, '')}`));
    if (doc.sections.length === 0) out.push(text(c.noSummary));
    for (const section of doc.sections) {
      if (section.heading !== null) out.push(text(section.heading, { bold: true }, { before: 80, keepNext: true }));
      out.push(block(section.text));
    }
    out.push(text(`${c2.languageName}:`, { bold: true, italic: true }, { before: 120, keepNext: true }));
    if (sec.sections.length === 0) out.push(text(c2.noSummary, { italic: true }));
    for (const section of sec.sections) {
      if (section.heading !== null) out.push(text(section.heading, { bold: true, italic: true }, { before: 80, keepNext: true }));
      out.push(block(section.text, { italic: true }));
    }

    out.push(heading(sameLang ? c.sectionDecisions : `${c.sectionDecisions} / ${c2.sectionDecisions.replace(/^II\.\s*/u, '')}`));
    if (doc.conclusions.length === 0) {
      out.push(text(both(c.noDecisions, c2.noDecisions)));
    } else {
      doc.conclusions.forEach((conclusion, i) => {
        out.push(bullet(conclusion));
        // Compared after cleaning, so an invisible-only or same-text translation adds no empty or repeated line.
        const translated = orBlank(sec.conclusions[i], '');
        if (translated !== '' && translated !== orBlank(conclusion, '')) {
          out.push(paragraph(run(translated, { italic: true }), { indent: 567 }));
        }
      });
    }

    out.push(heading(sameLang ? c.sectionActions : `${c.sectionActions} / ${c2.sectionActions.replace(/^III\.\s*/u, '')}`));
    if (doc.actions.length === 0) {
      out.push(text(both(c.noActions, c2.noActions)));
    } else {
      const cell = (value: string, style: RunStyle = {}, align: 'center' | 'left' = 'left') => paragraph(run(value, style), { align, after: 40 });
      const widths = [800, CONTENT_WIDTH - 800 - 2300 - 1900, 2300, 1900];
      const rows = [
        [
          cell(both(c.colNo, c2.colNo), { bold: true }, 'center'),
          cell(both(c.colTask, c2.colTask), { bold: true }),
          cell(both(c.colOwner, c2.colOwner), { bold: true }),
          cell(both(c.colDue, c2.colDue), { bold: true }),
        ],
        ...doc.actions.map((a, i) => {
          const translated = orBlank(sec.actionTitles[i], '');
          const taskCell =
            translated !== '' && translated !== orBlank(a.title, '')
              ? `${cell(a.title)}${paragraph(run(translated, { italic: true }), { after: 40 })}`
              : cell(a.title);
          return [cell(String(i + 1), {}, 'center'), taskCell, cell(orBlank(a.owner, CELL_DOTS)), cell(orBlank(a.due, CELL_DOTS))];
        }),
      ];
      out.push(table(widths, rows, { borders: true, header: true }));
    }

    const bilingualHint = sameLang ? c.signHint : `(${c.signHint.slice(1, -1)} / ${c2.signHint.slice(1, -1)})`;
    const sign = (title: string) =>
      [text(title, { bold: true }, { align: 'center', before: 360, keepNext: true }), text(bilingualHint, { italic: true }, { align: 'center', after: 1600 })].join('');
    out.push(
      table(
        [Math.floor(CONTENT_WIDTH / 2), CONTENT_WIDTH - Math.floor(CONTENT_WIDTH / 2)],
        [[sign(both(c.signRecorder, c2.signRecorder)), sign(both(c.signChair, c2.signChair))]],
        { borders: false },
      ),
    );
    out.push(paragraph(''));
    return wordDocument(out.join(''));
  }

  out.push(text(c.heading, { bold: true, size: 30 }, { align: 'center', before: 120, after: 40 }));
  out.push(text(c.subject(doc.title), { bold: true }, { align: 'center', after: 200 }));
  out.push(labelled(c.timeLabel, clock));
  out.push(labelled(c.placeLabel, place));
  out.push(text(c.attendeesLabel, { bold: true }, { keepNext: true }));
  doc.attendees.forEach((name, i) => out.push(bullet(i === 0 ? `${name} (${c.recorder})` : name)));
  if (doc.otherAttendees) out.push(labelled(c.otherAttendeesLabel, DOTS));

  out.push(heading(c.sectionSummary));
  if (doc.sections.length === 0) out.push(text(c.noSummary));
  for (const section of doc.sections) {
    if (section.heading !== null) out.push(text(section.heading, { bold: true }, { before: 80, keepNext: true }));
    out.push(block(section.text));
  }

  out.push(heading(c.sectionDecisions));
  if (doc.conclusions.length === 0) out.push(text(c.noDecisions));
  for (const conclusion of doc.conclusions) out.push(bullet(conclusion));

  out.push(heading(c.sectionActions));
  if (doc.actions.length === 0) {
    out.push(text(c.noActions));
  } else {
    const cell = (value: string, style: RunStyle = {}, align: 'center' | 'left' = 'left') => paragraph(run(value, style), { align, after: 40 });
    const widths = [800, CONTENT_WIDTH - 800 - 2300 - 1900, 2300, 1900];
    const rows = [
      [cell(c.colNo, { bold: true }, 'center'), cell(c.colTask, { bold: true }), cell(c.colOwner, { bold: true }), cell(c.colDue, { bold: true })],
      ...doc.actions.map((a, i) => [cell(String(i + 1), {}, 'center'), cell(a.title), cell(orBlank(a.owner, CELL_DOTS)), cell(orBlank(a.due, CELL_DOTS))]),
    ];
    out.push(table(widths, rows, { borders: true, header: true }));
  }

  // Blank on purpose: people sign on paper or with their own e-signature tool.
  const sign = (title: string) =>
    [text(title, { bold: true }, { align: 'center', before: 360, keepNext: true }), text(c.signHint, { italic: true }, { align: 'center', after: 1600 })].join('');
  out.push(table([Math.floor(CONTENT_WIDTH / 2), CONTENT_WIDTH - Math.floor(CONTENT_WIDTH / 2)], [[sign(c.signRecorder), sign(c.signChair)]], { borders: false }));
  // A table at the end of the body needs a paragraph after it.
  out.push(paragraph(''));
  return wordDocument(out.join(''));
}

/** The word/document.xml around a body: the A4 page and the margins of a Vietnamese administrative text (the transcript file uses the same). */
export function wordDocument(body: string): string {
  const section = `<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="${MARGIN.top}" w:right="${MARGIN.right}" w:bottom="${MARGIN.bottom}" w:left="${MARGIN.left}" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="${W}" xmlns:r="${R}"><w:body>${body}${section}</w:body></w:document>`;
}

const CONTENT_TYPES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`;
const ROOT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;
const DOCUMENT_RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
const stylesXml = (language: MeetingLanguage) => {
  const langTag = langOf(language) === 'en' ? 'en-US' : 'vi-VN';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="${W}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="Times New Roman" w:cs="Times New Roman"/><w:sz w:val="26"/><w:szCs w:val="26"/><w:lang w:val="${langTag}" w:eastAsia="${langTag}" w:bidi="ar-SA"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="80" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style><w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:uiPriority w:val="99"/><w:semiHidden/><w:unhideWhenUsed/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style></w:styles>`;
};

/** A .docx around a word/document.xml: the zip of its parts, [Content_Types].xml first. */
export function buildDocx(documentXmlText: string, language: MeetingLanguage = 'vi'): Uint8Array {
  const utf8 = (s: string) => new TextEncoder().encode(s);
  return zipFiles([
    { name: '[Content_Types].xml', data: utf8(CONTENT_TYPES) },
    { name: '_rels/.rels', data: utf8(ROOT_RELS) },
    { name: 'word/document.xml', data: utf8(documentXmlText) },
    { name: 'word/_rels/document.xml.rels', data: utf8(DOCUMENT_RELS) },
    { name: 'word/styles.xml', data: utf8(stylesXml(language)) },
  ]);
}

/** The .docx of the minutes. */
export const buildMinutesDocx = (doc: MinutesDoc): Uint8Array => buildDocx(documentXml(doc), langOf(doc.language));

const GRAPHEMES = new Intl.Segmenter('vi', { granularity: 'grapheme' });
// What a file name cannot hold on Windows, macOS or Linux.
const NAME_UNSAFE = /[\\/:*?"<>|]/gu;
const stem = (raw: string) =>
  cleanLine(raw)
    .replace(NAME_UNSAFE, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/gu, '');

/**
 * The file name: "Biên bản họp - <title> - <YYYY-MM-DD>.docx" (or "Meeting minutes - <title> - <YYYY-MM-DD>.docx" for English),
 * the title stripped of what a file name cannot hold on Windows, macOS or Linux (path separators, : * ? " < > |, controls, the invisible
 * characters), NFC-normalized and cut on whole characters (a letter and its combining marks stay together) so the whole name, ".docx" included,
 * fits MINUTES_DOCX_NAME_MAX UTF-16 units; a title with nothing left is named "cuộc họp" (or "meeting"). A day that is not a real "YYYY-MM-DD"
 * is left out, so it can never carry a path or stretch the name (#10945).
 */
export function minutesFilename(title: string, day: string, language: MeetingLanguage = 'vi', bilingual = false): string {
  const c = chromeOf(language);
  const prefix = bilingual ? c.bilingualPrefix : c.filenamePrefix;
  const parts = gregorianDay(day);
  const daySuffix = parts ? ` - ${parts.year}-${parts.month}-${parts.day}` : '';
  const tail = `${daySuffix}.docx`;
  // The budget is in UTF-16 units (what the answer's schema counts).
  const budget = MINUTES_DOCX_NAME_MAX - `${prefix} - `.length - tail.length;
  const cutTo = (value: string) => {
    let cut = '';
    for (const { segment } of GRAPHEMES.segment(value)) {
      if (cut.length + segment.length > budget) break;
      cut += segment;
    }
    // A cut can end on a space or a dot: trim again so the stem never ends in one.
    return cut.replace(/[.\s]+$/gu, '');
  };
  const cut = cutTo(stem(title));
  return `${prefix} - ${cut === '' ? cutTo(c.filenameFallback) : cut}${tail}`;
}
