// SPDX-License-Identifier: AGPL-3.0-only
// Finance UI for per-invoice Tingee Dynamic VietQR / Payment Links and per-partner / per-invoice
// Virtual Accounts (VA) (Issue #9533). Uses native Popover API + .ludy-top-layer (@starting-style),
// CSS Container Queries (@container), prefers-reduced-motion, WCAG 2.2 AA contrast, and >= 44px
// mobile touch targets. Works offline with the sandbox provider and with AI off.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useMemo, useRef, useState, type ToggleEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { PaymentCollectionIntentView, PaymentCollectionReferenceKindKey } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { CopyField } from '@ludy/ui/components/copy-field';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText, MoneyText } from '../ui.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getConfig } from '../../lib/auth.ts';
import { safeQrSvgPath } from '../../lib/qr-svg.ts';
import {
  TINGEE_BANK_CODES,
  bankDisplayName,
  buildReminderCollectionSnippet,
  buildSandboxCollectionLinkPayload,
  buildSandboxVirtualAccountPayload,
  collectionBadgeVariant,
  deriveCollectionTrackingSummary,
  findActiveVirtualAccount,
  isIntentDispatchQueued,
  isVaDispatchQueued,
  normalizeCollectionAmount,
  sanitizeBankAccountName,
  type TingeeBankCode,
} from '../../lib/tingee-collection.ts';

function isSandboxConfigured(): boolean {
  try {
    return Boolean(getConfig().bankFeeds?.sandbox);
  } catch {
    return false;
  }
}

function isLiveTingeeConfigured(): boolean {
  try {
    return Boolean(getConfig().bankFeeds?.tingee);
  } catch {
    return false;
  }
}

export function isPaymentCollectionConfigured(): boolean {
  try {
    const bankFeeds = getConfig().bankFeeds;
    return Boolean(bankFeeds?.tingee || bankFeeds?.sandbox);
  } catch {
    return false;
  }
}

function hasNativePopoverSupport(): boolean {
  return typeof HTMLElement !== 'undefined' && Object.hasOwn(HTMLElement.prototype, 'popover');
}

export interface InvoiceCollectionPanelProps {
  referenceId: string;
  referenceKind?: PaymentCollectionReferenceKindKey | undefined;
  referenceLabel?: string | undefined;
  partyId?: string | null | undefined;
  buyerName?: string | null | undefined;
  amount: string;
  canEdit: boolean;
  sandboxEnabled?: boolean | undefined;
  liveEnabled?: boolean | undefined;
  inline?: boolean | undefined;
  preloadedIntents?: readonly PaymentCollectionIntentView[] | undefined;
  onAppendReminderSnippet?: ((snippet: string) => boolean) | undefined;
}

export function InvoiceCollectionPanel({
  referenceId,
  referenceKind = 'invoice',
  referenceLabel,
  partyId,
  buyerName,
  amount,
  canEdit,
  sandboxEnabled,
  liveEnabled,
  inline = false,
  preloadedIntents,
  onAppendReminderSnippet,
}: InvoiceCollectionPanelProps) {
  const t = useTranslations('tingeeCollection');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const f = useFormat();
  const allowSandbox = sandboxEnabled ?? isSandboxConfigured();
  const allowLive = liveEnabled ?? isLiveTingeeConfigured();
  const useLiveProvider = allowLive;
  const canCreate = canEdit && (allowLive || allowSandbox);
  const supportsNativePopover = hasNativePopoverSupport();
  const popoverId = useId();
  const bankSelectId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  const [opened, setOpened] = useState(inline);
  const [bankCode, setBankCode] = useState<TingeeBankCode>('MB');
  const [appended, setAppended] = useState(false);

  const normalizedAmount = normalizeCollectionAmount(amount);
  const displayRef = referenceLabel?.trim() || referenceId;
  const queryEnabled = inline || opened;
  const hasPreloadedIntents = preloadedIntents !== undefined;
  const preloadedHasQueued = (preloadedIntents ?? []).some((i) => isIntentDispatchQueued(i));

  const intents = useQuery({
    ...orpc.paymentCollection.listIntents.queryOptions({
      input: { referenceId, limit: 20 },
    }),
    enabled: queryEnabled && (!hasPreloadedIntents || preloadedHasQueued),
    refetchInterval: (query) =>
      (query.state.data ?? preloadedIntents ?? []).some((i) => isIntentDispatchQueued(i)) ? 2000 : false,
  });
  const vas = useQuery({
    ...orpc.paymentCollection.listVas.queryOptions({
      input: { referenceId, limit: 10 },
    }),
    enabled: queryEnabled,
    refetchInterval: (query) =>
      (query.state.data ?? []).some((v) => isVaDispatchQueued(v)) ? 2000 : false,
  });

  const effectiveIntents =
    hasPreloadedIntents && !preloadedHasQueued ? preloadedIntents : (intents.data ?? preloadedIntents ?? []);
  const summary = useMemo(
    () => deriveCollectionTrackingSummary(effectiveIntents, amount),
    [effectiveIntents, amount],
  );
  const activeInvoiceVa = useMemo(
    () => findActiveVirtualAccount(vas.data ?? [], 'invoice', referenceId),
    [vas.data, referenceId],
  );

  const createIntent = useMutation(
    orpc.paymentCollection.createIntent.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries({ queryKey: orpc.paymentCollection.listIntents.key() });
      },
    }),
  );

  const requestLiveLink = useMutation(
    orpc.paymentCollection.requestLiveLink.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries({ queryKey: orpc.paymentCollection.listIntents.key() });
      },
    }),
  );

  const cancelIntent = useMutation(
    orpc.paymentCollection.cancelIntent.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries({ queryKey: orpc.paymentCollection.listIntents.key() });
      },
    }),
  );

  const assignVa = useMutation(
    orpc.paymentCollection.assignVa.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries({ queryKey: orpc.paymentCollection.listVas.key() });
      },
    }),
  );

  const requestLiveVa = useMutation(
    orpc.paymentCollection.requestLiveVa.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries({ queryKey: orpc.paymentCollection.listVas.key() });
      },
    }),
  );

  const closeVa = useMutation(
    orpc.paymentCollection.closeVa.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries({ queryKey: orpc.paymentCollection.listVas.key() });
      },
    }),
  );

  const handleCreateLink = () => {
    if (!normalizedAmount) return;
    if (useLiveProvider) {
      requestLiveLink.mutate({
        referenceKind,
        referenceId,
        ...(partyId ? { partyId } : {}),
        amount: normalizedAmount,
        currency: 'VND',
        bankCode,
        description: `Thanh toan hoa don ${displayRef}`.slice(0, 500),
      });
      return;
    }
    const generated = buildSandboxCollectionLinkPayload({
      referenceId,
      amount: normalizedAmount,
      bankCode,
    });
    createIntent.mutate({
      provider: generated.provider,
      referenceKind,
      referenceId,
      ...(partyId ? { partyId } : {}),
      amount: normalizedAmount,
      currency: 'VND',
      bankCode: generated.bankCode,
      description: `Thanh toan hoa don ${displayRef}`.slice(0, 500),
      expiresAt: generated.expiresAt,
      providerIntentId: generated.providerIntentId,
      paymentUrl: generated.paymentUrl,
      qrData: generated.qrData,
      virtualAccountNumber: generated.virtualAccountNumber,
    });
  };

  const handleAssignVa = () => {
    const accountName = sanitizeBankAccountName(buyerName?.trim() || displayRef);
    if (useLiveProvider) {
      requestLiveVa.mutate({
        scopeKind: 'invoice',
        referenceId,
        ...(partyId ? { partyId } : {}),
        accountName,
        bankCode,
        ...(normalizedAmount ? { expectedAmount: normalizedAmount } : {}),
        currency: 'VND',
      });
      return;
    }
    const generated = buildSandboxVirtualAccountPayload({
      scopeKind: 'invoice',
      referenceId,
      accountName: buyerName?.trim() || displayRef,
      bankCode,
    });
    assignVa.mutate({
      provider: generated.provider,
      scopeKind: 'invoice',
      referenceId,
      ...(partyId ? { partyId } : {}),
      accountNumber: generated.accountNumber,
      accountName: generated.accountName,
      bankCode: generated.bankCode,
      providerVaId: generated.providerVaId,
      ...(normalizedAmount ? { expectedAmount: normalizedAmount } : {}),
      currency: 'VND',
    });
  };

  const focusInsidePopover = () => {
    (closeButtonRef.current ?? popoverRef.current)?.focus();
  };

  const handlePopoverToggle = (event: ToggleEvent<HTMLDivElement>) => {
    const raw = event.nativeEvent as Event & { newState?: string };
    const isOpen =
      raw.newState === 'open' ||
      (raw.newState === undefined && (popoverRef.current?.matches?.(':popover-open') ?? false));
    setOpened(isOpen);
    if (isOpen) {
      focusInsidePopover();
      return;
    }
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (!active || active === document.body || popoverRef.current?.contains(active)) {
      triggerRef.current?.focus();
    }
  };

  const togglePopover = () => {
    const el = popoverRef.current as (HTMLDivElement & { togglePopover?: () => void }) | null;
    if (el && typeof el.togglePopover === 'function') {
      el.togglePopover();
      return;
    }
    const next = !opened;
    setOpened(next);
    if (next) {
      queueMicrotask(focusInsidePopover);
    } else {
      triggerRef.current?.focus();
    }
  };

  const closePopover = () => {
    const el = popoverRef.current as (HTMLDivElement & { hidePopover?: () => void }) | null;
    if (el && typeof el.hidePopover === 'function') {
      el.hidePopover();
      triggerRef.current?.focus();
      return;
    }
    setOpened(false);
    triggerRef.current?.focus();
  };

  const activeIntent = summary.activeIntent;
  const qr = activeIntent?.qrData ? safeQrSvgPath(activeIntent.qrData) : null;
  const reminderSnippet = buildReminderCollectionSnippet({
    locale,
    paymentUrl: activeIntent?.paymentUrl ?? null,
    paymentProvider: activeIntent?.provider ?? null,
    va: activeInvoiceVa,
  });

  const panelBody = (
    <div
      className="@container/collection space-y-3 text-left"
      data-testid="invoice-collection-body"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="break-words text-sm font-medium text-foreground">{t('invoice.panelTitle')}</p>
          <p className="mt-0.5 break-words text-xs text-muted-foreground">{t('invoice.panelSubtitle')}</p>
        </div>
        <div className="flex items-center gap-2">
          {summary.badge && (
            <Badge variant={collectionBadgeVariant(summary.badge)} data-testid="invoice-collection-status-badge">
              {t(`status.${summary.badge}`)}
            </Badge>
          )}
          {!inline && (
            <Button
              ref={closeButtonRef}
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 min-w-11 focus-visible:ring-2 focus-visible:ring-ring"
              onClick={closePopover}
              aria-label={t('invoice.closePanel')}
              data-testid="invoice-collection-close"
            >
              ×
            </Button>
          )}
        </div>
      </div>

      {canCreate && (
        <div className="space-y-1">
          <Label htmlFor={bankSelectId} className="text-xs text-muted-foreground">
            {t('invoice.bankLabel')}
          </Label>
          <NativeSelect
            id={bankSelectId}
            className="min-h-11"
            value={bankCode}
            onChange={(e) => setBankCode(e.target.value as TingeeBankCode)}
            data-testid="invoice-collection-bank-select"
          >
            {TINGEE_BANK_CODES.map((b) => (
              <NativeSelectOption key={b.code} value={b.code}>
                {b.code} - {b.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      )}

      {canCreate && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="default"
            size="sm"
            className="min-h-11"
            loading={createIntent.isPending || requestLiveLink.isPending}
            disabled={!normalizedAmount || createIntent.isPending || requestLiveLink.isPending}
            onClick={handleCreateLink}
            data-testid="invoice-create-tingee-link"
          >
            {t('invoice.createLinkButton')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11"
            loading={assignVa.isPending || requestLiveVa.isPending}
            disabled={assignVa.isPending || requestLiveVa.isPending || activeInvoiceVa !== null}
            onClick={handleAssignVa}
            data-testid="invoice-assign-va"
          >
            {t('invoice.assignVaButton')}
          </Button>
          <Badge variant={useLiveProvider ? 'brand' : 'outline'} data-testid="invoice-sandbox-mode-badge">
            {useLiveProvider ? t('invoice.providerTingee') : t('invoice.providerSandbox')}
          </Badge>
        </div>
      )}

      {canCreate && !normalizedAmount && <p className="text-xs text-subtle-foreground">{t('invoice.zeroAmountHint')}</p>}

      {createIntent.error && <ErrorText>{errorMessage(createIntent.error)}</ErrorText>}
      {requestLiveLink.error && <ErrorText>{errorMessage(requestLiveLink.error)}</ErrorText>}
      {cancelIntent.error && <ErrorText>{errorMessage(cancelIntent.error)}</ErrorText>}
      {assignVa.error && <ErrorText>{errorMessage(assignVa.error)}</ErrorText>}
      {requestLiveVa.error && <ErrorText>{errorMessage(requestLiveVa.error)}</ErrorText>}
      {closeVa.error && <ErrorText>{errorMessage(closeVa.error)}</ErrorText>}

      {activeIntent ? (
        <div
          className="rounded-lg border border-border bg-muted/20 p-3 transition-opacity motion-reduce:transition-none"
          data-testid="invoice-active-intent"
        >
          <div className="flex flex-col gap-3 @sm/collection:flex-row @sm/collection:items-start">
            {qr?.ok && (
              <div className="w-fit shrink-0 rounded-lg border border-border bg-image-surface p-2 text-foreground dark:text-background">
                <svg
                  viewBox={qr.viewBox}
                  className="h-28 w-28"
                  role="img"
                  aria-label={t('invoice.qrAlt', { reference: displayRef })}
                  shapeRendering="crispEdges"
                  data-testid="invoice-tingee-qr"
                >
                  <path d={qr.d} fill="currentColor" />
                </svg>
              </div>
            )}
            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <span className="text-xs text-muted-foreground">{t('invoice.amountLabel')}</span>
                  {activeIntent.provider === 'sandbox' && (
                    <Badge variant="outline" data-testid="invoice-intent-sandbox-badge">
                      {t('invoice.providerSandbox')}
                    </Badge>
                  )}
                </div>
                <MoneyText className="text-sm font-semibold text-foreground">
                  {f.money(activeIntent.amount, activeIntent.currency)}
                </MoneyText>
              </div>
              {summary.badge === 'partial' && summary.expectedTotal && (
                <p className="text-xs font-medium text-warning">
                  {t('invoice.paidSoFar', {
                    paid: f.money(summary.paidTotal, activeIntent.currency),
                    expected: f.money(summary.expectedTotal, activeIntent.currency),
                  })}
                </p>
              )}
              {isIntentDispatchQueued(activeIntent) && (
                <p className="text-xs text-muted-foreground" role="status" data-testid="invoice-intent-queued">
                  {t('invoice.dispatchQueued')}
                </p>
              )}
              {activeIntent.dispatchStatus === 'failed' && (
                <p className="text-xs text-destructive" role="alert" data-testid="invoice-intent-failed">
                  {t('invoice.dispatchFailed')}
                </p>
              )}
              {activeIntent.paymentUrl && (
                <CopyField
                  label={t('invoice.paymentUrlLabel')}
                  value={activeIntent.paymentUrl}
                  copyLabel={t('copy')}
                  copiedLabel={t('copied')}
                  inputTestId="invoice-payment-url-input"
                />
              )}
              {activeIntent.virtualAccountNumber && (
                <CopyField
                  label={t('invoice.vaNumberLabel')}
                  value={activeIntent.virtualAccountNumber}
                  copyLabel={t('copy')}
                  copiedLabel={t('copied')}
                  inputTestId="invoice-intent-va-input"
                />
              )}
              {activeIntent.expiresAt && (
                <p className="text-xs text-subtle-foreground">
                  {t('invoice.expiresAt', { date: f.date(activeIntent.expiresAt) })}
                </p>
              )}
              {canEdit && activeIntent.status === 'pending' && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="min-h-11 text-destructive"
                  loading={cancelIntent.isPending}
                  onClick={() => cancelIntent.mutate({ intentId: activeIntent.id })}
                  data-testid="invoice-cancel-intent"
                >
                  {t('invoice.cancelIntentButton')}
                </Button>
              )}
            </div>
          </div>
        </div>
      ) : (
        !activeInvoiceVa && (
          <p className="text-xs text-subtle-foreground" data-testid="invoice-collection-empty">
            {canCreate ? t('invoice.emptyHint') : t('invoice.emptyReadOnlyHint')}
          </p>
        )
      )}

      {activeInvoiceVa && (
        <div
          className="space-y-2 rounded-lg border border-border bg-muted/20 p-3"
          data-testid="invoice-active-va"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 break-words text-xs font-medium text-foreground">
              {bankDisplayName(activeInvoiceVa.bankCode)} ({activeInvoiceVa.bankCode})
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {activeInvoiceVa.provider === 'sandbox' && (
                <Badge variant="outline">{t('invoice.providerSandbox')}</Badge>
              )}
              <Badge variant="brand">{t(`status.${activeInvoiceVa.status}`)}</Badge>
            </div>
          </div>
          {isVaDispatchQueued(activeInvoiceVa) ? (
            <p className="text-xs text-muted-foreground" role="status" data-testid="invoice-va-queued">
              {t('invoice.dispatchQueued')}
            </p>
          ) : (
            <CopyField
              label={t('invoice.vaNumberLabel')}
              value={activeInvoiceVa.accountNumber}
              copyLabel={t('copy')}
              copiedLabel={t('copied')}
              inputTestId="invoice-va-number-input"
            />
          )}
          <p className="text-xs text-subtle-foreground">
            {t('invoice.vaNameLabel')}: <span className="font-medium text-foreground">{activeInvoiceVa.accountName}</span>
          </p>
          {canEdit && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 text-destructive"
              loading={closeVa.isPending}
              onClick={() => closeVa.mutate({ vaAssignmentId: activeInvoiceVa.id })}
              data-testid="invoice-close-va"
            >
              {t('invoice.closeVaButton')}
            </Button>
          )}
        </div>
      )}

      {onAppendReminderSnippet && reminderSnippet && (
        <div className="space-y-1.5 rounded-lg border border-border bg-muted/10 p-2.5">
          <p className="text-xs font-medium text-foreground">{t('invoice.lyNoteTitle')}</p>
          <p className="text-xs text-subtle-foreground">{t('invoice.lyNoteBody')}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11"
            onClick={() => {
              if (onAppendReminderSnippet(reminderSnippet)) {
                setAppended(true);
              }
            }}
            data-testid="invoice-append-reminder-snippet"
          >
            {t('invoice.appendToReminder')}
          </Button>
          {appended && (
            <p className="text-xs text-positive" role="status">
              {t('invoice.appendedNotice')}
            </p>
          )}
        </div>
      )}

      <p className="text-xs text-subtle-foreground">{t('invoice.approvalNote')}</p>
    </div>
  );

  if (inline) {
    return (
      <div className="mt-3 rounded-xl border border-border bg-muted/10 p-3.5" data-testid="invoice-collection-inline">
        {panelBody}
      </div>
    );
  }

  if (!canCreate && effectiveIntents.length === 0) {
    return null;
  }

  const fallbackVisibilityClass = supportsNativePopover
    ? ''
    : opened
      ? 'fixed inset-x-4 top-1/2 z-50 -translate-y-1/2 block scale-100 opacity-100'
      : 'hidden';

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {summary.badge && (
        <Badge variant={collectionBadgeVariant(summary.badge)} data-testid="invoice-row-collection-badge">
          {t(`status.${summary.badge}`)}
        </Badge>
      )}
      <Button
        ref={triggerRef}
        type="button"
        variant="outline"
        size="sm"
        className="min-h-11"
        onClick={togglePopover}
        aria-expanded={opened}
        aria-controls={popoverId}
        aria-label={t('invoice.triggerAria', { reference: displayRef })}
        data-testid="invoice-collection-trigger"
      >
        {t('invoice.triggerLabel')}
      </Button>
      <div
        ref={popoverRef}
        id={popoverId}
        popover="auto"
        tabIndex={-1}
        onToggle={handlePopoverToggle}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            closePopover();
          }
        }}
        className={`ludy-top-layer m-auto w-[min(92vw,28rem)] max-h-[85dvh] overflow-y-auto rounded-xl border border-border bg-popover p-4 text-popover-foreground shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none ${fallbackVisibilityClass}`.trim()}
        data-testid="invoice-collection-popover"
      >
        {panelBody}
      </div>
    </span>
  );
}

export interface PartnerVirtualAccountCardProps {
  partyId: string;
  partyName: string;
  canEdit: boolean;
  sandboxEnabled?: boolean | undefined;
  liveEnabled?: boolean | undefined;
  onAppendReminderSnippet?: ((snippet: string) => boolean) | undefined;
}

export function PartnerVirtualAccountCard({
  partyId,
  partyName,
  canEdit,
  sandboxEnabled,
  liveEnabled,
  onAppendReminderSnippet,
}: PartnerVirtualAccountCardProps) {
  const t = useTranslations('tingeeCollection');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const allowSandbox = sandboxEnabled ?? isSandboxConfigured();
  const allowLive = liveEnabled ?? isLiveTingeeConfigured();
  const useLiveProvider = allowLive;
  const canCreate = canEdit && (allowLive || allowSandbox);
  const headingId = useId();
  const bankId = useId();
  const accountNameId = useId();

  const [bankCode, setBankCode] = useState<TingeeBankCode>('MB');
  const [accountName, setAccountName] = useState(() => sanitizeBankAccountName(partyName));
  const [appended, setAppended] = useState(false);

  const vas = useQuery({
    ...orpc.paymentCollection.listVas.queryOptions({
      input: { referenceId: partyId, limit: 10 },
    }),
    refetchInterval: (query) =>
      (query.state.data ?? []).some((v) => isVaDispatchQueued(v)) ? 2000 : false,
  });

  const activeVa = useMemo(
    () => findActiveVirtualAccount(vas.data ?? [], 'partner', partyId),
    [vas.data, partyId],
  );

  const assignVa = useMutation(
    orpc.paymentCollection.assignVa.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries({ queryKey: orpc.paymentCollection.listVas.key() });
      },
    }),
  );

  const requestLiveVa = useMutation(
    orpc.paymentCollection.requestLiveVa.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries({ queryKey: orpc.paymentCollection.listVas.key() });
      },
    }),
  );

  const closeVa = useMutation(
    orpc.paymentCollection.closeVa.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries({ queryKey: orpc.paymentCollection.listVas.key() });
      },
    }),
  );

  const handleAssign = () => {
    const cleanName = sanitizeBankAccountName(accountName.trim() || partyName);
    if (useLiveProvider) {
      requestLiveVa.mutate({
        scopeKind: 'partner',
        referenceId: partyId,
        partyId,
        accountName: cleanName,
        bankCode,
        currency: 'VND',
      });
      return;
    }
    const generated = buildSandboxVirtualAccountPayload({
      scopeKind: 'partner',
      referenceId: partyId,
      accountName: accountName.trim() || partyName,
      bankCode,
    });
    assignVa.mutate({
      provider: generated.provider,
      scopeKind: 'partner',
      referenceId: partyId,
      partyId,
      accountNumber: generated.accountNumber,
      accountName: generated.accountName,
      bankCode: generated.bankCode,
      providerVaId: generated.providerVaId,
      currency: 'VND',
    });
  };

  return (
    <Card
      className="@container/partner-va block p-4 transition-colors motion-reduce:transition-none"
      role="region"
      aria-labelledby={headingId}
      data-testid={`partner-va-card-${partyId}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <h4 id={headingId} className="break-words text-sm font-medium text-foreground">
            {t('partnerVa.title')}
          </h4>
          <p className="mt-0.5 break-words text-xs text-muted-foreground">{t('partnerVa.subtitle')}</p>
        </div>
        {activeVa && (
          <Badge variant="brand" data-testid="partner-va-status-badge">
            {t(`status.${activeVa.status}`)}
          </Badge>
        )}
      </div>

      {activeVa ? (
        <div className="mt-3 space-y-2.5" data-testid="partner-va-active">
          <p className="text-xs font-medium text-foreground">{t('partnerVa.activeHeading')}</p>
          <div className="grid grid-cols-1 gap-2 @sm/partner-va:grid-cols-2">
            <div className="min-w-0 break-words text-xs text-subtle-foreground">
              {t('partnerVa.bankLabel')}: <span className="font-medium text-foreground">{bankDisplayName(activeVa.bankCode)} ({activeVa.bankCode})</span>
            </div>
            <div className="min-w-0 break-words text-xs text-subtle-foreground">
              {t('partnerVa.accountNameLabel')}: <span className="font-medium text-foreground">{activeVa.accountName}</span>
            </div>
          </div>
          {isVaDispatchQueued(activeVa) ? (
            <p className="text-xs text-muted-foreground" role="status" data-testid="partner-va-queued">
              {t('invoice.dispatchQueued')}
            </p>
          ) : (
            <CopyField
              label={t('partnerVa.numberLabel')}
              value={activeVa.accountNumber}
              copyLabel={t('copy')}
              copiedLabel={t('copied')}
              inputTestId="partner-va-number-input"
            />
          )}
          <p className="text-xs text-subtle-foreground">
            {t('partnerVa.providerTag', {
              provider: activeVa.provider === 'sandbox' ? t('invoice.providerSandbox') : t('invoice.providerTingee'),
            })}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            {onAppendReminderSnippet && activeVa.provider === 'tingee' && !isVaDispatchQueued(activeVa) && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                onClick={() => {
                  const snippet = buildReminderCollectionSnippet({ locale, va: activeVa });
                  if (snippet && onAppendReminderSnippet(snippet)) {
                    setAppended(true);
                  }
                }}
                data-testid="partner-va-append-reminder"
              >
                {t('invoice.appendToReminder')}
              </Button>
            )}
            {canEdit && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="min-h-11 text-destructive"
                loading={closeVa.isPending}
                onClick={() => closeVa.mutate({ vaAssignmentId: activeVa.id })}
                data-testid="partner-va-close-button"
              >
                {t('partnerVa.closeButton')}
              </Button>
            )}
          </div>
          {appended && (
            <p className="text-xs text-positive" role="status">
              {t('invoice.appendedNotice')}
            </p>
          )}
        </div>
      ) : (
        <div className="mt-3 space-y-3" data-testid="partner-va-empty">
          <p className="text-xs text-subtle-foreground">
            {canCreate ? t('partnerVa.noneHint') : t('partnerVa.noneReadOnlyHint')}
          </p>
          {canCreate && (
            <div className="grid grid-cols-1 gap-2 @sm/partner-va:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor={bankId} className="text-xs text-muted-foreground">
                  {t('partnerVa.bankLabel')}
                </Label>
                <NativeSelect
                  id={bankId}
                  className="min-h-11"
                  value={bankCode}
                  onChange={(e) => setBankCode(e.target.value as TingeeBankCode)}
                  data-testid="partner-va-bank-select"
                >
                  {TINGEE_BANK_CODES.map((b) => (
                    <NativeSelectOption key={b.code} value={b.code}>
                      {b.code} - {b.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1">
                <Label htmlFor={accountNameId} className="text-xs text-muted-foreground">
                  {t('partnerVa.accountNameLabel')}
                </Label>
                <Input
                  id={accountNameId}
                  className="min-h-11"
                  maxLength={160}
                  value={accountName}
                  onChange={(e) => setAccountName(e.target.value)}
                  data-testid="partner-va-name-input"
                />
              </div>
            </div>
          )}
          {canCreate && (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                loading={assignVa.isPending || requestLiveVa.isPending}
                disabled={assignVa.isPending || requestLiveVa.isPending}
                onClick={handleAssign}
                data-testid="partner-va-assign-button"
              >
                {t('partnerVa.assignButton')}
              </Button>
              <Badge variant={useLiveProvider ? 'brand' : 'outline'}>
                {useLiveProvider ? t('invoice.providerTingee') : t('invoice.providerSandbox')}
              </Badge>
            </div>
          )}
        </div>
      )}

      {assignVa.error && <ErrorText>{errorMessage(assignVa.error)}</ErrorText>}
      {requestLiveVa.error && <ErrorText>{errorMessage(requestLiveVa.error)}</ErrorText>}
      {closeVa.error && <ErrorText>{errorMessage(closeVa.error)}</ErrorText>}
      <p className="mt-3 text-xs text-subtle-foreground">{t('partnerVa.approvalNote')}</p>
    </Card>
  );
}
