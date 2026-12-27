// SPDX-License-Identifier: AGPL-3.0-only
// Pure calculation helpers for party balance confirmation letters (bien ban doi chieu cong no, #6815).
// All money arithmetic uses decimal.js via @ludy/l10n-vn; nothing here touches the database.
import { Decimal } from '@ludy/l10n-vn';
import type {
  AccountingRegime,
  LocalizationPack,
  PartyBalanceConfirmationAccount,
  PartyBalanceConfirmationOpenInvoice,
  PartyBalanceConfirmationRole,
  PartyBalanceConfirmationSignatureBlock,
} from '@ludy/kernel-contract';
import { accountFor, isInternationalRegime } from './account-map.ts';
import { allocatePayable, type PayableDocument } from './cash-forecast.ts';
import { canonical } from './money.ts';
import { PAYMENT_TERMS_DAYS, allocateReceivable } from './payment-reminder.ts';

export interface PartyAccountActivity {
  hasReceivableActivity: boolean;
  hasPayableActivity: boolean;
  receivableClosing?: string | undefined;
  payableClosing?: string | undefined;
}

export interface BalanceTotalsInput {
  openingDebit: string;
  openingCredit: string;
  periodDebit: string;
  periodCredit: string;
  closingDebit?: string | undefined;
  closingCredit?: string | undefined;
}

export interface BalanceSummaryResult {
  openingBalance: string;
  periodDebit: string;
  periodCredit: string;
  closingBalance: string;
}

export function derivePartyRole(activity: Pick<PartyAccountActivity, 'hasReceivableActivity' | 'hasPayableActivity'>): PartyBalanceConfirmationRole {
  if (activity.hasReceivableActivity && activity.hasPayableActivity) return 'both';
  if (activity.hasPayableActivity) return 'supplier';
  return 'customer';
}

export function resolveConfirmationAccount(
  explicit: PartyBalanceConfirmationAccount | undefined,
  activity: PartyAccountActivity,
): PartyBalanceConfirmationAccount {
  if (explicit) return explicit;
  if (activity.hasPayableActivity && !activity.hasReceivableActivity) return '331';
  if (activity.hasReceivableActivity && !activity.hasPayableActivity) return '131';
  if (activity.hasReceivableActivity && activity.hasPayableActivity) {
    const ar = new Decimal(activity.receivableClosing ?? '0').abs();
    const ap = new Decimal(activity.payableClosing ?? '0').abs();
    if (ap.greaterThan(ar)) return '331';
    return '131';
  }
  return '131';
}

export function computeBalanceSummary(input: BalanceTotalsInput): BalanceSummaryResult {
  const opening = new Decimal(input.openingDebit).minus(input.openingCredit);
  const periodDebit = new Decimal(input.periodDebit);
  const periodCredit = new Decimal(input.periodCredit);
  const closing = opening.plus(periodDebit).minus(periodCredit);
  if (input.closingDebit !== undefined && input.closingCredit !== undefined) {
    const expectedClosing = new Decimal(input.closingDebit).minus(input.closingCredit);
    if (!expectedClosing.equals(closing)) {
      throw new Error(
        `Balance confirmation equation mismatch: opening(${opening.toFixed()}) + debit(${periodDebit.toFixed()}) - credit(${periodCredit.toFixed()}) !== closing(${expectedClosing.toFixed()})`,
      );
    }
  }
  return {
    openingBalance: canonical(opening),
    periodDebit: canonical(periodDebit),
    periodCredit: canonical(periodCredit),
    closingBalance: canonical(closing),
  };
}

export function buildConfirmationOpenInvoices(input: {
  accountCode: PartyBalanceConfirmationAccount;
  closingBalance: string;
  documents: readonly PayableDocument[];
  asOfDate: string;
  receivableTermsDays?: number | undefined;
}): { openInvoices: PartyBalanceConfirmationOpenInvoice[]; unlinkedBalance: string } {
  const closing = new Decimal(input.closingBalance);
  if (input.accountCode === '131') {
    const receivableOwed = Decimal.max(closing, 0);
    if (receivableOwed.lessThanOrEqualTo(0)) {
      return { openInvoices: [], unlinkedBalance: '0' };
    }
    const allocated = allocateReceivable(
      input.documents,
      receivableOwed.toFixed(),
      input.asOfDate,
      input.receivableTermsDays ?? PAYMENT_TERMS_DAYS,
    );
    return {
      openInvoices: allocated.open.map((inv) => {
        const total = new Decimal(inv.total);
        const remaining = new Decimal(inv.amountDue);
        const settled = Decimal.max(total.minus(remaining), 0);
        return {
          id: inv.id,
          series: inv.series,
          number: inv.number,
          date: inv.date,
          dueDate: inv.dueDate,
          dueDateEstimated: true,
          currency: inv.currency,
          total: canonical(total),
          settled: canonical(settled),
          remaining: canonical(remaining),
        };
      }),
      unlinkedBalance: canonical(new Decimal(allocated.other)),
    };
  }

  const payableOwed = Decimal.max(closing.negated(), 0);
  if (payableOwed.lessThanOrEqualTo(0)) {
    return { openInvoices: [], unlinkedBalance: '0' };
  }
  const allocated = allocatePayable(input.documents, payableOwed.toFixed(), [], input.asOfDate);
  return {
    openInvoices: allocated.open.map((inv) => {
      const total = new Decimal(inv.total);
      const remaining = new Decimal(inv.amountDue);
      const settled = Decimal.max(total.minus(remaining), 0);
      return {
        id: inv.id,
        series: inv.series,
        number: inv.number,
        date: inv.date,
        dueDate: inv.dueDate,
        dueDateEstimated: inv.dueDateEstimated,
        currency: inv.currency,
        total: canonical(total),
        settled: canonical(settled),
        remaining: canonical(remaining),
      };
    }),
    unlinkedBalance: canonical(new Decimal(allocated.unlinked)),
  };
}

function formatVnDate(isoDate: string): string {
  const [y, m, d] = isoDate.split('-');
  if (!y || !m || !d) return isoDate;
  return `${d}/${m}/${y}`;
}

export function resolveDisplayAccountCode(
  accountCode: PartyBalanceConfirmationAccount,
  options?: {
    localizationPack?: LocalizationPack | undefined;
    regime?: AccountingRegime | undefined;
  },
): string {
  const role = accountCode === '131' ? 'accounts_receivable' : 'accounts_payable';
  // Explicit books regime always takes precedence so a Global org still on TT133/TT99 books
  // displays the actual queried ledger code (131/331) rather than 1100/2000.
  if (options?.regime !== undefined) {
    return isInternationalRegime(options.regime) ? accountFor(options.regime, role) : accountCode;
  }
  if (options?.localizationPack === 'global') {
    return accountFor('us_gaap', role);
  }
  return accountCode;
}

export function buildConfirmationWording(input: {
  accountCode: PartyBalanceConfirmationAccount;
  fromDate: string;
  asOfDate: string;
  entityName: string;
  partyName: string;
  localizationPack?: LocalizationPack | undefined;
  regime?: AccountingRegime | undefined;
  displayAccountCode?: string | undefined;
  locale?: 'vi' | 'en' | undefined;
}): {
  signatures: {
    entitySide: PartyBalanceConfirmationSignatureBlock;
    counterpartySide: PartyBalanceConfirmationSignatureBlock;
  };
  wording: {
    title: string;
    subtitle: string;
    confirmationStatement: string;
    practiceNote: string;
  };
} {
  const isIntlRegime = input.regime !== undefined && isInternationalRegime(input.regime);
  const isGlobal = input.localizationPack === 'global' || isIntlRegime;
  const useEnglish = isGlobal || input.locale === 'en';
  const resolvedAccountCode =
    input.displayAccountCode ??
    resolveDisplayAccountCode(input.accountCode, {
      localizationPack: input.localizationPack,
      regime: input.regime,
    });

  if (useEnglish) {
    return {
      signatures: {
        entitySide: {
          title: 'ISSUING ENTITY',
          partyName: input.entityName,
          roleLabel: 'Authorized Representative / Controller (Signature, printed name, and title)',
        },
        counterpartySide: {
          title: input.accountCode === '131' ? 'CUSTOMER CONFIRMATION' : 'SUPPLIER CONFIRMATION',
          partyName: input.partyName,
          roleLabel:
            input.accountCode === '131'
              ? 'Authorized Customer Representative (Signature, printed name, and title)'
              : 'Authorized Supplier Representative (Signature, printed name, and title)',
        },
      },
      wording: {
        title:
          input.accountCode === '131'
            ? 'ACCOUNTS RECEIVABLE BALANCE CONFIRMATION'
            : 'ACCOUNTS PAYABLE BALANCE CONFIRMATION',
        subtitle: `Confirmation period: ${input.fromDate} to ${input.asOfDate} (Account ${resolvedAccountCode})`,
        confirmationStatement:
          'Please review the period activity and closing balance shown above. If these figures agree with your records, please confirm below. If there is any discrepancy, please provide details within 5 business days of receiving this confirmation letter.',
        practiceNote: isGlobal
          ? 'Note: Standard balance confirmation format for periodic closing and audit reconciliation. Figures are compiled directly from ledger entries as of the confirmation date.'
          : 'Note: Standard commercial balance confirmation format for periodic closing, audit, and reconciliation. Adjust to match specific auditor or internal policy templates if required.',
      },
    };
  }

  return {
    signatures: {
      entitySide: {
        title: 'ĐẠI DIỆN BÊN A',
        partyName: input.entityName,
        roleLabel: 'Giám đốc / Kế toán trưởng (Ký, ghi rõ họ tên và đóng dấu)',
      },
      counterpartySide: {
        title: 'ĐẠI DIỆN BÊN B',
        partyName: input.partyName,
        roleLabel:
          input.accountCode === '131'
            ? 'Đại diện Khách hàng (Ký, ghi rõ họ tên và đóng dấu)'
            : 'Đại diện Nhà cung cấp (Ký, ghi rõ họ tên và đóng dấu)',
      },
    },
    wording: {
      title: 'BIÊN BẢN ĐỐI CHIẾU CÔNG NỢ',
      subtitle: `Kỳ đối chiếu: từ ngày ${formatVnDate(input.fromDate)} đến hết ngày ${formatVnDate(input.asOfDate)} (Tài khoản ${resolvedAccountCode})`,
      confirmationStatement:
        'Hai bên cùng thống nhất số liệu công nợ phát sinh trong kỳ và số dư công nợ đến hết ngày đối chiếu nêu trên. Nếu có chênh lệch, đề nghị Quý đối tác ghi chú rõ và gửi lại trong vòng 05 ngày làm việc kể từ ngày nhận được biên bản này.',
      practiceNote:
        'Lưu ý: Pháp luật kế toán Việt Nam hiện hành không quy định mẫu biểu bắt buộc cho Biên bản đối chiếu công nợ; văn bản này sử dụng mẫu thông lệ thực tế (chưa kiểm chứng theo mẫu riêng của từng đơn vị kiểm toán hoặc quy chế nội bộ).',
    },
  };
}
