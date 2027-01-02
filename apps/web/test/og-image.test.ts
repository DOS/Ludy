// SPDX-License-Identifier: AGPL-3.0-only
// Regression coverage for bundled local Be Vietnam Pro OG image fonts (#5208):
// verifies committed TrueType assets, SHA-256 manifest, OFL license, Vietnamese glyph coverage,
// module-level font caching, and offline ImageResponse PNG rendering with zero fetch() calls.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadOgFonts, renderOgImage } from '../src/components/og-image';

const FONT_DIR = join(import.meta.dirname, '..', 'assets', 'fonts', 'be-vietnam-pro');
const OG_IMAGE_SOURCE = join(import.meta.dirname, '..', 'src', 'components', 'og-image.tsx');

const VIETNAMESE_SAMPLE =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 .,;:-/()%&·₫' +
  'AĂÂBCDĐEÊGHIKLMNOÔƠPQRSTUƯVXYaăâbcdđeêghiklmnoôơpqrstuưvxy' +
  'ÀÁẢÃẠẰẮẲẴẶẦẤẨẪẬÈÉẺẼẸỀẾỂỄỆÌÍỈĨỊÒÓỎÕỌỒỐỔỖỘỜỚỞỠỢÙÚỦŨỤỪỨỬỮỰỲÝỶỸỴ' +
  'àáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ';

interface TtfInspection {
  sfntVersion: number;
  weightClass: number;
  coveredCodePoints: Set<number>;
}

function inspectTtf(buf: Buffer): TtfInspection {
  const sfntVersion = buf.readUInt32BE(0);
  const numTables = buf.readUInt16BE(4);
  const tables = new Map<string, { offset: number; length: number }>();
  for (let i = 0; i < numTables; i++) {
    const off = 12 + i * 16;
    tables.set(buf.toString('ascii', off, off + 4), {
      offset: buf.readUInt32BE(off + 8),
      length: buf.readUInt32BE(off + 12),
    });
  }

  const os2 = tables.get('OS/2');
  if (!os2) throw new Error('Missing OS/2 table');
  const weightClass = buf.readUInt16BE(os2.offset + 4);

  const cmap = tables.get('cmap');
  if (!cmap) throw new Error('Missing cmap table');
  const numSubtables = buf.readUInt16BE(cmap.offset + 2);
  let format4Offset = -1;
  for (let i = 0; i < numSubtables; i++) {
    const record = cmap.offset + 4 + i * 8;
    const platformId = buf.readUInt16BE(record);
    const encodingId = buf.readUInt16BE(record + 2);
    const subtableOffset = cmap.offset + buf.readUInt32BE(record + 4);
    const format = buf.readUInt16BE(subtableOffset);
    if (format === 4 && ((platformId === 3 && encodingId === 1) || platformId === 0)) {
      format4Offset = subtableOffset;
      break;
    }
  }
  if (format4Offset < 0) throw new Error('Missing format 4 Unicode cmap subtable');

  const segCount = buf.readUInt16BE(format4Offset + 6) / 2;
  const endCodesOff = format4Offset + 14;
  const startCodesOff = endCodesOff + segCount * 2 + 2;
  const idDeltaOff = startCodesOff + segCount * 2;
  const idRangeOff = idDeltaOff + segCount * 2;

  const coveredCodePoints = new Set<number>();
  for (let s = 0; s < segCount; s++) {
    const end = buf.readUInt16BE(endCodesOff + s * 2);
    const start = buf.readUInt16BE(startCodesOff + s * 2);
    const delta = buf.readInt16BE(idDeltaOff + s * 2);
    const rangeOffset = buf.readUInt16BE(idRangeOff + s * 2);
    if (start === 0xffff && end === 0xffff) continue;
    for (let cp = start; cp <= end; cp++) {
      let glyphId = 0;
      if (rangeOffset === 0) {
        glyphId = (cp + delta) & 0xffff;
      } else {
        const ptr = idRangeOff + s * 2 + rangeOffset + (cp - start) * 2;
        glyphId = buf.readUInt16BE(ptr);
        if (glyphId !== 0) glyphId = (glyphId + delta) & 0xffff;
      }
      if (glyphId !== 0) coveredCodePoints.add(cp);
    }
  }

  return { sfntVersion, weightClass, coveredCodePoints };
}

describe('local OG image fonts (#5208)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('commits verified Be Vietnam Pro 400 and 600 TTF files with OFL license and full Vietnamese glyph coverage', () => {
    const source = readFileSync(join(FONT_DIR, 'SOURCE.md'), 'utf8');
    expect(source).not.toContain('\u2014');

    const listed = [...source.matchAll(/\| `([^`]+\.ttf)` \| `([0-9a-f]{64})` \|/g)];
    expect(listed).toHaveLength(2);

    const expectedWeights: Record<string, number> = {
      'BeVietnamPro-Regular.ttf': 400,
      'BeVietnamPro-SemiBold.ttf': 600,
    };
    expect(listed.map(([, file]) => file).sort()).toEqual(Object.keys(expectedWeights).sort());

    for (const [, file, expectedSha] of listed) {
      const fileName = file as string;
      const bytes = readFileSync(join(FONT_DIR, fileName));
      const actualSha = createHash('sha256').update(bytes).digest('hex');
      expect(actualSha, fileName).toBe(expectedSha);

      const ttf = inspectTtf(bytes);
      expect(ttf.sfntVersion, `${fileName} SFNT header`).toBe(0x00010000);
      expect(ttf.weightClass, `${fileName} weightClass`).toBe(expectedWeights[fileName]);

      const missing = [...new Set(VIETNAMESE_SAMPLE)].filter(
        (ch) => !ttf.coveredCodePoints.has(ch.codePointAt(0) as number),
      );
      expect(missing, `${fileName} missing Vietnamese glyphs`).toEqual([]);
    }

    const ofl = readFileSync(join(FONT_DIR, 'OFL.txt'), 'utf8');
    expect(ofl).toContain('SIL OPEN FONT LICENSE Version 1.1');
  });

  it('loads and caches local font buffers without calling Google Fonts or fetch()', async () => {
    const source = readFileSync(OG_IMAGE_SOURCE, 'utf8');
    expect(source).not.toContain('fonts.googleapis.com');
    expect(source).not.toContain('fonts.gstatic.com');
    expect(source).not.toMatch(/\bfetch\s*\(/);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Unexpected outbound fetch during local OG font load');
    });

    const first = await loadOgFonts();
    const second = await loadOgFonts();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(first.regular).toBeInstanceOf(ArrayBuffer);
    expect(first.semibold).toBeInstanceOf(ArrayBuffer);
    expect(first.regular).toBe(second.regular);
    expect(first.semibold).toBe(second.semibold);

    const expectedRegular = readFileSync(join(FONT_DIR, 'BeVietnamPro-Regular.ttf'));
    const expectedSemibold = readFileSync(join(FONT_DIR, 'BeVietnamPro-SemiBold.ttf'));
    expect(Buffer.from(first.regular).equals(expectedRegular)).toBe(true);
    expect(Buffer.from(first.semibold).equals(expectedSemibold)).toBe(true);
  });

  it('renders Vietnamese and English OG PNG images offline with zero fetch() calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Unexpected outbound fetch during OG image rendering');
    });

    const viResponse = await renderOgImage({
      title: 'Hệ điều hành doanh nghiệp trọn gói với đội đồng nghiệp AI',
      tagline: 'Vy điều phối Ly, Dy, Uy. Bạn duyệt mọi khoản tiền, tin nhắn và chi tiêu.',
      lang: 'vi',
    });
    expect(viResponse.status).toBe(200);
    expect(viResponse.headers.get('content-type')).toBe('image/png');
    const viPng = Buffer.from(await viResponse.arrayBuffer());
    expect(viPng.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
    expect(viPng.byteLength).toBeGreaterThan(10_000);

    const enResponse = await renderOgImage({
      name: 'Ludy eSign',
      title: 'Electronic signatures and sealed Vietnamese PDFs',
      tagline: 'One operating system with an AI team for every department.',
      lang: 'en',
    });
    expect(enResponse.status).toBe(200);
    expect(enResponse.headers.get('content-type')).toBe('image/png');
    const enPng = Buffer.from(await enResponse.arrayBuffer());
    expect(enPng.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
    expect(enPng.byteLength).toBeGreaterThan(10_000);

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
