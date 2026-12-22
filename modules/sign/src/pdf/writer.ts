// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic pure-TypeScript PDF 1.7 writer for eSign starter contracts (#3822).
// Writes A4 pages with embedded Identity-H CID fonts and ToUnicode CMaps so Vietnamese diacritics and
// {{signature, r1}} / {{date, r1}} tags render, copy, inspect, and seal cleanly with zero external parser packages.
import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { cleanPdfText, type SignPdfFontFace, type SignPdfFontSet, type SignPdfFontWeight } from './fonts.ts';

export const SIGN_PDF_A4_WIDTH = 595.28;
export const SIGN_PDF_A4_HEIGHT = 841.89;

export type SignPdfRgb = readonly [number, number, number];

export interface SignPdfTextStyle {
  weight: SignPdfFontWeight;
  size: number;
  color?: SignPdfRgb;
}

export interface SignPdfInfo {
  title?: string;
  author?: string;
  subject?: string;
}

export type SignPdfImageInput =
  | {
      readonly kind: 'jpeg';
      readonly width: number;
      readonly height: number;
      readonly colorSpace: 'DeviceGray' | 'DeviceRGB' | 'DeviceCMYK';
      readonly data: Uint8Array;
    }
  | {
      readonly kind: 'rgb';
      readonly width: number;
      readonly height: number;
      readonly data: Uint8Array;
    };

export interface SignPdfWatermarkOptions {
  readonly weight?: SignPdfFontWeight;
  readonly size?: number;
  readonly color?: SignPdfRgb;
  readonly opacity?: number;
  readonly angleDeg?: number;
  readonly rows?: number;
}

function num(value: number): string {
  if (!Number.isFinite(value)) throw new Error('not a finite number');
  const text = value.toFixed(2);
  return text.includes('.') ? text.replace(/0+$/, '').replace(/\.$/, '') : text;
}

const hex4 = (n: number): string => n.toString(16).padStart(4, '0');
const colour = (c: SignPdfRgb): string => c.map(num).join(' ');

function textString(value: string): string {
  const units: string[] = [];
  for (let i = 0; i < value.length; i++) units.push(hex4(value.charCodeAt(i)));
  return `<FEFF${units.join('')}>`;
}

export class SignPdfPage {
  readonly width = SIGN_PDF_A4_WIDTH;
  readonly height = SIGN_PDF_A4_HEIGHT;
  readonly ops: string[] = [];
  private readonly fonts: SignPdfFontSet;
  private readonly use: (face: SignPdfFontFace, glyph: number, codePoint: number) => number;
  private readonly useImage: (img: SignPdfImageInput) => number;
  private readonly useAlpha: (opacity: number) => number;

  constructor(
    fonts: SignPdfFontSet,
    use: (face: SignPdfFontFace, glyph: number, codePoint: number) => number,
    useImage: (img: SignPdfImageInput) => number,
    useAlpha: (opacity: number) => number,
  ) {
    this.fonts = fonts;
    this.use = use;
    this.useImage = useImage;
    this.useAlpha = useAlpha;
  }

  text(x: number, y: number, text: string, style: SignPdfTextStyle): void {
    const runs = this.fonts.shape(text, style.weight);
    if (runs.length === 0) return;
    const at = style.color ? colour(style.color) : '0 0 0';
    let cursor = x;
    for (const run of runs) {
      const index = this.use(run.face, 0, 0);
      const codes = run.glyphs.map((glyph, i) => {
        this.use(run.face, glyph, run.codePoints[i] as number);
        return hex4(glyph);
      });
      this.ops.push(`q ${at} rg BT /F${index} ${num(style.size)} Tf ${num(cursor)} ${num(y)} Td <${codes.join('')}> Tj ET Q`);
      cursor += (run.width * style.size) / 1000;
    }
  }

  image(x: number, y: number, width: number, height: number, image: SignPdfImageInput): void {
    const index = this.useImage(image);
    this.ops.push(`q ${num(width)} 0 0 ${num(height)} ${num(x)} ${num(y)} cm /Im${index} Do Q`);
  }

  watermarkedTextGrid(
    box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
    text: string,
    options: SignPdfWatermarkOptions = {},
  ): void {
    const weight = options.weight ?? 'bold';
    const size = options.size ?? 11;
    const color: SignPdfRgb = options.color ?? [0.72, 0.08, 0.12];
    const opacity = Math.min(1, Math.max(0.08, options.opacity ?? 0.34));
    const angleRad = ((options.angleDeg ?? 28) * Math.PI) / 180;
    const rows = Math.max(1, Math.min(8, Math.round(options.rows ?? 4)));
    const runs = this.fonts.shape(text, weight);
    if (runs.length === 0) return;

    const totalWidth = (runs.reduce((sum, run) => sum + run.width, 0) * size) / 1000;
    const cos = Math.cos(angleRad);
    const sin = Math.sin(angleRad);
    const gsIndex = opacity < 1 ? this.useAlpha(opacity) : null;
    const at = colour(color);

    const drawRotatedAt = (cx: number, cy: number): void => {
      let cursor = -totalWidth / 2;
      for (const run of runs) {
        const index = this.use(run.face, 0, 0);
        const codes = run.glyphs.map((glyph, i) => {
          this.use(run.face, glyph, run.codePoints[i] as number);
          return hex4(glyph);
        });
        const tx = cx + cursor * cos;
        const ty = cy + cursor * sin;
        this.ops.push(
          `q ${gsIndex ? `/GS${gsIndex} gs ` : ''}${at} rg BT /F${index} ${num(size)} Tf ${num(cos)} ${num(sin)} ${num(-sin)} ${num(cos)} ${num(tx)} ${num(ty)} Tm <${codes.join('')}> Tj ET Q`,
        );
        cursor += (run.width * size) / 1000;
      }
    };

    // Clip diagonal watermark grid cleanly inside the target box.
    this.ops.push(`q ${num(box.x)} ${num(box.y)} ${num(box.width)} ${num(box.height)} re W n`);
    const stepY = box.height / (rows + 1);
    const stepX = Math.max(totalWidth + 36, box.width * 0.72);
    for (let r = 1; r <= rows; r += 1) {
      const cy = box.y + stepY * r;
      const offsetX = r % 2 === 0 ? stepX * 0.28 : 0;
      for (let cx = box.x - stepX * 0.5 + offsetX; cx <= box.x + box.width + stepX * 0.5; cx += stepX) {
        drawRotatedAt(cx, cy);
      }
    }
    this.ops.push('Q');
  }

  line(x1: number, y1: number, x2: number, y2: number, options: { width?: number; color?: SignPdfRgb; dash?: readonly [number, number] } = {}): void {
    const dash = options.dash ? `[${num(options.dash[0])} ${num(options.dash[1])}] 0 d ` : '';
    this.ops.push(`q ${colour(options.color ?? [0, 0, 0])} RG ${num(options.width ?? 0.5)} w ${dash}${num(x1)} ${num(y1)} m ${num(x2)} ${num(y2)} l S Q`);
  }

  rect(x: number, y: number, width: number, height: number, options: { fill?: SignPdfRgb; stroke?: SignPdfRgb; lineWidth?: number; dash?: readonly [number, number] } = {}): void {
    const parts = ['q'];
    if (options.fill) parts.push(`${colour(options.fill)} rg`);
    if (options.stroke) {
      parts.push(`${colour(options.stroke)} RG ${num(options.lineWidth ?? 0.5)} w`);
      if (options.dash) parts.push(`[${num(options.dash[0])} ${num(options.dash[1])}] 0 d`);
    }
    parts.push(`${num(x)} ${num(y)} ${num(width)} ${num(height)} re ${options.fill && options.stroke ? 'B' : options.fill ? 'f' : 'S'} Q`);
    this.ops.push(parts.join(' '));
  }
}

interface UsedFont {
  face: SignPdfFontFace;
  index: number;
  glyphs: Map<number, number>;
}

export class SignPdfDocument {
  readonly pages: SignPdfPage[] = [];
  private readonly fonts: SignPdfFontSet;
  private readonly info: SignPdfInfo;
  private readonly used = new Map<SignPdfFontFace, UsedFont>();
  private readonly images: Array<
    | {
        readonly kind: 'jpeg';
        readonly width: number;
        readonly height: number;
        readonly colorSpace: 'DeviceGray' | 'DeviceRGB' | 'DeviceCMYK';
        readonly data: Uint8Array;
      }
    | {
        readonly kind: 'rgb_flate';
        readonly width: number;
        readonly height: number;
        readonly compressed: Buffer;
      }
  > = [];
  private readonly alphas = new Map<string, { readonly index: number; readonly opacity: number }>();

  constructor(fonts: SignPdfFontSet, info: SignPdfInfo = {}) {
    this.fonts = fonts;
    this.info = info;
  }

  addPage(): SignPdfPage {
    const page = new SignPdfPage(
      this.fonts,
      (face, glyph, codePoint) => {
        let entry = this.used.get(face);
        if (!entry) {
          entry = { face, index: this.used.size + 1, glyphs: new Map() };
          this.used.set(face, entry);
        }
        if (glyph !== 0 && !entry.glyphs.has(glyph)) entry.glyphs.set(glyph, codePoint);
        return entry.index;
      },
      (img) => {
        if (img.kind === 'rgb') {
          // Compress decoded RGB buffers immediately at fast level 1 so raw buffers are released right away.
          const rawBuf = Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength);
          this.images.push({
            kind: 'rgb_flate',
            width: img.width,
            height: img.height,
            compressed: deflateSync(rawBuf, { level: 1 }),
          });
        } else {
          this.images.push(img);
        }
        return this.images.length;
      },
      (opacity) => {
        const key = num(opacity);
        let entry = this.alphas.get(key);
        if (!entry) {
          entry = { index: this.alphas.size + 1, opacity };
          this.alphas.set(key, entry);
        }
        return entry.index;
      },
    );
    this.pages.push(page);
    return page;
  }

  toBytes(): Uint8Array {
    if (this.pages.length === 0) throw new Error('a PDF needs a page');
    const objects: Buffer[] = [];
    const add = (body: string | Buffer): number => objects.push(typeof body === 'string' ? Buffer.from(body, 'latin1') : body);
    const stream = (dictionary: string, data: Buffer): Buffer => {
      const packed = deflateSync(data, { level: 9 });
      const prefix = dictionary ? `${dictionary} ` : '';
      return Buffer.concat([Buffer.from(`<< ${prefix}/Filter /FlateDecode /Length ${packed.length} >>\nstream\n`, 'latin1'), packed, Buffer.from('\nendstream', 'latin1')]);
    };
    const rawStream = (dictionary: string, data: Buffer): Buffer =>
      Buffer.concat([Buffer.from(`<< ${dictionary} /Length ${data.length} >>\nstream\n`, 'latin1'), data, Buffer.from('\nendstream', 'latin1')]);

    const fonts = [...this.used.values()].sort((a, b) => a.index - b.index);
    const alphas = [...this.alphas.values()].sort((a, b) => a.index - b.index);
    const fontBase = 4;
    const imageBase = fontBase + fonts.length * 5;
    const gsBase = imageBase + this.images.length;
    const pageBase = gsBase + alphas.length;

    const fontResources = fonts.map((f, i) => `/F${f.index} ${fontBase + i * 5} 0 R`).join(' ');
    const xObjectResources =
      this.images.length > 0
        ? ` /XObject << ${this.images.map((_, i) => `/Im${i + 1} ${imageBase + i} 0 R`).join(' ')} >>`
        : '';
    const extGStateResources =
      alphas.length > 0
        ? ` /ExtGState << ${alphas.map((a, i) => `/GS${a.index} ${gsBase + i} 0 R`).join(' ')} >>`
        : '';
    const resourcesDict = `<< /Font << ${fontResources} >>${xObjectResources}${extGStateResources} >>`;

    add(`<< /Type /Catalog /Pages 2 0 R /Lang (vi-VN) >>`);
    add(
      `<< /Type /Pages /Count ${this.pages.length} /Kids [${this.pages.map((_, i) => `${pageBase + i * 2} 0 R`).join(' ')}] /Resources ${resourcesDict} /MediaBox [0 0 ${SIGN_PDF_A4_WIDTH} ${SIGN_PDF_A4_HEIGHT}] >>`,
    );
    const info = [`/Producer ${textString('Ludy')}`];
    if (this.info.title) info.push(`/Title ${textString(cleanPdfText(this.info.title))}`);
    if (this.info.author) info.push(`/Author ${textString(cleanPdfText(this.info.author))}`);
    if (this.info.subject) info.push(`/Subject ${textString(cleanPdfText(this.info.subject))}`);
    add(`<< ${info.join(' ')} >>`);

    for (const [i, f] of fonts.entries()) {
      const first = fontBase + i * 5;
      const glyphs = [...f.glyphs.entries()].sort((a, b) => a[0] - b[0]);
      const widths = glyphs.map(([glyph]) => `${glyph} [${f.face.advance(glyph)}]`).join(' ');
      add(`<< /Type /Font /Subtype /Type0 /BaseFont /${f.face.name} /Encoding /Identity-H /DescendantFonts [${first + 1} 0 R] /ToUnicode ${first + 4} 0 R >>`);
      add(
        `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${f.face.name} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${first + 2} 0 R /CIDToGIDMap /Identity /DW 1000 /W [${widths}] >>`,
      );
      add(
        `<< /Type /FontDescriptor /FontName /${f.face.name} /Flags 4 /FontBBox [${f.face.bbox.join(' ')}] /ItalicAngle 0 /Ascent ${f.face.ascent} /Descent ${f.face.descent} /CapHeight ${f.face.capHeight} /StemV ${f.face.weight === 'bold' ? 140 : 80} /FontFile2 ${first + 3} 0 R >>`,
      );
      add(stream(`/Length1 ${f.face.program.length}`, f.face.program));
      add(stream('', Buffer.from(toUnicode(glyphs), 'latin1')));
    }

    for (const img of this.images) {
      if (img.kind === 'jpeg') {
        const rawBuf = Buffer.from(img.data.buffer, img.data.byteOffset, img.data.byteLength);
        add(
          rawStream(
            `/Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /${img.colorSpace} /BitsPerComponent 8 /Filter /DCTDecode`,
            rawBuf,
          ),
        );
      } else {
        add(
          rawStream(
            `/Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode`,
            img.compressed,
          ),
        );
      }
    }

    for (const a of alphas) {
      add(`<< /Type /ExtGState /ca ${num(a.opacity)} /CA ${num(a.opacity)} >>`);
    }

    for (const [i, page] of this.pages.entries()) {
      const contents = pageBase + i * 2 + 1;
      add(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${SIGN_PDF_A4_WIDTH} ${SIGN_PDF_A4_HEIGHT}] /Resources ${resourcesDict} /Contents ${contents} 0 R >>`,
      );
      add(stream('', Buffer.from(page.ops.join('\n'), 'latin1')));
    }

    const head = Buffer.concat([Buffer.from('%PDF-1.7\n%', 'latin1'), Buffer.from([0xe2, 0xe3, 0xcf, 0xd3]), Buffer.from('\n', 'latin1')]);
    const parts: Buffer[] = [head];
    const offsets: number[] = [];
    let at = head.length;
    objects.forEach((body, i) => {
      const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), body, Buffer.from('\nendobj\n', 'latin1')]);
      offsets.push(at);
      at += chunk.length;
      parts.push(chunk);
    });
    const id = createHash('sha256').update(Buffer.concat(parts)).digest('hex').slice(0, 32);
    const xref = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`, ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`)].join('');
    parts.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 3 0 R /ID [<${id}> <${id}>] >>\nstartxref\n${at}\n%%EOF\n`, 'latin1'));
    return new Uint8Array(Buffer.concat(parts));
  }
}

function toUnicode(glyphs: ReadonlyArray<readonly [number, number]>): string {
  const blocks: string[] = [];
  for (let i = 0; i < glyphs.length; i += 100) {
    const chunk = glyphs.slice(i, i + 100);
    const rows = chunk.map(([glyph, code]) => {
      const text = String.fromCodePoint(code);
      let units = '';
      for (let u = 0; u < text.length; u++) units += hex4(text.charCodeAt(u));
      return `<${hex4(glyph)}> <${units}>`;
    });
    blocks.push(`${chunk.length} beginbfchar\n${rows.join('\n')}\nendbfchar`);
  }
  return [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Adobe-Identity-UCS def',
    '/CMapType 2 def',
    '1 begincodespacerange',
    '<0000> <FFFF>',
    'endcodespacerange',
    ...blocks,
    'endcmap',
    'CMapName currentdict /CMap defineresource pop',
    'end',
    'end',
  ].join('\n');
}
