// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { EXTRACT_LIMITS, zExtractResponse } from '@ludy/extract-contract';
import { parse } from '../src/parse.ts';
import { buildZip, type ZipEntrySpec } from './zip-fixture.ts';

const NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

const para = (...runs: string[]) => `<a:p>${runs.map((t) => `<a:r><a:rPr lang="vi-VN"/><a:t>${t}</a:t></a:r>`).join('')}</a:p>`;
const shape = (...paras: string[]) => `<p:sp><p:txBody><a:bodyPr/>${paras.join('')}</p:txBody></p:sp>`;
const slide = (body: string, attrs = '') => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:sld ${NS}${attrs}><p:cSld><p:spTree>${body}</p:spTree></p:cSld></p:sld>`;
const notes = (body: string) => `<p:notes ${NS}><p:cSld><p:spTree>${body}</p:spTree></p:cSld></p:notes>`;

interface DeckSlide {
  file: number;
  xml: string;
  notes?: string;
}

// A deck whose presentation.xml lists the slides in `order` (by file number), each with optional notes.
function buildDeck(slides: DeckSlide[], order = slides.map((s) => s.file), extra: ZipEntrySpec[] = []) {
  const entries: ZipEntrySpec[] = [
    { name: '[Content_Types].xml', data: '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' },
    {
      name: 'ppt/presentation.xml',
      data: `<p:presentation ${NS}><p:sldIdLst>${order.map((n, i) => `<p:sldId id="${256 + i}" r:id="rId${100 + n}"/>`).join('')}</p:sldIdLst></p:presentation>`,
    },
    {
      name: 'ppt/_rels/presentation.xml.rels',
      data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/slideMaster" Target="slideMasters/slideMaster1.xml"/>${slides.map((s) => `<Relationship Id="rId${100 + s.file}" Type="${REL}/slide" Target="slides/slide${s.file}.xml"/>`).join('')}</Relationships>`,
    },
  ];
  for (const s of slides) {
    entries.push({ name: `ppt/slides/slide${s.file}.xml`, data: s.xml });
    if (s.notes !== undefined) {
      entries.push({
        name: `ppt/slides/_rels/slide${s.file}.xml.rels`,
        data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="${REL}/notesSlide" Target="../notesSlides/notesSlide${s.file}.xml"/></Relationships>`,
      });
      entries.push({ name: `ppt/notesSlides/notesSlide${s.file}.xml`, data: s.notes });
    }
  }
  return buildZip([...entries, ...extra]);
}

async function deckOf(bytes: Uint8Array) {
  const res = await parse('pptx_pages_text', bytes);
  expect(zExtractResponse.safeParse(res).success).toBe(true);
  if (!res.ok || res.kind !== 'pptx_pages_text') throw new Error(`unexpected ${JSON.stringify(res)}`);
  return res;
}

describe('pptx_pages_text extraction (#9552)', () => {
  it('reads each slide and its speaker notes in the order the deck shows them, numbered from 1', async () => {
    const deck = buildDeck(
      [
        { file: 1, xml: slide(shape(para('Công ty Minh Anh &amp; Cộng sự'), para('Doanh thu 2026: ', '120 tỷ'))), notes: notes(shape(para('Số liệu tự công bố, chưa kiểm toán'))) },
        { file: 2, xml: slide(shape(para('Đội ngũ sáng lập'))) },
        { file: 3, xml: slide(shape(para('Tầm nhìn'))), notes: notes(shape(para('Hỏi về cổ đông'))) },
      ],
      [3, 1, 2],
    );
    const res = await deckOf(deck);
    expect(res.totalPages).toBe(3);
    expect(res.pages).toEqual([
      { page: 1, text: 'Tầm nhìn', notes: 'Hỏi về cổ đông', hidden: false },
      { page: 2, text: 'Công ty Minh Anh & Cộng sự\nDoanh thu 2026: 120 tỷ', notes: 'Số liệu tự công bố, chưa kiểm toán', hidden: false },
      { page: 3, text: 'Đội ngũ sáng lập', notes: '', hidden: false },
    ]);
  });

  it('keeps table cells and line breaks, and drops slide-number fields and the Fallback copy of alternate content', async () => {
    const table = '<p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr><a:tc><a:txBody>' + para('MST') + '</a:txBody></a:tc><a:tc><a:txBody>' + para('0312345678') + '</a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>';
    const field = '<a:p><a:fld id="{1}" type="slidenum"><a:t>7</a:t></a:fld></a:p>';
    const alternate = `<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice Requires="p14">${shape(para('Biểu đồ'))}</mc:Choice><mc:Fallback>${shape(para('Biểu đồ'))}</mc:Fallback></mc:AlternateContent>`;
    const br = '<a:p><a:r><a:t>Dòng một</a:t></a:r><a:br/><a:r><a:t>Dòng hai</a:t></a:r></a:p>';
    const res = await deckOf(buildDeck([{ file: 1, xml: slide(shape(br) + table + shape(field) + alternate), notes: notes(shape(field) + shape(para('Ghi chú'))) }]));
    expect(res.pages[0]).toEqual({ page: 1, text: 'Dòng một\nDòng hai\nMST\t0312345678\nBiểu đồ', notes: 'Ghi chú', hidden: false });
  });

  it('preserves consecutive tabs for empty table cells and extracts only the first mc:Choice branch (#9569)', async () => {
    const tableWithEmptyCells =
      '<p:graphicFrame><a:graphic><a:graphicData><a:tbl>' +
      '<a:tr>' +
      '<a:tc><a:txBody>' + para('A') + '</a:txBody></a:tc>' +
      '<a:tc><a:txBody><a:p><a:endParaRPr/></a:p></a:txBody></a:tc>' +
      '<a:tc><a:txBody>' + para('C') + '</a:txBody></a:tc>' +
      '</a:tr>' +
      '<a:tr>' +
      '<a:tc><a:txBody>' + para('X') + '</a:txBody></a:tc>' +
      '<a:tc><a:txBody><a:p/></a:txBody></a:tc>' +
      '<a:tc><a:txBody><a:p/></a:txBody></a:tc>' +
      '<a:tc><a:txBody>' + para('Z') + '</a:txBody></a:tc>' +
      '</a:tr>' +
      '<a:tr>' +
      '<a:tc><a:txBody><a:p/></a:txBody></a:tc>' +
      '<a:tc><a:txBody>' + para('B') + '</a:txBody></a:tc>' +
      '<a:tc><a:txBody>' + para('D') + '</a:txBody></a:tc>' +
      '</a:tr>' +
      '</a:tbl></a:graphicData></a:graphic></p:graphicFrame>';

    const multiChoice =
      '<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">' +
      `<mc:Choice Requires="p15">${shape(para('Lựa chọn đầu'))}` +
      '<mc:AlternateContent>' +
      `<mc:Choice Requires="c15">${shape(para('Lồng nhau đầu'))}</mc:Choice>` +
      `<mc:Choice Requires="c14">${shape(para('Lồng nhau hai'))}</mc:Choice>` +
      `<mc:Fallback>${shape(para('Lồng nhau dự phòng'))}</mc:Fallback>` +
      '</mc:AlternateContent>' +
      '</mc:Choice>' +
      `<mc:Choice Requires="p14">${shape(para('Lựa chọn hai'))}` +
      '<mc:AlternateContent>' +
      `<mc:Choice Requires="c15">${shape(para('Bên trong nhánh bỏ qua'))}</mc:Choice>` +
      '</mc:AlternateContent>' +
      '</mc:Choice>' +
      `<mc:Fallback>${shape(para('Dự phòng'))}</mc:Fallback>` +
      '</mc:AlternateContent>';

    const secondBlock =
      '<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">' +
      `<mc:Choice Requires="p15">${shape(para('Khối thứ hai nhánh 1'))}</mc:Choice>` +
      `<mc:Choice Requires="p14">${shape(para('Khối thứ hai nhánh 2'))}</mc:Choice>` +
      '</mc:AlternateContent>';

    const res = await deckOf(buildDeck([{ file: 1, xml: slide(tableWithEmptyCells + multiChoice + secondBlock) }]));
    expect(res.pages[0]?.text).toBe('A\t\tC\nX\t\t\tZ\n\tB\tD\nLựa chọn đầu\nLồng nhau đầu\nKhối thứ hai nhánh 1');
  });

  it('marks hidden slides and falls back to file order when the slide list cannot be read', async () => {
    const hidden = await deckOf(buildDeck([{ file: 1, xml: slide(shape(para('Ẩn')), ' show="0"') }, { file: 2, xml: slide(shape(para('Hiện'))) }]));
    expect(hidden.pages.map((p) => p.hidden)).toEqual([true, false]);

    const noList = buildZip([
      { name: 'ppt/presentation.xml', data: `<p:presentation ${NS}/>` },
      { name: 'ppt/slides/slide10.xml', data: slide(shape(para('Mười'))) },
      { name: 'ppt/slides/slide2.xml', data: slide(shape(para('Hai'))) },
    ]);
    const res = await deckOf(noList);
    expect(res.pages.map((p) => p.text)).toEqual(['Hai', 'Mười']);
  });

  it('never follows a relationship outside the package or an external target', async () => {
    const deck = buildZip([
      { name: 'ppt/presentation.xml', data: `<p:presentation ${NS}><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>` },
      {
        name: 'ppt/_rels/presentation.xml.rels',
        data: `<Relationships><Relationship Id="rId1" Type="${REL}/slide" Target="../../../slides/slide1.xml"/><Relationship Id="rId2" Type="${REL}/slide" Target="https://example.invalid/slide1.xml" TargetMode="External"/></Relationships>`,
      },
      { name: 'ppt/slides/slide1.xml', data: slide(shape(para('Một'))) },
    ]);
    // Neither entry resolves to a slide part, so the reader falls back to the parts in the package.
    const res = await deckOf(deck);
    expect(res.pages).toEqual([{ page: 1, text: 'Một', notes: '', hidden: false }]);
  });

  it('refuses DOCTYPE and ENTITY declarations, encrypted parts and files that are not a deck', async () => {
    const xxe = await parse('pptx_pages_text', buildDeck([{ file: 1, xml: `<!DOCTYPE p:sld [<!ENTITY e SYSTEM "file:///etc/passwd">]>${slide(shape(para('&e;')))}` }]));
    expect(xxe).toMatchObject({ ok: false, code: 'invalid' });
    const lower = await parse('pptx_pages_text', buildDeck([{ file: 1, xml: slide(shape(para('a'))), notes: `<!doctype x [<!entity e "y">]>${notes('')}` }]));
    expect(lower).toMatchObject({ ok: false, code: 'invalid' });
    const encrypted = await parse('pptx_pages_text', buildZip([{ name: 'ppt/presentation.xml', data: `<p:presentation ${NS}/>`, encrypted: true }]));
    expect(encrypted).toMatchObject({ ok: false, code: 'invalid' });
    const word = await parse('pptx_pages_text', buildZip([{ name: 'word/document.xml', data: '<w:document/>' }]));
    expect(word).toMatchObject({ ok: false, code: 'invalid', message: 'Không phải tệp PowerPoint (.pptx) hợp lệ' });
    const notZip = await parse('pptx_pages_text', new TextEncoder().encode('not a zip'));
    expect(notZip).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('refuses a part whose declared size lies (a decompression bomb) and never inflates media', async () => {
    const lying = buildZip([
      { name: 'ppt/presentation.xml', data: `<p:presentation ${NS}/>` },
      { name: 'ppt/slides/slide1.xml', data: slide(shape(para('a'.repeat(200_000)))), size: 1_000 },
    ]);
    expect(await parse('pptx_pages_text', lying)).toMatchObject({ ok: false, code: 'invalid' });
    const tooBig = buildZip([
      { name: 'ppt/presentation.xml', data: `<p:presentation ${NS}/>` },
      { name: 'ppt/slides/slide1.xml', data: slide(shape(para('a'))), size: 17 * 1024 * 1024 },
    ]);
    expect(await parse('pptx_pages_text', tooBig)).toMatchObject({ ok: false, code: 'invalid' });
    // A corrupt image is never read: only the XML parts are inflated.
    const withMedia = buildDeck([{ file: 1, xml: slide(shape(para('Logo'))) }], [1], [{ name: 'ppt/media/image1.png', data: 'x', crc: 1 }]);
    expect((await deckOf(withMedia)).pages[0]?.text).toBe('Logo');
  });

  it('keeps at most maxPdfSignPages slides and shares the byte budget so later slides keep their text', async () => {
    const count = EXTRACT_LIMITS.maxPdfSignPages + 5;
    const slides: DeckSlide[] = Array.from({ length: count }, (_, i) => ({
      file: i + 1,
      xml: slide(shape(para(i === 0 ? 'x'.repeat(EXTRACT_LIMITS.maxTextChars + 500) : `Slide ${i + 1} `.repeat(1_500)))),
    }));
    const res = await deckOf(buildDeck(slides));
    expect(res.totalPages).toBe(count);
    expect(res.pages).toHaveLength(EXTRACT_LIMITS.maxPdfSignPages);
    expect(res.pages[0]?.text.length).toBeLessThanOrEqual(EXTRACT_LIMITS.maxTextChars);
    const last = res.pages.at(-1);
    expect(last?.page).toBe(EXTRACT_LIMITS.maxPdfSignPages);
    expect(last?.text.startsWith(`Slide ${EXTRACT_LIMITS.maxPdfSignPages}`)).toBe(true);
    const totalBytes = res.pages.reduce((sum, p) => sum + Buffer.byteLength(p.text, 'utf8') + Buffer.byteLength(p.notes, 'utf8'), 0);
    expect(totalBytes).toBeLessThanOrEqual(2 * 1024 * 1024);
  });
});
