// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic client-side A4 Meeting Minutes PDF 1.4 builder for Ludy Notes -> Ludy eSign handoff (#3811, Slice 3a).
// Produces a clean multi-page A4 PDF from SHARED meeting minutes only using built-in Type1 Helvetica (WinAnsi)
// with zero external parser or PDF libraries. Embeds deterministic {{signature, r1}}..{{signature, rN}} tags
// so crove-extract detects signature boxes automatically with 100% AI-off parity.
import { SIGN_MAX_TAG_ROLES } from '@ludy/kernel-contract';
import { toPdfAsciiText } from './hr-contract-pdf.ts';
import { parseVnMoment, type VnMoment } from './minutes.ts';

export interface MeetingMinutesPdfSection {
  title?: string | null;
  text: string;
}

export interface MeetingMinutesPdfAction {
  title: string;
  owner?: string | null;
  due?: string | null;
}

export interface MeetingMinutesPdfSigner {
  name: string;
  roleLabel: string;
}

export interface MeetingMinutesPdfInput {
  companyName: string;
  title: string;
  startedAt?: string | null;
  createdAt: string;
  endedAt?: string | null;
  place?: string | null;
  recorderName: string;
  attendees: readonly string[];
  sections: readonly MeetingMinutesPdfSection[];
  conclusions: readonly string[];
  actions: readonly MeetingMinutesPdfAction[];
  signers?: readonly MeetingMinutesPdfSigner[];
}

const INLINE_BREAK_RE = /\r\n?|\u0085|\u2028|\u2029/g;
// Strip C0/C1 control chars, Unicode format/bidi/tag chars (\p{Cf}), lone surrogates (\p{Cs}), and invisible fillers.
const INVISIBLE_AND_CONTROL_RE = /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u180B-\u180E\u2800\u3164\uFFA0]/gu;
const WRAP_CHUNK_SIZE = 4096;

function asSafeString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeInlineText(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  return value
    .replace(INLINE_BREAK_RE, ' ')
    .replace(/[\n\t\v\f]/g, ' ')
    .replace(INVISIBLE_AND_CONTROL_RE, '')
    .replace(/\s+/gu, ' ')
    .normalize('NFC')
    .trim();
}

export function escapePdfLiteral(text: string): string {
  if (typeof text !== 'string' || text === '') return '';
  return text
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

export function neutralizePdfTags(text: string): string {
  if (typeof text !== 'string' || text === '') return '';
  return toPdfAsciiText(text)
    .replace(/\{(?=\{)/g, '{ ')
    .replace(/\}(?=\})/g, '} ');
}

function hasRenderablePdfText(value: unknown): boolean {
  if (typeof value !== 'string' || value === '') return false;
  for (let i = 0; i < value.length; i += WRAP_CHUNK_SIZE) {
    const chunk = value.slice(i, i + WRAP_CHUNK_SIZE);
    if (chunk.trim() !== '' && neutralizePdfTags(chunk) !== '') return true;
  }
  return false;
}

function pushWrappedWord(
  word: string,
  limit: number,
  lineCap: number,
  lines: string[],
  state: { current: string },
): boolean {
  let remaining = word;
  while (remaining.length > limit) {
    if (state.current) {
      lines.push(state.current);
      state.current = '';
      if (lines.length >= lineCap) return true;
    }
    lines.push(remaining.slice(0, limit));
    remaining = remaining.slice(limit);
    if (lines.length >= lineCap) return true;
  }
  if (!remaining) return false;
  if (!state.current) {
    state.current = remaining;
  } else if (state.current.length + 1 + remaining.length <= limit) {
    state.current = `${state.current} ${remaining}`;
  } else {
    lines.push(state.current);
    if (lines.length >= lineCap) {
      state.current = '';
      return true;
    }
    state.current = remaining;
  }
  return false;
}

function wrapAsciiSegmentInternal(
  raw: string,
  maxChars: number,
  maxLines: number | undefined,
  leadingPrefix: string,
): string[] {
  if (typeof raw !== 'string' || raw === '') return [];
  const lineCap =
    typeof maxLines === 'number' && Number.isFinite(maxLines)
      ? Math.max(0, Math.floor(maxLines))
      : Number.POSITIVE_INFINITY;
  if (lineCap === 0) return [];
  if (typeof maxChars !== 'number' || !Number.isFinite(maxChars) || maxChars < 1) {
    const clean = neutralizePdfTags(raw);
    if (!clean) return [];
    return [leadingPrefix ? `${leadingPrefix} ${clean}` : clean];
  }
  const limit = Math.floor(maxChars);

  if (raw.length <= WRAP_CHUNK_SIZE || !Number.isFinite(lineCap)) {
    const clean = neutralizePdfTags(raw);
    if (!clean) return [];
    const text = leadingPrefix ? `${leadingPrefix} ${clean}` : clean;
    if (text.length <= limit) return [text];
    const words = text.split(' ');
    const lines: string[] = [];
    const state = { current: '' };
    for (const word of words) {
      if (pushWrappedWord(word, limit, lineCap, lines, state)) return lines;
    }
    if (state.current && lines.length < lineCap) lines.push(state.current);
    return lines;
  }

  const lines: string[] = [];
  const state = { current: '' };
  let prefixEmitted = leadingPrefix === '';
  const ensurePrefix = (): boolean => {
    if (prefixEmitted) return false;
    prefixEmitted = true;
    return pushWrappedWord(leadingPrefix, limit, lineCap, lines, state);
  };

  let pendingWord = '';
  let pos = 0;
  while (pos < raw.length) {
    let end = Math.min(raw.length, pos + WRAP_CHUNK_SIZE);
    if (end < raw.length) {
      const prevCode = raw.charCodeAt(end - 1);
      if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
        end += 1;
      }
      let lookahead = 0;
      while (end < raw.length && lookahead < 16) {
        const nextCode = raw.charCodeAt(end);
        if (nextCode < 0x0300 || nextCode > 0x036f) break;
        end += 1;
        lookahead += 1;
      }
    }
    const chunkRaw = raw.slice(pos, end);
    pos = end;
    const wrappedChunk = neutralizePdfTags(`x${chunkRaw}x`);
    const part = wrappedChunk.slice(1, wrappedChunk.length - 1);
    if (!part) continue;

    const startsWithSpace = part[0] === ' ';
    const endsWithSpace = part[part.length - 1] === ' ';
    const tokens = part
      .trim()
      .split(' ')
      .filter((token) => token.length > 0);

    if (tokens.length === 0) {
      if (pendingWord) {
        if (ensurePrefix()) return lines;
        if (pushWrappedWord(pendingWord, limit, lineCap, lines, state)) return lines;
        pendingWord = '';
      }
      continue;
    }

    if (pendingWord) {
      const firstToken = tokens[0]!;
      const braceJoin =
        (pendingWord.endsWith('{') && firstToken.startsWith('{')) ||
        (pendingWord.endsWith('}') && firstToken.startsWith('}'));
      if (startsWithSpace || braceJoin) {
        if (ensurePrefix()) return lines;
        if (pushWrappedWord(pendingWord, limit, lineCap, lines, state)) return lines;
        pendingWord = '';
      } else {
        tokens[0] = `${pendingWord}${firstToken}`;
        pendingWord = '';
      }
    }

    const lastCompleteIdx = endsWithSpace ? tokens.length : tokens.length - 1;
    for (let i = 0; i < lastCompleteIdx; i += 1) {
      if (ensurePrefix()) return lines;
      if (pushWrappedWord(tokens[i]!, limit, lineCap, lines, state)) return lines;
    }
    if (!endsWithSpace) {
      pendingWord = tokens[tokens.length - 1]!;
      if (pendingWord.length > limit + 1) {
        const keepTail = pendingWord.endsWith('{') || pendingWord.endsWith('}') ? 1 : 0;
        const flushLen = Math.floor((pendingWord.length - keepTail) / limit) * limit;
        if (flushLen > 0) {
          if (ensurePrefix()) return lines;
          if (state.current) {
            lines.push(state.current);
            state.current = '';
            if (lines.length >= lineCap) return lines;
          }
          for (let offset = 0; offset < flushLen; offset += limit) {
            lines.push(pendingWord.slice(offset, offset + limit));
            if (lines.length >= lineCap) return lines;
          }
          pendingWord = pendingWord.slice(flushLen);
        }
      }
    }
  }

  if (pendingWord) {
    if (ensurePrefix()) return lines;
    if (pushWrappedWord(pendingWord, limit, lineCap, lines, state)) return lines;
  }
  if (state.current && lines.length < lineCap) {
    lines.push(state.current);
  }
  return lines;
}

export function wrapAsciiSegment(raw: string, maxChars: number, maxLines?: number): string[] {
  return wrapAsciiSegmentInternal(raw, maxChars, maxLines, '');
}

function wrapMultilineText(raw: string, maxChars: number, maxLines?: number, firstLinePrefix = ''): string[] {
  if (typeof raw !== 'string' || raw === '') return [];
  const cap =
    typeof maxLines === 'number' && Number.isFinite(maxLines)
      ? Math.max(0, Math.floor(maxLines))
      : Number.POSITIVE_INFINITY;
  if (cap === 0) return [];
  const lineBreakRe = /\r\n|\r|\n|\u2028|\u2029/gu;
  const out: string[] = [];
  let start = 0;
  while (start <= raw.length) {
    if (Number.isFinite(cap) && out.length >= cap) break;
    lineBreakRe.lastIndex = start;
    const match = lineBreakRe.exec(raw);
    const end = match ? match.index : raw.length;
    if (end > start) {
      const segment = raw.slice(start, end);
      if (segment.trim() !== '') {
        const remaining = Number.isFinite(cap) ? cap - out.length : undefined;
        const prefix = out.length === 0 ? firstLinePrefix : '';
        const wrapped = wrapAsciiSegmentInternal(segment, maxChars, remaining, prefix);
        if (wrapped.length > 0) {
          out.push(...wrapped);
        }
      }
    }
    if (!match) break;
    start = match.index + match[0].length;
  }
  return out;
}

function clampWrappedLines(lines: string[], maxLines: number, maxChars: number): string[] {
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines);
  const lastIdx = kept.length - 1;
  const last = kept[lastIdx] ?? '';
  const suffix = '...';
  if (maxChars <= suffix.length) {
    kept[lastIdx] = last.slice(0, maxChars);
  } else {
    kept[lastIdx] = `${last.slice(0, maxChars - suffix.length).trimEnd()}${suffix}`;
  }
  return kept;
}

interface ParsedVnTimestamp {
  moment: VnMoment;
  ms: number;
}

function safeVnMoment(iso: unknown): VnMoment | null {
  if (typeof iso !== 'string') return null;
  return parseVnMoment(iso);
}

function parseVnTimestamp(iso: unknown): ParsedVnTimestamp | null {
  if (typeof iso !== 'string') return null;
  const moment = parseVnMoment(iso);
  if (!moment) return null;
  const ms = Date.parse(sanitizeInlineText(iso));
  if (!Number.isFinite(ms)) return null;
  return { moment, ms };
}

interface PdfTextDraw {
  x: number;
  y: number;
  size: number;
  bold?: boolean;
  text: string;
}

const PAGE_TOP_Y = 790;
const PAGE_BOTTOM_Y = 62;
const SIGNATURE_COLUMN_MAX_CHARS = 36;
const SIGNATURE_MAX_ROLE_LINES = 3;
const SIGNATURE_MAX_NAME_LINES = 3;
const LEFT_SIG_X = 68;
const RIGHT_SIG_X = 328;
export const MAX_CONTENT_PAGES = 50;
const TRUNCATION_NOTICE_SIZE = 9;
const TRUNCATION_RESERVE_Y = 40;
const TRUNCATION_NOTICE = '[Noi dung da duoc rut gon do vuot gioi han trang / Content truncated]';

export function buildMeetingMinutesFilename(meetingDateIso: string, meetingId: string): string {
  const moment = safeVnMoment(meetingDateIso);
  const rawDate = moment ? `${moment.year}-${moment.month}-${moment.day}` : '';
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : 'undated';
  const suffix = asSafeString(meetingId).replace(/[^A-Za-z0-9]/g, '').slice(0, 8) || 'mtg';
  return `bien-ban-cuoc-hop-${safeDate}-${suffix}.pdf`;
}

export function buildMeetingMinutesPdfBytes(input: MeetingMinutesPdfInput): Uint8Array {
  const rawInput: Partial<MeetingMinutesPdfInput> = isPlainRecord(input) ? input : {};
  const pages: PdfTextDraw[][] = [[]];
  let currentPage = pages[0]!;
  let y = PAGE_TOP_Y;
  let contentTruncated = false;

  const startNewPage = () => {
    currentPage = [];
    pages.push(currentPage);
    y = PAGE_TOP_Y;
  };

  const applyGap = (delta: number) => {
    if (delta <= 0) return;
    if (pages.length >= MAX_CONTENT_PAGES) {
      y = Math.max(PAGE_BOTTOM_Y + TRUNCATION_NOTICE_SIZE, y - delta);
    } else {
      y -= delta;
    }
  };

  const remainingContentLines = (size: number): number => {
    const pitch = size + 4;
    const finalThreshold = PAGE_BOTTOM_Y + TRUNCATION_RESERVE_Y + size;
    if (pages.length >= MAX_CONTENT_PAGES) {
      return y >= finalThreshold ? Math.floor((y - finalThreshold) / pitch) + 1 : 0;
    }
    const normalThreshold = PAGE_BOTTOM_Y + size;
    const onCurrent = y >= normalThreshold ? Math.floor((y - normalThreshold) / pitch) + 1 : 0;
    const fullPagesAfter = MAX_CONTENT_PAGES - pages.length;
    const perNormalPage = Math.floor((PAGE_TOP_Y - normalThreshold) / pitch) + 1;
    const onFinalPage = Math.floor((PAGE_TOP_Y - finalThreshold) / pitch) + 1;
    return onCurrent + Math.max(0, fullPagesAfter - 1) * perNormalPage + onFinalPage;
  };

  const addWrappedSegments = (
    segments: readonly string[],
    opts: { x?: number; size?: number; bold?: boolean; gapAfter?: number } = {},
  ) => {
    if (contentTruncated) return;
    const x = opts.x ?? 52;
    const size = opts.size ?? 10;
    if (segments.length === 0) {
      const threshold =
        pages.length >= MAX_CONTENT_PAGES ? PAGE_BOTTOM_Y + TRUNCATION_RESERVE_Y + size : PAGE_BOTTOM_Y + size;
      if (y < threshold) {
        if (pages.length >= MAX_CONTENT_PAGES) {
          contentTruncated = true;
          return;
        }
        startNewPage();
      }
      currentPage.push({ x, y, size, ...(opts.bold ? { bold: true } : {}), text: '' });
      y -= size + 4;
      if (opts.gapAfter) {
        applyGap(opts.gapAfter);
      }
      return;
    }
    for (const segment of segments) {
      if (pages.length >= MAX_CONTENT_PAGES) {
        if (y < PAGE_BOTTOM_Y + TRUNCATION_RESERVE_Y + size) {
          contentTruncated = true;
          return;
        }
      } else if (y < PAGE_BOTTOM_Y + size) {
        startNewPage();
      }
      currentPage.push({ x, y, size, ...(opts.bold ? { bold: true } : {}), text: segment });
      y -= size + 4;
    }
    if (opts.gapAfter) {
      applyGap(opts.gapAfter);
    }
  };

  const addLine = (
    text: string,
    opts: { x?: number; size?: number; bold?: boolean; gapAfter?: number; maxChars?: number } = {},
  ) => {
    if (contentTruncated) return;
    const size = opts.size ?? 10;
    const maxChars = opts.maxChars ?? 84;
    const lineBudget = remainingContentLines(size);
    const wrapped = wrapMultilineText(text, maxChars, lineBudget + 1);
    addWrappedSegments(wrapped, opts);
  };

  const companyHeader = (neutralizePdfTags(asSafeString(rawInput.companyName)) || 'TO CHUC / WORKSPACE').toUpperCase();
  addLine(companyHeader, { size: 10.5, bold: true, gapAfter: 8 });
  addLine('BIEN BAN CUOC HOP / MEETING MINUTES', { x: 162, size: 14, bold: true, gapAfter: 4 });
  const safeTitle = neutralizePdfTags(asSafeString(rawInput.title)) || 'Cuoc hop';
  addLine(`V/v: ${safeTitle}`, { size: 11, bold: true, gapAfter: 10 });

  const fromEntry = parseVnTimestamp(rawInput.startedAt) ?? parseVnTimestamp(rawInput.createdAt);
  const rawToEntry = parseVnTimestamp(rawInput.endedAt);
  const toEntry = rawToEntry && (!fromEntry || rawToEntry.ms >= fromEntry.ms) ? rawToEntry : null;
  const from = fromEntry?.moment ?? null;
  const to = toEntry?.moment ?? null;
  let timeText: string;
  if (from && to) {
    const sameDay = from.year === to.year && from.month === to.month && from.day === to.day;
    timeText = sameDay
      ? `Tu ${from.time} den ${to.time}, ngay ${from.day}/${from.month}/${from.year}`
      : `Tu ${from.time}, ngay ${from.day}/${from.month}/${from.year} den ${to.time}, ngay ${to.day}/${to.month}/${to.year}`;
  } else if (from) {
    timeText = `Tu ${from.time}, ngay ${from.day}/${from.month}/${from.year}`;
  } else if (to) {
    timeText = `Den ${to.time}, ngay ${to.day}/${to.month}/${to.year}`;
  } else {
    timeText = '........................';
  }
  addLine(`Thoi gian / Time: ${timeText}`);

  const placeText = neutralizePdfTags(asSafeString(rawInput.place)) || '........................';
  addLine(`Dia diem / Place: ${placeText}`, { gapAfter: 4 });

  const safeRecorderName = neutralizePdfTags(asSafeString(rawInput.recorderName)) || 'Nguoi ghi bien ban';
  addLine('Thanh phan tham du / Attendees:', { bold: true });
  const attendeesList = Array.isArray(rawInput.attendees) ? rawInput.attendees : [];
  const seenAttendees = new Set<string>();
  let renderedAttendeeCount = 0;
  for (const rawAttendee of attendeesList) {
    if (contentTruncated) break;
    if (typeof rawAttendee !== 'string') continue;
    const sanitizedAttendee = sanitizeInlineText(rawAttendee);
    if (!sanitizedAttendee) continue;
    const ascii = neutralizePdfTags(sanitizedAttendee);
    if (!ascii) continue;
    const key = sanitizedAttendee.toLowerCase();
    if (seenAttendees.has(key)) continue;
    seenAttendees.add(key);
    const suffix = renderedAttendeeCount === 0 ? ' (Nguoi ghi bien ban / Minute taker)' : '';
    addLine(`- ${ascii}${suffix}`, { x: 64, maxChars: 80 });
    renderedAttendeeCount += 1;
  }
  if (renderedAttendeeCount === 0 && !contentTruncated) {
    addLine(`- ${safeRecorderName} (Nguoi ghi bien ban / Minute taker)`, { x: 64, maxChars: 80 });
  }
  if (!contentTruncated) applyGap(6);

  addLine('I. NOI DUNG CUOC HOP (MEETING SUMMARY)', { size: 11, bold: true, gapAfter: 2 });
  const sectionsList = Array.isArray(rawInput.sections) ? rawInput.sections : [];
  if (!contentTruncated) {
    let renderedSectionCount = 0;
    let renderedTitleCount = 0;
    for (const section of sectionsList) {
      if (contentTruncated) break;
      if (!isPlainRecord(section)) continue;
      const safeSectionTitle = neutralizePdfTags(asSafeString(section.title));
      const sectionText = asSafeString(section.text);
      const hasSectionText = typeof section.text === 'string' && hasRenderablePdfText(sectionText);
      if (!safeSectionTitle && !hasSectionText) continue;
      renderedSectionCount += 1;
      if (safeSectionTitle) {
        renderedTitleCount += 1;
        addLine(`${renderedTitleCount}. ${safeSectionTitle}`, {
          bold: true,
          ...(hasSectionText ? {} : { gapAfter: 4 }),
        });
      }
      if (hasSectionText) {
        addLine(sectionText, { gapAfter: 4 });
      }
    }
    if (renderedSectionCount === 0 && !contentTruncated) {
      addLine('Chua co noi dung tom tat duoc chia se.');
    }
  }
  if (!contentTruncated) applyGap(4);

  addLine('II. KET LUAN VA QUYET DINH (CONCLUSIONS & DECISIONS)', { size: 11, bold: true, gapAfter: 2 });
  let renderedConclusionCount = 0;
  const conclusionsList = Array.isArray(rawInput.conclusions) ? rawInput.conclusions : [];
  if (!contentTruncated) {
    for (const conclusion of conclusionsList) {
      if (contentTruncated) break;
      if (typeof conclusion !== 'string' || conclusion === '') continue;
      const lineBudget = remainingContentLines(10);
      const wrappedConclusion = wrapMultilineText(conclusion, 80, lineBudget + 1, '-');
      if (wrappedConclusion.length === 0) continue;
      addWrappedSegments(wrappedConclusion, { x: 64 });
      renderedConclusionCount += 1;
    }
    if (renderedConclusionCount === 0 && !contentTruncated) {
      addLine('Chua co ket luan duoc ghi.');
    }
  }
  if (!contentTruncated) applyGap(6);

  addLine('III. CONG VIEC CAN THUC HIEN (ACTION ITEMS)', { size: 11, bold: true, gapAfter: 2 });
  const actionsList = Array.isArray(rawInput.actions) ? rawInput.actions : [];
  if (!contentTruncated) {
    let renderedActionCount = 0;
    for (const action of actionsList) {
      if (contentTruncated) break;
      if (!isPlainRecord(action)) continue;
      const rawActionTitle = sanitizeInlineText(action.title);
      const rawOwner = sanitizeInlineText(action.owner);
      const rawDue = sanitizeInlineText(action.due);
      if (!rawActionTitle && !rawOwner && !rawDue) continue;
      renderedActionCount += 1;
      const actionTitle = neutralizePdfTags(rawActionTitle) || 'Cong viec';
      const ownerPart = neutralizePdfTags(rawOwner) || '........';
      const duePart = neutralizePdfTags(rawDue) || '........';
      addLine(`${renderedActionCount}. ${actionTitle} [Phu trach: ${ownerPart} | Han: ${duePart}]`, {
        x: 64,
        maxChars: 80,
      });
    }
    if (renderedActionCount === 0 && !contentTruncated) {
      addLine('Khong co cong viec nao duoc giao.');
    }
  }

  if (contentTruncated) {
    const noticeY = Math.max(PAGE_BOTTOM_Y + TRUNCATION_NOTICE_SIZE, y);
    currentPage.push({ x: 52, y: noticeY, size: TRUNCATION_NOTICE_SIZE, bold: true, text: TRUNCATION_NOTICE });
    y = noticeY - (TRUNCATION_NOTICE_SIZE + 4);
  }
  y -= 10;

  const validSigners: MeetingMinutesPdfSigner[] = [];
  if (Array.isArray(rawInput.signers)) {
    for (const entry of rawInput.signers) {
      if (!isPlainRecord(entry)) continue;
      validSigners.push({
        name: asSafeString(entry.name),
        roleLabel: asSafeString(entry.roleLabel),
      });
      if (validSigners.length >= SIGN_MAX_TAG_ROLES) break;
    }
  }

  const effectiveSigners: MeetingMinutesPdfSigner[] =
    validSigners.length > 0
      ? validSigners
      : [
          { name: safeRecorderName, roleLabel: 'NGUOI GHI BIEN BAN' },
          { name: '', roleLabel: 'CHU TRI CUOC HOP' },
        ];

  const formatRoleLines = (roleLabel: string): string[] => {
    const wrapped = wrapAsciiSegment(roleLabel, SIGNATURE_COLUMN_MAX_CHARS, SIGNATURE_MAX_ROLE_LINES + 1).map((line) =>
      line.toUpperCase(),
    );
    if (wrapped.length === 0) return ['NGUOI KY'];
    return clampWrappedLines(wrapped, SIGNATURE_MAX_ROLE_LINES, SIGNATURE_COLUMN_MAX_CHARS);
  };

  const formatNameLines = (name: string): string[] => {
    const wrapped = wrapAsciiSegment(name, SIGNATURE_COLUMN_MAX_CHARS, SIGNATURE_MAX_NAME_LINES + 1);
    if (wrapped.length === 0) return [];
    return clampWrappedLines(wrapped, SIGNATURE_MAX_NAME_LINES, SIGNATURE_COLUMN_MAX_CHARS);
  };

  for (let i = 0; i < effectiveSigners.length; i += 2) {
    const left = effectiveSigners[i]!;
    const right = effectiveSigners[i + 1] ?? null;
    const leftRoleLines = formatRoleLines(left.roleLabel);
    const rightRoleLines = right ? formatRoleLines(right.roleLabel) : [];
    const leftNameLines = formatNameLines(left.name);
    const rightNameLines = right ? formatNameLines(right.name) : [];
    const maxRoleLines = Math.max(leftRoleLines.length, rightRoleLines.length, 1);
    const maxNameLines = Math.max(leftNameLines.length, rightNameLines.length, 1);
    const rowHeight = maxRoleLines * 13 + 74 + maxNameLines * 13;

    if (y - 6 - rowHeight < PAGE_BOTTOM_Y) {
      startNewPage();
    }
    const rowTopY = y - 6;

    const renderSigColumn = (colX: number, roleIndex: number, roleLines: string[], nameLines: string[]) => {
      const safeRoleLines = roleLines.length > 0 ? roleLines : ['NGUOI KY'];
      safeRoleLines.forEach((line, idx) => {
        currentPage.push({ x: colX, y: rowTopY - idx * 13, size: 10, bold: true, text: line });
      });
      const hintY = rowTopY - maxRoleLines * 13 - 2;
      currentPage.push({ x: colX, y: hintY, size: 8.5, text: '(Ky, ghi ro ho ten / Sign below)' });
      currentPage.push({ x: colX, y: hintY - 42, size: 9, text: `{{signature, r${roleIndex + 1}}}` });
      nameLines.forEach((line, idx) => {
        if (!line) return;
        currentPage.push({ x: colX, y: hintY - 66 - idx * 13, size: 9.5, text: line });
      });
    };

    renderSigColumn(LEFT_SIG_X, i, leftRoleLines, leftNameLines);
    if (right) {
      renderSigColumn(RIGHT_SIG_X, i + 1, rightRoleLines, rightNameLines);
    }

    y = rowTopY - rowHeight - 10;
  }

  const encoder = new TextEncoder();
  const pageObjIds = pages.map((_, idx) => 5 + idx * 2);
  const objects: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>\nendobj\n`,
    '3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n',
  ];

  pages.forEach((pageDraws, idx) => {
    const pageObjId = 5 + idx * 2;
    const streamObjId = pageObjId + 1;
    const streamLines: string[] = ['BT'];
    for (const item of pageDraws) {
      const font = item.bold ? '/F2' : '/F1';
      streamLines.push(`${font} ${item.size.toFixed(2)} Tf`);
      streamLines.push(`1 0 0 1 ${item.x.toFixed(2)} ${item.y.toFixed(2)} Tm`);
      streamLines.push(`(${escapePdfLiteral(item.text)}) Tj`);
    }
    streamLines.push('ET');
    const streamContent = `${streamLines.join('\n')}\n`;
    const streamByteLen = encoder.encode(streamContent).byteLength;

    objects.push(
      `${pageObjId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${streamObjId} 0 R >>\nendobj\n`,
    );
    objects.push(`${streamObjId} 0 obj\n<< /Length ${streamByteLen} >>\nstream\n${streamContent}endstream\nendobj\n`);
  });

  const chunks: Uint8Array[] = [];
  let offset = 0;
  const pushText = (str: string) => {
    const bytes = encoder.encode(str);
    chunks.push(bytes);
    offset += bytes.byteLength;
  };

  pushText('%PDF-1.4\n');
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(offset);
    pushText(obj);
  }

  const xrefOffset = offset;
  const xrefLines: string[] = [`xref\n0 ${objects.length + 1}`, '0000000000 65535 f '];
  for (let i = 1; i <= objects.length; i += 1) {
    const pos = String(offsets[i] ?? 0).padStart(10, '0');
    xrefLines.push(`${pos} 00000 n `);
  }
  pushText(`${xrefLines.join('\n')}\n`);
  pushText(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);

  const out = new Uint8Array(offset);
  let cursor = 0;
  for (const chunk of chunks) {
    out.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return out;
}
