// SPDX-License-Identifier: AGPL-3.0-only
// Client Portal BYO Zalo ZNS Settings & Per-Party PDPL Consent Dialog (Wave 36B Slice 2, #11178).
// Disabled by default ($0 self-host parity). Sensitive ZNS changes require Owner + fresh MFA step-up.
// Per-client-party PDPL ZNS consent confirm/revoke fails closed on revocation.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  PORTAL_ZNS_CONSENT_VERSION,
  type PortalMessagingSettings,
  type PortalMessagingSettingsSetInput,
  type PortalNotificationRecipient,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StepUpPrompt } from '../two-factor.tsx';
import { ErrorText } from '../ui.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, isStepUpRequired, orpc } from '../../lib/api.ts';
import { invalidateProjectPortalQueries } from '../../lib/project-portal-admin.ts';
import {
  capturePortalNotificationContext,
  isPortalNotificationContextCurrent,
  isValidVndDecimalInput,
  isValidZnsTemplateIdInput,
  type PortalNotificationMutationContext,
} from '../../lib/project-portal-notifications.ts';
import { toast } from '../../lib/toast.ts';

export interface PortalZnsSettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  portalLinkId: string;
  settings: PortalMessagingSettings | null;
  partyRecipients: readonly PortalNotificationRecipient[];
}

export function PortalZnsSettingsDialog({
  open,
  onOpenChange,
  projectId,
  portalLinkId,
  settings,
  partyRecipients,
}: PortalZnsSettingsDialogProps) {
  const t = useTranslations('projects.portal.notifications');
  const tc = useTranslations('common');
  const f = useFormat();
  const queryClient = useQueryClient();
  const idPrefix = useId();

  const selectionKey = `${projectId}:${portalLinkId}`;
  const activeSelectionRef = useRef(selectionKey);
  activeSelectionRef.current = selectionKey;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const canManage = Boolean(settings?.canManage);
  const canManageZns = Boolean(settings?.canManageZns);
  const zaloConnections = Array.isArray(settings?.zaloConnections) ? settings.zaloConnections : [];

  const [znsEnabled, setZnsEnabled] = useState(Boolean(settings?.znsEnabled));
  const [znsConnId, setZnsConnId] = useState(settings?.znsChannelConnectionId ?? '');
  const [deliverableTpl, setDeliverableTpl] = useState(settings?.znsDeliverableTemplateId ?? '');
  const [changeOrderTpl, setChangeOrderTpl] = useState(settings?.znsChangeOrderTemplateId ?? '');
  const [docRequestTpl, setDocRequestTpl] = useState(settings?.znsDocRequestTemplateId ?? '');
  const [paymentTpl, setPaymentTpl] = useState(settings?.znsPaymentTemplateId ?? '');
  const [updateTpl, setUpdateTpl] = useState(settings?.znsUpdateTemplateId ?? '');
  const [unitCostVnd, setUnitCostVnd] = useState(settings?.znsUnitCostVnd ?? '0');
  const [monthlyCapVnd, setMonthlyCapVnd] = useState(settings?.znsMonthlyCapVnd ?? '0');
  const [reminderSweepEnabled, setReminderSweepEnabled] = useState(
    settings?.reminderSweepEnabled ?? true,
  );
  const [reminderStaleDays, setReminderStaleDays] = useState(
    String(settings?.reminderStaleDays ?? 3),
  );

  const [pendingStepUp, setPendingStepUp] = useState<{
    input: PortalMessagingSettingsSetInput & { idempotencyKey: string };
    ctx: PortalNotificationMutationContext | undefined;
  } | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [settingsError, setSettingsError] = useState<unknown>(null);
  const [consentError, setConsentError] = useState<unknown>(null);
  const [busyPartyIds, setBusyPartyIds] = useState<ReadonlySet<string>>(() => new Set());
  const busyPartyIdsRef = useRef<Set<string>>(new Set());
  const hydratedSessionKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open) {
      hydratedSessionKeyRef.current = null;
      busyPartyIdsRef.current.clear();
      setPendingStepUp(null);
      setValidationError(null);
      setSettingsError(null);
      setConsentError(null);
      setBusyPartyIds(new Set());
      return;
    }
    if (!settings || hydratedSessionKeyRef.current === selectionKey) return;
    hydratedSessionKeyRef.current = selectionKey;
    setZnsEnabled(settings.znsEnabled);
    setZnsConnId(settings.znsChannelConnectionId ?? '');
    setDeliverableTpl(settings.znsDeliverableTemplateId ?? '');
    setChangeOrderTpl(settings.znsChangeOrderTemplateId ?? '');
    setDocRequestTpl(settings.znsDocRequestTemplateId ?? '');
    setPaymentTpl(settings.znsPaymentTemplateId ?? '');
    setUpdateTpl(settings.znsUpdateTemplateId ?? '');
    setUnitCostVnd(settings.znsUnitCostVnd ?? '0');
    setMonthlyCapVnd(settings.znsMonthlyCapVnd ?? '0');
    setReminderSweepEnabled(settings.reminderSweepEnabled);
    setReminderStaleDays(String(settings.reminderStaleDays));
    setPendingStepUp(null);
    setValidationError(null);
    setSettingsError(null);
    setConsentError(null);
  }, [open, selectionKey, settings]);

  const invalidateAll = (ctx: ReturnType<typeof capturePortalNotificationContext> | undefined) => {
    invalidateProjectPortalQueries(
      queryClient,
      [
        orpc.projects.portal.messagingSettings.get.key(),
        orpc.projects.portal.notifications.recipients.key(),
        orpc.projects.portal.notifications.list.key(),
      ],
      ctx,
    );
  };

  const saveSettingsMutation = useMutation(
    orpc.projects.portal.messagingSettings.set.mutationOptions({
      onMutate: () => {
        setSettingsError(null);
        return capturePortalNotificationContext(queryClient, selectionKey);
      },
      onSuccess: (_res, _vars, ctx) => {
        if (!isPortalNotificationContextCurrent(queryClient, ctx, mountedRef.current, activeSelectionRef.current)) {
          return;
        }
        setPendingStepUp(null);
        setValidationError(null);
        invalidateAll(ctx);
        toast(t('settings.savedToast'), 'success');
      },
      onError: (err, vars, ctx) => {
        if (!isPortalNotificationContextCurrent(queryClient, ctx, mountedRef.current, activeSelectionRef.current)) {
          return;
        }
        if (isStepUpRequired(err)) {
          setPendingStepUp({
            input: { ...vars, idempotencyKey: crypto.randomUUID() },
            ctx,
          });
          return;
        }
        setSettingsError(err);
      },
    }),
  );

  const confirmConsentMutation = useMutation(
    orpc.projects.portal.znsConsent.confirm.mutationOptions({
      onMutate: (vars) => {
        setConsentError(null);
        busyPartyIdsRef.current.add(vars.partyId);
        setBusyPartyIds((prev) => new Set(prev).add(vars.partyId));
        return capturePortalNotificationContext(queryClient, selectionKey);
      },
      onSuccess: (_res, _vars, ctx) => {
        if (!isPortalNotificationContextCurrent(queryClient, ctx, mountedRef.current, activeSelectionRef.current)) {
          return;
        }
        invalidateAll(ctx);
        toast(t('consent.confirmedToast'), 'success');
      },
      onError: (err, _vars, ctx) => {
        if (!isPortalNotificationContextCurrent(queryClient, ctx, mountedRef.current, activeSelectionRef.current)) {
          return;
        }
        setConsentError(err);
      },
      onSettled: (_data, _err, vars) => {
        busyPartyIdsRef.current.delete(vars.partyId);
        if (!mountedRef.current) return;
        setBusyPartyIds((prev) => {
          if (!prev.has(vars.partyId)) return prev;
          const next = new Set(prev);
          next.delete(vars.partyId);
          return next;
        });
      },
    }),
  );

  const revokeConsentMutation = useMutation(
    orpc.projects.portal.znsConsent.revoke.mutationOptions({
      onMutate: (vars) => {
        setConsentError(null);
        busyPartyIdsRef.current.add(vars.partyId);
        setBusyPartyIds((prev) => new Set(prev).add(vars.partyId));
        return capturePortalNotificationContext(queryClient, selectionKey);
      },
      onSuccess: (_res, _vars, ctx) => {
        if (!isPortalNotificationContextCurrent(queryClient, ctx, mountedRef.current, activeSelectionRef.current)) {
          return;
        }
        invalidateAll(ctx);
        toast(t('consent.revokedToast'), 'success');
      },
      onError: (err, _vars, ctx) => {
        if (!isPortalNotificationContextCurrent(queryClient, ctx, mountedRef.current, activeSelectionRef.current)) {
          return;
        }
        setConsentError(err);
      },
      onSettled: (_data, _err, vars) => {
        busyPartyIdsRef.current.delete(vars.partyId);
        if (!mountedRef.current) return;
        setBusyPartyIds((prev) => {
          if (!prev.has(vars.partyId)) return prev;
          const next = new Set(prev);
          next.delete(vars.partyId);
          return next;
        });
      },
    }),
  );

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canManage) return;
    setValidationError(null);

    const trimmedStaleDays = reminderStaleDays.trim();
    const parsedStaleDays = /^\d+$/.test(trimmedStaleDays)
      ? Number.parseInt(trimmedStaleDays, 10)
      : Number.NaN;
    if (!Number.isInteger(parsedStaleDays) || parsedStaleDays < 1 || parsedStaleDays > 30) {
      setValidationError(t('settings.invalidStaleDays'));
      return;
    }

    const templateValues = [
      deliverableTpl,
      changeOrderTpl,
      docRequestTpl,
      paymentTpl,
      updateTpl,
    ];
    if (canManageZns) {
      if (templateValues.some((tpl) => !isValidZnsTemplateIdInput(tpl))) {
        setValidationError(t('settings.invalidTemplateId'));
        return;
      }
      if (!isValidVndDecimalInput(unitCostVnd)) {
        setValidationError(t('settings.invalidUnitCost'));
        return;
      }
      if (!isValidVndDecimalInput(monthlyCapVnd)) {
        setValidationError(t('settings.invalidMonthlyCap'));
        return;
      }
    }

    const payload: PortalMessagingSettingsSetInput & { idempotencyKey: string } = {
      reminderSweepEnabled,
      reminderStaleDays: parsedStaleDays,
      ...(canManageZns
        ? {
            znsEnabled,
            znsChannelConnectionId: znsConnId.trim() ? znsConnId.trim() : null,
            znsDeliverableTemplateId: deliverableTpl.trim() ? deliverableTpl.trim() : null,
            znsChangeOrderTemplateId: changeOrderTpl.trim() ? changeOrderTpl.trim() : null,
            znsDocRequestTemplateId: docRequestTpl.trim() ? docRequestTpl.trim() : null,
            znsPaymentTemplateId: paymentTpl.trim() ? paymentTpl.trim() : null,
            znsUpdateTemplateId: updateTpl.trim() ? updateTpl.trim() : null,
            znsUnitCostVnd: unitCostVnd.trim(),
            znsMonthlyCapVnd: monthlyCapVnd.trim(),
          }
        : settings?.znsEnabled && !znsEnabled
          ? { znsEnabled: false }
          : {}),
      idempotencyKey: crypto.randomUUID(),
    };

    saveSettingsMutation.mutate(payload);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"
        data-testid="portal-zns-settings-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('settings.dialogTitle')}</DialogTitle>
          <DialogDescription>{t('settings.dialogDesc')}</DialogDescription>
        </DialogHeader>

        {pendingStepUp && (
          <div data-testid="portal-zns-step-up-prompt">
            <StepUpPrompt
              action={t('settings.stepUpAction')}
              onVerified={() => {
                const retry = pendingStepUp;
                setPendingStepUp(null);
                if (
                  retry &&
                  isPortalNotificationContextCurrent(
                    queryClient,
                    retry.ctx,
                    mountedRef.current,
                    activeSelectionRef.current,
                  )
                ) {
                  saveSettingsMutation.mutate(retry.input);
                }
              }}
              onCancel={() => setPendingStepUp(null)}
            />
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-5">
          <section className="space-y-3 rounded-lg border border-border bg-muted/25 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-medium text-foreground">{t('settings.sweepSectionTitle')}</h3>
              <Badge variant={reminderSweepEnabled ? 'success' : 'secondary'}>
                {reminderSweepEnabled ? t('settings.badgeOn') : t('settings.badgeOff')}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">{t('settings.sweepSectionHint')}</p>
            <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
              <Checkbox
                id={`${idPrefix}-sweep-enabled`}
                data-testid="portal-zns-sweep-toggle"
                checked={reminderSweepEnabled}
                disabled={!canManage || saveSettingsMutation.isPending}
                onCheckedChange={(checked) => setReminderSweepEnabled(checked === true)}
              />
              <span>{t('settings.sweepEnabledLabel')}</span>
            </label>
            <div className="max-w-xs space-y-1.5">
              <Label htmlFor={`${idPrefix}-stale-days`}>{t('settings.staleDaysLabel')}</Label>
              <Input
                id={`${idPrefix}-stale-days`}
                type="number"
                min={1}
                max={30}
                inputMode="numeric"
                data-testid="portal-zns-stale-days-input"
                value={reminderStaleDays}
                disabled={!canManage || saveSettingsMutation.isPending}
                onChange={(e) => setReminderStaleDays(e.target.value)}
                className="min-h-11"
              />
            </div>
          </section>

          <section className="space-y-3 rounded-lg border border-border bg-muted/25 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-medium text-foreground">{t('settings.znsSectionTitle')}</h3>
              <Badge variant={znsEnabled ? 'default' : 'secondary'}>
                {znsEnabled ? t('settings.badgeOn') : t('settings.badgeOff')}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">{t('settings.znsSectionHint')}</p>

            {!canManageZns && (
              <Alert data-testid="portal-zns-owner-only-notice">
                <AlertDescription>{t('settings.ownerOnlyNotice')}</AlertDescription>
              </Alert>
            )}

            <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
              <Checkbox
                id={`${idPrefix}-zns-enabled`}
                data-testid="portal-zns-enabled-toggle"
                checked={znsEnabled}
                disabled={
                  saveSettingsMutation.isPending ||
                  (!canManageZns && !(canManage && settings?.znsEnabled))
                }
                onCheckedChange={(checked) => setZnsEnabled(checked === true)}
              />
              <span>{t('settings.znsEnabledLabel')}</span>
            </label>

            {canManage && (
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor={`${idPrefix}-zns-conn`}>{t('settings.znsConnectionLabel')}</Label>
                  <NativeSelect
                    id={`${idPrefix}-zns-conn`}
                    data-testid="portal-zns-connection-select"
                    value={znsConnId}
                    disabled={!canManageZns || saveSettingsMutation.isPending}
                    onChange={(e) => setZnsConnId(e.target.value)}
                    className="w-full [&>select]:min-h-11"
                  >
                    <NativeSelectOption value="">{t('settings.znsConnectionPlaceholder')}</NativeSelectOption>
                    {zaloConnections.map((conn) => (
                      <NativeSelectOption key={conn.id} value={conn.id}>
                        {conn.displayName
                          ? `${conn.displayName} (${conn.externalAccountId})`
                          : conn.externalAccountId}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-tpl-deliverable`}>
                    {t('settings.tplDeliverableLabel')}
                  </Label>
                  <Input
                    id={`${idPrefix}-tpl-deliverable`}
                    data-testid="portal-zns-tpl-deliverable"
                    value={deliverableTpl}
                    disabled={!canManageZns || saveSettingsMutation.isPending}
                    placeholder="310101"
                    onChange={(e) => setDeliverableTpl(e.target.value)}
                    className="min-h-11 font-mono"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-tpl-change-order`}>
                    {t('settings.tplChangeOrderLabel')}
                  </Label>
                  <Input
                    id={`${idPrefix}-tpl-change-order`}
                    data-testid="portal-zns-tpl-change-order"
                    value={changeOrderTpl}
                    disabled={!canManageZns || saveSettingsMutation.isPending}
                    placeholder="310102"
                    onChange={(e) => setChangeOrderTpl(e.target.value)}
                    className="min-h-11 font-mono"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-tpl-doc-request`}>
                    {t('settings.tplDocRequestLabel')}
                  </Label>
                  <Input
                    id={`${idPrefix}-tpl-doc-request`}
                    data-testid="portal-zns-tpl-doc-request"
                    value={docRequestTpl}
                    disabled={!canManageZns || saveSettingsMutation.isPending}
                    placeholder="310103"
                    onChange={(e) => setDocRequestTpl(e.target.value)}
                    className="min-h-11 font-mono"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-tpl-payment`}>{t('settings.tplPaymentLabel')}</Label>
                  <Input
                    id={`${idPrefix}-tpl-payment`}
                    data-testid="portal-zns-tpl-payment"
                    value={paymentTpl}
                    disabled={!canManageZns || saveSettingsMutation.isPending}
                    placeholder="310104"
                    onChange={(e) => setPaymentTpl(e.target.value)}
                    className="min-h-11 font-mono"
                  />
                </div>

                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor={`${idPrefix}-tpl-update`}>{t('settings.tplUpdateLabel')}</Label>
                  <Input
                    id={`${idPrefix}-tpl-update`}
                    data-testid="portal-zns-tpl-update"
                    value={updateTpl}
                    disabled={!canManageZns || saveSettingsMutation.isPending}
                    placeholder="310105"
                    onChange={(e) => setUpdateTpl(e.target.value)}
                    className="min-h-11 font-mono"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-unit-cost`}>{t('settings.unitCostLabel')}</Label>
                  <Input
                    id={`${idPrefix}-unit-cost`}
                    inputMode="decimal"
                    data-testid="portal-zns-unit-cost-input"
                    value={unitCostVnd}
                    disabled={!canManageZns || saveSettingsMutation.isPending}
                    onChange={(e) => setUnitCostVnd(e.target.value)}
                    className="min-h-11 tabular-nums"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-monthly-cap`}>{t('settings.monthlyCapLabel')}</Label>
                  <Input
                    id={`${idPrefix}-monthly-cap`}
                    inputMode="decimal"
                    data-testid="portal-zns-monthly-cap-input"
                    value={monthlyCapVnd}
                    disabled={!canManageZns || saveSettingsMutation.isPending}
                    onChange={(e) => setMonthlyCapVnd(e.target.value)}
                    className="min-h-11 tabular-nums"
                  />
                </div>

                {settings?.monthlySpendVnd !== null && settings?.monthlySpendVnd !== undefined && (
                  <p className="text-xs text-muted-foreground tabular-nums sm:col-span-2">
                    {t('settings.currentMonthUsage', {
                      month: settings.monthKey,
                      spent: f.money(settings.monthlySpendVnd, 'VND'),
                      remaining: f.money(settings.monthlyRemainingVnd ?? '0', 'VND'),
                    })}
                  </p>
                )}
              </div>
            )}
          </section>

          {validationError && <ErrorText>{validationError}</ErrorText>}
          {Boolean(settingsError) && <ErrorText>{errorMessage(settingsError)}</ErrorText>}

          {canManage && (
            <div className="flex justify-end">
              <Button
                type="submit"
                className="min-h-11"
                data-testid="portal-zns-settings-save-btn"
                loading={saveSettingsMutation.isPending}
              >
                {t('settings.saveBtn')}
              </Button>
            </div>
          )}
        </form>

        <section
          className="space-y-3 rounded-lg border border-border bg-card p-3.5"
          data-testid="portal-zns-pdpl-consent-section"
        >
          <div className="space-y-1">
            <h3 className="text-sm font-medium text-foreground">{t('consent.sectionTitle')}</h3>
            <p className="text-xs text-muted-foreground">{t('consent.pdplNotice')}</p>
          </div>

          {Boolean(consentError) && <ErrorText>{errorMessage(consentError)}</ErrorText>}

          {partyRecipients.length === 0 ? (
            <p className="text-xs text-muted-foreground" data-testid="portal-zns-consent-empty">
              {t('consent.emptyPartyHint')}
            </p>
          ) : (
            <div className="space-y-2.5">
              {partyRecipients.map((recipient) => {
                if (!recipient.partyId) return null;
                const partyId = recipient.partyId;
                const consent = recipient.znsConsent;
                const isBusy = busyPartyIds.has(partyId);
                return (
                  <div
                    key={partyId}
                    data-testid={`portal-zns-consent-row-${partyId}`}
                    className="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-3 sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-medium text-foreground break-words">
                          {recipient.partyName ?? t('unknownRecipient')}
                        </span>
                        <span className="font-mono text-xs text-muted-foreground">
                          {recipient.recipientMasked}
                        </span>
                        <Badge
                          variant={
                            consent?.proven
                              ? 'success'
                              : consent?.revoked
                                ? 'destructive'
                                : 'warning'
                          }
                          data-testid={`portal-zns-consent-status-${partyId}`}
                        >
                          {consent?.proven
                            ? t('consent.provenBadge')
                            : consent?.revoked
                              ? t('consent.revokedBadge')
                              : !consent?.validPhone
                                ? t('consent.invalidPhoneBadge')
                                : t('consent.missingBadge')}
                        </Badge>
                      </div>
                      {consent?.consentVersion && (
                        <p className="text-xs text-muted-foreground">
                          {t('consent.versionMeta', { version: consent.consentVersion })}
                        </p>
                      )}
                    </div>

                    {canManage && (
                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11"
                          data-testid={`portal-zns-consent-confirm-${partyId}`}
                          disabled={isBusy || !consent?.validPhone}
                          onClick={() => {
                            if (busyPartyIdsRef.current.has(partyId)) return;
                            confirmConsentMutation.mutate({
                              partyId,
                              consentVersion: PORTAL_ZNS_CONSENT_VERSION,
                              idempotencyKey: crypto.randomUUID(),
                            });
                          }}
                        >
                          {t('consent.confirmBtn')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="min-h-11 text-destructive"
                          data-testid={`portal-zns-consent-revoke-${partyId}`}
                          disabled={isBusy || Boolean(consent?.revoked)}
                          onClick={() => {
                            if (busyPartyIdsRef.current.has(partyId)) return;
                            revokeConsentMutation.mutate({
                              partyId,
                              idempotencyKey: crypto.randomUUID(),
                            });
                          }}
                        >
                          {t('consent.revokeBtn')}
                        </Button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => onOpenChange(false)}
          >
            {tc('close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
