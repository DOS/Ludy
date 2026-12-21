// SPDX-License-Identifier: AGPL-3.0-only
// A bank statement that arrives as a file (#2142): forwarded to the org's inbound address or dropped in the Inbox as an
// .xlsx or CSV, read in the parsing sandbox (kind bank_statement, the browser import's header detection) and STAGED: the
// lines are kept with the file's read, none is stored and no dedupe key is taken, until a member imports them. An email
// carries no proof of who sent it, so it can never write bank lines by itself; a forged statement a member skips leaves
// every key free for the real lines.
// - The account is never chosen by the file's sender: the account number in the file must be one an owner or admin mapped
//   to a bank account in Settings (finance.bank_feed.map, #2099); a file whose number is not mapped is an Inbox
//   exception (a failed read with the reason) and nothing is staged.
// - finance.bank.statement_stage (a system query, the worker's) maps the account number, checks the lines against the
//   account (writing nothing) and answers the summary the Inbox shows: account, lines, period, totals.
// - readStatementFile is the worker's side: the sandbox's answer is checked again, then the read is recorded
//   (kernel.extraction.record) as done (staged, with the rows) or failed (the exception).
// - finance.bank.statement_confirm (owners, admins, members; R1) stores the staged lines once through the import's own path
//   (the same checks, keys and account lock) and marks the read imported, in one transaction; finance.bank.statement_reject
//   skips it, storing nothing. Both run on the staged run only, locked, so two members cannot both decide it.
// - finance.bank.statement_lines (#2191): the staged lines as they stand against the account now, so the member who decides
//   sees each line, its reference, and the ones whose reference the account already holds with another date or amount
//   (conflicts: stored flagged when imported, never silently dropped as duplicates).
import { sql } from 'kysely';
import { z } from 'zod';
import { EXTRACT_LIMIT_RETRIES, EXTRACT_LIMITS, ExtractServiceError, type ExtractClient } from '@ludy/extract-contract';
import type { MemberRole } from '@ludy/db';
import { readAccessibleOrgFile } from '@ludy/kernel';
import {
  BANK_IMPORT_MAX_ROWS,
  BANK_STATEMENT_SKIPPED_MAX,
  STAGED_STATEMENT_MAX_BYTES,
  STATEMENT_LINES_SHOWN,
  statementAmountText,
  zBankStatementRow,
  zId,
  zPdfBankCode,
  zSkippedStatementRow,
  zStatementSummary,
  type BankImportResult,
  type BankStatementParsePdfResult,
  type BankStatementRow,
  type StatementLines,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, readVerified, type BlobStore, type QueryContext, type Runtime } from '@ludy/kernel-runtime';
import { Decimal } from '@ludy/l10n-vn';
import { mappedAccounts, maskAccountNumber } from './account-number.ts';
import { importStatement, previewStatement } from './bank.ts';
import { parseBankStatementText, type PdfBankStatementRow } from './domain/pdf-bank-statement-parser.ts';
import { resolveLegalEntity } from './legal-entity.ts';

export const BANK_STATEMENT_ACTOR = { type: 'system' as const, component: 'finance.bank_statement' };
// Importing a statement is data entry, like uploading invoices: the browser import's roles.
const IMPORTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];

const ZIP = 'application/zip';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const CSV = 'text/csv';
const PDF = 'application/pdf';

const zStatementFile = z.strictObject({
  fileId: zId,
  filename: z.string().max(255),
  // The digits of the account number the file names, or null when it names none.
  accountNumber: z.string().regex(/^\d{6,20}$/).nullable(),
  rows: z.array(zBankStatementRow).min(1).max(BANK_IMPORT_MAX_ROWS),
  skippedRows: z.array(zSkippedStatementRow).max(BANK_STATEMENT_SKIPPED_MAX).optional(),
  skippedRowCount: z.number().int().nonnegative().optional(),
  bankCode: zPdfBankCode.optional(),
  balanceVerified: z.boolean().optional(),
  balanceMismatchCount: z.number().int().nonnegative().optional(),
});

// What the stage keeps with the file's read, next to the summary the Inbox shows: where the lines go when a member
// imports them, and the number that named the account, so the mapping is looked at again then.
// conflictRows: the file rows the card showed as conflicts, so an import refuses a conflict it did not show (#2191).
const zStagedSummary = zStatementSummary.extend({ accountNumber: z.string(), legalEntityId: zId, importId: zId.optional(), conflictRows: z.array(z.number().int().positive()).default([]) });
type StagedSummary = z.infer<typeof zStagedSummary>;
const zStagedResult = z.object({ kind: z.literal('bank_statement'), summary: zStagedSummary, rows: z.array(zBankStatementRow).optional() });

// What became of the file. unmapped: no mapping for its account number (or the file names none), ambiguous: the number is
// mapped to two different bank accounts or entities, refused: the lines would not be accepted (an invalid row, an account
// that is gone or stopped). Only staged goes on, and nothing is written in any case.
export type StatementStageOutcome =
  | { outcome: 'staged'; summary: StagedSummary }
  | { outcome: 'unmapped'; accountNumber: string | null }
  | { outcome: 'ambiguous'; accountNumber: string }
  | { outcome: 'refused'; code: string; message: string; rows: number[] };

type Place = { kind: 'none' } | { kind: 'ambiguous' } | { kind: 'one'; bankAccount: string; legalEntityId: string };

// The bank account and legal entity an account number is mapped to: by a bank feed mapping (#2099), whose account number is
// the number it was made with (the digits of its external account id, or the number the provider reported when the id is opaque; banks print it with spaces or dots), or by a number an owner or admin recorded on
// the bank account itself (#2183, the way without a bank feed). The same account named by both is one place; two
// different accounts are ambiguous, and nothing is staged against a guess.
async function mappedPlace(ctx: QueryContext, accountNumber: string): Promise<Place> {
  const places = new Map((await mappedAccounts(ctx, accountNumber)).map((m) => [`${m.legal_entity_id}|${m.bank_account}`, m]));
  if (places.size > 1) return { kind: 'ambiguous' };
  const [place] = [...places.values()];
  return place ? { kind: 'one', bankAccount: place.bank_account, legalEntityId: place.legal_entity_id } : { kind: 'none' };
}

// Refusals the file can be told about; anything else is a fault and the job is retried.
const REFUSED_CODES: ReadonlySet<string> = new Set(['NOT_A_BANK_ACCOUNT', 'ACCOUNT_INACTIVE']);

export const bankStatementStage = defineQuery({
  name: 'finance.bank.statement_stage',
  input: zStatementFile,
  access: 'system',
  handler: async (ctx, input): Promise<StatementStageOutcome> => {
    if (input.accountNumber === null) return { outcome: 'unmapped', accountNumber: null };
    const place = await mappedPlace(ctx, input.accountNumber);
    if (place.kind === 'none') return { outcome: 'unmapped', accountNumber: input.accountNumber };
    if (place.kind === 'ambiguous') return { outcome: 'ambiguous', accountNumber: input.accountNumber };
    // The rows are kept with the file's read until a member decides: a bounded amount, refused with the reason past it.
    if (Buffer.byteLength(JSON.stringify(input.rows), 'utf8') > STAGED_STATEMENT_MAX_BYTES) return { outcome: 'refused', code: 'STATEMENT_TOO_LARGE', message: TOO_BIG, rows: [] };
    try {
      const preview = await previewStatement(ctx, { bankAccount: place.bankAccount, filename: input.filename, rows: input.rows, legalEntityId: place.legalEntityId }, place.legalEntityId);
      if (!preview.ok) {
        return { outcome: 'refused', code: 'BANK_IMPORT_INVALID', message: 'Sao kê có dòng không đọc được', rows: preview.rows.filter((r) => r.errors.length > 0).map((r) => r.rowNo).slice(0, 20) };
      }
      let totalIn = new Decimal(0);
      let totalOut = new Decimal(0);
      for (const row of preview.rows) {
        if (row.amount === null) continue;
        const amount = new Decimal(row.amount);
        if (amount.isNegative()) totalOut = totalOut.plus(amount.abs());
        else totalIn = totalIn.plus(amount);
      }
      // A total the summary cannot hold (zMoney has 16 integer digits) would drop the statement out of the Inbox: refused.
      if (totalIn.gte('1e16') || totalOut.gte('1e16')) return { outcome: 'refused', code: 'STATEMENT_TOTAL_TOO_LARGE', message: 'Tổng tiền của sao kê vượt giới hạn; hãy kiểm tra các số tiền trong tệp', rows: [] };
      const feedSkipped = preview.feed?.leftOut ?? 0;
      const skippedRows = input.skippedRows ?? [];
      const skippedRowCount = Math.max(input.skippedRowCount ?? 0, skippedRows.length);
      return {
        outcome: 'staged',
        summary: {
          state: 'staged',
          accountNumber: input.accountNumber,
          accountMask: maskAccountNumber(input.accountNumber),
          bankAccount: place.bankAccount,
          legalEntityId: place.legalEntityId,
          filename: input.filename,
          lines: preview.rows.length,
          newLines: preview.counts.new + preview.counts.ambiguous + preview.counts.conflict,
          duplicateLines: preview.counts.duplicate - feedSkipped,
          conflictLines: preview.counts.conflict,
          conflictRows: preview.rows.filter((r) => r.status === 'conflict').map((r) => r.rowNo),
          feed: preview.feed ?? null,
          skippedRows,
          skippedRowCount,
          ...(input.bankCode !== undefined ? { bankCode: input.bankCode } : {}),
          ...(input.balanceVerified !== undefined ? { balanceVerified: input.balanceVerified } : {}),
          ...(input.balanceMismatchCount !== undefined ? { balanceMismatchCount: input.balanceMismatchCount } : {}),
          from: preview.from,
          to: preview.to,
          totalIn: totalIn.toFixed(),
          totalOut: totalOut.toFixed(),
        },
      };
    } catch (error) {
      if (error instanceof DomainError && REFUSED_CODES.has(error.code)) return { outcome: 'refused', code: error.code, message: error.message, rows: [] };
      throw error;
    }
  },
});

// The newest run of a file: the run a member decides. Null when the file has no run, or its newest run is not a staged
// statement (decided already, read again, or no statement at all). `lock`: the run is locked for the decision, after
// the file row, which is the order a re-read and a record take them in (kernel.extraction), so a decision and a re-read
// of the same file never wait on each other in a circle.
async function stagedRun(ctx: QueryContext, fileId: string, lock: boolean): Promise<{ summary: StagedSummary; rows: BankStatementRow[] } | null> {
  if (lock) {
    await ctx.trx.selectFrom('ludy_kernel.file').select('id').where('org_id', '=', ctx.orgId).where('id', '=', fileId).forUpdate().executeTakeFirst();
  }
  let query = ctx.trx
    .selectFrom('ludy_kernel.extraction')
    .select(['result', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('file_id', '=', fileId)
    .orderBy('version', 'desc')
    .limit(1);
  if (lock) query = query.forUpdate();
  const run = await query.executeTakeFirst();
  if (!run || run.status !== 'done') return null;
  const parsed = zStagedResult.safeParse(run.result);
  if (!parsed.success || parsed.data.summary.state !== 'staged' || !parsed.data.rows) return null;
  return { summary: parsed.data.summary, rows: parsed.data.rows };
}

// One decision at a time per file: a second member waits here until the first has committed, and then finds the file's
// newest run changed (a decided statement is no longer staged). Without it both would read the same staged run.
const lockStatement = (ctx: QueryContext, fileId: string) =>
  sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`finance.bank.statement:${ctx.orgId}:${fileId}`}, 0))`.execute(ctx.trx);

const notStaged = () => new DomainError('STATEMENT_NOT_STAGED', 409, 'Sao kê này đã được xử lý hoặc đã được đọc lại; hãy tải lại danh sách');

export const bankStatementConfirm = defineCommand({
  name: 'finance.bank.statement_confirm',
  input: z.strictObject({ fileId: zId }),
  // Records the bank's own figures and posts nothing, as an import does (R1).
  risk: 'R1',
  sideEffect: 'internal',
  access: IMPORTERS,
  handler: async (ctx, input): Promise<BankImportResult> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới nhập được sao kê');
    await lockStatement(ctx, input.fileId);
    const staged = await stagedRun(ctx, input.fileId, true);
    if (!staged) throw notStaged();
    // The mapping is looked at again: an owner may have removed or moved it since the file was read, and the lines go to
    // the account it names now, never to one the file's sender or an old reading chose.
    const place = await mappedPlace(ctx, staged.summary.accountNumber);
    if (place.kind !== 'one' || place.bankAccount !== staged.summary.bankAccount || place.legalEntityId !== staged.summary.legalEntityId) {
      throw new DomainError('STATEMENT_MAPPING_CHANGED', 409, 'Số tài khoản của sao kê không còn liên kết với tài khoản ngân hàng này; hãy kiểm tra Cài đặt rồi đọc lại tệp');
    }
    const legalEntityId = await resolveLegalEntity(ctx, place.legalEntityId);
    const result = await importStatement(ctx, { bankAccount: place.bankAccount, filename: staged.summary.filename, rows: staged.rows, legalEntityId }, legalEntityId, input.fileId, new Set(staged.summary.conflictRows));
    const feedSkipped = result.feed?.leftOut ?? 0;
    await ctx.run('kernel.extraction.statement_state', {
      fileId: input.fileId,
      state: 'imported',
      newLines: result.counts.new + result.counts.ambiguous + result.counts.conflict,
      duplicateLines: result.counts.duplicate - feedSkipped,
      feed: result.feed ?? null,
      importId: result.importId,
    });
    return result;
  },
});

export const bankStatementReject = defineCommand({
  name: 'finance.bank.statement_reject',
  input: z.strictObject({ fileId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: IMPORTERS,
  handler: async (ctx, input): Promise<{ fileId: string }> => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới bỏ qua được sao kê');
    await lockStatement(ctx, input.fileId);
    const staged = await stagedRun(ctx, input.fileId, true);
    if (!staged) throw notStaged();
    await resolveLegalEntity(ctx, staged.summary.legalEntityId);
    // Nothing was stored in the account, and every dedupe key stays free. The rows themselves stay in the staged run's
    // result, which nothing may change (extraction_guard) and no tenant role may delete: they are bounded
    // (STAGED_STATEMENT_MAX_BYTES) and read by no screen once the statement is skipped. The nightly worker deletes that
    // staged version BANK_STATEMENT_ROWS_RETENTION_DAYS after the decision (bank-statement-rows-retention.ts, #2195).
    await ctx.run('kernel.extraction.statement_state', { fileId: input.fileId, state: 'rejected' });
    ctx.audit({ fileId: input.fileId });
    return { fileId: input.fileId };
  },
});

export const bankStatementLines = defineQuery({
  name: 'finance.bank.statement_lines',
  input: z.strictObject({ fileId: zId }),
  access: IMPORTERS,
  handler: async (ctx, input): Promise<StatementLines> => {
    const staged = await stagedRun(ctx, input.fileId, false);
    if (!staged) throw notStaged();
    const legalEntityId = await resolveLegalEntity(ctx, staged.summary.legalEntityId);
    // Against the account as it is now, not as it was when the file was read: a line another source stored since shows.
    const preview = await previewStatement(
      ctx,
      { bankAccount: staged.summary.bankAccount, filename: staged.summary.filename, rows: staged.rows, legalEntityId },
      legalEntityId,
    );
    const conflicts = preview.rows.filter((r) => r.status === 'conflict');
    const others = preview.rows.filter((r) => r.status !== 'conflict');
    // Every conflict is listed, whatever the cap: importing stores them all, so none may go unseen. The other lines fill
    // what is left of the cap.
    return {
      lines: [...conflicts, ...others].slice(0, Math.max(STATEMENT_LINES_SHOWN, conflicts.length)),
      total: preview.rows.length,
      conflicts: conflicts.length,
      ...(preview.feed ? { feed: preview.feed } : {}),
    };
  },
});

interface StatementFileSource {
  id: string;
  filename: string;
  content_type: string;
  storage_key: string;
  generation: string | null;
  sha256: string;
  hasExtraction: boolean;
  // With a version: that re-read is still pending.
  due: boolean;
}

export interface StatementFileDeps {
  runtime: Runtime;
  store: BlobStore;
  extract: ExtractClient;
}

const vnNumber = (n: number) => n.toLocaleString('vi-VN');

// What a file that is no statement says in the Inbox, and what the exceptions say: the reason and what to do.
export const NOT_A_STATEMENT = 'Không nhận ra sao kê ngân hàng: cần dòng tiêu đề có cột ngày và số tiền, và dòng "Số tài khoản" phía trên bảng';
const TOO_LARGE = 'Tệp sao kê quá lớn (tối đa 10 MB); hãy chia thành nhiều tệp nhỏ hơn';
const TOO_BIG = 'Sao kê có quá nhiều dữ liệu để chờ nhập (tối đa 4 MB nội dung các dòng); hãy chia thành nhiều tệp theo tháng';
const TOO_MANY = `Sao kê có hơn ${vnNumber(EXTRACT_LIMITS.maxStatementRows)} dòng; hãy chia thành nhiều tệp theo tháng`;

// The statement's own account number is shown masked (#2211): the text is kept in the file's read result and shown in the Inbox, and the last digits, the file name and the card's source line say which account is meant.
export function unmappedMessage(accountNumber: string | null): string {
  return accountNumber === null
    ? 'Không tìm thấy số tài khoản trong sao kê (dòng "Số tài khoản" phía trên bảng); hãy nhập sao kê ở màn Ngân hàng và chọn tài khoản'
    : `Số tài khoản ${maskAccountNumber(accountNumber)} chưa được liên kết với tài khoản ngân hàng nào của tổ chức; nếu đây đúng là số tài khoản của tổ chức, hãy ghi số vào tài khoản ngân hàng ở Cài đặt, mục Số tài khoản ngân hàng (hoặc liên kết nguồn giao dịch ngân hàng), rồi bấm Đọc lại ở tệp này; thư gửi đến không chứng minh người gửi là ai`;
}

function failureMessage(outcome: Exclude<StatementStageOutcome, { outcome: 'staged' }>): string {
  switch (outcome.outcome) {
    case 'unmapped':
      return unmappedMessage(outcome.accountNumber);
    case 'ambiguous':
      return `Số tài khoản ${maskAccountNumber(outcome.accountNumber)} được liên kết với nhiều tài khoản ngân hàng; hãy gỡ liên kết thừa trong Cài đặt rồi bấm Đọc lại ở tệp này`;
    case 'refused':
      return outcome.code === 'BANK_IMPORT_INVALID'
        ? `Sao kê có dòng không đọc được${outcome.rows.length > 0 ? ` (dòng ${outcome.rows.join(', ')} của tệp)` : ''}; hãy nhập sao kê ở màn Ngân hàng để xem từng dòng`
        : outcome.message;
  }
}

const AMOUNT_TEXT_MAX = 50;

// The statement's rows as the module takes them: the same amount text the browser import sends. An amount text longer
// than the module takes (#2191) is refused with its row, never cut: a cut text could read as another, smaller number.
export function statementFileRows(
  rows: ReadonlyArray<{ rowNo: number; date: string; description: string; reference: string; counterpartyAccount?: string | undefined; moneyIn: { kind: string; value: string } | null; moneyOut: { kind: string; value: string } | null; balance: { kind: string; value: string } | null }>,
): BankStatementRow[] | { tooLongRow: number } {
  const out: BankStatementRow[] = [];
  for (const r of rows) {
    const moneyIn = statementAmountText(r.moneyIn ?? undefined);
    const moneyOut = statementAmountText(r.moneyOut ?? undefined);
    const balance = statementAmountText(r.balance ?? undefined);
    if (moneyIn.length > AMOUNT_TEXT_MAX || moneyOut.length > AMOUNT_TEXT_MAX || balance.length > AMOUNT_TEXT_MAX) return { tooLongRow: r.rowNo };
    out.push({ rowNo: r.rowNo, date: r.date, description: r.description, moneyIn, moneyOut, balance, reference: r.reference, ...(r.counterpartyAccount ? { counterpartyAccount: r.counterpartyAccount } : {}) });
  }
  return out;
}

export function pdfStatementFileRows(rows: readonly PdfBankStatementRow[]): BankStatementRow[] | { tooLongRow: number } {
  const out: BankStatementRow[] = [];
  for (const r of rows) {
    const moneyIn = r.credit;
    const moneyOut = r.debit;
    const balance = r.balance ?? '';
    if (moneyIn.length > AMOUNT_TEXT_MAX || moneyOut.length > AMOUNT_TEXT_MAX || balance.length > AMOUNT_TEXT_MAX) {
      return { tooLongRow: r.rowNo };
    }
    out.push({
      rowNo: r.rowNo,
      date: r.date,
      description: r.description.slice(0, 1000),
      moneyIn,
      moneyOut,
      balance,
      reference: r.reference.slice(0, 100),
      ...(r.counterpartyAccount ? { counterpartyAccount: r.counterpartyAccount.slice(0, 40) } : {}),
    });
  }
  return out;
}

// Fails the pending re-read `version` of a bank statement with the reason, for a job that kept failing (#2142): the run
// is a statement's, so a ZIP is let through, as for any record of a statement run.
export function recordStatementReadFailure(runtime: Runtime, orgId: string, fileId: string, version: number, error: string) {
  return runtime.execute(
    'kernel.extraction.record',
    { fileId, version, method: 'unsupported', status: 'failed', result: null, checks: [], error: error.slice(0, 2000), proposal: null, statement: true },
    { actor: BANK_STATEMENT_ACTOR, orgId },
  );
}

// Tries to read a received file as a bank statement, before it is read as an invoice or opened as an archive: an .xlsx
// arrives as a ZIP (its content is what tells it from an archive of invoices), a CSV with its own type. handled is true
// when the file's read is recorded here (staged or the exception), false when it is no statement and the caller goes
// on as before. `attempt` is the job's retry count: a sandbox that cannot answer throws and the job is retried; a
// timeout or memory answer is retried EXTRACT_LIMIT_RETRIES times first. `version` is a re-read someone asked for (the
// "Đọc lại" button, for instance once the account is mapped): it runs only while that run is still pending, and its
// outcome is recorded on that run. Nothing is stored in the account's lines here, however often a job runs.
export async function readStatementFile(deps: StatementFileDeps, orgId: string, fileId: string, attempt = 0, version?: number): Promise<{ handled: boolean }> {
  const actor = BANK_STATEMENT_ACTOR;
  const file = await deps.runtime.query<StatementFileSource | null>(
    'finance.extraction.file',
    { fileId, ...(version === undefined ? {} : { version }) },
    { actor: { type: 'system', component: 'finance.extract' }, orgId },
  );
  if (!file || ![ZIP, XLSX, CSV, PDF].includes(file.content_type)) return { handled: false };
  // Already read (a retried job, or an archive opened before), or a re-read that is no longer pending: nothing to do, and
  // the caller's own checks never run, as they never did for a file already read.
  if (version === undefined ? file.hasExtraction : !file.due) return { handled: true };
  const asCsv = file.content_type === CSV;
  const asPdf = file.content_type === PDF;
  const record = (status: 'done' | 'failed', fields: { error: string | null; result?: unknown; summary?: string; legalEntityId?: string }) =>
    deps.runtime.execute(
      'kernel.extraction.record',
      {
        fileId,
        ...(version === undefined ? {} : { version }),
        method: 'unsupported',
        status,
        result: fields.result ?? null,
        checks: [],
        error: fields.error,
        proposal: null,
        statement: true,
        ...(fields.legalEntityId ? { legalEntityId: fields.legalEntityId } : {}),
        ...(fields.summary ? { summary: fields.summary } : {}),
      },
      { actor, orgId },
    );
  const bytes = await readVerified(deps.store, { key: file.storage_key, generation: file.generation, sha256: file.sha256 });
  // Over the sandbox's statement cap the sandbox would refuse the body at its door: a big ZIP is an archive of invoices
  // (opened as before, with its own caps), a big PDF passes to the normal PDF invoice path, a big CSV is too large to read.
  if (bytes.byteLength > EXTRACT_LIMITS.maxStatementBytes) {
    if (!asCsv) return { handled: false };
    await record('failed', { error: TOO_LARGE });
    return { handled: true };
  }
  if (asPdf) {
    // Deterministic PDF bank statement staging (Wave 7B-2A, #10904): extracts PDF text inside the crove-extract sandbox
    // without AI, parses VCB/TCB/ACB/MB or generic bank tables, and stages rows for human review (never auto-posts).
    // Non-statement PDFs (invoices, contracts, scanned PDFs) return handled: false so extractAndPropose handles them as before.
    let pdfRead;
    try {
      pdfRead = await deps.extract.extract('pdf_text', bytes);
    } catch (error) {
      if (error instanceof ExtractServiceError) return { handled: false };
      throw error;
    }
    if (!pdfRead.ok) {
      // Return handled: false immediately so heavy/unreadable invoice PDFs go straight to extractAndPropose's own handling.
      return { handled: false };
    }
    const parsed = parseBankStatementText(pdfRead.text, { maxRows: EXTRACT_LIMITS.maxStatementRows });
    if (!parsed.recognized) return { handled: false };
    // Refuse truncated PDF statements rather than silently staging an incomplete subset of rows.
    if (pdfRead.text.length >= EXTRACT_LIMITS.maxTextChars || parsed.truncated) {
      await record('failed', {
        error: 'Sao kê PDF quá dài nên nội dung văn bản bị cắt bớt; hãy chia thành nhiều tệp theo tháng rồi tải lại',
      });
      return { handled: true };
    }
    if (parsed.tooMany) {
      await record('failed', { error: TOO_MANY });
      return { handled: true };
    }
    if (parsed.skippedRowCount > 0) {
      await record('failed', {
        error: `Sao kê PDF có ${vnNumber(parsed.skippedRowCount)} dòng giao dịch không đọc được; hãy kiểm tra lại tệp hoặc xuất tệp Excel/CSV từ ngân hàng để nhập đầy đủ`,
      });
      return { handled: true };
    }
    if (parsed.rows.length === 0) return { handled: false };
    const rows = pdfStatementFileRows(parsed.rows);
    if ('tooLongRow' in rows) {
      await record('failed', { error: `Dòng ${rows.tooLongRow} của tệp có số tiền quá dài (tối đa ${AMOUNT_TEXT_MAX} ký tự); hãy kiểm tra lại tệp` });
      return { handled: true };
    }
    const outcome = await deps.runtime.query<StatementStageOutcome>(
      'finance.bank.statement_stage',
      {
        fileId,
        filename: file.filename.slice(0, 255),
        accountNumber: parsed.accountNumber,
        rows,
        bankCode: parsed.bankCode,
        balanceVerified: parsed.balanceVerified,
        balanceMismatchCount: parsed.balanceMismatchCount,
      },
      { actor, orgId },
    );
    if (outcome.outcome !== 'staged') {
      await record('failed', { error: failureMessage(outcome).slice(0, 2000) });
      return { handled: true };
    }
    const { summary } = outcome;
    const balanceWarn =
      parsed.balanceMismatchCount > 0
        ? `, cảnh báo lệch số dư lũy kế (${vnNumber(parsed.balanceMismatchCount)} dòng)`
        : '';
    await record('done', {
      error: null,
      result: { kind: 'bank_statement', summary, rows },
      legalEntityId: summary.legalEntityId,
      summary: `Sao kê PDF (${parsed.bankCode}) tài khoản ${summary.bankAccount} chờ nhập: ${summary.lines} dòng, ${summary.newLines} dòng mới${summary.feed && summary.feed.leftOut > 0 ? `, ${summary.feed.leftOut} dòng bỏ qua (nguồn tự động từ ${summary.feed.from})` : ''}${balanceWarn}`.slice(0, 500),
    });
    return { handled: true };
  }
  const read = await deps.extract.extract('bank_statement', bytes);
  if (!read.ok) {
    const limitHit = read.code === 'timeout' || read.code === 'memory';
    if (limitHit && attempt < EXTRACT_LIMIT_RETRIES) throw new Error(`crove-extract stopped at a limit: ${read.code}`);
    // A ZIP the sandbox will not read as a statement may still be an archive of invoices: the caller opens it.
    if (!asCsv) return { handled: false };
    await record('failed', { error: read.code === 'too_large' ? TOO_LARGE : NOT_A_STATEMENT });
    return { handled: true };
  }
  const statement = read.statement;
  if (!statement.recognized) {
    if (!asCsv) return { handled: false };
    await record('failed', { error: NOT_A_STATEMENT });
    return { handled: true };
  }
  if (statement.tooMany) {
    await record('failed', { error: TOO_MANY });
    return { handled: true };
  }
  if (statement.rows.length === 0) {
    if (statement.skippedCount > 0) {
      const sampleRows = statement.skipped
        .slice(0, 10)
        .map((r) => r.rowNo)
        .join(', ');
      const extra = statement.skippedCount > 10 ? ` và ${vnNumber(statement.skippedCount - 10)} dòng khác` : '';
      const rowDetails = sampleRows ? ` (dòng ${sampleRows}${extra})` : '';
      await record('failed', {
        error: `Sao kê không có dòng nào có ngày giao dịch; có ${vnNumber(statement.skippedCount)} dòng có số tiền nhưng ô ngày không có ngày${rowDetails}; hãy điền đủ ngày rồi tải lại hoặc nhập ở màn Ngân hàng`.slice(0, 2000),
      });
      return { handled: true };
    }
    if (!asCsv) return { handled: false };
    await record('failed', { error: NOT_A_STATEMENT });
    return { handled: true };
  }
  const rows = statementFileRows(statement.rows);
  if ('tooLongRow' in rows) {
    await record('failed', { error: `Dòng ${rows.tooLongRow} của tệp có số tiền quá dài (tối đa ${AMOUNT_TEXT_MAX} ký tự); hãy kiểm tra lại tệp` });
    return { handled: true };
  }
  // A read-only question: nothing is stored whatever happens to this job.
  const outcome = await deps.runtime.query<StatementStageOutcome>(
    'finance.bank.statement_stage',
    {
      fileId,
      filename: file.filename.slice(0, 255),
      accountNumber: statement.accountNumber,
      rows,
      ...(statement.skippedCount > 0 ? { skippedRows: statement.skipped.slice(0, BANK_STATEMENT_SKIPPED_MAX), skippedRowCount: statement.skippedCount } : {}),
    },
    { actor, orgId },
  );
  if (outcome.outcome !== 'staged') {
    await record('failed', { error: failureMessage(outcome).slice(0, 2000) });
    return { handled: true };
  }
  const { summary } = outcome;
  await record('done', {
    error: null,
    result: { kind: 'bank_statement', summary, rows },
    // The run belongs to the entity the account is mapped to: only members who see it see the statement's account and totals.
    legalEntityId: summary.legalEntityId,
    summary: `Sao kê tài khoản ${summary.bankAccount} chờ nhập: ${summary.lines} dòng, ${summary.newLines} dòng mới${summary.feed && summary.feed.leftOut > 0 ? `, ${summary.feed.leftOut} dòng bỏ qua (nguồn tự động từ ${summary.feed.from})` : ''}${summary.skippedRowCount > 0 ? `, ${vnNumber(summary.skippedRowCount)} dòng thiếu ngày bị bỏ qua` : ''}`.slice(0, 500),
  });
  return { handled: true };
}

export interface BankStatementParsePdfTarget {
  legalEntityId: string;
  fileId: string;
  fileName: string;
  sha256: string;
  storageKey: string;
  generation: string | null;
  sizeBytes: number;
}

export const bankStatementParsePdfTarget = defineQuery({
  name: 'finance.bank.statement_parse_pdf',
  input: z.object({
    fileId: zId,
    legalEntityId: zId.optional(),
  }),
  access: IMPORTERS,
  handler: async (ctx, input): Promise<BankStatementParsePdfTarget> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới đọc được sao kê PDF');
    }
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const file = await readAccessibleOrgFile(ctx, input.fileId);
    if (file.id.toLowerCase() !== input.fileId.toLowerCase()) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tệp sao kê trong kho lưu trữ');
    }
    if (file.source !== 'upload') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ được đọc tệp sao kê PDF vừa tải lên trực tiếp');
    }
    if (!file.created_by || file.created_by.toLowerCase() !== ctx.actor.userId.toLowerCase()) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người đã tải tệp lên mới được đọc tệp sao kê này');
    }
    if (file.upload_entity_id !== null && file.upload_entity_id.toLowerCase() !== legalEntityId.toLowerCase()) {
      throw new DomainError('FORBIDDEN', 403, 'Tệp sao kê thuộc pháp nhân khác');
    }
    const sizeBytes = Number(file.size_bytes);
    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > EXTRACT_LIMITS.maxStatementBytes) {
      throw new DomainError('INVALID', 422, TOO_LARGE);
    }
    if (file.content_type !== PDF) {
      throw new DomainError('INVALID', 422, 'Chỉ hỗ trợ đọc tệp sao kê định dạng PDF (.pdf)');
    }
    const fileName = (file.filename ?? 'sao-ke.pdf').trim().slice(0, 255) || 'sao-ke.pdf';
    return {
      legalEntityId,
      fileId: file.id,
      fileName,
      sha256: file.sha256.toLowerCase(),
      storageKey: file.storage_key,
      generation: file.generation,
      sizeBytes,
    };
  },
});

export interface ParseUploadedBankStatementPdfDeps {
  store: BlobStore;
  extract?: ExtractClient;
}

function isPdfMagicBytes(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  );
}

/**
 * Reads a verified uploaded PDF bank statement from BlobStore outside any DB transaction,
 * extracts text in the sandbox, and runs the deterministic VCB/TCB/ACB/MB/generic parser.
 * Read-only: returns rows and balance verification metadata for human preview; never auto-posts.
 */
export async function parseUploadedBankStatementPdf(
  deps: ParseUploadedBankStatementPdfDeps,
  target: BankStatementParsePdfTarget,
): Promise<BankStatementParsePdfResult> {
  if (target.sizeBytes <= 0 || target.sizeBytes > EXTRACT_LIMITS.maxStatementBytes) {
    throw new DomainError('INVALID', 422, TOO_LARGE);
  }
  const bytes = await readVerified(
    deps.store,
    { key: target.storageKey, generation: target.generation, sha256: target.sha256 },
    target.sizeBytes,
  );
  if (!isPdfMagicBytes(bytes)) {
    throw new DomainError('INVALID', 422, 'Nội dung tệp không phải định dạng PDF hợp lệ');
  }
  if (!deps.extract) {
    throw new DomainError('SERVICE_UNAVAILABLE', 503, 'Dịch vụ trích xuất PDF chưa sẵn sàng');
  }
  let pdfRead;
  try {
    pdfRead = await deps.extract.extract('pdf_text', bytes);
  } catch (error) {
    if (error instanceof ExtractServiceError) {
      throw new DomainError('SERVICE_UNAVAILABLE', 503, 'Dịch vụ trích xuất PDF tạm thời không sẵn sàng');
    }
    throw error;
  }
  if (!pdfRead.ok) {
    throw new DomainError('INVALID', 422, pdfRead.message || 'Không thể đọc nội dung văn bản từ tệp sao kê PDF');
  }
  const parsed = parseBankStatementText(pdfRead.text, { maxRows: EXTRACT_LIMITS.maxStatementRows });
  if (!parsed.recognized) {
    throw new DomainError('INVALID', 422, 'Không nhận ra bảng sao kê ngân hàng trong tệp PDF (hỗ trợ VCB, TCB, ACB, MB hoặc bảng ngày/phát sinh/số dư)');
  }
  if (pdfRead.text.length >= EXTRACT_LIMITS.maxTextChars || parsed.truncated) {
    throw new DomainError('INVALID', 422, 'Sao kê PDF quá dài nên nội dung văn bản bị cắt bớt; hãy chia thành nhiều tệp theo tháng rồi tải lại');
  }
  if (parsed.tooMany) {
    throw new DomainError('INVALID', 422, TOO_MANY);
  }
  if (parsed.skippedRowCount > 0) {
    throw new DomainError(
      'INVALID',
      422,
      `Sao kê PDF có ${vnNumber(parsed.skippedRowCount)} dòng giao dịch không đọc được; hãy kiểm tra lại tệp hoặc xuất tệp Excel/CSV từ ngân hàng để nhập đầy đủ`,
    );
  }
  if (parsed.rows.length === 0) {
    throw new DomainError('INVALID', 422, 'Không tìm thấy dòng giao dịch nào trong tệp sao kê PDF');
  }
  const rows = pdfStatementFileRows(parsed.rows);
  if ('tooLongRow' in rows) {
    throw new DomainError('INVALID', 422, `Dòng ${rows.tooLongRow} của tệp có số tiền quá dài (tối đa ${AMOUNT_TEXT_MAX} ký tự); hãy kiểm tra lại tệp`);
  }
  return {
    fileId: target.fileId,
    fileName: target.fileName,
    bankCode: parsed.bankCode,
    accountNumberMask: parsed.accountNumber ? maskAccountNumber(parsed.accountNumber) : null,
    openingBalance: parsed.openingBalance,
    closingBalance: parsed.closingBalance,
    balanceVerified: parsed.balanceVerified,
    balanceMismatchCount: parsed.balanceMismatchCount,
    rows,
    warnings: parsed.warnings.slice(0, 120).map((w) => w.slice(0, 500)),
  };
}
