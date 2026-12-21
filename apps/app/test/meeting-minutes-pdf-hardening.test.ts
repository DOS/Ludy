// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #11306 hardening of apps/app/src/lib/meeting-minutes-pdf.ts:
//   - Non-string/Symbol/object input guards across exported helpers and buildMeetingMinutesPdfBytes
//   - hasSectionText type guard and Array.isArray + plain-object filtering across all list inputs
//   - Invisible/control/BiDi/lone-surrogate/filler stripping in attendee deduplication
//   - Reversed endedAt < startedAt timestamp omission
//   - Bounded multi-megabyte and 100k-line conclusion wrapping + strict MAX_CONTENT_PAGES cap
//   - All-blank/malformed action item skipping with contiguous numbering and preserved eSign anchors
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
  type MeetingMinutesPdfSigner,
} from '../src/lib/meeting-minutes-pdf.ts';

const PAGE_BOTTOM_Y = 62;
const PAGE_TOP_Y = 790;
const TRUNCATION_NOTICE = '[Noi dung da duoc rut gon do vuot gioi han trang / Content truncated]';

function makeBaseInput(overrides: Partial<MeetingMinutesPdfInput> = {}): MeetingMinutesPdfInput {
  return {
    companyName: 'Công ty TNHH Công nghệ Ludy',
    title: 'Họp rà soát hợp đồng quý 4',
    startedAt: '2026-11-19T07:00:00.000Z',
    createdAt: '2026-11-19T06:55:00.000Z',
    endedAt: '2026-11-19T08:15:00.000Z',
    place: 'Phòng họp tầng 3',
    recorderName: 'Đặng Quốc Bảo',
    attendees: ['Đặng Quốc Bảo', 'Nguyễn Minh Ánh'],
    sections: [{ title: 'Tổng quan', text: 'Rà soát tiến độ bàn giao.' }],
    conclusions: ['Thống nhất phương án bàn giao'],
    actions: [{ title: 'Gửi biên bản ký số', owner: 'Nguyễn Minh Ánh', due: '25/11/2026' }],
    signers: [
      { name: 'Đặng Quốc Bảo', roleLabel: 'Người ghi biên bản' },
      { name: 'Nguyễn Minh Ánh', roleLabel: 'Chủ trì cuộc họp' },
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
  pagesLiterals: string[][];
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
  expect(xrefLines[0]).toBe('xref');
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

  const pagesLiterals: string[][] = [];
  for (let pageIdx = 0; pageIdx < pageCount; pageIdx += 1) {
    const streamObjId = 6 + pageIdx * 2;
    const objHeader = `${streamObjId} 0 obj\n`;
    const objStart = text.indexOf(objHeader);
    expect(objStart).toBeGreaterThan(-1);
    const streamStart = text.indexOf('stream\n', objStart) + 'stream\n'.length;
    const streamEnd = text.indexOf('endstream\n', streamStart);
    expect(streamEnd).toBeGreaterThan(streamStart);
    const streamBody = text.slice(streamStart, streamEnd);
    const pageLiterals: string[] = [];
    for (const match of streamBody.matchAll(/\(((?:\\.|[^\\()])*)\) Tj/g)) {
      pageLiterals.push(unescapePdfLiteral(match[1] ?? ''));
    }
    pagesLiterals.push(pageLiterals);
  }

  return { text, pageCount, yCoords, drawnLiterals, pagesLiterals };
}

describe('meeting-minutes-pdf hardening (#11306)', () => {
  it('guards exported helpers and PDF builder against non-string, Symbol, null-proto, and throwing inputs', () => {
    const throwingObj = {
      toString() {
        throw new Error('toString should never be invoked');
      },
      valueOf() {
        throw new Error('valueOf should never be invoked');
      },
    };
    const nullProto = Object.create(null) as unknown;
    const sym = Symbol('unsafe');
    const badValues: unknown[] = [null, undefined, 42, true, sym, {}, [], throwingObj, nullProto];

    for (const bad of badValues) {
      expect(escapePdfLiteral(bad as string)).toBe('');
      expect(neutralizePdfTags(bad as string)).toBe('');
      expect(wrapAsciiSegment(bad as string, 40)).toEqual([]);
      expect(wrapAsciiSegment('Xin chào', bad as number, bad as number)).toEqual(['Xin chao']);
      expect(buildMeetingMinutesFilename(bad as string, bad as string)).toBe('bien-ban-cuoc-hop-undated-mtg.pdf');
    }

    // Calling buildMeetingMinutesPdfBytes with non-object inputs produces a valid default PDF.
    const badRoots: unknown[] = [null, undefined, 'string', 123, sym, []];
    for (const badRoot of badRoots) {
      const inspected = inspectPdf(buildMeetingMinutesPdfBytes(badRoot as MeetingMinutesPdfInput));
      expect(inspected.drawnLiterals).toContain('TO CHUC / WORKSPACE');
      expect(inspected.drawnLiterals).toContain('V/v: Cuoc hop');
      expect(inspected.drawnLiterals).toContain('Thoi gian / Time: ........................');
      expect(inspected.drawnLiterals).toContain('Chua co noi dung tom tat duoc chia se.');
      expect(inspected.drawnLiterals).toContain('Chua co ket luan duoc ghi.');
      expect(inspected.drawnLiterals).toContain('Khong co cong viec nao duoc giao.');
      expect(inspected.drawnLiterals).toContain('{{signature, r1}}');
      expect(inspected.drawnLiterals).toContain('{{signature, r2}}');
    }

    // Malformed fields and non-array list values never throw and still produce valid xref + eSign tags.
    const malformedPdf = inspectPdf(
      buildMeetingMinutesPdfBytes({
        companyName: sym,
        title: throwingObj,
        startedAt: sym,
        createdAt: nullProto,
        endedAt: 123,
        place: {},
        recorderName: [],
        attendees: 'not-an-array',
        sections: { title: 'x', text: 'y' },
        conclusions: 999,
        actions: null,
        signers: 'not-an-array',
      } as unknown as MeetingMinutesPdfInput),
    );
    expect(malformedPdf.drawnLiterals).toContain('TO CHUC / WORKSPACE');
    expect(malformedPdf.drawnLiterals).toContain('{{signature, r1}}');
    expect(malformedPdf.drawnLiterals).toContain('{{signature, r2}}');
  });

  it('guards hasSectionText without RegExp.test coercion and filters malformed elements across all arrays', () => {
    const sym = Symbol('bad');
    const throwingObj = {
      toString() {
        throw new Error('boom');
      },
    };

    const inspected = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          attendees: [null, undefined, 123, sym, throwingObj, {}, 'Lê Hoàng Nam'] as unknown as string[],
          sections: [
            null,
            undefined,
            'raw-string',
            [],
            { title: undefined, text: undefined },
            { title: null, text: null },
            { title: sym, text: sym },
            { title: 'Chỉ có tiêu đề không text', text: undefined },
            { title: 'Mục hợp lệ', text: 'Nội dung chi tiết.' },
          ] as unknown as MeetingMinutesPdfInput['sections'],
          conclusions: [null, undefined, 42, sym, throwingObj, {}, 'Chốt phương án A'] as unknown as string[],
          actions: [
            null,
            undefined,
            'not-an-object',
            [],
            {},
            { title: null, owner: undefined, due: 123 },
            { title: 'Hoàn thiện hồ sơ', owner: 'Lê Hoàng Nam', due: '30/11/2026' },
          ] as unknown as MeetingMinutesPdfInput['actions'],
          signers: [
            null,
            undefined,
            'bad-signer',
            [],
            { name: 'Lê Hoàng Nam', roleLabel: 'Người lập biên bản' },
            { name: sym, roleLabel: throwingObj },
          ] as unknown as MeetingMinutesPdfSigner[],
        }),
      ),
    );

    expect(inspected.drawnLiterals).toContain('- Le Hoang Nam (Nguoi ghi bien ban / Minute taker)');
    expect(inspected.drawnLiterals).toContain('1. Chi co tieu de khong text');
    expect(inspected.drawnLiterals).toContain('2. Muc hop le');
    expect(inspected.drawnLiterals).toContain('Noi dung chi tiet.');
    expect(inspected.drawnLiterals).not.toContain('undefined');
    expect(inspected.drawnLiterals).not.toContain('null');
    expect(inspected.drawnLiterals).toContain('- Chot phuong an A');
    expect(inspected.drawnLiterals).toContain('1. Hoan thien ho so [Phu trach: Le Hoang Nam | Han: 30/11/2026]');
    expect(inspected.drawnLiterals).toContain('NGUOI LAP BIEN BAN');
    expect(inspected.drawnLiterals).toContain('NGUOI KY');
    expect(inspected.drawnLiterals).toContain('{{signature, r1}}');
    expect(inspected.drawnLiterals).toContain('{{signature, r2}}');

    // All-malformed sections and signers fall back cleanly.
    const fallbackAll = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          sections: [null, { title: undefined, text: undefined }, { title: null, text: sym }] as unknown as MeetingMinutesPdfInput['sections'],
          signers: [null, undefined, 123, sym, []] as unknown as MeetingMinutesPdfSigner[],
        }),
      ),
    );
    expect(fallbackAll.drawnLiterals).toContain('Chua co noi dung tom tat duoc chia se.');
    expect(fallbackAll.drawnLiterals).not.toContain('');
    expect(fallbackAll.drawnLiterals).toContain('NGUOI GHI BIEN BAN');
    expect(fallbackAll.drawnLiterals).toContain('CHU TRI CUOC HOP');
    expect(fallbackAll.drawnLiterals).toContain('{{signature, r1}}');
    expect(fallbackAll.drawnLiterals).toContain('{{signature, r2}}');
  });

  it('strips C0/C1 controls, format/BiDi chars, lone surrogates, and invisible fillers before attendee deduplication', () => {
    const inspected = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          attendees: [
            '\u200b\u202e\u0007\ud800\u3164\u2800',
            'Nguy\u200bễn\u200c Minh\u200d \u202eÁnh\u202c\ufeff',
            'Nguyễn Minh Ánh',
            'Nguy\u00ea\u0303n\u00ad Minh A\u0301nh',
            'Nguyễn\u0000\u0007\u001f\u007f\u0080\u009f Minh Ánh',
            'Nguyễn\ud800 Minh\udfff Ánh',
            'Nguyễn\u034f\u115f\u1160\u180e\u2800\u3164\uffa0 Minh Ánh',
            'Nguyễn\u00a0\tMinh\u2003Ánh',
            'Đặng Quốc Bảo',
            'Đặng Quốc Báo',
          ],
        }),
      ),
    );

    const attendeeDraws = inspected.drawnLiterals.filter(
      (line) => line.startsWith('- Nguyen Minh Anh') || line.startsWith('- Dang Quoc Bao'),
    );
    expect(attendeeDraws).toEqual([
      '- Nguyen Minh Anh (Nguoi ghi bien ban / Minute taker)',
      '- Dang Quoc Bao',
      '- Dang Quoc Bao',
    ]);
  });

  it('omits endedAt when endedAt < startedAt and preserves equal or forward ranges', () => {
    // Same-day reversed timestamps.
    const sameDayReversed = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          startedAt: '2026-11-19T08:30:00.000Z',
          endedAt: '2026-11-19T07:15:00.000Z',
        }),
      ),
    );
    expect(sameDayReversed.text).toContain('Thoi gian / Time: Tu 15:30, ngay 19/11/2026');
    expect(sameDayReversed.text).not.toContain('den 14:15');

    // Sub-minute reversed timestamps (20 seconds earlier, same HH:mm).
    const subMinuteReversed = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          startedAt: '2026-11-19T07:00:30.000Z',
          endedAt: '2026-11-19T07:00:10.000Z',
        }),
      ),
    );
    expect(subMinuteReversed.text).toContain('Thoi gian / Time: Tu 14:00, ngay 19/11/2026');
    expect(subMinuteReversed.text).not.toContain('den 14:00');

    // Cross-timezone reversed timestamps (14:00+07:00 = 07:00Z > 06:59Z).
    const tzReversed = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          startedAt: '2026-11-19T14:00:00+07:00',
          endedAt: '2026-11-19T06:59:00.000Z',
        }),
      ),
    );
    expect(tzReversed.text).toContain('Thoi gian / Time: Tu 14:00, ngay 19/11/2026');
    expect(tzReversed.text).not.toContain('den 13:59');

    // Cross-day reversed timestamps.
    const crossDayReversed = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          startedAt: '2026-11-20T07:00:00.000Z',
          endedAt: '2026-11-19T08:00:00.000Z',
        }),
      ),
    );
    expect(crossDayReversed.text).toContain('Thoi gian / Time: Tu 14:00, ngay 20/11/2026');
    expect(crossDayReversed.text).not.toContain('den 15:00');

    // Fallback to createdAt when startedAt is invalid, with endedAt < createdAt.
    const fallbackCreatedReversed = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          startedAt: 'invalid-date',
          createdAt: '2026-11-19T08:00:00.000Z',
          endedAt: '2026-11-19T07:30:00.000Z',
        }),
      ),
    );
    expect(fallbackCreatedReversed.text).toContain('Thoi gian / Time: Tu 15:00, ngay 19/11/2026');
    expect(fallbackCreatedReversed.text).not.toContain('den 14:30');

    // Equal timestamps (endedAt === startedAt) are valid and kept.
    const equalRange = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          startedAt: '2026-11-19T07:00:00.000Z',
          endedAt: '2026-11-19T07:00:00.000Z',
        }),
      ),
    );
    expect(equalRange.text).toContain('Thoi gian / Time: Tu 14:00 den 14:00, ngay 19/11/2026');
  });

  it('bounds 100k-line and multi-megabyte conclusions within MAX_CONTENT_PAGES without spilling content onto page 51', () => {
    const startManyLines = performance.now();
    const hundredKLines = Array.from({ length: 100_000 }, (_, idx) => `Ket luan so ${idx + 1}`).join('\n');
    const manyLinesPdf = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          conclusions: [hundredKLines],
        }),
      ),
    );
    const elapsedManyLinesMs = performance.now() - startManyLines;
    expect(elapsedManyLinesMs).toBeLessThan(10_000);

    const noticePageIdxMany = manyLinesPdf.pagesLiterals.findIndex((literals) => literals.includes(TRUNCATION_NOTICE));
    expect(noticePageIdxMany).toBeGreaterThanOrEqual(0);
    expect(noticePageIdxMany).toBeLessThan(MAX_CONTENT_PAGES);
    expect(manyLinesPdf.drawnLiterals).toContain('{{signature, r1}}');
    expect(manyLinesPdf.drawnLiterals).toContain('{{signature, r2}}');
    for (let pageIdx = MAX_CONTENT_PAGES; pageIdx < manyLinesPdf.pagesLiterals.length; pageIdx += 1) {
      const spillLiterals = manyLinesPdf.pagesLiterals[pageIdx] ?? [];
      expect(spillLiterals).not.toContain(TRUNCATION_NOTICE);
      expect(spillLiterals.some((line) => line.startsWith('- Ket luan') || line.startsWith('Ket luan'))).toBe(false);
    }
    for (const y of manyLinesPdf.yCoords) {
      expect(y).toBeGreaterThanOrEqual(PAGE_BOTTOM_Y);
      expect(y).toBeLessThanOrEqual(PAGE_TOP_Y);
    }

    // Multi-megabyte single-line conclusion (no newlines) terminates rapidly and respects MAX_CONTENT_PAGES.
    const startHugeSingle = performance.now();
    const hugeSingleLine = `${'A'.repeat(4095)}{{signature, r9}}${'B'.repeat(3_500_000)}`;
    const hugeSinglePdf = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          conclusions: [hugeSingleLine],
        }),
      ),
    );
    const elapsedHugeSingleMs = performance.now() - startHugeSingle;
    expect(elapsedHugeSingleMs).toBeLessThan(10_000);

    const noticePageIdxSingle = hugeSinglePdf.pagesLiterals.findIndex((literals) =>
      literals.includes(TRUNCATION_NOTICE),
    );
    expect(noticePageIdxSingle).toBeGreaterThanOrEqual(0);
    expect(noticePageIdxSingle).toBeLessThan(MAX_CONTENT_PAGES);
    for (let pageIdx = MAX_CONTENT_PAGES; pageIdx < hugeSinglePdf.pagesLiterals.length; pageIdx += 1) {
      const spillLiterals = hugeSinglePdf.pagesLiterals[pageIdx] ?? [];
      expect(spillLiterals).not.toContain(TRUNCATION_NOTICE);
      expect(spillLiterals.some((line) => line.includes('BBBBBBBB'))).toBe(false);
    }
    const doubleBraceDraws = hugeSinglePdf.drawnLiterals.filter((line) => line.includes('{{') || line.includes('}}'));
    expect(doubleBraceDraws).toEqual(['{{signature, r1}}', '{{signature, r2}}']);
    for (const y of hugeSinglePdf.yCoords) {
      expect(y).toBeGreaterThanOrEqual(PAGE_BOTTOM_Y);
      expect(y).toBeLessThanOrEqual(PAGE_TOP_Y);
    }
  });

  it('skips all-blank and malformed action items while keeping contiguous numbering and eSign anchors', () => {
    const sym = Symbol('action');
    const allBlankActions = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          actions: [
            null,
            undefined,
            42,
            'bad',
            [],
            {},
            { title: '', owner: '', due: '' },
            { title: '   \t\n ', owner: '  ', due: '\u200b\u202e\ud800' },
            { title: sym, owner: null, due: {} },
          ] as unknown as MeetingMinutesPdfInput['actions'],
        }),
      ),
    );
    expect(allBlankActions.drawnLiterals).toContain('Khong co cong viec nao duoc giao.');
    expect(allBlankActions.drawnLiterals).toContain('{{signature, r1}}');
    expect(allBlankActions.drawnLiterals).toContain('{{signature, r2}}');

    const mixedActions = inspectPdf(
      buildMeetingMinutesPdfBytes(
        makeBaseInput({
          actions: [
            null,
            { title: '   ', owner: '', due: '\u200b' },
            { title: 'Chốt báo giá', owner: 'Nguyễn Minh Ánh', due: '28/11/2026' },
            { title: '', owner: 'Đặng Quốc Bảo', due: '' },
          ] as unknown as MeetingMinutesPdfInput['actions'],
          signers: Array.from({ length: SIGN_MAX_TAG_ROLES + 2 }, (_, idx) => ({
            name: `Người ký ${idx + 1}`,
            roleLabel: `Vai trò ${idx + 1}`,
          })),
        }),
      ),
    );
    expect(mixedActions.drawnLiterals).toContain('1. Chot bao gia [Phu trach: Nguyen Minh Anh | Han: 28/11/2026]');
    expect(mixedActions.drawnLiterals).toContain('2. Cong viec [Phu trach: Dang Quoc Bao | Han: ........]');
    expect(mixedActions.drawnLiterals).not.toContain('Khong co cong viec nao duoc giao.');
    expect(mixedActions.drawnLiterals).toContain('{{signature, r1}}');
    expect(mixedActions.drawnLiterals).toContain(`{{signature, r${SIGN_MAX_TAG_ROLES}}}`);
    expect(mixedActions.drawnLiterals).not.toContain(`{{signature, r${SIGN_MAX_TAG_ROLES + 1}}}`);
  });
});
