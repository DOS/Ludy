// SPDX-License-Identifier: AGPL-3.0-only
// What a person needs to check a VAT-cut transition finding (#14427): why it was raised, in words that accuse nobody, the comparison behind a late spike, and the largest invoices.
// The facts come from the deterministic audit, so it reads the same with AI off.
import { Link } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  VAT_CUT_FINDING_CODE_VALUES,
  type TaxRiskAuditOut,
  type VatCutFindingCodeContract,
} from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { formatDate, formatDecimal, formatMoney } from '../../lib/format.ts';
import { MoneyText } from '../ui.tsx';

const SHOWN_AT_FIRST = 3;
const VAT_CUT_CODES: ReadonlySet<string> = new Set(VAT_CUT_FINDING_CODE_VALUES);

export function isVatCutFindingCode(code: string): code is VatCutFindingCodeContract {
  return VAT_CUT_CODES.has(code);
}

export function VatCutFindingReview({
  code,
  count,
  transition,
  slug,
  bookCurrency,
}: {
  code: VatCutFindingCodeContract;
  count: number;
  transition: TaxRiskAuditOut['vatCutTransition'];
  slug: string;
  bookCurrency: string;
}) {
  const t = useTranslations('financeMonthEndHub.crossAudit.vatCut');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const listId = useId();
  const [open, setOpen] = useState(false);
  const spike = code === 'vat_cut_late_spike' ? (transition?.spike ?? null) : null;
  const invoices = (transition?.invoices ?? []).filter((i) => i.findingCode === code);
  const shown = open ? invoices : invoices.slice(0, SHOWN_AT_FIRST);

  return (
    <div className="space-y-1.5 text-xs" data-testid={`vat-cut-review-${code}`}>
      <p className="text-muted-foreground">{t(`notes.${code}`)}</p>
      <p className="text-muted-foreground">{t('reviewNote')}</p>
      {spike ? (
        <p className="break-words text-foreground" data-testid="vat-cut-spike-comparison">
          {t('spikeComparison', {
            lateCount: String(spike.lateCount),
            lateValue: formatMoney(spike.lateValue, locale, bookCurrency),
            months: String(spike.baselineMonths),
            baselineCount: formatDecimal(spike.baselineCount, locale, 1),
            baselineValue: formatMoney(spike.baselineValue, locale, bookCurrency),
          })}
        </p>
      ) : null}
      {invoices.length > 0 ? (
        <>
          <ul id={listId} className="divide-y divide-border">
            {shown.map((invoice) => (
              <li key={invoice.id} className="flex flex-wrap items-center justify-between gap-x-3">
                <div className="min-w-0 flex-1 break-words">
                  <Link
                    to="/$slug/documents"
                    params={{ slug }}
                    search={{ q: invoice.reference }}
                    className="inline-flex min-h-11 items-center rounded-sm font-medium text-link hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    {invoice.reference}
                  </Link>{' '}
                  <span className="text-muted-foreground">
                    {[
                      formatDate(invoice.invoiceDate, locale),
                      invoice.relatedDate ? t('relatedDate', { date: formatDate(invoice.relatedDate, locale) }) : null,
                      invoice.counterparty,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </div>
                <MoneyText>{formatMoney(invoice.amount, locale, bookCurrency)}</MoneyText>
              </li>
            ))}
          </ul>
          {invoices.length > SHOWN_AT_FIRST ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11"
              aria-expanded={open}
              aria-controls={listId}
              onClick={() => setOpen((was) => !was)}
            >
              {open ? t('showLess') : t('showMore', { count: String(invoices.length) })}
            </Button>
          ) : null}
          {open && count > invoices.length ? (
            <p className="text-muted-foreground">{t('largestOnly', { shown: String(invoices.length), count: String(count) })}</p>
          ) : null}
        </>
      ) : null}
      {transition?.truncated && (code === 'vat_cut_timing_mismatch' || code === 'vat_cut_missing_evidence') ? (
        <p className="text-foreground" role="status">
          {t('truncated')}
        </p>
      ) : null}
    </div>
  );
}
