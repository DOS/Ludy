// SPDX-License-Identifier: AGPL-3.0-only
// Test helper: writes the old .xls forms (#13830) byte by byte: a BIFF8 workbook in an OLE2 container, and text in
// Windows-1258. The records are the ones Excel, xlwt and Apache POI write, so the reader meets each way a cell is stored;
// `raw` appends any other record, for hostile files. Node built-ins only.

export type XlsCell =
  | string
  | number
  // A date serial shown as dd/mm/yyyy, a number shown with ten digits, and a whole number of hundredths (how Excel packs 1234.56).
  | { date: number }
  | { zeroPadded: number }
  | { hundredths: number }
  // Text kept in the cell itself, not in the shared table.
  | { label: string }
  | { formula: string | number }
  // A formula the writing program never calculated, with the placeholder it left.
  | { neverRun: number }
  | { bool: boolean }
  | { error: number }
  | null;

export interface XlsOptions {
  sheets?: Array<{ name: string; rows: XlsCell[][]; chart?: boolean }>;
  date1904?: boolean;
  // Split the shared strings into CONTINUE records of at most this many bytes, inside a string's characters too.
  splitStringsAt?: number;
  // Records before the first sheet's cells and in the workbook's globals.
  sheetRecords?: Uint8Array[];
  globalRecords?: Uint8Array[];
  version?: number;
  streamName?: string;
}

const concat = (parts: Uint8Array[]): Buffer => Buffer.concat(parts);
const u16 = (...values: number[]): Buffer => {
  const out = Buffer.alloc(values.length * 2);
  values.forEach((value, i) => out.writeUInt16LE(value, i * 2));
  return out;
};
const u32 = (...values: number[]): Buffer => {
  const out = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => out.writeUInt32LE(value >>> 0, i * 4));
  return out;
};
const f64 = (value: number): Buffer => {
  const out = Buffer.alloc(8);
  out.writeDoubleLE(value);
  return out;
};
export const record = (type: number, ...parts: Uint8Array[]): Buffer => {
  const data = concat(parts);
  return concat([u16(type, data.length), data]);
};

const isWide = (text: string): boolean => [...text].some((ch) => (ch.codePointAt(0) ?? 0) > 0xff);
const chars = (text: string): Buffer => Buffer.from(text, isWide(text) ? 'utf16le' : 'latin1');
const flags = (text: string): Buffer => Buffer.from([isWide(text) ? 1 : 0]);
const longString = (text: string): Buffer => concat([u16(text.length), flags(text), chars(text)]);

// The shared string table: its first record and, past the size, CONTINUE records. A new record inside the characters of
// a string starts with a flag byte.
function sharedTable(strings: string[], size: number): Buffer {
  const records: Buffer[][] = [[u32(strings.length, strings.length)]];
  const used = () => (records.at(-1) ?? []).reduce((sum, part) => sum + part.length, 0);
  const put = (part: Buffer) => records.at(-1)?.push(part);
  for (const text of strings) {
    if (used() + 3 > size) records.push([]);
    put(concat([u16(text.length), flags(text)]));
    const width = isWide(text) ? 2 : 1;
    const body = chars(text);
    for (let at = 0; at < body.length; ) {
      let room = Math.floor((size - used()) / width) * width;
      if (room <= 0) {
        records.push([flags(text)]);
        room = Math.max(width, Math.floor((size - 1) / width) * width);
      }
      put(body.subarray(at, at + room));
      at += room;
    }
  }
  return concat(records.map((parts, i) => record(i === 0 ? 0x00fc : 0x003c, ...parts)));
}

const STYLE = { general: 0, date: 1, zeroPadded: 2 };

function cellRecords(cell: XlsCell, row: number, column: number, shared: (text: string) => number): Buffer[] {
  const at = (style: number) => u16(row, column, style);
  if (cell === null) return [record(0x0201, at(STYLE.general))];
  if (typeof cell === 'string') return [record(0x00fd, at(STYLE.general), u32(shared(cell)))];
  if (typeof cell === 'number') return [record(0x0203, at(STYLE.general), f64(cell))];
  if ('date' in cell) return [record(0x0203, at(STYLE.date), f64(cell.date))];
  if ('zeroPadded' in cell) return [record(0x027e, at(STYLE.zeroPadded), u32((cell.zeroPadded << 2) | 2))];
  if ('hundredths' in cell) return [record(0x027e, at(STYLE.general), u32((cell.hundredths << 2) | 3))];
  if ('label' in cell) return [record(0x0204, at(STYLE.general), longString(cell.label))];
  if ('bool' in cell) return [record(0x0205, at(STYLE.general), Buffer.from([cell.bool ? 1 : 0, 0]))];
  if ('error' in cell) return [record(0x0205, at(STYLE.general), Buffer.from([cell.error, 1]))];
  const tail = Buffer.alloc(8);
  if ('neverRun' in cell) {
    tail.writeUInt16LE(2, 0);
    return [record(0x0006, at(STYLE.general), f64(cell.neverRun), tail)];
  }
  if (typeof cell.formula === 'number') return [record(0x0006, at(STYLE.general), f64(cell.formula), tail)];
  return [record(0x0006, at(STYLE.general), Buffer.from([0, 0, 0, 0, 0, 0, 0xff, 0xff]), tail), record(0x0207, longString(cell.formula))];
}

export function biffStream(rows: XlsCell[][], options: XlsOptions = {}): Buffer {
  const strings: string[] = [];
  const shared = (text: string): number => {
    const found = strings.indexOf(text);
    return found >= 0 ? found : strings.push(text) - 1;
  };
  const version = options.version ?? 0x0600;
  const bof = (type: number) => record(0x0809, u16(version, type, 0, 0), u32(0, 0));
  const eof = record(0x000a);
  const sheets = [{ name: 'Sheet1', rows, chart: false }, ...(options.sheets ?? [])];
  const bodies = sheets.map((sheet, i) =>
    concat([bof(sheet.chart ? 0x20 : 0x10), ...(i === 0 ? (options.sheetRecords ?? []) : []), ...sheet.rows.flatMap((row, r) => row.flatMap((cell, c) => cellRecords(cell, r, c, shared))), eof]),
  );
  const xf = (format: number) => record(0x00e0, u16(0, format), Buffer.alloc(16));
  const format = (id: number, code: string) => record(0x041e, u16(id), longString(code));
  const head = concat([
    bof(0x05),
    ...(options.globalRecords ?? []),
    record(0x0022, u16(options.date1904 ? 1 : 0)),
    format(164, 'dd/mm/yyyy'),
    format(165, '0000000000'),
    xf(0),
    xf(164),
    xf(165),
  ]);
  const table = sharedTable(strings, options.splitStringsAt ?? 8224);
  const bound = (sheet: (typeof sheets)[number], at: number) =>
    record(0x0085, u32(at), Buffer.from([0, sheet.chart ? 2 : 0, sheet.name.length]), flags(sheet.name), chars(sheet.name));
  let at = head.length + sheets.reduce((sum, sheet) => sum + bound(sheet, 0).length, 0) + table.length + eof.length;
  const bounds = sheets.map((sheet, i) => {
    const out = bound(sheet, at);
    at += bodies[i]?.length ?? 0;
    return out;
  });
  return concat([head, ...bounds, table, eof, ...bodies]);
}

const SECTOR = 512;
const END = 0xffff_fffe;
const FREE = 0xffff_ffff;
const pad = (data: Uint8Array, size: number): Buffer => concat([data, Buffer.alloc((size - (data.length % size)) % size)]);

// An OLE2 container with one stream (sectors of 512 bytes). A stream under 4096 bytes goes to the small-sector stream, as
// the format asks.
export function buildOle(name: string, stream: Uint8Array): Uint8Array<ArrayBuffer> {
  const small = stream.length < 4096;
  const body = pad(stream, small ? 64 : SECTOR);
  const content = pad(body, SECTOR);
  const contentSectors = content.length / SECTOR;
  const miniSectors = small ? body.length / 64 : 0;
  const miniTable = small ? Buffer.alloc(Math.ceil((miniSectors * 4) / SECTOR) * SECTOR, 0xff) : Buffer.alloc(0);
  for (let i = 0; i < miniSectors; i += 1) miniTable.writeUInt32LE(i === miniSectors - 1 ? END : i + 1, i * 4);
  const miniTableSectors = miniTable.length / SECTOR;
  // Directory, small-sector table, content, then the sector table itself.
  const before = 1 + miniTableSectors + contentSectors;
  let tableSectors = 1;
  // The header lists 109 table sectors; each list sector after the table names 127 more and the next list sector.
  const listSectors = () => Math.ceil(Math.max(0, tableSectors - 109) / 127);
  while (tableSectors * 128 < before + tableSectors + listSectors()) tableSectors += 1;
  const lists = Buffer.alloc(listSectors() * SECTOR, 0xff);
  const listStart = before + tableSectors;
  const table = Buffer.alloc(tableSectors * SECTOR, 0xff);
  const chain = (from: number, count: number) => {
    for (let i = 0; i < count; i += 1) table.writeUInt32LE(i === count - 1 ? END : from + i + 1, (from + i) * 4);
  };
  chain(0, 1);
  chain(1, miniTableSectors);
  chain(1 + miniTableSectors, contentSectors);
  for (let i = 0; i < tableSectors; i += 1) table.writeUInt32LE(0xffff_fffd, (before + i) * 4);
  for (let i = 0; i < listSectors(); i += 1) {
    table.writeUInt32LE(0xffff_fffc, (listStart + i) * 4);
    lists.writeUInt32LE(i === listSectors() - 1 ? END : listStart + i + 1, (i * 128 + 127) * 4);
  }

  const entry = (entryName: string, type: number, child: number, start: number, size: number) => {
    const out = Buffer.alloc(128);
    out.write(entryName, 0, 'utf16le');
    out.writeUInt16LE((entryName.length + 1) * 2, 64);
    out[66] = type;
    out[67] = 1;
    for (const [value, offset] of [[FREE, 68], [FREE, 72], [child, 76], [start, 116], [size, 120]] as const) out.writeUInt32LE(value, offset);
    return out;
  };
  const contentStart = 1 + miniTableSectors;
  const directory = pad(
    concat([entry('Root Entry', 5, 1, small ? contentStart : END, small ? body.length : 0), entry(name, 2, FREE, small ? 0 : contentStart, stream.length)]),
    SECTOR,
  );

  const header = Buffer.alloc(SECTOR, 0xff);
  header.fill(0, 0, 0x4c);
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(header);
  u16(0x3e, 3, 0xfffe, 9, 6).copy(header, 0x18);
  u32(tableSectors, 0, 0, 4096, small ? 1 : END, miniTableSectors, listSectors() > 0 ? listStart : END, listSectors()).copy(header, 0x2c);
  for (let i = 0; i < tableSectors; i += 1) {
    if (i < 109) header.writeUInt32LE(before + i, 0x4c + i * 4);
    else lists.writeUInt32LE(before + i, (Math.floor((i - 109) / 127) * 128 + ((i - 109) % 127)) * 4);
  }
  return new Uint8Array(concat([header, directory, miniTable, content, table, lists]));
}

export function buildXls(rows: XlsCell[][], options: XlsOptions = {}): Uint8Array<ArrayBuffer> {
  return buildOle(options.streamName ?? 'Workbook', biffStream(rows, options));
}

// Text as Windows-1258 writes it: a letter with a tone the code page has no byte for is its base letter and the tone.
export function windows1258(text: string): Uint8Array<ArrayBuffer> {
  const bytes: number[] = [];
  const decoder = new TextDecoder('windows-1258');
  const byteOf = new Map(Array.from({ length: 256 }, (_, i) => [decoder.decode(Uint8Array.of(i)), i]));
  const tones = /[\u0300\u0301\u0303\u0309\u0323]/;
  for (const ch of text.normalize('NFC')) {
    const whole = byteOf.get(ch);
    const parts = ch.normalize('NFD');
    const tone = tones.exec(parts)?.[0];
    const letters = whole === undefined && tone ? [parts.replace(tone, '').normalize('NFC'), tone] : [ch];
    for (const letter of letters) {
      const byte = byteOf.get(letter);
      if (byte === undefined) throw new Error(`no Windows-1258 byte for ${letter}`);
      bytes.push(byte);
    }
  }
  return Uint8Array.from(bytes);
}
