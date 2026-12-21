// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for apps/app/src/lib/meeting-minutes-pdf.ts (#10440):
//   - eSign {{signature, rN}} tag injection neutralization (combining marks, triple/quad braces, invisible chars)
//   - Malformed ISO timestamp RangeError guards and cross-midnight Vietnam calendar date formatting
//   - Attendee blank filtering + NFC/case-fold deduplication, post-ASCII fallbacks, wrapAsciiSegment bounds, Unicode line splits
//   - Signature block negative-Y overflow prevention, field clamping, and SIGN_MAX_TAG_ROLES cap
//   - PDF literal control-byte / non-ASCII sanitization and MAX_CONTENT_PAGES cap with valid xref offsets
import { describe, expect, it } from 'vitest';
import { SIGN_MAX_TAG_ROLES } from '@ludy/kernel-contract';
import {
  MAX_CONTENT_PAGES,
  buildMeetingMinutesFilename,
  buildMeetingMinutesPdfBytes,
  escapePdfLiteral,
  neutralizePdfTags,
  wrapAsciiSegment,
  type MeetingMinutesPdfInput,
} from '../src/lib/meeting-minutes-pdf.ts';

const MEETING_ID = '01900000-0000-7000-8000-000000000111';
const PAGE_BOTTOM_Y = 62;
const PAGE_TOP_Y = 790;

function makeBaseInput(overrides: Partial<MeetingMinutesPdfInput> = {}): MeetingMinutesPdfInput {
  return {
    companyName: 'Công ty TNHH Công nghệ Ludy',
    title: 'Họp chốt nghiệm thu giai đoạn 1',
    startedAt: '2026-11-19T07:00:00.000Z',
    createdAt: '2026-11-19T06:58:00.000Z',
    endedAt: '2026-11-19T08:15:00.000Z',
    place: 'Phòng họp tầng 5, Quận 1',
    recorderName: 'Đặng Quốc Bảo',
    attendees: ['Đặng Quốc Bảo', 'Nguyễn Minh Ánh'],
    sections: [{ title: 'Tiến độ', text: 'Hoàn thành đúng kế hoạch.' }],
    conclusions: ['Thống nhất nghiệm thu'],
    actions: [{ title: 'Gửi biên bản', owner: 'Nguyễn Minh Ánh', due: '25/11/2026' }],
    signers: [
      { name: 'Đặng Quốc Bảo', roleLabel: 'Người ghi biên bản' },
      { name: 'Nguyễn Minh Ánh', roleLabel: 'Người tham dự' },
    ],
    ...overrides,
  };
}

function unescapePdfLiteral(raw: string): string {
  return raw.replace(/\\([\\()])/g, '$1');
}

function inspectPdf(bytes: Uint8Array): {
  text: string;
  pageCount: number;
  yCoords: number[];
  drawnLiterals: string[];
} {
  const text = new TextDecoder('latin1').decode(bytes);
  expect(text.startsWith('%PDF-1.4\n')).toBe(true);
  expect(text.endsWith('%%EOF\n')).toBe(true);
  expect(text).toContain('/MediaBox [0 0 595 842]');

  const startxrefMatch = /startxref\n(\d+)\n%%EOF\n$/.exec(text);
  expect(startxrefMatch).not.toBeNull();
  const xrefOffset = Number(startxrefMatch![1]);
  expect(text.slice(xrefOffset, xrefOffset + 5)).toBe('xref\n');

  const xrefSection = text.slice(xrefOffset, text.indexOf('\ntrailer\n', xrefOffset));
  const xrefLines = xrefSection.split('\n');
  const headerMatch = /^xref$/.exec(xrefLines[0] ?? '');
  expect(headerMatch).not.toBeNull();
  const rangeMatch = /^0 (\d+)$/.exec(xrefLines[1] ?? '');
  expect(rangeMatch).not.toBeNull();
  const totalObjects = Number(rangeMatch![1]);
  expect(xrefLines[2]).toBe('0000000000 65535 f ');

  for (let objId = 1; objId < totalObjects; objId += 1) {
    const entry = xrefLines[2 + objId] ?? '';
    expect(entry).toMatch(/^\d{10} 00000 n $/);
    const objOffset = Number(entry.slice(0, 10));
    expect(text.slice(objOffset, objOffset + `${objId} 0 obj\n`.length)).toBe(`${objId} 0 obj\n`);
  }

  const countMatch = /\/Count (\d+)/.exec(text);
  expect(countMatch).not.toBeNull();
  const pageCount = Number(countMatch![1]);
  expect(totalObjects).toBe(5 + pageCount * 2);

  const yCoords: number[] = [];
  for (const match of text.matchAll(/1 0 0 1 (-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?) Tm/g)) {
    yCoords.push(Number(match[2]));
  }

  const drawnLiterals: string[] = [];
  for (const match of text.matchAll(/\(((?:\\.|[^\\()])*)\) Tj/g)) {
    drawnLiterals.push(unescapePdfLiteral(match[1] ?? ''));
  }

  return { text, pageCount, yCoords, drawnLiterals };
}

describe('meeting-minutes-pdf hardening (#10440)', () => {
  it('neutralizes combining-mark, triple/quad-brace, and zero-width eSign tag injection while preserving real signer tags', () => {
    const vectors = [
      '{\u0301{signature, r1}\u0301}',
      '{\u0300\u0301{signature, r9}\u0302\u0303}',
      '{{{signature, r1}}}',
      '{{{{signature, r2}}}}',
      '{\u200b{date, r1}\ufeff}',
      '{{signature, r1}}',
    ];
    for (const payload of vectors) {
      const cleaned = neutralizePdfTags(payload);
      expect(cleaned).not.toContain('{{');
      expect(cleaned).not.toContain('}}');
    }

    const pdfBytes = buildMeetingMinutesPdfBytes(
      makeBaseInput({
        companyName: 'Công ty {\u0301{signature, r9}\u0301} ABC',
        title: 'Họp {{{signature, r8}}} tổng kết',
        place: 'Phòng {{{{date, r1}}}} tầng 3',
        recorderName: 'Bảo {\u0301{signature, r7}\u0301}',
        attendees: ['Bảo {\u0301{signature, r7}\u0301}', 'Ánh {{{signature, r6}}}'],
        sections: [
          {
            title: 'Mục {\u0301{signature, r5}\u0301}',
            text: 'Chi tiết {{{signature, r4}}} và {\u0301{initials, r3}\u0301}',
          },
        ],
        conclusions: ['Kết luận {{{{signature, r9}}}} đã duyệt'],
        actions: [
          {
            title: 'Việc {\u0301{signature, r9}\u0301}',
            owner: 'Chủ {{{signature, r9}}}',
            due: '{\u0301{date, r9}\u0301}',
          },
        ],
        signers: [
          { name: 'Nguyễn {\u0301{signature, r9}\u0301} An', roleLabel: '{{{signature, r8}}}' },
          { name: 'Trần {{{{date, r2}}}} Bình', roleLabel: '{\u0301{signature, r7}\u0301}' },
        ],
      }),
    );

    const { drawnLiterals } = inspectPdf(pdfBytes);
    const literalsWithDoubleBraces = drawnLiterals.filter((line) => line.includes('{{') || line.includes('}}'));
    expect(literalsWithDoubleBraces).toEqual(['{{signature, r1}}', '{{signature, r2}}']);
  });

  it('guards invalid ISO timestamps against RangeError and formats cross-midnight Vietnam dates accurately', () => {
    expect(buildMeetingMinutesFilename('2026-11-19T07:30:00.000Z', MEETING_ID)).toBe(
      'bien-ban-cuoc-hop-2026-11-19-01900000.pdf',
    );
    expect(buildMeetingMinutesFilename('not-a-date', MEETING_ID)).toBe('bien-ban-cuoc-hop-undated-01900000.pdf');
    expect(buildMeetingMinutesFilename('', '!!!')).toBe('bien-ban-cuoc-hop-undated-mtg.pdf');

    // Invalid startedAt falls back cleanly to valid createdAt.
    const fallbackStart = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          startedAt: 'corrupt-start-date',
          createdAt: '2026-11-19T07:00:00.000Z',
          endedAt: '2026-11-19T08:15:00.000Z',
        }),
      ),
    );
    expect(fallbackStart.text).toContain('Thoi gian / Time: Tu 14:00 den 15:15, ngay 19/11/2026');

    // Corrupt startedAt + createdAt + endedAt never throw and render a clean placeholder.
    const allInvalid = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          startedAt: 'bad-start',
          createdAt: 'bad-created',
          endedAt: 'bad-end',
        }),
      ),
    );
    expect(allInvalid.text).toContain('Thoi gian / Time: ........................');

    // Valid startedAt with corrupt endedAt omits the invalid end time without throwing.
    const invalidEnd = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          startedAt: '2026-11-19T07:00:00.000Z',
          endedAt: '2026-99-99T99:99:99Z',
        }),
      ),
    );
    expect(invalidEnd.text).toContain('Thoi gian / Time: Tu 14:00, ngay 19/11/2026');

    // Corrupt start + created with valid endedAt still formats cleanly.
    const endOnly = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          startedAt: 'invalid',
          createdAt: 'invalid',
          endedAt: '2026-11-19T08:15:00.000Z',
        }),
      ),
    );
    expect(endOnly.text).toContain('Thoi gian / Time: Den 15:15, ngay 19/11/2026');

    // Cross-midnight in Vietnam (UTC+7): 23:30 on 19/11/2026 -> 00:45 on 20/11/2026 includes end date.
    const crossMidnight = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          startedAt: '2026-11-19T16:30:00.000Z',
          createdAt: '2026-11-19T16:25:00.000Z',
          endedAt: '2026-11-19T17:45:00.000Z',
        }),
      ),
    );
    expect(crossMidnight.text).toContain('Thoi gian / Time: Tu 23:30, ngay 19/11/2026 den 00:45, ngay 20/11/2026');
  });

  it('deduplicates attendees by NFC/case-fold, applies post-ASCII fallbacks, guards wrapAsciiSegment, and splits Unicode newlines', () => {
    // wrapAsciiSegment must never infinite-loop on invalid or non-finite maxChars.
    expect(wrapAsciiSegment('Hello world', 0)).toEqual(['Hello world']);
    expect(wrapAsciiSegment('Hello world', -5)).toEqual(['Hello world']);
    expect(wrapAsciiSegment('Hello world', 0.5)).toEqual(['Hello world']);
    expect(wrapAsciiSegment('Hello world', Number.NaN)).toEqual(['Hello world']);
    expect(wrapAsciiSegment('Hello world', Number.POSITIVE_INFINITY)).toEqual(['Hello world']);
    expect(wrapAsciiSegment('Hello world', Number.NEGATIVE_INFINITY)).toEqual(['Hello world']);

    // Blank/emoji filtering + NFC & case-fold attendee dedupe.
    const deduped = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          attendees: [
            '',
            '   ',
            '🎉✨',
            'Nguyễn Minh Ánh',
            'Nguy\u00ea\u0303n Minh A\u0301nh',
            '  nguyễn   minh  ánh  ',
            'Trần Gia Huy',
            'TRẦN GIA HUY',
          ],
          sections: [
            {
              title: 'Unicode breaks',
              text: 'LineA\r\nLineB\rLineC\nLineD\u2028LineE\u2029LineF',
            },
          ],
        }),
      ),
    );
    const attendeeDraws = deduped.drawnLiterals.filter((line) => line.startsWith('- Nguyen Minh Anh') || line.startsWith('- Tran Gia Huy'));
    expect(attendeeDraws).toEqual([
      '- Nguyen Minh Anh (Nguoi ghi bien ban / Minute taker)',
      '- Tran Gia Huy',
    ]);
    expect(deduped.drawnLiterals).toContain('LineA');
    expect(deduped.drawnLiterals).toContain('LineB');
    expect(deduped.drawnLiterals).toContain('LineC');
    expect(deduped.drawnLiterals).toContain('LineD');
    expect(deduped.drawnLiterals).toContain('LineE');
    expect(deduped.drawnLiterals).toContain('LineF');

    // Emoji-only and whitespace-only headers/labels fall back cleanly after ASCII conversion.
    const emojiFallbacks = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          companyName: '🏢✨',
          title: '🎯🔥',
          place: '📍',
          recorderName: '📝',
          attendees: ['   ', '🎉'],
          sections: [{ title: '📌', text: 'Noi dung hop.' }],
          conclusions: ['  ', '🎉'],
          actions: [{ title: '🔥', owner: '👤', due: '📅' }],
          signers: [{ name: '😎', roleLabel: '✍️' }],
        }),
      ),
    );
    expect(emojiFallbacks.drawnLiterals).toContain('TO CHUC / WORKSPACE');
    expect(emojiFallbacks.drawnLiterals).toContain('V/v: Cuoc hop');
    expect(emojiFallbacks.drawnLiterals).toContain('Dia diem / Place: ........................');
    expect(emojiFallbacks.drawnLiterals).toContain('- Nguoi ghi bien ban (Nguoi ghi bien ban / Minute taker)');
    expect(emojiFallbacks.drawnLiterals).toContain('Chua co ket luan duoc ghi.');
    expect(emojiFallbacks.drawnLiterals).toContain('1. Cong viec [Phu trach: ........ | Han: ........]');
    expect(emojiFallbacks.drawnLiterals).toContain('NGUOI KY');
    expect(emojiFallbacks.drawnLiterals).toContain('{{signature, r1}}');
  });

  it('bounds long signer roleLabel/name lines so signature blocks stay within A4 Y-bounds and caps at SIGN_MAX_TAG_ROLES', () => {
    const longSignersPdf = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          signers: [
            {
              name: 'Nguyen Hoang Minh Anh Quan Ly Du An Chuyen Nghiep '.repeat(30),
              roleLabel: 'Giam Doc Dieu Hanh Ki Chuc Danh Dai Dien Theo Phap Luat '.repeat(30),
            },
            {
              name: 'Tran Gia Huy '.repeat(40),
              roleLabel: 'Chu Tri Cuoc Hop Dai Dien Khach Hang '.repeat(40),
            },
          ],
        }),
      ),
    );

    expect(longSignersPdf.yCoords.length).toBeGreaterThan(0);
    for (const y of longSignersPdf.yCoords) {
      expect(y).toBeGreaterThanOrEqual(PAGE_BOTTOM_Y);
      expect(y).toBeLessThanOrEqual(PAGE_TOP_Y);
    }
    expect(longSignersPdf.drawnLiterals).toContain('{{signature, r1}}');
    expect(longSignersPdf.drawnLiterals).toContain('{{signature, r2}}');
    expect(longSignersPdf.drawnLiterals.some((line) => line.endsWith('...'))).toBe(true);

    // Signer count above SIGN_MAX_TAG_ROLES is capped cleanly with all Y coordinates in bounds.
    const manySignersPdf = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          signers: Array.from({ length: SIGN_MAX_TAG_ROLES + 10 }, (_, idx) => ({
            name: `Nguoi ky so ${idx + 1}`,
            roleLabel: `Vai tro ${idx + 1}`,
          })),
        }),
      ),
    );
    expect(manySignersPdf.drawnLiterals).toContain('{{signature, r1}}');
    expect(manySignersPdf.drawnLiterals).toContain(`{{signature, r${SIGN_MAX_TAG_ROLES}}}`);
    expect(manySignersPdf.drawnLiterals).not.toContain(`{{signature, r${SIGN_MAX_TAG_ROLES + 1}}}`);
    for (const y of manySignersPdf.yCoords) {
      expect(y).toBeGreaterThanOrEqual(PAGE_BOTTOM_Y);
      expect(y).toBeLessThanOrEqual(PAGE_TOP_Y);
    }
  });

  it('strips control/non-ASCII bytes in escapePdfLiteral and caps oversized payloads at MAX_CONTENT_PAGES with valid xref', () => {
    const escaped = escapePdfLiteral('a\u0000b\u0007c\nd\re\u001ff\u007fg(h)i\\j{\u0000{k}}é🎉');
    expect(escaped).not.toMatch(/[^\x20-\x7e]/);
    expect(escaped).toContain('\\(h\\)i\\\\j');
    expect(escaped).toContain('{ {k}}');

    const hugePdf = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          sections: Array.from({ length: 300 }, (_, idx) => ({
            title: `Hang muc thao luan chi tiet so ${idx + 1}`,
            text: `Noi dung thao luan rat dai cho muc ${idx + 1} voi nhieu chi tiet nghiep vu va van hanh doanh nghiep nho tai Viet Nam. `.repeat(
              10,
            ),
          })),
          conclusions: Array.from({ length: 40 }, (_, idx) => `Ket luan so ${idx + 1}`),
          actions: Array.from({ length: 40 }, (_, idx) => ({
            title: `Cong viec so ${idx + 1}`,
            owner: 'Nguyen Minh Anh',
            due: '30/11/2026',
          })),
          signers: [
            { name: 'Dang Quoc Bao', roleLabel: 'Nguoi ghi bien ban' },
            { name: 'Nguyen Minh Anh', roleLabel: 'Chu tri cuoc hop' },
          ],
        }),
      ),
    );

    expect(hugePdf.pageCount).toBeGreaterThan(2);
    expect(hugePdf.pageCount).toBeLessThanOrEqual(MAX_CONTENT_PAGES + 2);
    expect(hugePdf.drawnLiterals).toContain('[Noi dung da duoc rut gon do vuot gioi han trang / Content truncated]');
    expect(hugePdf.drawnLiterals).toContain('{{signature, r1}}');
    expect(hugePdf.drawnLiterals).toContain('{{signature, r2}}');
    for (const y of hugePdf.yCoords) {
      expect(y).toBeGreaterThanOrEqual(PAGE_BOTTOM_Y);
      expect(y).toBeLessThanOrEqual(PAGE_TOP_Y);
    }
  });

  it('rejects impossible Gregorian / non-ISO dates without leaking placeholder tokens and falls back on blank/emoji-only sections (#11053)', () => {
    expect(buildMeetingMinutesFilename('2026-02-31T07:00:00.000Z', MEETING_ID)).toBe(
      'bien-ban-cuoc-hop-undated-01900000.pdf',
    );
    expect(buildMeetingMinutesFilename('Nov 19, 2026', MEETING_ID)).toBe(
      'bien-ban-cuoc-hop-undated-01900000.pdf',
    );

    // Impossible Gregorian startedAt (V8 rolls Feb 31 to Mar 3) falls back to valid createdAt instead of leaking '--:--'.
    const rolledOverStart = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          startedAt: '2026-02-31T07:00:00.000Z',
          createdAt: '2026-11-19T07:00:00.000Z',
          endedAt: '2026-11-19T08:15:00.000Z',
        }),
      ),
    );
    expect(rolledOverStart.text).toContain('Thoi gian / Time: Tu 14:00 den 15:15, ngay 19/11/2026');
    expect(rolledOverStart.text).not.toContain('--:--');

    // Non-ISO startedAt + impossible Gregorian createdAt + impossible endedAt fall back cleanly to dotted placeholder.
    const allImpossibleDates = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          startedAt: 'Nov 19, 2026',
          createdAt: '2026-02-29T07:00:00.000Z',
          endedAt: '2026-04-31T08:00:00.000Z',
        }),
      ),
    );
    expect(allImpossibleDates.text).toContain('Thoi gian / Time: ........................');
    expect(allImpossibleDates.text).not.toContain('--:--');
    expect(allImpossibleDates.text).not.toContain('--/--/----');

    // Valid startedAt with impossible Gregorian endedAt omits the end time instead of rendering '--:--'.
    const impossibleEnd = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          startedAt: '2026-11-19T07:00:00.000Z',
          endedAt: '2026-02-31T08:00:00.000Z',
        }),
      ),
    );
    expect(impossibleEnd.text).toContain('Thoi gian / Time: Tu 14:00, ngay 19/11/2026');
    expect(impossibleEnd.text).not.toContain('--:--');

    // Valid leap-year date and explicit +07:00 offset continue to format accurately.
    const leapYearOffset = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          startedAt: '2024-02-29T14:00:00+07:00',
          createdAt: '2024-02-29T13:55:00+07:00',
          endedAt: '2024-02-29T15:30:00+07:00',
        }),
      ),
    );
    expect(leapYearOffset.text).toContain('Thoi gian / Time: Tu 14:00 den 15:30, ngay 29/02/2024');

    // All-blank and emoji-only sections fall back to the empty-summary message with zero blank text draws.
    const allBlankSections = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          sections: [
            { title: '📌', text: '   ' },
            { title: null, text: '🎉✨\n\u2028\t' },
          ],
        }),
      ),
    );
    expect(allBlankSections.drawnLiterals).toContain('Chua co noi dung tom tat duoc chia se.');
    expect(allBlankSections.drawnLiterals).not.toContain('');

    // Leading blank/emoji-only and untitled sections keep visible numbered headings contiguous from 1 without empty draws.
    const mixedSections = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          sections: [
            { title: '📌', text: '   ' },
            { title: '📌', text: 'Mo dau chung.' },
            { title: 'Tiến độ', text: 'Hoàn thành đúng hạn.' },
            { title: 'Chỉ có tiêu đề', text: '🎉' },
          ],
        }),
      ),
    );
    expect(mixedSections.drawnLiterals).toContain('Mo dau chung.');
    expect(mixedSections.drawnLiterals).toContain('1. Tien do');
    expect(mixedSections.drawnLiterals).toContain('Hoan thanh dung han.');
    expect(mixedSections.drawnLiterals).toContain('2. Chi co tieu de');
    expect(mixedSections.drawnLiterals).not.toContain('');
  });
});
