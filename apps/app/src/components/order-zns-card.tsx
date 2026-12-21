// SPDX-License-Identifier: AGPL-3.0-only
// Zalo ZNS order notices within the shared monthly VND cap (#8178, extends #6829; owner decision 2026-12-12):
// - OrderZnsSettings (inside SalesProcessCard): owner configures shared monthly cap (if not yet set) and approves
//   fixed Zalo-approved templates + server-field parameter maps for order_confirmed, order_shipped, order_delivered
//   (all default OFF; never AI-generated text).
// - OrderZnsPanel (inside DealOrders): shows customer proven PDPL consent state (with at most last 3 phone digits)
//   or clearly explains why ZNS cannot be sent, lets staff confirm/revoke consent with audit trail, and offers the
//   per-order "Gửi thông báo Zalo" one-off send action.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  ORDER_ZNS_NOTICE_TYPES,
  ORDER_ZNS_PARAM_SOURCES,
  type OrderZnsNoticeType,
  type OrderZnsParamMap,
  type OrderZnsParamSource,
  type OrderZnsTemplateView,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { useZaloZnsVisible } from '../lib/zns-visibility.ts';

function serializeParamMap(paramMap: OrderZnsParamMap): string {
  return Object.entries(paramMap)
    .map(([k, v]) => `${k}=${v}`)
    .join(', ');
}

function parseParamMapInput(raw: string): OrderZnsParamMap | null {
  const out: OrderZnsParamMap = {};
  const entries = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (entries.length === 0 || entries.length > 12) return null;
  const allowed = new Set<string>(ORDER_ZNS_PARAM_SOURCES);
  for (const entry of entries) {
    const idx = entry.indexOf('=');
    if (idx <= 0) return null;
    const key = entry.slice(0, idx).trim();
    const val = entry.slice(idx + 1).trim();
    if (!/^[A-Za-z0-9_]{1,40}$/.test(key) || !allowed.has(val)) return null;
    out[key] = val as OrderZnsParamSource;
  }
  return out;
}

function OrderZnsTemplateRow({
  template,
  capConfigured,
}: {
  template: OrderZnsTemplateView;
  capConfigured: boolean;
}) {
  const t = useTranslations('quotes.orders.zns');
  const [templateId, setTemplateId] = useState(template.templateId ?? '');
  const [templateName, setTemplateName] = useState(template.templateName ?? '');
  const [templatePreview, setTemplatePreview] = useState(template.templatePreview ?? '');
  const [paramMapText, setParamMapText] = useState(serializeParamMap(template.paramMap));
  const [unitCostVnd, setUnitCostVnd] = useState(template.unitCostVnd ?? '350');
  const [enabled, setEnabled] = useState(template.enabled);
  const [mapError, setMapError] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (template.templateId) setTemplateId(template.templateId);
    if (template.templateName) setTemplateName(template.templateName);
    if (template.templatePreview) setTemplatePreview(template.templatePreview);
    setParamMapText(serializeParamMap(template.paramMap));
    if (template.unitCostVnd) setUnitCostVnd(template.unitCostVnd);
    setEnabled(template.enabled);
  }, [template]);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.znsTemplates.queryKey({ input: {} }) });
    void queryClient.invalidateQueries({ queryKey: orpc.crm.bookings.znsConfig.queryKey({ input: {} }) });
  };

  const save = useMutation(
    orpc.crm.salesOrders.setZnsTemplate.mutationOptions({
      onSuccess: () => {
        setSaved(true);
        invalidate();
      },
    }),
  );

  const disable = useMutation(
    orpc.crm.salesOrders.disableZnsTemplate.mutationOptions({
      onSuccess: () => {
        setSaved(false);
        invalidate();
      },
    }),
  );

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSaved(false);
    const parsedMap = parseParamMapInput(paramMapText);
    if (!parsedMap) {
      setMapError(true);
      return;
    }
    setMapError(false);
    save.mutate({
      noticeType: template.noticeType,
      enabled,
      templateId: templateId.trim(),
      templateName: templateName.trim(),
      templatePreview: templatePreview.trim(),
      paramMap: parsedMap,
      unitCostVnd: unitCostVnd.trim(),
    });
  };

  const prefix = `order-zns-${template.noticeType}`;

  return (
    <form className="space-y-3 rounded-md border border-border p-3" onSubmit={onSubmit}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-medium text-foreground">{t(`types.${template.noticeType}`)}</h4>
        <Badge variant={template.enabled ? 'success' : 'outline'}>
          {template.enabled ? t('statusEnabled') : t('statusDisabled')}
        </Badge>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor={`${prefix}-id`}>{t('templateIdLabel')}</Label>
          <Input
            id={`${prefix}-id`}
            required
            maxLength={64}
            value={templateId}
            onChange={(e) => setTemplateId(e.target.value)}
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${prefix}-name`}>{t('templateNameLabel')}</Label>
          <Input
            id={`${prefix}-name`}
            required
            maxLength={120}
            value={templateName}
            onChange={(e) => setTemplateName(e.target.value)}
          />
        </div>
      </div>

      <div className="space-y-1">
        <Label htmlFor={`${prefix}-preview`}>{t('templatePreviewLabel')}</Label>
        <Textarea
          id={`${prefix}-preview`}
          required
          rows={2}
          maxLength={500}
          value={templatePreview}
          onChange={(e) => setTemplatePreview(e.target.value)}
        />
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor={`${prefix}-map`}>{t('paramMapLabel')}</Label>
          <Input
            id={`${prefix}-map`}
            required
            value={paramMapText}
            onChange={(e) => setParamMapText(e.target.value)}
          />
          <p className="text-xs text-muted-foreground">{t('paramMapHint')}</p>
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${prefix}-cost`}>{t('unitCostLabel')}</Label>
          <Input
            id={`${prefix}-cost`}
            required
            inputMode="decimal"
            value={unitCostVnd}
            onChange={(e) => setUnitCostVnd(e.target.value)}
          />
        </div>
      </div>

      <label htmlFor={`${prefix}-enabled`} className="flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
        <Checkbox
          id={`${prefix}-enabled`}
          checked={enabled}
          disabled={!capConfigured && !enabled}
          onCheckedChange={(checked) => setEnabled(checked === true)}
        />
        <span>{t('enableAutoLabel')}</span>
      </label>

      {!capConfigured ? <p className="text-xs text-muted-foreground">{t('capRequiredHint')}</p> : null}

      <div className="flex flex-wrap gap-2">
        <Button type="submit" className="min-h-11" loading={save.isPending} disabled={save.isPending}>
          {t('saveTemplate')}
        </Button>
        {template.enabled ? (
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            loading={disable.isPending}
            onClick={() => disable.mutate({ noticeType: template.noticeType })}
          >
            {t('disableTemplate')}
          </Button>
        ) : null}
      </div>

      {mapError ? <ErrorText>{t('paramMapInvalid')}</ErrorText> : null}
      {saved ? (
        <p className="text-xs text-foreground" role="status">
          {t('templateSaved')}
        </p>
      ) : null}
      {save.error ? <ErrorText>{errorMessage(save.error)}</ErrorText> : null}
      {disable.error ? <ErrorText>{errorMessage(disable.error)}</ErrorText> : null}
    </form>
  );
}

export function OrderZnsSettings() {
  const t = useTranslations('quotes.orders.zns');
  const channels = useQuery(orpc.channels.list.queryOptions({ input: { includeMessaging: true } }));
  const znsVisible = useZaloZnsVisible({ channels: channels.data });
  const data = useQuery({
    ...orpc.crm.salesOrders.znsTemplates.queryOptions({ input: {} }),
    enabled: znsVisible,
  });
  const zaloChannels = (channels.data ?? []).filter((c) => c.provider === 'zalo_oa' && c.status === 'active');

  const [channelConnectionId, setChannelConnectionId] = useState('');
  const [unitCostVnd, setUnitCostVnd] = useState('350');
  const [monthlyCapVnd, setMonthlyCapVnd] = useState('100000');
  const [capSaved, setCapSaved] = useState(false);
  const [editingCap, setEditingCap] = useState(false);

  const shared = data.data?.sharedCap;
  useEffect(() => {
    if (!shared) return;
    if (shared.channelConnectionId) setChannelConnectionId(shared.channelConnectionId);
    if (shared.unitCostVnd) setUnitCostVnd(shared.unitCostVnd);
    if (shared.monthlyCapVnd) setMonthlyCapVnd(shared.monthlyCapVnd);
  }, [shared]);

  const effectiveChannelId = channelConnectionId || zaloChannels[0]?.id || '';

  const saveCap = useMutation(
    orpc.crm.salesOrders.setZnsCap.mutationOptions({
      onSuccess: () => {
        setCapSaved(true);
        setEditingCap(false);
        void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.znsTemplates.queryKey({ input: {} }) });
        void queryClient.invalidateQueries({ queryKey: orpc.crm.bookings.znsConfig.queryKey({ input: {} }) });
      },
    }),
  );

  const onSaveCap = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setCapSaved(false);
    if (!effectiveChannelId) return;
    saveCap.mutate({
      channelConnectionId: effectiveChannelId,
      unitCostVnd: unitCostVnd.trim(),
      monthlyCapVnd: monthlyCapVnd.trim(),
    });
  };

  if (!znsVisible) return null;

  return (
    <section className="space-y-4 border-t border-border pt-4" aria-label={t('settingsTitle')}>
      <div>
        <h3 className="text-sm font-medium text-foreground">{t('settingsTitle')}</h3>
        <p className="mt-1 text-xs text-muted-foreground">{t('settingsIntro')}</p>
      </div>

      {data.error ? <ErrorText>{errorMessage(data.error)}</ErrorText> : null}

      {shared?.configured ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">
            {t('sharedCapUsage', {
              month: shared.monthKey,
              spent: shared.spentVnd,
              cap: shared.monthlyCapVnd ?? '0.00',
              remaining: shared.remainingVnd,
            })}
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11"
            aria-expanded={editingCap}
            onClick={() => setEditingCap((v) => !v)}
          >
            {t('editSharedCap')}
          </Button>
        </div>
      ) : null}

      {!shared?.configured || editingCap ? (
        <form className="space-y-3 rounded-md border border-border p-3" onSubmit={onSaveCap}>
          <p className="text-xs font-medium text-foreground">{t('sharedCapSetupTitle')}</p>
          <div className="space-y-1">
            <Label htmlFor="order-zns-channel">{t('channelLabel')}</Label>
            <NativeSelect
              id="order-zns-channel"
              className="min-h-11 w-full"
              value={effectiveChannelId}
              onChange={(e) => setChannelConnectionId(e.target.value)}
              disabled={zaloChannels.length === 0}
            >
              {zaloChannels.length === 0 ? <NativeSelectOption value="">{t('channelEmpty')}</NativeSelectOption> : null}
              {zaloChannels.map((c) => (
                <NativeSelectOption key={c.id} value={c.id}>
                  {c.displayName}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="order-zns-default-unit">{t('unitCostLabel')}</Label>
              <Input
                id="order-zns-default-unit"
                required
                inputMode="decimal"
                value={unitCostVnd}
                onChange={(e) => setUnitCostVnd(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="order-zns-monthly-cap">{t('monthlyCapLabel')}</Label>
              <Input
                id="order-zns-monthly-cap"
                required
                inputMode="decimal"
                value={monthlyCapVnd}
                onChange={(e) => setMonthlyCapVnd(e.target.value)}
              />
            </div>
          </div>
          <Button type="submit" className="min-h-11" loading={saveCap.isPending} disabled={saveCap.isPending || !effectiveChannelId}>
            {t('saveSharedCap')}
          </Button>
          {saveCap.error ? <ErrorText>{errorMessage(saveCap.error)}</ErrorText> : null}
        </form>
      ) : null}

      {capSaved ? (
        <p className="text-xs text-foreground" role="status">
          {t('sharedCapSaved')}
        </p>
      ) : null}

      <div className="space-y-3">
        {(data.data?.templates ?? []).map((tmpl) => (
          <OrderZnsTemplateRow key={tmpl.noticeType} template={tmpl} capConfigured={Boolean(shared?.configured)} />
        ))}
      </div>
    </section>
  );
}

export function OrderZnsPanel({
  orderId,
  orderNumber,
  canEdit,
}: {
  orderId: string;
  orderNumber: string;
  canEdit: boolean;
}) {
  const t = useTranslations('quotes.orders.zns');
  const znsVisible = useZaloZnsVisible();
  const panel = useQuery({
    ...orpc.crm.salesOrders.znsPanel.queryOptions({ input: { orderId } }),
    enabled: znsVisible,
  });
  const [noticeType, setNoticeType] = useState<OrderZnsNoticeType>('order_confirmed');
  const [sentInfo, setSentInfo] = useState<string | null>(null);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.znsPanel.queryKey({ input: { orderId } }) });
  };

  const sendNotice = useMutation(
    orpc.crm.salesOrders.sendZnsNotice.mutationOptions({
      onSuccess: (res) => {
        setSentInfo(t('queuedNotice', { cost: res.costVnd }));
        invalidate();
      },
    }),
  );

  const confirmConsent = useMutation(
    orpc.crm.salesOrders.confirmPartyZnsConsent.mutationOptions({
      onSuccess: () => {
        invalidate();
      },
    }),
  );

  const revokeConsent = useMutation(
    orpc.crm.salesOrders.revokePartyZnsConsent.mutationOptions({
      onSuccess: () => {
        invalidate();
      },
    }),
  );

  const d = panel.data;
  const enabledTemplates = (d?.templates ?? []).filter((tmpl) => tmpl.configured && tmpl.enabled);
  const selectedEnabled = enabledTemplates.some((tmpl) => tmpl.noticeType === noticeType);
  const effectiveNoticeType = selectedEnabled ? noticeType : (enabledTemplates[0]?.noticeType ?? 'order_confirmed');
  const canSendNow = Boolean(d && d.blockedReason === null && enabledTemplates.length > 0);

  if (!znsVisible) return null;

  return (
    <section
      className="w-full space-y-3 rounded-md border border-border p-3"
      aria-label={t('panelAria', { number: orderNumber })}
      data-testid="order-zns-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-medium text-foreground">{t('panelTitle')}</h4>
        {d?.consent.proven && d.consent.phoneLast3 ? (
          <Badge variant="success">{t('consentProvenBadge', { phone: `...${d.consent.phoneLast3}` })}</Badge>
        ) : (
          <Badge variant="outline">{t('consentMissingBadge')}</Badge>
        )}
      </div>

      {panel.error ? <ErrorText>{errorMessage(panel.error)}</ErrorText> : null}

      {d?.blockedReason ? (
        <p className="text-xs text-muted-foreground" data-testid="order-zns-blocked">
          {t(`blocked.${d.blockedReason}`)}
        </p>
      ) : null}

      {d && canEdit && d.consent.validPhone ? (
        <div className="flex flex-wrap gap-2">
          {!d.consent.proven ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11"
              loading={confirmConsent.isPending}
              onClick={() => confirmConsent.mutate({ partyId: d.partyId })}
              data-testid="order-zns-confirm-consent"
            >
              {t('confirmConsentButton')}
            </Button>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="min-h-11"
              loading={revokeConsent.isPending}
              onClick={() => revokeConsent.mutate({ partyId: d.partyId })}
              data-testid="order-zns-revoke-consent"
            >
              {t('revokeConsentButton')}
            </Button>
          )}
        </div>
      ) : null}

      {d?.configured ? (
        <p className="text-xs text-muted-foreground">
          {t('sharedCapUsage', {
            month: d.monthKey,
            spent: d.spentVnd,
            cap: d.monthlyCapVnd ?? '0.00',
            remaining: d.remainingVnd,
          })}
        </p>
      ) : null}

      {d?.canSend ? (
        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-48 flex-1 space-y-1">
            <Label htmlFor={`order-zns-type-${orderId}`}>{t('noticeTypeLabel')}</Label>
            <NativeSelect
              id={`order-zns-type-${orderId}`}
              className="min-h-11 w-full"
              value={effectiveNoticeType}
              onChange={(e) => setNoticeType(e.target.value as OrderZnsNoticeType)}
              disabled={enabledTemplates.length === 0}
            >
              {ORDER_ZNS_NOTICE_TYPES.map((type) => {
                const tmpl = d?.templates.find((item) => item.noticeType === type);
                const active = Boolean(tmpl?.configured && tmpl.enabled);
                return (
                  <NativeSelectOption key={type} value={type} disabled={!active}>
                    {t(`types.${type}`)}
                    {tmpl?.unitCostVnd ? ` (${tmpl.unitCostVnd} VND)` : ''}
                  </NativeSelectOption>
                );
              })}
            </NativeSelect>
          </div>
          <Button
            type="button"
            className="min-h-11"
            disabled={!canSendNow || sendNotice.isPending}
            loading={sendNotice.isPending}
            onClick={() => {
              setSentInfo(null);
              sendNotice.mutate({ orderId, noticeType: effectiveNoticeType });
            }}
            data-testid="order-zns-send"
          >
            {t('sendButton')}
          </Button>
        </div>
      ) : null}

      {enabledTemplates.length === 0 && d && d.blockedReason === null ? (
        <p className="text-xs text-muted-foreground">{t('noEnabledTemplates')}</p>
      ) : null}

      {sentInfo ? (
        <p className="text-xs text-foreground" role="status">
          {sentInfo}
        </p>
      ) : null}
      {sendNotice.error ? <ErrorText>{errorMessage(sendNotice.error)}</ErrorText> : null}
      {confirmConsent.error ? <ErrorText>{errorMessage(confirmConsent.error)}</ErrorText> : null}
      {revokeConsent.error ? <ErrorText>{errorMessage(revokeConsent.error)}</ErrorText> : null}

      {d && d.sends.length > 0 ? (
        <ul className="space-y-1 border-t border-border pt-2" aria-label={t('historyAria')}>
          {d.sends.map((s) => (
            <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>
                {t(`types.${s.noticeType}`)} ({t(`lead.${s.lead}`)}) · {s.costVnd} VND
              </span>
              <Badge variant={s.status === 'sent' ? 'success' : s.status === 'failed' ? 'outline' : 'secondary'}>
                {t(`sendStatus.${s.status}`)}
              </Badge>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
