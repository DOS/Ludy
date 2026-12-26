// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { EXTRACT_KINDS } from '@ludy/extract-contract';
import { parse } from '../src/parse.ts';

describe('csv_text extraction (#13114)', () => {
  it('lists csv_text in EXTRACT_KINDS and renders UTF-8 CSV rows into bounded plain text', async () => {
    expect(EXTRACT_KINDS).toContain('csv_text');
    const bytes = new TextEncoder().encode('Ngay,Dien giai,So tien\n2026-12-01,Thanh toan hoa don,1500000\n');
    const res = await parse('csv_text', bytes);
    expect(res.ok).toBe(true);
    if (!res.ok || res.kind !== 'csv_text') throw new Error('expected csv_text success');
    expect(res.sheets).toBe(1);
    expect(res.text).toContain('[Sheet: CSV]');
    expect(res.text).toContain('Ngay | Dien giai | So tien');
    expect(res.text).toContain('2026-12-01 | Thanh toan hoa don | 1500000');
  });

  it('rejects binary bytes containing NUL', async () => {
    const res = await parse('csv_text', new Uint8Array([0x41, 0x00, 0x42]));
    expect(res).toMatchObject({ ok: false, code: 'invalid' });
  });
});
