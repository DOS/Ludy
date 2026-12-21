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

export function escapePdfLiteral(text: string): string {
  return text
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

export function neutralizePdfTags(text: string): string {
  return toPdfAsciiText(text)
    .replace(/\{(?=\{)/g, '{ ')
    .replace(/\}(?=\})/g, '} ');
}

const LINE_SPLIT_RE = /\r\n|\r|\n|\u2028|\u2029/u;

export function wrapAsciiSegment(raw: string, maxChars: number, maxLines?: number): string[] {
  const clean = neutralizePdfTags(raw);
  if (!clean) return [];
  const lineCap =
    maxLines !== undefined && Number.isFinite(maxLines) ? Math.max(0, Math.floor(maxLines)) : Number.POSITIVE_INFINITY;
  if (lineCap === 0) return [];
  if (!Number.isFinite(maxChars) || maxChars < 1) return [clean];
  const limit = Math.floor(maxChars);
  if (clean.length <= limit) return [clean];
  const words = clean.split(' ');
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    let remaining = word;
    while (remaining.length > limit) {
      if (current) {
        lines.push(current);
        current = '';
        if (lines.length >= lineCap) return lines;
      }
      lines.push(remaining.slice(0, limit));
      remaining = remaining.slice(limit);
      if (lines.length >= lineCap) return lines;
    }
    if (!remaining) continue;
    if (!current) {
      current = remaining;
    } else if (current.length + 1 + remaining.length <= limit) {
      current = `${current} ${remaining}`;
    } else {
      lines.push(current);
      if (lines.length >= lineCap) return lines;
      current = remaining;
    }
  }
  if (current && lines.length < lineCap) lines.push(current);
  return lines;
}

function wrapMultilineText(raw: string, maxChars: number, maxLines?: number): string[] {
  const cap =
    maxLines !== undefined && Number.isFinite(maxLines) ? Math.max(0, Math.floor(maxLines)) : Number.POSITIVE_INFINITY;
  if (cap === 0) return [];
  const rawLines = raw.split(LINE_SPLIT_RE);
  const out: string[] = [];
  for (const line of rawLines) {
    const remaining = Number.isFinite(cap) ? cap - out.length : undefined;
    if (remaining !== undefined && remaining <= 0) break;
    const wrapped = wrapAsciiSegment(line, maxChars, remaining);
    if (wrapped.length > 0) {
      out.push(...wrapped);
    }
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

function safeVnMoment(iso: string | null | undefined): VnMoment | null {
  return parseVnMoment(iso);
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
const TRUNCATION_RESERVE_Y = 36;
const TRUNCATION_NOTICE = '[Noi dung da duoc rut gon do vuot gioi han trang / Content truncated]';

export function buildMeetingMinutesFilename(meetingDateIso: string, meetingId: string): string {
  const moment = safeVnMoment(meetingDateIso);
  const rawDate = moment ? `${moment.year}-${moment.month}-${moment.day}` : '';
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : 'undated';
  const suffix = String(meetingId ?? '').replace(/[^A-Za-z0-9]/g, '').slice(0, 8) || 'mtg';
  return `bien-ban-cuoc-hop-${safeDate}-${suffix}.pdf`;
}

export function buildMeetingMinutesPdfBytes(input: MeetingMinutesPdfInput): Uint8Array {
  const pages: PdfTextDraw[][] = [[]];
  let currentPage = pages[0]!;
  let y = PAGE_TOP_Y;
  let contentTruncated = false;

  const startNewPage = () => {
    currentPage = [];
    pages.push(currentPage);
    y = PAGE_TOP_Y;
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

  const addLine = (
    text: string,
    opts: { x?: number; size?: number; bold?: boolean; gapAfter?: number; maxChars?: number } = {},
  ) => {
    if (contentTruncated) return;
    const x = opts.x ?? 52;
    const size = opts.size ?? 10;
    const maxChars = opts.maxChars ?? 84;
    const lineBudget = remainingContentLines(size);
    const wrapped = wrapMultilineText(text, maxChars, lineBudget + 1);
    if (wrapped.length === 0) {
      const threshold =
        pages.length >= MAX_CONTENT_PAGES ? PAGE_BOTTOM_Y + TRUNCATION_RESERVE_Y + size : PAGE_BOTTOM_Y + size;
      if (y < threshold) {
        if (pages.length >= MAX_CONTENT_PAGES) return;
        startNewPage();
      }
      currentPage.push({ x, y, size, ...(opts.bold ? { bold: true } : {}), text: '' });
      y -= size + 4;
      if (opts.gapAfter) {
        y -= opts.gapAfter;
      }
      return;
    }
    for (const segment of wrapped) {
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
      y -= opts.gapAfter;
    }
  };

  const companyHeader = (neutralizePdfTags(input.companyName) || 'TO CHUC / WORKSPACE').toUpperCase();
  addLine(companyHeader, { size: 10.5, bold: true, gapAfter: 8 });
  addLine('BIEN BAN CUOC HOP / MEETING MINUTES', { x: 162, size: 14, bold: true, gapAfter: 4 });
  const safeTitle = neutralizePdfTags(input.title) || 'Cuoc hop';
  addLine(`V/v: ${safeTitle}`, { size: 11, bold: true, gapAfter: 10 });

  const from = safeVnMoment(input.startedAt) ?? safeVnMoment(input.createdAt);
  const to = safeVnMoment(input.endedAt);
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

  const placeText = neutralizePdfTags(input.place ?? '') || '........................';
  addLine(`Dia diem / Place: ${placeText}`, { gapAfter: 4 });

  const safeRecorderName = neutralizePdfTags(input.recorderName) || 'Nguoi ghi bien ban';
  addLine('Thanh phan tham du / Attendees:', { bold: true });
  const seenAttendees = new Set<string>();
  let renderedAttendeeCount = 0;
  for (const rawAttendee of input.attendees) {
    if (contentTruncated) break;
    const ascii = neutralizePdfTags(rawAttendee);
    if (!ascii) continue;
    const key = rawAttendee.trim().normalize('NFC').replace(/\s+/g, ' ').toLowerCase();
    if (seenAttendees.has(key)) continue;
    seenAttendees.add(key);
    const suffix = renderedAttendeeCount === 0 ? ' (Nguoi ghi bien ban / Minute taker)' : '';
    addLine(`- ${ascii}${suffix}`, { x: 64, maxChars: 80 });
    renderedAttendeeCount += 1;
  }
  if (renderedAttendeeCount === 0 && !contentTruncated) {
    addLine(`- ${safeRecorderName} (Nguoi ghi bien ban / Minute taker)`, { x: 64, maxChars: 80 });
  }
  if (!contentTruncated) y -= 6;

  addLine('I. NOI DUNG CUOC HOP (MEETING SUMMARY)', { size: 11, bold: true, gapAfter: 2 });
  if (!contentTruncated) {
    let renderedSectionCount = 0;
    let renderedTitleCount = 0;
    for (const section of input.sections) {
      if (contentTruncated) break;
      const safeSectionTitle = section.title ? neutralizePdfTags(section.title) : '';
      const hasSectionText = /[\x21-\x7e₫Đđ]/.test(section.text) || neutralizePdfTags(section.text) !== '';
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
        addLine(section.text, { gapAfter: 4 });
      }
    }
    if (renderedSectionCount === 0 && !contentTruncated) {
      addLine('Chua co noi dung tom tat duoc chia se.');
    }
  }
  if (!contentTruncated) y -= 4;

  addLine('II. KET LUAN VA QUYET DINH (CONCLUSIONS & DECISIONS)', { size: 11, bold: true, gapAfter: 2 });
  let renderedConclusionCount = 0;
  if (!contentTruncated) {
    for (const conclusion of input.conclusions) {
      if (contentTruncated) break;
      const nonEmptyLines = conclusion
        .split(LINE_SPLIT_RE)
        .map((line) => line.trim())
        .filter((line) => neutralizePdfTags(line) !== '');
      if (nonEmptyLines.length === 0) continue;
      addLine(`- ${nonEmptyLines.join('\n')}`, { x: 64, maxChars: 80 });
      renderedConclusionCount += 1;
    }
    if (renderedConclusionCount === 0 && !contentTruncated) {
      addLine('Chua co ket luan duoc ghi.');
    }
  }
  if (!contentTruncated) y -= 6;

  addLine('III. CONG VIEC CAN THUC HIEN (ACTION ITEMS)', { size: 11, bold: true, gapAfter: 2 });
  if (!contentTruncated) {
    if (input.actions.length === 0) {
      addLine('Khong co cong viec nao duoc giao.');
    } else {
      for (let index = 0; index < input.actions.length; index += 1) {
        if (contentTruncated) break;
        const action = input.actions[index]!;
        const actionTitle = neutralizePdfTags(action.title) || 'Cong viec';
        const ownerPart = neutralizePdfTags(action.owner ?? '') || '........';
        const duePart = neutralizePdfTags(action.due ?? '') || '........';
        addLine(`${index + 1}. ${actionTitle} [Phu trach: ${ownerPart} | Han: ${duePart}]`, {
          x: 64,
          maxChars: 80,
        });
      }
    }
  }

  if (contentTruncated) {
    const noticeSize = 9;
    if (y < PAGE_BOTTOM_Y + noticeSize) {
      startNewPage();
    }
    currentPage.push({ x: 52, y, size: noticeSize, bold: true, text: TRUNCATION_NOTICE });
    y -= noticeSize + 4;
  }
  y -= 10;

  const effectiveSigners: MeetingMinutesPdfSigner[] =
    input.signers && input.signers.length > 0
      ? input.signers.slice(0, SIGN_MAX_TAG_ROLES)
      : [
          { name: safeRecorderName, roleLabel: 'NGUOI GHI BIEN BAN' },
          { name: '', roleLabel: 'CHU TRI CUOC HOP' },
        ];

  const formatRoleLines = (roleLabel: string): string[] => {
    const safeRole = (neutralizePdfTags(roleLabel) || 'NGUOI KY').toUpperCase();
    return clampWrappedLines(
      wrapAsciiSegment(safeRole, SIGNATURE_COLUMN_MAX_CHARS, SIGNATURE_MAX_ROLE_LINES + 1),
      SIGNATURE_MAX_ROLE_LINES,
      SIGNATURE_COLUMN_MAX_CHARS,
    );
  };

  const formatNameLines = (name: string): string[] => {
    const safeName = neutralizePdfTags(name);
    if (!safeName) return [];
    return clampWrappedLines(
      wrapAsciiSegment(safeName, SIGNATURE_COLUMN_MAX_CHARS, SIGNATURE_MAX_NAME_LINES + 1),
      SIGNATURE_MAX_NAME_LINES,
      SIGNATURE_COLUMN_MAX_CHARS,
    );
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
