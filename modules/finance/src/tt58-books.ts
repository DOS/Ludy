// SPDX-License-Identifier: AGPL-3.0-only
// Circular 58/2026/TT-BTC simplified books (S1-DNSN..S3b-DNSN) read-only query and streaming Excel export
// (issue #8907, TT58-3; parent #8461).
// - finance.tt58.books (ALL roles, org_id + legal_entity_id scoped): resolves the active TT58 profile for the
//   requested fiscal year and returns the applicable simplified book list plus deterministic rows/totals for the
//   selected book (or `active: false` when TT58 is not enabled).
// - finance.tt58.export_book_xlsx (ALL roles, org_id + legal_entity_id scoped): streams an .xlsx workbook via
//   streamWorkbook + pace + setTextCell ('@' format against formula injection) + setMoneyCell with a prominent
//   Draft/Preview watermark header.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  TT58_BOOK_NOT_APPLICABLE_REASON,
  TT58_NOT_ACTIVE_REASON,
  vietnamToday,
  zTt58BookExportXlsxInput,
  zTt58BooksInput,
  XLSX_CONTENT_TYPE,
  type Tt58BookCode,
  type Tt58BookExportXlsxOutput,
  type Tt58BooksInput,
  type Tt58BooksView,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { prefixConditionSql } from './account-prefix-sql.ts';
import {
  bookHeaderRowCount,
  resolveBookUnit,
  writeBookHeader,
  writeBookSignatureFooter,
  type BookExportUnit,
} from './book-export-chrome.ts';
import { ledgerPeriod } from './domain/ledger-reports.ts';
import {
  TT58_BOOK_ROW_LIMIT,
  buildTt58Book,
  tt58ApplicableBooks,
  tt58BookExcludesClosing,
  type Tt58SourceJournalLine,
} from './domain/tt58-books.ts';
import { tt58TaxMethodGroup } from './domain/tt58-profile.ts';
import { TT58_DRAFT_WATERMARK } from './domain/tt58-reports.ts';
import { setMoneyCell as setMoney, setTextCell as setText } from './export.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { readTt58ProfileView } from './tt58-profile.ts';
import { pace, streamWorkbook } from './xlsx-stream.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

const day = (value: string | Date): string =>
  (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10);

async function loadTt58BookLines(
  ctx: QueryContext,
  legalEntityId: string,
  from: string,
  to: string,
  accountPrefixes: readonly string[],
  excludeClosing: boolean,
): Promise<Tt58SourceJournalLine[]> {
  const prefixPredicate = sql.join(
    accountPrefixes.map((p) => prefixConditionSql(sql.ref('l.account_code'), p)),
    sql` OR `,
  );

  let query = ctx.trx
    .selectFrom('ludy_finance.journal_line as l')
    .innerJoin('ludy_finance.journal_entry as e', (join) =>
      join.onRef('e.org_id', '=', 'l.org_id').onRef('e.id', '=', 'l.entry_id'),
    )
    .select([
      'e.id as entry_id',
      'e.entry_date as entry_date',
      'e.source_id as reference',
      'e.description as description',
      'l.account_code as account_code',
      'l.debit as debit',
      'l.credit as credit',
      'e.reverses_entry_id as reverses_entry_id',
    ])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.legal_entity_id', '=', legalEntityId)
    .where('e.entry_date', '>=', from)
    .where('e.entry_date', '<=', to)
    .where(sql<boolean>`(${prefixPredicate})`);

  if (excludeClosing) {
    query = query.where(
      sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_finance.journal_line c WHERE c.org_id = e.org_id AND c.entry_id = e.id AND c.legal_entity_id = e.legal_entity_id AND ${prefixConditionSql(sql.ref('c.account_code'), '911')})`,
    );
  }

  const rows = await query
    .orderBy('e.entry_date', 'asc')
    .orderBy('e.id', 'asc')
    .orderBy('l.account_code', 'asc')
    .limit(TT58_BOOK_ROW_LIMIT + 1)
    .execute();

  if (rows.length > TT58_BOOK_ROW_LIMIT) {
    throw new DomainError(
      'EXPORT_TOO_LARGE',
      422,
      'Quá nhiều dòng trong một kỳ; hãy chọn kỳ ngắn hơn để xem hoặc xuất sổ Thông tư 58',
    );
  }

  return rows.map((r) => ({
    entryId: r.entry_id,
    entryDate: day(r.entry_date),
    reference: r.reference ?? null,
    description: r.description,
    accountCode: r.account_code,
    debit: String(r.debit ?? '0'),
    credit: String(r.credit ?? '0'),
    reversal: r.reverses_entry_id !== null,
  }));
}

export async function readTt58Books(
  ctx: QueryContext,
  input: Tt58BooksInput,
): Promise<{ view: Tt58BooksView; unit: BookExportUnit }> {
  const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select(['id', 'name', 'kind', 'tax_code'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entityRow) {
    throw new DomainError('LEGAL_ENTITY_NOT_FOUND', 404, 'Không tìm thấy pháp nhân');
  }

  const today = vietnamToday();
  const initialProfile = await readTt58ProfileView(ctx, legalEntityId, { year: input.year, today });
  const fyEndMonth = initialProfile.fiscalYearEndMonth;
  const yearPeriod = ledgerPeriod(String(input.year), fyEndMonth);
  const requestedPeriod = input.period ? ledgerPeriod(input.period, fyEndMonth) : yearPeriod;
  if (requestedPeriod.from < yearPeriod.from || requestedPeriod.to > yearPeriod.to) {
    throw new DomainError(
      'TT58_PERIOD_OUTSIDE_YEAR',
      422,
      `Kỳ ${requestedPeriod.period} nằm ngoài năm tài chính ${input.year} (${yearPeriod.from} đến ${yearPeriod.to})`,
    );
  }

  const profileView =
    initialProfile.date === yearPeriod.from
      ? initialProfile
      : await readTt58ProfileView(ctx, legalEntityId, { date: yearPeriod.from, today });

  const unit: BookExportUnit = { name: entityRow.name, taxCode: entityRow.tax_code };
  const base = {
    legalEntityId,
    entityName: entityRow.name,
    year: input.year,
    fiscalYearEndMonth: fyEndMonth,
    period: {
      period: requestedPeriod.period,
      from: requestedPeriod.from,
      to: requestedPeriod.to,
    },
    draftPreview: true as const,
    watermark: TT58_DRAFT_WATERMARK,
  };

  if (!profileView.eligible || profileView.active?.enabled !== true) {
    return {
      unit,
      view: {
        ...base,
        active: false,
        reason: TT58_NOT_ACTIVE_REASON,
        profile: profileView.active,
        group: null,
        applicableBooks: [],
        selectedBook: null,
      },
    };
  }

  const activeProfile = profileView.active;
  const group = tt58TaxMethodGroup(activeProfile.vatMethod, activeProfile.citMethod);
  const applicableBooks = tt58ApplicableBooks(activeProfile.vatMethod, activeProfile.citMethod);
  const requestedCode: Tt58BookCode = input.book ?? applicableBooks[0]?.code ?? 'S1-DNSN';
  const bookMeta = applicableBooks.find((b) => b.code === requestedCode);
  if (!bookMeta) {
    throw new DomainError(
      TT58_BOOK_NOT_APPLICABLE_REASON,
      422,
      `Sổ ${requestedCode} không áp dụng cho doanh nghiệp siêu nhỏ Nhóm ${group} theo Thông tư 58/2026`,
    );
  }

  const sourceLines = await loadTt58BookLines(
    ctx,
    legalEntityId,
    requestedPeriod.from,
    requestedPeriod.to,
    bookMeta.accountPrefixes,
    tt58BookExcludesClosing(bookMeta.code),
  );
  const selectedBook = buildTt58Book(bookMeta, sourceLines);

  return {
    unit,
    view: {
      ...base,
      active: true,
      reason: null,
      profile: activeProfile,
      group,
      applicableBooks,
      selectedBook,
    },
  };
}

export async function buildTt58BookWorkbook(
  view: Tt58BooksView,
  unit?: BookExportUnit,
  brand = 'Ludy',
): Promise<Uint8Array> {
  if (!view.active || !view.selectedBook) {
    throw new DomainError(
      TT58_NOT_ACTIVE_REASON,
      422,
      'Hồ sơ Thông tư 58 chưa được bật cho năm tài chính này',
    );
  }
  const book = view.selectedBook;
  const resolvedUnit = resolveBookUnit(unit, view.entityName || brand);

  return streamWorkbook(async (workbook) => {
    const headerOpts = {
      notices: [view.watermark],
      unit: resolvedUnit,
      title: `${book.code} - ${book.titleVi}`,
      period: `Từ ${view.period.from} đến ${view.period.to}`,
      col: 'description' as const,
      commit: true,
    };
    const ySplit = bookHeaderRowCount(headerOpts) + 1;
    const sheet = workbook.addWorksheet(book.code, {
      views: [{ state: 'frozen', ySplit }],
    });
    sheet.columns = [
      { key: 'entryDate', width: 14 },
      { key: 'reference', width: 18 },
      { key: 'description', width: 44 },
      { key: 'accountCode', width: 12 },
      { key: 'debit', width: 20 },
      { key: 'credit', width: 20 },
      { key: 'netAmount', width: 20 },
    ];

    writeBookHeader(sheet, headerOpts);

    const head = sheet.addRow([]);
    setText(head.getCell('entryDate'), 'Ngày ghi sổ');
    setText(head.getCell('reference'), 'Số chứng từ');
    setText(head.getCell('description'), 'Diễn giải');
    setText(head.getCell('accountCode'), 'Tài khoản');
    setText(head.getCell('debit'), 'Phát sinh Nợ');
    setText(head.getCell('credit'), 'Phát sinh Có');
    setText(head.getCell('netAmount'), 'Số thuần');
    head.font = { bold: true };
    head.commit();

    let written = 0;
    for (const r of book.rows) {
      const row = sheet.addRow([]);
      setText(row.getCell('entryDate'), r.entryDate);
      setText(row.getCell('reference'), r.reference ?? '');
      setText(row.getCell('description'), r.description);
      setText(row.getCell('accountCode'), r.accountCode);
      setMoney(row.getCell('debit'), r.debit);
      setMoney(row.getCell('credit'), r.credit);
      setMoney(row.getCell('netAmount'), r.netAmount);
      row.commit();
      await pace(++written);
    }

    const totalRow = sheet.addRow([]);
    setText(totalRow.getCell('description'), `Tổng cộng (${book.totals.rowCount} dòng)`);
    setMoney(totalRow.getCell('debit'), book.totals.totalDebit);
    setMoney(totalRow.getCell('credit'), book.totals.totalCredit);
    setMoney(totalRow.getCell('netAmount'), book.totals.netTotal);
    totalRow.font = { bold: true };
    totalRow.commit();

    writeBookSignatureFooter(sheet, { columnCount: 7, commit: true });
    sheet.commit();
  });
}

export const tt58BooksQuery = defineQuery({
  name: 'finance.tt58.books',
  input: zTt58BooksInput,
  access: ALL,
  handler: async (ctx, input): Promise<Tt58BooksView> => {
    const { view } = await readTt58Books(ctx, input);
    return view;
  },
});

export const tt58ExportBookXlsxQuery = defineQuery({
  name: 'finance.tt58.export_book_xlsx',
  input: zTt58BookExportXlsxInput,
  access: ALL,
  handler: async (ctx, input): Promise<Tt58BookExportXlsxOutput> => {
    const { view, unit } = await readTt58Books(ctx, input);
    const bytes = await buildTt58BookWorkbook(view, unit);
    const bookCode = view.selectedBook?.code ?? input.book;
    return {
      filename: `so-${bookCode.toLowerCase()}-tt58-draft-${view.period.period}.xlsx`,
      mimeType: XLSX_CONTENT_TYPE,
      xlsxBase64: Buffer.from(bytes).toString('base64'),
      book: bookCode,
      rowCount: view.selectedBook?.totals.rowCount ?? 0,
      draftPreview: true,
    };
  },
});

export const tt58BookQueries = [tt58BooksQuery, tt58ExportBookXlsxQuery];
