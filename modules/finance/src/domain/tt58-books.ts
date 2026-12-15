// SPDX-License-Identifier: AGPL-3.0-only
// DRAFT / PREVIEW: Circular 58/2026/TT-BTC micro-enterprise simplified books S1-DNSN..S3b-DNSN (issue #8907, TT58-3; parent #8461).
// Pure deterministic projections over posted TT133 journal lines gated by the 4 (vat_method, cit_method) groups.
// All arithmetic uses decimal.js (money() / canonical()) with zero JS floating-point math.
// Pending primary-text verification of the signed Cong bao scan (V2/V6) by the pilot partner accountant (#61).
import {
  type MicroEnterpriseCitMethod,
  type MicroEnterpriseVatMethod,
  type Tt58BookCode,
  type Tt58BookData,
  type Tt58BookMeta,
  type Tt58BookRow,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { canonical } from './money.ts';
import { tt58TaxMethodGroup } from './tt58-profile.ts';

export const TT58_BOOK_ROW_LIMIT = 20_000;

export interface Tt58SourceJournalLine {
  entryId: string;
  entryDate: string;
  reference: string | null;
  description: string;
  accountCode: string;
  debit: string;
  credit: string;
  reversal: boolean;
  isClosing?: boolean | undefined;
}

function makeBookMeta(code: Tt58BookCode, vatMethod: MicroEnterpriseVatMethod): Tt58BookMeta {
  switch (code) {
    case 'S1-DNSN':
      return {
        code: 'S1-DNSN',
        titleVi: 'Sổ chi tiết doanh thu bán hàng hóa, dịch vụ',
        titleEn: 'Sales revenue ledger',
        normalSide: 'credit',
        accountPrefixes: ['511'],
      };
    case 'S2a-DNSN':
      return {
        code: 'S2a-DNSN',
        titleVi: 'Sổ chi tiết vật liệu, dụng cụ, sản phẩm, hàng hóa',
        titleEn: 'Inventory and materials ledger',
        normalSide: 'debit',
        accountPrefixes: ['151', '152', '153', '154', '155', '156', '157'],
      };
    case 'S2b-DNSN':
      return {
        code: 'S2b-DNSN',
        titleVi: 'Sổ chi phí sản xuất, kinh doanh',
        titleEn: 'Production and operating expenses ledger',
        normalSide: 'debit',
        accountPrefixes: ['632', '635', '642', '811'],
      };
    case 'S2c-DNSN':
      return {
        code: 'S2c-DNSN',
        titleVi: 'Sổ theo dõi tình hình thực hiện nghĩa vụ thuế với NSNN',
        titleEn: 'State budget tax obligations ledger',
        normalSide: 'credit',
        accountPrefixes: vatMethod === 'deduction' ? ['333', '133'] : ['333'],
      };
    case 'S2d-DNSN':
      return {
        code: 'S2d-DNSN',
        titleVi: 'Sổ theo dõi tình hình thanh toán tiền lương và các khoản nộp theo lương',
        titleEn: 'Payroll and statutory contributions ledger',
        normalSide: 'credit',
        accountPrefixes: ['334', '338'],
      };
    case 'S3a-DNSN':
      return {
        code: 'S3a-DNSN',
        titleVi: 'Sổ quỹ tiền mặt',
        titleEn: 'Cash book',
        normalSide: 'debit',
        accountPrefixes: ['111'],
      };
    case 'S3b-DNSN':
      return {
        code: 'S3b-DNSN',
        titleVi: 'Sổ tiền gửi ngân hàng',
        titleEn: 'Bank deposit book',
        normalSide: 'debit',
        accountPrefixes: ['112'],
      };
  }
}

// Deterministic mapping of the 4 Circular 58/2026 (vat_method, cit_method) groups to their applicable simplified books:
// - Group 1 (VAT deduction, CIT income): S1-DNSN, S2a-DNSN, S2b-DNSN, S2c-DNSN (333+133), S2d-DNSN, S3a-DNSN, S3b-DNSN
// - Group 2 (VAT percentage, CIT income): S1-DNSN, S2a-DNSN, S2b-DNSN, S2c-DNSN (333), S2d-DNSN, S3a-DNSN, S3b-DNSN
// - Group 3 (VAT deduction, CIT percentage): S1-DNSN, S2c-DNSN (333+133), S2d-DNSN, S3a-DNSN, S3b-DNSN
// - Group 4 (VAT percentage, CIT percentage): S1-DNSN, S2c-DNSN (333), S2d-DNSN
const GROUP_BOOKS: Record<1 | 2 | 3 | 4, readonly Tt58BookCode[]> = {
  1: ['S1-DNSN', 'S2a-DNSN', 'S2b-DNSN', 'S2c-DNSN', 'S2d-DNSN', 'S3a-DNSN', 'S3b-DNSN'],
  2: ['S1-DNSN', 'S2a-DNSN', 'S2b-DNSN', 'S2c-DNSN', 'S2d-DNSN', 'S3a-DNSN', 'S3b-DNSN'],
  3: ['S1-DNSN', 'S2c-DNSN', 'S2d-DNSN', 'S3a-DNSN', 'S3b-DNSN'],
  4: ['S1-DNSN', 'S2c-DNSN', 'S2d-DNSN'],
};

export function tt58ApplicableBooks(
  vatMethod: MicroEnterpriseVatMethod,
  citMethod: MicroEnterpriseCitMethod,
): Tt58BookMeta[] {
  const group = tt58TaxMethodGroup(vatMethod, citMethod);
  return GROUP_BOOKS[group].map((code) => makeBookMeta(code, vatMethod));
}

export function tt58BookExcludesClosing(code: Tt58BookCode): boolean {
  return code === 'S1-DNSN' || code === 'S2b-DNSN';
}

export function matchesTt58BookAccount(accountCode: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => accountCode === prefix || accountCode.startsWith(prefix));
}

export function buildTt58Book(meta: Tt58BookMeta, lines: readonly Tt58SourceJournalLine[]): Tt58BookData {
  const excludeClosing = tt58BookExcludesClosing(meta.code);
  const filtered = lines.filter(
    (line) =>
      matchesTt58BookAccount(line.accountCode, meta.accountPrefixes) &&
      (!excludeClosing || line.isClosing !== true),
  );

  const sorted = [...filtered].sort((a, b) => {
    if (a.entryDate !== b.entryDate) return a.entryDate.localeCompare(b.entryDate);
    if (a.entryId !== b.entryId) return a.entryId.localeCompare(b.entryId);
    return a.accountCode.localeCompare(b.accountCode);
  });

  let totalDebit = money(0);
  let totalCredit = money(0);
  let netTotal = money(0);

  const rows: Tt58BookRow[] = sorted.map((line) => {
    const debit = money(line.debit);
    const credit = money(line.credit);
    const net = meta.normalSide === 'debit' ? debit.minus(credit) : credit.minus(debit);
    totalDebit = totalDebit.plus(debit);
    totalCredit = totalCredit.plus(credit);
    netTotal = netTotal.plus(net);
    return {
      entryId: line.entryId,
      entryDate: line.entryDate,
      reference: line.reference,
      description: line.description,
      accountCode: line.accountCode,
      debit: canonical(debit),
      credit: canonical(credit),
      netAmount: canonical(net),
      reversal: line.reversal,
    };
  });

  return {
    code: meta.code,
    titleVi: meta.titleVi,
    titleEn: meta.titleEn,
    normalSide: meta.normalSide,
    accountPrefixes: [...meta.accountPrefixes],
    rows,
    totals: {
      rowCount: rows.length,
      totalDebit: canonical(totalDebit),
      totalCredit: canonical(totalCredit),
      netTotal: canonical(netTotal),
    },
  };
}
