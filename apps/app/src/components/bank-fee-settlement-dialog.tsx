// SPDX-License-Identifier: AGPL-3.0-only
// Net-of-fee bank settlement 1-click UI and confirmation dialog (issue #10433, Wave 6B-2).
// Deterministic core works 100% with AI off; shows a read-only Ly suggestion badge when AI is on
// (no "Hỏi Ly" / "Ask Ly" buttons or coworker chat drawers per DESIGN.md 1.1 / #1210).
import { useEffect, useId, useMemo, useState, type ComponentProps } from 'react';
import { useTranslations } from 'use-intl';
import {
  ALLOWED_BANK_FEE_ACCOUNT_ROOTS,
  type BankFeeSettlementCandidate,
  type BankFeeSettlementConfidence,
  type BankFeeSettlementJournalLine,
  type BankMatchWithFeeResult,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { accountLabel, type ChartAccount } from '../lib/accounts.ts';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { isZeroAmount } from '../lib/decimal.ts';
import { useFormat } from '../i18n/provider.tsx';

const CONFIDENCE_VARIANT: Record<BankFeeSettlementConfidence, 'success' | 'warning' | 'secondary'> = {
  high: 'success',
  medium: 'warning',
  low: 'secondary',
};

export function formatInvoiceRef(series: string, number: string): string {
  return `${series ? `${series}/` : ''}${number}`;
}

const GLOBAL_FEE_ACCOUNT_ROOTS: readonly string[] = ['6300', '6200', '7100'];

const underRoot = (code: string, root: string): boolean => code === root || code.startsWith(`${root}.`);

/** The server suggests a code of the legal entity's own chart, so it tells which half of the allowlist applies. */
function isGlobalFeeAccount(code: string): boolean {
  return GLOBAL_FEE_ACCOUNT_ROOTS.some((root) => underRoot(code, root));
}

function isAllowedFeeAccountCode(code: string, suggestedCode: string): boolean {
  const global = isGlobalFeeAccount(suggestedCode);
  return ALLOWED_BANK_FEE_ACCOUNT_ROOTS.some((root) => GLOBAL_FEE_ACCOUNT_ROOTS.includes(root) === global && underRoot(code, root));
}

/**
 * Filters org chart accounts to active bank-fee expense accounts permitted by the server allowlist
 * on the chart of the suggestion (Vietnam: 6425, 6422, 6427, 6428, 635; Global: 6300, 6200, 7100; with sub-accounts), always keeping the suggested code selectable.
 */
export function allowedFeeAccounts(accounts: readonly ChartAccount[], suggestedCode: string): ChartAccount[] {
  if (accounts.length === 0) {
    const code = suggestedCode || '6425';
    return [{ code, name: '', parentCode: null, rootCode: code, active: true, custom: false }];
  }
  const list = accounts.filter((a) => (a.active && isAllowedFeeAccountCode(a.code, suggestedCode)) || a.code === suggestedCode);
  if (suggestedCode && !list.some((a) => a.code === suggestedCode)) {
    return [
      {
        code: suggestedCode,
        name: '',
        parentCode: null,
        rootCode: suggestedCode,
        active: false,
        custom: true,
      },
      ...list,
    ];
  }
  return list;
}

/**
 * Rebuilds the balanced 3-line Debit/Credit preview when the user selects a different fee expense account.
 */
export function buildFeePreviewLines(
  candidate: BankFeeSettlementCandidate,
  feeAccount: string,
): BankFeeSettlementJournalLine[] {
  return candidate.journalPreview.map((line) => {
    const isFeeDebitLine =
      !line.partyLine &&
      line.accountCode === candidate.suggestedFeeAccount &&
      !isZeroAmount(line.debit) &&
      isZeroAmount(line.credit);
    return isFeeDebitLine ? { ...line, accountCode: feeAccount } : line;
  });
}

function isDeterministicRefusal(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

const VISIBLE_FEE_REASON_KEYS = [
  'stripe_fee_split',
  'wise_fee_split',
  'ldy_tag_match',
  'invoice_number_match',
  'tax_code_match',
  'unique_open_invoice_in_tolerance',
] as const;

type VisibleFeeReasonKey = (typeof VISIBLE_FEE_REASON_KEYS)[number];

const isVisibleFeeReason = (reason: string): reason is VisibleFeeReasonKey =>
  (VISIBLE_FEE_REASON_KEYS as readonly string[]).includes(reason);

export function BankFeeSettlementBanner({
  candidates,
  canMatch,
  aiEnabled,
  onSelect,
}: {
  candidates: readonly BankFeeSettlementCandidate[];
  canMatch: boolean;
  aiEnabled: boolean;
  onSelect: (candidate: BankFeeSettlementCandidate, trigger: HTMLButtonElement) => void;
}) {
  const t = useTranslations('bank.feeSettlement');
  const f = useFormat();

  if (candidates.length === 0) return null;

  return (
    <ul className="mt-2 space-y-2" data-testid="bank-fee-settlement-candidates">
      {candidates.map((candidate) => {
        const invoiceRef = formatInvoiceRef(candidate.invoiceSeries, candidate.invoiceNumber);
        const formattedFee = f.money(candidate.feeAmount);
        return (
          <li
            key={`${candidate.bankLineId}:${candidate.documentId}`}
            className="rounded-md border border-border bg-muted/30 p-2.5 text-xs"
            data-testid="bank-fee-settlement-candidate"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge
                variant="warning"
                className="h-auto max-w-full whitespace-normal text-left tabular-nums"
                data-testid="bank-fee-settlement-badge"
              >
                {t('badge', { amount: formattedFee, account: candidate.suggestedFeeAccount })}
              </Badge>
              <Badge variant={CONFIDENCE_VARIANT[candidate.confidence]} data-testid="bank-fee-settlement-confidence">
                {t(`confidence.${candidate.confidence}`)}
              </Badge>
              {aiEnabled && (
                <Badge variant="proposal" data-testid="bank-fee-settlement-ly-badge">
                  {t('lyBadge')}
                </Badge>
              )}
              {candidate.confidenceReasons.filter(isVisibleFeeReason).map((reason) => (
                <Badge
                  key={reason}
                  variant="secondary"
                  className="max-w-full whitespace-normal text-left"
                  data-testid={`bank-fee-settlement-reason-${reason}`}
                >
                  {t(`reasons.${reason}`)}
                </Badge>
              ))}
            </div>
            <p className="mt-1.5 break-words text-foreground">
              {t('invoiceSummary', {
                invoice: invoiceRef,
                party: candidate.partyName,
                openAmount: f.money(candidate.invoiceOpenAmount),
              })}
            </p>
            {canMatch && (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11"
                  aria-label={t('actionFor', { amount: formattedFee, invoice: invoiceRef })}
                  data-testid="bank-fee-settlement-open"
                  onClick={(e) => onSelect(candidate, e.currentTarget)}
                >
                  {t('action')}
                </Button>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export function BankFeeSettlementDialog({
  candidate,
  accounts,
  legalEntityId,
  open,
  onOpenChange,
  finalFocus,
  onSuccess,
}: {
  candidate: BankFeeSettlementCandidate | null;
  accounts: readonly ChartAccount[];
  legalEntityId?: string | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  finalFocus?: ComponentProps<typeof DialogContent>['finalFocus'] | undefined;
  onSuccess: (result: BankMatchWithFeeResult, candidate: BankFeeSettlementCandidate) => void;
}) {
  const t = useTranslations('bank.feeSettlement');
  const common = useTranslations('common');
  const f = useFormat();
  const selectId = useId();
  const hintId = useId();
  const errorId = useId();

  const [retainedCandidate, setRetainedCandidate] = useState<BankFeeSettlementCandidate | null>(candidate);
  const activeCandidate = candidate ?? retainedCandidate;
  const isOpen = open && candidate !== null;

  const [feeAccount, setFeeAccount] = useState(candidate?.suggestedFeeAccount ?? '');
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<unknown>(null);

  useEffect(() => {
    if (candidate) {
      setRetainedCandidate(candidate);
    }
  }, [candidate]);

  useEffect(() => {
    if (candidate) {
      setFeeAccount(candidate.suggestedFeeAccount);
      setIdempotencyKey(crypto.randomUUID());
      setSubmitError(null);
      setSubmitting(false);
    }
  }, [candidate?.bankLineId, candidate?.documentId, legalEntityId]);

  const accountNameByCode = useMemo(
    () => new Map(accounts.map((a) => [a.code, a.name])),
    [accounts],
  );
  const feeAccountOptions = useMemo(
    () => (activeCandidate ? allowedFeeAccounts(accounts, activeCandidate.suggestedFeeAccount) : []),
    [accounts, activeCandidate],
  );
  const previewLines = useMemo(
    () => (activeCandidate ? buildFeePreviewLines(activeCandidate, feeAccount) : []),
    [activeCandidate, feeAccount],
  );

  const invoiceRef = activeCandidate ? formatInvoiceRef(activeCandidate.invoiceSeries, activeCandidate.invoiceNumber) : '';
  const hintChart = activeCandidate && isGlobalFeeAccount(activeCandidate.suggestedFeeAccount) ? 'Global' : '';
  const formula = activeCandidate
    ? activeCandidate.direction === 'ar_net_of_fee'
      ? t('formulaAr', {
          cashAccount: activeCandidate.bankAccount,
          feeAccount,
          controlAccount: activeCandidate.controlAccount,
        })
      : t('formulaAp', {
          cashAccount: activeCandidate.bankAccount,
          feeAccount,
          controlAccount: activeCandidate.controlAccount,
        })
    : '';

  async function handleConfirm() {
    if (!candidate || submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const result = await client.bank.matchWithFee({
        bankLineId: candidate.bankLineId,
        documentId: candidate.documentId,
        feeAccount,
        ...(legalEntityId ? { legalEntityId } : {}),
        idempotencyKey,
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.bank.lines.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.bank.feeSettlementCandidates.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.bank.balanceCheck.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.bank.matchGroups.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.inbox.list.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.financeBooksHealth.summary.key() }),
      ]);
      onSuccess(result, candidate);
      onOpenChange(false);
    } catch (err) {
      setSubmitError(err);
      if (isDeterministicRefusal(err)) {
        setIdempotencyKey(crypto.randomUUID());
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      open={isOpen}
      onOpenChange={(next) => {
        if (!submitting) onOpenChange(next);
      }}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen && candidate === null) {
          setRetainedCandidate(null);
        }
      }}
    >
      <DialogContent
        className="sm:max-w-lg"
        closeLabel={common('close')}
        {...(finalFocus === undefined ? {} : { finalFocus })}
        data-testid="bank-fee-settlement-dialog"
      >
        {activeCandidate ? (
          <>
            <DialogHeader>
              <DialogTitle>{t('dialogTitle')}</DialogTitle>
              <DialogDescription>
                {t('dialogDescription', { invoice: invoiceRef, party: activeCandidate.partyName })}
              </DialogDescription>
            </DialogHeader>

            <div className="space-y-4 text-sm">
              <dl className="grid grid-cols-1 gap-2 rounded-md border border-border bg-muted/30 p-3 sm:grid-cols-3">
                <div>
                  <dt className="text-xs text-subtle-foreground">{t('bankAmountLabel')}</dt>
                  <dd className="mt-0.5 font-medium tabular-nums text-foreground" data-testid="bank-fee-dialog-bank-amount">
                    {f.money(activeCandidate.bankAmount)}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-subtle-foreground">{t('invoiceOpenLabel')}</dt>
                  <dd className="mt-0.5 font-medium tabular-nums text-foreground" data-testid="bank-fee-dialog-invoice-amount">
                    {f.money(activeCandidate.invoiceOpenAmount)}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-subtle-foreground">
                    {t('feeAmountLabel', { rate: activeCandidate.feeRatePct })}
                  </dt>
                  <dd className="mt-0.5 font-medium tabular-nums text-warning" data-testid="bank-fee-dialog-fee-amount">
                    {f.money(activeCandidate.feeAmount)}
                  </dd>
                </div>
              </dl>

              <div className="space-y-1.5">
                <label htmlFor={selectId} className="block text-xs font-medium text-foreground">
                  {t('feeAccountLabel')}
                </label>
                <p id={hintId} className="text-xs text-subtle-foreground">
                  {activeCandidate.feeAccountSource === 'learned' ? t(`feeAccountHintLearned${hintChart}`) : t(`feeAccountHintDefault${hintChart}`)}
                </p>
                <NativeSelect
                  id={selectId}
                  className="w-full [&_select]:min-h-11"
                  aria-describedby={submitError !== null ? `${hintId} ${errorId}` : hintId}
                  value={feeAccount}
                  disabled={submitting}
                  data-testid="bank-fee-account-select"
                  onChange={(e) => {
                    setFeeAccount(e.target.value);
                    setSubmitError(null);
                    setIdempotencyKey(crypto.randomUUID());
                  }}
                >
                  {feeAccountOptions.map((acc) => (
                    <NativeSelectOption key={acc.code} value={acc.code}>
                      {accountLabel(acc)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs font-medium text-subtle-foreground">{t('journalPreviewTitle')}</p>
                  <Badge
                    variant="outline"
                    className="h-auto max-w-full whitespace-normal text-left font-mono text-xs"
                    data-testid="bank-fee-dialog-formula"
                  >
                    {formula}
                  </Badge>
                </div>
                <Table className="[&_td]:whitespace-normal" data-testid="bank-fee-dialog-journal">
                  <TableHeader>
                    <TableRow className="text-left text-xs text-subtle-foreground hover:bg-transparent">
                      <TableHead scope="col" className="h-auto px-0 py-1.5 font-medium text-subtle-foreground">
                        {t('columnAccount')}
                      </TableHead>
                      <TableHead scope="col" className="h-auto px-0 py-1.5 text-right font-medium text-subtle-foreground">
                        {t('columnDebit')}
                      </TableHead>
                      <TableHead scope="col" className="h-auto px-0 py-1.5 text-right font-medium text-subtle-foreground">
                        {t('columnCredit')}
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {previewLines.map((line) => (
                      <TableRow key={`${line.lineNo}-${line.accountCode}`}>
                        <TableCell className="px-0 py-2 text-foreground">
                          <span className="font-mono font-medium">{line.accountCode}</span>
                          {accountNameByCode.get(line.accountCode) ? (
                            <span className="ml-1 text-xs text-subtle-foreground">
                              {accountNameByCode.get(line.accountCode)}
                            </span>
                          ) : null}
                          {line.memo ? <p className="text-xs text-subtle-foreground">{line.memo}</p> : null}
                        </TableCell>
                        <TableCell className="px-0 py-2 text-right tabular-nums text-foreground">
                          {isZeroAmount(line.debit) ? '' : f.money(line.debit)}
                        </TableCell>
                        <TableCell className="px-0 py-2 text-right tabular-nums text-foreground">
                          {isZeroAmount(line.credit) ? '' : f.money(line.credit)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>

              <p className="text-xs text-muted-foreground">{t('approvalNotice')}</p>

              {submitError !== null && (
                <Alert variant="destructive" role="alert" id={errorId} data-testid="bank-fee-settlement-error">
                  <AlertDescription>{errorMessage(submitError)}</AlertDescription>
                </Alert>
              )}
            </div>

            <DialogFooter className="gap-2">
              <DialogClose
                render={
                  <Button type="button" variant="outline" className="min-h-11" disabled={submitting} />
                }
              >
                {common('cancel')}
              </DialogClose>
              <Button
                type="button"
                className="min-h-11"
                loading={submitting}
                disabled={submitting}
                data-testid="bank-fee-settlement-confirm"
                onClick={() => void handleConfirm()}
              >
                {t('confirm')}
              </Button>
            </DialogFooter>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
