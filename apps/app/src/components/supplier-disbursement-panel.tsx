// SPDX-License-Identifier: AGPL-3.0-only
// Isolated Tingee supplier batch payout ("Chi ho") workflow panel (Wave 26-1, Refs #12946).
// Surfaces batch draft creation from approved VND supplier payments, 24h hold & VND cap preflight,
// owner-only R3 cap settings, and per-item reconciliation status with Inbox link for human voucher approval.
// Core works 100% with AI off; zero coworker chat buttons.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { SupplierPayment } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { StepUpPrompt } from './two-factor.tsx';
import { ErrorText, Field } from './ui.tsx';
import { errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { parseOrgPathname } from '../lib/org-path.ts';
import { useFormat } from '../i18n/provider.tsx';

const LATE_DUPLICATE_CODES = new Set([
  'LATE_SUCCESS_DUPLICATE',
  'LATE_MISMATCH_DUPLICATE',
  'LATE_IN_FLIGHT_DUPLICATE',
]);
const CONFIRMED_AMOUNT_CODES = new Set([
  'AMOUNT_MISMATCH',
  'LATE_MISMATCH_DUPLICATE',
  'LATE_SUCCESS_DUPLICATE',
]);
const isResolvableItem = (item: { status: string; providerCode: string | null }): boolean =>
  item.status === 'ambiguous' ||
  (item.status === 'failed' && item.providerCode !== null && LATE_DUPLICATE_CODES.has(item.providerCode));
const requiresConfirmedAmount = (providerCode: string | null): boolean =>
  providerCode !== null && CONFIRMED_AMOUNT_CODES.has(providerCode);

const STATUS_TONE: Record<string, 'default' | 'secondary' | 'destructive' | 'outline'> = {
  queued: 'secondary',
  submitting: 'secondary',
  submitted: 'secondary',
  partial: 'outline',
  succeeded: 'default',
  failed: 'destructive',
  ambiguous: 'destructive',
  cancelled: 'outline',
};

export function SupplierDisbursementPanel({
  legalEntityId,
  selectedPayments,
  selectedIds,
  onSelectPaymentIds,
}: {
  legalEntityId?: string | undefined;
  selectedPayments: readonly SupplierPayment[];
  selectedIds: readonly string[];
  onSelectPaymentIds?: (ids: readonly string[]) => void;
}) {
  const t = useTranslations('vendors.disbursement');
  const fmt = useFormat();
  const slug =
    typeof window !== 'undefined' && window.location
      ? parseOrgPathname(window.location.pathname)?.slug ?? ''
      : '';

  const limitQuery = useQuery(orpc.disbursement.limitGet.queryOptions({ input: {} }));
  const batchesQuery = useQuery(orpc.disbursement.batchList.queryOptions({ input: { limit: 25 } }));
  const advisorQuery = useQuery(
    orpc.disbursement.suggestBatch.queryOptions({
      input: legalEntityId ? { legalEntityId } : {},
    }),
  );

  const [editingCaps, setEditingCaps] = useState(false);
  const [batchCapInput, setBatchCapInput] = useState('');
  const [dailyCapInput, setDailyCapInput] = useState('');
  const [stepUpAction, setStepUpAction] = useState<'caps' | 'resolve' | null>(null);
  const [preparedNotice, setPreparedNotice] = useState<string | null>(null);
  const [resolvingItemId, setResolvingItemId] = useState<string | null>(null);
  const [resolveOutcome, setResolveOutcome] = useState<'failed' | 'succeeded'>('failed');
  const [resolveReason, setResolveReason] = useState('');
  const [resolveConfirmedAmount, setResolveConfirmedAmount] = useState('');
  const [resolveProviderTxId, setResolveProviderTxId] = useState('');

  const policy = limitQuery.data;
  const provider: 'disbursement_tingee' | 'disbursement_sandbox' | null = policy?.liveEnabled
    ? 'disbursement_tingee'
    : policy?.sandboxEnabled
      ? 'disbursement_sandbox'
      : null;

  const heldPayments = useMemo(
    () =>
      selectedPayments.filter(
        (p) => p.payableAfter !== null && new Date(p.payableAfter).getTime() > Date.now(),
      ),
    [selectedPayments],
  );
  const nonVndPayments = useMemo(
    () => selectedPayments.filter((p) => p.currency.toUpperCase() !== 'VND'),
    [selectedPayments],
  );
  const alreadyExported = useMemo(
    () => selectedPayments.filter((p) => p.exportedAt !== null),
    [selectedPayments],
  );

  const prepareBatch = useMutation(
    orpc.disbursement.batchPrepare.mutationOptions({
      onSuccess: async (result) => {
        setPreparedNotice(result.proposalId.slice(0, 8));
        await queryClient.invalidateQueries({ queryKey: orpc.disbursement.key() });
      },
    }),
  );

  const updateCaps = useMutation(
    orpc.disbursement.limitUpdate.mutationOptions({
      onSuccess: async () => {
        setEditingCaps(false);
        setStepUpAction(null);
        await queryClient.invalidateQueries({ queryKey: orpc.disbursement.key() });
      },
      onError: (err) => {
        setStepUpAction(isStepUpRequired(err) ? 'caps' : null);
      },
    }),
  );

  const cancelBatch = useMutation(
    orpc.disbursement.batchCancel.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries({ queryKey: orpc.disbursement.key() });
      },
    }),
  );

  const resolveAmbiguous = useMutation(
    orpc.disbursement.itemResolveAmbiguous.mutationOptions({
      onSuccess: async () => {
        setResolvingItemId(null);
        setResolveReason('');
        setResolveConfirmedAmount('');
        setResolveProviderTxId('');
        setStepUpAction(null);
        await queryClient.invalidateQueries({ queryKey: orpc.disbursement.key() });
      },
      onError: (err) => {
        setStepUpAction(isStepUpRequired(err) ? 'resolve' : null);
      },
    }),
  );

  const submitResolveAmbiguous = (isAmountMismatch: boolean) => {
    if (!resolvingItemId) return;
    const reason = resolveReason.trim();
    if (!reason) return;
    const confirmedAmount = isAmountMismatch ? resolveConfirmedAmount.trim() : '';
    if (isAmountMismatch && !confirmedAmount) return;
    const txId = resolveOutcome === 'succeeded' ? resolveProviderTxId.trim() : '';
    resolveAmbiguous.mutate({
      itemId: resolvingItemId,
      resolution: resolveOutcome,
      reason,
      ...(confirmedAmount ? { confirmedAmountVnd: confirmedAmount } : {}),
      ...(txId ? { providerTxId: txId } : {}),
    });
  };

  const advisor = advisorQuery.data;
  const suggestedIds = useMemo(
    () => (advisor ? advisor.suggested.map((item) => item.paymentId) : []),
    [advisor],
  );

  const urgencyLabel = (urgency: 'overdue' | 'due_soon' | 'upcoming' | 'no_due_date'): string => {
    switch (urgency) {
      case 'overdue':
        return t('advisor.urgency.overdue');
      case 'due_soon':
        return t('advisor.urgency.due_soon');
      case 'upcoming':
        return t('advisor.urgency.upcoming');
      case 'no_due_date':
        return t('advisor.urgency.no_due_date');
    }
  };

  const anomalyLabel = (
    reason:
      | 'HOLD_24H'
      | 'CAP_EXCEEDED_BATCH'
      | 'CAP_EXCEEDED_DAILY'
      | 'DUPLICATE_INVOICE_RISK'
      | 'DUPLICATE_AMOUNT_RISK'
      | 'BANK_ACCOUNT_INACTIVE'
      | 'ALREADY_IN_DISBURSEMENT'
      | 'ALREADY_EXPORTED'
      | 'NON_VND_CURRENCY'
      | 'VOIDED_DOCUMENT'
      | 'AMOUNT_MISMATCH',
  ): string => {
    switch (reason) {
      case 'HOLD_24H':
        return t('advisor.anomaly.HOLD_24H');
      case 'CAP_EXCEEDED_BATCH':
        return t('advisor.anomaly.CAP_EXCEEDED_BATCH');
      case 'CAP_EXCEEDED_DAILY':
        return t('advisor.anomaly.CAP_EXCEEDED_DAILY');
      case 'DUPLICATE_INVOICE_RISK':
        return t('advisor.anomaly.DUPLICATE_INVOICE_RISK');
      case 'DUPLICATE_AMOUNT_RISK':
        return t('advisor.anomaly.DUPLICATE_AMOUNT_RISK');
      case 'BANK_ACCOUNT_INACTIVE':
        return t('advisor.anomaly.BANK_ACCOUNT_INACTIVE');
      case 'ALREADY_IN_DISBURSEMENT':
        return t('advisor.anomaly.ALREADY_IN_DISBURSEMENT');
      case 'ALREADY_EXPORTED':
        return t('advisor.anomaly.ALREADY_EXPORTED');
      case 'NON_VND_CURRENCY':
        return t('advisor.anomaly.NON_VND_CURRENCY');
      case 'VOIDED_DOCUMENT':
        return t('advisor.anomaly.VOIDED_DOCUMENT');
      case 'AMOUNT_MISMATCH':
        return t('advisor.anomaly.AMOUNT_MISMATCH');
    }
  };

  const canSubmitDraft =
    provider !== null &&
    selectedIds.length > 0 &&
    heldPayments.length === 0 &&
    nonVndPayments.length === 0 &&
    alreadyExported.length === 0;

  return (
    <div
      className="mt-6 rounded-xl border border-border bg-card p-4 sm:p-5 space-y-4"
      data-testid="supplier-disbursement-panel"
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="break-words text-base font-semibold text-foreground">{t('title')}</h3>
            {policy && (
              <Badge variant={provider ? 'secondary' : 'outline'}>
                {policy.liveEnabled
                  ? t('modeLive')
                  : policy.sandboxEnabled
                    ? t('modeSandbox')
                    : t('modeDisabled')}
              </Badge>
            )}
          </div>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        {policy && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 min-w-11 shrink-0"
            onClick={() => {
              setBatchCapInput(policy.maxBatchAmountVnd.split('.')[0] ?? '50000000');
              setDailyCapInput(policy.maxDailyAmountVnd.split('.')[0] ?? '100000000');
              setEditingCaps((v) => !v);
            }}
            data-testid="disbursement-edit-caps"
          >
            {editingCaps ? t('cancelCaps') : t('editCaps')}
          </Button>
        )}
      </div>

      {policy && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="min-w-0 rounded-lg border border-border bg-muted/30 p-3">
            <div className="text-xs text-muted-foreground">{t('batchCapLabel')}</div>
            <div className="mt-1 text-sm font-semibold tabular-nums text-foreground">
              {fmt.money(policy.maxBatchAmountVnd, 'VND')}
            </div>
          </div>
          <div className="min-w-0 rounded-lg border border-border bg-muted/30 p-3">
            <div className="text-xs text-muted-foreground">{t('dailyCapLabel')}</div>
            <div className="mt-1 text-sm font-semibold tabular-nums text-foreground">
              {fmt.money(policy.maxDailyAmountVnd, 'VND')}
            </div>
          </div>
          <div className="min-w-0 rounded-lg border border-border bg-muted/30 p-3">
            <div className="text-xs text-muted-foreground">{t('dailySpentLabel')}</div>
            <div className="mt-1 text-sm font-semibold tabular-nums text-foreground">
              {fmt.money(policy.dailySpentVnd, 'VND')}
            </div>
          </div>
        </div>
      )}

      {editingCaps && (
        <form
          className="rounded-lg border border-border bg-muted/20 p-3 sm:p-4 space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            updateCaps.mutate({
              maxBatchAmountVnd: batchCapInput.trim(),
              maxDailyAmountVnd: dailyCapInput.trim(),
            });
          }}
          data-testid="disbursement-caps-form"
        >
          <p className="text-xs text-muted-foreground">{t('capsHint')}</p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label={t('batchCapLabel')}>
              {(control) => (
                <Input
                  {...control}
                  className="min-h-11 tabular-nums"
                  inputMode="numeric"
                  required
                  value={batchCapInput}
                  onChange={(e) => setBatchCapInput(e.target.value)}
                />
              )}
            </Field>
            <Field label={t('dailyCapLabel')}>
              {(control) => (
                <Input
                  {...control}
                  className="min-h-11 tabular-nums"
                  inputMode="numeric"
                  required
                  value={dailyCapInput}
                  onChange={(e) => setDailyCapInput(e.target.value)}
                />
              )}
            </Field>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" className="min-h-11 min-w-11" loading={updateCaps.isPending}>
              {t('saveCaps')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="min-h-11 min-w-11"
              onClick={() => setEditingCaps(false)}
            >
              {t('cancelCaps')}
            </Button>
          </div>
          {updateCaps.error && stepUpAction !== 'caps' && (
            <ErrorText>{errorMessage(updateCaps.error)}</ErrorText>
          )}
        </form>
      )}

      {stepUpAction === 'caps' && (
        <StepUpPrompt
          action={t('stepUpCaps')}
          onVerified={() =>
            updateCaps.mutate({
              maxBatchAmountVnd: batchCapInput.trim(),
              maxDailyAmountVnd: dailyCapInput.trim(),
            })
          }
          onCancel={() => {
            setStepUpAction(null);
            updateCaps.reset();
          }}
        />
      )}

      {/* Ly deterministic pre-flight advisor card (works 100% with AI off; zero autonomous payouts) */}
      {advisor && (
        <div
          className="rounded-lg border border-border bg-muted/20 p-3 sm:p-4 space-y-3"
          data-testid="disbursement-ly-advisor"
        >
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="secondary">{t('advisor.badge')}</Badge>
              <h4 className="text-sm font-semibold text-foreground">{t('advisor.title')}</h4>
            </div>
            <p className="text-xs text-muted-foreground">{t('advisor.subtitle')}</p>
          </div>

          {advisor.summary.totalCandidates === 0 ? (
            <p className="text-sm text-muted-foreground">{t('advisor.empty')}</p>
          ) : (
            <>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <div className="rounded-md border border-border bg-card p-2.5">
                  <div className="text-xs text-muted-foreground">{t('advisor.readyLabel')}</div>
                  <div className="mt-0.5 text-sm font-semibold text-foreground">
                    {fmt.money(advisor.summary.suggestedTotalVnd, 'VND')}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {t('advisor.readyMeta', { count: advisor.summary.suggestedCount })}
                  </div>
                </div>
                <div className="rounded-md border border-border bg-card p-2.5">
                  <div className="text-xs text-muted-foreground">{t('advisor.remainingDailyLabel')}</div>
                  <div className="mt-0.5 text-sm font-semibold text-foreground">
                    {fmt.money(advisor.remainingDailyVnd, 'VND')}
                  </div>
                </div>
                <div className="rounded-md border border-border bg-card p-2.5">
                  <div className="text-xs text-muted-foreground">{t('advisor.flaggedLabel')}</div>
                  <div className="mt-0.5 text-sm font-semibold text-foreground">
                    {fmt.money(advisor.summary.flaggedTotalVnd, 'VND')}
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {t('advisor.flaggedMeta', { count: advisor.summary.flaggedCount })}
                  </div>
                </div>
              </div>

              {suggestedIds.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  {onSelectPaymentIds && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11 min-w-11"
                      onClick={() => onSelectPaymentIds(suggestedIds)}
                      data-testid="disbursement-advisor-select"
                    >
                      {t('advisor.selectSuggested', { count: suggestedIds.length })}
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    className="min-h-11 min-w-11"
                    disabled={provider === null || prepareBatch.isPending}
                    loading={prepareBatch.isPending}
                    onClick={() => {
                      if (!provider) return;
                      onSelectPaymentIds?.(suggestedIds);
                      setPreparedNotice(null);
                      prepareBatch.mutate({ provider, supplierPaymentIds: suggestedIds });
                    }}
                    data-testid="disbursement-advisor-prepare"
                  >
                    {t('advisor.prepareSuggested', { count: suggestedIds.length })}
                  </Button>
                </div>
              )}

              {advisor.suggested.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-foreground">
                    {t('advisor.suggestedTitle', { count: advisor.suggested.length })}
                  </div>
                  <ul className="space-y-1.5" data-testid="disbursement-advisor-suggested-list">
                    {advisor.suggested.map((item) => (
                      <li
                        key={item.paymentId}
                        className="flex flex-col gap-1 rounded-md border border-border bg-card p-2.5 sm:flex-row sm:items-center sm:justify-between"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-sm font-medium text-foreground truncate">
                              {item.supplierName}
                            </span>
                            <Badge variant={item.urgency === 'overdue' ? 'destructive' : 'secondary'}>
                              {urgencyLabel(item.urgency)}
                            </Badge>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                            <span>{t('advisor.invoiceMeta', { number: item.invoiceNumber })}</span>
                            <span>
                              {item.dueDate
                                ? t('advisor.dueDateMeta', { date: item.dueDate })
                                : t('advisor.noDueDate')}
                            </span>
                            {item.bankName && item.last4 && (
                              <span>
                                {t('advisor.bankLast4', { bank: item.bankName, last4: item.last4 })}
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="text-sm font-semibold text-foreground shrink-0">
                          {fmt.money(item.amount, item.currency)}
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {advisor.flagged.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-foreground">
                    {t('advisor.flaggedTitle', { count: advisor.flagged.length })}
                  </div>
                  <ul className="space-y-1.5" data-testid="disbursement-advisor-flagged-list">
                    {advisor.flagged.map((item) => (
                      <li
                        key={item.paymentId}
                        className="flex flex-col gap-1.5 rounded-md border border-border bg-card p-2.5"
                      >
                        <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                          <div className="min-w-0 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                            <span className="max-w-full text-sm font-medium text-foreground truncate">
                              {item.supplierName}
                            </span>
                            <span className="text-xs text-muted-foreground shrink-0">
                              {t('advisor.invoiceMeta', { number: item.invoiceNumber })}
                            </span>
                          </div>
                          <div className="text-sm font-semibold text-foreground shrink-0">
                            {fmt.money(item.amount, item.currency)}
                          </div>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {item.reasons.map((reason) => (
                            <Badge key={reason} variant="outline">
                              {anomalyLabel(reason)}
                            </Badge>
                          ))}
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Preflight anomaly & hold flags (works 100% deterministically with AI off) */}
      {(heldPayments.length > 0 || nonVndPayments.length > 0 || alreadyExported.length > 0) && (
        <div
          className="rounded-lg border border-border bg-muted/40 p-3 text-sm text-foreground space-y-1"
          role="status"
          data-testid="disbursement-preflight-warnings"
        >
          {heldPayments.length > 0 && <p>{t('warningHeld', { count: heldPayments.length })}</p>}
          {nonVndPayments.length > 0 && <p>{t('warningNonVnd', { count: nonVndPayments.length })}</p>}
          {alreadyExported.length > 0 && <p>{t('warningExported', { count: alreadyExported.length })}</p>}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          className="min-h-11 min-w-11"
          disabled={!canSubmitDraft}
          loading={prepareBatch.isPending}
          onClick={() => {
            if (!provider) return;
            setPreparedNotice(null);
            prepareBatch.mutate({ provider, supplierPaymentIds: [...selectedIds] });
          }}
          data-testid="disbursement-prepare-batch"
        >
          {t('prepareBatch', { count: selectedIds.length })}
        </Button>
        {slug && (
          <a
            href={`/${slug}/inbox`}
            className="inline-flex min-h-11 items-center rounded-md border border-border px-3 text-sm font-medium text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {t('openInbox')}
          </a>
        )}
      </div>

      {preparedNotice && (
        <p className="text-sm text-foreground" role="status" data-testid="disbursement-prepared-notice">
          {t('preparedSuccess', { title: preparedNotice })}
        </p>
      )}
      {prepareBatch.error && <ErrorText>{errorMessage(prepareBatch.error)}</ErrorText>}

      {/* Batch status tracker */}
      <div className="space-y-2 pt-2 border-t border-border">
        <h4 className="text-sm font-semibold text-foreground">{t('batchesTitle')}</h4>
        {!batchesQuery.data || batchesQuery.data.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('batchesEmpty')}</p>
        ) : (
          <ul className="space-y-2">
            {batchesQuery.data.map((batch) => (
              <li
                key={batch.id}
                className="rounded-lg border border-border p-3 space-y-2"
                data-testid="disbursement-batch-row"
              >
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-semibold tabular-nums text-foreground">
                        {fmt.money(batch.totalAmount, 'VND')}
                      </span>
                      <Badge variant={STATUS_TONE[batch.status] ?? 'outline'}>
                        {batch.status === 'queued'
                          ? t('status.queued')
                          : batch.status === 'submitting'
                            ? t('status.submitting')
                            : batch.status === 'submitted'
                              ? t('status.submitted')
                              : batch.status === 'partial'
                                ? t('status.partial')
                                : batch.status === 'succeeded'
                                  ? t('status.succeeded')
                                  : batch.status === 'failed'
                                    ? t('status.failed')
                                    : batch.status === 'ambiguous'
                                      ? t('status.ambiguous')
                                      : t('status.cancelled')}
                      </Badge>
                      <span className="text-xs text-muted-foreground">
                        {t('itemCount', { count: batch.items.length })}
                      </span>
                    </div>
                    <div className="text-xs text-muted-foreground">
                      {fmt.dateTime(batch.createdAt)}
                    </div>
                  </div>
                  {batch.status === 'queued' && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="min-h-11 min-w-11"
                      loading={cancelBatch.isPending}
                      onClick={() =>
                        cancelBatch.mutate({
                          batchId: batch.id,
                          reason: t('defaultCancelReason'),
                        })
                      }
                    >
                      {t('cancelBatch')}
                    </Button>
                  )}
                </div>
                {batch.items.some(isResolvableItem) && (
                  <ul className="space-y-2 pt-2 border-t border-border" data-testid="disbursement-ambiguous-items">
                    {batch.items
                      .filter(isResolvableItem)
                      .map((item) => {
                        const isOpen = resolvingItemId === item.id;
                        const needsConfirmedAmount = requiresConfirmedAmount(item.providerCode);
                        const isLateDuplicate =
                          item.providerCode !== null && LATE_DUPLICATE_CODES.has(item.providerCode);
                        return (
                          <li
                            key={item.id}
                            className="rounded-md border border-border bg-muted/20 p-2.5 sm:p-3 space-y-2.5"
                            data-testid="disbursement-ambiguous-item"
                          >
                            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                              <div className="min-w-0 space-y-0.5">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-sm font-semibold tabular-nums text-foreground">
                                    {fmt.money(item.amount, 'VND')}
                                  </span>
                                  <Badge variant="destructive">
                                    {isLateDuplicate ? t('resolveAmbiguous.lateDuplicateBadge') : t('status.ambiguous')}
                                  </Badge>
                                  {item.providerCode === 'AMOUNT_MISMATCH' && (
                                    <Badge variant="outline">{t('resolveAmbiguous.amountMismatchBadge')}</Badge>
                                  )}
                                </div>
                                <div className="text-xs text-muted-foreground break-all">
                                  {item.idempotencyKey}
                                  {item.providerCode ? ` · ${item.providerCode}` : ''}
                                </div>
                              </div>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="min-h-11 min-w-11 shrink-0"
                                onClick={() => {
                                  if (isOpen) {
                                    setResolvingItemId(null);
                                    resolveAmbiguous.reset();
                                  } else {
                                    setResolvingItemId(item.id);
                                    setResolveOutcome(
                                      item.providerCode === 'LATE_SUCCESS_DUPLICATE' ? 'succeeded' : 'failed',
                                    );
                                    setResolveReason('');
                                    setResolveConfirmedAmount('');
                                    setResolveProviderTxId(item.providerTxId ?? '');
                                    setStepUpAction(null);
                                    resolveAmbiguous.reset();
                                  }
                                }}
                                data-testid={`disbursement-resolve-toggle-${item.id}`}
                              >
                                {isOpen ? t('resolveAmbiguous.cancel') : t('resolveAmbiguous.action')}
                              </Button>
                            </div>

                            {isOpen && (
                              <form
                                className="rounded-md border border-border bg-card p-3 space-y-3"
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  submitResolveAmbiguous(needsConfirmedAmount);
                                }}
                                data-testid="disbursement-resolve-form"
                              >
                                <div className="space-y-1">
                                  <div className="text-sm font-medium text-foreground">
                                    {t('resolveAmbiguous.title')}
                                  </div>
                                  <p className="text-xs text-muted-foreground">{t('resolveAmbiguous.hint')}</p>
                                </div>
                                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant={resolveOutcome === 'failed' ? 'default' : 'outline'}
                                    className="min-h-11 justify-start text-left h-auto py-2 whitespace-normal"
                                    aria-pressed={resolveOutcome === 'failed'}
                                    onClick={() => setResolveOutcome('failed')}
                                    data-testid="disbursement-resolve-failed"
                                  >
                                    {t('resolveAmbiguous.outcomeFailed')}
                                  </Button>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant={resolveOutcome === 'succeeded' ? 'default' : 'outline'}
                                    className="min-h-11 justify-start text-left h-auto py-2 whitespace-normal"
                                    aria-pressed={resolveOutcome === 'succeeded'}
                                    onClick={() => setResolveOutcome('succeeded')}
                                    data-testid="disbursement-resolve-succeeded"
                                  >
                                    {t('resolveAmbiguous.outcomeSucceeded')}
                                  </Button>
                                </div>
                                <Field label={t('resolveAmbiguous.reasonLabel')}>
                                  {(control) => (
                                    <Input
                                      {...control}
                                      className="min-h-11"
                                      required
                                      maxLength={300}
                                      placeholder={t('resolveAmbiguous.reasonPlaceholder')}
                                      value={resolveReason}
                                      onChange={(e) => setResolveReason(e.target.value)}
                                      data-testid="disbursement-resolve-reason"
                                    />
                                  )}
                                </Field>
                                {needsConfirmedAmount && (
                                  <Field label={t('resolveAmbiguous.confirmedAmountLabel')}>
                                    {(control) => (
                                      <Input
                                        {...control}
                                        className="min-h-11 tabular-nums"
                                        inputMode="numeric"
                                        required
                                        maxLength={32}
                                        placeholder={t('resolveAmbiguous.confirmedAmountPlaceholder')}
                                        value={resolveConfirmedAmount}
                                        onChange={(e) => setResolveConfirmedAmount(e.target.value)}
                                        data-testid="disbursement-resolve-confirmed-amount"
                                      />
                                    )}
                                  </Field>
                                )}
                                {resolveOutcome === 'succeeded' && (
                                  <Field label={t('resolveAmbiguous.providerTxIdLabel')}>
                                    {(control) => (
                                      <Input
                                        {...control}
                                        className="min-h-11"
                                        maxLength={128}
                                        placeholder={t('resolveAmbiguous.providerTxIdPlaceholder')}
                                        value={resolveProviderTxId}
                                        onChange={(e) => setResolveProviderTxId(e.target.value)}
                                        data-testid="disbursement-resolve-txid"
                                      />
                                    )}
                                  </Field>
                                )}
                                <div className="flex flex-wrap gap-2">
                                  <Button
                                    type="submit"
                                    size="sm"
                                    className="min-h-11 min-w-11"
                                    loading={resolveAmbiguous.isPending}
                                    disabled={
                                      resolveReason.trim().length === 0 ||
                                      (needsConfirmedAmount && resolveConfirmedAmount.trim().length === 0)
                                    }
                                    data-testid="disbursement-resolve-submit"
                                  >
                                    {t('resolveAmbiguous.submit')}
                                  </Button>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="ghost"
                                    className="min-h-11 min-w-11"
                                    onClick={() => {
                                      setResolvingItemId(null);
                                      setStepUpAction(null);
                                      resolveAmbiguous.reset();
                                    }}
                                  >
                                    {t('resolveAmbiguous.cancel')}
                                  </Button>
                                </div>
                                {stepUpAction === 'resolve' && (
                                  <StepUpPrompt
                                    action={t('resolveAmbiguous.stepUp')}
                                    onVerified={() => submitResolveAmbiguous(needsConfirmedAmount)}
                                    onCancel={() => {
                                      setStepUpAction(null);
                                      resolveAmbiguous.reset();
                                    }}
                                  />
                                )}
                                {resolveAmbiguous.error && stepUpAction !== 'resolve' && (
                                  <ErrorText>{errorMessage(resolveAmbiguous.error)}</ErrorText>
                                )}
                              </form>
                            )}
                          </li>
                        );
                      })}
                  </ul>
                )}
                {batch.items.some((i) => i.voucherProposalId !== null) && slug && (
                  <div className="text-xs text-muted-foreground">
                    <a
                      href={`/${slug}/inbox`}
                      className="inline-flex min-h-11 items-center rounded-sm underline underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {t('voucherProposalLink')}
                    </a>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
