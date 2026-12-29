// SPDX-License-Identifier: AGPL-3.0-only
// XSS-safe visual renderer for Vietnam ND123/TT78 CQT e-invoices (Wave 39-1, Refs #13829).
// Renders strictly via React JSX text nodes ONLY: zero raw HTML, zero XSLT, zero iframe srcDoc, zero innerHTML.
// Uses @ludy/l10n-vn money() (decimal.js) for all numeric formatting and Vietnamese amount-in-words conversion.
import { useTranslations } from 'use-intl';
import { dongInWords } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { CodeText, MoneyText } from '../ui.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import type { EInvoiceXmlPreview } from '../../lib/einvoice-xml-preview.ts';

const DECIMAL_RE = /^-?\d+(\.\d+)?$/;

/**
 * Formats a non-negative whole VND decimal string into Vietnamese words via the shared @ludy/l10n-vn `dongInWords`.
 * Refuses negative, fractional, or oversized inputs by returning empty string (never rounds or guesses).
 */
export function formatVndInVietnameseWords(rawAmount: string): string {
  return dongInWords(rawAmount) ?? '';
}

function safeMoneyText(raw: string, formatMoney: (v: string, c?: string) => string, currency: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '-';
  if (!DECIMAL_RE.test(trimmed)) return trimmed;
  return formatMoney(trimmed, currency);
}

export interface CqtEInvoiceVisualRendererProps {
  readonly preview: EInvoiceXmlPreview;
  readonly fallbackTaxAuthorityCode?: string | undefined;
  readonly signatureVerified?: boolean | null | undefined;
}

export function CqtEInvoiceVisualRenderer({
  preview,
  fallbackTaxAuthorityCode,
  signatureVerified,
}: CqtEInvoiceVisualRendererProps) {
  const t = useTranslations('financeIntake.drawer');
  const f = useFormat();

  const currency = preview.currency || 'VND';
  const taxAuthorityCode = preview.taxAuthorityCode || fallbackTaxAuthorityCode || '';
  const hasDiscountColumn = preview.lines.some(
    (line) => Boolean(line.discountRate?.trim()) || Boolean(line.discountAmount?.trim()),
  );
  const vatBreakdown = preview.vatBreakdown ?? [];
  const totalInWords =
    preview.totalInWords?.trim() ||
    (currency === 'VND' && preview.total ? formatVndInVietnameseWords(preview.total) : '');

  const formCode = preview.formCode?.trim() || '';
  const symbol = preview.symbol?.trim() || '';
  const seriesDisplay = [formCode, symbol].filter(Boolean).join('') || preview.series || '-';
  const headingTitle =
    preview.invoiceTitle?.trim() ||
    (formCode === '1'
      ? t('cqtVisualTitle')
      : formCode === '2' || formCode === '7'
        ? t('cqtSalesInvoiceTitle')
        : t('cqtGenericInvoiceTitle'));

  return (
    <article
      aria-label={headingTitle}
      data-testid="cqt-einvoice-visual-sheet"
      className="mx-auto w-full min-w-0 rounded-lg border border-border bg-card p-4 text-sm text-foreground shadow-sm sm:p-6"
    >
      {/* Header: invoice title on center, template/series/number metadata */}
      <header className="flex flex-col gap-3 border-b-2 border-border pb-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1 space-y-1">
          <h3 className="text-base font-bold tracking-tight text-foreground sm:text-lg">
            {headingTitle}
          </h3>
          <p className="text-xs italic text-muted-foreground">{t('cqtVisualSubtitle')}</p>
          {preview.issueDate ? (
            <p className="text-xs text-muted-foreground tabular-nums">
              {t('issueDate')}: {preview.issueDate}
            </p>
          ) : null}
        </div>

        <dl className="shrink-0 space-y-1 rounded-md border border-border bg-muted/30 p-2.5 text-xs sm:min-w-52">
          <div className="flex items-center justify-between gap-3">
            <dt className="text-muted-foreground">{t('cqtTemplateLabel')}</dt>
            <dd className="font-mono font-semibold text-foreground">{formCode || '-'}</dd>
          </div>
          <div className="flex items-center justify-between gap-3">
            <dt className="text-muted-foreground">{t('cqtSymbolLabel')}</dt>
            <dd className="font-mono font-semibold text-foreground">{symbol || seriesDisplay}</dd>
          </div>
          <div className="flex items-center justify-between gap-3">
            <dt className="text-muted-foreground">{t('cqtInvoiceNumberLabel')}</dt>
            <dd className="font-mono font-bold text-destructive tabular-nums">{preview.number || '-'}</dd>
          </div>
        </dl>
      </header>

      {/* Tax authority verification code (MCCQT) */}
      {taxAuthorityCode ? (
        <div
          className="mt-3 flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs"
          data-testid="cqt-einvoice-mccqt"
        >
          <span className="font-medium text-muted-foreground">{t('cqtCode')}:</span>
          <CodeText className="break-all">{taxAuthorityCode}</CodeText>
        </div>
      ) : null}

      {/* Seller & Buyer sections */}
      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <section className="min-w-0 space-y-1 rounded-md border border-border p-3 text-xs">
          <h4 className="font-semibold text-foreground">{t('seller')}</h4>
          <p className="font-medium break-words text-foreground">{preview.seller.name || '-'}</p>
          {preview.seller.taxCode ? (
            <p className="text-muted-foreground">
              {t('cqtTaxCodeLabel')}: <CodeText>{preview.seller.taxCode}</CodeText>
            </p>
          ) : null}
          {preview.seller.address ? (
            <p className="break-words text-muted-foreground">{preview.seller.address}</p>
          ) : null}
          {preview.seller.bankAccount || preview.seller.bankName ? (
            <p className="break-words text-muted-foreground">
              {t('cqtBankLabel')}:{' '}
              {[preview.seller.bankAccount, preview.seller.bankName].filter(Boolean).join(' - ')}
            </p>
          ) : null}
        </section>

        <section className="min-w-0 space-y-1 rounded-md border border-border p-3 text-xs">
          <h4 className="font-semibold text-foreground">{t('buyer')}</h4>
          <p className="font-medium break-words text-foreground">{preview.buyer.name || '-'}</p>
          {preview.buyer.taxCode ? (
            <p className="text-muted-foreground">
              {t('cqtTaxCodeLabel')}: <CodeText>{preview.buyer.taxCode}</CodeText>
            </p>
          ) : null}
          {preview.buyer.address ? (
            <p className="break-words text-muted-foreground">{preview.buyer.address}</p>
          ) : null}
          {preview.buyer.bankAccount || preview.buyer.bankName ? (
            <p className="break-words text-muted-foreground">
              {t('cqtBankLabel')}:{' '}
              {[preview.buyer.bankAccount, preview.buyer.bankName].filter(Boolean).join(' - ')}
            </p>
          ) : null}
          {preview.paymentMethod ? (
            <p className="text-muted-foreground">
              {t('cqtPaymentMethodLabel')}: {preview.paymentMethod}
            </p>
          ) : null}
        </section>
      </div>

      {/* Line items table (with optional discount columns) */}
      {preview.lines.length > 0 ? (
        <div
          tabIndex={0}
          role="region"
          aria-label={t('cqtLinesRegionLabel')}
          className="mt-4 overflow-x-auto rounded-md border border-border"
        >
          <Table className="text-xs">
            <TableHeader>
              <TableRow>
                <TableHead className="w-10 text-center">#</TableHead>
                <TableHead className="min-w-40">{t('lineDesc')}</TableHead>
                <TableHead className="w-16 text-center">{t('cqtUnitLabel')}</TableHead>
                <TableHead className="text-right">{t('lineQty')}</TableHead>
                <TableHead className="text-right">{t('cqtUnitPriceLabel')}</TableHead>
                {hasDiscountColumn ? (
                  <>
                    <TableHead className="text-right">{t('cqtDiscountRateLabel')}</TableHead>
                    <TableHead className="text-right">{t('cqtDiscountAmountLabel')}</TableHead>
                  </>
                ) : null}
                <TableHead className="text-center">{t('lineVat')}</TableHead>
                <TableHead className="text-right">{t('lineAmount')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {preview.lines.map((line, idx) => (
                <TableRow key={`${line.lineNo}-${idx}`}>
                  <TableCell className="text-center tabular-nums text-muted-foreground">
                    {line.lineNo}
                  </TableCell>
                  <TableCell className="break-words">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span>{line.description || '-'}</span>
                      {line.isTradeDiscount ? (
                        <Badge variant="secondary">{t('badgeTradeDiscount')}</Badge>
                      ) : null}
                    </div>
                  </TableCell>
                  <TableCell className="text-center">{line.unit || '-'}</TableCell>
                  <TableCell className="text-right tabular-nums">{line.quantity || '-'}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {line.unitPrice ? safeMoneyText(line.unitPrice, f.money, currency) : '-'}
                  </TableCell>
                  {hasDiscountColumn ? (
                    <>
                      <TableCell className="text-right tabular-nums">
                        {line.discountRate ? `${line.discountRate}%` : '-'}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {line.discountAmount ? safeMoneyText(line.discountAmount, f.money, currency) : '-'}
                      </TableCell>
                    </>
                  ) : null}
                  <TableCell className="text-center tabular-nums">{line.vatRate || '-'}</TableCell>
                  <TableCell className="text-right font-medium tabular-nums">
                    {line.amount ? safeMoneyText(line.amount, f.money, currency) : '-'}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : null}

      {/* THTTLTSuat VAT breakdown table */}
      {vatBreakdown.length > 0 ? (
        <div
          tabIndex={0}
          role="region"
          aria-label={t('cqtVatBreakdownTitle')}
          data-testid="cqt-einvoice-vat-breakdown"
          className="mt-4 overflow-x-auto rounded-md border border-border"
        >
          <Table className="text-xs">
            <TableHeader>
              <TableRow>
                <TableHead>{t('cqtVatRateCol')}</TableHead>
                <TableHead className="text-right">{t('cqtVatTaxableCol')}</TableHead>
                <TableHead className="text-right">{t('cqtVatTaxCol')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {vatBreakdown.map((row, idx) => (
                <TableRow key={`${row.vatRate}-${idx}`}>
                  <TableCell className="font-medium tabular-nums">{row.vatRate || '-'}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {safeMoneyText(row.taxableAmount, f.money, currency)}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    {safeMoneyText(row.vatAmount, f.money, currency)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : null}

      {/* Summary totals */}
      <dl className="mt-4 ml-auto w-full space-y-1.5 rounded-md border border-border bg-muted/20 p-3 text-xs sm:max-w-sm">
        {preview.tradeDiscountTotal ? (
          <div className="flex items-center justify-between gap-3">
            <dt className="text-muted-foreground">{t('cqtTradeDiscountTotalLabel')}</dt>
            <dd className="tabular-nums">
              <MoneyText>{safeMoneyText(preview.tradeDiscountTotal, f.money, currency)}</MoneyText>
            </dd>
          </div>
        ) : null}
        <div className="flex items-center justify-between gap-3">
          <dt className="text-muted-foreground">{t('subtotal')}</dt>
          <dd className="font-medium tabular-nums">
            <MoneyText>{safeMoneyText(preview.subtotal, f.money, currency)}</MoneyText>
          </dd>
        </div>
        <div className="flex items-center justify-between gap-3">
          <dt className="text-muted-foreground">{t('vatAmount')}</dt>
          <dd className="font-medium tabular-nums">
            <MoneyText>{safeMoneyText(preview.vatAmount, f.money, currency)}</MoneyText>
          </dd>
        </div>
        <div className="flex items-center justify-between gap-3 border-t border-border pt-2 text-sm font-bold text-foreground">
          <dt>{t('total')}</dt>
          <dd className="tabular-nums">
            <MoneyText>{safeMoneyText(preview.total, f.money, currency)}</MoneyText>
          </dd>
        </div>
        {totalInWords ? (
          <div className="pt-1 text-right text-xs italic text-muted-foreground" data-testid="cqt-einvoice-words">
            {t('cqtAmountInWordsLabel')}: <span className="font-medium text-foreground">{totalInWords}</span>
          </div>
        ) : null}
      </dl>

      {/* Signer metadata stamp */}
      {preview.signature?.signingTime || preview.signature?.signerName ? (
        <footer
          data-testid="cqt-einvoice-signature-box"
          className="mt-4 flex flex-col items-start justify-between gap-3 border-t border-border pt-3 text-xs sm:flex-row sm:items-end"
        >
          <p className="text-muted-foreground">{t('cqtVisualSafeNote')}</p>
          <div
            className={
              signatureVerified === true
                ? 'w-full rounded-md border border-success/50 bg-success/10 p-2.5 text-success sm:w-auto sm:min-w-64'
                : signatureVerified === false
                  ? 'w-full rounded-md border border-destructive/50 bg-destructive/10 p-2.5 text-destructive sm:w-auto sm:min-w-64'
                  : 'w-full rounded-md border border-warning/50 bg-warning/10 p-2.5 text-warning sm:w-auto sm:min-w-64'
            }
          >
            <div className="font-semibold">
              {signatureVerified === true
                ? t('cqtSignedLabel')
                : signatureVerified === false
                  ? t('signatureInvalid')
                  : t('cqtUnverifiedSignatureLabel')}
            </div>
            {preview.signature.signerName ? (
              <div className="mt-0.5 break-words text-foreground">{preview.signature.signerName}</div>
            ) : null}
            {preview.signature.signingTime ? (
              <div className="mt-0.5 tabular-nums text-muted-foreground">
                {t('cqtSigningTimeLabel')}: {preview.signature.signingTime}
              </div>
            ) : null}
          </div>
        </footer>
      ) : null}
    </article>
  );
}
