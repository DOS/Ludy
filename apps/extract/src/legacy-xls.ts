// SPDX-License-Identifier: AGPL-3.0-only
// The files old accounting software and bank portals name ".xls" (#13830), read into the same grid as an .xlsx sheet
// (xlsx.ts): the binary Excel 97-2003 workbook (BIFF8 in an OLE2 container), an HTML page of tables, and the
// SpreadsheetML 2003 XML. Runs only inside a parser process (see sandbox.ts): the file is untrusted.
//
// Binary: every offset, sector number and record length is checked before it is read; a sector chain longer than the
// file is a loop and is refused, so memory and time are bounded by the file's size. Formulas are never evaluated (the
// cached value is read), and macros, embedded objects and external links are never looked at.
// Markup: one forward pass, no tree, nothing rendered, run or fetched. No entity a file declares is ever expanded:
// ENTITY is refused in both formats, DOCTYPE too in the XML one (an HTML page opens with one).
//
// A number is returned as the decimal digits of the stored value, never as a JS number: an amount stored as an integer
// of hundredths is divided by decimal.js.
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { decodeText, decodeWindows1258 } from './win1258.ts';
// xlsx.ts calls into this file and this file uses its tokenizer and error: neither runs anything of the other on load.
import { attributes, BUILTIN_DATE_FORMATS, decodeXmlText, isDateFormat, nextTag, XlsxError, ZERO_PAD_FORMAT, type Sheet, type SheetCell, type SheetRow, type XlsxLimits } from './xlsx.ts';

const OLE_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const RESAVE = 'hãy mở bằng Excel và lưu lại dạng .xlsx rồi tải lên';
const corrupt = () => new XlsxError(`Tệp Excel 97-2003 (.xls) bị hỏng; ${RESAVE}`);

const isOle = (bytes: Uint8Array): boolean => bytes.length >= OLE_SIGNATURE.length && OLE_SIGNATURE.every((b, i) => bytes[i] === b);

// The kind of the file by its content, null when it is none of the three.
const HEAD_BYTES = 64 * 1024;
function legacyKind(bytes: Uint8Array): 'binary' | 'spreadsheetml' | 'html' | null {
  if (isOle(bytes)) return 'binary';
  // UTF-16 text has a NUL in every other byte; dropping them is enough to see the tags.
  // oxlint-disable-next-line no-control-regex
  const head = Buffer.from(bytes.subarray(0, HEAD_BYTES)).toString('latin1').replace(/^(?:\u00ef\u00bb\u00bf|\u00ff\u00fe)/, '').replace(/\0/g, '').trimStart();
  if (!head.startsWith('<')) return null;
  if (head.includes('urn:schemas-microsoft-com:office:spreadsheet') && /<(?:\w{1,20}:)?Workbook[\s>]/.test(head)) return 'spreadsheetml';
  return /<(?:html|table)[\s>]/i.test(head) ? 'html' : null;
}

export const isLegacyWorkbook = (bytes: Uint8Array): boolean => legacyKind(bytes) !== null;

// The worksheet at a 0-based position, null when the workbook has fewer, undefined when the bytes are no legacy workbook.
export function readLegacySheetAt(bytes: Uint8Array, index: number, limits: XlsxLimits): Sheet | null | undefined {
  switch (legacyKind(bytes)) {
    case 'binary':
      return readBiffSheet(bytes, index, limits);
    case 'spreadsheetml':
      return readSpreadsheetMl(markupText(bytes, limits), index, limits);
    case 'html':
      // The page is one sheet, as Excel opens it.
      return index === 0 ? readHtmlSheet(markupText(bytes, limits), limits) : null;
    default:
      return undefined;
  }
}

// The cells of a sheet as they are read, within the limits the .xlsx reader keeps.
class Grid {
  readonly rows = new Map<number, Map<number, SheetCell>>();
  readonly limits: XlsxLimits;
  truncated = false;

  constructor(limits: XlsxLimits) {
    this.limits = limits;
  }

  // False when the row limit is reached and the caller is to stop.
  set(rowNo: number, column: number, cell: SheetCell | null): boolean {
    if (cell === null || cell.value === '') return true;
    if (column >= this.limits.maxColumns) {
      this.truncated = true;
      return true;
    }
    let row = this.rows.get(rowNo);
    if (!row) {
      if (this.rows.size >= this.limits.maxRows) {
        if (!this.limits.truncateRows) throw new XlsxError(`Tệp Excel có hơn ${this.limits.maxRows} dòng; hãy chia thành nhiều tệp`);
        this.truncated = true;
        return false;
      }
      row = new Map();
      this.rows.set(rowNo, row);
    }
    row.set(column, cell);
    return true;
  }

  sheet(name: string, date1904: boolean): Sheet {
    const rows: SheetRow[] = [...this.rows].sort(([a], [b]) => a - b).map(([rowNo, cells]) => ({ rowNo, cells }));
    return { name: name.slice(0, 200), rows, date1904, ...(this.truncated ? { truncated: true } : {}) };
  }
}

// Text without the control characters and lone surrogates a database refuses, at most `max` characters.
function cleanText(text: string, max: number): string {
  // oxlint-disable-next-line no-control-regex
  return text.slice(0, max).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').toWellFormed();
}

// ---------------------------------------------------------------------------------------------------------------
// The OLE2 container (MS-CFB): sectors chained through a table, a directory of named streams.

const END_OF_CHAIN = 0xffff_fffe;
const FREE_SECTOR = 0xffff_ffff;
const NO_ENTRY = 0xffff_ffff;
const DIRECTORY_ENTRY = 128;

interface OleEntry {
  name: string;
  type: number;
  left: number;
  right: number;
  child: number;
  start: number;
  size: number;
}

const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

// The sectors of a chain, joined. No stream is longer than the file (`max` bytes), so a loop ends as corrupt.
function readChain(table: Uint32Array, start: number, sector: (id: number) => Uint8Array, max: number, size?: number): Uint8Array {
  const parts: Uint8Array[] = [];
  let total = 0;
  for (let id = start; id !== END_OF_CHAIN && (size === undefined || total < size); id = table[id] ?? FREE_SECTOR) {
    if (id >= table.length || total > max) throw corrupt();
    const part = sector(id);
    parts.push(part);
    total += part.byteLength;
  }
  if (size !== undefined && total < size) throw corrupt();
  return new Uint8Array(Buffer.concat(parts, size === undefined ? total : size));
}

const uint32s = (bytes: Uint8Array): Uint32Array => {
  const view = viewOf(bytes);
  return Uint32Array.from({ length: Math.floor(bytes.byteLength / 4) }, (_, i) => view.getUint32(i * 4, true));
};

// The bytes of the workbook stream of the container.
function workbookStream(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 512) throw corrupt();
  const view = viewOf(bytes);
  const shift = view.getUint16(0x1e, true);
  const miniShift = view.getUint16(0x20, true);
  if ((shift !== 9 && shift !== 12) || miniShift !== 6) throw corrupt();
  const sectorSize = 1 << shift;
  const sectorCount = Math.ceil(bytes.length / sectorSize) - 1;
  // The last sector of a file may be cut short; a sector that starts past the end does not exist.
  const sector = (id: number): Uint8Array => {
    if (id >= sectorCount) throw corrupt();
    const at = (id + 1) * sectorSize;
    return bytes.subarray(at, at + sectorSize);
  };

  // The sectors that hold the sector table: 109 in the header, the rest in a chain of their own. Each is listed once.
  const tableSectors = new Set<number>();
  const addTableSector = (id: number) => {
    if (id === FREE_SECTOR || id === END_OF_CHAIN) return;
    if (id >= sectorCount || tableSectors.has(id)) throw corrupt();
    tableSectors.add(id);
  };
  for (let i = 0; i < 109; i += 1) addTableSector(view.getUint32(0x4c + i * 4, true));
  const seen = new Set<number>();
  for (let id = view.getUint32(0x44, true); id !== END_OF_CHAIN && id !== FREE_SECTOR; ) {
    if (seen.has(id)) throw corrupt();
    seen.add(id);
    const ids = uint32s(sector(id));
    if (ids.length * 4 !== sectorSize) throw corrupt();
    for (const next of ids.subarray(0, -1)) addTableSector(next);
    id = ids[ids.length - 1] ?? END_OF_CHAIN;
  }
  const table = uint32s(new Uint8Array(Buffer.concat([...tableSectors].map(sector))));

  const directory = readChain(table, view.getUint32(0x30, true), sector, bytes.length);
  const directoryView = viewOf(directory);
  const entry = (id: number): OleEntry | null => {
    const at = id * DIRECTORY_ENTRY;
    if (id === NO_ENTRY || at + DIRECTORY_ENTRY > directory.length) return null;
    const nameBytes = Math.min(directoryView.getUint16(at + 64, true), 64);
    return {
      name: Buffer.from(directory.subarray(at, at + Math.max(0, nameBytes - 2))).toString('utf16le').toLowerCase(),
      type: directory[at + 66] ?? 0,
      left: directoryView.getUint32(at + 68, true),
      right: directoryView.getUint32(at + 72, true),
      child: directoryView.getUint32(at + 76, true),
      start: directoryView.getUint32(at + 116, true),
      size: directoryView.getUint32(at + 120, true),
    };
  };
  const root = entry(0);
  if (!root || root.type !== 5) throw corrupt();
  // Only the root's own streams: an embedded workbook sits in a storage of its own.
  const streams = new Map<string, OleEntry>();
  const visited = new Set<number>();
  const pending = [root.child];
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    const item = visited.has(id) ? null : entry(id);
    visited.add(id);
    if (!item) continue;
    if (item.type === 2) streams.set(item.name, item);
    pending.push(item.left, item.right);
  }
  if (streams.has('encryptedpackage')) throw new XlsxError('Tệp được đặt mật khẩu; hãy lưu lại không có mật khẩu');
  const workbook = streams.get('workbook');
  if (!workbook) {
    if (streams.has('book')) throw new XlsxError(`Tệp Excel 5.0/95 chưa được hỗ trợ; ${RESAVE}`);
    throw new XlsxError('Không phải tệp Excel 97-2003 (.xls)');
  }
  if (workbook.size > bytes.length) throw corrupt();
  if (workbook.size >= view.getUint32(0x38, true)) return readChain(table, workbook.start, sector, bytes.length, workbook.size);
  // A small stream is kept in 64-byte sectors inside the root entry's stream, with a table of their own.
  const mini = readChain(table, root.start, sector, bytes.length);
  const miniTable = uint32s(readChain(table, view.getUint32(0x3c, true), sector, bytes.length));
  const miniSector = (id: number): Uint8Array => {
    const at = id << miniShift;
    if (at >= mini.length) throw corrupt();
    return mini.subarray(at, at + (1 << miniShift));
  };
  return readChain(miniTable, workbook.start, miniSector, bytes.length, workbook.size);
}

// ---------------------------------------------------------------------------------------------------------------
// The workbook stream (MS-XLS, BIFF8): records of a type, a length and that many bytes.

const REC = {
  formula: 0x0006,
  eof: 0x000a,
  date1904: 0x0022,
  filePass: 0x002f,
  continue: 0x003c,
  boundSheet: 0x0085,
  mulRk: 0x00bd,
  richString: 0x00d6,
  xf: 0x00e0,
  sst: 0x00fc,
  labelSst: 0x00fd,
  number: 0x0203,
  label: 0x0204,
  boolErr: 0x0205,
  string: 0x0207,
  rk: 0x027e,
  format: 0x041e,
  bof: 0x0809,
} as const;
const BIFF8 = 0x0600;

const ERRORS: Record<number, string> = { 0x00: '#NULL!', 0x07: '#DIV/0!', 0x0f: '#VALUE!', 0x17: '#REF!', 0x1d: '#NAME?', 0x24: '#NUM!', 0x2a: '#N/A' };

interface BiffRecord {
  type: number;
  data: Uint8Array;
  view: DataView;
  // Index just past the record.
  end: number;
}

function recordAt(stream: Uint8Array, at: number): BiffRecord | null {
  if (at + 4 > stream.length) return null;
  const type = (stream[at] ?? 0) | ((stream[at + 1] ?? 0) << 8);
  const end = at + 4 + ((stream[at + 2] ?? 0) | ((stream[at + 3] ?? 0) << 8));
  if (end > stream.length) throw corrupt();
  const data = stream.subarray(at + 4, end);
  return { type, data, view: viewOf(data), end };
}

// Reads strings that may run over a record into its CONTINUE records. Inside the characters of a string each new record
// starts with a flag byte of its own (one or two bytes a character); everything else simply runs on.
class StringReader {
  private readonly segments: Uint8Array[];
  private segment = 0;
  private at = 0;

  constructor(segments: Uint8Array[], at = 0) {
    this.segments = segments;
    this.at = at;
  }

  // Bytes left in the current segment, after moving past the ones that are used up; 0 at the end.
  private available(): number {
    while (this.segment < this.segments.length) {
      const left = (this.segments[this.segment]?.length ?? 0) - this.at;
      if (left > 0) return left;
      this.segment += 1;
      this.at = 0;
    }
    return 0;
  }

  get done(): boolean {
    return this.available() === 0;
  }

  u8(): number {
    if (this.available() === 0) throw corrupt();
    return this.segments[this.segment]?.[this.at++] ?? 0;
  }

  u16(): number {
    return this.u8() | (this.u8() << 8);
  }

  u32(): number {
    return (this.u16() | (this.u16() << 16)) >>> 0;
  }

  private skip(count: number): void {
    let left = count;
    while (left > 0) {
      const available = this.available();
      if (available === 0) throw corrupt();
      const step = Math.min(left, available);
      this.at += step;
      left -= step;
    }
  }

  private characters(count: number, firstFlags: number, max: number): string {
    let wide = (firstFlags & 1) !== 0;
    let left = count;
    let out = '';
    let segment = this.segment;
    // The flag byte was the last of its record: the characters start in the next one, behind another flag byte.
    while (left > 0) {
      const available = this.available();
      if (available === 0) throw corrupt();
      if (this.segment !== segment) {
        segment = this.segment;
        wide = (this.u8() & 1) !== 0;
        continue;
      }
      const width = wide ? 2 : 1;
      const step = Math.min(left, Math.floor(available / width));
      if (step === 0) throw corrupt();
      if (out.length < max) {
        const taken = Math.min(step, max - out.length);
        const raw = this.segments[this.segment]?.subarray(this.at, this.at + taken * width) ?? new Uint8Array();
        out += Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString(wide ? 'utf16le' : 'latin1');
      }
      this.at += step * width;
      left -= step;
    }
    return out;
  }

  // A string with its 16-bit length (or the 8-bit one of a sheet name), formatting runs and phonetic data left out.
  text(max: number, shortLength = false): string {
    const count = shortLength ? this.u8() : this.u16();
    // Excel writes no flag byte for some empty strings at the end of a record.
    if (count === 0 && this.done) return '';
    const flags = this.u8();
    const runs = flags & 0x08 ? this.u16() : 0;
    const extra = flags & 0x04 ? this.u32() : 0;
    const out = this.characters(count, flags, max);
    this.skip(runs * 4 + extra);
    return cleanText(out, max);
  }
}

interface BiffBook {
  stream: Uint8Array;
  date1904: boolean;
  strings: string[];
  formats: Map<number, string>;
  // The number format of each cell style.
  styles: number[];
  sheets: Array<{ name: string; at: number }>;
}

// Excel fills a CONTINUE record before it starts the next, so even the largest table needs far fewer than this.
const MAX_CONTINUES = 20_000;

// A record and the CONTINUE records after it.
function withContinues(stream: Uint8Array, first: BiffRecord): { segments: Uint8Array[]; end: number } {
  const segments = [first.data];
  let end = first.end;
  for (let next = recordAt(stream, end); next?.type === REC.continue; next = recordAt(stream, end)) {
    end = next.end;
    if (next.data.length === 0) continue;
    if (segments.length > MAX_CONTINUES) throw corrupt();
    segments.push(next.data);
  }
  return { segments, end };
}

function readGlobals(stream: Uint8Array, limits: XlsxLimits): BiffBook {
  const first = recordAt(stream, 0);
  if (!first || first.type !== REC.bof || first.data.length < 4) throw corrupt();
  if (first.view.getUint16(0, true) !== BIFF8) throw new XlsxError(`Phiên bản tệp .xls này chưa được hỗ trợ; ${RESAVE}`);
  const book: BiffBook = { stream, date1904: false, strings: [], formats: new Map(), styles: [], sheets: [] };
  let at = first.end;
  for (let record = recordAt(stream, at); record && record.type !== REC.eof; record = recordAt(stream, at)) {
    at = record.end;
    const { data, view } = record;
    switch (record.type) {
      case REC.filePass:
        throw new XlsxError('Tệp được đặt mật khẩu; hãy lưu lại không có mật khẩu');
      case REC.date1904:
        book.date1904 = data.length >= 2 && view.getUint16(0, true) === 1;
        break;
      case REC.format:
        book.formats.set(view.getUint16(0, true), new StringReader([data], 2).text(256));
        break;
      case REC.xf:
        book.styles.push(view.getUint16(2, true));
        break;
      case REC.boundSheet:
        // Worksheets only: a chart, a macro sheet or a Visual Basic module holds no table.
        if (data[5] === 0) book.sheets.push({ at: view.getUint32(0, true), name: new StringReader([data], 6).text(200, true) });
        break;
      case REC.sst: {
        const table = withContinues(stream, record);
        at = table.end;
        const reader = new StringReader(table.segments, 4);
        const count = reader.u32();
        const max = limits.maxRows * limits.maxColumns;
        while (book.strings.length < count && !reader.done) {
          if (book.strings.length >= max) throw new XlsxError('Tệp Excel có quá nhiều ô chữ để đọc');
          book.strings.push(reader.text(limits.maxCellChars));
        }
        break;
      }
      default:
        break;
    }
  }
  return book;
}

function numberCell(book: BiffBook, style: number, value: DecimalValue): SheetCell {
  if (!value.isFinite()) throw new XlsxError('Tệp Excel bị hỏng (ô số không hợp lệ)');
  const id = book.styles[style] ?? 0;
  const code = book.formats.get(id);
  const text = value.toString();
  if (code !== undefined ? isDateFormat(code) : BUILTIN_DATE_FORMATS.has(id)) return { kind: 'date', value: text };
  if (code !== undefined && ZERO_PAD_FORMAT.test(code)) return { kind: 'number', value: text, pad: code.length };
  return { kind: 'number', value: text };
}

// A number packed in 32 bits: a 30-bit integer or the high 30 bits of a double, either one possibly times 100.
function rkValue(raw: number): DecimalValue {
  let value: DecimalValue;
  if (raw & 2) value = new Decimal(raw >> 2);
  else {
    const view = new DataView(new ArrayBuffer(8));
    view.setUint32(0, raw & ~3);
    value = new Decimal(view.getFloat64(0));
  }
  return raw & 1 ? value.div(100) : value;
}

const boolOrError = (value: number, isError: boolean): SheetCell =>
  isError ? { kind: 'text', value: ERRORS[value] ?? '#N/A' } : { kind: 'boolean', value: value === 0 ? 'FALSE' : 'TRUE' };

function readBiffSheet(bytes: Uint8Array, index: number, limits: XlsxLimits): Sheet | null {
  try {
    const book = readGlobals(workbookStream(bytes), limits);
    if (book.sheets.length === 0) throw corrupt();
    const target = book.sheets[index];
    return target ? readBiffRows(book, target, limits) : null;
  } catch (error) {
    // A DataView read past the end of a short record.
    if (error instanceof RangeError) throw corrupt();
    throw error;
  }
}

function readBiffRows(book: BiffBook, target: { name: string; at: number }, limits: XlsxLimits): Sheet {
  const { stream } = book;
  const start = recordAt(stream, target.at);
  if (!start || start.type !== REC.bof) throw corrupt();
  const grid = new Grid(limits);
  const text = (value: string): SheetCell => ({ kind: 'text', value });
  // A formula whose text result follows in a STRING record.
  let formula: { row: number; column: number } | null = null;
  let depth = 1;
  let at = start.end;
  let more = true;
  for (let record = recordAt(stream, at); record && more; record = recordAt(stream, at)) {
    at = record.end;
    const { data, view } = record;
    if (record.type === REC.bof) depth += 1;
    else if (record.type === REC.eof && --depth === 0) break;
    // A chart placed on the sheet has records of its own between BOF and EOF.
    if (depth !== 1) continue;
    const place = () => ({ row: view.getUint16(0, true) + 1, column: view.getUint16(2, true) });
    const put = (cell: SheetCell) => {
      const { row, column } = place();
      formula = null;
      more = grid.set(row, column, cell);
    };
    switch (record.type) {
      case REC.number:
        put(numberCell(book, view.getUint16(4, true), new Decimal(view.getFloat64(6, true))));
        break;
      case REC.rk:
        put(numberCell(book, view.getUint16(4, true), rkValue(view.getInt32(6, true))));
        break;
      case REC.mulRk: {
        const { row, column } = place();
        formula = null;
        for (let i = 0; 4 + i * 6 + 6 <= data.length - 2 && more; i += 1) {
          more = grid.set(row, column + i, numberCell(book, view.getUint16(4 + i * 6, true), rkValue(view.getInt32(6 + i * 6, true))));
        }
        break;
      }
      case REC.labelSst: {
        const value = book.strings[view.getUint32(6, true)];
        if (value === undefined) throw new XlsxError('Tệp Excel bị hỏng (ô chữ trỏ ra ngoài bảng chữ)');
        put(text(value));
        break;
      }
      case REC.label:
      case REC.richString:
        put(text(new StringReader([data], 6).text(limits.maxCellChars)));
        break;
      case REC.boolErr:
        put(boolOrError(view.getUint8(6), view.getUint8(7) !== 0));
        break;
      case REC.formula: {
        if (view.getUint16(12, true) !== 0xffff) {
          // A 0 with "calculate on load" set is the placeholder of a program that never ran the formula: no amount, not 0.
          if (view.getFloat64(6, true) === 0 && view.getUint16(14, true) & 2) {
            formula = null;
            break;
          }
          put(numberCell(book, view.getUint16(4, true), new Decimal(view.getFloat64(6, true))));
          break;
        }
        const kind = view.getUint8(6);
        formula = kind === 0 ? place() : null;
        if (kind === 1 || kind === 2) put(boolOrError(view.getUint8(8), kind === 2));
        break;
      }
      case REC.string: {
        const { segments, end } = withContinues(stream, record);
        at = end;
        const cell: { row: number; column: number } | null = formula;
        formula = null;
        if (cell) more = grid.set(cell.row, cell.column, text(new StringReader(segments).text(limits.maxCellChars)));
        break;
      }
      default:
        break;
    }
  }
  return grid.sheet(target.name, book.date1904);
}

// ---------------------------------------------------------------------------------------------------------------
// The markup formats.

// The page or XML as text: by its byte order mark, else strictly as UTF-8, else by the character set it declares, else
// as Windows-1258 when it reads as Vietnamese.
function markupText(bytes: Uint8Array, limits: XlsxLimits): string {
  if (bytes.byteLength > limits.maxPartBytes) throw new XlsxError('Tệp Excel quá lớn để đọc');
  let text = decodeText(bytes);
  if (text === null) {
    const head = Buffer.from(bytes.subarray(0, 4096)).toString('latin1');
    const declared = /(?:charset|encoding)\s{0,5}=\s{0,5}["']?([A-Za-z0-9_-]{1,40})/i.exec(head)?.[1]?.toLowerCase();
    if (declared === 'windows-1258') text = decodeWindows1258(bytes);
    else if (declared === 'windows-1252' || declared === 'iso-8859-1') text = new TextDecoder('windows-1252').decode(bytes);
    else throw new XlsxError('Tệp Excel dùng bảng mã chữ chưa được hỗ trợ; hãy lưu lại dạng .xlsx');
  }
  if (/<!ENTITY/i.test(text)) throw new XlsxError('Tệp Excel có DOCTYPE/ENTITY, bị từ chối');
  return text;
}

const collapse = (text: string, max: number): string => cleanText(text.replace(/\s+/g, ' ').trim(), max);
const NUMBER = /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/;

// The 1-based position an ss:Index names, else the next one. Positions only go forward, and no sheet goes past `max`.
function indexOf(attrs: Map<string, string>, next: number, max: number): number {
  const declared = attrs.get('Index');
  if (declared === undefined) return next;
  const value = Number(declared);
  if (!Number.isInteger(value) || value < next || value > max) throw new XlsxError('Tệp Excel bị hỏng (các dòng không theo thứ tự)');
  return value;
}

const spanOf = (value: string | undefined, max: number): number => {
  const span = Number(value ?? '0');
  return Number.isInteger(span) && span > 0 ? Math.min(span, max) : 0;
};

// A date and time of the XML ("2026-09-01T00:00:00.000") as the serial day the .xlsx reader returns for a date cell.
function serialOf(value: string): string | null {
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:T[\d:.]*)?$/.exec(value);
  if (!iso) return null;
  const days = Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])) / 86_400_000 + 25_569;
  // Excel counts a 29 February 1900 that never was.
  const serial = days < 61 ? days - 1 : days;
  return serial >= 1 ? String(serial) : null;
}

const MAX_ROW = 1_048_576;
const MAX_COLUMN = 16_384;

function readSpreadsheetMl(xml: string, index: number, limits: XlsxLimits): Sheet | null {
  if (/<!DOCTYPE/i.test(xml)) throw new XlsxError('Tệp Excel có DOCTYPE/ENTITY, bị từ chối');
  const formats = new Map<string, string>();
  let style: string | null = null;
  let sheets = -1;
  let name = '';
  let grid: Grid | null = null;
  let row = 0;
  let column = 0;
  // Columns a merged cell takes to the right of its own.
  let merged = 0;
  let cellStyle: string | undefined;
  // Inside the first Data of a cell: a comment holds a Data element of its own, which is not the cell's value.
  let data: { type: string; text: string } | null = null;
  let open = false;
  let p = 0;
  for (let tag = nextTag(xml, p, xml.length); tag; tag = nextTag(xml, p, xml.length)) {
    if (data) {
      const stop = xml.indexOf('<', p);
      // The tokenizer steps over a comment or an instruction, and the text behind it with it: "15<!-- -->00" is not 15.
      if (xml.startsWith('<!--', stop) || xml.startsWith('<?', stop)) throw new XlsxError('Tệp Excel bị hỏng (ô có nội dung không đọc được)');
      if (data.text.length <= limits.maxCellChars) data.text += decodeXmlText(xml.slice(p, Math.min(stop, p + limits.maxCellChars * 8)));
    }
    p = tag.end;
    const ends = tag.closing || tag.selfClosing;
    if (!grid) {
      if (tag.local === 'Style' && !tag.closing) style = attributes(tag.attrs).get('ID') ?? null;
      else if (tag.local === 'NumberFormat' && !tag.closing && style !== null) formats.set(style, attributes(tag.attrs).get('Format') ?? '');
      else if (tag.local === 'Worksheet' && !tag.closing && ++sheets === index) {
        name = cleanText(attributes(tag.attrs).get('Name') ?? '', 200);
        grid = new Grid(limits);
        if (tag.selfClosing) break;
      }
      continue;
    }
    switch (tag.local) {
      case 'Worksheet':
        // Its end: nothing after it is read.
        return grid.sheet(name, false);
      case 'Row':
        if (!tag.closing) {
          const attrs = attributes(tag.attrs);
          row = indexOf(attrs, row + 1, MAX_ROW);
          column = 0;
          merged = 0;
          // Span: the same empty row repeated.
          if (tag.selfClosing) row = Math.min(row + spanOf(attrs.get('Span'), MAX_ROW), MAX_ROW);
        }
        break;
      case 'Cell':
        if (!tag.closing) {
          const attrs = attributes(tag.attrs);
          column = indexOf(attrs, column + merged + 1, MAX_COLUMN);
          merged = spanOf(attrs.get('MergeAcross'), MAX_COLUMN);
          cellStyle = attrs.get('StyleID');
        }
        open = !ends;
        break;
      case 'Comment':
        // A cell may have a comment and no value.
        open = false;
        break;
      case 'Data':
        if (!ends && open) {
          data = { type: attributes(tag.attrs).get('Type') ?? 'String', text: '' };
          open = false;
        } else if (tag.closing && data) {
          const cell = spreadsheetMlCell(data.type, data.text, cellStyle === undefined ? undefined : formats.get(cellStyle), limits);
          data = null;
          if (!grid.set(row, column - 1, cell)) return grid.sheet(name, false);
        }
        break;
      default:
        break;
    }
  }
  if (sheets < 0) throw new XlsxError('Tệp Excel không có trang tính nào');
  return grid ? grid.sheet(name, false) : null;
}

// The formats the XML calls by a name that has a d, m or y in it and is no date.
const NAMED_NUMBERS = new Set(['general number', 'currency', 'euro currency', 'fixed', 'standard', 'yes/no']);

function spreadsheetMlCell(type: string, raw: string, format: string | undefined, limits: XlsxLimits): SheetCell {
  const value = raw.trim();
  switch (type) {
    case 'Number':
      if (!NUMBER.test(value)) throw new XlsxError('Tệp Excel bị hỏng (ô số không hợp lệ)');
      if (format === undefined) return { kind: 'number', value };
      if (!NAMED_NUMBERS.has(format.toLowerCase()) && isDateFormat(format)) return { kind: 'date', value };
      return ZERO_PAD_FORMAT.test(format) ? { kind: 'number', value, pad: format.length } : { kind: 'number', value };
    case 'DateTime': {
      const serial = serialOf(value);
      return serial === null ? { kind: 'text', value: cleanText(value, limits.maxCellChars) } : { kind: 'date', value: serial };
    }
    case 'Boolean':
      return { kind: 'boolean', value: value === '1' ? 'TRUE' : 'FALSE' };
    default:
      return { kind: 'text', value: cleanText(raw, limits.maxCellChars) };
  }
}

// The names of U+00A0 to U+00FF in HTML, in order, and the few others an export writes.
const LATIN1_NAMES =
  'nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml';
const HTML_ENTITIES: ReadonlyMap<string, string> = new Map([
  ...LATIN1_NAMES.split(' ').map((entity, i): [string, string] => [entity, String.fromCharCode(0xa0 + i)]),
  ['ndash', '\u2013'],
  ['mdash', '\u2014'],
  ['lsquo', '\u2018'],
  ['rsquo', '\u2019'],
  ['ldquo', '\u201c'],
  ['rdquo', '\u201d'],
  ['hellip', '\u2026'],
]);
// Browsers take the Latin-1 names without their semicolon too, whatever follows: "&nbsp1500000".
const BARE_ENTITY = new RegExp(`&(${LATIN1_NAMES.split(' ').sort((a, b) => b.length - a.length).join('|')})`, 'g');
// The predefined XML entities and character references are decoded last, so "&amp;nbsp;" stays the text "&nbsp;".
const htmlText = (text: string): string =>
  text.includes('&')
    ? decodeXmlText(text.replace(/&([A-Za-z]{2,8}[1-4]{0,2});/g, (whole, entity: string) => HTML_ENTITIES.get(entity) ?? whole).replace(BARE_ENTITY, (whole, entity: string) => HTML_ENTITIES.get(entity) ?? whole))
    : text;

// The attributes of an HTML tag by lower-case name: quoted, bare or without a value, spaces around the "=" allowed. One
// forward pass; the first of two attributes of a name counts, as in a browser.
function htmlAttributes(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  const isSpace = (at: number) => /\s/.test(raw[at] ?? '');
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && (isSpace(i) || raw[i] === '/')) i += 1;
    const start = i;
    // A "=" in front belongs to the name, so every round moves on.
    while (i < raw.length && !isSpace(i) && raw[i] !== '/' && (raw[i] !== '=' || i === start)) i += 1;
    const name = raw.slice(start, i).toLowerCase();
    while (i < raw.length && isSpace(i)) i += 1;
    let value = '';
    if (raw[i] === '=') {
      i += 1;
      while (i < raw.length && isSpace(i)) i += 1;
      const quote = raw[i];
      const from = quote === '"' || quote === "'" ? i + 1 : i;
      if (from > i) {
        const close = raw.indexOf(quote ?? '', from);
        i = close < 0 ? raw.length : close;
      } else while (i < raw.length && !isSpace(i)) i += 1;
      value = raw.slice(from, i);
      if (from > start && raw[i] === quote) i += 1;
    }
    if (name !== '' && !out.has(name)) out.set(name, value.trim());
  }
  return out;
}

// Whether the text a cell shows is this exact number, rounded and written with separators, a sign, a percent or the
// currency, in units, thousands or millions (Excel's "#,##0,"). A date next to its serial is not, nor is a code whose leading zeros the number has lost.
const EXACT_NUMBER = /^-?\d{1,30}(\.\d{1,30})?([eE][-+]?\d{1,3})?$/;
function showsNumber(shown: string, exact: string): boolean {
  if (/^-?\d(?:[.,]\d{1,20})?E[-+]?\d{1,3}$/i.test(shown)) return true;
  const plain = shown.replace(/\s|VND|VNĐ|đ|₫|[()+%-]/gi, '');
  if (plain.length > 60 || !/^\d[\d.,]*$/.test(plain) || /^0\d/.test(plain)) return false;
  const value = new Decimal(exact).abs().times(shown.includes('%') ? 100 : 1);
  const whole = plain.replace(/[.,]/g, '');
  const separator = Math.max(plain.lastIndexOf('.'), plain.lastIndexOf(','));
  const decimals = plain.slice(separator + 1);
  const fraction = separator > 0 && decimals !== '' ? `${plain.slice(0, separator).replace(/[.,]/g, '')}.${decimals}` : null;
  return [1, 1_000, 1_000_000].some((unit) => {
    const scaled = value.div(unit);
    return scaled.toDecimalPlaces(0).eq(whole) || (fraction !== null && scaled.toDecimalPlaces(decimals.length).eq(fraction));
  });
}

// Where a cell's text breaks into a new line. The amount readers drop white space, so two numbers on two lines would read
// as one: they are kept apart by a slash, which no amount has; a
// currency may stand on either side. A date and its time on two lines stay one text.
const BREAK = '\ue000';
const cellText = (text: string): string =>
  text
    .replace(/[\s\ue000]+/g, (gap) => (gap.includes(BREAK) ? BREAK : ' '))
    .replace(/([\d)%.,]|VN[DĐ]|[đ₫])\ue000(?=(?:VN[DĐ]|[đ₫])? ?[-+(]?\d)(?!\d{1,2}:\d{2}|\d{1,2}[/-]\d{1,2}[/-]\d{4})/gi, '$1 / ')
    .replaceAll(BREAK, ' ');

const SKIPPED = new Set(['script', 'style', 'title', 'xml', 'template', 'noscript']);
const VOID = new Set(['br', 'img', 'input', 'hr', 'wbr', 'col']);
const HIDDEN = /display\s{0,5}:\s{0,5}none/i;
const BLOCKS = new Set(['p', 'div', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'caption', 'body', 'center', 'hr', 'section', 'article', 'dt', 'dd', 'pre', 'blockquote']);

// The page as one sheet, the way Excel opens it: the rows of every table one under the other, and a line of text outside
// a table as a row of one cell. So a title table above the lines is rows above the header, which the readers already
// step over while they still find the account number and the period in it. A table inside a cell adds its rows below, and
// the row it is in goes on after it.
function readHtmlSheet(html: string, limits: XlsxLimits): Sheet {
  const grid = new Grid(limits);
  let lastRow = 0;
  let more = true;
  // Where the innermost open table is: its row counted from its top, the next column, and by column the first of its rows
  // that a cell spanning rows from above leaves free.
  let table = { row: 0, tableRow: 0, column: 0, inRow: false, freeFrom: [] as number[] };
  const outer: Array<typeof table> = [];
  let cell: { column: number; attrs: Map<string, string> } | null = null;
  let text = '';
  const maxRaw = limits.maxCellChars * 8;

  const endText = () => {
    const raw = text;
    text = '';
    const value = collapse(cellText(htmlText(raw)), limits.maxCellChars);
    if (cell) {
      const exact = cell.attrs.get('x:num');
      // Excel's own pages keep the exact number next to the rounded one shown; a date keeps its serial there and is read as shown.
      const number = exact !== undefined && EXACT_NUMBER.test(exact) && showsNumber(value, exact);
      more = grid.set(table.row, cell.column, number ? { kind: 'number', value: exact } : { kind: 'text', value });
      cell = null;
    } else if (value !== '' && !table.inRow) {
      lastRow += 1;
      more = grid.set(lastRow, 0, { kind: 'text', value });
    }
  };
  const startRow = () => {
    lastRow += 1;
    table.row = lastRow;
    table.tableRow += 1;
    table.column = 0;
    table.inRow = true;
  };
  const append = (from: number, to: number) => {
    if (text.length < maxRaw) text += html.slice(from, Math.min(to, from + maxRaw));
  };

  let p = 0;
  while (more) {
    const lt = html.indexOf('<', p);
    append(p, lt < 0 ? html.length : lt);
    if (lt < 0) break;
    const after = html[lt + 1] ?? '';
    if (html.startsWith('<!--', lt)) {
      const close = html.indexOf('-->', lt + 4);
      if (close < 0) break;
      p = close + 3;
      continue;
    }
    const closing = after === '/';
    const nameAt = closing ? lt + 2 : lt + 1;
    if (!/[A-Za-z!?]/.test(html[nameAt] ?? '')) {
      // Not a tag: "a < b".
      append(lt, lt + 1);
      p = lt + 1;
      continue;
    }
    // The end of the tag, past any quoted attribute value.
    let end = nameAt;
    let quote = '';
    let previous = '';
    for (; end < html.length; end += 1) {
      const ch = html[end] ?? '';
      if (quote) {
        if (ch === quote) quote = '';
      } else if ((ch === '"' || ch === "'") && previous === '=') quote = ch;
      else if (ch === '>') break;
      if (!/\s/.test(ch)) previous = ch;
    }
    if (end >= html.length) break;
    p = end + 1;
    let nameEnd = nameAt;
    while (nameEnd < end && !/[\s/]/.test(html[nameEnd] ?? ' ')) nameEnd += 1;
    const name = html.slice(nameAt, Math.min(nameEnd, nameAt + 20)).toLowerCase();
    if (!closing && SKIPPED.has(name) && html[end - 1] !== '/') {
      const close = new RegExp(`</${name}\\s*>`, 'gi');
      close.lastIndex = p;
      if (!close.exec(html)) break;
      p = close.lastIndex;
      continue;
    }
    if (name === 'table') {
      endText();
      if (closing) table = outer.pop() ?? { ...table, inRow: false };
      else {
        outer.push(table);
        table = { row: 0, tableRow: 0, column: 0, inRow: false, freeFrom: [] };
      }
    } else if (name === 'tr') {
      endText();
      table.inRow = false;
      if (!closing) startRow();
    } else if (name === 'td' || name === 'th') {
      endText();
      if (closing) continue;
      if (!table.inRow) startRow();
      const { freeFrom, tableRow } = table;
      while ((freeFrom[table.column] ?? 0) > tableRow) table.column += 1;
      const { column } = table;
      const attrs = htmlAttributes(html.slice(nameEnd, end));
      cell = { column, attrs };
      // The columns and rows the cell covers; the ones past the last column read do not matter.
      const width = Math.max(1, spanOf(attrs.get('colspan'), limits.maxColumns));
      const height = Math.max(1, spanOf(attrs.get('rowspan'), limits.maxRows));
      for (let i = column; i < Math.min(column + width, limits.maxColumns); i += 1) freeFrom[i] = tableRow + height;
      table.column += width;
    } else if (BLOCKS.has(name)) {
      if (cell) text += BREAK;
      else endText();
    }
    // Text the page hides in a cell (a sort key next to the amount shown) is no part of its value.
    const inner = cell && !closing && name !== 'td' && name !== 'th' && !VOID.has(name) ? htmlAttributes(html.slice(nameEnd, end)) : null;
    if (inner && (inner.has('hidden') || HIDDEN.test(inner.get('style') ?? ''))) {
      // The name goes into a pattern below: letters and digits only.
      if (!/^[a-z][a-z0-9]*$/.test(name)) throw new XlsxError('Tệp Excel bị hỏng (ô có nội dung không đọc được)');
      const close = new RegExp(`</${name}\\s*>`, 'gi');
      close.lastIndex = p;
      const found = close.exec(html);
      // One that never ends, or holds cells or an element of its own name, cannot be told from the text that shows.
      if (!found || new RegExp(`<(?:/?t[drh]|/?table|${name})[\\s>/]`, 'i').test(html.slice(p, found.index))) throw new XlsxError('Tệp Excel bị hỏng (ô có nội dung không đọc được)');
      p = close.lastIndex;
    }
  }
  if (more) endText();
  return grid.sheet('', false);
}
