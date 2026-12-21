// SPDX-License-Identifier: AGPL-3.0-only
// A bank statement that arrives as a file (#2142), on the worker's side: the real sandbox reads made-up statements, a fake
// runtime records what the worker asks of the finance module. What the command does with the lines (the mapping, the
// dedupe keys, nothing written for an unmapped account) is covered on PostgreSQL in finance-bank.db.test.ts.
import { describe, expect, it } from 'vitest';
import { EXTRACT_LIMIT_RETRIES, EXTRACT_LIMITS, ExtractServiceError, type ExtractClient } from '@ludy/extract-contract';
import { sha256Hex, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import { readStatementFile, statementFileRows, type StatementStageOutcome } from '@ludy/mod-finance';
import { inProcessExtract } from './extract-service.ts';
import { STATEMENT_ACCOUNT, statementCsv, statementRows, statementXlsx } from '../../extract/test/statement-fixture.ts';
import { buildXlsx } from '../../extract/test/xlsx-fixture.ts';
import { buildZip } from '../../extract/test/zip-fixture.ts';

const ZIP = 'application/zip';
const CSV = 'text/csv';
const ORG = '0190a000-0000-7000-8000-000000000001';
const FILE = '0190a000-0000-7000-8000-0000000000f1';

class MemoryStore implements BlobStore {
  readonly blobs = new Map<string, Uint8Array>();
  async put(key: string, bytes: Uint8Array) {
    this.blobs.set(key, bytes);
    return `content:${sha256Hex(bytes)}`;
  }
  async get(key: string) {
    const bytes = this.blobs.get(key);
    if (!bytes) throw new Error('missing blob');
    return bytes;
  }
  async delete(key: string) {
    this.blobs.delete(key);
  }
}

interface Call {
  name: string;
  input: Record<string, unknown>;
}

// A runtime that answers finance.extraction.file with the file and finance.bank.statement_stage (a read-only query) with
// `outcome`, and keeps every execute it was asked for: the worker writes nothing but the record of the file's read.
function harness(
  bytes: Uint8Array,
  contentType: string,
  outcome: StatementStageOutcome,
  options: { hasExtraction?: boolean; extract?: ExtractClient; version?: number; due?: boolean } = {},
) {
  const store = new MemoryStore();
  const sha256 = sha256Hex(bytes);
  store.blobs.set('k', bytes);
  const calls: Call[] = [];
  const queries: Array<Record<string, unknown>> = [];
  const stages: Array<Record<string, unknown>> = [];
  const runtime = {
    query: async (name: string, input: Record<string, unknown>) => {
      if (name === 'finance.bank.statement_stage') {
        stages.push(input);
        return outcome;
      }
      if (name !== 'finance.extraction.file') throw new Error(`unexpected query ${name}`);
      queries.push(input);
      // With a version the file has a (pending) run; without one, whether it was read already.
      return { id: FILE, filename: 'sao-ke.xlsx', content_type: contentType, storage_key: 'k', generation: null, sha256, hasExtraction: options.hasExtraction ?? options.version !== undefined, due: options.due ?? true, aiStopped: false };
    },
    execute: async (name: string, input: Record<string, unknown>) => {
      calls.push({ name, input });
      return {};
    },
  } as unknown as Runtime;
  const extract = options.extract ?? inProcessExtract();
  return { calls, queries, stages, run: (attempt = 0, version?: number) => readStatementFile({ runtime, store, extract }, ORG, FILE, attempt, version) };
}

const staged: StatementStageOutcome = {
  outcome: 'staged',
  summary: {
    state: 'staged',
    accountNumber: STATEMENT_ACCOUNT,
    accountMask: '*******1234',
    bankAccount: '1121',
    legalEntityId: '0190a000-0000-7000-8000-0000000000e1',
    filename: 'sao-ke.xlsx',
    lines: 3,
    newLines: 3,
    duplicateLines: 0,
    conflictLines: 0,
    conflictRows: [],
    feed: null,
    skippedRows: [],
    skippedRowCount: 0,
    from: '2026-09-01',
    to: '2026-09-03',
    totalIn: '2000000',
    totalOut: '861000',
  },
};
const unmapped: StatementStageOutcome = { outcome: 'unmapped', accountNumber: STATEMENT_ACCOUNT };

describe('readStatementFile', () => {
  it('reads an .xlsx statement that arrived as a ZIP and stages it: the rows are kept with the file\'s read, nothing is stored', async () => {
    const h = harness(statementXlsx(), ZIP, staged);
    expect(await h.run()).toEqual({ handled: true });
    // The only write is the record of the file's read: no lines are stored and no import is asked for.
    expect(h.calls.map((c) => c.name)).toEqual(['kernel.extraction.record']);
    expect(h.stages[0]).toMatchObject({ fileId: FILE, filename: 'sao-ke.xlsx', accountNumber: STATEMENT_ACCOUNT });
    const rows = (h.stages[0]?.['rows'] ?? []) as Array<Record<string, unknown>>;
    expect(rows.map((r) => [r['rowNo'], r['date'], r['moneyIn'], r['moneyOut'], r['balance'], r['reference']])).toEqual([
      [7, '01/09/2026', '2000000', '', '12000000', 'FT26244000001'],
      [8, '02/09/2026', '', '11000', '11989000', 'FT26245000002'],
      [9, '03/09/2026', '', '850000', '11139000', 'FT26246000003'],
    ]);
    const record = h.calls[0];
    expect(record?.input).toMatchObject({
      fileId: FILE,
      status: 'done',
      proposal: null,
      error: null,
      result: { kind: 'bank_statement', summary: { state: 'staged', bankAccount: '1121', lines: 3, newLines: 3, from: '2026-09-01', to: '2026-09-03', totalIn: '2000000', totalOut: '861000' }, rows },
      summary: 'Sao kê tài khoản 1121 chờ nhập: 3 dòng, 3 dòng mới',
    });
  });

  it('reads an .xlsx statement the same way when cut-over skips lines, naming the skip in its summary (#4223)', async () => {
    const withFeed: StatementStageOutcome = {
      outcome: 'staged',
      summary: {
        ...staged.summary,
        newLines: 1,
        duplicateLines: 0,
        feed: { from: '2026-09-02', leftOut: 2 },
      },
    };
    const h = harness(statementXlsx(), ZIP, withFeed);
    expect(await h.run()).toEqual({ handled: true });
    expect(h.calls[0]?.input).toMatchObject({
      summary: 'Sao kê tài khoản 1121 chờ nhập: 3 dòng, 1 dòng mới, 2 dòng bỏ qua (nguồn tự động từ 2026-09-02)',
    });
  });

  it('records the read of a statement stored as a ZIP as a statement run, which kernel.extraction.record lets through', async () => {
    const h = harness(statementXlsx(), ZIP, staged);
    await h.run();
    // A ZIP is let through only for a statement run (flag, method unsupported, no proposal).
    expect(h.calls.at(-1)?.input).toMatchObject({ statement: true, method: 'unsupported', proposal: null });
    expect(h.calls.at(-1)?.input).not.toHaveProperty('version');
  });

  it('reads again a statement whose account was unmapped when it was read, on the run that was asked for (#2142)', async () => {
    const h = harness(statementXlsx(), ZIP, staged, { version: 2 });
    expect(await h.run(0, 2)).toEqual({ handled: true });
    expect(h.queries.at(-1)).toMatchObject({ fileId: FILE, version: 2 });
    expect(h.calls.at(-1)?.input).toMatchObject({ fileId: FILE, version: 2, status: 'done', statement: true });
    // A re-read that is no longer pending (another job answered it) is left alone.
    const gone = harness(statementXlsx(), ZIP, staged, { version: 2, due: false });
    expect(await gone.run(0, 2)).toEqual({ handled: true });
    expect(gone.calls).toEqual([]);
  });

  it('reads a CSV statement the same way', async () => {
    const h = harness(statementCsv(), CSV, staged);
    expect(await h.run()).toEqual({ handled: true });
    expect(h.calls.map((c) => c.name)).toEqual(['kernel.extraction.record']);
    expect(h.stages[0]).toMatchObject({ accountNumber: STATEMENT_ACCOUNT });
  });

  it('records an account number no one mapped as a failed read with the reason, which the Inbox shows', async () => {
    const h = harness(statementXlsx(), ZIP, unmapped);
    expect(await h.run()).toEqual({ handled: true });
    const record = h.calls.at(-1);
    expect(record?.name).toBe('kernel.extraction.record');
    expect(record?.input).toMatchObject({ status: 'failed', proposal: null, result: null });
    // The number is shown masked, last four digits only (#2211): the text is kept in the file's read result, the whole number is not.
    const error = String(record?.input['error']);
    expect(error).toContain('*******1234');
    expect(error).not.toContain(STATEMENT_ACCOUNT);
    expect(error).not.toContain('1988');
    expect(error).toContain('chưa được liên kết');
  });

  it('masks the account number in the failed read of a number linked to several bank accounts too (#2211)', async () => {
    const h = harness(statementXlsx(), ZIP, { outcome: 'ambiguous', accountNumber: STATEMENT_ACCOUNT });
    expect(await h.run()).toEqual({ handled: true });
    const record = h.calls.at(-1);
    expect(record?.name).toBe('kernel.extraction.record');
    expect(record?.input).toMatchObject({ status: 'failed', proposal: null, result: null });
    const error = String(record?.input['error']);
    expect(error).toContain('*******1234');
    expect(error).not.toContain(STATEMENT_ACCOUNT);
    expect(error).toContain('nhiều tài khoản ngân hàng');
  });

  it('records a statement with no account number as a failed read, and stores nothing', async () => {
    const h = harness(statementCsv({ account: null }), CSV, { outcome: 'unmapped', accountNumber: null });
    expect(await h.run()).toEqual({ handled: true });
    expect(h.stages[0]).toMatchObject({ accountNumber: null });
    expect(h.calls.at(-1)?.input).toMatchObject({ status: 'failed' });
    expect(String(h.calls.at(-1)?.input['error'])).toContain('Không tìm thấy số tài khoản');
  });

  it('tells the person what to fix when the lines are refused', async () => {
    const h = harness(statementXlsx(), ZIP, { outcome: 'refused', code: 'BANK_IMPORT_INVALID', message: 'x', rows: [8, 9] });
    expect(await h.run()).toEqual({ handled: true });
    expect(String(h.calls.at(-1)?.input['error'])).toContain('dòng 8, 9');
  });

  it('leaves a ZIP of invoices, another workbook and a file that is not a statement to the caller, who opens or reads them as before', async () => {
    const archive = buildZip([{ name: 'hoa-don.xml', data: new TextEncoder().encode('<HDon/>') }]);
    for (const bytes of [archive, buildXlsx([['Họ tên', 'Địa chỉ'], ['An', 'Hà Nội']])]) {
      const h = harness(bytes, ZIP, staged);
      expect(await h.run()).toEqual({ handled: false });
      expect(h.calls).toEqual([]);
    }
    // An invoice or a photo is never offered to the sandbox as a statement.
    const xml = harness(new TextEncoder().encode('<HDon/>'), 'application/xml', staged, { extract: { extract: async () => Promise.reject(new Error('not called')) } });
    expect(await xml.run()).toEqual({ handled: false });
  });

  it('takes exactly the archive path for a ZIP that only pretends to be a statement: a bomb, an entity, a damaged or oversized file (#2142)', async () => {
    const bomb = buildXlsx(statementRows(), { override: { 'xl/worksheets/sheet1.xml': `<worksheet><sheetData>${' '.repeat(40 * 1024 * 1024)}</sheetData></worksheet>` } });
    const entity = buildXlsx(statementRows(), { override: { 'xl/worksheets/sheet1.xml': '<!DOCTYPE x [<!ENTITY a "b">]><worksheet/>' } });
    const damaged = statementXlsx().slice(0, 200);
    for (const bytes of [bomb, entity, damaged]) {
      const h = harness(bytes, ZIP, staged);
      expect(await h.run()).toEqual({ handled: false });
      // Nothing was stored and nothing recorded: the caller opens it as an archive, with the limits it always had.
      expect(h.calls).toEqual([]);
    }
    // A ZIP past the statement size cap (the sandbox refuses it at the door), or one that keeps timing out after its
    // retries, is an archive's too; before the retries run out a timeout is retried like any other sandbox failure.
    const refuse = (code: 'too_large' | 'timeout' | 'memory'): ExtractClient => ({ extract: async () => ({ ok: false, code, message: 'x' }) as never });
    for (const code of ['too_large', 'timeout', 'memory'] as const) {
      expect(await harness(statementXlsx(), ZIP, staged, { extract: refuse(code) }).run(EXTRACT_LIMIT_RETRIES)).toEqual({ handled: false });
    }
    // Over the statement cap the sandbox is not even asked: a big ZIP is an archive, a big CSV is refused as too large.
    const never: ExtractClient = { extract: async () => Promise.reject(new Error('not called')) };
    const big = new Uint8Array(EXTRACT_LIMITS.maxStatementBytes + 1);
    big.set([0x50, 0x4b, 0x03, 0x04]);
    expect(await harness(big, ZIP, staged, { extract: never }).run()).toEqual({ handled: false });
    const bigCsv = harness(big, CSV, staged, { extract: never });
    expect(await bigCsv.run()).toEqual({ handled: true });
    expect(String(bigCsv.calls[0]?.input['error'])).toContain('10 MB');
    await expect(harness(statementXlsx(), ZIP, staged, { extract: refuse('timeout') }).run(0)).rejects.toThrow(/limit/);
    await expect(harness(statementXlsx(), ZIP, staged, { extract: { extract: async () => Promise.reject(new Error('sandbox down')) } }).run()).rejects.toThrow('sandbox down');
  });

  it('ends a CSV the sandbox cannot read as a clear refusal in the Inbox, never as a crash', async () => {
    const binary = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0x01, 0x02, 0xff, 0xfe, 0x0a, 0x2c]);
    const h = harness(binary, CSV, staged);
    expect(await h.run()).toEqual({ handled: true });
    expect(h.calls[0]?.input).toMatchObject({ status: 'failed', proposal: null });
    expect(String(h.calls[0]?.input['error'])).toContain('Không nhận ra sao kê');
    const tooLarge = harness(statementCsv(), CSV, staged, { extract: { extract: async () => ({ ok: false, code: 'too_large', message: 'x' }) as never } });
    expect(await tooLarge.run()).toEqual({ handled: true });
    expect(String(tooLarge.calls[0]?.input['error'])).toContain('10 MB');
  });

  it('fails a CSV that is no statement with the reason, since nothing else would read it', async () => {
    const h = harness(new TextEncoder().encode('Họ tên,Địa chỉ\nAn,Hà Nội\n'), CSV, staged);
    expect(await h.run()).toEqual({ handled: true });
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.input).toMatchObject({ status: 'failed' });
    expect(String(h.calls[0]?.input['error'])).toContain('Không nhận ra sao kê');
  });

  it('skips a file that was read already, so a retried job or an opened archive is not read twice', async () => {
    const h = harness(statementXlsx(), ZIP, staged, { hasExtraction: true, extract: { extract: async () => Promise.reject(new Error('not called')) } });
    expect(await h.run()).toEqual({ handled: true });
    expect(h.calls).toEqual([]);
  });

  it('fails a statement over the line cap with the reason', async () => {
    const lines = Array.from({ length: 5001 }, (_, i) => ({ date: '01/09/2026', description: `d${i}`, moneyIn: 1000, reference: `FT${i}` }));
    const h = harness(statementXlsx({ lines }), ZIP, staged);
    expect(await h.run()).toEqual({ handled: true });
    expect(h.calls).toHaveLength(1);
    expect(String(h.calls[0]?.input['error'])).toContain('hơn 5.000 dòng');
  });

  it('forwards skipped dateless rows holding an amount to statement_stage and records them on summary (#2188)', async () => {
    const xlsx = buildXlsx([
      [`Số tài khoản: ${STATEMENT_ACCOUNT}`],
      ['Ngày giao dịch', 'Diễn giải', 'Ghi nợ', 'Ghi có', 'Số dư'],
      ['01/09/2026', 'Thu tiền hàng', null, 2_000_000, 12_000_000],
      [null, 'Phí chuyển khoản cùng ngày', 11_000, null, null],
      [null, 'Tổng cộng', 11_000, 2_000_000, null],
    ]);
    const withSkipped: StatementStageOutcome = {
      outcome: 'staged',
      summary: {
        ...staged.summary,
        lines: 1,
        newLines: 1,
        skippedRows: [{ rowNo: 4, amount: '-11000' }],
        skippedRowCount: 1,
      },
    };
    const h = harness(xlsx, ZIP, withSkipped);
    expect(await h.run()).toEqual({ handled: true });
    expect(h.stages[0]).toMatchObject({
      skippedRows: [{ rowNo: 4, amount: '-11000' }],
      skippedRowCount: 1,
    });
    expect(h.calls[0]?.input).toMatchObject({
      status: 'done',
      result: { kind: 'bank_statement', summary: { skippedRows: [{ rowNo: 4, amount: '-11000' }], skippedRowCount: 1 } },
      summary: 'Sao kê tài khoản 1121 chờ nhập: 1 dòng, 1 dòng mới, 1 dòng thiếu ngày bị bỏ qua',
    });
  });

  it('records a clear failure naming row numbers when every row with an amount has no date (#2188)', async () => {
    const xlsx = buildXlsx([
      [`Số tài khoản: ${STATEMENT_ACCOUNT}`],
      ['Ngày giao dịch', 'Diễn giải', 'Ghi nợ', 'Ghi có'],
      [null, 'Thu tiền', null, 500_000],
      [null, 'Chi phí', 50_000, null],
    ]);
    const h = harness(xlsx, ZIP, staged);
    expect(await h.run()).toEqual({ handled: true });
    expect(h.stages).toEqual([]);
    expect(h.calls[0]?.input).toMatchObject({ status: 'failed' });
    expect(String(h.calls[0]?.input['error'])).toContain('dòng 3, 4');
  });

  it('stages a recognized PDF bank statement and passes non-statement, oversized, or errored PDFs to invoice extraction (#10904)', async () => {
    const PDF = 'application/pdf';
    const pdfBytes = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');
    const vcbText = [
      'NGAN HANG TMCP NGOAI THUONG VIET NAM - VIETCOMBANK',
      'SAO KE TAI KHOAN',
      `So tai khoan: ${STATEMENT_ACCOUNT}`,
      'So du dau ky: 10.000.000',
      'Ngay GD | So CT | Ghi no | Ghi co | So du | Noi dung',
      '01/09/2026 | 5201.00001 | 0 | 2.000.000 | 12.000.000 | Thu tien khach hang',
      'So du cuoi ky: 12.000.000',
    ].join('\n');

    // 1. Recognized VCB PDF stages cleanly without auto-posting.
    const okPdf = harness(pdfBytes, PDF, staged, {
      extract: { extract: async () => ({ ok: true, kind: 'pdf_text', text: vcbText, pages: 1 }) as never },
    });
    expect(await okPdf.run()).toEqual({ handled: true });
    expect(okPdf.stages).toHaveLength(1);
    expect(okPdf.calls.map((c) => c.name)).toEqual(['kernel.extraction.record']);
    expect(okPdf.calls[0]?.input).toMatchObject({ status: 'done', statement: true, proposal: null });

    // 2. Non-statement VAT invoice PDF returns handled: false so extractAndPropose handles it.
    const invoicePdf = harness(pdfBytes, PDF, staged, {
      extract: {
        extract: async () =>
          ({
            ok: true,
            kind: 'pdf_text',
            text: 'HOA DON GIA TRI GIA TANG\nMau so: 1/001\nKy hieu: C26TAA\nTong cong: 5.500.000 VND',
            pages: 1,
          }) as never,
      },
    });
    expect(await invoicePdf.run()).toEqual({ handled: false });
    expect(invoicePdf.calls).toEqual([]);

    // 3. Truncated PDF text refuses staging rather than importing a partial statement.
    const truncatedPdf = harness(pdfBytes, PDF, staged, {
      extract: {
        extract: async () =>
          ({ ok: true, kind: 'pdf_text', text: `${vcbText}\n${' '.repeat(EXTRACT_LIMITS.maxTextChars)}`, pages: 10 }) as never,
      },
    });
    expect(await truncatedPdf.run()).toEqual({ handled: true });
    expect(truncatedPdf.calls[0]?.input).toMatchObject({ status: 'failed' });
    expect(String(truncatedPdf.calls[0]?.input['error'])).toContain('bị cắt bớt');

    // 4. PDF over the 5,000-row limit records TOO_MANY failure.
    const manyRows = Array.from({ length: EXTRACT_LIMITS.maxStatementRows + 2 }, (_, idx) => {
      const day = String((idx % 28) + 1).padStart(2, '0');
      return `${day}/09/2026 | R${idx} | 0 | 1000 | ${10_000_000 + (idx + 1) * 1000} | Row ${idx}`;
    });
    const tooManyPdf = harness(pdfBytes, PDF, staged, {
      extract: {
        extract: async () =>
          ({
            ok: true,
            kind: 'pdf_text',
            text: `VIETCOMBANK\nSAO KE TAI KHOAN\nSo tai khoan: ${STATEMENT_ACCOUNT}\nNgay GD | So CT | Ghi no | Ghi co | So du | Noi dung\n${manyRows.join('\n')}`,
            pages: 20,
          }) as never,
      },
    });
    expect(await tooManyPdf.run()).toEqual({ handled: true });
    expect(tooManyPdf.calls[0]?.input).toMatchObject({ status: 'failed' });

    // 4b. PDF with a malformed dated transaction row fails closed rather than staging with missing transactions.
    const malformedRowPdf = harness(pdfBytes, PDF, staged, {
      extract: {
        extract: async () =>
          ({
            ok: true,
            kind: 'pdf_text',
            text: `${vcbText}\n02/09/2026 | 5201.00002 | 500.000 | 500.000 | 12.000.000 | Dong loi ca no va co`,
            pages: 1,
          }) as never,
      },
    });
    expect(await malformedRowPdf.run()).toEqual({ handled: true });
    expect(malformedRowPdf.stages).toEqual([]);
    expect(malformedRowPdf.calls[0]?.input).toMatchObject({ status: 'failed' });
    expect(String(malformedRowPdf.calls[0]?.input['error'])).toContain('1 dòng giao dịch không đọc được');

    // 5. Already-read PDF (hasExtraction) and non-due re-read (due: false) return handled: true without calling extract.
    const neverExtract: ExtractClient = { extract: async () => Promise.reject(new Error('not called')) };
    const seenPdf = harness(pdfBytes, PDF, staged, { hasExtraction: true, extract: neverExtract });
    expect(await seenPdf.run()).toEqual({ handled: true });
    expect(seenPdf.calls).toEqual([]);
    const notDuePdf = harness(pdfBytes, PDF, staged, { version: 2, due: false, extract: neverExtract });
    expect(await notDuePdf.run(0, 2)).toEqual({ handled: true });
    expect(notDuePdf.calls).toEqual([]);

    // 6. Oversized PDF (> 10 MB) and transient ExtractServiceError / sandbox failure return handled: false for invoice path.
    const bigPdf = new Uint8Array(EXTRACT_LIMITS.maxStatementBytes + 1);
    bigPdf.set([0x25, 0x50, 0x44, 0x46, 0x2d]);
    expect(await harness(bigPdf, PDF, staged, { extract: neverExtract }).run()).toEqual({ handled: false });
    const serviceErr = harness(pdfBytes, PDF, staged, {
      extract: { extract: async () => Promise.reject(new ExtractServiceError('unavailable', 'sandbox busy')) },
    });
    expect(await serviceErr.run()).toEqual({ handled: false });
    const limitErr = harness(pdfBytes, PDF, staged, {
      extract: { extract: async () => ({ ok: false, code: 'timeout', message: 'timeout' }) as never },
    });
    expect(await limitErr.run(0)).toEqual({ handled: false });
  });
});

describe('statementFileRows', () => {
  it('turns a typed amount into plain digits as the browser import does, and keeps a stored number as it is', () => {
    const rows = statementFileRows([
      { rowNo: 2, date: '01/09/2026', description: 'a', reference: 'r', moneyIn: { kind: 'text', value: '1.500.000' }, moneyOut: null, balance: { kind: 'number', value: '1.5E+7' } },
      { rowNo: 3, date: '02/09/2026', description: 'b', reference: '', moneyIn: null, moneyOut: { kind: 'text', value: '1,5' }, balance: { kind: 'text', value: '1e3' } },
    ]);
    expect(rows).toEqual([
      { rowNo: 2, date: '01/09/2026', description: 'a', reference: 'r', moneyIn: '1500000', moneyOut: '', balance: '1.5E+7' },
      // A typed text with an exponent is sent as a value the module refuses, never as 1000.
      { rowNo: 3, date: '02/09/2026', description: 'b', reference: '', moneyIn: '', moneyOut: '1.5', balance: '?' },
    ]);
  });

  it('refuses an amount text longer than the module takes, with its row, instead of cutting it (#2191)', () => {
    const long = '1'.repeat(51);
    expect(statementFileRows([{ rowNo: 4, date: '01/09/2026', description: 'a', reference: 'r', moneyIn: { kind: 'number', value: long }, moneyOut: null, balance: null }])).toEqual({ tooLongRow: 4 });
    // Exactly the limit goes through whole.
    const exact = statementFileRows([{ rowNo: 4, date: '01/09/2026', description: 'a', reference: 'r', moneyIn: { kind: 'number', value: '1'.repeat(50) }, moneyOut: null, balance: null }]);
    expect(Array.isArray(exact) && exact[0]?.moneyIn).toBe('1'.repeat(50));
  });
});
