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
  selectedPayments,
  selectedIds,
}: {
  selectedPayments: readonly SupplierPayment[];
  selectedIds: readonly string[];
}) {
  const t = useTranslations('vendors.disbursement');
  const fmt = useFormat();
  const slug =
    typeof window !== 'undefined' && window.location
      ? parseOrgPathname(window.location.pathname)?.slug ?? ''
      : '';

  const limitQuery = useQuery(orpc.disbursement.limitGet.queryOptions({ input: {} }));
  const batchesQuery = useQuery(orpc.disbursement.batchList.queryOptions({ input: { limit: 25 } }));

  const [editingCaps, setEditingCaps] = useState(false);
  const [batchCapInput, setBatchCapInput] = useState('');
  const [dailyCapInput, setDailyCapInput] = useState('');
  const [stepUpAction, setStepUpAction] = useState<'caps' | null>(null);
  const [preparedNotice, setPreparedNotice] = useState<string | null>(null);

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
        if (isStepUpRequired(err)) setStepUpAction('caps');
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
