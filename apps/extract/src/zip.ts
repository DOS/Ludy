// ZIP reader for bulk intake (issue #314). Runs only inside a parser process (see sandbox.ts): the archive is
// untrusted, so it is read from the central directory with every size, offset and count checked before anything is
// decompressed, and nothing is ever written to disk. node:zlib does the inflating, with the output capped at the size
// the entry declares, so a decompression bomb stops at that size; the declared sizes are capped in total first.
//
// Refused whole (ArchiveError, reported as invalid): no end of central directory, a split or ZIP64 archive, more
// entries or more decompressed bytes than allowed, an entry name that escapes the archive (absolute, a drive letter,
// a .. segment, a NUL), entries whose data overlap or run into the directory, an Office document (xlsx, docx, odt:
// also ZIP files, but not a batch of invoices), and an archive with no file at all.
// Returned without content (rejected): encrypted entries, compression other than stored or deflate, symbolic links,
// entries larger than a document may be, entries whose size or CRC-32 does not match their bytes, and nested archives.
//
// The one exception (#13830): the tax portal hands out a ZIP of ZIPs, so a .zip inside the archive is opened, one level
// deep, and its files are listed in its place as "<the inner archive>/<file>". Every check above holds for it too, and
// the entry and byte limits are for everything together. All of it is decided from the directories, before any file of
// an inner archive is inflated; one that would pass a limit, or that decompresses to an implausible multiple of its
// size, stays closed and is listed as a nested archive.
import { crc32, inflateRawSync } from 'node:zlib';
import { EXTRACT_LIMITS, type ArchiveRejection, type ExtractedArchive } from '@ludy/extract-contract';

export class ArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArchiveError';
  }
}

// An entry name that could point outside the archive.
class UnsafeNameError extends ArchiveError {}

export interface ZipLimits {
  maxEntries: number;
  maxTotalBytes: number;
  maxEntryBytes: number;
  // Archives this many levels inside the archive are opened (readZip only); none when absent.
  maxNestedZipDepth?: number;
}

export const ZIP_LIMITS: ZipLimits = {
  maxEntries: EXTRACT_LIMITS.maxArchiveEntries,
  maxTotalBytes: EXTRACT_LIMITS.maxArchiveTotalBytes,
  maxEntryBytes: EXTRACT_LIMITS.maxFileBytes,
  maxNestedZipDepth: EXTRACT_LIMITS.maxNestedZipDepth,
};

const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const EOCD_SIZE = 22;
const CENTRAL_SIZE = 46;
const LOCAL_SIZE = 30;
const MAX_COMMENT = 0xffff;
const FLAG_ENCRYPTED = 0x1;
const FLAG_UTF8 = 0x800;
const STORED = 0;
const DEFLATE = 8;

const NESTED_NAME = /\.(zip|zipx|rar|7z|tar|gz|tgz|bz2|tbz2?|xz|txz|zst|lz|lzma|cab|jar|iso)$/i;

const utf8 = new TextDecoder('utf-8', { fatal: true });
const latin1 = new TextDecoder('latin1');

function startsWith(bytes: Uint8Array, signature: number[], offset = 0): boolean {
  return bytes.length >= offset + signature.length && signature.every((b, i) => bytes[offset + i] === b);
}

// Another archive, by its first bytes: ZIP, RAR, 7z, gzip, bzip2, xz, zstd, or a tar header.
export function looksLikeArchive(bytes: Uint8Array): boolean {
  return (
    startsWith(bytes, [0x50, 0x4b, 0x03, 0x04]) ||
    startsWith(bytes, [0x50, 0x4b, 0x05, 0x06]) ||
    startsWith(bytes, [0x50, 0x4b, 0x07, 0x08]) ||
    startsWith(bytes, [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]) ||
    startsWith(bytes, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]) ||
    startsWith(bytes, [0x1f, 0x8b]) ||
    startsWith(bytes, [0x42, 0x5a, 0x68]) ||
    startsWith(bytes, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]) ||
    startsWith(bytes, [0x28, 0xb5, 0x2f, 0xfd]) ||
    startsWith(bytes, [0x75, 0x73, 0x74, 0x61, 0x72], 257)
  );
}

interface CentralEntry {
  name: string;
  flags: number;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  localOffset: number;
  symlink: boolean;
}

function decodeName(raw: Uint8Array, flags: number): string {
  // Archives made without the UTF-8 flag mostly hold UTF-8 anyway; anything else is shown byte for byte.
  try {
    return utf8.decode(raw);
  } catch {
    if (flags & FLAG_UTF8) throw new ArchiveError('Tệp ZIP bị hỏng (tên mục không đọc được)');
    return latin1.decode(raw);
  }
}

// The name with / separators, or an ArchiveError when it could point outside the archive. Nothing is written to
// disk, but the name travels on as a filename, so a hostile one is refused rather than repaired.
export function safeEntryName(name: string): string {
  if (name.includes('\0')) throw new UnsafeNameError('Tệp ZIP có tên mục không hợp lệ');
  const normalized = name.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized) || normalized.split('/').includes('..')) {
    throw new UnsafeNameError(`Tệp ZIP có đường dẫn không an toàn: ${normalized.slice(0, 200)}`);
  }
  return normalized;
}

function findEndOfDirectory(view: DataView, length: number): number {
  const lowest = Math.max(0, length - EOCD_SIZE - MAX_COMMENT);
  for (let at = length - EOCD_SIZE; at >= lowest; at--) {
    // The record must end exactly where the file does, comment included, so a signature inside a comment or inside
    // entry data is not taken for it.
    if (view.getUint32(at, true) === EOCD && at + EOCD_SIZE + view.getUint16(at + 20, true) === length) return at;
  }
  throw new ArchiveError('Không phải tệp ZIP hoặc tệp ZIP bị hỏng');
}

function readDirectory(bytes: Uint8Array, limits: ZipLimits): { entries: CentralEntry[]; directoryStart: number } {
  if (bytes.length < EOCD_SIZE) throw new ArchiveError('Không phải tệp ZIP hoặc tệp ZIP bị hỏng');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = findEndOfDirectory(view, bytes.length);
  if (end >= 20 && view.getUint32(end - 20, true) === ZIP64_LOCATOR) throw new ArchiveError('Tệp ZIP64 chưa được hỗ trợ; hãy nén lại thành ZIP thường');
  const disk = view.getUint16(end + 4, true);
  const directoryDisk = view.getUint16(end + 6, true);
  const onDisk = view.getUint16(end + 8, true);
  const count = view.getUint16(end + 10, true);
  const directorySize = view.getUint32(end + 12, true);
  const directoryStart = view.getUint32(end + 16, true);
  if (count === 0xffff || directorySize === 0xffff_ffff || directoryStart === 0xffff_ffff) {
    throw new ArchiveError('Tệp ZIP64 chưa được hỗ trợ; hãy nén lại thành ZIP thường');
  }
  if (disk !== 0 || directoryDisk !== 0 || onDisk !== count) throw new ArchiveError('Tệp ZIP chia nhiều phần chưa được hỗ trợ');
  if (count > limits.maxEntries) throw new ArchiveError(`Tệp ZIP có hơn ${limits.maxEntries} mục; hãy chia thành nhiều tệp ZIP`);
  const directoryEnd = directoryStart + directorySize;
  if (directoryEnd > end) throw new ArchiveError('Tệp ZIP bị hỏng (thư mục mục lục sai vị trí)');

  const entries: CentralEntry[] = [];
  let at = directoryStart;
  for (let i = 0; i < count; i++) {
    if (at + CENTRAL_SIZE > directoryEnd || view.getUint32(at, true) !== CENTRAL) throw new ArchiveError('Tệp ZIP bị hỏng (mục lục không đọc được)');
    const flags = view.getUint16(at + 8, true);
    const method = view.getUint16(at + 10, true);
    const crc = view.getUint32(at + 16, true);
    const compressedSize = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const extraLength = view.getUint16(at + 30, true);
    const commentLength = view.getUint16(at + 32, true);
    const localOffset = view.getUint32(at + 42, true);
    // The Unix file mode, in the high half of the external attributes.
    const symlink = ((view.getUint32(at + 38, true) >>> 16) & 0xf000) === 0xa000;
    if (compressedSize === 0xffff_ffff || size === 0xffff_ffff || localOffset === 0xffff_ffff) {
      throw new ArchiveError('Tệp ZIP64 chưa được hỗ trợ; hãy nén lại thành ZIP thường');
    }
    const next = at + CENTRAL_SIZE + nameLength + extraLength + commentLength;
    if (next > directoryEnd) throw new ArchiveError('Tệp ZIP bị hỏng (mục lục không đọc được)');
    const name = safeEntryName(decodeName(bytes.subarray(at + CENTRAL_SIZE, at + CENTRAL_SIZE + nameLength), flags));
    entries.push({ name, flags, method, crc, compressedSize, size, localOffset, symlink });
    at = next;
  }
  return { entries, directoryStart };
}

// Where an entry's data starts and ends, from its local header. Entries must not overlap one another or the directory:
// overlapping entries are how a small archive declares the same bytes many times over.
function dataRanges(bytes: Uint8Array, entries: CentralEntry[], directoryStart: number): Array<{ start: number; end: number }> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ranges = entries.map((entry) => {
    const at = entry.localOffset;
    if (at + LOCAL_SIZE > directoryStart || view.getUint32(at, true) !== LOCAL) throw new ArchiveError('Tệp ZIP bị hỏng (mục không đọc được)');
    const start = at + LOCAL_SIZE + view.getUint16(at + 26, true) + view.getUint16(at + 28, true);
    const end = start + entry.compressedSize;
    if (end > directoryStart) throw new ArchiveError('Tệp ZIP bị hỏng (mục vượt quá tệp)');
    return { header: at, start, end };
  });
  const ordered = [...ranges].sort((a, b) => a.header - b.header);
  for (let i = 1; i < ordered.length; i++) {
    const previous = ordered[i - 1];
    const current = ordered[i];
    if (previous && current && current.header < previous.end) throw new ArchiveError('Tệp ZIP bị hỏng (các mục chồng lên nhau)');
  }
  return ranges.map(({ start, end }) => ({ start, end }));
}

function isSkipped(name: string): boolean {
  // Directories, and the resource forks macOS adds to every archive it makes.
  return name.endsWith('/') || name === '__MACOSX' || name.startsWith('__MACOSX/');
}

function decompress(entry: CentralEntry, data: Uint8Array): Uint8Array | ArchiveRejection {
  let out: Uint8Array;
  if (entry.method === STORED) {
    if (entry.compressedSize !== entry.size) return 'corrupt';
    out = data;
  } else if (entry.method === DEFLATE) {
    try {
      // maxOutputLength: inflating stops with an error past the declared size, so the declared sizes, already capped
      // in total, bound the memory a bomb can take.
      out = inflateRawSync(data, { maxOutputLength: Math.max(entry.size, 1) });
    } catch {
      return 'corrupt';
    }
  } else {
    return 'unsupported_method';
  }
  if (out.byteLength !== entry.size || crc32(out) >>> 0 !== entry.crc) return 'corrupt';
  return out;
}

// The parts of a ZIP container a caller names (an xlsx workbook, #465), decompressed and checked like the entries of
// readZip: the same directory, overlap and name checks, the declared sizes of the chosen parts capped in total before
// anything is inflated, and every part's size and CRC-32 checked. Any problem with a chosen part refuses the whole
// container, since a reader cannot go on without it. Parts not chosen are never inflated.
export function readZipParts(bytes: Uint8Array, wanted: (name: string) => boolean, limits: ZipLimits): Map<string, Uint8Array> {
  const { entries: all, directoryStart } = readDirectory(bytes, limits);
  const ranges = dataRanges(bytes, all, directoryStart);
  const chosen = all.map((entry, i) => ({ entry, range: ranges[i] })).filter(({ entry }) => !isSkipped(entry.name) && wanted(entry.name));
  let declared = 0;
  for (const { entry } of chosen) {
    if (entry.size > limits.maxEntryBytes) throw new ArchiveError(`Phần ${entry.name.slice(0, 100)} của tệp quá lớn để đọc`);
    declared += entry.size;
  }
  if (declared > limits.maxTotalBytes) throw new ArchiveError('Tệp giải nén ra quá lớn để đọc');
  const parts = new Map<string, Uint8Array>();
  for (const { entry, range } of chosen) {
    if (entry.flags & FLAG_ENCRYPTED) throw new ArchiveError('Tệp được đặt mật khẩu; hãy lưu lại không có mật khẩu');
    if (parts.has(entry.name)) throw new ArchiveError('Tệp có hai phần trùng tên');
    const out = range ? decompress(entry, bytes.subarray(range.start, range.end)) : 'corrupt';
    if (typeof out === 'string') throw new ArchiveError(`Tệp bị hỏng (phần ${entry.name.slice(0, 100)} không đọc được)`);
    parts.set(entry.name, out);
  }
  return parts;
}

// The name within the contract's string limit, without splitting a surrogate pair (a lone one cannot be stored).
function capName(name: string): string {
  if (name.length <= EXTRACT_LIMITS.maxStringChars) return name;
  const cut = name.slice(0, EXTRACT_LIMITS.maxStringChars);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

interface ZipFile {
  entry: CentralEntry;
  data: Uint8Array;
}

const NESTED_ZIP_NAME = /\.zip$/i;
const isZip = (bytes: Uint8Array): boolean => startsWith(bytes, [0x50, 0x4b, 0x03, 0x04]);
const isOfficeFile = (entries: CentralEntry[]): boolean => entries.some((e) => e.name === '[Content_Types].xml' || e.name === 'mimetype');

// The files of an archive with their data still compressed, every offset checked. `count` includes the directories.
function listFiles(bytes: Uint8Array, limits: ZipLimits): { files: ZipFile[]; count: number; office: boolean } {
  const { entries, directoryStart } = readDirectory(bytes, limits);
  if (isOfficeFile(entries)) return { files: [], count: entries.length, office: true };
  const ranges = dataRanges(bytes, entries, directoryStart);
  const files = entries.flatMap((entry, i) => {
    const range = ranges[i];
    return range && !isSkipped(entry.name) ? [{ entry, data: bytes.subarray(range.start, range.end) }] : [];
  });
  return { files, count: entries.length, office: false };
}

// What the files say they decompress to, leaving out the ones too large to be opened at all.
const declaredBytes = (files: ZipFile[], limits: ZipLimits): number => files.reduce((sum, { entry }) => sum + (entry.size <= limits.maxEntryBytes ? entry.size : 0), 0);
const overRatio = (size: number, compressed: number): boolean => size > compressed * EXTRACT_LIMITS.maxNestedZipRatio;

// Why an entry is not even inflated, from its directory record alone; null when it is.
function refusal(entry: CentralEntry, limits: ZipLimits): ArchiveRejection | null {
  if (entry.flags & FLAG_ENCRYPTED) return 'encrypted';
  if (entry.symlink) return 'unsupported_method';
  if (entry.size > limits.maxEntryBytes) return 'too_large';
  return null;
}

type ListedEntry = ExtractedArchive['entries'][number];

function rejectedEntry(entry: CentralEntry, name: string, rejected: ArchiveRejection): ListedEntry {
  return { name: capName(name), sizeBytes: entry.size, content: null, rejected };
}

function documentEntry({ entry, data }: ZipFile, name: string, limits: ZipLimits): ListedEntry {
  const early = entry.flags & FLAG_ENCRYPTED ? 'encrypted' : NESTED_NAME.test(entry.name) ? 'nested_archive' : refusal(entry, limits);
  if (early) return rejectedEntry(entry, name, early);
  const out = decompress(entry, data);
  if (typeof out === 'string') return rejectedEntry(entry, name, out);
  if (looksLikeArchive(out)) return rejectedEntry(entry, name, 'nested_archive');
  return { name: capName(name), sizeBytes: entry.size, content: Buffer.from(out.buffer, out.byteOffset, out.byteLength).toString('base64'), rejected: null };
}

export function readZip(bytes: Uint8Array, limits: ZipLimits = ZIP_LIMITS): ExtractedArchive {
  const outer = listFiles(bytes, limits);
  if (outer.office) throw new ArchiveError('Đây là tệp Office (xlsx, docx), không phải tệp ZIP chứa hóa đơn');
  const { files } = outer;
  if (files.length === 0) throw new ArchiveError('Tệp ZIP không có tệp nào');
  // Declared sizes first, so a bomb is refused before anything is inflated; the inflated sizes are checked against
  // them when each entry is.
  const declared = declaredBytes(files, limits);
  if (declared > limits.maxTotalBytes) {
    throw new ArchiveError(`Tệp ZIP giải nén ra hơn ${Math.floor(limits.maxTotalBytes / (1024 * 1024))} MB; hãy chia thành nhiều tệp ZIP`);
  }

  const opened = (limits.maxNestedZipDepth ?? 0) > 0 ? openNested(files, outer.count, declared, limits) : new Map<ZipFile, ZipFile[]>();
  const entries = files.flatMap((file) => {
    const inner = opened.get(file);
    // An inner file is read like any other; an archive among them would be a second level and stays closed.
    return inner ? inner.map((item) => documentEntry(item, `${file.entry.name}/${item.entry.name}`, limits)) : [documentEntry(file, file.entry.name, limits)];
  });
  return { entries };
}

// The ZIP files among the entries that are opened, with their files. Only the inner archives themselves are inflated here
// (their sizes are part of the total checked above); what is in them is judged by their directories. One that is no ZIP,
// is damaged or does not fit in what is left of the limits is not in the answer. An unsafe entry name in one refuses the
// whole archive, as it does in the outer one.
function openNested(files: ZipFile[], count: number, declared: number, limits: ZipLimits): Map<ZipFile, ZipFile[]> {
  const opened = new Map<ZipFile, ZipFile[]>();
  if (overRatio(declared, files.reduce((sum, { entry }) => sum + entry.compressedSize, 0))) return opened;
  let entriesLeft = limits.maxEntries - count;
  let bytesLeft = limits.maxTotalBytes - declared;
  for (const file of files) {
    const { entry, data } = file;
    if (!NESTED_ZIP_NAME.test(entry.name) || refusal(entry, limits)) continue;
    const archive = decompress(entry, data);
    if (typeof archive === 'string' || !isZip(archive)) continue;
    let inner;
    try {
      inner = listFiles(archive, limits);
    } catch (error) {
      if (error instanceof UnsafeNameError || !(error instanceof ArchiveError)) throw error;
      continue;
    }
    // The inner archive's own bytes are not returned, so its files take their place in the total.
    const size = declaredBytes(inner.files, limits);
    const fits = inner.count <= entriesLeft && size <= bytesLeft + entry.size && !overRatio(size, entry.compressedSize);
    if (inner.office || inner.files.length === 0 || !fits) continue;
    entriesLeft -= inner.count;
    bytesLeft += entry.size - size;
    opened.set(file, inner.files);
  }
  return opened;
}
