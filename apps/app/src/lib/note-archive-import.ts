// SPDX-License-Identifier: AGPL-3.0-only
// Client-side Notion ZIP, Markdown (.md/.markdown/.txt), and Word (.docx) importer (#11750, Wave 37D Slice 1).
// Runs 100% in the browser following apps/app/src/lib/xlsx.ts so the kernel image never unpacks untrusted archives
// (External-tenant gate T12). Uses DataView ZIP directory scanning, streaming DecompressionStream('deflate-raw')
// with strict per-entry and aggregate inflation caps, and linear indexOf scanning on word/document.xml.
import {
  MARKDOWN_IMPORT_MAX_NOTES,
  NOTE_BODY_MAX,
  NOTE_TAG_MAX,
  NOTE_TAGS_MAX,
  NOTE_TITLE_MAX,
  NOTEBOOK_NAME_MAX,
  type EnexExistingNoteRef,
  type MarkdownImportCallInput,
  type MarkdownImportNoteInput,
  type MarkdownImportResult,
  type NoteImportSourceKind,
} from '@ludy/kernel-contract';

export const MAX_ARCHIVE_BYTES = 25 * 1024 * 1024;
export const MAX_ENTRY_BYTES = 5 * 1024 * 1024;
export const MAX_TOTAL_INFLATED_BYTES = 40 * 1024 * 1024;
export const MAX_ENTRIES = 500;
export const MAX_IMPORT_NOTES = 500;
export const MAX_IMPORT_BATCH_BYTES = 768 * 1024;
export const MAX_CSV_TABLE_ROWS = 200;
export const MAX_CSV_TABLE_COLS = 30;

export type NoteArchiveErrorCode =
  | 'EMPTY_FILE'
  | 'ARCHIVE_TOO_LARGE'
  | 'ENTRY_TOO_LARGE'
  | 'INFLATED_TOO_LARGE'
  | 'TOO_MANY_ENTRIES'
  | 'INVALID_ARCHIVE'
  | 'ZIP64_UNSUPPORTED'
  | 'ENCRYPTED_ENTRY'
  | 'UNSUPPORTED_COMPRESSION'
  | 'UNSAFE_PATH'
  | 'MACRO_BLOCKED'
  | 'UNSAFE_DOCTYPE'
  | 'UNSUPPORTED_FORMAT'
  | 'INVALID_UTF8'
  | 'NO_NOTES_FOUND'
  | 'NOTE_TOO_LONG';

export interface NoteArchiveImportFailure {
  ok: false;
  code: NoteArchiveErrorCode;
  detail: string;
  subject?: string | undefined;
}

export type NoteArchiveWarningKind =
  | 'skipped_assets'
  | 'skipped_nested_archives'
  | 'truncated_csv_table'
  | 'stripped_remote_images';

export interface NoteArchiveWarning {
  kind: NoteArchiveWarningKind;
  count: number;
}

export interface UnpackedArchiveNote extends MarkdownImportNoteInput {
  tags: string[];
  notebookName: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface NoteArchiveUnpackSuccess {
  ok: true;
  sourceKind: NoteImportSourceKind;
  notes: UnpackedArchiveNote[];
  convertedWikilinks: number;
  strippedRemoteImages: number;
  warnings: NoteArchiveWarning[];
}

export type NoteArchiveUnpackResult = NoteArchiveUnpackSuccess | NoteArchiveImportFailure;

export interface ImportFileInput {
  name: string;
  relativePath?: string | undefined;
  bytes: Uint8Array;
  lastModified?: number | undefined;
}

export interface ArchiveDryRunPreview {
  sourceKind: NoteImportSourceKind;
  notesCount: number;
  tagsCount: number;
  notebooksNew: string[];
  notebooksExisting: string[];
  convertedWikilinks: number;
  duplicateTitles: number;
  strippedRemoteImages: number;
  warnings: NoteArchiveWarning[];
  batchCount: number;
}

function fail(code: NoteArchiveErrorCode, detail: string, subject?: string): NoteArchiveImportFailure {
  return subject ? { ok: false, code, detail, subject } : { ok: false, code, detail };
}

// ---------------------------------------------------------------------------------------------------------------
// Shared string helpers

function stripControlChars(value: string, keepNewlines = false): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (keepNewlines && (code === 0x09 || code === 0x0a)) {
      out += value[i] as string;
      continue;
    }
    if (code <= 0x1f || code === 0x7f) continue;
    out += value[i] as string;
  }
  return out;
}

function cleanSingleLine(value: string, maxLen: number): string {
  return stripControlChars(value.replace(/\s+/g, ' ').trim(), false).slice(0, maxLen).trim();
}

function normalizeTagList(rawTags: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawTags) {
    const cleaned = cleanSingleLine(raw.replace(/^#+/, ''), NOTE_TAG_MAX).toLowerCase();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= NOTE_TAGS_MAX) break;
  }
  return out;
}

function sanitizeIsoTimestamp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  const minMs = Date.UTC(1970, 0, 1);
  const maxMs = Date.now() + 86_400_000;
  if (ms < minMs || ms > maxMs) return null;
  return new Date(ms).toISOString();
}

export function stripNotionIdSuffix(rawName: string): string {
  const trimmed = rawName.trim();
  const stripped = trimmed
    .replace(/\s+[0-9a-f]{32}(?:_all)?$/i, '')
    .replace(/\s+[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:_all)?$/i, '')
    .trim();
  return stripped || trimmed;
}

function extractNotionIdHex(rawName: string): string | null {
  const match = /\s+([0-9a-f]{32})(?:_all)?$/i.exec(rawName.trim());
  return match?.[1]?.toLowerCase() ?? null;
}

function fileExtensionOf(name: string): string {
  const slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
  const base = slash >= 0 ? name.slice(slash + 1) : name;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

function fileStemOf(name: string): string {
  const slash = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
  const base = slash >= 0 ? name.slice(slash + 1) : name;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

function safeDecodeUtf8(bytes: Uint8Array): { ok: true; text: string } | NoteArchiveImportFailure {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (text.includes('\u0000')) {
      return fail('INVALID_UTF8', 'File contains disallowed NUL bytes');
    }
    return { ok: true, text: text.replace(/^\uFEFF/, '') };
  } catch {
    return fail('INVALID_UTF8', 'File is not valid UTF-8 text');
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Fail-closed ZIP reader (DataView + streaming DecompressionStream('deflate-raw'))

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_END = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_ZIP64_EOCD = 0x06064b50;

export interface ArchiveEntry {
  name: string;
  method: number;
  flags: number;
  compressedSize: number;
  size: number;
  dataOffset: number;
  isDirectory: boolean;
}

interface InflateBudget {
  totalInflated: number;
}

const MACRO_PATH_PATTERN = /(^|\/)vbaProject\.bin$|(^|\/)vbaData\.xml$|(^|\/)macrosheets\//i;

function normalizeAndValidateEntryPath(rawBytes: Uint8Array, utf8Flag: boolean): { ok: true; path: string } | NoteArchiveImportFailure {
  for (let i = 0; i < rawBytes.length; i += 1) {
    if (rawBytes[i] === 0) return fail('UNSAFE_PATH', 'Archive entry path contains NUL byte');
  }
  let decoded: string;
  try {
    decoded = new TextDecoder('utf-8', { fatal: utf8Flag }).decode(rawBytes);
  } catch {
    return fail('INVALID_ARCHIVE', 'Archive entry path is not valid UTF-8');
  }
  if (!decoded || decoded.includes('\u0000')) {
    return fail('UNSAFE_PATH', 'Archive entry path is empty or contains NUL');
  }
  if (decoded.startsWith('/') || decoded.startsWith('\\') || /^[A-Za-z]:/.test(decoded)) {
    return fail('UNSAFE_PATH', 'Archive entry uses an absolute path');
  }
  const normalized = decoded.replace(/\\/g, '/');
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg === '..') {
      return fail('UNSAFE_PATH', 'Archive entry contains path traversal segment');
    }
  }
  const cleaned = normalized.replace(/^(?:\.\/)+/, '');
  if (MACRO_PATH_PATTERN.test(cleaned)) {
    return fail('MACRO_BLOCKED', 'Archive contains disallowed macro project files');
  }
  return { ok: true, path: cleaned };
}

export function readArchiveEntries(bytes: Uint8Array): { ok: true; entries: ArchiveEntry[] } | NoteArchiveImportFailure {
  if (bytes.byteLength === 0) return fail('EMPTY_FILE', 'Archive is empty');
  if (bytes.byteLength > MAX_ARCHIVE_BYTES) return fail('ARCHIVE_TOO_LARGE', 'Archive exceeds 25 MiB limit');
  if (bytes.byteLength < 22) return fail('INVALID_ARCHIVE', 'File is too small to be a ZIP archive');

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  const searchFloor = Math.max(0, bytes.byteLength - 22 - 0xffff);
  for (let i = bytes.byteLength - 22; i >= searchFloor; i -= 1) {
    if (view.getUint32(i, true) === SIG_END) {
      const commentLength = view.getUint16(i + 20, true);
      if (i + 22 + commentLength === bytes.byteLength) {
        end = i;
        break;
      }
    }
  }
  if (end < 0) return fail('INVALID_ARCHIVE', 'ZIP end-of-central-directory record not found');

  if (end >= 20 && view.getUint32(end - 20, true) === SIG_ZIP64_LOCATOR) {
    return fail('ZIP64_UNSUPPORTED', 'Zip64 archives are not supported');
  }
  if (end >= 56 && view.getUint32(end - 56, true) === SIG_ZIP64_EOCD) {
    return fail('ZIP64_UNSUPPORTED', 'Zip64 archives are not supported');
  }

  const diskNumber = view.getUint16(end + 4, true);
  const cdDisk = view.getUint16(end + 6, true);
  const diskEntries = view.getUint16(end + 8, true);
  const totalEntries = view.getUint16(end + 10, true);
  const cdSize = view.getUint32(end + 12, true);
  const cdOffset = view.getUint32(end + 16, true);

  if (
    diskNumber === 0xffff ||
    cdDisk === 0xffff ||
    diskEntries === 0xffff ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    return fail('ZIP64_UNSUPPORTED', 'Zip64 archives are not supported');
  }
  if (diskNumber !== 0 || cdDisk !== 0 || diskEntries !== totalEntries) {
    return fail('INVALID_ARCHIVE', 'Multi-disk ZIP archives are not supported');
  }
  if (totalEntries > MAX_ENTRIES) {
    return fail('TOO_MANY_ENTRIES', `Archive contains more than ${MAX_ENTRIES} entries`);
  }
  if (cdOffset + cdSize > end) {
    return fail('INVALID_ARCHIVE', 'Central directory extends beyond archive bounds');
  }

  const entries: ArchiveEntry[] = [];
  let at = cdOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (at + 46 > cdOffset + cdSize || view.getUint32(at, true) !== SIG_CENTRAL) {
      return fail('INVALID_ARCHIVE', 'Corrupt ZIP central directory entry');
    }
    const flags = view.getUint16(at + 8, true);
    if ((flags & 0x0001) !== 0 || (flags & 0x0040) !== 0) {
      return fail('ENCRYPTED_ENTRY', 'Encrypted ZIP entries are not supported');
    }
    const method = view.getUint16(at + 10, true);
    if (method !== 0 && method !== 8) {
      return fail('UNSUPPORTED_COMPRESSION', `Unsupported ZIP compression method ${method}`);
    }
    const compressedSize = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const externalAttrs = view.getUint32(at + 38, true);
    const localOffset = view.getUint32(at + 42, true);

    if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
      return fail('ZIP64_UNSUPPORTED', 'Zip64 entry metadata is not supported');
    }
    if (at + 46 + nameLength + extraLength + commentLength > cdOffset + cdSize) {
      return fail('INVALID_ARCHIVE', 'Truncated ZIP central directory entry');
    }

    const unixMode = (externalAttrs >>> 16) & 0xf000;
    if (unixMode === 0xa000) {
      return fail('UNSAFE_PATH', 'Symbolic link entries inside ZIP archives are not allowed');
    }

    const rawNameBytes = bytes.subarray(at + 46, at + 46 + nameLength);
    const validatedPath = normalizeAndValidateEntryPath(rawNameBytes, (flags & 0x0800) !== 0);
    if (!validatedPath.ok) return validatedPath;

    if (localOffset + 30 > bytes.byteLength || view.getUint32(localOffset, true) !== SIG_LOCAL) {
      return fail('INVALID_ARCHIVE', 'Corrupt ZIP local file header');
    }
    const localFlags = view.getUint16(localOffset + 6, true);
    if ((localFlags & 0x0001) !== 0 || (localFlags & 0x0040) !== 0) {
      return fail('ENCRYPTED_ENTRY', 'Encrypted ZIP entries are not supported');
    }
    const localMethod = view.getUint16(localOffset + 8, true);
    if (localMethod !== method) {
      return fail('INVALID_ARCHIVE', 'Mismatched ZIP local and central compression methods');
    }
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataOffset = localOffset + 30 + localNameLen + localExtraLen;
    if (dataOffset + compressedSize > bytes.byteLength) {
      return fail('INVALID_ARCHIVE', 'Truncated ZIP entry payload');
    }
    if (method === 0 && compressedSize !== size) {
      return fail('INVALID_ARCHIVE', 'Stored ZIP entry compressed and uncompressed sizes do not match');
    }

    entries.push({
      name: validatedPath.path,
      method,
      flags,
      compressedSize,
      size,
      dataOffset,
      isDirectory: validatedPath.path.endsWith('/'),
    });
    at += 46 + nameLength + extraLength + commentLength;
  }

  return { ok: true, entries };
}

async function inflateArchiveEntry(
  bytes: Uint8Array,
  entry: ArchiveEntry,
  budget: InflateBudget,
  maxEntryBytes = MAX_ENTRY_BYTES,
): Promise<{ ok: true; data: Uint8Array } | NoteArchiveImportFailure> {
  if (entry.size > maxEntryBytes) {
    return fail('ENTRY_TOO_LARGE', 'Archive entry exceeds uncompressed size limit');
  }
  if (budget.totalInflated + entry.size > MAX_TOTAL_INFLATED_BYTES) {
    return fail('INFLATED_TOO_LARGE', 'Archive exceeds 40 MiB total uncompressed limit');
  }
  const compressed = bytes.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize);
  if (entry.method === 0) {
    if (compressed.byteLength > maxEntryBytes) {
      return fail('ENTRY_TOO_LARGE', 'Archive entry exceeds uncompressed size limit');
    }
    if (budget.totalInflated + compressed.byteLength > MAX_TOTAL_INFLATED_BYTES) {
      return fail('INFLATED_TOO_LARGE', 'Archive exceeds 40 MiB total uncompressed limit');
    }
    budget.totalInflated += compressed.byteLength;
    const data = new Uint8Array(compressed);
    if (data.byteLength !== compressed.byteLength) {
      return fail('INVALID_ARCHIVE', 'Copied archive entry byteLength mismatch');
    }
    return { ok: true, data };
  }

  if (entry.method !== 8) {
    return fail('UNSUPPORTED_COMPRESSION', `Unsupported ZIP compression method ${entry.method}`);
  }

  const copy = new Uint8Array(compressed);
  const inputStream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      controller.enqueue(copy);
      controller.close();
    },
  });
  const stream = inputStream.pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let entryTotal = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      entryTotal += value.byteLength;
      if (entryTotal > maxEntryBytes) {
        await reader.cancel();
        return fail('ENTRY_TOO_LARGE', 'Archive entry exceeds uncompressed size limit');
      }
      if (budget.totalInflated + entryTotal > MAX_TOTAL_INFLATED_BYTES) {
        await reader.cancel();
        return fail('INFLATED_TOO_LARGE', 'Archive exceeds 40 MiB total uncompressed limit');
      }
      chunks.push(value);
    }
  } catch {
    return fail('INVALID_ARCHIVE', 'Failed to decompress ZIP entry');
  } finally {
    reader.releaseLock();
  }

  budget.totalInflated += entryTotal;
  const out = new Uint8Array(entryTotal);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, data: out };
}

// ---------------------------------------------------------------------------------------------------------------
// DOCX WordprocessingML -> Markdown (strict linear indexOf scanning, fail-closed DOCTYPE/ENTITY check)

const UNSAFE_DECLARATION_PATTERN = /<!(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST|NOTATION)\b/i;

function hasUnsafeDeclaration(text: string): boolean {
  return text.includes('\u0000') || UNSAFE_DECLARATION_PATTERN.test(text);
}

function decodeEntityChars(text: string): string {
  if (!text.includes('&')) return text;
  let out = '';
  let i = 0;
  while (i < text.length) {
    const amp = text.indexOf('&', i);
    if (amp === -1) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, amp);
    const semi = text.indexOf(';', amp + 1);
    if (semi === -1 || semi - amp > 16) {
      out += '&';
      i = amp + 1;
      continue;
    }
    const token = text.slice(amp + 1, semi);
    if (token === 'amp') out += '&';
    else if (token === 'lt') out += '<';
    else if (token === 'gt') out += '>';
    else if (token === 'quot') out += '"';
    else if (token === 'apos') out += "'";
    else if (token.startsWith('#x') || token.startsWith('#X')) {
      const hex = token.slice(2);
      if (/^[0-9a-fA-F]{1,6}$/.test(hex)) {
        const cp = Number.parseInt(hex, 16);
        out += cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '';
      } else {
        out += `&${token};`;
      }
    } else if (token.startsWith('#')) {
      const dec = token.slice(1);
      if (/^[0-9]{1,7}$/.test(dec)) {
        const cp = Number.parseInt(dec, 10);
        out += cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '';
      } else {
        out += `&${token};`;
      }
    } else {
      out += `&${token};`;
    }
    i = semi + 1;
  }
  return out;
}

const ATTR_NAME_START = /[A-Za-z_]/;
const ATTR_NAME_CHAR = /[\w.:-]/;
const ATTR_SPACE = /\s/;

function scanTagAttrs(
  rawTag: string,
  options: { lowerCaseKeys?: boolean; allowUnquoted?: boolean } = {},
): Map<string, string> {
  const out = new Map<string, string>();
  const len = rawTag.length;
  let at = 0;
  while (at < len) {
    if (!ATTR_NAME_START.test(rawTag.charAt(at))) {
      at += 1;
      continue;
    }
    let end = at + 1;
    while (end < len && ATTR_NAME_CHAR.test(rawTag.charAt(end))) end += 1;
    let i = end;
    while (i < len && ATTR_SPACE.test(rawTag.charAt(i))) i += 1;
    if (rawTag.charAt(i) !== '=') {
      at = end;
      continue;
    }
    i += 1;
    while (i < len && ATTR_SPACE.test(rawTag.charAt(i))) i += 1;
    const rawKey = rawTag.slice(at, end);
    const colon = rawKey.indexOf(':');
    const localKey = colon >= 0 ? rawKey.slice(colon + 1) : rawKey;
    const key = options.lowerCaseKeys ? localKey.toLowerCase() : localKey;
    const quote = rawTag.charAt(i);
    if (quote === '"' || quote === "'") {
      const close = rawTag.indexOf(quote, i + 1);
      if (close < 0) {
        at = i + 1;
        continue;
      }
      out.set(key, decodeEntityChars(rawTag.slice(i + 1, close)));
      at = close + 1;
    } else if (options.allowUnquoted && i < len) {
      let valEnd = i;
      while (valEnd < len && !ATTR_SPACE.test(rawTag.charAt(valEnd)) && rawTag.charAt(valEnd) !== '>') {
        valEnd += 1;
      }
      if (valEnd > i && rawTag.charAt(valEnd - 1) === '/' && valEnd === len) {
        valEnd -= 1;
      }
      out.set(key, decodeEntityChars(rawTag.slice(i, valEnd)));
      at = valEnd;
    } else {
      at = i;
    }
  }
  return out;
}

function localTagName(token: string): string {
  const colon = token.indexOf(':');
  return (colon >= 0 ? token.slice(colon + 1) : token).toLowerCase();
}

function readNumberingKinds(numberingText: string): Map<string, boolean> {
  // Maps Word numbering numId -> true when ordered (decimal/letter/roman), false when bullet.
  const abstractOrdered = new Map<string, boolean>();
  const numOrdered = new Map<string, boolean>();
  const orderedFormats = new Set(['decimal', 'lowerletter', 'upperletter', 'lowerroman', 'upperroman']);

  let currentAbstractId: string | null = null;
  let currentNumId: string | null = null;
  let pos = 0;
  while (pos < numberingText.length) {
    const lt = numberingText.indexOf('<', pos);
    if (lt < 0) break;
    if (numberingText.startsWith('<!--', lt)) {
      const end = numberingText.indexOf('-->', lt + 4);
      pos = end < 0 ? numberingText.length : end + 3;
      continue;
    }
    const gt = numberingText.indexOf('>', lt + 1);
    if (gt < 0) break;
    const raw = numberingText.slice(lt + 1, gt).trim();
    pos = gt + 1;
    if (!raw || raw.startsWith('!') || raw.startsWith('?')) continue;

    const isClose = raw.startsWith('/');
    const selfClose = !isClose && raw.endsWith('/');
    const body = isClose ? raw.slice(1).trim() : selfClose ? raw.slice(0, -1).trim() : raw;
    let spaceIdx = -1;
    for (let k = 0; k < body.length; k += 1) {
      if (ATTR_SPACE.test(body.charAt(k))) {
        spaceIdx = k;
        break;
      }
    }
    const name = localTagName(spaceIdx < 0 ? body : body.slice(0, spaceIdx));
    const attrText = spaceIdx < 0 ? '' : body.slice(spaceIdx + 1);

    if (isClose) {
      if (name === 'abstractnum') currentAbstractId = null;
      else if (name === 'num') currentNumId = null;
      continue;
    }

    if (name === 'abstractnum') {
      currentAbstractId = scanTagAttrs(attrText).get('abstractNumId') ?? null;
    } else if (name === 'numfmt' && currentAbstractId !== null && !abstractOrdered.has(currentAbstractId)) {
      const val = (scanTagAttrs(attrText).get('val') ?? '').toLowerCase();
      abstractOrdered.set(currentAbstractId, orderedFormats.has(val));
    } else if (name === 'num') {
      currentNumId = scanTagAttrs(attrText).get('numId') ?? null;
    } else if (name === 'abstractnumid' && currentNumId !== null) {
      const absId = scanTagAttrs(attrText).get('val');
      if (absId !== undefined && abstractOrdered.has(absId)) {
        numOrdered.set(currentNumId, abstractOrdered.get(absId) === true);
      }
    }
  }
  return numOrdered;
}

function headingLevelFromStyle(styleVal: string): number {
  const normalized = styleVal.trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (normalized === 'title') return 1;
  if (normalized === 'subtitle') return 2;
  const match = /^(?:heading|tieude|tiêuđề)([1-6])$/.exec(normalized);
  if (match) return Number(match[1]);
  return 0;
}

function wrapInlineRun(text: string, bold: boolean, italic: boolean): string {
  if (!text) return '';
  if (!bold && !italic) return text;
  const trimmed = text.trim();
  if (!trimmed) return text;
  const leadLen = text.length - text.trimStart().length;
  const trailLen = text.length - text.trimEnd().length;
  const lead = text.slice(0, leadLen);
  const trail = trailLen > 0 ? text.slice(text.length - trailLen) : '';
  const marker = bold && italic ? '***' : bold ? '**' : '*';
  return `${lead}${marker}${trimmed}${marker}${trail}`;
}

function formatMarkdownTable(
  rows: readonly (readonly string[])[],
  maxChars?: number,
): { markdown: string; truncatedByLength: boolean } {
  if (rows.length === 0) return { markdown: '', truncatedByLength: false };
  let colCount = 0;
  for (const row of rows) {
    if (row.length > colCount) colCount = row.length;
  }
  if (colCount === 0) return { markdown: '', truncatedByLength: false };
  const escapeCell = (cell: string) =>
    stripControlChars(
      cell
        .replace(/\r\n?/g, '\n')
        .replace(/\n+/g, ' ')
        .replace(/\s+/g, ' '),
      true,
    )
      .trim()
      .replace(/\|/g, '\\|');

  const lines: string[] = [];
  const header = rows[0] ?? [];
  const headerCells: string[] = [];
  const sepCells: string[] = [];
  for (let c = 0; c < colCount; c += 1) {
    headerCells.push(escapeCell(header[c] ?? ''));
    sepCells.push('---');
  }
  const headerLine = `| ${headerCells.join(' | ')} |`;
  const sepLine = `| ${sepCells.join(' | ')} |`;
  lines.push(headerLine, sepLine);
  let totalChars = headerLine.length + 1 + sepLine.length;
  let truncatedByLength = false;

  for (let r = 1; r < rows.length; r += 1) {
    const row = rows[r] ?? [];
    const cells: string[] = [];
    for (let c = 0; c < colCount; c += 1) {
      cells.push(escapeCell(row[c] ?? ''));
    }
    const line = `| ${cells.join(' | ')} |`;
    if (maxChars !== undefined && totalChars + 1 + line.length > maxChars) {
      truncatedByLength = true;
      break;
    }
    lines.push(line);
    totalChars += 1 + line.length;
  }
  return { markdown: lines.join('\n'), truncatedByLength };
}

export function convertDocxDocumentToMarkdown(
  documentText: string,
  numberingText: string | null = null,
): { ok: true; markdown: string; firstHeading: string | null } | NoteArchiveImportFailure {
  if (hasUnsafeDeclaration(documentText)) {
    return fail('UNSAFE_DOCTYPE', 'Document contains disallowed DOCTYPE or ENTITY declaration');
  }
  if (numberingText !== null && hasUnsafeDeclaration(numberingText)) {
    return fail('UNSAFE_DOCTYPE', 'Document numbering part contains disallowed DOCTYPE or ENTITY declaration');
  }

  const orderedByNumId = numberingText ? readNumberingKinds(numberingText) : new Map<string, boolean>();
  const blocks: string[] = [];
  let firstHeading: string | null = null;

  let inBody = !documentText.includes('<w:body') && !documentText.includes('<body');
  let skipFallbackDepth = 0;
  let tableDepth = 0;
  let tableRows: string[][] = [];
  let currentRow: string[] | null = null;
  let currentCellLines: string[] | null = null;

  interface RunFrame {
    inRunProps: boolean;
    bold: boolean;
    italic: boolean;
    buf: string[];
    inText: boolean;
  }

  interface ParagraphFrame {
    inParagraphProps: boolean;
    inNumProps: boolean;
    heading: number;
    isList: boolean;
    listLevel: number;
    numId: string | null;
    buf: string[];
    runStack: RunFrame[];
  }

  const paragraphStack: ParagraphFrame[] = [];

  const currentParagraph = (): ParagraphFrame | undefined => paragraphStack[paragraphStack.length - 1];
  const currentRun = (): RunFrame | undefined => {
    const p = currentParagraph();
    return p ? p.runStack[p.runStack.length - 1] : undefined;
  };

  const flushRun = (p: ParagraphFrame) => {
    const r = p.runStack.pop();
    if (!r) return;
    if (r.buf.length > 0) {
      p.buf.push(wrapInlineRun(r.buf.join(''), r.bold, r.italic));
    }
  };

  const flushParagraph = () => {
    const p = paragraphStack.pop();
    if (!p) return;
    while (p.runStack.length > 0) flushRun(p);
    const raw = p.buf.join('').replace(/[ \t]+\n/g, '\n').trim();
    if (raw.length > 0) {
      if (paragraphStack.length > 0) {
        // Nested paragraph (for example inside w:txbxContent): emit cleanly as a standalone block without clobbering the outer paragraph.
        blocks.push(raw);
      } else if (tableDepth > 0 && currentCellLines !== null) {
        currentCellLines.push(raw);
      } else if (p.heading > 0) {
        if (firstHeading === null) {
          firstHeading = cleanSingleLine(raw.replace(/[*_`]/g, ''), NOTE_TITLE_MAX) || null;
        }
        blocks.push(`${'#'.repeat(p.heading)} ${raw}`);
      } else if (p.isList) {
        const indent = '  '.repeat(Math.min(Math.max(p.listLevel, 0), 4));
        const ordered = p.numId !== null && orderedByNumId.get(p.numId) === true;
        blocks.push(`${indent}${ordered ? '1.' : '-'} ${raw}`);
      } else {
        blocks.push(raw);
      }
    }
  };

  let pos = 0;
  while (pos < documentText.length) {
    const lt = documentText.indexOf('<', pos);
    const activeRun = skipFallbackDepth === 0 && inBody ? currentRun() : undefined;
    if (lt < 0) {
      if (activeRun && activeRun.inText) {
        activeRun.buf.push(stripControlChars(decodeEntityChars(documentText.slice(pos)), true));
      }
      break;
    }
    if (lt > pos && activeRun && activeRun.inText) {
      activeRun.buf.push(stripControlChars(decodeEntityChars(documentText.slice(pos, lt)), true));
    }
    if (documentText.startsWith('<!--', lt)) {
      const end = documentText.indexOf('-->', lt + 4);
      pos = end < 0 ? documentText.length : end + 3;
      continue;
    }
    if (documentText.startsWith('<![CDATA[', lt)) {
      const end = documentText.indexOf(']]>', lt + 9);
      if (end < 0) break;
      if (activeRun && activeRun.inText) {
        activeRun.buf.push(stripControlChars(documentText.slice(lt + 9, end), true));
      }
      pos = end + 3;
      continue;
    }
    const gt = documentText.indexOf('>', lt + 1);
    if (gt < 0) break;
    const inside = documentText.slice(lt + 1, gt).trim();
    pos = gt + 1;
    if (!inside || inside.startsWith('!') || inside.startsWith('?')) continue;

    const isClose = inside.startsWith('/');
    const selfClose = !isClose && inside.endsWith('/');
    const body = isClose ? inside.slice(1).trim() : selfClose ? inside.slice(0, -1).trim() : inside;
    let spaceIdx = -1;
    for (let k = 0; k < body.length; k += 1) {
      if (ATTR_SPACE.test(body.charAt(k))) {
        spaceIdx = k;
        break;
      }
    }
    const tag = localTagName(spaceIdx < 0 ? body : body.slice(0, spaceIdx));
    const attrText = spaceIdx < 0 ? '' : body.slice(spaceIdx + 1);

    if (tag === 'fallback') {
      if (!isClose && !selfClose) skipFallbackDepth += 1;
      else if (isClose && skipFallbackDepth > 0) skipFallbackDepth -= 1;
      continue;
    }
    if (skipFallbackDepth > 0) continue;

    if (tag === 'body') {
      inBody = !isClose && !selfClose;
      continue;
    }
    if (!inBody) continue;

    if (!isClose) {
      if (tag === 'tbl' && !selfClose) {
        tableDepth += 1;
        if (tableDepth === 1) {
          tableRows = [];
          currentRow = null;
          currentCellLines = null;
        }
        continue;
      }
      if (tag === 'tr' && tableDepth === 1 && !selfClose) {
        currentRow = [];
        continue;
      }
      if (tag === 'tc' && tableDepth === 1 && !selfClose) {
        currentCellLines = [];
        continue;
      }
      if (tag === 'p') {
        if (!selfClose) {
          paragraphStack.push({
            inParagraphProps: false,
            inNumProps: false,
            heading: 0,
            isList: false,
            listLevel: 0,
            numId: null,
            buf: [],
            runStack: [],
          });
        }
        continue;
      }
      const p = currentParagraph();
      if (!p) continue;
      if (tag === 'ppr' && !selfClose) {
        p.inParagraphProps = true;
        continue;
      }
      if (p.inParagraphProps) {
        if (tag === 'pstyle') {
          const val = scanTagAttrs(attrText).get('val') ?? '';
          const level = headingLevelFromStyle(val);
          if (level > 0) p.heading = level;
        } else if (tag === 'numpr') {
          p.isList = true;
          if (!selfClose) p.inNumProps = true;
        } else if (p.inNumProps && tag === 'ilvl') {
          const parsed = Number.parseInt(scanTagAttrs(attrText).get('val') ?? '0', 10);
          if (Number.isFinite(parsed) && parsed >= 0) p.listLevel = parsed;
        } else if (p.inNumProps && tag === 'numid') {
          const val = scanTagAttrs(attrText).get('val');
          if (val && val !== '0') p.numId = val;
          else if (val === '0') p.isList = false;
        }
        continue;
      }
      if (tag === 'r' && !selfClose) {
        p.runStack.push({
          inRunProps: false,
          bold: false,
          italic: false,
          buf: [],
          inText: false,
        });
        continue;
      }
      const r = p.runStack[p.runStack.length - 1];
      if (!r) continue;
      if (tag === 'rpr' && !selfClose) {
        r.inRunProps = true;
        continue;
      }
      if (r.inRunProps) {
        if (tag === 'b') {
          const val = (scanTagAttrs(attrText).get('val') ?? 'true').toLowerCase();
          r.bold = val !== '0' && val !== 'false';
        } else if (tag === 'i') {
          const val = (scanTagAttrs(attrText).get('val') ?? 'true').toLowerCase();
          r.italic = val !== '0' && val !== 'false';
        }
        continue;
      }
      if (tag === 't' && !selfClose) {
        r.inText = true;
        continue;
      }
      if (tag === 'br' || tag === 'cr') {
        r.buf.push('\n');
        continue;
      }
      if (tag === 'tab') {
        r.buf.push(' ');
        continue;
      }
    } else {
      const p = currentParagraph();
      const r = p ? p.runStack[p.runStack.length - 1] : undefined;
      if (tag === 't' && r) {
        r.inText = false;
      } else if (tag === 'rpr' && r) {
        r.inRunProps = false;
      } else if (tag === 'r' && p && p.runStack.length > 0) {
        flushRun(p);
      } else if (tag === 'numpr' && p) {
        p.inNumProps = false;
      } else if (tag === 'ppr' && p) {
        p.inParagraphProps = false;
      } else if (tag === 'p' && paragraphStack.length > 0) {
        flushParagraph();
      } else if (tag === 'tc' && tableDepth === 1 && currentRow !== null) {
        currentRow.push((currentCellLines ?? []).join(' '));
        currentCellLines = null;
      } else if (tag === 'tr' && tableDepth === 1 && currentRow !== null) {
        if (currentRow.some((cell) => cell.trim().length > 0)) {
          tableRows.push(currentRow);
        }
        currentRow = null;
      } else if (tag === 'tbl' && tableDepth > 0) {
        tableDepth -= 1;
        if (tableDepth === 0) {
          const rendered = formatMarkdownTable(tableRows).markdown;
          if (rendered) blocks.push(rendered);
          tableRows = [];
        }
      }
    }
  }

  // Group adjacent list items cleanly with single newlines, other blocks with double newlines.
  const out: string[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i] as string;
    const isList = /^\s*(?:-|\d+\.) /.test(block);
    const prev = i > 0 ? (blocks[i - 1] as string) : '';
    const prevIsList = i > 0 && /^\s*(?:-|\d+\.) /.test(prev);
    if (i > 0) out.push(isList && prevIsList ? '\n' : '\n\n');
    out.push(block);
  }
  const markdown = out.join('').trim();
  if (markdown.length > NOTE_BODY_MAX) {
    return fail('NOTE_TOO_LONG', 'Converted DOCX body exceeds 100,000 characters');
  }
  return { ok: true, markdown, firstHeading };
}

export async function extractDocxBody(
  bytes: Uint8Array,
  filename: string,
  options: { notebookName?: string | null; updatedAt?: string | null; budget?: InflateBudget } = {},
): Promise<{ ok: true; note: UnpackedArchiveNote } | NoteArchiveImportFailure> {
  const entriesRes = readArchiveEntries(bytes);
  if (!entriesRes.ok) return entriesRes;

  const docEntry =
    entriesRes.entries.find((e) => !e.isDirectory && e.name === 'word/document.xml') ??
    entriesRes.entries.find((e) => !e.isDirectory && e.name.toLowerCase() === 'word/document.xml');
  if (!docEntry) {
    return fail('INVALID_ARCHIVE', 'DOCX archive does not contain word/document.xml');
  }

  const budget: InflateBudget = options.budget ?? { totalInflated: 0 };
  const docInflated = await inflateArchiveEntry(bytes, docEntry, budget);
  if (!docInflated.ok) return docInflated;
  const docText = safeDecodeUtf8(docInflated.data);
  if (!docText.ok) return docText;

  const numEntry = entriesRes.entries.find(
    (e) => !e.isDirectory && e.name.toLowerCase() === 'word/numbering.xml',
  );
  let numText: string | null = null;
  if (numEntry) {
    const numInflated = await inflateArchiveEntry(bytes, numEntry, budget);
    if (!numInflated.ok) return numInflated;
    const decodedNum = safeDecodeUtf8(numInflated.data);
    if (!decodedNum.ok) return decodedNum;
    numText = decodedNum.text;
  }

  const converted = convertDocxDocumentToMarkdown(docText.text, numText);
  if (!converted.ok) {
    if (converted.code === 'NOTE_TOO_LONG' && !converted.subject) {
      return fail('NOTE_TOO_LONG', converted.detail, filename);
    }
    return converted;
  }

  const stemTitle = cleanSingleLine(stripNotionIdSuffix(fileStemOf(filename)), NOTE_TITLE_MAX);
  const title = stemTitle || converted.firstHeading || 'Untitled document';
  const notebookName = options.notebookName ? cleanSingleLine(options.notebookName, NOTEBOOK_NAME_MAX) || null : null;
  const updatedAt = sanitizeIsoTimestamp(options.updatedAt);

  return {
    ok: true,
    note: {
      title,
      body: converted.markdown,
      tags: [],
      notebookName,
      createdAt: updatedAt,
      updatedAt,
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Notion CSV -> bounded Markdown pipe table

export function convertNotionCsvToTable(rawCsv: string): {
  markdown: string;
  rowCount: number;
  truncated: boolean;
} {
  const text = rawCsv.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  let truncated = false;

  const pushCell = () => {
    if (row.length < MAX_CSV_TABLE_COLS) {
      row.push(cell);
    } else {
      truncated = true;
    }
    cell = '';
  };

  const pushRow = () => {
    if (row.length === 1 && row[0] === '' && rows.length > 0) {
      row = [];
      return;
    }
    if (rows.length < MAX_CSV_TABLE_ROWS + 1) {
      rows.push(row);
    } else {
      truncated = true;
    }
    row = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (inQuotes) {
      if (ch === '"') {
        if (text.charAt(i + 1) === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      pushCell();
    } else if (ch === '\r') {
      if (text.charAt(i + 1) === '\n') i += 1;
      pushCell();
      pushRow();
      if (rows.length >= MAX_CSV_TABLE_ROWS + 1 && truncated) break;
    } else if (ch === '\n') {
      pushCell();
      pushRow();
      if (rows.length >= MAX_CSV_TABLE_ROWS + 1 && truncated) break;
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    pushCell();
    pushRow();
  }

  const nonEmptyRows = rows.filter((r) => r.some((c) => c.trim().length > 0));
  if (nonEmptyRows.length === 0) {
    return { markdown: '', rowCount: 0, truncated: false };
  }

  const footer = `\n\n_Table truncated to fit ${MAX_CSV_TABLE_ROWS} rows, ${MAX_CSV_TABLE_COLS} columns, and 100,000 characters._`;
  const formatted = formatMarkdownTable(nonEmptyRows, NOTE_BODY_MAX - footer.length);
  const wasTruncated = truncated || formatted.truncatedByLength;
  const renderedRowCount = Math.max(0, formatted.markdown.split('\n').length - 2);
  let table = formatted.markdown;
  if (wasTruncated) {
    table += footer;
  }
  return {
    markdown: table,
    rowCount: renderedRowCount,
    truncated: wasTruncated,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Markdown frontmatter extraction, remote image stripping, and relative .md -> [[Title]] wikilink rewriting

interface MarkdownMeta {
  title: string | null;
  tags: string[];
  createdAt: string | null;
  updatedAt: string | null;
  body: string;
}

function extractFrontmatter(rawText: string): MarkdownMeta {
  const normalized = rawText.replace(/\r\n?/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { title: null, tags: [], createdAt: null, updatedAt: null, body: normalized };
  }
  const endIdx = normalized.indexOf('\n---', 4);
  if (endIdx < 0) {
    return { title: null, tags: [], createdAt: null, updatedAt: null, body: normalized };
  }
  const afterClose = normalized.slice(endIdx + 4);
  if (afterClose.length > 0 && afterClose[0] !== '\n') {
    return { title: null, tags: [], createdAt: null, updatedAt: null, body: normalized };
  }

  const headerLines = normalized.slice(4, endIdx).split('\n');
  let title: string | null = null;
  const tags: string[] = [];
  let createdAt: string | null = null;
  let updatedAt: string | null = null;
  let readingTagList = false;
  let preservingCurrentList = false;
  let recognizedKeyCount = 0;
  const preservedLines: string[] = [];

  const unquote = (val: string) => {
    const t = val.trim();
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
      return t.slice(1, -1).trim();
    }
    return t;
  };

  for (const line of headerLines) {
    if (line.trim() === '') continue;
    if (readingTagList) {
      const listMatch = /^\s*-\s+(.+)$/.exec(line);
      if (listMatch) {
        tags.push(unquote(listMatch[1] as string));
        continue;
      }
      readingTagList = false;
    }
    if (/^\s*-\s+/.test(line)) {
      if (preservingCurrentList) {
        preservedLines.push(line);
        continue;
      }
      // Orphan bullet list inside `---` block indicates prose, not YAML frontmatter; keep full text intact.
      return { title: null, tags: [], createdAt: null, updatedAt: null, body: normalized };
    }
    preservingCurrentList = false;
    const kvMatch = /^([A-Za-z_][\w-]*)\s*:(.*)$/.exec(line);
    if (!kvMatch) {
      // Ordinary prose between horizontal rules (`---`) is not YAML frontmatter; keep full text intact.
      return { title: null, tags: [], createdAt: null, updatedAt: null, body: normalized };
    }
    const key = (kvMatch[1] as string).toLowerCase();
    const rawVal = (kvMatch[2] as string).trim();
    if (key === 'title' && rawVal) {
      const parsedTitle = cleanSingleLine(unquote(rawVal), NOTE_TITLE_MAX) || null;
      if (parsedTitle !== null) {
        title = parsedTitle;
        recognizedKeyCount += 1;
      } else {
        preservedLines.push(line);
      }
    } else if (key === 'tags' || key === 'tag') {
      recognizedKeyCount += 1;
      if (!rawVal) {
        readingTagList = true;
      } else if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
        for (const item of rawVal.slice(1, -1).split(',')) {
          const cleaned = unquote(item);
          if (cleaned) tags.push(cleaned);
        }
      } else {
        for (const item of rawVal.split(',')) {
          const cleaned = unquote(item);
          if (cleaned) tags.push(cleaned);
        }
      }
    } else if ((key === 'created' || key === 'created_at' || key === 'createdat' || key === 'date') && rawVal) {
      const parsed = sanitizeIsoTimestamp(unquote(rawVal));
      if (parsed !== null) {
        createdAt = parsed;
        recognizedKeyCount += 1;
      } else {
        preservedLines.push(line);
      }
    } else if ((key === 'updated' || key === 'updated_at' || key === 'updatedat') && rawVal) {
      const parsed = sanitizeIsoTimestamp(unquote(rawVal));
      if (parsed !== null) {
        updatedAt = parsed;
        recognizedKeyCount += 1;
      } else {
        preservedLines.push(line);
      }
    } else {
      // Preserve unrecognized metadata keys (e.g. Obsidian status/owner/aliases) so user content is never lost.
      preservedLines.push(line);
      if (!rawVal) preservingCurrentList = true;
    }
  }

  if (recognizedKeyCount === 0) {
    return { title: null, tags: [], createdAt: null, updatedAt: null, body: normalized };
  }

  const remainingBody = afterClose.startsWith('\n') ? afterClose.slice(1) : afterClose;
  const body =
    preservedLines.length > 0
      ? `\`\`\`yaml\n${preservedLines.join('\n')}\n\`\`\`${remainingBody.trim().length > 0 ? `\n\n${remainingBody}` : ''}`
      : remainingBody;

  return {
    title,
    tags: normalizeTagList(tags),
    createdAt,
    updatedAt,
    body,
  };
}

function firstMarkdownHeading(body: string): string | null {
  const lines = body.split('\n');
  for (let i = 0; i < Math.min(lines.length, 20); i += 1) {
    const line = (lines[i] ?? '').trim();
    if (!line) continue;
    const match = /^#\s+(.+)$/.exec(line);
    if (match) return cleanSingleLine(match[1] as string, NOTE_TITLE_MAX) || null;
    break;
  }
  return null;
}

function resolveRelativeArchivePath(fromPath: string, target: string): string | null {
  const cleanTarget = target.split('#')[0]?.split('?')[0]?.trim() ?? '';
  if (!cleanTarget) return null;
  let decoded = cleanTarget;
  try {
    decoded = decodeURIComponent(cleanTarget);
  } catch {
    // Keep original target when percent-encoding is malformed.
  }
  const normalizedTarget = decoded.replace(/\\/g, '/');
  if (normalizedTarget.startsWith('/') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(normalizedTarget)) {
    return null;
  }

  const fromSlash = fromPath.lastIndexOf('/');
  const baseParts = fromSlash >= 0 ? fromPath.slice(0, fromSlash).split('/').filter(Boolean) : [];
  const relParts = normalizedTarget.split('/');
  const stack = [...baseParts];
  for (const part of relParts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack.join('/');
}

function fenceMarkerOf(line: string): { char: '`' | '~'; len: number } | null {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === ' ') i += 1;
  const ch = line[i];
  if (ch !== '`' && ch !== '~') return null;
  let len = 0;
  while (i + len < line.length && line[i + len] === ch) len += 1;
  if (len < 3) return null;
  if (ch === '`') {
    for (let k = i + len; k < line.length; k += 1) {
      if (line[k] === '`') return null;
    }
  }
  return { char: ch, len };
}

function isClosingFence(line: string, fence: { char: '`' | '~'; len: number }): boolean {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === ' ') i += 1;
  let len = 0;
  while (i + len < line.length && line[i + len] === fence.char) len += 1;
  if (len < fence.len) return false;
  for (let k = i + len; k < line.length; k += 1) {
    if (line[k] !== ' ' && line[k] !== '\t') return false;
  }
  return true;
}

function isRemoteImageUrl(rawTarget: string): boolean {
  const decoded = decodeEntityChars(rawTarget);
  const trimmed = stripControlChars(decoded, false).trim().replace(/^<|>$/g, '');
  const token = trimmed.split(/\s+/)[0] ?? '';
  return /^(?:https?:\/\/|\/\/)/i.test(token);
}

function isUnsafeSchemeUrl(rawTarget: string): boolean {
  const decoded = decodeEntityChars(rawTarget);
  const trimmed = decoded.trim().replace(/^<|>$/g, '');
  const compact = stripControlChars(trimmed, false).replace(/\s+/g, '');
  return /^(?:javascript|vbscript|data):/i.test(compact);
}

function wikilinkCompatibleTitle(title: string): string | null {
  if (/[[\]|]/.test(title)) return null;
  const cleaned = cleanSingleLine(title, NOTE_TITLE_MAX);
  return cleaned.length > 0 ? cleaned : null;
}

function stripRawHtmlRemoteImages(line: string): { line: string; stripped: number } {
  const lower = line.toLowerCase();
  if (!lower.includes('<img')) return { line, stripped: 0 };
  let out = '';
  let pos = 0;
  let stripped = 0;
  while (pos < line.length) {
    const idx = lower.indexOf('<img', pos);
    if (idx < 0) {
      out += line.slice(pos);
      break;
    }
    const nextChar = line.charAt(idx + 4);
    if (nextChar && !/[\s/>]/.test(nextChar)) {
      out += line.slice(pos, idx + 4);
      pos = idx + 4;
      continue;
    }
    const gt = line.indexOf('>', idx + 4);
    if (gt < 0) {
      out += line.slice(pos);
      break;
    }
    const tagBody = line.slice(idx + 4, gt);
    const attrs = scanTagAttrs(tagBody, { lowerCaseKeys: true, allowUnquoted: true });
    const src = attrs.get('src') ?? attrs.get('data-src') ?? '';
    if (isRemoteImageUrl(src) || isUnsafeSchemeUrl(src)) {
      out += line.slice(pos, idx);
      stripped += 1;
      const alt = cleanSingleLine(attrs.get('alt') ?? '', 120);
      if (alt && !/^https?:\/\//i.test(alt)) {
        out += `[Image: ${alt.replace(/[[\]]/g, '')}]`;
      }
      pos = gt + 1;
    } else {
      out += line.slice(pos, gt + 1);
      pos = gt + 1;
    }
  }
  return { line: out, stripped };
}

const MAX_MD_LINK_LABEL_LEN = 512;
const MAX_MD_LINK_TARGET_LEN = 2048;

function rewriteMarkdownLinksAndImages(
  body: string,
  sourcePath: string,
  pathToTitle: ReadonlyMap<string, string>,
  notionIdToTitle: ReadonlyMap<string, string>,
  ambiguousTitles: ReadonlySet<string> = new Set(),
): { body: string; convertedWikilinks: number; strippedRemoteImages: number } {
  const lines = body.split('\n');
  let activeFence: { char: '`' | '~'; len: number } | null = null;
  let convertedWikilinks = 0;
  let strippedRemoteImages = 0;

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const rawLine = lines[lineIdx] ?? '';
    if (activeFence !== null) {
      if (isClosingFence(rawLine, activeFence)) activeFence = null;
      continue;
    }
    const opened = fenceMarkerOf(rawLine);
    if (opened !== null) {
      activeFence = opened;
      continue;
    }

    const htmlCleaned = stripRawHtmlRemoteImages(rawLine);
    let line = htmlCleaned.line;
    strippedRemoteImages += htmlCleaned.stripped;

    const lastCloseBracket = line.lastIndexOf('](');
    const lastCloseParen = lastCloseBracket >= 0 ? line.lastIndexOf(')') : -1;
    if (lastCloseBracket < 0 || lastCloseParen <= lastCloseBracket + 1) {
      lines[lineIdx] = line;
      continue;
    }

    let out = '';
    let i = 0;
    while (i < line.length) {
      if (i > lastCloseBracket) {
        out += line.slice(i);
        break;
      }
      const ch = line.charAt(i);
      if (ch === '`') {
        let ticks = 1;
        while (i + ticks < line.length && line.charAt(i + ticks) === '`') ticks += 1;
        const delim = '`'.repeat(ticks);
        const close = line.indexOf(delim, i + ticks);
        if (close >= 0) {
          out += line.slice(i, close + ticks);
          i = close + ticks;
          continue;
        }
        out += delim;
        i += ticks;
        continue;
      }

      const isImage = ch === '!' && line.charAt(i + 1) === '[';
      const isLink = ch === '[' && line.charAt(i + 1) !== '[';
      if (isImage || isLink) {
        const bracketStart = isImage ? i + 1 : i;
        const labelLimit = Math.min(line.length, bracketStart + 1 + MAX_MD_LINK_LABEL_LEN);
        let closeBracket = -1;
        for (let k = bracketStart + 1; k < labelLimit; k += 1) {
          if (line.charAt(k) === ']') {
            closeBracket = k;
            break;
          }
        }
        if (closeBracket > bracketStart && line.charAt(closeBracket + 1) === '(') {
          // Find matching ')' within bounded target length to stay O(n) on adversarial lines.
          let depth = 1;
          let p = closeBracket + 2;
          const targetLimit = Math.min(lastCloseParen + 1, closeBracket + 2 + MAX_MD_LINK_TARGET_LEN);
          while (p < targetLimit && depth > 0) {
            const pc = line.charAt(p);
            if (pc === '\\' && p + 1 < targetLimit) {
              p += 2;
              continue;
            }
            if (pc === '(') depth += 1;
            else if (pc === ')') depth -= 1;
            if (depth > 0) p += 1;
          }
          if (depth === 0) {
            const label = line.slice(bracketStart + 1, closeBracket);
            const rawTarget = line.slice(closeBracket + 2, p).trim();
            const targetUrl = (rawTarget.startsWith('<') && rawTarget.includes('>')
              ? rawTarget.slice(1, rawTarget.indexOf('>'))
              : rawTarget.split(/\s+/)[0]) ?? '';

            if (isImage) {
              if (isRemoteImageUrl(targetUrl) || isUnsafeSchemeUrl(targetUrl)) {
                strippedRemoteImages += 1;
                const cleanAlt = cleanSingleLine(label, 120);
                if (cleanAlt && !/^https?:\/\//i.test(cleanAlt)) {
                  out += `[Image: ${cleanAlt.replace(/[[\]]/g, '')}]`;
                }
                i = p + 1;
                continue;
              }
            } else {
              if (isUnsafeSchemeUrl(targetUrl)) {
                out += label;
                i = p + 1;
                continue;
              }
              const resolved = resolveRelativeArchivePath(sourcePath, targetUrl);
              if (resolved !== null) {
                let matchedTitle = pathToTitle.get(resolved.toLowerCase());
                if (matchedTitle === undefined) {
                  const targetExt = fileExtensionOf(resolved);
                  if (targetExt === '.md' || targetExt === '.markdown' || targetExt === '.csv') {
                    const hexId = extractNotionIdHex(fileStemOf(resolved));
                    if (hexId !== null) matchedTitle = notionIdToTitle.get(hexId);
                  }
                }
                if (matchedTitle !== undefined && !ambiguousTitles.has(matchedTitle.trim().toLowerCase())) {
                  const safeTitle = wikilinkCompatibleTitle(matchedTitle);
                  if (safeTitle !== null) {
                    out += `[[${safeTitle}]]`;
                    convertedWikilinks += 1;
                    i = p + 1;
                    continue;
                  }
                }
              }
            }
          }
        }
      }

      out += ch;
      i += 1;
    }

    line = out;
    lines[lineIdx] = line;
  }

  return {
    body: lines.join('\n'),
    convertedWikilinks,
    strippedRemoteImages,
  };
}

export function normalizeImportedMarkdown(
  rawText: string,
  filename: string,
  options: {
    sourcePath?: string;
    notebookName?: string | null;
    updatedAt?: string | null;
    pathToTitle?: ReadonlyMap<string, string>;
    notionIdToTitle?: ReadonlyMap<string, string>;
    ambiguousTitles?: ReadonlySet<string>;
  } = {},
): { ok: true; note: UnpackedArchiveNote; convertedWikilinks: number; strippedRemoteImages: number } | NoteArchiveImportFailure {
  if (rawText.includes('\u0000')) {
    return fail('INVALID_UTF8', 'Markdown file contains disallowed NUL bytes');
  }
  if (rawText.length > NOTE_BODY_MAX * 4) {
    return fail('NOTE_TOO_LONG', `Markdown file "${filename}" exceeds maximum allowed length`, filename);
  }
  const meta = extractFrontmatter(rawText.replace(/^\uFEFF/, ''));
  const stemTitle = cleanSingleLine(stripNotionIdSuffix(fileStemOf(filename)), NOTE_TITLE_MAX);
  const title = meta.title ?? (stemTitle || firstMarkdownHeading(meta.body) || 'Untitled note');

  const rewritten = rewriteMarkdownLinksAndImages(
    meta.body,
    options.sourcePath ?? filename,
    options.pathToTitle ?? new Map(),
    options.notionIdToTitle ?? new Map(),
    options.ambiguousTitles,
  );
  const body = stripControlChars(rewritten.body, true).trim();
  if (body.length > NOTE_BODY_MAX) {
    return fail('NOTE_TOO_LONG', `Note "${title}" exceeds 100,000 characters`, title);
  }

  const fallbackUpdated = sanitizeIsoTimestamp(options.updatedAt);
  const createdAt = meta.createdAt ?? fallbackUpdated;
  const updatedAt = meta.updatedAt ?? fallbackUpdated ?? createdAt;
  const notebookName = options.notebookName ? cleanSingleLine(options.notebookName, NOTEBOOK_NAME_MAX) || null : null;

  return {
    ok: true,
    note: {
      title,
      body,
      tags: meta.tags,
      notebookName,
      createdAt,
      updatedAt,
    },
    convertedWikilinks: rewritten.convertedWikilinks,
    strippedRemoteImages: rewritten.strippedRemoteImages,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Notion ZIP unpacker

function isIgnoredArchivePath(path: string): boolean {
  const lower = path.toLowerCase();
  if (lower.startsWith('__macosx/') || lower.includes('/__macosx/')) return true;
  const base = path.slice(path.lastIndexOf('/') + 1);
  return base === '.DS_Store' || base.startsWith('._');
}

function unwrapSingleExportRoot(paths: readonly string[]): string {
  if (paths.length === 0) return '';
  const firstSlash = (paths[0] ?? '').indexOf('/');
  if (firstSlash <= 0) return '';
  const prefix = (paths[0] as string).slice(0, firstSlash + 1);
  const rootName = prefix.slice(0, -1);
  const isWrapper = /^Export(?:Block)?-[0-9a-f-]+$/i.test(rootName);
  if (!isWrapper) return '';
  if (paths.every((p) => p.startsWith(prefix))) return prefix;
  return '';
}

function notebookNameFromRelativePath(relPath: string): string | null {
  const parts = relPath.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const top = stripNotionIdSuffix(parts[0] as string);
  return cleanSingleLine(top, NOTEBOOK_NAME_MAX) || null;
}

export async function unpackNotionArchive(
  bytes: Uint8Array,
  depth = 0,
  budget: InflateBudget = { totalInflated: 0 },
): Promise<NoteArchiveUnpackResult> {
  const entriesRes = readArchiveEntries(bytes);
  if (!entriesRes.ok) return entriesRes;

  const fileEntries = entriesRes.entries.filter((e) => !e.isDirectory && !isIgnoredArchivePath(e.name));
  if (fileEntries.length === 0) {
    return fail('NO_NOTES_FOUND', 'Archive does not contain any importable notes');
  }

  const mdOrCsvEntries = fileEntries.filter((e) => {
    const ext = fileExtensionOf(e.name);
    return ext === '.md' || ext === '.markdown' || ext === '.csv';
  });
  const nestedZipEntries = fileEntries.filter((e) => fileExtensionOf(e.name) === '.zip');

  // Real Notion workspace exports wrap content inside one inner Export-<uuid>.zip (up to 25 MiB).
  // Allow exactly one bounded nesting level while enforcing the shared 40 MiB inflation budget and all guards.
  if (mdOrCsvEntries.length === 0 && nestedZipEntries.length === 1 && depth === 0) {
    const innerInflated = await inflateArchiveEntry(bytes, nestedZipEntries[0]!, budget, MAX_ARCHIVE_BYTES);
    if (!innerInflated.ok) return innerInflated;
    return unpackNotionArchive(innerInflated.data, depth + 1, budget);
  }

  if (mdOrCsvEntries.length === 0) {
    return fail('NO_NOTES_FOUND', 'Archive does not contain any Markdown or CSV notes');
  }

  let skippedAssets = 0;
  let skippedNestedArchives = 0;
  for (const entry of fileEntries) {
    const ext = fileExtensionOf(entry.name);
    if (ext === '.md' || ext === '.markdown' || ext === '.csv') continue;
    if (ext === '.zip') skippedNestedArchives += 1;
    else skippedAssets += 1;
  }

  // Deduplicate Notion paired CSV files (`DB <32hex>.csv` + `DB <32hex>_all.csv`): prefer `_all.csv`.
  const csvAllKeys = new Set<string>();
  for (const entry of mdOrCsvEntries) {
    if (fileExtensionOf(entry.name) === '.csv' && /_all\.csv$/i.test(entry.name)) {
      csvAllKeys.add(entry.name.replace(/_all\.csv$/i, '.csv').toLowerCase());
    }
  }
  const activeEntries = mdOrCsvEntries.filter((entry) => {
    if (fileExtensionOf(entry.name) === '.csv' && csvAllKeys.has(entry.name.toLowerCase())) {
      return false;
    }
    return true;
  });

  if (activeEntries.length > MAX_IMPORT_NOTES) {
    return fail('TOO_MANY_ENTRIES', `Archive contains more than ${MAX_IMPORT_NOTES} notes`);
  }

  const exportRootPrefix = unwrapSingleExportRoot(activeEntries.map((e) => e.name));
  const strippedPathOf = (name: string) =>
    exportRootPrefix && name.startsWith(exportRootPrefix) ? name.slice(exportRootPrefix.length) : name;

  interface StagedEntry {
    kind: 'markdown' | 'csv';
    archivePath: string;
    relPath: string;
    rawText: string;
    title: string;
    notebookName: string | null;
  }

  const staged: StagedEntry[] = [];
  const pathToTitle = new Map<string, string>();
  const notionIdToTitle = new Map<string, string>();
  const titleCounts = new Map<string, number>();

  for (const entry of activeEntries) {
    const inflated = await inflateArchiveEntry(bytes, entry, budget);
    if (!inflated.ok) return inflated;
    const decoded = safeDecodeUtf8(inflated.data);
    if (!decoded.ok) return decoded;

    const ext = fileExtensionOf(entry.name);
    const kind: 'markdown' | 'csv' = ext === '.csv' ? 'csv' : 'markdown';
    const relPath = strippedPathOf(entry.name);
    const stem = fileStemOf(relPath);
    const stemTitle = cleanSingleLine(stripNotionIdSuffix(stem), NOTE_TITLE_MAX);
    const frontmatter = kind === 'markdown' ? extractFrontmatter(decoded.text) : null;
    const title =
      frontmatter?.title ??
      (stemTitle || (frontmatter !== null ? firstMarkdownHeading(frontmatter.body) : null) || 'Untitled note');
    const notebookName = notebookNameFromRelativePath(relPath);

    staged.push({
      kind,
      archivePath: entry.name,
      relPath,
      rawText: decoded.text,
      title,
      notebookName,
    });
    pathToTitle.set(entry.name.toLowerCase(), title);
    pathToTitle.set(relPath.toLowerCase(), title);
    const titleKey = title.trim().toLowerCase();
    titleCounts.set(titleKey, (titleCounts.get(titleKey) ?? 0) + 1);
    const hexId = extractNotionIdHex(stem);
    if (hexId !== null && !notionIdToTitle.has(hexId)) {
      notionIdToTitle.set(hexId, title);
    }
  }

  const ambiguousTitles = new Set<string>();
  for (const [key, count] of titleCounts) {
    if (count > 1) ambiguousTitles.add(key);
  }

  const notes: UnpackedArchiveNote[] = [];
  let convertedWikilinks = 0;
  let strippedRemoteImages = 0;
  let truncatedCsvCount = 0;

  for (const item of staged) {
    if (item.kind === 'csv') {
      const converted = convertNotionCsvToTable(item.rawText);
      if (converted.truncated) truncatedCsvCount += 1;
      if (converted.markdown.length > NOTE_BODY_MAX) {
        return fail('NOTE_TOO_LONG', `Converted CSV table "${item.title}" exceeds 100,000 characters`, item.title);
      }
      notes.push({
        title: item.title,
        body: converted.markdown,
        tags: [],
        notebookName: item.notebookName,
        createdAt: null,
        updatedAt: null,
      });
    } else {
      const normalized = normalizeImportedMarkdown(item.rawText, item.relPath, {
        sourcePath: item.archivePath,
        notebookName: item.notebookName,
        pathToTitle,
        notionIdToTitle,
        ambiguousTitles,
      });
      if (!normalized.ok) return normalized;
      notes.push(normalized.note);
      convertedWikilinks += normalized.convertedWikilinks;
      strippedRemoteImages += normalized.strippedRemoteImages;
    }
  }

  if (notes.length === 0) {
    return fail('NO_NOTES_FOUND', 'Archive does not contain any importable notes');
  }

  const warnings: NoteArchiveWarning[] = [];
  if (skippedAssets > 0) warnings.push({ kind: 'skipped_assets', count: skippedAssets });
  if (skippedNestedArchives > 0) warnings.push({ kind: 'skipped_nested_archives', count: skippedNestedArchives });
  if (truncatedCsvCount > 0) warnings.push({ kind: 'truncated_csv_table', count: truncatedCsvCount });
  if (strippedRemoteImages > 0) warnings.push({ kind: 'stripped_remote_images', count: strippedRemoteImages });

  return {
    ok: true,
    sourceKind: 'notion_zip',
    notes,
    convertedWikilinks,
    strippedRemoteImages,
    warnings,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Unified multi-file entry point (Notion ZIP, .docx, .md / .markdown / .txt)

const SUPPORTED_EXTENSIONS = new Set(['.zip', '.docx', '.md', '.markdown', '.txt']);

export function isSupportedImportFilename(filename: string): boolean {
  return SUPPORTED_EXTENSIONS.has(fileExtensionOf(filename));
}

export async function unpackImportedFiles(files: readonly ImportFileInput[]): Promise<NoteArchiveUnpackResult> {
  if (files.length === 0) {
    return fail('EMPTY_FILE', 'No files selected');
  }

  let totalRawBytes = 0;
  for (const file of files) {
    if (!isSupportedImportFilename(file.name)) {
      return fail('UNSUPPORTED_FORMAT', `Unsupported file format: ${file.name}`);
    }
    if (file.bytes.byteLength === 0) {
      return fail('EMPTY_FILE', `File is empty: ${file.name}`);
    }
    totalRawBytes += file.bytes.byteLength;
    if (totalRawBytes > MAX_ARCHIVE_BYTES) {
      return fail('ARCHIVE_TOO_LARGE', 'Selected files exceed the 25 MiB total limit');
    }
  }

  const zipFiles = files.filter((f) => fileExtensionOf(f.name) === '.zip');
  if (zipFiles.length > 0) {
    if (files.length > 1) {
      return fail('UNSUPPORTED_FORMAT', 'Select a single Notion .zip archive at a time');
    }
    return unpackNotionArchive(zipFiles[0]!.bytes);
  }

  if (files.length > MAX_IMPORT_NOTES) {
    return fail('TOO_MANY_ENTRIES', `Cannot import more than ${MAX_IMPORT_NOTES} files at once`);
  }

  const docxFiles = files.filter((f) => fileExtensionOf(f.name) === '.docx');
  const textFiles = files.filter((f) => {
    const ext = fileExtensionOf(f.name);
    return ext === '.md' || ext === '.markdown' || ext === '.txt';
  });

  // Pre-build relative path -> title index for multi-file Markdown drops.
  const pathToTitle = new Map<string, string>();
  const notionIdToTitle = new Map<string, string>();
  const titleCounts = new Map<string, number>();
  const decodedTexts: Array<{
    file: ImportFileInput;
    relPath: string;
    rawText: string;
    notebookName: string | null;
    updatedAt: string | null;
  }> = [];

  const sharedBudget: InflateBudget = { totalInflated: 0 };

  for (const file of textFiles) {
    if (file.bytes.byteLength > MAX_ENTRY_BYTES) {
      return fail('ENTRY_TOO_LARGE', `File "${file.name}" exceeds the 5 MiB per-file limit`);
    }
    sharedBudget.totalInflated += file.bytes.byteLength;
    if (sharedBudget.totalInflated > MAX_TOTAL_INFLATED_BYTES) {
      return fail('INFLATED_TOO_LARGE', 'Selected files exceed the 40 MiB total limit');
    }
    const decoded = safeDecodeUtf8(file.bytes);
    if (!decoded.ok) return decoded;
    const relPath = (file.relativePath || file.name).replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
    const stem = fileStemOf(relPath);
    const meta = extractFrontmatter(decoded.text);
    const title = meta.title ?? (cleanSingleLine(stripNotionIdSuffix(stem), NOTE_TITLE_MAX) || firstMarkdownHeading(meta.body) || 'Untitled note');
    const notebookName = notebookNameFromRelativePath(relPath);
    const updatedAt =
      file.lastModified !== undefined && Number.isFinite(file.lastModified)
        ? sanitizeIsoTimestamp(new Date(file.lastModified).toISOString())
        : null;

    decodedTexts.push({ file, relPath, rawText: decoded.text, notebookName, updatedAt });
    pathToTitle.set(relPath.toLowerCase(), title);
    pathToTitle.set(file.name.toLowerCase(), title);
    const titleKey = title.trim().toLowerCase();
    titleCounts.set(titleKey, (titleCounts.get(titleKey) ?? 0) + 1);
    const hexId = extractNotionIdHex(stem);
    if (hexId !== null && !notionIdToTitle.has(hexId)) notionIdToTitle.set(hexId, title);
  }

  const ambiguousTitles = new Set<string>();
  for (const [key, count] of titleCounts) {
    if (count > 1) ambiguousTitles.add(key);
  }

  const notes: UnpackedArchiveNote[] = [];
  let convertedWikilinks = 0;
  let strippedRemoteImages = 0;

  for (const item of decodedTexts) {
    const normalized = normalizeImportedMarkdown(item.rawText, item.relPath, {
      sourcePath: item.relPath,
      notebookName: item.notebookName,
      updatedAt: item.updatedAt,
      pathToTitle,
      notionIdToTitle,
      ambiguousTitles,
    });
    if (!normalized.ok) return normalized;
    notes.push(normalized.note);
    convertedWikilinks += normalized.convertedWikilinks;
    strippedRemoteImages += normalized.strippedRemoteImages;
  }

  for (const file of docxFiles) {
    const relPath = (file.relativePath || file.name).replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
    const notebookName = notebookNameFromRelativePath(relPath);
    const updatedAt =
      file.lastModified !== undefined && Number.isFinite(file.lastModified)
        ? sanitizeIsoTimestamp(new Date(file.lastModified).toISOString())
        : null;
    const extracted = await extractDocxBody(file.bytes, file.name, { notebookName, updatedAt, budget: sharedBudget });
    if (!extracted.ok) return extracted;
    notes.push(extracted.note);
  }

  if (notes.length === 0) {
    return fail('NO_NOTES_FOUND', 'No importable notes found in the selected files');
  }

  const sourceKind: NoteImportSourceKind = docxFiles.length > 0 && textFiles.length === 0 ? 'docx' : 'markdown';
  const warnings: NoteArchiveWarning[] = [];
  if (strippedRemoteImages > 0) warnings.push({ kind: 'stripped_remote_images', count: strippedRemoteImages });

  return {
    ok: true,
    sourceKind,
    notes,
    convertedWikilinks,
    strippedRemoteImages,
    warnings,
  };
}

export async function readBrowserFilesForImport(
  fileList: FileList | readonly File[],
): Promise<{ ok: true; files: ImportFileInput[] } | NoteArchiveImportFailure> {
  const list = Array.from(fileList);
  if (list.length === 0) return fail('EMPTY_FILE', 'No files selected');
  if (list.length > MAX_IMPORT_NOTES) {
    return fail('TOO_MANY_ENTRIES', `Cannot import more than ${MAX_IMPORT_NOTES} files at once`);
  }

  let totalBytes = 0;
  for (const file of list) {
    if (!isSupportedImportFilename(file.name)) {
      return fail('UNSUPPORTED_FORMAT', `Unsupported file format: ${file.name}`);
    }
    if (file.size === 0) {
      return fail('EMPTY_FILE', `File is empty: ${file.name}`);
    }
    totalBytes += file.size;
    if (totalBytes > MAX_ARCHIVE_BYTES) {
      return fail('ARCHIVE_TOO_LARGE', 'Selected files exceed the 25 MiB total limit');
    }
  }

  const out: ImportFileInput[] = [];
  for (const file of list) {
    const buffer = await file.arrayBuffer();
    const relPath = (file as File & { webkitRelativePath?: string }).webkitRelativePath;
    out.push({
      name: file.name,
      relativePath: relPath && relPath.length > 0 ? relPath : undefined,
      bytes: new Uint8Array(buffer),
      lastModified: file.lastModified,
    });
  }
  return { ok: true, files: out };
}

// ---------------------------------------------------------------------------------------------------------------
// Dry-run preview and batch chunking

export function buildArchiveDryRunPreview(
  unpacked: NoteArchiveUnpackSuccess,
  existingNotebooks: ReadonlyArray<{ id?: string; name: string }>,
  existingNotes: readonly EnexExistingNoteRef[],
  options: { targetNotebookId?: string | null; overrideNotebookName?: string | null; unfiled?: boolean } = {},
): ArchiveDryRunPreview {
  const existingNbByName = new Map<string, { id: string | null; name: string }>();
  for (const nb of existingNotebooks) {
    const key = nb.name.trim().toLowerCase();
    if (!existingNbByName.has(key)) {
      existingNbByName.set(key, { id: nb.id ? nb.id.trim().toLowerCase() : null, name: nb.name });
    }
  }

  const resolveExistingNotebookScope = (
    notebookId: string | null | undefined,
    notebookName: string | null | undefined,
  ): string | null => {
    if (notebookId !== undefined) {
      if (notebookId === null) return 'unfiled';
      const trimmedId = notebookId.trim().toLowerCase();
      return trimmedId ? `id:${trimmedId}` : 'unfiled';
    }
    if (notebookName !== undefined) {
      if (notebookName === null) return 'unfiled';
      const nbKey = notebookName.trim().toLowerCase();
      if (!nbKey) return 'unfiled';
      const matched = existingNbByName.get(nbKey);
      return matched?.id ? `id:${matched.id}` : `name:${nbKey}`;
    }
    return null;
  };

  const legacyGlobalTitles = new Set<string>();
  const seenScopedNoteKeys = new Set<string>();
  for (const entry of existingNotes) {
    if (typeof entry === 'string') {
      const titleKey = entry.trim().toLowerCase();
      if (titleKey) legacyGlobalTitles.add(titleKey);
      continue;
    }
    const titleKey = entry.title.trim().toLowerCase();
    if (!titleKey) continue;
    const scope = resolveExistingNotebookScope(entry.notebookId, entry.notebookName);
    if (scope === null) legacyGlobalTitles.add(titleKey);
    else seenScopedNoteKeys.add(`${scope}:${titleKey}`);
  }

  const explicitTargetId = options.targetNotebookId ? options.targetNotebookId.trim().toLowerCase() : null;
  const overrideNbKey = options.overrideNotebookName ? options.overrideNotebookName.trim().toLowerCase() : null;
  const overrideScope = explicitTargetId
    ? `id:${explicitTargetId}`
    : overrideNbKey
      ? (() => {
          const matched = existingNbByName.get(overrideNbKey);
          return matched?.id ? `id:${matched.id}` : `name:${overrideNbKey}`;
        })()
      : null;

  const notebooksNewSet = new Set<string>();
  const notebooksExistingSet = new Set<string>();
  const uniqueTags = new Set<string>();
  let duplicateTitles = 0;

  for (const note of unpacked.notes) {
    for (const tag of note.tags) uniqueTags.add(tag);

    let noteScope: string;
    if (options.unfiled) {
      noteScope = 'unfiled';
    } else if (overrideScope !== null) {
      noteScope = overrideScope;
    } else if (note.notebookName) {
      const nbKey = note.notebookName.trim().toLowerCase();
      const matched = existingNbByName.get(nbKey);
      if (matched) {
        notebooksExistingSet.add(matched.name);
        noteScope = matched.id ? `id:${matched.id}` : `name:${nbKey}`;
      } else {
        notebooksNewSet.add(note.notebookName);
        noteScope = `new:${nbKey}`;
      }
    } else {
      noteScope = 'unfiled';
    }

    const titleKey = note.title.trim().toLowerCase();
    const scopedKey = `${noteScope}:${titleKey}`;
    if (legacyGlobalTitles.has(titleKey) || seenScopedNoteKeys.has(scopedKey)) {
      duplicateTitles += 1;
    }
    seenScopedNoteKeys.add(scopedKey);
  }

  return {
    sourceKind: unpacked.sourceKind,
    notesCount: unpacked.notes.length,
    tagsCount: uniqueTags.size,
    notebooksNew: [...notebooksNewSet],
    notebooksExisting: [...notebooksExistingSet],
    convertedWikilinks: unpacked.convertedWikilinks,
    duplicateTitles,
    strippedRemoteImages: unpacked.strippedRemoteImages,
    warnings: unpacked.warnings,
    batchCount: Math.max(1, chunkImportNotes(unpacked.notes).length),
  };
}

const utf8Encoder = new TextEncoder();

export function chunkImportNotes<T>(
  notes: readonly T[],
  batchSize = MARKDOWN_IMPORT_MAX_NOTES,
  maxBatchBytes = MAX_IMPORT_BATCH_BYTES,
): T[][] {
  const maxCount = Math.max(1, Math.min(batchSize, MARKDOWN_IMPORT_MAX_NOTES));
  const maxBytes = Math.max(1024, maxBatchBytes);
  const chunks: T[][] = [];
  let current: T[] = [];
  let currentBytes = 256; // Reserve envelope headroom for sourceKind, targetNotebookId, idempotencyKey.

  for (const note of notes) {
    const noteBytes = utf8Encoder.encode(JSON.stringify(note)).byteLength + 16;
    if (current.length > 0 && (current.length >= maxCount || currentBytes + noteBytes > maxBytes)) {
      chunks.push(current);
      current = [];
      currentBytes = 256;
    }
    current.push(note);
    currentBytes += noteBytes;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

// ---------------------------------------------------------------------------------------------------------------
// Chunked upload runner and retry-idempotency helpers (pure, zero DOM/window dependencies)

export function randomBatchKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export interface ArchiveBatchResumeState {
  nextChunkIndex: number;
  importedNotes: number;
  createdNotebooks: number;
  reusedNotebooks: number;
  skippedDuplicates: number;
  noteIds: string[];
  notebookIds: string[];
}

export function createEmptyResumeState(): ArchiveBatchResumeState {
  return {
    nextChunkIndex: 0,
    importedNotes: 0,
    createdNotebooks: 0,
    reusedNotebooks: 0,
    skippedDuplicates: 0,
    noteIds: [],
    notebookIds: [],
  };
}

export interface ChunkedArchiveRunOutcome {
  result: MarkdownImportResult;
  targetNotebookId: string | null;
  abortedByOrgSwitch: boolean;
}

export function isDefiniteClientRejection(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { status?: unknown; statusCode?: unknown; data?: { status?: unknown } | null };
  const rawStatus = record.status ?? record.statusCode ?? record.data?.status;
  if (typeof rawStatus !== 'number' || !Number.isFinite(rawStatus)) return false;
  return rawStatus >= 400 && rawStatus < 500 && rawStatus !== 408 && rawStatus !== 429;
}

export function resolveStableBatchKeys(
  cache: { signature: string; keys: string[] } | null,
  signature: string,
  batchCount: number,
  keyFactory: () => string = randomBatchKey,
): { signature: string; keys: string[] } {
  if (cache !== null && cache.signature === signature && cache.keys.length === batchCount) {
    return cache;
  }
  return {
    signature,
    keys: Array.from({ length: batchCount }, () => keyFactory()),
  };
}

export async function runChunkedArchiveImport(params: {
  unpacked: NoteArchiveUnpackSuccess;
  targetNotebookId: string | null;
  ignoreFileNotebooks: boolean;
  skipDuplicates: boolean;
  batchKeys: readonly string[];
  resumeState: ArchiveBatchResumeState;
  isContextActive: () => boolean;
  onBatchProgress?: (progress: { current: number; total: number }) => void;
  onPartialCommit?: (committedNotes: number) => void;
  sendBatch: (payload: MarkdownImportCallInput) => Promise<MarkdownImportResult>;
  keyFactory?: () => string;
}): Promise<ChunkedArchiveRunOutcome> {
  const chunks = chunkImportNotes(params.unpacked.notes, MARKDOWN_IMPORT_MAX_NOTES);
  const state = params.resumeState;
  const notebookIdSet = new Set<string>(state.notebookIds);
  const makeKey = params.keyFactory ?? randomBatchKey;
  let abortedByOrgSwitch = false;

  for (let idx = state.nextChunkIndex; idx < chunks.length; idx += 1) {
    if (!params.isContextActive()) {
      abortedByOrgSwitch = true;
      break;
    }
    params.onBatchProgress?.({ current: idx + 1, total: chunks.length });
    const batchResult = await params.sendBatch({
      sourceKind: params.unpacked.sourceKind,
      notes: chunks[idx]!,
      targetNotebookId: params.targetNotebookId,
      ignoreFileNotebooks: params.ignoreFileNotebooks,
      skipDuplicates: params.skipDuplicates,
      idempotencyKey: params.batchKeys[idx] ?? makeKey(),
    });
    state.importedNotes += batchResult.importedNotes;
    state.createdNotebooks += batchResult.createdNotebooks;
    state.reusedNotebooks += batchResult.reusedNotebooks;
    state.skippedDuplicates += batchResult.skippedDuplicates;
    state.noteIds.push(...batchResult.noteIds);
    for (const nbId of batchResult.notebookIds) notebookIdSet.add(nbId);
    state.notebookIds = [...notebookIdSet];
    state.nextChunkIndex = idx + 1;
    params.onPartialCommit?.(state.importedNotes);
  }

  return {
    targetNotebookId: params.targetNotebookId,
    abortedByOrgSwitch,
    result: {
      sourceKind: params.unpacked.sourceKind,
      importedNotes: state.importedNotes,
      createdNotebooks: state.createdNotebooks,
      reusedNotebooks: state.reusedNotebooks,
      skippedDuplicates: state.skippedDuplicates,
      noteIds: [...state.noteIds],
      notebookIds: [...state.notebookIds],
    },
  };
}
