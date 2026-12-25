// SPDX-License-Identifier: AGPL-3.0-only
// The year-end revaluation worksheet of foreign-currency balances, on the Kế toán Tổng quan (#6896, slice 1; Wave 21-3 exposure summary, sensitivity preview, FYE default date, and CSV export #12741):
// for a reporting date, the open foreign-currency invoices from the books and the balances the books cannot know (foreign cash and bank, loans, deposits: typed here), each set at the rate typed for its
// currency, with the difference and where it goes under the entity's regime. A WORKSHEET: nothing is posted or stored, the card says so on its face and labels every figure provisional until the accountant
// confirms it (#61). One rate per currency for assets and liabilities alike, never fixed or fetched. Works 100% with AI off; no coworker chat controls.
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { isGlobalPack, isInternationalRegime, type FxRevaluation, type FxRevaluationRow } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { isZeroAmount } from '../lib/decimal.ts';
import { defaultFxDate, emptyFxRow, fxCurrenciesFor, fxItemsOf, fxMinorUnits, fxRatesOf, type FxRowDraft } from '../lib/fx-revaluation.ts';
import {
  buildFxRevaluationCsv,
  computeFxExposureSummary,
  downloadFxRevaluationCsv,
  fxRevaluationCsvFilename,
  resolveFiscalYearEndMonth,
  type FxPortfolioExposureSummary,
  type FxPositionDirection,
} from '../lib/fx-revaluation-intelligence.ts';
import { fxRevaluationVoucher, fxVoucherToJournalCopy, postedFxRevaluation, type FxVoucherBlock } from '../lib/fx-revaluation-voucher.ts';
import type { JournalCopy } from '../lib/journal-voucher.ts';
import { canEnterVoucher } from '../lib/vouchers.ts';
import { JournalVoucherFormPanel } from '../routes/journal-voucher.tsx';
import { DateInput } from './date-input.tsx';
import { ErrorText } from './ui.tsx';

const FIELD = 'min-h-11 md:min-h-8 pointer-coarse:min-h-11';
const ACTION_BUTTON = 'min-h-11 md:min-h-8 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring';

const DIRECTION_BADGE_VARIANT: Record<FxPositionDirection, 'success' | 'warning' | 'outline'> = {
  long: 'success',
  short: 'warning',
  balanced: 'outline',
};

function signedMoney(formatMoney: (value: string, currency: string) => string, value: string, currency: string): string {
  const trimmed = value.trim();
  if (trimmed === '' || isZeroAmount(trimmed) || trimmed.startsWith('-')) {
    return formatMoney(trimmed || '0', currency);
  }
  return `+${formatMoney(trimmed, currency)}`;
}

function impactToneClass(value: string): string {
  const trimmed = value.trim();
  if (trimmed === '' || isZeroAmount(trimmed)) return 'text-subtle-foreground';
  return trimmed.startsWith('-') ? 'text-destructive' : 'text-success';
}

// Per-currency FX exposure summary strip and deterministic +/-2%, +/-5% exchange-rate sensitivity preview (#12741).
function FxExposureAndSensitivity({
  summary,
  bookCurrency,
}: {
  summary: FxPortfolioExposureSummary;
  bookCurrency: string;
}) {
  const t = useTranslations('financeOverview.fx');
  const f = useFormat();
  const money = (value: string, currency = bookCurrency) => f.money(value, currency);

  if (summary.activeRowCount === 0 && summary.excludedRowCount === 0) {
    return null;
  }

  return (
    <div className="mb-4 space-y-4" data-testid="fx-intelligence">
      <div className="rounded-lg border border-border bg-muted/20 p-3" data-testid="fx-exposure-summary">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h3 id="fx-exposure-heading" className="text-xs font-semibold text-foreground">
              {t('exposure.title')}
            </h3>
            <p className="mt-0.5 text-xs text-subtle-foreground">{t('exposure.subtitle', { bookCurrency })}</p>
          </div>
          {summary.currencies.length > 0 && (
            <p className="text-xs font-medium text-foreground tabular-nums" data-testid="fx-exposure-portfolio">
              {summary.excludedRowCount > 0
                ? t('exposure.portfolioTotalWithExcluded', {
                    amount: money(summary.portfolioNetBookCarryingValue),
                    active: String(summary.activeRowCount),
                    excluded: String(summary.excludedRowCount),
                  })
                : t('exposure.portfolioTotal', {
                    amount: money(summary.portfolioNetBookCarryingValue),
                    active: String(summary.activeRowCount),
                  })}
            </p>
          )}
        </div>

        {summary.currencies.length === 0 ? (
          <p className="mt-2 text-xs text-subtle-foreground" data-testid="fx-exposure-all-excluded">
            {t('exposure.allExcluded')}
          </p>
        ) : (
          <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {summary.currencies.map((cur) => {
              const showOtherAssets = !isZeroAmount(cur.otherAssetForeign);
              const showOtherLiabilities = !isZeroAmount(cur.otherLiabilityForeign);
              return (
                <div
                  key={cur.currency}
                  className="rounded-md border border-border bg-background p-2.5"
                  data-testid={`fx-exposure-card-${cur.currency}`}
                  data-direction={cur.direction}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-xs font-semibold text-foreground">{cur.currency}</span>
                    <Badge variant={DIRECTION_BADGE_VARIANT[cur.direction]} data-testid={`fx-exposure-direction-${cur.currency}`}>
                      {t(`exposure.direction.${cur.direction}`)}
                    </Badge>
                  </div>
                  <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-xs">
                    <dt className="text-subtle-foreground">{t('exposure.openAr')}</dt>
                    <dd className="text-right font-sans tabular-nums whitespace-nowrap" data-testid={`fx-exposure-ar-${cur.currency}`}>
                      {money(cur.arForeign, cur.currency)}
                    </dd>
                    <dt className="text-subtle-foreground">{t('exposure.openAp')}</dt>
                    <dd className="text-right font-sans tabular-nums whitespace-nowrap" data-testid={`fx-exposure-ap-${cur.currency}`}>
                      {money(cur.apForeign, cur.currency)}
                    </dd>
                    {showOtherAssets && (
                      <>
                        <dt className="text-subtle-foreground">{t('exposure.otherAssets')}</dt>
                        <dd className="text-right font-sans tabular-nums whitespace-nowrap" data-testid={`fx-exposure-other-asset-${cur.currency}`}>
                          {money(cur.otherAssetForeign, cur.currency)}
                        </dd>
                      </>
                    )}
                    {showOtherLiabilities && (
                      <>
                        <dt className="text-subtle-foreground">{t('exposure.otherLiabilities')}</dt>
                        <dd className="text-right font-sans tabular-nums whitespace-nowrap" data-testid={`fx-exposure-other-liability-${cur.currency}`}>
                          {money(cur.otherLiabilityForeign, cur.currency)}
                        </dd>
                      </>
                    )}
                    <dt className="font-medium text-foreground">{t('exposure.netPosition')}</dt>
                    <dd className="text-right font-sans font-medium tabular-nums whitespace-nowrap" data-testid={`fx-exposure-net-${cur.currency}`}>
                      {signedMoney(money, cur.netForeignPosition, cur.currency)}
                    </dd>
                    <dt className="text-subtle-foreground">{t('exposure.carryingValue', { bookCurrency })}</dt>
                    <dd className="text-right font-sans tabular-nums whitespace-nowrap" data-testid={`fx-exposure-carrying-${cur.currency}`}>
                      {money(cur.netBookCarryingValue)}
                    </dd>
                  </dl>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {summary.currencies.length > 0 && (
        <div className="rounded-lg border border-border p-3" data-testid="fx-sensitivity-section">
          <h3 id="fx-sensitivity-heading" className="text-xs font-semibold text-foreground">
            {t('sensitivity.title')}
          </h3>
          <p className="mt-0.5 text-xs text-subtle-foreground">{t('sensitivity.subtitle', { bookCurrency })}</p>

          {summary.ratedCurrencyCount === 0 ? (
            <p className="mt-2 text-xs text-subtle-foreground" data-testid="fx-sensitivity-needs-rate">
              {t('sensitivity.enterRatesHint')}
            </p>
          ) : (
            <Table
              className="mt-2 min-w-[40rem]"
              container={{ tabIndex: 0, role: 'region', 'aria-labelledby': 'fx-sensitivity-heading' }}
              data-testid="fx-sensitivity-table"
            >
                <TableCaption className="sr-only">{t('sensitivity.tableCaption', { bookCurrency })}</TableCaption>
                <TableHeader>
                  <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
                    <TableHead scope="col" className="py-2 pr-3 pl-0 font-medium text-subtle-foreground">{t('sensitivity.col.currency')}</TableHead>
                    <TableHead scope="col" className="py-2 pr-3 pl-0 text-right font-medium text-subtle-foreground">{t('sensitivity.col.netPosition')}</TableHead>
                    <TableHead scope="col" className="py-2 pr-3 pl-0 text-right font-medium text-subtle-foreground">{t('sensitivity.col.rate')}</TableHead>
                    <TableHead scope="col" className="py-2 pr-3 pl-0 text-right font-medium text-subtle-foreground">{t('sensitivity.col.shockMinus5')}</TableHead>
                    <TableHead scope="col" className="py-2 pr-3 pl-0 text-right font-medium text-subtle-foreground">{t('sensitivity.col.shockMinus2')}</TableHead>
                    <TableHead scope="col" className="py-2 pr-3 pl-0 text-right font-medium text-subtle-foreground">{t('sensitivity.col.shockPlus2')}</TableHead>
                    <TableHead scope="col" className="py-2 px-0 text-right font-medium text-subtle-foreground">{t('sensitivity.col.shockPlus5')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {summary.currencies.map((cur) => (
                    <TableRow key={cur.currency} data-testid={`fx-sensitivity-row-${cur.currency}`}>
                      <TableHead scope="row" className="py-2 pr-3 pl-0 font-mono text-xs font-medium text-foreground">
                        {cur.currency}
                      </TableHead>
                      <TableCell className="py-2 pr-3 pl-0 text-right font-sans tabular-nums whitespace-nowrap">
                        {signedMoney(money, cur.netForeignPosition, cur.currency)}
                      </TableCell>
                      <TableCell className="py-2 pr-3 pl-0 text-right font-sans tabular-nums whitespace-nowrap">
                        {cur.rateReady ? (cur.appliedRate ?? t('sensitivity.mixedRatesCell')) : t('sensitivity.needsRateCell')}
                      </TableCell>
                      {cur.rateReady && cur.shocks ? (
                        <>
                          <TableCell className={`py-2 pr-3 pl-0 text-right font-sans tabular-nums whitespace-nowrap ${impactToneClass(cur.shocks.minus5)}`} data-testid={`fx-shock-m5-${cur.currency}`}>
                            {signedMoney(money, cur.shocks.minus5, bookCurrency)}
                          </TableCell>
                          <TableCell className={`py-2 pr-3 pl-0 text-right font-sans tabular-nums whitespace-nowrap ${impactToneClass(cur.shocks.minus2)}`} data-testid={`fx-shock-m2-${cur.currency}`}>
                            {signedMoney(money, cur.shocks.minus2, bookCurrency)}
                          </TableCell>
                          <TableCell className={`py-2 pr-3 pl-0 text-right font-sans tabular-nums whitespace-nowrap ${impactToneClass(cur.shocks.plus2)}`} data-testid={`fx-shock-p2-${cur.currency}`}>
                            {signedMoney(money, cur.shocks.plus2, bookCurrency)}
                          </TableCell>
                          <TableCell className={`py-2 px-0 text-right font-sans tabular-nums whitespace-nowrap ${impactToneClass(cur.shocks.plus5)}`} data-testid={`fx-shock-p5-${cur.currency}`}>
                            {signedMoney(money, cur.shocks.plus5, bookCurrency)}
                          </TableCell>
                        </>
                      ) : (
                        <>
                          <TableCell className="py-2 pr-3 pl-0 text-right text-xs text-subtle-foreground">{t('sensitivity.needsRateCell')}</TableCell>
                          <TableCell className="py-2 pr-3 pl-0 text-right text-xs text-subtle-foreground">{t('sensitivity.needsRateCell')}</TableCell>
                          <TableCell className="py-2 pr-3 pl-0 text-right text-xs text-subtle-foreground">{t('sensitivity.needsRateCell')}</TableCell>
                          <TableCell className="py-2 px-0 text-right text-xs text-subtle-foreground">{t('sensitivity.needsRateCell')}</TableCell>
                        </>
                      )}
                    </TableRow>
                  ))}
                  {summary.portfolioShocks && (
                    <TableRow className="border-t font-medium hover:bg-transparent" data-testid="fx-sensitivity-portfolio-row">
                      <TableHead scope="row" className="py-2 pr-3 pl-0 text-xs font-semibold text-foreground">
                        {t('sensitivity.portfolioTotal')}
                      </TableHead>
                      <TableCell className="py-2 pr-3 pl-0 text-right text-xs text-subtle-foreground" />
                      <TableCell className="py-2 pr-3 pl-0 text-right text-xs text-subtle-foreground" />
                      <TableCell className={`py-2 pr-3 pl-0 text-right font-sans tabular-nums whitespace-nowrap ${impactToneClass(summary.portfolioShocks.minus5)}`} data-testid="fx-shock-m5-portfolio">
                        {signedMoney(money, summary.portfolioShocks.minus5, bookCurrency)}
                      </TableCell>
                      <TableCell className={`py-2 pr-3 pl-0 text-right font-sans tabular-nums whitespace-nowrap ${impactToneClass(summary.portfolioShocks.minus2)}`} data-testid="fx-shock-m2-portfolio">
                        {signedMoney(money, summary.portfolioShocks.minus2, bookCurrency)}
                      </TableCell>
                      <TableCell className={`py-2 pr-3 pl-0 text-right font-sans tabular-nums whitespace-nowrap ${impactToneClass(summary.portfolioShocks.plus2)}`} data-testid="fx-shock-p2-portfolio">
                        {signedMoney(money, summary.portfolioShocks.plus2, bookCurrency)}
                      </TableCell>
                      <TableCell className={`py-2 px-0 text-right font-sans tabular-nums whitespace-nowrap ${impactToneClass(summary.portfolioShocks.plus5)}`} data-testid="fx-shock-p5-portfolio">
                        {signedMoney(money, summary.portfolioShocks.plus5, bookCurrency)}
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
          )}

          {summary.missingRateCurrencies.length > 0 && summary.ratedCurrencyCount > 0 && (
            <p className="mt-2 text-xs text-subtle-foreground" data-testid="fx-sensitivity-partial-note">
              {t('sensitivity.partialNote', { currencies: summary.missingRateCurrencies.join(', ') })}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

// The worksheet of a read: the rule and where the difference goes, the rows, the totals and what the rule leaves out.
function FxRevaluationTable({
  data,
  bookCurrency,
  summary,
  excluded,
  onToggle,
}: {
  data: FxRevaluation;
  bookCurrency: string;
  summary: FxPortfolioExposureSummary;
  excluded: ReadonlySet<string>;
  onToggle: (documentId: string) => void;
}) {
  const t = useTranslations('financeOverview.fx');
  const f = useFormat();
  const money = (value: string) => f.money(value, bookCurrency);
  const outcome = (r: FxRevaluationRow) => (r.excluded ? t('excludedBadge') : t(`outcome.${r.outcome}`));
  return (
    <div data-testid="fx-table">
      <Alert role="note" className="mb-3" data-testid="fx-rule">
        <AlertDescription>
          {t(data.regime === 'tt99' ? 'ruleTt99' : isInternationalRegime(data.regime) ? 'ruleIntl' : 'ruleTt133')}{' '}
          {t(data.destination === 'tt99_direct' ? 'destTt99' : data.destination === 'intl_direct' ? 'destIntl' : 'destTt133')}
        </AlertDescription>
      </Alert>
      <p className="mb-3 text-xs text-subtle-foreground" data-testid="fx-as-at-note">{t('asAtNote')}</p>
      {data.truncated && (
        <Alert role="note" className="mb-3" data-testid="fx-truncated">
          <AlertDescription>{t('truncated')}</AlertDescription>
        </Alert>
      )}
      <FxExposureAndSensitivity summary={summary} bookCurrency={bookCurrency} />
      {data.rows.length === 0 ? (
        <p className="py-3 text-sm text-subtle-foreground" data-testid="fx-empty">{t('empty')}</p>
      ) : (
        <Table className="min-w-[44rem] [&_td]:whitespace-normal">
          <TableCaption className="sr-only">{t('tableCaption')}</TableCaption>
          <TableHeader>
            <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
              <TableHead scope="col" className="py-2 pr-3 pl-0 font-medium text-subtle-foreground">{t('col.item')}</TableHead>
              <TableHead scope="col" className="py-2 pr-3 pl-0 font-medium text-subtle-foreground">{t('col.account')}</TableHead>
              <TableHead scope="col" className="py-2 pr-3 pl-0 text-right font-medium text-subtle-foreground">{t('col.foreign')}</TableHead>
              <TableHead scope="col" className="py-2 pr-3 pl-0 text-right font-medium text-subtle-foreground">{t('col.book', { bookCurrency })}</TableHead>
              <TableHead scope="col" className="py-2 pr-3 pl-0 text-right font-medium text-subtle-foreground">{t('col.revalued', { bookCurrency })}</TableHead>
              <TableHead scope="col" className="py-2 pr-3 pl-0 text-right font-medium text-subtle-foreground">{t('col.difference', { bookCurrency })}</TableHead>
              <TableHead scope="col" className="py-2 px-0 font-medium text-subtle-foreground">{t('col.outcome')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.rows.map((r, index) => (
              <TableRow key={`${r.documentId ?? 'typed'}-${index}`} className={r.excluded ? 'text-subtle-foreground' : undefined} data-testid="fx-row" data-outcome={r.excluded ? 'excluded' : r.outcome}>
                <TableCell className="py-2 pr-3 pl-0">
                  {r.label}
                  {r.documentId && (
                    <span className="mt-1 flex items-center gap-2 text-xs">
                      <Checkbox id={`fx-ex-${r.documentId}`} aria-label={`${t('leaveOut')}: ${r.label}`} checked={excluded.has(r.documentId)} onCheckedChange={() => onToggle(r.documentId as string)} />
                      <Label htmlFor={`fx-ex-${r.documentId}`} className="text-xs">{t('leaveOut')}</Label>
                    </span>
                  )}
                </TableCell>
                <TableCell className="py-2 pr-3 pl-0 font-mono">{r.account}</TableCell>
                <TableCell className="py-2 pr-3 pl-0 text-right font-sans tabular-nums whitespace-nowrap">{r.foreignBalance} {r.currency}</TableCell>
                <TableCell className="py-2 pr-3 pl-0 text-right font-sans tabular-nums whitespace-nowrap">{money(r.bookVnd)}</TableCell>
                <TableCell className="py-2 pr-3 pl-0 text-right font-sans tabular-nums whitespace-nowrap">{r.revaluedVnd === null ? '' : money(r.revaluedVnd)}</TableCell>
                <TableCell className="py-2 pr-3 pl-0 text-right font-sans tabular-nums whitespace-nowrap">{r.difference === null ? '' : money(r.difference)}</TableCell>
                <TableCell className="py-2 px-0">{outcome(r)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {data.needsRate > 0 && <p className="mt-2 text-sm" data-testid="fx-needs-rate">{t('needsRate', { count: data.needsRate })}</p>}
      <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 text-sm" data-testid="fx-totals">
        <dt className="text-subtle-foreground">{t('gain')}</dt>
        <dd className="text-right font-sans tabular-nums whitespace-nowrap" data-testid="fx-gain">{money(data.totals.gain)}</dd>
        <dt className="text-subtle-foreground">{t('loss')}</dt>
        <dd className="text-right font-sans tabular-nums whitespace-nowrap" data-testid="fx-loss">{money(data.totals.loss)}</dd>
        <dt className="font-medium">{t('net')}</dt>
        <dd className="text-right font-sans font-medium tabular-nums whitespace-nowrap" data-testid="fx-net">{money(data.totals.net)}</dd>
      </dl>
      {data.byCurrency.length > 1 && (
        <ul className="mt-2 text-xs text-subtle-foreground" data-testid="fx-by-currency">
          {data.byCurrency.map((c) => (
            <li key={c.currency}>{t('byCurrency', { currency: c.currency, gain: money(c.gain), loss: money(c.loss), net: money(c.net) })}</li>
          ))}
        </ul>
      )}
      <div className="mt-3 text-xs text-subtle-foreground" data-testid="fx-not-revalued">
        <p className="font-medium">{t('notRevaluedTitle')}</p>
        <ul className="list-disc pl-5">
          {data.notRevalued.map((key) => (
            <li key={key}>{t(`notRevalued.${key}`)}</li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function RowEditor({ index, row, bookCurrency, bad, onChange, onRemove }: { index: number; row: FxRowDraft; bookCurrency: string; bad: boolean; onChange: (row: FxRowDraft) => void; onRemove: () => void }) {
  const t = useTranslations('financeOverview.fx');
  const id = `fx-row-${index}`;
  const currencies = fxCurrenciesFor(bookCurrency);
  return (
    <div className="flex flex-wrap items-end gap-2" data-testid="fx-typed-row">
      <div>
        <Label htmlFor={`${id}-account`} className="text-xs">{t('typed.account')}</Label>
        <Input id={`${id}-account`} className={`${FIELD} w-24`} inputMode="numeric" autoComplete="off" value={row.account} aria-invalid={bad} onChange={(e) => onChange({ ...row, account: e.target.value })} />
      </div>
      <div>
        <Label htmlFor={`${id}-currency`} className="text-xs">{t('typed.currency')}</Label>
        <NativeSelect id={`${id}-currency`} className={`${FIELD} w-24 pointer-coarse:[&_select]:min-h-11`} value={row.currency} onChange={(e) => onChange({ ...row, currency: e.target.value })}>
          {currencies.map((c) => (
            <NativeSelectOption key={c} value={c}>{c}</NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      <div>
        <Label htmlFor={`${id}-foreign`} className="text-xs">{t('typed.foreign')}</Label>
        <Input id={`${id}-foreign`} className={`${FIELD} w-36`} inputMode="decimal" autoComplete="off" value={row.foreign} aria-invalid={bad} onChange={(e) => onChange({ ...row, foreign: e.target.value })} />
      </div>
      <div>
        <Label htmlFor={`${id}-book`} className="text-xs">{t('typed.book', { bookCurrency })}</Label>
        <Input id={`${id}-book`} className={`${FIELD} w-40`} inputMode="decimal" autoComplete="off" value={row.book} aria-invalid={bad} onChange={(e) => onChange({ ...row, book: e.target.value })} />
      </div>
      <div>
        <Label htmlFor={`${id}-label`} className="text-xs">{t('typed.label')}</Label>
        <Input id={`${id}-label`} className={`${FIELD} w-44`} autoComplete="off" maxLength={200} value={row.label} onChange={(e) => onChange({ ...row, label: e.target.value })} />
      </div>
      <Button type="button" variant="outline" className={ACTION_BUTTON} onClick={onRemove}>
        {t('typed.remove')}
      </Button>
    </div>
  );
}

interface FxAskedState {
  asOf: string;
  bankName?: string;
  rates: Array<{ currency: string; rate: string }>;
  items: ReturnType<typeof fxItemsOf>['items'];
  excludedDocumentIds: string[];
}

export function FxRevaluationCard({
  slug,
  legalEntityId,
  ready,
  today = new Date(),
  fiscalYearEndMonth,
}: {
  slug: string;
  legalEntityId?: string | undefined;
  ready: boolean;
  today?: Date;
  fiscalYearEndMonth?: number | undefined;
}) {
  const t = useTranslations('financeOverview.fx');
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  // User-edited reporting date override; null follows the resolved entity fiscal-year-end default date automatically.
  const [customAsOf, setCustomAsOf] = useState<string | null>(null);
  const [bank, setBank] = useState('');
  const [rateTexts, setRateTexts] = useState<Record<string, string>>({});
  const [drafts, setDrafts] = useState<FxRowDraft[]>([]);
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
  // The pre-filled general journal voucher panel opened from the worksheet (#6934); nothing is posted until approved in the Inbox.
  const [voucherOpen, setVoucherOpen] = useState<{ seq: number; copy: JournalCopy } | null>(null);
  // Last user-submitted request; null uses the resolved entity fiscal-year-end default date until the user presses Work out or toggles exclusions.
  const [askedOverride, setAskedOverride] = useState<FxAskedState | null>(null);
  const [exportedCsv, setExportedCsv] = useState<{ rows: number; seq: number } | null>(null);

  // Another tenant or legal entity starts from empty: what was typed for one scope (date, rates, rows, exclusions, export status) never rides to the next.
  // Reset during render so the first paint of the new scope is already clean.
  const [seenScope, setSeenScope] = useState(() => ({ slug, legalEntityId }));
  if (seenScope.slug !== slug || seenScope.legalEntityId !== legalEntityId) {
    setSeenScope({ slug, legalEntityId });
    setCustomAsOf(null);
    setBank('');
    setRateTexts({});
    setDrafts([]);
    setExcluded(new Set());
    setVoucherOpen(null);
    setAskedOverride(null);
    setExportedCsv(null);
  }

  const org = useQuery(orpc.org.get.queryOptions());
  // Fail-closed org slug guard: never leak a previous org's book currency, FYE, role, worksheet, CSV export, or draft voucher across a tenant switch.
  const orgMatchesSlug = org.data?.slug === slug;
  const orgMismatch = org.data?.slug !== undefined && org.data.slug !== slug;
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);

  const booksEffective = useQuery({
    ...orpc.booksRegime.effective.queryOptions({
      input: legalEntityId ? { legalEntityId } : {},
    }),
    enabled: ready && orgMatchesSlug && isGlobalOrg,
    retry: false,
  });
  const taxProfile = useQuery({
    ...orpc.org.taxProfile.queryOptions(),
    enabled: orgMatchesSlug,
    retry: false,
  });

  const resolvedFyEndMonth = resolveFiscalYearEndMonth({
    orgMatchesSlug,
    explicit: fiscalYearEndMonth,
    booksEffectiveMonth: isGlobalOrg ? booksEffective.data?.fiscalYearEndMonth : undefined,
    taxProfileMonth: orgMatchesSlug ? taxProfile.data?.fiscalYearEndMonth : undefined,
    regime: isGlobalOrg ? booksEffective.data?.regime : undefined,
  });
  const hasBooksFy = isGlobalOrg && booksEffective.data !== undefined;
  const hasTaxFy = orgMatchesSlug && taxProfile.data !== undefined;
  // Wait for FYE metadata to settle before sending an automatic default-date FX read so non-December Global entities never fire a stale Dec 31 request or diverge mid-session.
  const fySettled =
    fiscalYearEndMonth !== undefined ||
    (isGlobalOrg ? hasBooksFy || (!booksEffective.isPending && hasTaxFy) : hasTaxFy);
  const fyFailed =
    orgMatchesSlug &&
    fiscalYearEndMonth === undefined &&
    customAsOf === null &&
    askedOverride === null &&
    (isGlobalOrg ? booksEffective.isError && !hasBooksFy && taxProfile.isError && !hasTaxFy : taxProfile.isError && !hasTaxFy);
  // Keep automatic reads gated strictly on fySettled or a submitted askedOverride; typing a manual date or acknowledging a failed FYE lookup unlocks Work out without triggering a premature Dec 31 read.
  const readReady = fySettled || askedOverride !== null;
  const canSubmit = fySettled || fyFailed || customAsOf !== null || askedOverride !== null;

  const defaultDate = defaultFxDate(today, resolvedFyEndMonth);
  const asOf = customAsOf ?? defaultDate;
  const asked: FxAskedState = askedOverride ?? {
    asOf: defaultDate,
    rates: [],
    items: [],
    excludedDocumentIds: [],
  };

  const bookCurrency = (orgMatchesSlug && org.data?.baseCurrency ? org.data.baseCurrency : undefined) ?? orgCurrency;
  const normalizedCurrency = bookCurrency.trim().toUpperCase() || 'VND';
  const { rates, invalid: badRates } = fxRatesOf(rateTexts);
  const { items, invalid: badRows } = fxItemsOf(drafts, bookCurrency);
  const dateOk = /^\d{4}-\d{2}-\d{2}$/.test(asOf);
  const inputsValid = dateOk && badRates.length === 0 && badRows.length === 0;
  const canAsk = orgMatchesSlug && inputsValid && canSubmit;
  const input = { ...asked, ...(legalEntityId ? { legalEntityId } : {}) };
  const read = useQuery({
    ...orpc.financeFxRevaluation.get.queryOptions({ input }),
    enabled: ready && orgMatchesSlug && readReady,
    retry: false,
  });
  const scopedData = orgMismatch ? undefined : read.data;
  const entryDate = scopedData?.asOf ?? asked.asOf;
  const journal = useQuery({
    ...orpc.journal.list.queryOptions({ input: { from: entryDate, to: entryDate, ...(legalEntityId ? { legalEntityId } : {}) } }),
    enabled: ready && orgMatchesSlug && Boolean(scopedData),
    retry: false,
  });
  const canPropose = orgMatchesSlug && canEnterVoucher(org.data?.role);
  const posted = scopedData && journal.data ? postedFxRevaluation(journal.data, scopedData.asOf) : null;
  const voucherResult =
    scopedData && !orgMismatch ? fxRevaluationVoucher(scopedData, { body: t('voucher.description'), bookCurrency }) : null;

  const exposureSummary = useMemo(
    () => (scopedData ? computeFxExposureSummary(scopedData, bookCurrency) : null),
    [scopedData, bookCurrency],
  );

  const blockMessage = (block: FxVoucherBlock): string => {
    if (block === 'not_whole') {
      if (normalizedCurrency === 'VND') return t('voucher.blocks.not_whole');
      const decimals = fxMinorUnits(normalizedCurrency);
      return decimals === 0
        ? t('voucher.blocks.not_whole_zero_currency', { currency: normalizedCurrency })
        : t('voucher.blocks.not_whole_currency', { currency: normalizedCurrency, decimals: String(decimals) });
    }
    if (block === 'party_missing' && scopedData && isInternationalRegime(scopedData.regime)) {
      return t('voucher.blocks.party_missing_intl');
    }
    return t(`voucher.blocks.${block}`);
  };

  const ask = () => {
    if (!orgMatchesSlug || !canSubmit) return;
    setCustomAsOf(asOf);
    setVoucherOpen(null);
    setExportedCsv(null);
    setAskedOverride({
      asOf,
      ...(bank.trim() !== '' ? { bankName: bank.trim() } : {}),
      rates,
      items,
      excludedDocumentIds: [...excluded],
    });
  };

  const handleExportCsv = () => {
    if (!orgMatchesSlug || !scopedData || !exposureSummary || scopedData.rows.length === 0) return;
    const csv = buildFxRevaluationCsv(scopedData, {
      bookCurrency,
      summary: exposureSummary,
      labels: {
        sections: {
          exposureSummary: t('csv.sections.exposureSummary'),
          lineDetails: t('csv.sections.lineDetails'),
        },
        summaryHeaders: {
          asOf: t('csv.summaryHeaders.asOf'),
          bookCurrency: t('csv.summaryHeaders.bookCurrency'),
          currency: t('csv.summaryHeaders.currency'),
          openAr: t('csv.summaryHeaders.openAr'),
          openAp: t('csv.summaryHeaders.openAp'),
          otherAssets: t('csv.summaryHeaders.otherAssets'),
          otherLiabilities: t('csv.summaryHeaders.otherLiabilities'),
          netPosition: t('csv.summaryHeaders.netPosition'),
          direction: t('csv.summaryHeaders.direction'),
          carryingValue: t('csv.summaryHeaders.carryingValue'),
          closingRate: t('csv.summaryHeaders.closingRate'),
          unrealizedNet: t('csv.summaryHeaders.unrealizedNet'),
          shockMinus5: t('csv.summaryHeaders.shockMinus5'),
          shockMinus2: t('csv.summaryHeaders.shockMinus2'),
          shockPlus2: t('csv.summaryHeaders.shockPlus2'),
          shockPlus5: t('csv.summaryHeaders.shockPlus5'),
        },
        detailHeaders: {
          asOf: t('csv.detailHeaders.asOf'),
          bank: t('csv.detailHeaders.bank'),
          regime: t('csv.detailHeaders.regime'),
          source: t('csv.detailHeaders.source'),
          side: t('csv.detailHeaders.side'),
          account: t('csv.detailHeaders.account'),
          item: t('csv.detailHeaders.item'),
          currency: t('csv.detailHeaders.currency'),
          foreignBalance: t('csv.detailHeaders.foreignBalance'),
          bookValue: t('csv.detailHeaders.bookValue'),
          closingRate: t('csv.detailHeaders.closingRate'),
          revaluedValue: t('csv.detailHeaders.revaluedValue'),
          difference: t('csv.detailHeaders.difference'),
          outcome: t('csv.detailHeaders.outcome'),
          excluded: t('csv.detailHeaders.excluded'),
        },
        portfolioTotalLabel: t('sensitivity.portfolioTotal'),
        needsRateLabel: t('sensitivity.needsRateCell'),
        mixedRatesLabel: t('sensitivity.mixedRatesCell'),
        worksheetBadge: t('badge'),
        provisionalNotice: t('provisional'),
        truncatedNotice: t('truncated'),
        partialSensitivityNote: (currencies) => t('sensitivity.partialNote', { currencies: currencies.join(', ') }),
        directionLabel: (dir) => t(`exposure.direction.${dir}`),
        regimeLabel: (regime) => t(`csv.regime.${regime}`),
        sourceLabel: (source) => t(`csv.source.${source}`),
        sideLabel: (side) => t(`csv.side.${side}`),
        outcomeLabel: (row) => (row.excluded ? t('excludedBadge') : t(`outcome.${row.outcome}`)),
        booleanLabel: (flag) => (flag ? t('csv.boolean.yes') : t('csv.boolean.no')),
      },
    });
    const filename = fxRevaluationCsvFilename({
      orgSlug: slug,
      asOf: scopedData.asOf,
      partial: scopedData.truncated,
    });
    if (downloadFxRevaluationCsv(filename, csv)) {
      setExportedCsv((prev) => ({ rows: scopedData.rows.length, seq: (prev?.seq ?? 0) + 1 }));
    }
  };

  const csvDisabled = !orgMatchesSlug || !scopedData || scopedData.rows.length === 0;
  const isTruncated = Boolean(scopedData?.truncated);
  const csvButtonLabel = isTruncated ? t('csv.exportPartialButton') : t('csv.exportButton');
  const csvButtonAria = isTruncated
    ? t('csv.exportPartialButtonAria', {
        rows: String(scopedData?.rows.length ?? 0),
        currencies: String(exposureSummary?.currencies.length ?? 0),
      })
    : t('csv.exportButtonAria', {
        rows: String(scopedData?.rows.length ?? 0),
        currencies: String(exposureSummary?.currencies.length ?? 0),
      });

  return (
    <section aria-labelledby="overview-fx" className="mt-8" data-testid="fx-revaluation">
      <Card className="p-4">
        <p className="sr-only" role="status" aria-live="polite" data-testid="fx-live-status">
          {orgMatchesSlug && exportedCsv !== null ? (
            <span key={exportedCsv.seq}>{t('csv.exportedStatus', { rows: String(exportedCsv.rows) })}</span>
          ) : (
            ''
          )}
        </p>
        <div className="flex items-center gap-1.5">
          <h2 id="overview-fx" className="text-sm font-semibold">{t('title')}</h2>
          <InfoPopover label={t('title')} side="bottom" align="start">
            {t('subtitleInfo')}
          </InfoPopover>
        </div>
        <p className="mt-1 text-xs text-subtle-foreground">{t('subtitle')}</p>
        <p className="mt-2 flex flex-wrap items-center gap-2 text-xs">
          <span className="rounded border px-1.5 py-0.5 font-semibold text-foreground" data-testid="fx-badge">{t('badge')}</span>
          <span className="text-subtle-foreground" data-testid="fx-provisional">{t('provisional')}</span>
        </p>
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <div>
            <Label htmlFor="fx-date" className="text-xs">{t('date')}</Label>
            <DateInput id="fx-date" className="w-44" inputClassName={FIELD} value={asOf} aria-invalid={!dateOk} onChange={setCustomAsOf} />
          </div>
          <div>
            <Label htmlFor="fx-bank" className="text-xs">{t('bank')}</Label>
            <Input id="fx-bank" className={`${FIELD} w-56`} autoComplete="off" maxLength={200} value={bank} aria-describedby="fx-bank-hint" onChange={(e) => setBank(e.target.value)} />
          </div>
          {(scopedData?.currencies ?? []).map((c) => (
            <div key={c.currency}>
              <Label htmlFor={`fx-rate-${c.currency}`} className="text-xs">{t('rateFor', { currency: c.currency, bookCurrency })}</Label>
              <Input
                id={`fx-rate-${c.currency}`}
                className={`${FIELD} w-40`}
                inputMode="decimal"
                autoComplete="off"
                value={rateTexts[c.currency] ?? c.rate ?? ''}
                aria-invalid={badRates.includes(c.currency)}
                onChange={(e) => setRateTexts({ ...rateTexts, [c.currency]: e.target.value })}
              />
            </div>
          ))}
        </div>
        <p id="fx-bank-hint" className="mt-1 text-xs text-subtle-foreground">{t('rateHint', { bookCurrency })}</p>
        {fyFailed && (
          <Alert role="alert" className="mt-2" data-testid="fx-fye-error">
            <AlertDescription>{t('exposure.fyeLoadError')}</AlertDescription>
          </Alert>
        )}
        <div className="mt-3 space-y-2" data-testid="fx-typed">
          <p className="text-xs font-medium">{t('typed.title')}</p>
          <p className="text-xs text-subtle-foreground">{t(scopedData && isInternationalRegime(scopedData.regime) ? 'typed.hintIntl' : 'typed.hint', { bookCurrency })}</p>
          {drafts.map((row, index) => (
            <RowEditor key={row.id} index={index} row={row} bookCurrency={bookCurrency} bad={badRows.includes(index)} onChange={(next) => setDrafts(drafts.map((d, i) => (i === index ? next : d)))} onRemove={() => setDrafts(drafts.filter((_, i) => i !== index))} />
          ))}
          <Button type="button" variant="outline" className={ACTION_BUTTON} onClick={() => setDrafts([...drafts, emptyFxRow(bookCurrency)])}>
            {t('typed.add')}
          </Button>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <Button type="button" className={ACTION_BUTTON} disabled={!canAsk || read.isFetching} onClick={() => ask()} data-testid="fx-work-out">
            {t('workOut')}
          </Button>
          {scopedData && (
            <Button
              type="button"
              variant="outline"
              className={ACTION_BUTTON}
              disabled={csvDisabled}
              aria-label={csvButtonAria}
              onClick={handleExportCsv}
              data-testid="fx-export-csv"
            >
              {csvButtonLabel}
            </Button>
          )}
          {!inputsValid && <span className="text-xs text-destructive" role="alert">{t('invalidInput')}</span>}
        </div>
        {read.isError && !orgMismatch && <ErrorText>{errorMessage(read.error)}</ErrorText>}
        {scopedData && exposureSummary && (
          <div className="mt-4">
            <FxRevaluationTable
              data={scopedData}
              bookCurrency={bookCurrency}
              summary={exposureSummary}
              excluded={excluded}
              onToggle={(id) => {
                if (!orgMatchesSlug || !readReady) return;
                const next = new Set(excluded);
                if (next.has(id)) next.delete(id);
                else next.add(id);
                setExcluded(next);
                setCustomAsOf((prev) => prev ?? asked.asOf);
                setVoucherOpen(null);
                setExportedCsv(null);
                // Only the list of invoices left out changes: the rest of the last ask stays, so a half-typed row or rate is neither sent nor lost.
                setAskedOverride({ ...asked, excludedDocumentIds: [...next] });
              }}
            />
            <div className="mt-4 space-y-2 border-t pt-4" data-testid="fx-voucher-section">
              {posted ? (
                <Alert role="status" data-testid="fx-posted">
                  <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      {posted.voucher?.code
                        ? t('voucher.postedWithCode', { code: posted.voucher.code, date: f.date(scopedData.asOf) })
                        : t('voucher.posted', { date: f.date(scopedData.asOf) })}
                    </span>
                    <Link
                      to="/$slug/journal"
                      params={{ slug }}
                      search={{ from: posted.entryDate, to: posted.entryDate }}
                      hash={`entry-${posted.id}`}
                      className={`${buttonVariants({ variant: 'outline', size: 'sm' })} ${ACTION_BUTTON}`}
                      data-testid="fx-posted-link"
                    >
                      {t('voucher.openEntry')}
                    </Link>
                  </AlertDescription>
                </Alert>
              ) : canPropose && voucherResult ? (
                <div className="flex flex-wrap items-center gap-3" data-testid="fx-voucher-action">
                  <Button
                    type="button"
                    className={ACTION_BUTTON}
                    disabled={!voucherResult.ok}
                    aria-describedby={voucherResult.ok ? undefined : 'fx-voucher-block'}
                    onClick={() => {
                      if (!voucherResult.ok || !orgMatchesSlug || !readReady) return;
                      setVoucherOpen((prev) => ({ seq: (prev?.seq ?? 0) + 1, copy: fxVoucherToJournalCopy(voucherResult.voucher, t('voucher.note')) }));
                    }}
                    data-testid="fx-propose-button"
                  >
                    {t('voucher.button')}
                  </Button>
                  {!voucherResult.ok && (
                    <p id="fx-voucher-block" className="text-xs text-subtle-foreground" data-testid="fx-voucher-block" data-block={voucherResult.block}>
                      {blockMessage(voucherResult.block)}
                    </p>
                  )}
                </div>
              ) : null}
              <p className="text-xs text-subtle-foreground" data-testid="fx-inbox-disclosure">
                {t('voucher.inboxNote')}
              </p>
              <p className="text-xs text-subtle-foreground" data-testid="fx-reversal-disclosure">
                {t('voucher.reversalNote')}
              </p>
            </div>
          </div>
        )}
      </Card>
      {voucherOpen && scopedData && !orgMismatch && (
        <JournalVoucherFormPanel
          key={`fx-${slug}-${scopedData.asOf}-${scopedData.legalEntityId}-${voucherOpen.seq}`}
          slug={slug}
          copyFrom={voucherOpen.copy}
          onClose={() => setVoucherOpen(null)}
        />
      )}
    </section>
  );
}
