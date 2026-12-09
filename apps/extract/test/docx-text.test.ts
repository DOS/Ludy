// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { EXTRACT_LIMITS } from '@ludy/extract-contract';
import { parse } from '../src/parse.ts';
import { buildZip } from './zip-fixture.ts';

function buildDocx(parts: Record<string, string>) {
  return buildZip([
    {
      name: '[Content_Types].xml',
      data: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    },
    ...Object.entries(parts).map(([name, data]) => ({ name, data })),
  ]);
}

describe('docx_text extraction (#3561)', () => {
  it('extracts paragraphs, tabs, breaks, tables, headers and footers with Vietnamese diacritics', async () => {
    const docx = buildDocx({
      'word/document.xml': [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
        '<w:body>',
        '<w:p><w:r><w:t>Hợp đồng dịch vụ &amp; bảo trì</w:t></w:r></w:p>',
        '<w:p><w:r><w:t>Khách hàng:</w:t><w:tab/><w:t>Công ty Minh Anh</w:t></w:r><w:del><w:r><w:t>Đã xóa</w:t></w:r></w:del></w:p>',
        '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Mã số</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>HD-2026-88</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
        '</w:body></w:document>',
      ].join(''),
      'word/header1.xml': '<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>Tiêu đề trang</w:t></w:r></w:p></w:hdr>',
      'word/footer1.xml': '<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:p><w:r><w:t>Trang 1</w:t></w:r></w:p></w:ftr>',
    });

    const res = await parse('docx_text', docx);
    expect(res.ok).toBe(true);
    if (res.ok && res.kind === 'docx_text') {
      expect(res.text).toContain('Hợp đồng dịch vụ & bảo trì');
      expect(res.text).toContain('Khách hàng:\tCông ty Minh Anh');
      expect(res.text).toContain('HD-2026-88');
      expect(res.text).toContain('Tiêu đề trang');
      expect(res.text).toContain('Trang 1');
      expect(res.text).not.toContain('Đã xóa');
    }
  });

  it('refuses DOCTYPE and ENTITY declarations and non-DOCX ZIPs', async () => {
    const xxe = buildDocx({
      'word/document.xml': '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe "secret">]><w:document><w:t>&xxe;</w:t></w:document>',
    });
    const r1 = await parse('docx_text', xxe);
    expect(r1).toMatchObject({ ok: false, code: 'invalid' });

    const notDocx = buildZip([{ name: 'hello.txt', data: 'plain zip' }]);
    const r2 = await parse('docx_text', notDocx);
    expect(r2).toMatchObject({ ok: false, code: 'invalid' });
  });
});

// What the transcript upload route (Meetings #7688) relies on: a hostile .docx is refused whole as `invalid` with no text, a macro part is never read, and a text over the cap is cut at the cap (so the route refuses a text that
// reaches it: the cut can only be told by the length, within the few characters the trim of the end takes off).
describe('docx_text on hostile and large files (#7688)', () => {
  const WORD_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const doc = (body: string) => `<?xml version="1.0" encoding="UTF-8"?><w:document ${WORD_NS}><w:body>${body}</w:body></w:document>`;
  const para = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;

  it('refuses an archive with more entries than a Word file may have', async () => {
    const entries = Array.from({ length: 1001 }, (_, i) => ({ name: `word/media/image${i}.png`, data: 'x' }));
    const res = await parse('docx_text', buildZip([{ name: 'word/document.xml', data: doc(para('Xin chào')) }, ...entries]));
    expect(res).toMatchObject({ ok: false, code: 'invalid' });
    // 1000 entries are allowed.
    const fits = await parse('docx_text', buildZip([{ name: 'word/document.xml', data: doc(para('Xin chào')) }, ...entries.slice(0, 999)]));
    expect(fits).toMatchObject({ ok: true, kind: 'docx_text', text: 'Xin chào' });
  });

  it('refuses a text part whose declared size is over the limit, and parts whose declared sizes together are, before inflating anything', async () => {
    const lies = await parse('docx_text', buildZip([{ name: 'word/document.xml', data: doc(para('Xin chào')), size: 17 * 1024 * 1024 }]));
    expect(lies).toMatchObject({ ok: false, code: 'invalid' });
    const together = await parse(
      'docx_text',
      buildZip([
        { name: 'word/document.xml', data: doc(para('Xin chào')), size: 15 * 1024 * 1024 },
        { name: 'word/header1.xml', data: '<w:hdr/>', size: 15 * 1024 * 1024 },
        { name: 'word/header2.xml', data: '<w:hdr/>', size: 15 * 1024 * 1024 },
      ]),
    );
    expect(together).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('refuses a decompression bomb: a part that inflates past the size it declares', async () => {
    const bomb = await parse('docx_text', buildZip([{ name: 'word/document.xml', data: doc(para('a'.repeat(200_000))), size: 1_000 }]));
    expect(bomb).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('refuses a DOCTYPE or ENTITY in any text part, and an encrypted part, and an archive with no document', async () => {
    const inHeader = await parse(
      'docx_text',
      buildZip([
        { name: 'word/document.xml', data: doc(para('Xin chào')) },
        { name: 'word/header1.xml', data: `<?xml version="1.0"?><!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><w:hdr ${WORD_NS}>${para('&e;')}</w:hdr>` },
      ]),
    );
    expect(inHeader).toMatchObject({ ok: false, code: 'invalid' });
    const lowerCase = await parse('docx_text', buildZip([{ name: 'word/document.xml', data: `<!doctype w:document [<!entity e "x">]>${doc(para('&e;'))}` }]));
    expect(lowerCase).toMatchObject({ ok: false, code: 'invalid' });
    const encrypted = await parse('docx_text', buildZip([{ name: 'word/document.xml', data: doc(para('Xin chào')), encrypted: true }]));
    expect(encrypted).toMatchObject({ ok: false, code: 'invalid' });
    const empty = await parse('docx_text', buildZip([{ name: 'word/styles.xml', data: '<w:styles/>' }]));
    expect(empty).toMatchObject({ ok: false, code: 'invalid' });
  });

  it('reads only the text of the document: a macro project, an embedded object and a picture are never opened', async () => {
    const res = await parse(
      'docx_text',
      buildZip([
        { name: '[Content_Types].xml', data: '<Types/>' },
        { name: 'word/document.xml', data: doc(para('Lan: Xin chào các bạn')) },
        { name: 'word/vbaProject.bin', data: 'Sub AutoOpen() MACRO-NOT-TEXT End Sub' },
        { name: 'word/embeddings/oleObject1.bin', data: 'EMBEDDED-NOT-TEXT' },
        { name: 'word/media/image1.png', data: 'PICTURE-NOT-TEXT' },
        { name: 'word/_rels/document.xml.rels', data: '<Relationships><Relationship Target="https://example.invalid/EXTERNAL-NOT-TEXT" TargetMode="External"/></Relationships>' },
      ]),
    );
    expect(res).toMatchObject({ ok: true, kind: 'docx_text', text: 'Lan: Xin chào các bạn' });
  });

  it('cuts a text over the cap at the cap, so the length alone says it was cut (within the few characters the trim of its end takes off)', async () => {
    const long = await parse('docx_text', buildZip([{ name: 'word/document.xml', data: doc(para('từ '.repeat(100_000))) }]));
    expect(long.ok).toBe(true);
    if (long.ok && long.kind === 'docx_text') {
      expect(long.text.length).toBeLessThanOrEqual(EXTRACT_LIMITS.maxTextChars);
      expect(long.text.length).toBeGreaterThanOrEqual(EXTRACT_LIMITS.maxTextChars - 64);
    }
    const short = await parse('docx_text', buildZip([{ name: 'word/document.xml', data: doc(para('từ '.repeat(1_000))) }]));
    if (short.ok && short.kind === 'docx_text') expect(short.text.length).toBeLessThan(EXTRACT_LIMITS.maxTextChars - 64);
  });
});
