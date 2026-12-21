// SPDX-License-Identifier: AGPL-3.0-only
// Hardening of the minutes .docx writer (#10945): Gregorian due dates, an invalid Date, a meeting across Vietnam midnight, the file name's budget and day, XML/NFC cleaning before the blanks,
// the language lookup, attribute bounds and the zip writer's entry checks.
import { inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { MINUTES_DOCX_NAME_MAX } from '@ludy/kernel-contract';
import { cleanLine, cleanLines, documentXml, dueText, gregorianDay, minutesFilename, paragraph, run, vnMoment, zipFiles, type MinutesDoc } from '../src/minutes-docx-file.ts';

const doc = (over: Partial<MinutesDoc> = {}): MinutesDoc => ({
  company: 'Công ty TNHH Ludy',
  title: 'Họp giao ban',
  from: vnMoment(new Date('2026-11-24T02:00:00Z')),
  to: vnMoment(new Date('2026-11-24T03:30:00Z')),
  place: 'Phòng họp 1',
  attendees: ['Nguyễn Văn A'],
  sections: [{ heading: null, text: 'Nội dung' }],
  conclusions: ['Chốt kế hoạch'],
  actions: [{ title: 'Gửi báo giá', owner: 'Trần Thị B', due: '14/11/2026' }],
  ...over,
});

describe('dates', () => {
  it('rejects impossible calendar days and keeps real ones', () => {
    for (const bad of ['2026-02-31', '2026-00-00', '2026-13-01', '2026-04-31', '2025-02-29', '2026-1-01', '0000-01-01', ' 2026-01-01', '2026-01-01T00:00']) expect(dueText(bad), bad).toBeNull();
    expect(dueText('2024-02-29')).toBe('29/02/2024');
    expect(dueText('2026-12-31')).toBe('31/12/2026');
    expect(gregorianDay('0096-02-29')).toEqual({ year: '0096', month: '02', day: '29' });
  });

  it('gives a blank moment for an invalid Date instead of throwing', () => {
    expect(() => vnMoment(new Date('not a date'))).not.toThrow();
    expect(vnMoment(new Date(Number.NaN))).toEqual({ day: '…', month: '…', year: '…', time: '…' });
  });

  it('keeps the end day when a meeting crosses Vietnam midnight', () => {
    const from = vnMoment(new Date('2026-11-24T16:00:00Z'));
    const to = vnMoment(new Date('2026-11-24T18:00:00Z'));
    expect(documentXml(doc({ from, to }))).toContain('Từ 23:00 ngày 24 tháng 11 năm 2026 đến 01:00 ngày 25 tháng 11 năm 2026');
    expect(documentXml(doc({ from, to, language: 'en' }))).toContain('From 23:00, 24/11/2026 to 01:00, 25/11/2026');
    // The same day keeps the short form.
    expect(documentXml(doc())).toContain('Từ 09:00 đến 10:30, ngày 24 tháng 11 năm 2026');
  });
});

describe('minutesFilename', () => {
  it('fits the whole name, ".docx" included, in MINUTES_DOCX_NAME_MAX', () => {
    for (const lang of ['vi', 'en'] as const) {
      for (const bilingual of [false, true]) {
        for (const title of ['x'.repeat(500), 'Báo cáo '.repeat(80), '😀'.repeat(300)]) {
          const name = minutesFilename(title, '2026-11-24', lang, bilingual);
          expect(name.length, `${lang} ${bilingual} ${title.slice(0, 4)}`).toBeLessThanOrEqual(MINUTES_DOCX_NAME_MAX);
          expect(name.endsWith(' - 2026-11-24.docx')).toBe(true);
          expect(name).not.toMatch(/[.\s] - 2026-11-24\.docx$/u);
        }
      }
    }
  });

  it('leaves out a day that is not a real YYYY-MM-DD, so it cannot carry a path', () => {
    for (const day of ['../../etc/passwd', '2026-02-31', '…-…-…', 'x'.repeat(400), '2026/11/24', '2026-11-24\u0000']) {
      const name = minutesFilename('Họp', day);
      expect(name, day).toBe('Biên bản họp - Họp.docx');
    }
  });

  it('normalizes to NFC and never cuts a letter from its combining marks', () => {
    const decomposed = 'Họp '.repeat(60);
    const name = minutesFilename(decomposed, '2026-11-24');
    expect(name).toBe(name.normalize('NFC'));
    expect(name).toContain('Họp');
    // A letter with a mark NFC cannot precompose stays whole.
    const name2 = minutesFilename('q̣́'.repeat(80), '2026-11-24');
    expect(name2.length).toBeLessThanOrEqual(MINUTES_DOCX_NAME_MAX);
    expect(name2).toMatch(/q̣́ - 2026-11-24\.docx$/u);
  });

  it('fails closed to Vietnamese for an unknown language', () => {
    expect(minutesFilename('Họp', '2026-11-24', '__proto__' as never)).toBe('Biên bản họp - Họp - 2026-11-24.docx');
    expect(minutesFilename('', '2026-11-24', 'toString' as never)).toBe('Biên bản họp - cuộc họp - 2026-11-24.docx');
  });
});

describe('cleaning', () => {
  it('strips XML non-characters and single-line controls and normalizes to NFC', () => {
    expect(cleanLine('a\tb\u000bc﷐d﷯e￾f￿g\u{1FFFE}h\u{10FFFF}i')).toBe('abcdefghi');
    expect(cleanLine('Họp')).toBe('Họp');
    expect(cleanLines('một\r\nhai\rba\nbốn')).toEqual(['một', 'hai', 'ba', 'bốn']);
  });

  it('decides the blanks after cleaning, so an invisible-only text is still a blank', () => {
    const xml = documentXml(doc({ place: '‮​', actions: [{ title: 'Gửi', owner: '​⁦', due: '‮' }] }));
    expect(xml).toContain('Địa điểm: </w:t></w:r><w:r><w:t xml:space="preserve">………………………………');
    expect((xml.match(/<w:t xml:space="preserve">…………<\/w:t>/gu) ?? []).length).toBe(2);
  });

  it('adds no empty translation line for an invisible-only or same translation', () => {
    const xml = documentXml(
      doc({
        language: 'vi',
        secondary: { language: 'en', sections: [], conclusions: ['​‮'], actionTitles: [' Gửi báo giá '] },
      }),
    );
    // The translation line under a conclusion is the only paragraph indented this way.
    expect(xml).not.toContain('<w:ind w:left="567"/>');
    expect(xml.split('Gửi báo giá').length - 1).toBe(1);
  });
});

describe('language and attributes', () => {
  it('fails closed to Vietnamese on a prototype name or a stray language', () => {
    for (const language of ['__proto__', 'constructor', 'toString', 'fr', undefined]) {
      const xml = documentXml(doc({ language: language as never }));
      expect(xml, String(language)).toContain('BIÊN BẢN CUỘC HỌP');
    }
    const xml = documentXml(doc({ secondary: { language: 'hasOwnProperty' as never, sections: [], conclusions: [], actionTitles: [] } }));
    expect(xml).toContain('BIÊN BẢN CUỘC HỌP');
  });

  it('says each label once when the secondary language is the primary one', () => {
    const xml = documentXml(doc({ language: 'en', secondary: { language: 'en', sections: [], conclusions: [], actionTitles: [] } }));
    expect(xml).not.toContain('MEETING MINUTES / ');
    expect(xml).not.toContain('Time / Time');
    expect(xml).not.toContain('Task / Task');
    expect(xml.split('MEETING MINUTES').length - 1).toBe(1);
  });

  it('never writes NaN, a negative or undefined into an attribute', () => {
    expect(paragraph('', { before: Number.NaN, after: -5, indent: Number.POSITIVE_INFINITY })).toBe('<w:p></w:p>');
    expect(paragraph('', { before: 120.4, after: 0 })).toBe('<w:p><w:pPr><w:spacing w:before="120" w:after="0"/></w:pPr></w:p>');
    expect(run('a', { size: Number.NaN })).toBe('<w:r><w:t xml:space="preserve">a</w:t></w:r>');
    expect(run('a', { size: -2 })).toBe('<w:r><w:t xml:space="preserve">a</w:t></w:r>');
    const xml = documentXml(doc());
    expect(xml).not.toMatch(/="(?:NaN|undefined|-\d+)"/u);
  });
});

describe('zipFiles', () => {
  const one = new Uint8Array([1]);
  it('refuses names that could escape the archive root or repeat', () => {
    for (const name of ['', '/etc/passwd', 'a\\b', '../a', 'a/../../b', 'a/./b', 'a//b', 'a/', 'a\u0000b']) {
      expect(() => zipFiles([{ name, data: one }]), JSON.stringify(name)).toThrow(/invalid entry name/u);
    }
    expect(() => zipFiles([{ name: 'a.xml', data: one }, { name: 'a.xml', data: one }])).toThrow(/duplicate/u);
  });

  it('refuses more entries than a zip can count', () => {
    const many = Array.from({ length: 0x10000 }, (_, i) => ({ name: `f${i}`, data: new Uint8Array(0) }));
    expect(() => zipFiles(many)).toThrow(RangeError);
  });

  it('reads only the view it is given, not the whole underlying buffer', () => {
    const backing = new Uint8Array([9, 9, 1, 2, 3, 9, 9]);
    const view = backing.subarray(2, 5);
    const zip = Buffer.from(zipFiles([{ name: 'v.bin', data: view }]));
    const nameLen = zip.readUInt16LE(26);
    const packedLen = zip.readUInt32LE(18);
    expect(zip.readUInt32LE(22)).toBe(3);
    expect([...inflateRawSync(zip.subarray(30 + nameLen, 30 + nameLen + packedLen))]).toEqual([1, 2, 3]);
  });
});
