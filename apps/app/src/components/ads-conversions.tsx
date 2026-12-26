// SPDX-License-Identifier: AGPL-3.0-only
// Outbound Ad Conversions API panel on the Ads screen (#13108): lets owners and admins configure
// Meta CAPI, Google Offline Conversions, and TikTok Events destinations with sealed API tokens,
// test-event/stub mode, and milestone triggers; displays Event Match Quality (EMQ), delivery health,
// Uy's operational signal-health digest (non-conversational), and the delivery log with VN PDPL
// consent-gating indicators.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  ADS_CONVERSION_EVENT_STATUSES,
  ADS_CONVERSION_PLATFORMS,
  type AdAccountView,
  type AdsConversionDestinationView,
  type AdsConversionEventStatus,
  type AdsConversionPlatform,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import { toast } from '../lib/toast.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { CardSkeleton, DataTable, Empty, ErrorText, Field, TableSkeleton } from './ui.tsx';

type HealthDays = 7 | 30 | 90;

interface DestinationFormState {
  destinationId?: string;
  platform: AdsConversionPlatform;
  label: string;
  pixelOrDatasetId: string;
  conversionActionId: string;
  adAccountId: string;
  accessToken: string;
  clearSecret: boolean;
  testMode: boolean;
  testEventCode: string;
  enabled: boolean;
  triggerSalesOrderPaid: boolean;
  triggerDealWon: boolean;
  triggerBookingScheduled: boolean;
}

const EMPTY_FORM: DestinationFormState = {
  platform: 'meta_capi',
  label: '',
  pixelOrDatasetId: '',
  conversionActionId: '',
  adAccountId: '',
  accessToken: '',
  clearSecret: false,
  testMode: true,
  testEventCode: '',
  enabled: true,
  triggerSalesOrderPaid: true,
  triggerDealWon: true,
  triggerBookingScheduled: false,
};

function formFromDestination(dest: AdsConversionDestinationView): DestinationFormState {
  return {
    destinationId: dest.id,
    platform: dest.platform,
    label: dest.label,
    pixelOrDatasetId: dest.pixelOrDatasetId,
    conversionActionId: dest.conversionActionId ?? '',
    adAccountId: dest.adAccountId ?? '',
    accessToken: '',
    clearSecret: false,
    testMode: dest.testMode,
    testEventCode: dest.testEventCode ?? '',
    enabled: dest.enabled,
    triggerSalesOrderPaid: dest.triggerSalesOrderPaid,
    triggerDealWon: dest.triggerDealWon,
    triggerBookingScheduled: dest.triggerBookingScheduled,
  };
}

function statusBadgeVariant(
  status: AdsConversionEventStatus,
): 'success' | 'warning' | 'destructive' | 'secondary' {
  if (status === 'sent') return 'success';
  if (status === 'failed') return 'destructive';
  if (status === 'skipped_no_consent') return 'warning';
  return 'secondary';
}

const refreshConversions = () =>
  Promise.all([
    queryClient.invalidateQueries({ queryKey: orpc.ads.conversionsDestinations.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.ads.conversionsHealth.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.ads.conversionsEvents.key() }),
    queryClient.invalidateQueries({ queryKey: orpc.ads.conversionsAdvisor.key() }),
  ]);

export function AdsConversionsPanel({
  canManage,
  accounts,
}: {
  canManage: boolean;
  accounts: readonly AdAccountView[];
}) {
  const t = useTranslations('ads.conversions');
  const locale = useLocale();
  const fmt = useFormat();
  const coworkers = useCoworkerNames();
  const titleId = useId();
  const [days, setDays] = useState<HealthDays>(30);
  const [statusFilter, setStatusFilter] = useState<'all' | AdsConversionEventStatus>('all');
  const [destinationFilter, setDestinationFilter] = useState<string>('all');
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<DestinationFormState>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);
  const [advisorRequested, setAdvisorRequested] = useState(false);

  const destinations = useQuery(orpc.ads.conversionsDestinations.queryOptions());
  const health = useQuery(
    orpc.ads.conversionsHealth.queryOptions({ input: { days } }),
  );
  const events = useQuery(
    orpc.ads.conversionsEvents.queryOptions({
      input: {
        ...(destinationFilter !== 'all' ? { destinationId: destinationFilter } : {}),
        ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
        limit: 30,
      },
    }),
  );
  const advisor = useQuery({
    ...orpc.ads.conversionsAdvisor.queryOptions({
      input: { days, language: locale === 'en' ? 'en' : 'vi' },
    }),
    enabled: advisorRequested,
  });

  const saveMutation = useMutation(
    orpc.ads.conversionsSaveDestination.mutationOptions({
      onSuccess: async () => {
        setFormOpen(false);
        setForm(EMPTY_FORM);
        setFormError(null);
        toast(t('toastSaved'));
        await refreshConversions();
      },
      onError: (err) => {
        setFormError(errorMessage(err));
      },
    }),
  );

  const deleteMutation = useMutation(
    orpc.ads.conversionsDeleteDestination.mutationOptions({
      onSuccess: async () => {
        toast(t('toastDeleted'));
        await refreshConversions();
      },
      onError: (err) => toast(errorMessage(err), 'error'),
    }),
  );

  const actionMutation = useMutation(
    orpc.ads.conversionsApplyDestinationAction.mutationOptions({
      onSuccess: async (updated) => {
        toast(updated.enabled ? t('toastResumed') : t('toastPaused'));
        await refreshConversions();
      },
      onError: (err) => toast(errorMessage(err), 'error'),
    }),
  );

  const sendTestMutation = useMutation(
    orpc.ads.conversionsSendTest.mutationOptions({
      onSuccess: async () => {
        toast(t('toastTestQueued'));
        await refreshConversions();
      },
      onError: (err) => toast(errorMessage(err), 'error'),
    }),
  );

  const retryMutation = useMutation(
    orpc.ads.conversionsRetryEvent.mutationOptions({
      onSuccess: async () => {
        toast(t('toastRetryQueued'));
        await refreshConversions();
      },
      onError: (err) => toast(errorMessage(err), 'error'),
    }),
  );

  const openCreate = () => {
    setForm(EMPTY_FORM);
    setFormError(null);
    setFormOpen(true);
  };

  const openEdit = (dest: AdsConversionDestinationView) => {
    setForm(formFromDestination(dest));
    setFormError(null);
    setFormOpen(true);
  };

  const submitForm = (event: FormEvent) => {
    event.preventDefault();
    const label = form.label.trim();
    const pixelOrDatasetId = form.pixelOrDatasetId.trim();
    if (!label || !pixelOrDatasetId) {
      setFormError(t('formRequiredError'));
      return;
    }
    setFormError(null);
    const isGoogleOffline = form.platform === 'google_offline';
    const effectiveTestMode = isGoogleOffline ? true : form.testMode;
    const trimmedToken = isGoogleOffline ? '' : form.accessToken.trim();
    const trimmedActionId = form.conversionActionId.trim();
    const trimmedTestCode = form.testEventCode.trim();
    saveMutation.mutate({
      ...(form.destinationId ? { destinationId: form.destinationId } : {}),
      adAccountId: form.adAccountId || null,
      platform: form.platform,
      label,
      pixelOrDatasetId,
      conversionActionId: isGoogleOffline && trimmedActionId ? trimmedActionId : null,
      testMode: effectiveTestMode,
      testEventCode: effectiveTestMode && trimmedTestCode ? trimmedTestCode : null,
      enabled: form.enabled,
      triggerSalesOrderPaid: form.triggerSalesOrderPaid,
      triggerDealWon: form.triggerDealWon,
      triggerBookingScheduled: form.triggerBookingScheduled,
      ...(trimmedToken ? { accessToken: trimmedToken } : {}),
      ...(form.clearSecret && !trimmedToken ? { clearSecret: true } : {}),
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const destList = destinations.data ?? [];
  const healthData = health.data;
  const eventList = events.data ?? [];

  return (
    <section aria-labelledby={titleId} className="space-y-6" data-testid="ads-conversions-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <h2 id={titleId} className="text-base font-semibold text-foreground">
            {t('title')}
          </h2>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-md border border-border bg-background p-0.5" role="group" aria-label={t('windowLabel')}>
            {([7, 30, 90] as const).map((d) => (
              <Button
                key={d}
                type="button"
                variant={days === d ? 'secondary' : 'ghost'}
                size="sm"
                aria-pressed={days === d}
                className={TOUCH_BUTTON}
                onClick={() => setDays(d)}
              >
                {t('windowDays', { days: d })}
              </Button>
            ))}
          </div>
          {canManage && (
            <Button
              type="button"
              variant="default"
              size="lg"
              className={TOUCH_BUTTON}
              data-testid="ads-conversions-add"
              onClick={openCreate}
            >
              {t('addDestination')}
            </Button>
          )}
        </div>
      </div>

      {/* KPI & Event Match Quality summary */}
      {health.error ? (
        <ErrorText>{errorMessage(health.error)}</ErrorText>
      ) : !healthData ? (
        <CardSkeleton />
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Card className="p-4 space-y-1">
            <p className="text-xs font-medium text-muted-foreground">{t('kpi.emq')}</p>
            <p className="text-2xl font-semibold text-foreground">{healthData.emqScorePct}%</p>
            <p className="text-xs text-muted-foreground">
              {t('kpi.signalCoverage', {
                email: healthData.emailCoveragePct,
                phone: healthData.phoneCoveragePct,
                clickId: healthData.clickIdCoveragePct,
              })}
            </p>
          </Card>
          <Card className="p-4 space-y-1">
            <p className="text-xs font-medium text-muted-foreground">{t('kpi.deliveryRate')}</p>
            <p className="text-2xl font-semibold text-foreground">{healthData.deliveryRatePct}%</p>
            <p className="text-xs text-muted-foreground">
              {t('kpi.sentVsFailed', {
                sent: healthData.sentEvents,
                failed: healthData.failedEvents,
              })}
            </p>
          </Card>
          <Card className="p-4 space-y-1">
            <p className="text-xs font-medium text-muted-foreground">{t('kpi.destinations')}</p>
            <p className="text-2xl font-semibold text-foreground">
              {healthData.activeDestinations}/{healthData.totalDestinations}
            </p>
            <p className="text-xs text-muted-foreground">
              {t('kpi.queued', { count: healthData.queuedEvents })}
            </p>
          </Card>
          <Card className="p-4 space-y-1">
            <p className="text-xs font-medium text-muted-foreground">{t('kpi.pdplSkipped')}</p>
            <p className="text-2xl font-semibold text-foreground">{healthData.skippedNoConsentEvents}</p>
            <p className="text-xs text-muted-foreground">{t('kpi.pdplHint')}</p>
          </Card>
        </div>
      )}

      {/* Uy operational signal-health advisor (non-conversational) */}
      <Card className="p-4 space-y-3" data-testid="ads-conversions-advisor">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-0.5">
            <h3 className="text-sm font-semibold text-foreground">
              {t('advisor.title', { marketing: coworkers.marketing })}
            </h3>
            <p className="text-xs text-muted-foreground">{t('advisor.hint')}</p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={TOUCH_BUTTON}
            loading={advisor.isFetching}
            onClick={() => {
              if (!advisorRequested) {
                setAdvisorRequested(true);
              } else {
                void advisor.refetch();
              }
            }}
          >
            {advisorRequested ? t('advisor.refresh') : t('advisor.run')}
          </Button>
        </div>
        {advisor.error && <ErrorText>{errorMessage(advisor.error)}</ErrorText>}
        {advisor.data && (
          <div className="space-y-2 text-sm text-foreground">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={advisor.data.deterministicFallback ? 'secondary' : 'brand'}>
                {advisor.data.deterministicFallback ? t('advisor.badgeDeterministic') : t('advisor.badgeAi')}
              </Badge>
              {advisor.data.aiState !== 'ok' && advisor.data.aiState !== 'empty' && (
                <span className="text-xs text-muted-foreground">
                  {t(`advisor.states.${advisor.data.aiState}`)}
                </span>
              )}
            </div>
            <p className="break-words">{advisor.data.summary}</p>
            {advisor.data.recommendations.length > 0 && (
              <ul className="list-disc pl-5 space-y-1 text-sm text-muted-foreground">
                {advisor.data.recommendations.map((rec, idx) => (
                  <li key={idx} className="break-words">
                    {rec}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </Card>

      {/* Add / Edit Destination form */}
      {canManage && formOpen && (
        <Card className="p-4 space-y-4" data-testid="ads-conversions-form-card">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-foreground">
              {form.destinationId ? t('form.editTitle') : t('form.createTitle')}
            </h3>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={TOUCH_BUTTON}
              onClick={() => {
                setFormOpen(false);
                setFormError(null);
              }}
            >
              {t('form.cancel')}
            </Button>
          </div>
          <form onSubmit={submitForm} className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={t('form.platform')}>
                {(control) => (
                  <NativeSelect
                    {...control}
                    className="w-full"
                    data-testid="ads-conversion-platform-select"
                    value={form.platform}
                    disabled={saveMutation.isPending || Boolean(form.destinationId)}
                    onChange={(e) => {
                      const next = e.target.value as AdsConversionPlatform;
                      setForm({
                        ...form,
                        platform: next,
                        ...(next === 'google_offline'
                          ? { testMode: true, accessToken: '', clearSecret: false }
                          : {}),
                      });
                    }}
                  >
                    {ADS_CONVERSION_PLATFORMS.map((p) => (
                      <NativeSelectOption key={p} value={p}>
                        {t(`platforms.${p}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </Field>
              <Field label={t('form.label')}>
                {(control) => (
                  <Input
                    {...control}
                    value={form.label}
                    maxLength={80}
                    disabled={saveMutation.isPending}
                    placeholder={t('form.labelPlaceholder')}
                    onChange={(e) => setForm({ ...form, label: e.target.value })}
                  />
                )}
              </Field>
              <Field label={t('form.pixelId')} hint={t(`form.pixelHint.${form.platform}`)}>
                {(control) => (
                  <Input
                    {...control}
                    value={form.pixelOrDatasetId}
                    maxLength={128}
                    disabled={saveMutation.isPending}
                    placeholder={t('form.pixelPlaceholder')}
                    onChange={(e) => setForm({ ...form, pixelOrDatasetId: e.target.value })}
                  />
                )}
              </Field>
              {form.platform === 'google_offline' && (
                <Field label={t('form.conversionActionId')} hint={t('form.conversionActionHint')}>
                  {(control) => (
                    <Input
                      {...control}
                      value={form.conversionActionId}
                      maxLength={128}
                      disabled={saveMutation.isPending}
                      placeholder="123456789"
                      onChange={(e) => setForm({ ...form, conversionActionId: e.target.value })}
                    />
                  )}
                </Field>
              )}
              {accounts.length > 0 && (
                <Field label={t('form.adAccount')}>
                  {(control) => (
                    <NativeSelect
                      {...control}
                      className="w-full"
                      value={form.adAccountId}
                      disabled={saveMutation.isPending}
                      onChange={(e) => setForm({ ...form, adAccountId: e.target.value })}
                    >
                      <NativeSelectOption value="">{t('form.adAccountNone')}</NativeSelectOption>
                      {accounts.map((acc) => (
                        <NativeSelectOption key={acc.id} value={acc.id}>
                          {acc.name}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  )}
                </Field>
              )}
              <Field
                label={t('form.accessToken')}
                hint={
                  form.platform === 'google_offline'
                    ? t('form.googleStubOnlyHint')
                    : t('form.accessTokenHint')
                }
              >
                {(control) => (
                  <Input
                    {...control}
                    type="password"
                    autoComplete="new-password"
                    data-testid="ads-conversion-token-input"
                    value={form.accessToken}
                    disabled={saveMutation.isPending || form.platform === 'google_offline'}
                    placeholder={form.destinationId ? t('form.tokenKeepPlaceholder') : t('form.tokenOptionalPlaceholder')}
                    onChange={(e) => setForm({ ...form, accessToken: e.target.value, clearSecret: false })}
                  />
                )}
              </Field>
              {form.testMode && (
                <Field label={t('form.testEventCode')} hint={t('form.testEventCodeHint')}>
                  {(control) => (
                    <Input
                      {...control}
                      value={form.testEventCode}
                      maxLength={64}
                      disabled={saveMutation.isPending}
                      placeholder="TEST12345"
                      onChange={(e) => setForm({ ...form, testEventCode: e.target.value })}
                    />
                  )}
                </Field>
              )}
            </div>

            <fieldset className="space-y-2">
              <legend className="text-sm font-medium text-foreground">{t('form.milestonesLegend')}</legend>
              <div className="flex flex-wrap gap-4">
                <label className="inline-flex min-h-11 items-center gap-2 text-sm text-foreground cursor-pointer">
                  <Checkbox
                    checked={form.triggerSalesOrderPaid}
                    disabled={saveMutation.isPending}
                    onCheckedChange={(checked) =>
                      setForm({ ...form, triggerSalesOrderPaid: Boolean(checked) })
                    }
                  />
                  <span>{t('triggers.sales_order')}</span>
                </label>
                <label className="inline-flex min-h-11 items-center gap-2 text-sm text-foreground cursor-pointer">
                  <Checkbox
                    checked={form.triggerDealWon}
                    disabled={saveMutation.isPending}
                    onCheckedChange={(checked) =>
                      setForm({ ...form, triggerDealWon: Boolean(checked) })
                    }
                  />
                  <span>{t('triggers.deal')}</span>
                </label>
                <label className="inline-flex min-h-11 items-center gap-2 text-sm text-foreground cursor-pointer">
                  <Checkbox
                    checked={form.triggerBookingScheduled}
                    disabled={saveMutation.isPending}
                    onCheckedChange={(checked) =>
                      setForm({ ...form, triggerBookingScheduled: Boolean(checked) })
                    }
                  />
                  <span>{t('triggers.booking')}</span>
                </label>
              </div>
            </fieldset>

            <div className="flex flex-wrap gap-4">
              <label className="inline-flex min-h-11 items-center gap-2 text-sm text-foreground cursor-pointer">
                <Checkbox
                  checked={form.platform === 'google_offline' ? true : form.testMode}
                  disabled={saveMutation.isPending || form.platform === 'google_offline'}
                  onCheckedChange={(checked) => setForm({ ...form, testMode: Boolean(checked) })}
                />
                <span>{t('form.testMode')}</span>
              </label>
              <label className="inline-flex min-h-11 items-center gap-2 text-sm text-foreground cursor-pointer">
                <Checkbox
                  checked={form.enabled}
                  disabled={saveMutation.isPending}
                  onCheckedChange={(checked) => setForm({ ...form, enabled: Boolean(checked) })}
                />
                <span>{t('form.enabled')}</span>
              </label>
              {form.destinationId && (
                <label className="inline-flex min-h-11 items-center gap-2 text-sm text-muted-foreground cursor-pointer">
                  <Checkbox
                    checked={form.clearSecret}
                    disabled={saveMutation.isPending}
                    onCheckedChange={(checked) =>
                      setForm({ ...form, clearSecret: Boolean(checked) })
                    }
                  />
                  <span>{t('form.clearSecret')}</span>
                </label>
              )}
            </div>

            {formError && <ErrorText>{formError}</ErrorText>}
            <div className="flex flex-wrap gap-2">
              <Button type="submit" size="lg" className={TOUCH_BUTTON} loading={saveMutation.isPending}>
                {t('form.save')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="lg"
                className={TOUCH_BUTTON}
                disabled={saveMutation.isPending}
                onClick={() => {
                  setFormOpen(false);
                  setFormError(null);
                }}
              >
                {t('form.cancel')}
              </Button>
            </div>
          </form>
        </Card>
      )}

      {/* Destinations list */}
      <div className="space-y-3">
        <h3 className="text-sm font-semibold text-foreground">{t('destinationsTitle')}</h3>
        {destinations.error ? (
          <ErrorText>{errorMessage(destinations.error)}</ErrorText>
        ) : !destinations.data ? (
          <CardSkeleton />
        ) : destList.length === 0 ? (
          <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            {destList.map((dest) => (
              <Card key={dest.id} className="p-4 space-y-3" data-testid={`ads-conversion-dest-${dest.id}`}>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-foreground break-words">{dest.label}</span>
                      <Badge variant="outline">{t(`platforms.${dest.platform}`)}</Badge>
                      <Badge variant={dest.enabled ? 'success' : 'secondary'}>
                        {dest.enabled ? t('state.enabled') : t('state.paused')}
                      </Badge>
                      <Badge variant={dest.testMode ? 'brand' : 'warning'}>
                        {dest.testMode ? (dest.hasSecret ? t('mode.test_event') : t('mode.stub')) : t('mode.live')}
                      </Badge>
                    </div>
                    <p className="text-xs text-muted-foreground break-all">
                      {t('destMeta', {
                        pixel: dest.pixelOrDatasetId,
                        token: dest.hasSecret ? (dest.maskedTokenSuffix ?? '****') : t('tokenStubMode'),
                      })}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap gap-1.5 text-xs">
                  {dest.triggerSalesOrderPaid && <Badge variant="secondary">{t('triggers.sales_order')}</Badge>}
                  {dest.triggerDealWon && <Badge variant="secondary">{t('triggers.deal')}</Badge>}
                  {dest.triggerBookingScheduled && <Badge variant="secondary">{t('triggers.booking')}</Badge>}
                  {dest.consecutiveFailures > 0 && (
                    <Badge variant="destructive">
                      {t('consecutiveFailures', { count: dest.consecutiveFailures })}
                    </Badge>
                  )}
                </div>

                {dest.lastSentAt && (
                  <p className="text-xs text-muted-foreground">
                    {t('lastSent', { when: fmt.dateTime(dest.lastSentAt) })}
                  </p>
                )}

                {canManage && (
                  <div className="flex flex-wrap gap-2 pt-1">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={TOUCH_BUTTON}
                      disabled={!dest.testMode}
                      aria-label={!dest.testMode ? t('actions.sendTestRequiresTestMode') : undefined}
                      loading={sendTestMutation.isPending}
                      onClick={() =>
                        sendTestMutation.mutate({
                          destinationId: dest.id,
                          valueAmount: '100000',
                          currency: 'VND',
                          idempotencyKey: crypto.randomUUID(),
                        })
                      }
                    >
                      {t('actions.sendTest')}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={TOUCH_BUTTON}
                      loading={actionMutation.isPending}
                      onClick={() =>
                        actionMutation.mutate({
                          destinationId: dest.id,
                          action: dest.enabled ? 'pause' : 'resume',
                          idempotencyKey: crypto.randomUUID(),
                        })
                      }
                    >
                      {dest.enabled ? t('actions.pause') : t('actions.resume')}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={TOUCH_BUTTON}
                      onClick={() => openEdit(dest)}
                    >
                      {t('actions.edit')}
                    </Button>
                    <ConfirmDialog
                      destructive
                      title={t('deleteTitle')}
                      description={t('deleteBody', { label: dest.label })}
                      confirm={t('actions.delete')}
                      onConfirm={() =>
                        deleteMutation.mutate({
                          destinationId: dest.id,
                          idempotencyKey: crypto.randomUUID(),
                        })
                      }
                      render={
                        <Button type="button" variant="ghost" size="sm" className={TOUCH_BUTTON} />
                      }
                    >
                      {t('actions.delete')}
                    </ConfirmDialog>
                  </div>
                )}
              </Card>
            ))}
          </div>
        )}
      </div>

      {/* Delivery log */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <h3 className="text-sm font-semibold text-foreground">{t('logTitle')}</h3>
          <div className="flex flex-wrap gap-2">
            {destList.length > 1 && (
              <NativeSelect
                aria-label={t('filterDestination')}
                value={destinationFilter}
                onChange={(e) => setDestinationFilter(e.target.value)}
              >
                <NativeSelectOption value="all">{t('filterAllDestinations')}</NativeSelectOption>
                {destList.map((d) => (
                  <NativeSelectOption key={d.id} value={d.id}>
                    {d.label}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
            <NativeSelect
              aria-label={t('filterStatus')}
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as 'all' | AdsConversionEventStatus)}
            >
              <NativeSelectOption value="all">{t('filterAllStatuses')}</NativeSelectOption>
              {ADS_CONVERSION_EVENT_STATUSES.map((s) => (
                <NativeSelectOption key={s} value={s}>
                  {t(`statuses.${s}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        </div>

        {events.error ? (
          <ErrorText>{errorMessage(events.error)}</ErrorText>
        ) : !events.data ? (
          <TableSkeleton columns={6} />
        ) : eventList.length === 0 ? (
          <Empty title={t('logEmptyTitle')} hint={t('logEmptyHint')} />
        ) : (
          <DataTable
            head={[
              t('columns.event'),
              t('columns.destination'),
              t('columns.value'),
              t('columns.signals'),
              t('columns.status'),
              t('columns.action'),
            ]}
            numeric={[2]}
            scrollFade
          >
            {eventList.map((ev) => (
              <TableRow key={ev.id}>
                <TableCell>
                  <div className="space-y-0.5">
                    <div className="font-medium text-foreground">
                      {ev.eventName} · {t(`sources.${ev.sourceType}`)}
                    </div>
                    <div className="text-xs text-muted-foreground">{fmt.dateTime(ev.eventTime)}</div>
                  </div>
                </TableCell>
                <TableCell>
                  <div className="space-y-0.5">
                    <div className="text-sm text-foreground">{ev.destinationLabel}</div>
                    <div className="text-xs text-muted-foreground">
                      {t(`platforms.${ev.platform}`)} · {t(`mode.${ev.transportMode}`)}
                    </div>
                  </div>
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {fmt.money(ev.valueAmount, ev.currency)}
                </TableCell>
                <TableCell>
                  <div className="flex flex-wrap gap-1">
                    {ev.hasEmailHash && <Badge variant="secondary">{t('signals.email')}</Badge>}
                    {ev.hasPhoneHash && <Badge variant="secondary">{t('signals.phone')}</Badge>}
                    {ev.hasClickId && (
                      <Badge variant="brand">{ev.clickIdKind ?? t('signals.clickId')}</Badge>
                    )}
                    {!ev.hasEmailHash && !ev.hasPhoneHash && !ev.hasClickId && (
                      <span className="text-xs text-muted-foreground">{t('signals.none')}</span>
                    )}
                  </div>
                </TableCell>
                <TableCell>
                  <div className="space-y-1">
                    <Badge variant={statusBadgeVariant(ev.status)}>{t(`statuses.${ev.status}`)}</Badge>
                    {ev.responseSummary && (
                      <p className="text-xs text-muted-foreground max-w-xs break-words">
                        {ev.responseSummary}
                      </p>
                    )}
                  </div>
                </TableCell>
                <TableCell>
                  {canManage && ev.status === 'failed' && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={TOUCH_BUTTON}
                      loading={retryMutation.isPending}
                      onClick={() =>
                        retryMutation.mutate({
                          eventLogId: ev.id,
                          idempotencyKey: crypto.randomUUID(),
                        })
                      }
                    >
                      {t('actions.retry')}
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </DataTable>
        )}
      </div>
    </section>
  );
}

// Contact-level VN PDPL ad conversion consent control (#13108):
// lets owners, admins, and CRM editors record explicit grant or immediate revocation for a person.
export function PartyConversionConsentCard({
  partyId,
  canEdit,
}: {
  partyId: string;
  canEdit: boolean;
}) {
  const t = useTranslations('ads.conversions.consent');
  const fmt = useFormat();

  const consentQuery = useQuery({
    ...orpc.ads.conversionsPartyConsentGet.queryOptions({ input: { partyId } }),
    retry: false,
    staleTime: 30_000,
  });

  const setConsentMutation = useMutation({
    mutationFn: (consentStatus: 'granted' | 'revoked') =>
      client.ads.conversionsPartyConsentSet({
        partyId,
        consentStatus,
        consentSource: 'crm_manual',
        idempotencyKey: crypto.randomUUID(),
      }),
    onSuccess: (updated) => {
      void queryClient.invalidateQueries({
        queryKey: orpc.ads.conversionsPartyConsentGet.queryOptions({ input: { partyId } }).queryKey,
      });
      void queryClient.invalidateQueries({ queryKey: orpc.ads.conversionsHealth.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.ads.conversionsEvents.key() });
      toast(
        updated.consentStatus === 'granted' ? t('grantedToast') : t('revokedToast'),
        'success',
      );
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  if (consentQuery.isPending || consentQuery.error || !consentQuery.data) {
    return null;
  }

  const consent = consentQuery.data;
  const isGranted = consent.consentStatus === 'granted';
  const isRevoked = consent.consentStatus === 'revoked';

  return (
    <Card className="p-4 space-y-3" data-testid="party-conversion-consent-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
        <Badge variant={isGranted ? 'success' : isRevoked ? 'warning' : 'secondary'}>
          {isGranted ? t('status.granted') : isRevoked ? t('status.revoked') : t('status.unset')}
        </Badge>
      </div>
      <p className="text-xs text-muted-foreground">{t('description')}</p>
      {consent.updatedAt && (
        <p className="text-xs text-muted-foreground">
          {t('updatedAt', { when: fmt.dateTime(consent.updatedAt) })}
        </p>
      )}
      {canEdit && (
        <div className="flex flex-wrap gap-2">
          {!isGranted && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={TOUCH_BUTTON}
              data-testid="ads-conversion-consent-grant"
              loading={setConsentMutation.isPending}
              onClick={() => setConsentMutation.mutate('granted')}
            >
              {t('grantAction')}
            </Button>
          )}
          {isGranted && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={TOUCH_BUTTON}
              data-testid="ads-conversion-consent-revoke"
              loading={setConsentMutation.isPending}
              onClick={() => setConsentMutation.mutate('revoked')}
            >
              {t('revokeAction')}
            </Button>
          )}
        </div>
      )}
    </Card>
  );
}
