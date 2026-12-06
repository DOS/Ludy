// The wording of an invoice check (issue #677). Checks store a stable code and its parameters next to the
// Vietnamese sentence they were written with; the SPA words the code in the reader's language. A check written before
// #677 has no code, and a code this SPA does not know (or one missing a parameter) keeps its stored sentence.
// test/invoice-checks.test.ts checks that every code of INVOICE_CHECK_CODES is worded here.
import { INVOICE_CHECK_CODES, type Check, type InvoiceCheckCode } from '@ludy/kernel-contract';
import type { Translate } from '../i18n/runtime.ts';

export function isInvoiceCheckCode(code: string | undefined): code is InvoiceCheckCode {
  return code !== undefined && (INVOICE_CHECK_CODES as readonly string[]).includes(code);
}

// The unusual-amount sentence of an invoice (#2380), or of a payment voucher (#2419), which says payments.
function amountSentence(t: Translate, p: Record<string, string>, money: (amount: string) => string): string {
  const values = { total: money(p.total ?? ''), usual: money(p.usual ?? ''), count: p.count ?? '', ratio: p.ratio ?? '', percent: p.percent ?? '' };
  if (p.subject === 'payment') return t(p.direction === 'low' ? 'invoiceChecks.anomaly_amount.lowPayment' : 'invoiceChecks.anomaly_amount.highPayment', values);
  return t(p.direction === 'low' ? 'invoiceChecks.anomaly_amount.low' : 'invoiceChecks.anomaly_amount.high', values);
}

// format.money formats an amount parameter (a decimal string) for the reader's locale, and format.date a date parameter
// (ISO) as dd/mm/yyyy (DESIGN.md §5.5, #1332).
export function invoiceCheckMessage(check: Check, t: Translate, format: { money: (amount: string) => string; date: (date: string) => string }): string {
  const { money, date } = format;
  const code = check.code;
  if (!isInvoiceCheckCode(code)) return check.message;
  const p = check.params ?? {};
  const has = (...keys: string[]) => keys.every((key) => typeof p[key] === 'string');
  switch (code) {
    case 'currency.unsupported':
      return has('currency') ? t('invoiceChecks.currency.unsupported', { currency: p.currency ?? '' }) : check.message;
    case 'currency.converted':
    case 'currency.rate_entered':
      return has('currency', 'rate') ? t(`invoiceChecks.${code}`, { currency: p.currency ?? '', rate: p.rate ?? '' }) : check.message;
    case 'lines_sum.mismatch':
      return has('lines', 'subtotal') ? t('invoiceChecks.lines_sum.mismatch', { lines: money(p.lines ?? ''), subtotal: money(p.subtotal ?? '') }) : check.message;
    case 'amount_scale.fraction':
      return has('amount') ? t('invoiceChecks.amount_scale.fraction', { amount: p.amount ?? '' }) : check.message;
    case 'amount_scale.rounded':
      return has('amount', 'difference', 'line')
        ? t('invoiceChecks.amount_scale.rounded', { amount: p.amount ?? '', difference: p.difference ?? '', line: p.line ?? '' })
        : check.message;
    case 'amount_scale.rounded_even':
      return has('amount') ? t('invoiceChecks.amount_scale.rounded_even', { amount: p.amount ?? '' }) : check.message;
    case 'seller_tax_code.checksum':
      return has('taxCode') ? t('invoiceChecks.seller_tax_code.checksum', { taxCode: p.taxCode ?? '' }) : check.message;
    case 'seller_tax_code.ok':
      return has('taxCode') ? t('invoiceChecks.seller_tax_code.ok', { taxCode: p.taxCode ?? '' }) : check.message;
    case 'buyer_tax_code.other':
      return has('taxCode') ? t('invoiceChecks.buyer_tax_code.other', { taxCode: p.taxCode ?? '' }) : check.message;
    case 'related.replaces':
    case 'related.adjusts':
    case 'related.replaces_missing':
    case 'related.adjusts_missing':
      return has('invoice') ? t(`invoiceChecks.${code}`, { invoice: p.invoice ?? '' }) : check.message;
    case 'accounts.unclassified':
      return has('count', 'lines') ? t('invoiceChecks.accounts.unclassified', { count: p.count ?? '', lines: p.lines ?? '' }) : check.message;
    case 'accounts.classified':
      return t('invoiceChecks.accounts.classified');
    case 'anomaly_bank.changed':
      return has('previous', 'current') ? t('invoiceChecks.anomaly_bank.changed', { previous: p.previous ?? '', current: p.current ?? '' }) : check.message;
    case 'anomaly_new_seller.unverified_bank':
      return has('current') ? t('invoiceChecks.anomaly_new_seller.unverified_bank', { current: p.current ?? '' }) : check.message;
    case 'anomaly_amount.unusual':
      if (!has('total', 'usual', 'count')) return check.message;
      return amountSentence(t, p, money);
    case 'anomaly_cash.payroll_limit':
      return has('count') ? t('invoiceChecks.anomaly_cash.payrollLimit', { count: p.count ?? '' }) : check.message;
    case 'anomaly_cash.supplier_limit':
      return has('threshold') ? t('invoiceChecks.anomaly_cash.supplierLimit', { threshold: money(p.threshold ?? '') }) : check.message;
    case 'cash_balance.negative':
      return has('account', 'date', 'amount') ? t('invoiceChecks.cash_balance.negative', { account: p.account ?? '', date: date(p.date ?? ''), amount: money(p.amount ?? '') }) : check.message;
    case 'anomaly_payroll.active_payment':
      return has('accounts') ? t('invoiceChecks.anomaly_payroll.activePayment', { accounts: p.accounts ?? '' }) : check.message;
    case 'anomaly_price.jump':
      return has('item', 'usual', 'current', 'percent')
        ? t('invoiceChecks.anomaly_price.jump', { item: p.item ?? '', usual: money(p.usual ?? ''), current: money(p.current ?? ''), percent: p.percent ?? '' })
        : check.message;
    case 'issue_date.ok':
      return has('date') ? t('invoiceChecks.issue_date.ok', { date: date(p.date ?? '') }) : check.message;
    case 'lines_sum.ok':
    case 'total.ok':
    case 'total.mismatch':
    case 'vat_breakdown.ok':
    case 'vat_breakdown.mismatch':
    case 'seller_tax_code.unreadable':
    case 'issue_date.invalid':
    case 'issue_date.future':
    case 'tax_authority_code.present':
    case 'tax_authority_code.non_coded':
    case 'tax_authority_code.missing':
      return t(`invoiceChecks.${code}`);
    // Its own case: grouped with the codes above, every one of them read "Chữ ký số hợp lệ, đã xác minh".
    case 'signature.verified':
      return has('signer') ? t('invoiceChecks.signature.verifiedBy', { signer: p.signer ?? '' }) : t('invoiceChecks.signature.verified');
    case 'signature.unverified':
    case 'signature.missing':
    case 'signature.malformed':
    case 'signature.ambiguous':
    case 'signature.not_covering':
    case 'signature.digest_mismatch':
    case 'signature.bad_signature':
    case 'signature.unsupported_algorithm':
    case 'signature.no_certificate':
    case 'signature.untrusted_certificate':
    case 'signature.certificate_expired':
    case 'signature.signer_mismatch':
    case 'signature.tax_authority_missing':
    case 'signature.tax_authority_invalid':
    case 'signature.tax_authority_untrusted':
    case 'signature.cash_register':
    case 'signature.too_large':
    case 'source.ai':
    case 'duplicate.found':
      return t(`invoiceChecks.${code}`);
  }
}
