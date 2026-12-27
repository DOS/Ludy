// SPDX-License-Identifier: AGPL-3.0-only
// Autopilot & Stop-Loss Guardrails setup card and Activity Log on /$slug/ads (#13209, Wave K4):
// - Sensible Vietnam SME defaults so a solo owner can propose a policy in one tap.
// - Policy activation or parameter updates always create an R3 proposal in the Inbox for explicit approval
//   with step-up verification; pausing and revoking are immediate R2 controls (no approval needed).
// - Strictly operational coworker UI: zero chat drawers or "Hỏi Uy" buttons (DESIGN.md 1.1).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { AdAccountView, AdsAutopilotActionView, AdsAutopilotPolicyView } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Switch } from '@ludy/ui/components/switch';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { toUnits } from '../lib/decimal.ts';
import { parseMoneyInput } from '../lib/money-input.ts';
import { toast } from '../lib/toast.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';
import { AdsCardError } from './ads-card-error.tsx';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { CardSkeleton, ErrorText, Field } from './ui.tsx';

const DEFAULT_WEEKLY_CAP_VND = '2000000';
const DEFAULT_MONTHLY_CAP_VND = '8000000';
const DEFAULT_MAX_ZERO_RESULT_VND = '300000';
const DEFAULT_MAX_SHIFT_PCT = '20';

const POSITIVE_MONEY = /^(?!0+(\.0+)?$)\d{1,15}(\.\d{1,2})?$/;
const SHIFT_PCT_RE = /^(?!0+(\.0+)?$)\d{1,2}(\.\d{1,2})?$/;
const MIN_SHIFT_UNITS = toUnits('1');
const MAX_SHIFT_UNITS = toUnits('50');

function parsePositive(raw: string, pattern: RegExp): string | null {
  const canonical = parseMoneyInput(raw);
  if (canonical === null) return null;
  return pattern.test(canonical) ? canonical : null;
}

function policyBadgeVariant(status: AdsAutopilotPolicyView['status']): 'success' | 'warning' | 'secondary' | 'destructive' {
  switch (status) {
    case 'active':
      return 'success';
    case 'paused':
      return 'warning';
    case 'revoked':
      return 'destructive';
    default:
      return 'secondary';
  }
}

function actionBadgeVariant(state: AdsAutopilotActionView['state']): 'success' | 'warning' | 'secondary' | 'destructive' {
  switch (state) {
    case 'applied':
      return 'success';
    case 'escalated':
    case 'pending_lower':
    case 'pending_raise':
    case 'queued':
    case 'partial_lower_only':
      return 'warning';
    case 'failed':
      return 'destructive';
    default:
      return 'secondary';
  }
}

const refreshAutopilot = () =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: orpc.ads.autopilotState.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.ads.autopilotActions.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.ads.writeState.key() }),
  ]);

export function AdsAutopilotCard({
  role,
  accounts,
  slug,
  selectedAccountId,
}: {
  role: string | undefined;
  accounts: readonly AdAccountView[];
  slug: string;
  selectedAccountId?: string | undefined;
}) {
  const t = useTranslations('ads.autopilot');
  const f = useFormat();
  const isOwner = role === 'owner';
  const canManage = role === 'owner' || role === 'admin';

  const writableAccounts = accounts.filter((a) => a.canRunAds && a.currency !== null);
  const initialAccountId =
    (selectedAccountId && writableAccounts.some((a) => a.id === selectedAccountId) ? selectedAccountId : undefined) ??
    writableAccounts[0]?.id ??
    accounts[0]?.id ??
    '';

  const [accountId, setAccountId] = useState(initialAccountId);
  const prevSelectedRef = useRef<string | undefined>(selectedAccountId);
  useEffect(() => {
    if (selectedAccountId !== prevSelectedRef.current) {
      prevSelectedRef.current = selectedAccountId;
      if (selectedAccountId && accounts.some((a) => a.id === selectedAccountId)) {
        setAccountId(selectedAccountId);
        return;
      }
    }
    if ((!accountId || !accounts.some((a) => a.id === accountId)) && initialAccountId) {
      setAccountId(initialAccountId);
    }
  }, [selectedAccountId, accounts, accountId, initialAccountId]);

  const stateQuery = useQuery({
    ...orpc.ads.autopilotState.queryOptions({ input: accountId ? { adAccountId: accountId } : {} }),
    enabled: canManage && accounts.length > 0,
    refetchInterval: (query) => {
      const data = query.state.data;
      if (!data) return false;
      if (data.pending.length > 0) return 15_000;
      return data.policies.some((p) => p.status === 'active') ? 60_000 : false;
    },
  });
  const actionsQuery = useQuery({
    ...orpc.ads.autopilotActions.queryOptions({ input: { ...(accountId ? { adAccountId: accountId } : {}), limit: 20 } }),
    enabled: canManage && accounts.length > 0,
    refetchInterval: (query) => {
      const items = query.state.data;
      if (items?.some((a) => a.state === 'queued' || a.state === 'pending_lower' || a.state === 'pending_raise')) {
        return 15_000;
      }
      return stateQuery.data?.policies.some((p) => p.status === 'active') ? 60_000 : false;
    },
  });

  const currentAccount = accounts.find((a) => a.id === accountId) ?? accounts[0];
  const isVndAccount = currentAccount?.currency === 'VND';
  const currentPolicy = stateQuery.data?.policies.find((p) => p.adAccountId === currentAccount?.id) ?? null;
  const currentPending = stateQuery.data?.pending.find((p) => p.adAccountId === currentAccount?.id) ?? null;

  const [weeklyCap, setWeeklyCap] = useState(() => (isVndAccount ? DEFAULT_WEEKLY_CAP_VND : ''));
  const [monthlyCap, setMonthlyCap] = useState(() => (isVndAccount ? DEFAULT_MONTHLY_CAP_VND : ''));
  const [maxZeroResultSpend, setMaxZeroResultSpend] = useState(() => (isVndAccount ? DEFAULT_MAX_ZERO_RESULT_VND : ''));
  const [targetCpa, setTargetCpa] = useState('');
  const [autoPauseEnabled, setAutoPauseEnabled] = useState(true);
  const [autoRebalanceEnabled, setAutoRebalanceEnabled] = useState(false);
  const [maxShiftPct, setMaxShiftPct] = useState(DEFAULT_MAX_SHIFT_PCT);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (currentPolicy) {
      setWeeklyCap(currentPolicy.weeklyCap);
      setMonthlyCap(currentPolicy.monthlyCap);
      setMaxZeroResultSpend(currentPolicy.maxZeroResultSpend);
      setTargetCpa(currentPolicy.targetCpa ?? '');
      setAutoPauseEnabled(currentPolicy.autoPauseEnabled);
      setAutoRebalanceEnabled(currentPolicy.autoRebalanceEnabled);
      setMaxShiftPct(currentPolicy.maxShiftPct);
    } else {
      setWeeklyCap(isVndAccount ? DEFAULT_WEEKLY_CAP_VND : '');
      setMonthlyCap(isVndAccount ? DEFAULT_MONTHLY_CAP_VND : '');
      setMaxZeroResultSpend(isVndAccount ? DEFAULT_MAX_ZERO_RESULT_VND : '');
      setTargetCpa('');
      setAutoPauseEnabled(true);
      setAutoRebalanceEnabled(false);
      setMaxShiftPct(DEFAULT_MAX_SHIFT_PCT);
    }
    setFormError(null);
  }, [currentPolicy?.id, currentPolicy?.policyHash, currentAccount?.id, isVndAccount]);

  const proposeMutation = useMutation(
    orpc.ads.requestChange.mutationOptions({
      onSuccess: async () => {
        toast(t('proposedToast'));
        await refreshAutopilot();
      },
    }),
  );
  const pauseMutation = useMutation(
    orpc.ads.autopilotPausePolicy.mutationOptions({
      onSuccess: async () => {
        toast(t('pausedToast'));
        await refreshAutopilot();
      },
    }),
  );
  const revokeMutation = useMutation(
    orpc.ads.autopilotRevokePolicy.mutationOptions({
      onSuccess: async () => {
        toast(t('revokedToast'));
        await refreshAutopilot();
      },
    }),
  );

  if (!canManage || accounts.length === 0) return null;
  if (stateQuery.error) return <AdsCardError message={errorMessage(stateQuery.error)} onRetry={() => void stateQuery.refetch()} />;
  if (!stateQuery.data) return <CardSkeleton />;

  const { writeEnabled, launchesBlocked } = stateQuery.data;
  const accountReady = Boolean(currentAccount?.canRunAds && currentAccount.currency !== null && writeEnabled && !launchesBlocked);

  const handlePropose = (event: FormEvent) => {
    event.preventDefault();
    if (!currentAccount) return;
    setFormError(null);

    const parsedWeekly = parsePositive(weeklyCap, POSITIVE_MONEY);
    const parsedMonthly = parsePositive(monthlyCap, POSITIVE_MONEY);
    const parsedZero = parsePositive(maxZeroResultSpend, POSITIVE_MONEY);
    const parsedCpa = targetCpa.trim() === '' ? null : parsePositive(targetCpa, POSITIVE_MONEY);
    const parsedShift = parsePositive(maxShiftPct, SHIFT_PCT_RE);

    if (!parsedWeekly || !parsedMonthly || !parsedZero) {
      setFormError(t(autoPauseEnabled ? 'errors.invalidAmounts' : 'errors.invalidAmountsNoAutoPause'));
      return;
    }
    if (toUnits(parsedMonthly) < toUnits(parsedWeekly)) {
      setFormError(t(autoPauseEnabled ? 'errors.monthlyBelowWeekly' : 'errors.monthlyBelowWeeklyNoAutoPause'));
      return;
    }
    if (targetCpa.trim() !== '' && !parsedCpa) {
      setFormError(t('errors.invalidTargetCpa'));
      return;
    }
    if (!parsedShift) {
      setFormError(t('errors.invalidMaxShiftPct'));
      return;
    }
    const shiftUnits = toUnits(parsedShift);
    if (shiftUnits < MIN_SHIFT_UNITS || shiftUnits > MAX_SHIFT_UNITS) {
      setFormError(t('errors.invalidMaxShiftPct'));
      return;
    }

    const preservedExpiresAt =
      currentPolicy?.expiresAt && Date.parse(currentPolicy.expiresAt) > Date.now()
        ? currentPolicy.expiresAt
        : null;

    proposeMutation.mutate({
      change: 'autopilot_policy',
      adAccountId: currentAccount.id,
      weeklyCap: parsedWeekly,
      monthlyCap: parsedMonthly,
      targetCpa: parsedCpa,
      targetRoas: null,
      maxZeroResultSpend: parsedZero,
      autoPauseEnabled,
      autoRebalanceEnabled,
      maxShiftPct: parsedShift,
      expiresAt: preservedExpiresAt,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const actions = actionsQuery.data ?? [];
  const needsReapproval = currentPolicy !== null && currentPolicy.status === 'active' && !currentPolicy.standing;
  const figuresStale = currentPolicy !== null && currentPolicy.status === 'active' && currentPolicy.standing && currentPolicy.figuresStale;
  const showControls = currentPolicy !== null && (currentPolicy.status === 'active' || currentPolicy.status === 'paused');

  return (
    <Card className="space-y-6 p-5" data-testid="ads-autopilot-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
            {currentPolicy && (
              <Badge
                variant={needsReapproval || figuresStale ? 'warning' : policyBadgeVariant(currentPolicy.status)}
                data-testid="ads-autopilot-status"
              >
                {needsReapproval
                  ? t('status.needs_reapproval')
                  : figuresStale
                    ? t('status.stale_figures')
                    : t(`status.${currentPolicy.status}`)}
              </Badge>
            )}
          </div>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>

        {accounts.length > 1 && (
          <Field label={t('accountLabel')} className="w-full sm:w-64">
            {(control) => (
              <NativeSelect
                {...control}
                className="w-full"
                value={currentAccount?.id ?? ''}
                onChange={(e) => setAccountId(e.target.value)}
              >
                {accounts.map((a) => (
                  <NativeSelectOption key={a.id} value={a.id}>
                    {a.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
          </Field>
        )}
      </div>

      {!accountReady && (
        <p className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-foreground" role="status">
          {!writeEnabled
            ? t('prerequisites.writeOff')
            : launchesBlocked
              ? t('prerequisites.launchesBlocked')
              : t('prerequisites.accountNotWritable')}
        </p>
      )}

      {accountReady && needsReapproval && (
        <p
          className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-foreground"
          role="status"
          data-testid="ads-autopilot-needs-reapproval"
        >
          {t('needsReapprovalBanner')}
        </p>
      )}

      {accountReady && figuresStale && currentPolicy && (
        <p
          className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-foreground"
          role="status"
          data-testid="ads-autopilot-stale-figures"
        >
          {currentPolicy.syncedThrough
            ? t('staleFiguresBanner', { date: f.date(currentPolicy.syncedThrough) })
            : t('staleFiguresNeverSyncedBanner')}
        </p>
      )}

      {currentPending && (
        <div
          className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-muted/40 p-3 text-sm"
          role="status"
          data-testid="ads-autopilot-pending"
        >
          <p className="text-foreground">
            {t(currentPending.autoPauseEnabled ? 'pendingBanner' : 'pendingBannerNoAutoPause', {
              weeklyCap: f.money(currentPending.weeklyCap, currentPending.currency),
              monthlyCap: f.money(currentPending.monthlyCap, currentPending.currency),
            })}
          </p>
          <Link
            to="/$slug/inbox/$id"
            params={{ slug, id: currentPending.proposalId }}
            className={`${buttonVariants({ variant: 'outline', size: 'sm' })} ${TOUCH_BUTTON}`}
          >
            {t('openInboxProposal')}
          </Link>
        </div>
      )}

      {showControls && currentPolicy && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border bg-muted/30 p-3 text-sm">
          <div className="space-y-0.5">
            <p className="font-medium text-foreground">
              {currentPolicy.status === 'active' && currentPolicy.standing && currentPolicy.figuresStale
                ? t(currentPolicy.autoPauseEnabled ? 'staleFiguresSummary' : 'staleFiguresSummaryNoAutoPause', {
                    weeklyCap: f.money(currentPolicy.weeklyCap, currentPolicy.currency),
                    monthlyCap: f.money(currentPolicy.monthlyCap, currentPolicy.currency),
                  })
                : currentPolicy.status === 'active' && currentPolicy.standing
                  ? t(currentPolicy.autoPauseEnabled ? 'activeSummary' : 'activeSummaryNoAutoPause', {
                      weeklyCap: f.money(currentPolicy.weeklyCap, currentPolicy.currency),
                      monthlyCap: f.money(currentPolicy.monthlyCap, currentPolicy.currency),
                    })
                  : currentPolicy.status === 'active'
                    ? t(currentPolicy.autoPauseEnabled ? 'needsReapprovalSummary' : 'needsReapprovalSummaryNoAutoPause', {
                        weeklyCap: f.money(currentPolicy.weeklyCap, currentPolicy.currency),
                        monthlyCap: f.money(currentPolicy.monthlyCap, currentPolicy.currency),
                      })
                    : t(currentPolicy.autoPauseEnabled ? 'pausedSummary' : 'pausedSummaryNoAutoPause', {
                        weeklyCap: f.money(currentPolicy.weeklyCap, currentPolicy.currency),
                        monthlyCap: f.money(currentPolicy.monthlyCap, currentPolicy.currency),
                      })}
            </p>
            <p className="text-xs text-muted-foreground">{t('lowerFirstGuarantee')}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            {currentPolicy.status === 'active' && (
              <ConfirmDialog
                title={t('pauseConfirmTitle')}
                description={t('pauseConfirmBody')}
                confirm={t('pauseButton')}
                disabled={pauseMutation.isPending}
                onConfirm={() =>
                  pauseMutation.mutate({
                    adAccountId: currentPolicy.adAccountId,
                    idempotencyKey: crypto.randomUUID(),
                  })
                }
                render={
                  <Button
                    type="button"
                    variant="outline"
                    className={TOUCH_BUTTON}
                    disabled={pauseMutation.isPending}
                    data-testid="ads-autopilot-pause-button"
                  />
                }
              >
                {t('pauseButton')}
              </ConfirmDialog>
            )}
            <ConfirmDialog
              title={t('revokeConfirmTitle')}
              description={t('revokeConfirmBody')}
              confirm={t('revokeButton')}
              destructive
              disabled={revokeMutation.isPending}
              onConfirm={() =>
                revokeMutation.mutate({
                  adAccountId: currentPolicy.adAccountId,
                  idempotencyKey: crypto.randomUUID(),
                })
              }
              render={
                <Button
                  type="button"
                  variant="destructive"
                  className={TOUCH_BUTTON}
                  disabled={revokeMutation.isPending}
                  data-testid="ads-autopilot-revoke-button"
                />
              }
            >
              {t('revokeButton')}
            </ConfirmDialog>
          </div>
        </div>
      )}

      {(pauseMutation.error || revokeMutation.error) && (
        <ErrorText>{errorMessage(pauseMutation.error ?? revokeMutation.error)}</ErrorText>
      )}

      {isOwner ? (
        <form onSubmit={handlePropose} className="space-y-4" data-testid="ads-autopilot-form">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <Field label={t(autoPauseEnabled ? 'weeklyCapLabel' : 'weeklyRebalanceCapLabel')} hint={currentAccount?.currency ?? ''}>
              {(control) => (
                <Input
                  {...control}
                  inputMode="decimal"
                  required
                  value={weeklyCap}
                  onChange={(e) => setWeeklyCap(e.target.value)}
                  placeholder={isVndAccount ? DEFAULT_WEEKLY_CAP_VND : ''}
                />
              )}
            </Field>
            <Field label={t(autoPauseEnabled ? 'monthlyCapLabel' : 'monthlyRebalanceCapLabel')} hint={currentAccount?.currency ?? ''}>
              {(control) => (
                <Input
                  {...control}
                  inputMode="decimal"
                  required
                  value={monthlyCap}
                  onChange={(e) => setMonthlyCap(e.target.value)}
                  placeholder={isVndAccount ? DEFAULT_MONTHLY_CAP_VND : ''}
                />
              )}
            </Field>
            <Field label={t('maxZeroResultLabel')} hint={currentAccount?.currency ?? ''}>
              {(control) => (
                <Input
                  {...control}
                  inputMode="decimal"
                  required
                  value={maxZeroResultSpend}
                  onChange={(e) => setMaxZeroResultSpend(e.target.value)}
                  placeholder={isVndAccount ? DEFAULT_MAX_ZERO_RESULT_VND : ''}
                />
              )}
            </Field>
            <Field label={t('targetCpaLabel')} hint={t('optionalHint')}>
              {(control) => (
                <Input
                  {...control}
                  inputMode="decimal"
                  value={targetCpa}
                  onChange={(e) => setTargetCpa(e.target.value)}
                  placeholder={isVndAccount ? '150000' : ''}
                />
              )}
            </Field>
            <Field label={t('maxShiftPctLabel')} hint={t('maxShiftPctHint')}>
              {(control) => (
                <Input
                  {...control}
                  inputMode="decimal"
                  value={maxShiftPct}
                  onChange={(e) => setMaxShiftPct(e.target.value)}
                  placeholder={DEFAULT_MAX_SHIFT_PCT}
                />
              )}
            </Field>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-md border border-border p-3">
              <span className="space-y-0.5 text-sm">
                <span className="block font-medium text-foreground">{t('autoPauseLabel')}</span>
                <span className="block text-xs text-muted-foreground">{t('autoPauseHint')}</span>
              </span>
              <Switch
                checked={autoPauseEnabled}
                onCheckedChange={setAutoPauseEnabled}
                aria-label={t('autoPauseLabel')}
              />
            </label>
            <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3 rounded-md border border-border p-3">
              <span className="space-y-0.5 text-sm">
                <span className="block font-medium text-foreground">{t('autoRebalanceLabel')}</span>
                <span className="block text-xs text-muted-foreground">{t('autoRebalanceHint')}</span>
              </span>
              <Switch
                checked={autoRebalanceEnabled}
                onCheckedChange={setAutoRebalanceEnabled}
                aria-label={t('autoRebalanceLabel')}
              />
            </label>
          </div>

          {!autoPauseEnabled && (
            <p
              className="rounded-md border border-border bg-muted/40 p-3 text-xs text-muted-foreground"
              role="note"
              data-testid="ads-autopilot-form-no-autopause"
            >
              {t('noAutoPauseCapNote')}
            </p>
          )}

          {(formError || proposeMutation.error) && (
            <ErrorText>
              {formError ?? errorMessage(proposeMutation.error)}
            </ErrorText>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs text-muted-foreground">{t('approvalNote')}</p>
            <Button
              type="submit"
              className={TOUCH_BUTTON}
              disabled={!accountReady || proposeMutation.isPending || Boolean(currentPending)}
              data-testid="ads-autopilot-propose-button"
            >
              {proposeMutation.isPending ? t('proposingButton') : t('proposeButton')}
            </Button>
          </div>
        </form>
      ) : (
        <p className="text-sm text-muted-foreground">{t('ownerOnlyPropose')}</p>
      )}

      <div className="space-y-3 border-t border-border pt-4" data-testid="ads-autopilot-log">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-foreground">{t('logTitle')}</h3>
          <span className="text-xs text-muted-foreground">{t('logSubtitle')}</span>
        </div>

        {actionsQuery.error ? (
          <ErrorText>{errorMessage(actionsQuery.error)}</ErrorText>
        ) : actionsQuery.isLoading ? (
          <CardSkeleton />
        ) : actions.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t('logEmpty')}</p>
        ) : (
          <ul className="space-y-2">
            {actions.map((action) => (
              <li
                key={action.id}
                className="space-y-1.5 rounded-md border border-border bg-card p-3 text-sm"
                data-testid="ads-autopilot-log-item"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={actionBadgeVariant(action.state)}>
                      {t(`actionState.${action.state}`)}
                    </Badge>
                    <span className="font-medium text-foreground">{t(`actionKind.${action.actionKind}`)}</span>
                    <span className="text-xs text-muted-foreground">{t(`reason.${action.reasonCode}`)}</span>
                  </div>
                  <div className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
                    <span className="font-medium text-foreground">
                      {t('spendDeltaLabel', { amount: f.money(action.spendDelta, action.currency) })}
                    </span>
                    <span>{f.dateTime(action.createdAt)}</span>
                  </div>
                </div>
                {action.aiNote && (
                  <p className="text-xs leading-relaxed text-muted-foreground">{action.aiNote}</p>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}
