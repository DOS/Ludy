// SPDX-License-Identifier: AGPL-3.0-only
// Per-slide text from a PowerPoint (.pptx) deck, with each slide's speaker notes (#9552 step 1, partner deck dossier).
// Runs inside crove-extract's sandboxed parser process: opens only the XML parts it needs through readZipParts (the
// same directory, overlap, size and CRC checks as every ZIP the sandbox reads; images and media are never inflated),
// refuses DOCTYPE/ENTITY declarations, and reads DrawingML text runs in one linear pass with no regex backtracking and
// no code evaluation. Slides come back in the order the deck shows them (presentation.xml), numbered from 1 so a claim
// can cite its slide, and share one byte budget water-filled across slides and notes so a dense early slide never
// pushes out the later ones.
import { EXTRACT_LIMITS } from '@ludy/extract-contract';
import { decodeEntities, localTagName } from './docx-text.ts';
import { waterFillPageBudgets } from './pdf-pages-text.ts';
import { readZipParts, type ZipLimits } from './zip.ts';

export class PptxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PptxError';
  }
}

const MiB = 1024 * 1024;
// The text of every slide and note together; the same total as a contract's per-page PDF text.
const DECK_TEXT_MAX_BYTES = 2 * MiB;

// A deck holds many media, layout and theme entries beside its slides; only the directory counts them, the XML parts
// read are capped by size.
const PPTX_LIMITS: ZipLimits = {
  maxEntries: 5000,
  maxTotalBytes: 48 * MiB,
  maxEntryBytes: 16 * MiB,
};

const PRESENTATION = 'ppt/presentation.xml';
const PRESENTATION_RELS = 'ppt/_rels/presentation.xml.rels';
const REL_SLIDE = '/slide';
const REL_NOTES = '/notesSlide';

function numberedPart(name: string, prefix: string, suffix: string): number | null {
  if (!name.startsWith(prefix) || !name.endsWith(suffix)) return null;
  const digits = name.slice(prefix.length, name.length - suffix.length);
  if (digits.length === 0 || digits.length > 5) return null;
  for (let i = 0; i < digits.length; i++) {
    const code = digits.charCodeAt(i);
    if (code < 0x30 || code > 0x39) return null;
  }
  return Number(digits);
}

const slideNumber = (name: string) => numberedPart(name, 'ppt/slides/slide', '.xml');

function isWantedPart(name: string): boolean {
  return (
    name === PRESENTATION ||
    name === PRESENTATION_RELS ||
    slideNumber(name) !== null ||
    numberedPart(name, 'ppt/slides/_rels/slide', '.xml.rels') !== null ||
    numberedPart(name, 'ppt/notesSlides/notesSlide', '.xml') !== null
  );
}

const decoder = new TextDecoder('utf-8', { fatal: false });

function xmlOf(bytes: Uint8Array): string {
  const xml = decoder.decode(bytes);
  const upper = xml.toUpperCase();
  if (upper.includes('<!DOCTYPE') || upper.includes('<!ENTITY')) {
    throw new PptxError('Tệp PowerPoint chứa khai báo XML không an toàn');
  }
  return xml;
}

// The attributes of one start tag, by their full name (prefix included), values with their entities decoded.
function attributesOf(header: string): Map<string, string> {
  const attrs = new Map<string, string>();
  let i = 0;
  const n = header.length;
  while (i < n && header.charCodeAt(i) <= 0x20) i++;
  while (i < n && header.charCodeAt(i) > 0x20 && header.charCodeAt(i) !== 0x2f) i++;
  while (i < n) {
    while (i < n && (header.charCodeAt(i) <= 0x20 || header.charCodeAt(i) === 0x2f)) i++;
    const nameStart = i;
    while (i < n && header.charCodeAt(i) > 0x20 && header.charCodeAt(i) !== 0x3d && header.charCodeAt(i) !== 0x2f) i++;
    const name = header.slice(nameStart, i);
    while (i < n && header.charCodeAt(i) <= 0x20) i++;
    if (name === '' || header.charCodeAt(i) !== 0x3d) {
      if (i === nameStart) i++;
      continue;
    }
    i++;
    while (i < n && header.charCodeAt(i) <= 0x20) i++;
    const quote = header.charCodeAt(i);
    if (quote !== 0x22 && quote !== 0x27) break;
    const close = header.indexOf(String.fromCharCode(quote), i + 1);
    if (close === -1) break;
    if (!attrs.has(name)) attrs.set(name, decodeEntities(header.slice(i + 1, close)));
    i = close + 1;
  }
  return attrs;
}

// Every start tag with the given local name, as its attributes, in document order.
function startTags(xml: string, local: string): Array<Map<string, string>> {
  const found: Array<Map<string, string>> = [];
  let i = 0;
  while (i < xml.length) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) break;
    const gt = xml.indexOf('>', lt + 1);
    if (gt === -1) break;
    const header = xml.slice(lt + 1, gt);
    const first = header.charCodeAt(0);
    if (first !== 0x2f && first !== 0x21 && first !== 0x3f) {
      const tag = localTagName(header);
      if (tag.local === local) found.push(attributesOf(header));
    }
    i = gt + 1;
  }
  return found;
}

// A relationship target resolved against the folder of the part that names it, as a ZIP entry name.
function resolveTarget(baseDir: string, target: string): string | null {
  if (target.includes('://') || target.includes('\\')) return null;
  const segments = target.startsWith('/') ? [] : baseDir.split('/').filter((s) => s !== '');
  for (const segment of target.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (segments.length === 0) return null;
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  return segments.join('/');
}

function relationships(xml: string, baseDir: string): Map<string, { type: string; target: string }> {
  const rels = new Map<string, { type: string; target: string }>();
  for (const attrs of startTags(xml, 'Relationship')) {
    const id = attrs.get('Id');
    const type = attrs.get('Type') ?? '';
    const rawTarget = attrs.get('Target');
    if (!id || !rawTarget || attrs.get('TargetMode') === 'External') continue;
    const target = resolveTarget(baseDir, rawTarget);
    if (target !== null && !rels.has(id)) rels.set(id, { type, target });
  }
  return rels;
}

// The relationship id of a namespaced attribute whose local name is "id" (r:id), not the plain numeric id.
function relIdOf(attrs: Map<string, string>): string | null {
  for (const [name, value] of attrs) {
    const colon = name.indexOf(':');
    if (colon > 0 && name.slice(colon + 1) === 'id' && name.slice(0, colon) !== 'xmlns') return value;
  }
  return null;
}

// The slide parts in the order the deck shows them; a deck whose list cannot be read falls back to slide1, slide2...
function slideOrder(parts: Map<string, Uint8Array>): string[] {
  const presentation = parts.get(PRESENTATION);
  const presentationRels = parts.get(PRESENTATION_RELS);
  const ordered: string[] = [];
  if (presentation && presentationRels) {
    const rels = relationships(xmlOf(presentationRels), 'ppt');
    const seen = new Set<string>();
    for (const attrs of startTags(xmlOf(presentation), 'sldId')) {
      const relId = relIdOf(attrs);
      const rel = relId ? rels.get(relId) : undefined;
      if (!rel || !rel.type.endsWith(REL_SLIDE) || !parts.has(rel.target) || slideNumber(rel.target) === null) continue;
      if (seen.has(rel.target)) continue;
      seen.add(rel.target);
      ordered.push(rel.target);
    }
  }
  if (ordered.length > 0) return ordered;
  return [...parts.keys()]
    .filter((name) => slideNumber(name) !== null)
    .sort((a, b) => (slideNumber(a) ?? 0) - (slideNumber(b) ?? 0));
}

function notesPartOf(slide: string, parts: Map<string, Uint8Array>): string | null {
  const relsName = `ppt/slides/_rels/${slide.slice('ppt/slides/'.length)}.rels`;
  const relsBytes = parts.get(relsName);
  if (!relsBytes) return null;
  for (const rel of relationships(xmlOf(relsBytes), 'ppt/slides').values()) {
    if (rel.type.endsWith(REL_NOTES) && parts.has(rel.target)) return rel.target;
  }
  return null;
}

// Whether the slide's root element says show="0" (a hidden slide the deck skips in a presentation).
function isHidden(xml: string): boolean {
  for (const attrs of startTags(xml, 'sld')) return attrs.get('show') === '0' || attrs.get('show') === 'false';
  return false;
}

// The text runs of a slide or notes part. Field runs (slide numbers, dates), non-first Choice branches, and the
// Fallback copy of alternate content are skipped: they repeat or invent nothing the author wrote. Paragraphs, line
// breaks and table rows end a line; table cells are separated by a tab, and the paragraphs within one cell by a space.
function drawingText(xml: string, maxChars: number): string {
  const chunks: string[] = [];
  let total = 0;
  let inText = false;
  let skipped = 0;
  let cellDepth = 0;
  // Track whether each open <a:tr> row has emitted a cell so tabs separate cells without a trailing tab.
  const rowHasCellStack: boolean[] = [];
  const altStack: Array<{ hasChoice: boolean }> = [];
  const choiceSkippedStack: boolean[] = [];
  let i = 0;
  const push = (s: string) => {
    chunks.push(s);
    total += s.length;
  };
  while (i < xml.length && total < maxChars + 4096) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) break;
    if (lt > i && inText && skipped === 0) push(decodeEntities(xml.slice(i, lt)));
    if (xml.startsWith('<!--', lt)) {
      const close = xml.indexOf('-->', lt + 4);
      if (close === -1) break;
      i = close + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const close = xml.indexOf(']]>', lt + 9);
      if (close === -1) break;
      if (inText && skipped === 0) push(xml.slice(lt + 9, close));
      i = close + 3;
      continue;
    }
    if (xml.startsWith('<?', lt)) {
      const close = xml.indexOf('?>', lt + 2);
      if (close === -1) break;
      i = close + 2;
      continue;
    }
    const gt = xml.indexOf('>', lt + 1);
    if (gt === -1) break;
    const { closing, selfClosing, local } = localTagName(xml.slice(lt + 1, gt));
    if (local === 'AlternateContent') {
      if (closing) {
        if (altStack.length > 0) altStack.pop();
      } else if (!selfClosing) {
        altStack.push({ hasChoice: false });
      }
    } else if (local === 'Choice') {
      if (closing) {
        const wasSkipped = choiceSkippedStack.pop();
        if (wasSkipped && skipped > 0) skipped--;
      } else if (selfClosing) {
        const currentAlt = altStack.at(-1);
        if (currentAlt !== undefined) currentAlt.hasChoice = true;
      } else {
        const currentAlt = altStack.at(-1);
        const skipThisChoice = currentAlt !== undefined && currentAlt.hasChoice;
        if (currentAlt !== undefined) currentAlt.hasChoice = true;
        choiceSkippedStack.push(skipThisChoice);
        if (skipThisChoice) skipped++;
      }
    } else if (local === 'fld' || local === 'Fallback') {
      if (closing) {
        if (skipped > 0) skipped--;
      } else if (!selfClosing) {
        skipped++;
      }
    } else if (local === 't') {
      if (closing) inText = false;
      else if (!selfClosing) inText = true;
    } else if (local === 'tr') {
      if (closing) {
        if (rowHasCellStack.length > 0) rowHasCellStack.pop();
        if (skipped === 0) push('\n');
      } else if (!selfClosing) {
        rowHasCellStack.push(false);
      }
    } else if (local === 'tc') {
      if (closing) {
        if (cellDepth > 0) cellDepth--;
      } else {
        if (skipped === 0 && rowHasCellStack.length > 0) {
          const rowIdx = rowHasCellStack.length - 1;
          if (rowHasCellStack[rowIdx]) push('\t');
          rowHasCellStack[rowIdx] = true;
        }
        if (!selfClosing) cellDepth++;
      }
    } else if (skipped === 0) {
      // Inside a table cell a paragraph ends with a space, so the cell stays on its row.
      if (!closing && local === 'br') push(cellDepth > 0 ? ' ' : '\n');
      else if (closing && local === 'p') push(cellDepth > 0 ? ' ' : '\n');
    }
    i = gt + 1;
  }
  return chunks.join('');
}

// NFC, control characters dropped, runs of spaces folded, blank lines removed, cut within the contract's limit
// without splitting a surrogate pair.
function cleanText(raw: string): string {
  const kept: string[] = [];
  for (const ch of raw.normalize('NFC')) {
    const code = ch.charCodeAt(0);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a) || code === 0x7f) continue;
    kept.push(ch);
  }
  const lines = kept
    .join('')
    .split('\n')
    .map((line) =>
      line
        .split('\t')
        .map((cell) => cell.replace(/ +/g, ' ').trim())
        .join('\t'),
    )
    .filter((line) => line.replace(/\t/g, '') !== '');
  const joined = lines.join('\n');
  const max = EXTRACT_LIMITS.maxTextChars;
  if (joined.length <= max) return joined;
  const last = joined.charCodeAt(max - 1);
  return joined.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max).trimEnd();
}

export interface PptxSlideText {
  page: number;
  text: string;
  notes: string;
  hidden: boolean;
}

export function readPptxPagesText(bytes: Uint8Array): { totalPages: number; pages: PptxSlideText[] } {
  const parts = readZipParts(bytes, isWantedPart, PPTX_LIMITS);
  if (!parts.has(PRESENTATION)) {
    throw new PptxError('Không phải tệp PowerPoint (.pptx) hợp lệ');
  }
  const order = slideOrder(parts);
  const kept = order.slice(0, EXTRACT_LIMITS.maxPdfSignPages);
  const max = EXTRACT_LIMITS.maxTextChars;
  const slides = kept.map((name) => {
    const xml = xmlOf(parts.get(name) as Uint8Array);
    const notesName = notesPartOf(name, parts);
    const notesXml = notesName ? xmlOf(parts.get(notesName) as Uint8Array) : '';
    return {
      text: cleanText(drawingText(xml, max)),
      notes: notesXml === '' ? '' : cleanText(drawingText(notesXml, max)),
      hidden: isHidden(xml),
    };
  });
  const budgeted = waterFillPageBudgets(
    [...slides.map((s) => s.text), ...slides.map((s) => s.notes)],
    DECK_TEXT_MAX_BYTES,
  );
  return {
    totalPages: order.length,
    pages: slides.map((slide, i) => ({
      page: i + 1,
      text: budgeted[i] ?? '',
      notes: budgeted[slides.length + i] ?? '',
      hidden: slide.hidden,
    })),
  };
}
