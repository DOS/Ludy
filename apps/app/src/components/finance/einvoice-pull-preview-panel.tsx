// SPDX-License-Identifier: AGPL-3.0-only
// Read-only Vietnamese e-invoice pull preview panel (Wave 33-3, Refs #13540).
// Strictly preview-only: zero auto-write, zero auto-post, zero credential exposure.
// Desktop (>= md / 1440px): semantic sticky-header <table> inside a keyboard-scrollable named region.
// Mobile (< md / 375px): stacked accessible cards with zero horizontal overflow.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  EINVOICE_PULL_PREVIEW_PROVIDER_IDS,
  type EInvoiceConnection,
  type EInvoicePullPreviewDirection,
  type EInvoicePullPreviewProviderId,
  type EInvoicePullPreviewResult,
  type EInvoicePullProviderState,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { client, orpc } from '../../lib/api.ts';
import { formatMoney } from '../../lib/format.ts';
import { EinvoiceLifecycleBadge } from './einvoice-lifecycle-badge.tsx';

function safeErrorCode(raw: string | null | undefined): string {
  if (!raw) return 'unavailable';
  const trimmed = raw.trim();
  return /^[A-Za-z0-9_]{1,64}$/.test(trimmed) ? trimmed : 'unavailable';
}

function providersFromConnections(
  connections: readonly EInvoiceConnection[] | undefined,
  legalEntityId: string | undefined,
): EInvoicePullProviderState[] {
  const scoped = connections
    ? connections.filter((c) => !legalEntityId || c.legalEntityId === legalEntityId)
    : [];
  return EINVOICE_PULL_PREVIEW_PROVIDER_IDS.map((id) => {
    const matches = scoped.filter((c) => c.provider === id);
    const conn = matches.find((c) => c.status === 'active') ?? matches[0];
    return {
      id,
      configured: conn?.status === 'active',
      connectionStatus: conn?.status ?? 'unconfigured',
      lastTestedAt: conn?.lastTestedAt ?? null,
    };
  });
}

function formatInvoiceDisplay(symbol: string, number: string): string {
  const parts = [symbol.trim(), number.trim()].filter((p) => p.length > 0);
  return parts.join(' · ') || '-';
}

function defaultProviderList(): EInvoicePullProviderState[] {
  return EINVOICE_PULL_PREVIEW_PROVIDER_IDS.map((id) => ({
    id,
    configured: false,
    connectionStatus: 'unconfigured',
    lastTestedAt: null,
  }));
}

function providerStatusVariant(state: EInvoicePullProviderState): 'success' | 'warning' | 'destructive' | 'outline' {
  if (state.connectionStatus === 'active') return 'success';
  if (state.connectionStatus === 'expired') return 'warning';
  if (state.connectionStatus === 'error') return 'destructive';
  return 'outline';
}

function providerStatusIcon(state: EInvoicePullProviderState) {
  if (state.connectionStatus === 'active') return <ProjectIcon name="check" className="size-3 shrink-0" />;
  if (state.connectionStatus === 'expired') return <ProjectIcon name="clock" className="size-3 shrink-0" />;
  if (state.connectionStatus === 'error') return <ProjectIcon name="alertTriangle" className="size-3 shrink-0" />;
  return <NavIcon name="info" className="size-3 shrink-0" />;
}

export interface EinvoicePullPreviewViewProps {
  slug: string;
  canManage: boolean;
  provider: EInvoicePullPreviewProviderId;
  direction: EInvoicePullPreviewDirection;
  fromDate: string;
  toDate: string;
  onProviderChange?: ((next: EInvoicePullPreviewProviderId) => void) | undefined;
  onDirectionChange?: ((next: EInvoicePullPreviewDirection) => void) | undefined;
  onFromDateChange?: ((next: string) => void) | undefined;
  onToDateChange?: ((next: string) => void) | undefined;
  onSubmitPreview?: (() => void) | undefined;
  initialProviders?: readonly EInvoicePullProviderState[] | undefined;
  result?: EInvoicePullPreviewResult | null | undefined;
  loading?: boolean | undefined;
  invalidRange?: boolean | undefined;
  transportErrorCode?: string | null | undefined;
}

export function EinvoicePullPreviewView({
  slug,
  canManage,
  provider,
  direction,
  fromDate,
  toDate,
  onProviderChange,
  onDirectionChange,
  onFromDateChange,
  onToDateChange,
  onSubmitPreview,
  initialProviders,
  result = null,
  loading = false,
  invalidRange = false,
  transportErrorCode = null,
}: EinvoicePullPreviewViewProps) {
  const t = useTranslations('einvoicePull');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const providerSelectId = useId();
  const directionSelectId = useId();
  const fromInputId = useId();
  const toInputId = useId();
  const captionId = useId();

  const providers =
    result?.providers && result.providers.length > 0
      ? result.providers
      : initialProviders && initialProviders.length > 0
        ? initialProviders
        : defaultProviderList();
  const selectedMeta =
    providers.find((p) => p.id === provider) ?? {
      id: provider,
      configured: false,
      connectionStatus: 'unconfigured' as const,
      lastTestedAt: null,
    };
  const anyConfigured = providers.some((p) => p.configured);

  return (
    <Card
      className="block space-y-4 p-4"
      role="region"
      aria-label={t('title')}
      data-testid="einvoice-pull-preview-panel"
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
            <Badge
              variant="outline"
              className="h-auto shrink-0 self-start gap-1 whitespace-nowrap py-0.5 text-xs"
              data-testid="einvoice-pull-readonly-badge"
            >
              <NavIcon name="info" className="size-3 shrink-0" />
              <span>{t('readOnlyBadge')}</span>
            </Badge>
          </div>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        <Badge
          variant={providerStatusVariant(selectedMeta)}
          className="h-auto shrink-0 self-start gap-1 whitespace-nowrap py-0.5 text-xs"
          data-testid="einvoice-pull-selected-provider-status"
        >
          {providerStatusIcon(selectedMeta)}
          <span>{t(`connectionState.${selectedMeta.connectionStatus}`)}</span>
        </Badge>
      </div>

      <p className="text-xs text-muted-foreground" data-testid="einvoice-pull-no-autowrite-note">
        {t('noAutoWriteNote')}
      </p>

      <div
        role="group"
        aria-label={t('controlsLabel')}
        className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-[minmax(12rem,1.6fr)_minmax(9.5rem,1fr)_minmax(8.5rem,1fr)_minmax(8.5rem,1fr)_auto] xl:items-end"
      >
        <div className="flex min-w-0 flex-col gap-1">
          <Label htmlFor={providerSelectId} className="text-xs font-normal text-muted-foreground">
            {t('providerLabel')}
          </Label>
          <NativeSelect
            id={providerSelectId}
            className="w-full min-h-11 [&_select]:min-h-11"
            value={provider}
            onChange={(e) => onProviderChange?.(e.target.value as EInvoicePullPreviewProviderId)}
            data-testid="einvoice-pull-provider-select"
          >
            {providers.map((p) => (
              <NativeSelectOption key={p.id} value={p.id}>
                {`${t(`providers.${p.id}`)} (${t(`connectionState.${p.connectionStatus}`)})`}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <div className="flex min-w-0 flex-col gap-1">
          <Label htmlFor={directionSelectId} className="text-xs font-normal text-muted-foreground">
            {t('directionLabel')}
          </Label>
          <NativeSelect
            id={directionSelectId}
            className="w-full min-h-11 [&_select]:min-h-11"
            value={direction}
            onChange={(e) => onDirectionChange?.(e.target.value as EInvoicePullPreviewDirection)}
            data-testid="einvoice-pull-direction-select"
          >
            <NativeSelectOption value="purchase">{t('directionPurchase')}</NativeSelectOption>
            <NativeSelectOption value="sale">{t('directionSale')}</NativeSelectOption>
          </NativeSelect>
        </div>

        <div className="flex min-w-0 flex-col gap-1">
          <Label htmlFor={fromInputId} className="text-xs font-normal text-muted-foreground">
            {t('fromDateLabel')}
          </Label>
          <Input
            id={fromInputId}
            type="date"
            className="min-h-11 w-full tabular-nums"
            value={fromDate}
            onChange={(e) => onFromDateChange?.(e.target.value)}
            data-testid="einvoice-pull-from-date"
          />
        </div>

        <div className="flex min-w-0 flex-col gap-1">
          <Label htmlFor={toInputId} className="text-xs font-normal text-muted-foreground">
            {t('toDateLabel')}
          </Label>
          <Input
            id={toInputId}
            type="date"
            className="min-h-11 w-full tabular-nums"
            value={toDate}
            onChange={(e) => onToDateChange?.(e.target.value)}
            data-testid="einvoice-pull-to-date"
          />
        </div>

        <Button
          type="button"
          className="min-h-11 w-full focus-visible:ring-2 focus-visible:ring-ring lg:w-auto"
          loading={loading}
          disabled={loading || invalidRange || !fromDate || !toDate}
          aria-label={t('previewAria')}
          onClick={() => onSubmitPreview?.()}
          data-testid="einvoice-pull-preview-submit"
        >
          {t('previewButton')}
        </Button>
      </div>

      {invalidRange && (
        <p className="text-xs text-destructive" role="alert" data-testid="einvoice-pull-invalid-range">
          {t('states.invalidRange')}
        </p>
      )}

      {loading && (
        <div aria-busy="true" className="space-y-2" data-testid="einvoice-pull-loading">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      )}

      {!loading && result && result.state === 'unconfigured' && (
        <div
          className="rounded-lg border border-dashed border-border bg-muted/20 p-4 space-y-2"
          role="status"
          data-testid="einvoice-pull-unconfigured"
        >
          <div className="flex flex-wrap items-center gap-2">
            <NavIcon name="settingsConnections" className="size-4 text-muted-foreground" />
            <p className="text-sm font-medium text-foreground">{t('states.unconfiguredTitle')}</p>
          </div>
          <p className="text-sm text-muted-foreground">
            {anyConfigured
              ? t('states.unconfiguredSelectedBody', { provider: t(`providers.${provider}`) })
              : t('states.unconfiguredBody')}
          </p>
          {canManage ? (
            <Link
              to="/$slug/settings/integrations"
              params={{ slug }}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium text-link hover:bg-muted/60 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid="einvoice-pull-open-integrations"
            >
              <span>{t('states.manageConnections')}</span>
            </Link>
          ) : (
            <p className="text-xs text-subtle-foreground">{t('states.askAdmin')}</p>
          )}
        </div>
      )}

      {!loading && result && result.state === 'unavailable' && (
        <Alert data-testid="einvoice-pull-unavailable">
          <NavIcon name="info" className="size-4 shrink-0" />
          <AlertTitle>{t('states.unavailableTitle')}</AlertTitle>
          <AlertDescription>{t('states.unavailableBody')}</AlertDescription>
        </Alert>
      )}

      {!loading && !result && transportErrorCode && (
        <Alert variant="destructive" data-testid="einvoice-pull-error">
          <ProjectIcon name="alertTriangle" className="size-4 shrink-0" />
          <AlertTitle>{t('states.errorTitle')}</AlertTitle>
          <AlertDescription>{t('states.errorBody', { code: safeErrorCode(transportErrorCode) })}</AlertDescription>
        </Alert>
      )}

      {!loading && result && result.state === 'error' && (
        <Alert variant="destructive" data-testid="einvoice-pull-error">
          <ProjectIcon name="alertTriangle" className="size-4 shrink-0" />
          <AlertTitle>{t('states.errorTitle')}</AlertTitle>
          <AlertDescription>
            {t('states.errorBody', { code: safeErrorCode(result.errorCode) })}
          </AlertDescription>
        </Alert>
      )}

      {!loading && result && result.state === 'ok' && (
        <div className="space-y-3" data-testid="einvoice-pull-results">
          <p className="text-xs text-muted-foreground" role="status" aria-live="polite">
            {t('summaryCount', { count: String(result.items.length) })}
          </p>

          {result.items.length === 0 ? (
            <div
              className="rounded-lg border border-border bg-muted/20 p-4 space-y-1"
              data-testid="einvoice-pull-empty"
            >
              <p className="text-sm font-medium text-foreground">{t('states.emptyTitle')}</p>
              <p className="text-xs text-muted-foreground">{t('states.emptyBody')}</p>
            </div>
          ) : (
            <>
              {/* Desktop table (>= md / 1440px): sticky header inside keyboard-scrollable named region */}
              <div className="hidden md:block" data-testid="einvoice-pull-desktop-table">
                <Table
                  container={{
                    tabIndex: 0,
                    role: 'region',
                    'aria-labelledby': captionId,
                    className: 'max-h-[28rem] overflow-auto rounded-lg border border-border',
                  }}
                >
                  <TableCaption id={captionId} className="sr-only">
                    {t('tableCaption')}
                  </TableCaption>
                  <TableHeader className="sticky top-0 z-10 bg-muted/95">
                    <TableRow>
                      <TableHead scope="col" className="text-muted-foreground">
                        {t('columns.invoice')}
                      </TableHead>
                      <TableHead scope="col" className="text-muted-foreground">
                        {t('columns.issueDate')}
                      </TableHead>
                      <TableHead scope="col" className="text-muted-foreground">
                        {t('columns.sellerTaxCode')}
                      </TableHead>
                      <TableHead scope="col" className="text-right text-muted-foreground">
                        {t('columns.total')}
                      </TableHead>
                      <TableHead scope="col" className="text-muted-foreground">
                        {t('columns.status')}
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {result.items.map((item) => (
                      <TableRow key={`${item.provider}:${item.providerRef}:${item.symbol}:${item.number}`}>
                        <TableHead scope="row" className="font-mono text-xs font-medium tabular-nums text-foreground">
                          {formatInvoiceDisplay(item.symbol, item.number)}
                        </TableHead>
                        <TableCell className="text-xs text-muted-foreground">
                          {item.issueDate}
                        </TableCell>
                        <TableCell className="font-mono text-xs text-muted-foreground">
                          {item.sellerTaxCode}
                        </TableCell>
                        <TableCell className="text-right font-medium text-foreground">
                          {formatMoney(item.total, locale, item.currency)}
                        </TableCell>
                        <TableCell>
                          <EinvoiceLifecycleBadge status={item.status} />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>

              {/* Mobile stacked cards (< md / 375px): zero horizontal overflow */}
              <ul
                role="list"
                aria-label={t('tableRegionLabel')}
                className="space-y-2.5 md:hidden"
                data-testid="einvoice-pull-mobile-cards"
              >
                {result.items.map((item) => (
                  <li
                    key={`${item.provider}:${item.providerRef}:${item.symbol}:${item.number}`}
                    className="rounded-lg border border-border bg-card p-3 space-y-2"
                    data-testid="einvoice-pull-mobile-card"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <span className="min-w-0 break-words font-mono text-sm font-medium tabular-nums text-foreground">
                        {formatInvoiceDisplay(item.symbol, item.number)}
                      </span>
                      <EinvoiceLifecycleBadge status={item.status} />
                    </div>
                    <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5 text-xs">
                      <div>
                        <dt className="text-subtle-foreground">{t('columns.issueDate')}</dt>
                        <dd className="tabular-nums text-foreground">{item.issueDate}</dd>
                      </div>
                      <div className="text-right">
                        <dt className="text-subtle-foreground">{t('columns.total')}</dt>
                        <dd className="font-medium tabular-nums text-foreground">
                          {formatMoney(item.total, locale, item.currency)}
                        </dd>
                      </div>
                      <div className="col-span-2">
                        <dt className="text-subtle-foreground">{t('columns.sellerTaxCode')}</dt>
                        <dd className="font-mono tabular-nums text-muted-foreground">{item.sellerTaxCode}</dd>
                      </div>
                    </dl>
                  </li>
                ))}
              </ul>
            </>
          )}

          {result.truncated && (
            <p className="text-xs text-warning" data-testid="einvoice-pull-truncated-note">
              {t('states.truncatedNote', { count: String(result.items.length) })}
            </p>
          )}
        </div>
      )}
    </Card>
  );
}

export interface EinvoicePullPreviewPanelProps {
  slug: string;
  legalEntityId?: string | undefined;
  defaultDirection: EInvoicePullPreviewDirection;
  defaultFromDate: string;
  defaultToDate: string;
  canManage: boolean;
}

export function EinvoicePullPreviewPanel({
  slug,
  legalEntityId,
  defaultDirection,
  defaultFromDate,
  defaultToDate,
  canManage,
}: EinvoicePullPreviewPanelProps) {
  const connectionsQuery = useQuery(orpc.einvoice.connections.list.queryOptions());
  const initialProviders = useMemo(
    () => providersFromConnections(connectionsQuery.data, legalEntityId),
    [connectionsQuery.data, legalEntityId],
  );
  const [provider, setProvider] = useState<EInvoicePullPreviewProviderId>(EINVOICE_PULL_PREVIEW_PROVIDER_IDS[0]);
  const [userPickedProvider, setUserPickedProvider] = useState(false);
  const [direction, setDirection] = useState<EInvoicePullPreviewDirection>(defaultDirection);
  const [fromDate, setFromDate] = useState(defaultFromDate);
  const [toDate, setToDate] = useState(defaultToDate);

  useEffect(() => {
    if (userPickedProvider) return;
    const firstActive = initialProviders.find((p) => p.configured);
    if (firstActive && firstActive.id !== provider) {
      setProvider(firstActive.id);
    }
  }, [initialProviders, provider, userPickedProvider]);

  const invalidRange = Boolean(fromDate && toDate && fromDate > toDate);

  const previewMutation = useMutation<EInvoicePullPreviewResult>({
    mutationFn: () =>
      client.financeEinvoicePull.preview({
        ...(legalEntityId ? { legalEntityId } : {}),
        provider,
        direction,
        fromDate,
        toDate,
      }),
  });

  const transportErrorCode = (() => {
    const err = previewMutation.error as { code?: unknown } | null;
    if (!err) return null;
    return safeErrorCode(typeof err.code === 'string' ? err.code : null);
  })();

  return (
    <EinvoicePullPreviewView
      slug={slug}
      canManage={canManage}
      provider={provider}
      direction={direction}
      fromDate={fromDate}
      toDate={toDate}
      initialProviders={initialProviders}
      onProviderChange={(next) => {
        setUserPickedProvider(true);
        setProvider(next);
        previewMutation.reset();
      }}
      onDirectionChange={(next) => {
        setDirection(next);
        previewMutation.reset();
      }}
      onFromDateChange={(next) => {
        setFromDate(next);
        previewMutation.reset();
      }}
      onToDateChange={(next) => {
        setToDate(next);
        previewMutation.reset();
      }}
      onSubmitPreview={() => {
        if (!invalidRange) previewMutation.mutate();
      }}
      result={previewMutation.data ?? null}
      loading={previewMutation.isPending}
      invalidRange={invalidRange}
      transportErrorCode={transportErrorCode}
    />
  );
}
