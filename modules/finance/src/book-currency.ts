// SPDX-License-Identifier: AGPL-3.0-only
// Organization book-currency and locale helpers (#11182, Slice 1 of #11177).
// Reads ludy_kernel.tenant.base_currency and localization_pack strictly scoped by org_id = ctx.orgId via ctx.trx,
// with zero changes to packages/kernel-runtime. All minor-unit arithmetic uses decimal.js (@ludy/l10n-vn).
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';
import type { Money } from '@ludy/l10n-vn';
import {
  CURRENCY_MINOR_UNITS,
  MoneyError,
  checkAmount,
  minorUnitStep,
  minorUnits,
  roundBookAmount,
} from './domain/money.ts';

export { CURRENCY_MINOR_UNITS, checkAmount, minorUnitStep, minorUnits, roundBookAmount };

export interface OrgLocale {
  baseCurrency: string;
  localizationPack: 'vn' | 'global';
  countryCode: string;
}

function checkedBookCurrency(raw: string | null | undefined): string {
  const currency = (raw ?? 'VND').trim().toUpperCase();
  if (!(currency in CURRENCY_MINOR_UNITS)) {
    throw new DomainError('UNSUPPORTED_CURRENCY', 422, `Đồng tiền ghi sổ ${currency} chưa được hỗ trợ`, { currency });
  }
  return currency;
}

/** Reads the org's immutable base_currency, localization_pack, and country_code from ludy_kernel.tenant. */
export async function orgLocale(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<OrgLocale> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select(['base_currency', 'localization_pack', 'country_code'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  return {
    baseCurrency: checkedBookCurrency(row?.base_currency),
    localizationPack: (row?.localization_pack ?? 'vn').trim().toLowerCase() === 'global' ? 'global' : 'vn',
    countryCode: (row?.country_code ?? 'VN').trim().toUpperCase(),
  };
}

/** Reads the org's book currency (ludy_kernel.tenant.base_currency), normalized uppercase (defaults to 'VND'). */
export async function orgBookCurrency(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<string> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select('base_currency')
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  return checkedBookCurrency(row?.base_currency);
}

/**
 * Validates that a decimal string fits the org's book currency minor-unit scale without silent rounding.
 * Throws DomainError('AMOUNT_SCALE', 422) when fractional digits exceed minorUnits(bookCurrency)
 * (preserving exact VND fractional-dong rejection after broadening zVoucherAmount / zJournalAmount).
 */
export function assertBookAmount(
  value: string,
  bookCurrency: string,
  context?: { lineNo?: number | undefined; account?: string | undefined },
): Money {
  const currency = bookCurrency.trim().toUpperCase();
  try {
    return checkAmount(value, currency);
  } catch (error) {
    if (error instanceof MoneyError) {
      if (error.code === 'AMOUNT_SCALE') {
        const units = minorUnits(currency);
        const where = context?.account ? `Số tiền ghi vào tài khoản ${context.account}` : 'Số tiền';
        const rule =
          units === 0
            ? `sổ ghi bằng ${currency} không có số lẻ`
            : `${currency} chỉ có ${units} chữ số sau dấu phẩy`;
        throw new DomainError(
          'AMOUNT_SCALE',
          422,
          `${where} (${value}) lẻ hơn mức cho phép: ${rule}. Sổ không tự làm tròn; hãy sửa số tiền thành số đã làm tròn rồi ghi lại.`,
          {
            ...(context?.lineNo !== undefined ? { lineNo: context.lineNo } : {}),
            ...(context?.account !== undefined ? { account: context.account } : {}),
            currency,
            minorUnits: units,
            amount: value,
          },
        );
      }
      throw new DomainError('VALIDATION', 422, `Số tiền (${value}) không hợp lệ: ${error.message}`, {
        currency,
        amount: value,
        reason: error.code,
      });
    }
    throw error;
  }
}
