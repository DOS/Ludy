// SPDX-License-Identifier: AGPL-3.0-only
// Public Finance online balance-confirmation page (#9889, Wave 5B-2): /-/balance-confirm#<token>.
// Lets external customers and suppliers view their frozen 131/331 balance statement, print A4,
// and submit a single Confirm or Dispute response without logging in. Token stays strictly in
// the URL hash fragment and is never sent in query strings.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { BalanceConfirmationPublicRespondBody, BalanceConfirmationPublicView } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText, Logo, ScreenTitle, Spinner } from '../components/ui.tsx';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import {
  addNoindexMeta,
  applyClaimedBalanceSide,
  balanceConfirmTokenOfHash,
  defaultClaimedBalanceSide,
  isValidClaimedDecimal,
  loadBalanceConfirmPublicView,
  submitBalanceConfirmResponse,
  subscribeToHash,
  type BalanceClaimSide,
} from '../lib/balance-confirm-link.ts';
import { readDecimal } from '../lib/decimal-input.ts';
import { ApiError } from '../lib/errors.ts';
import { balanceSide } from '../lib/ledger.ts';

export type BalanceConfirmViewState =
  | { kind: 'loading' }
  | { kind: 'ok'; view: BalanceConfirmationPublicView }
  | { kind: 'invalid' }
  | { kind: 'rateLimited' }
  | { kind: 'error' };

export function balanceConfirmViewOf(
  token: string | null,
  query: { isLoading: boolean; isFetching?: boolean; error: unknown; data: BalanceConfirmationPublicView | null | undefined },
): BalanceConfirmViewState {
  if (token === null) return { kind: 'invalid' };
  if (query.data) return { kind: 'ok', view: query.data };
  if (query.isLoading || query.isFetching) return { kind: 'loading' };
  if (query.error) {
    return query.error instanceof ApiError && query.error.status === 429
      ? { kind: 'rateLimited' }
      : { kind: 'error' };
  }
  return query.data === null ? { kind: 'invalid' } : { kind: 'loading' };
}

function SignedBalanceText({ value, currency }: { value: string; currency: string }) {
  const tBal = useTranslations('balanceConfirmation');
  const f = useFormat();
  const { side, amount } = balanceSide(value);
  if (side === null) return <>{f.money('0', currency)}</>;
  return (
    <>
      {side === 'debit'
        ? tBal('balanceDebit', { amount: f.money(amount, currency) })
        : tBal('balanceCredit', { amount: f.money(amount, currency) })}
    </>
  );
}

export interface BalanceConfirmFormValues {
  decision: 'confirmed' | 'disputed';
  responderName: string;
  disputeNote: string;
  claimedAmountInput: string;
  claimedSide: BalanceClaimSide;
}

export type BalanceConfirmInvalidField = 'responderName' | 'claimedAmount' | 'disputeNote';

// Orgless public view DTO (zBalanceConfirmationPublicView) currently carries currency without localizationPack
// (zero-migration / zero-protected-path scope for #12343). Because VN pack enforces VND (org-locale.ts),
// non-VND currency is strictly a Global pack org; Global+VND public links can be driven explicitly once
// balance_confirmation_public_view exposes localizationPack in a dedicated migration.
export function isGlobalPublicBalanceConfirmation(
  view: Pick<BalanceConfirmationPublicView, 'currency'>,
): boolean {
  return view.currency.trim().toUpperCase() !== 'VND';
}

export function BalanceConfirmView({
  state,
  submitting,
  submitError,
  submitSuccess,
  invalidField,
  initialDecision = 'confirmed',
  isGlobalPack,
  onClearInvalidField,
  onRetry,
  onSubmitResponse,
}: {
  state: BalanceConfirmViewState;
  submitting?: boolean | undefined;
  submitError?: string | null | undefined;
  submitSuccess?: string | null | undefined;
  invalidField?: BalanceConfirmInvalidField | null | undefined;
  initialDecision?: 'confirmed' | 'disputed' | undefined;
  isGlobalPack?: boolean | undefined;
  onClearInvalidField?: (() => void) | undefined;
  onRetry?: (() => void) | undefined;
  onSubmitResponse?: ((values: BalanceConfirmFormValues) => void) | undefined;
}) {
  const t = useTranslations('balanceConfirmPage');
  const tBal = useTranslations('balanceConfirmation');
  const f = useFormat();
  const responderNameId = useId();
  const claimedAmountId = useId();
  const claimedAmountHintId = useId();
  const disputeNoteId = useId();

  const [decision, setDecision] = useState<'confirmed' | 'disputed'>(initialDecision);
  const [responderName, setResponderName] = useState('');
  const [claimedAmountInput, setClaimedAmountInput] = useState('');
  const [claimedSideOverride, setClaimedSideOverride] = useState<BalanceClaimSide | null>(null);
  const [disputeNote, setDisputeNote] = useState('');

  const errorBannerRef = useRef<HTMLDivElement | null>(null);
  const successBannerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (submitError && errorBannerRef.current) {
      errorBannerRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      errorBannerRef.current.focus?.({ preventScroll: true });
    }
  }, [submitError]);

  useEffect(() => {
    if (submitSuccess && successBannerRef.current) {
      successBannerRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      successBannerRef.current.focus?.({ preventScroll: true });
    }
  }, [submitSuccess]);

  const data = state.kind === 'ok' ? state.view : null;
  const isGlobal = isGlobalPack ?? (data !== null && isGlobalPublicBalanceConfirmation(data));
  const claimedSide: BalanceClaimSide =
    claimedSideOverride ?? (data ? defaultClaimedBalanceSide(data.direction) : 'debit');
  const alreadyResponded = Boolean(
    data && (data.status === 'confirmed' || data.status === 'disputed' || data.respondedAt !== null),
  );

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (submitting || alreadyResponded || !onSubmitResponse) return;
    onSubmitResponse({
      decision,
      responderName,
      disputeNote,
      claimedAmountInput,
      claimedSide,
    });
  };

  return (
    <main
      className="mx-auto max-w-3xl space-y-6 px-4 py-6 print:max-w-none print:space-y-4 print:p-0"
      data-testid="balance-confirm-page"
    >
      <ScreenTitle name={data ? t('pageTitleWithOrg', { org: data.orgName }) : t('heading')} />

      {!data && (
        <h1 className="break-words text-xl font-semibold text-foreground">{t('heading')}</h1>
      )}

      {state.kind === 'loading' && (
        <div role="status" aria-live="polite">
          <Spinner />
        </div>
      )}

      {state.kind === 'invalid' && (
        <div
          className="accounting-panel-reveal space-y-1 rounded-md border border-border bg-card p-6 text-sm text-muted-foreground"
          role="alert"
          data-testid="balance-confirm-invalid"
        >
          <p className="font-medium text-foreground">{t('invalid')}</p>
          <p>{t('invalidNext')}</p>
        </div>
      )}

      {state.kind === 'rateLimited' && (
        <div className="accounting-panel-reveal space-y-3" data-testid="balance-confirm-rate-limited">
          <ErrorText>{t('rateLimited')}</ErrorText>
          {onRetry && (
            <Button variant="outline" className="min-h-11" onClick={onRetry}>
              {t('retry')}
            </Button>
          )}
        </div>
      )}

      {state.kind === 'error' && (
        <div className="accounting-panel-reveal space-y-3" data-testid="balance-confirm-error">
          <ErrorText>{t('error')}</ErrorText>
          {onRetry && (
            <Button variant="outline" className="min-h-11" onClick={onRetry}>
              {t('retry')}
            </Button>
          )}
        </div>
      )}

      {data && (
        <div className="space-y-6 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-3 print:hidden">
            <div className="min-w-0 space-y-0.5">
              <p className="text-xs font-medium text-muted-foreground" data-testid="balance-confirm-org">
                {t('issuedBy', { org: data.orgName })}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={data.direction === '131' ? 'secondary' : 'outline'}>
                  {data.direction === '131'
                    ? isGlobal
                      ? tBal('account1100')
                      : tBal('account131')
                    : isGlobal
                      ? tBal('account2000')
                      : tBal('account331')}
                </Badge>
                {alreadyResponded && (
                  <Badge variant={data.status === 'confirmed' ? 'success' : 'destructive'}>
                    {data.status === 'confirmed' ? tBal('statusConfirmed') : tBal('statusDisputed')}
                  </Badge>
                )}
              </div>
            </div>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 w-full sm:w-auto"
              onClick={() => window.print()}
              data-testid="balance-confirm-print"
            >
              {t('printA4')}
            </Button>
          </div>

          {submitError && (
            <div
              ref={errorBannerRef}
              tabIndex={-1}
              className="accounting-panel-reveal rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive print:hidden"
              role="alert"
              data-testid="balance-confirm-feedback-error"
            >
              {submitError}
            </div>
          )}

          {submitSuccess && (
            <div
              ref={successBannerRef}
              tabIndex={-1}
              className="accounting-panel-reveal rounded-md border border-border bg-muted/50 p-4 text-sm font-medium text-foreground print:hidden"
              role="status"
              aria-live="polite"
              data-testid="balance-confirm-feedback-success"
            >
              {submitSuccess}
            </div>
          )}

          {alreadyResponded && (
            <Card
              className="accounting-panel-reveal space-y-3 border-border bg-muted/30 p-4 sm:p-5 print:break-inside-avoid print:transition-none"
              role="status"
              aria-live="polite"
              data-testid="balance-confirm-receipt"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-base font-semibold text-foreground">
                  {data.status === 'confirmed' ? t('receiptConfirmedTitle') : t('receiptDisputedTitle')}
                </h2>
                <Badge variant={data.status === 'confirmed' ? 'success' : 'destructive'}>
                  {data.status === 'confirmed' ? tBal('statusConfirmed') : tBal('statusDisputed')}
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground">{t('receiptSingleResponseNote')}</p>
              <dl className="grid gap-2 text-xs sm:grid-cols-2">
                {data.responderName && (
                  <div>
                    <dt className="text-muted-foreground">{t('receiptResponder')}</dt>
                    <dd className="break-words font-medium text-foreground">{data.responderName}</dd>
                  </div>
                )}
                {data.respondedAt && (
                  <div>
                    <dt className="text-muted-foreground">{t('receiptRespondedAt')}</dt>
                    <dd className="font-medium tabular-nums text-foreground">{f.dateTime(data.respondedAt)}</dd>
                  </div>
                )}
                {data.status === 'disputed' && data.disputeClaimedAmount && (
                  <div>
                    <dt className="text-muted-foreground">{t('receiptClaimedAmount')}</dt>
                    <dd className="font-medium tabular-nums text-foreground">
                      <SignedBalanceText value={data.disputeClaimedAmount} currency={data.currency} />
                    </dd>
                  </div>
                )}
              </dl>
              {data.status === 'disputed' && data.disputeNote && (
                <div className="rounded-md border border-border bg-background p-3 text-xs">
                  <p className="mb-1 font-medium text-muted-foreground">{t('receiptDisputeNote')}</p>
                  <p className="break-words whitespace-pre-line text-foreground">{data.disputeNote}</p>
                </div>
              )}
            </Card>
          )}

          <article
            className="balance-confirmation-sheet accounting-panel-reveal space-y-5 rounded-lg border border-border bg-card p-4 text-sm text-foreground sm:p-6 print:rounded-none print:border-0 print:p-0 print:transition-none"
            aria-labelledby="balance-confirm-title"
            data-testid="balance-confirm-statement"
          >
            <header className="space-y-1 text-center">
              {!isGlobal && (
                <>
                  <p className="text-xs font-semibold">{tBal('nationalMottoTop')}</p>
                  <p className="text-xs font-medium">{tBal('nationalMottoBottom')}</p>
                </>
              )}
              <h1 id="balance-confirm-title" className="break-words pt-2 text-lg font-bold tracking-tight text-foreground">
                {data.direction === '131'
                  ? isGlobal
                    ? t('statementTitle1100')
                    : t('statementTitle131')
                  : isGlobal
                    ? t('statementTitle2000')
                    : t('statementTitle331')}
              </h1>
              <p className="text-xs text-muted-foreground" data-testid="balance-confirm-period">
                {t('periodRange', { from: f.date(data.fromDate), to: f.date(data.asOfDate) })}
              </p>
            </header>

            <section className="grid gap-4 border-y border-border py-3 sm:grid-cols-2 print:grid-cols-2">
              <div className="min-w-0 space-y-0.5">
                <p className="text-xs font-semibold text-muted-foreground">
                  {isGlobal ? tBal('sideAGlobal') : tBal('sideA')}
                </p>
                <p className="break-words font-semibold text-foreground" data-testid="balance-confirm-entity-name">
                  {data.entityName}
                </p>
                {data.entityTaxCode && (
                  <p className="text-xs text-muted-foreground">
                    {isGlobal ? tBal('taxCodeGlobal') : tBal('taxCode')}:{' '}
                    <span className="font-mono">{data.entityTaxCode}</span>
                  </p>
                )}
              </div>
              <div className="min-w-0 space-y-0.5">
                <p className="text-xs font-semibold text-muted-foreground">
                  {isGlobal ? tBal('sideBGlobal') : tBal('sideB')}
                </p>
                <p className="break-words font-semibold text-foreground" data-testid="balance-confirm-party-name">
                  {data.partyName}
                </p>
                {data.partyTaxCode && (
                  <p className="text-xs text-muted-foreground">
                    {isGlobal ? tBal('taxCodeGlobal') : tBal('taxCode')}:{' '}
                    <span className="font-mono">{data.partyTaxCode}</span>
                  </p>
                )}
              </div>
            </section>

            {data.note && data.note.trim() !== '' && (
              <div className="rounded-md border border-border bg-muted/40 p-3" data-testid="balance-confirm-note">
                <p className="mb-1 text-xs font-medium text-muted-foreground">{t('accountantNote')}</p>
                <p className="break-words whitespace-pre-line text-foreground">{data.note}</p>
              </div>
            )}

            <section className="space-y-2" aria-labelledby="balance-confirm-summary-heading">
              <h2 id="balance-confirm-summary-heading" className="text-sm font-semibold text-foreground">
                {tBal('summaryHeading')}
              </h2>
              <Table container={{ className: 'print:overflow-visible' }} className="border-collapse [&_td]:whitespace-normal">
                <TableHeader>
                  <TableRow className="text-xs text-muted-foreground hover:bg-transparent">
                    <TableHead scope="col" className="py-2 pr-4 pl-0 text-left font-medium text-muted-foreground">
                      {tBal('summaryItem')}
                    </TableHead>
                    <TableHead scope="col" className="py-2 px-0 text-right font-medium text-muted-foreground">
                      {tBal('summaryAmount')} ({data.currency})
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  <TableRow>
                    <TableCell className="py-2 pr-4 pl-0">{tBal('openingBalance', { date: f.date(data.fromDate) })}</TableCell>
                    <TableCell className="py-2 px-0 text-right tabular-nums">
                      <SignedBalanceText value={data.openingBalance} currency={data.currency} />
                    </TableCell>
                  </TableRow>
                  <TableRow>
                    <TableCell className="py-2 pr-4 pl-0">{tBal('periodDebit')}</TableCell>
                    <TableCell className="py-2 px-0 text-right tabular-nums">
                      {f.money(data.periodDebit, data.currency)}
                    </TableCell>
                  </TableRow>
                  <TableRow>
                    <TableCell className="py-2 pr-4 pl-0">{tBal('periodCredit')}</TableCell>
                    <TableCell className="py-2 px-0 text-right tabular-nums">
                      {f.money(data.periodCredit, data.currency)}
                    </TableCell>
                  </TableRow>
                  <TableRow className="font-semibold">
                    <TableCell className="py-2 pr-4 pl-0">{tBal('closingBalance', { date: f.date(data.asOfDate) })}</TableCell>
                    <TableCell className="py-2 px-0 text-right tabular-nums" data-testid="balance-confirm-closing">
                      <SignedBalanceText value={data.closingBalance} currency={data.currency} />
                    </TableCell>
                  </TableRow>
                </TableBody>
              </Table>
            </section>

            <section className="space-y-2" aria-labelledby="balance-confirm-invoices-heading">
              <h2 id="balance-confirm-invoices-heading" className="text-sm font-semibold text-foreground">
                {tBal('openInvoicesHeading', { date: f.date(data.asOfDate) })}
              </h2>
              {data.openInvoices.length === 0 ? (
                <p className="text-xs text-muted-foreground">{tBal('noOpenInvoices')}</p>
              ) : (
                <Table
                  container={{ className: 'overflow-x-auto print:overflow-visible' }}
                  className="border-collapse text-xs [&_td]:text-xs [&_td]:whitespace-normal"
                  data-testid="balance-confirm-invoices"
                >
                  <TableHeader>
                    <TableRow className="text-muted-foreground hover:bg-transparent">
                      <TableHead scope="col" className="h-auto py-1.5 pr-3 pl-0 text-left font-medium text-muted-foreground">
                        {tBal('colInvoice')}
                      </TableHead>
                      <TableHead scope="col" className="h-auto py-1.5 pr-3 pl-0 text-left font-medium text-muted-foreground">
                        {tBal('colDate')}
                      </TableHead>
                      <TableHead scope="col" className="h-auto py-1.5 pr-3 pl-0 text-left font-medium text-muted-foreground">
                        {tBal('colDueDate')}
                      </TableHead>
                      <TableHead scope="col" className="h-auto py-1.5 pr-3 pl-0 text-right font-medium text-muted-foreground">
                        {tBal('colTotal')}
                      </TableHead>
                      <TableHead scope="col" className="h-auto py-1.5 pr-3 pl-0 text-right font-medium text-muted-foreground">
                        {tBal('colSettled')}
                      </TableHead>
                      <TableHead scope="col" className="h-auto py-1.5 px-0 text-right font-medium text-muted-foreground">
                        {tBal('colRemaining')}
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data.openInvoices.map((inv, idx) => (
                      <TableRow
                        key={`${inv.series}-${inv.number}-${inv.date}-${String(idx)}`}
                        className="print:break-inside-avoid"
                        data-testid="balance-confirm-invoice-row"
                      >
                        <TableCell className="py-1.5 pr-3 pl-0 font-mono">
                          <span>{[inv.series, inv.number].filter(Boolean).join(' / ') || '-'}</span>
                          {inv.currency && inv.currency !== data.currency && (
                            <Badge
                              variant="outline"
                              className="ml-1.5 px-1.5 py-0 font-sans text-xs font-normal"
                              data-testid="balance-confirm-invoice-currency-badge"
                            >
                              {inv.currency}
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell className="py-1.5 pr-3 pl-0 tabular-nums">{f.date(inv.date)}</TableCell>
                        <TableCell className="py-1.5 pr-3 pl-0 tabular-nums">{f.date(inv.dueDate)}</TableCell>
                        <TableCell className="py-1.5 pr-3 pl-0 text-right tabular-nums">
                          {f.money(inv.total, data.currency)}
                        </TableCell>
                        <TableCell className="py-1.5 pr-3 pl-0 text-right tabular-nums">
                          {f.money(inv.settled, data.currency)}
                        </TableCell>
                        <TableCell className="py-1.5 px-0 text-right font-medium tabular-nums">
                          {f.money(inv.remaining, data.currency)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
              {balanceSide(data.unlinkedBalance).side !== null && (
                <p className="text-xs text-muted-foreground">
                  {tBal('unlinkedBalanceNote', { amount: f.money(data.unlinkedBalance, data.currency) })}
                </p>
              )}
            </section>
          </article>

          {!alreadyResponded && (
            <Card className="accounting-panel-reveal space-y-4 p-4 sm:p-6 print:hidden" data-testid="balance-confirm-form-card">
              <div className="space-y-1">
                <h2 className="text-base font-semibold text-foreground">{t('respondHeading')}</h2>
                <p className="text-xs text-muted-foreground">{t('respondDescription')}</p>
              </div>

              <form onSubmit={handleSubmit} className="space-y-4" data-testid="balance-confirm-form" noValidate>
                <fieldset className="space-y-2">
                  <legend className="text-xs font-medium text-foreground">{t('decisionLabel')}</legend>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <Button
                      type="button"
                      variant={decision === 'confirmed' ? 'default' : 'outline'}
                      className="min-h-11 w-full justify-center"
                      aria-pressed={decision === 'confirmed'}
                      disabled={submitting}
                      onClick={() => setDecision('confirmed')}
                      data-testid="balance-confirm-choose-confirm"
                    >
                      {t('optionConfirm')}
                    </Button>
                    <Button
                      type="button"
                      variant={decision === 'disputed' ? 'destructive' : 'outline'}
                      className="min-h-11 w-full justify-center"
                      aria-pressed={decision === 'disputed'}
                      disabled={submitting}
                      onClick={() => setDecision('disputed')}
                      data-testid="balance-confirm-choose-dispute"
                    >
                      {t('optionDispute')}
                    </Button>
                  </div>
                </fieldset>

                <div className="space-y-1.5">
                  <Label htmlFor={responderNameId}>{t('responderNameLabel')}</Label>
                  <Input
                    id={responderNameId}
                    value={responderName}
                    onChange={(e) => {
                      setResponderName(e.target.value);
                      if (invalidField === 'responderName') onClearInvalidField?.();
                    }}
                    placeholder={isGlobal ? t('responderNamePlaceholderGlobal') : t('responderNamePlaceholder')}
                    maxLength={160}
                    required
                    aria-invalid={invalidField === 'responderName'}
                    disabled={submitting}
                    className="min-h-11"
                    data-testid="balance-confirm-responder-name"
                  />
                </div>

                {decision === 'disputed' && (
                  <div className="accounting-panel-reveal space-y-4 rounded-md border border-border bg-muted/20 p-3 sm:p-4">
                    <fieldset className="space-y-1.5">
                      <legend className="text-xs font-medium text-foreground">{t('claimedSideLabel')}</legend>
                      <div className="grid gap-2 sm:grid-cols-2">
                        <Button
                          type="button"
                          variant={claimedSide === 'debit' ? 'default' : 'outline'}
                          className="min-h-11 w-full justify-center"
                          aria-pressed={claimedSide === 'debit'}
                          disabled={submitting}
                          onClick={() => setClaimedSideOverride('debit')}
                          data-testid="balance-confirm-claimed-side-debit"
                        >
                          {t('claimedSideDebit')}
                        </Button>
                        <Button
                          type="button"
                          variant={claimedSide === 'credit' ? 'default' : 'outline'}
                          className="min-h-11 w-full justify-center"
                          aria-pressed={claimedSide === 'credit'}
                          disabled={submitting}
                          onClick={() => setClaimedSideOverride('credit')}
                          data-testid="balance-confirm-claimed-side-credit"
                        >
                          {t('claimedSideCredit')}
                        </Button>
                      </div>
                    </fieldset>

                    <div className="space-y-1.5">
                      <Label htmlFor={claimedAmountId}>
                        {t('claimedAmountLabel', { currency: data.currency })}
                      </Label>
                      <Input
                        id={claimedAmountId}
                        type="text"
                        inputMode="decimal"
                        value={claimedAmountInput}
                        onChange={(e) => {
                          setClaimedAmountInput(e.target.value);
                          if (invalidField === 'claimedAmount') onClearInvalidField?.();
                        }}
                        placeholder={isGlobal ? t('claimedAmountPlaceholderGlobal') : t('claimedAmountPlaceholder')}
                        aria-describedby={claimedAmountHintId}
                        aria-invalid={invalidField === 'claimedAmount'}
                        disabled={submitting}
                        className="min-h-11 tabular-nums"
                        data-testid="balance-confirm-claimed-amount"
                      />
                      <p id={claimedAmountHintId} className="text-xs text-muted-foreground">
                        {t('claimedAmountHint')}
                      </p>
                    </div>

                    <div className="space-y-1.5">
                      <Label htmlFor={disputeNoteId}>{t('disputeNoteLabel')}</Label>
                      <Textarea
                        id={disputeNoteId}
                        value={disputeNote}
                        onChange={(e) => {
                          setDisputeNote(e.target.value);
                          if (invalidField === 'disputeNote') onClearInvalidField?.();
                        }}
                        placeholder={isGlobal ? t('disputeNotePlaceholderGlobal') : t('disputeNotePlaceholder')}
                        rows={4}
                        maxLength={2000}
                        required
                        aria-invalid={invalidField === 'disputeNote'}
                        disabled={submitting}
                        className="min-h-24"
                        data-testid="balance-confirm-dispute-note"
                      />
                    </div>
                  </div>
                )}

                <div className="flex flex-col gap-2 pt-1 sm:flex-row sm:items-center sm:justify-end">
                  <Button
                    type="submit"
                    variant={decision === 'disputed' ? 'destructive' : 'default'}
                    className="min-h-11 w-full sm:w-auto"
                    disabled={submitting}
                    data-testid="balance-confirm-submit"
                  >
                    {submitting
                      ? t('submitting')
                      : decision === 'confirmed'
                        ? t('submitConfirm')
                        : t('submitDispute')}
                  </Button>
                </div>
              </form>
            </Card>
          )}
        </div>
      )}

      <footer className="flex justify-center pt-2 text-xs text-subtle-foreground print:hidden">
        <Logo />
      </footer>
    </main>
  );
}

export function BalanceConfirmPage() {
  const t = useTranslations('balanceConfirmPage');
  const { locale } = useLocaleSetting();
  const token = useSyncExternalStore(subscribeToHash, balanceConfirmTokenOfHash, balanceConfirmTokenOfHash);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitSuccess, setSubmitSuccess] = useState<string | null>(null);
  const [invalidField, setInvalidField] = useState<BalanceConfirmInvalidField | null>(null);

  const query = useQuery({
    queryKey: ['balance-confirm-public-view', token],
    queryFn: () => loadBalanceConfirmPublicView(token as string),
    enabled: token !== null,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  useEffect(() => addNoindexMeta(document), []);

  useEffect(() => {
    setSubmitError(null);
    setSubmitSuccess(null);
    setInvalidField(null);
  }, [token]);

  const handleSubmitResponse = async (values: BalanceConfirmFormValues) => {
    if (!token || submitting) return;
    setSubmitError(null);
    setSubmitSuccess(null);
    setInvalidField(null);

    const cleanName = values.responderName.trim();
    if (!cleanName) {
      setInvalidField('responderName');
      setSubmitError(t('errorResponderNameRequired'));
      return;
    }

    const cleanNote = values.disputeNote.trim();
    if (values.decision === 'disputed' && !cleanNote) {
      setInvalidField('disputeNote');
      setSubmitError(t('errorDisputeNoteRequired'));
      return;
    }

    let claimedDecimal: string | null = null;
    if (values.decision === 'disputed' && values.claimedAmountInput.trim() !== '') {
      const parsed = readDecimal(values.claimedAmountInput, locale, { signed: true });
      if (parsed.kind !== 'ok' || !isValidClaimedDecimal(parsed.value)) {
        setInvalidField('claimedAmount');
        setSubmitError(t('errorInvalidClaimedAmount'));
        return;
      }
      claimedDecimal = applyClaimedBalanceSide(parsed.value, values.claimedSide);
    }

    const body: BalanceConfirmationPublicRespondBody = {
      decision: values.decision,
      responderName: cleanName,
      ...(values.decision === 'disputed'
        ? {
            disputeNote: cleanNote,
            ...(claimedDecimal !== null ? { disputeClaimedAmount: claimedDecimal } : {}),
          }
        : {}),
    };

    setSubmitting(true);
    try {
      const res = await submitBalanceConfirmResponse({ token, body });
      setSubmitSuccess(
        res.status === 'confirmed' ? t('submitConfirmedSuccess') : t('submitDisputedSuccess'),
      );
      await query.refetch();
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 404) {
          await query.refetch();
          return;
        }
        if (err.status === 409 || err.code === 'BALANCE_CONFIRMATION_ALREADY_RESPONDED') {
          setSubmitError(t('errorAlreadyResponded'));
          await query.refetch();
          return;
        }
        if (err.status === 429) {
          setSubmitError(t('rateLimited'));
        } else if (err.code === 'BALANCE_CONFIRMATION_DISPUTE_NOTE_REQUIRED') {
          setInvalidField('disputeNote');
          setSubmitError(t('errorDisputeNoteRequired'));
        } else if (err.status === 422) {
          setSubmitError(t('errorValidation'));
        } else if (err.status === 503) {
          setSubmitError(t('errorBusy'));
        } else {
          setSubmitError(t('errorSubmitFailed'));
        }
      } else {
        setSubmitError(t('errorSubmitFailed'));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const state = balanceConfirmViewOf(token, query);
  return (
    <BalanceConfirmView
      key={token ?? 'none'}
      state={state}
      submitting={submitting}
      submitError={submitError}
      submitSuccess={submitSuccess}
      invalidField={invalidField}
      onClearInvalidField={() => setInvalidField(null)}
      onRetry={query.isFetching ? undefined : () => void query.refetch()}
      onSubmitResponse={(values) => void handleSubmitResponse(values)}
    />
  );
}
