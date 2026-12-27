// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { EXTRACT_KINDS } from '@ludy/extract-contract';
import { parse } from '../src/parse.ts';
import { buildXlsx } from './xlsx-fixture.ts';

describe('xlsx_text extraction (#9833)', () => {
  it('lists xlsx_text in EXTRACT_KINDS and reads multi-sheet workbooks into bounded plain text', async () => {
    expect(EXTRACT_KINDS).toContain('xlsx_text');
    const bytes = buildXlsx(
      [
        ['Mã hàng', 'Số lượng', 'Ngày giao', 'Thành tiền'],
        ['SP-01', 2, { date: 46023 }, 1500000],
      ],
      {
        sheetName: 'DonHang',
        moreSheets: [
          {
            name: 'GhiChu',
            rows: [['Giao buổi sáng', 'Trước 11h']],
          },
        ],
      },
    );
    const res = await parse('xlsx_text', bytes);
    expect(res.ok).toBe(true);
    if (!res.ok || res.kind !== 'xlsx_text') throw new Error('expected xlsx_text success');
    expect(res.sheets).toBe(2);
    expect(res.text).toContain('[Sheet: DonHang]');
    expect(res.text).toContain('Mã hàng | Số lượng | Ngày giao | Thành tiền');
    expect(res.text).toContain('SP-01 | 2 | 2026-01-01 | 1500000');
    expect(res.text).toContain('[Sheet: GhiChu]');
    expect(res.text).toContain('Giao buổi sáng | Trước 11h');
  });

  it('truncates workbooks exceeding 500 rows cleanly with truncated=true instead of failing', async () => {
    const rows: (string | number)[][] = [['Ma', 'SoTien']];
    for (let i = 1; i <= 505; i += 1) rows.push([`R${i}`, i * 1000]);
    const bytes = buildXlsx(rows, { sheetName: 'BigLedger' });
    const res = await parse('xlsx_text', bytes);
    expect(res.ok).toBe(true);
    if (!res.ok || res.kind !== 'xlsx_text') throw new Error('expected xlsx_text success');
    expect(res.truncated).toBe(true);
    expect(res.text).toContain('R1 | 1000');
  });

  it('refuses DOCTYPE/ENTITY payloads, legacy .xls OLE files, and corrupt bytes', async () => {
    const xxe = buildXlsx([['ok']], {
      override: {
        'xl/workbook.xml': '<!DOCTYPE workbook [<!ENTITY e SYSTEM "file:///etc/passwd">]><workbook/>',
      },
    });
    expect(await parse('xlsx_text', xxe)).toMatchObject({ ok: false, code: 'invalid' });
    const ole = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00]);
    expect(await parse('xlsx_text', ole)).toMatchObject({ ok: false, code: 'invalid' });
    expect(await parse('xlsx_text', new TextEncoder().encode('not an xlsx'))).toMatchObject({ ok: false, code: 'invalid' });
  });
});
