// The year-end financial statements as HTKK XML (issue #920): B01a-DNN, B02-DNN and F01-DNN of a fiscal year from
// the ledger, in the layout of domain/statements-htkk-xml.ts. GET /api/export/statements-htkk.xml?year= reads
// finance.statements.htkk and records its download with finance.statements.export (format htkk_bctc_xml), like the
// 01/GTGT export. finance.statements.htkk_check says, before the download, what the file would get wrong or leave out:
// the year's closing entries (#889) not posted or out of date (#6761: an entry dated in the year posted after them), B01 not balancing, balances no line reads, accounts outside HTKK's
// trial balance list. They are warnings: the accountant decides, the file is still written.
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { vietnamToday, zCashFlowMethod, zId, zStatementsHtkkYear, type CashFlowMethod, type StatementsHtkkCheck, type StatementsHtkkWarning } from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { buildStatementsXml, f01Values, type BctcInput, type BctcTaxpayer } from './domain/statements-htkk-xml.ts';
import { HtkkAmountError } from './domain/vat-01gtgt-xml.ts';
import { readFiscalYearEndMonth } from './fiscal-year.ts';
import { yearTrialBalance } from './ledger-reports.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { financialStatements } from './statements.ts';
import { closingIsStale, isClosed } from './year-closing.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

// The statements of one legal entity (#1280): legalEntityId as in zLegalEntityChoice. The taxpayer block is still the
// org's (its tax code, name and address).
export const zStatementsYearInput = z.object({
  year: zStatementsHtkkYear,
  legalEntityId: zId.optional(),
  cashFlowMethod: zCashFlowMethod.optional(),
});
export type { StatementsHtkkWarning };

export interface StatementsFiling {
  input: BctcInput;
  taxpayer: BctcTaxpayer;
  warnings: StatementsHtkkWarning[];
  // The accounts F01 leaves out (F01_UNCOVERED).
  uncovered: string[];
}

async function loadFiling(ctx: QueryContext, year: number, legalEntityId: string, cashFlowMethod?: CashFlowMethod): Promise<Omit<StatementsFiling, 'taxpayer'>> {
  const fiscalYearEndMonth = await readFiscalYearEndMonth(ctx, legalEntityId);
  if (fiscalYearEndMonth % 3 !== 0) {
    throw new DomainError(
      'STATEMENTS_HTKK_FISCAL_YEAR',
      422,
      'Theo Luật Kế toán 88/2015/QH13, kỳ kế toán năm xuất báo cáo tài chính HTKK phải kết thúc vào cuối quý (tháng 3, 6, 9 hoặc 12); hãy chọn lại tháng kết thúc năm tài chính trong Cài đặt.',
    );
  }
  const statementOpts = { includeCashFlow: cashFlowMethod === 'direct' };
  const current = await financialStatements(ctx, String(year), legalEntityId, fiscalYearEndMonth, statementOpts);
  const previous = await financialStatements(ctx, String(year - 1), legalEntityId, fiscalYearEndMonth, statementOpts);
  // The file is HTKK's TT133 set (form 683, B01a-DNN, B02-DNN, F01-DNN). No HTKK form for TT99 is known (#5187, #6767: none of the pages that could be read on 2026-12-06, all secondary, mention one: docs/research/htkk-tt99-statements-2026-12.md): a year booked under TT99, or straddling the change, is refused rather than written as a TT133 file with wrong lines, and the refusal says what to do instead.
  if (current.regime === 'tt99' || previous.regime === 'tt99' || current.mixedCharts === true) {
    throw new DomainError(
      'STATEMENTS_HTKK_REGIME',
      422,
      'Chưa có tệp HTKK cho báo cáo tài chính theo Thông tư 99: tệp hiện chỉ có cho sổ theo Thông tư 133, còn pháp nhân này ghi sổ theo Thông tư 99 trong năm này hoặc năm trước. Báo cáo tài chính năm thường phải nộp trong 90 ngày sau ngày kết thúc kỳ kế toán năm; hạn có thể khác tùy loại doanh nghiệp, nên hãy hỏi kế toán hạn nộp và kênh nộp. Hãy xuất báo cáo ra Excel để lấy số liệu, kiểm tra với kế toán rồi nhập vào các mẫu của Thông tư 99.',
    );
  }
  const tb = await yearTrialBalance(ctx, year, legalEntityId, fiscalYearEndMonth);
  const { uncovered } = f01Values(tb);
  const warnings: StatementsHtkkWarning[] = [];
  if (!(await isClosed(ctx, year, legalEntityId, fiscalYearEndMonth))) warnings.push('YEAR_NOT_CLOSED');
  // A closing is in force but an entry was posted into the year after it (#6761): the result in 4212 is not the year's. A warning only, as the others: the accountant decides, the file is still written.
  else if (await closingIsStale(ctx, year, legalEntityId, fiscalYearEndMonth)) warnings.push('YEAR_CLOSING_STALE');
  if (!current.b01.balanced || !previous.b01.balanced) warnings.push('B01_UNBALANCED');
  if ([current, previous].some((s) => s.b01.unmapped.length > 0 || s.b02.unmapped.length > 0)) warnings.push('UNMAPPED_BALANCES');
  if (uncovered.length > 0) warnings.push('F01_UNCOVERED');
  return {
    input: {
      year,
      fiscalYearEndMonth,
      ...(cashFlowMethod ? { cashFlowMethod } : {}),
      current: { b01: current.b01.lines, b02: current.b02.lines, ...(current.b03 ? { b03: current.b03.lines } : {}) },
      previous: { b01: previous.b01.lines, b02: previous.b02.lines, ...(previous.b03 ? { b03: previous.b03.lines } : {}) },
      trialBalance: tb,
    },
    warnings,
    uncovered,
  };
}

// What the file of the year would get wrong or leave out. Needs no tax code, so the screen can say it first.
export const statementsHtkkCheckQuery = defineQuery({
  name: 'finance.statements.htkk_check',
  input: zStatementsYearInput,
  access: ALL,
  handler: async (ctx, { year, legalEntityId, cashFlowMethod }): Promise<StatementsHtkkCheck> => {
    const { warnings, uncovered } = await loadFiling(ctx, year, await resolveLegalEntity(ctx, legalEntityId), cashFlowMethod);
    return { year, warnings, uncovered };
  },
});

// Everything the XML of the year is made from, with the taxpayer. Refuses an org without a tax code.
export const statementsHtkkQuery = defineQuery({
  name: 'finance.statements.htkk',
  input: zStatementsYearInput,
  access: ALL,
  handler: async (ctx, { year, legalEntityId, cashFlowMethod }): Promise<StatementsFiling> => {
    const entity = await resolveLegalEntity(ctx, legalEntityId);
    const org = await ctx.trx.selectFrom('ludy_kernel.tenant').select(['tax_code', 'name', 'address']).where('org_id', '=', ctx.orgId).executeTakeFirst();
    if (!org?.tax_code) throw new DomainError('TAX_CODE_REQUIRED', 422, 'Tổ chức chưa có mã số thuế. Nhập mã số thuế trong Cài đặt rồi xuất lại.');
    return { ...(await loadFiling(ctx, year, entity, cashFlowMethod)), taxpayer: { taxCode: org.tax_code, name: org.name, address: org.address } };
  },
});

/** The XML of a filing, with the refusals the user can read: a blank org name, an amount HTKK cannot hold. */
export function buildStatementsHtkkXml(filing: StatementsFiling, today: string = vietnamToday()): string {
  if (filing.taxpayer.name.replace(/\s+/g, ' ').trim() === '') {
    throw new DomainError('TAXPAYER_NAME_REQUIRED', 422, 'Tổ chức chưa có tên. Nhập tên tổ chức trong Cài đặt rồi xuất lại.');
  }
  try {
    return buildStatementsXml(filing.input, filing.taxpayer, { today });
  } catch (error) {
    if (error instanceof HtkkAmountError) {
      throw new DomainError('INVALID', 422, `Chỉ tiêu ${error.code} vượt quá 14 chữ số, mức HTKK nhận được; hãy kiểm tra lại sổ của năm này`);
    }
    throw error;
  }
}

export const statementsHtkkQueries = [statementsHtkkCheckQuery, statementsHtkkQuery];
