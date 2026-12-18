// SPDX-License-Identifier: AGPL-3.0-only
// WhatsApp Business outbound templates settings & monthly VND cap card (#9795):
// - Owner/admin configures master enable switch, optional WhatsApp Business channel (or local zero-secret stub mode),
//   monthly VND spend cap (NUMERIC / decimal string), and the four fixed server-owned templates
//   (booking_confirmation, booking_reminder, order_confirmation, payment_receipt).
// - Includes AI-off direct send + PDPL consent confirmation/revocation and recent sends ledger.
// - Strictly zero coworker chatbot buttons (Vy remains the sole conversational interface).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import type { WhatsAppTemplateNoticeType, WhatsAppTemplateView } from '@ludy/kernel-contract';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';

interface TemplateDraft {
  enabled: boolean;
  templateName: string;
  languageCode: string;
  displayName: string;
  templatePreview: string;
  unitCostVnd: string;
  paramMap: WhatsAppTemplateView['paramMap'];
}

export function WhatsAppTemplatesCard({ canManage }: { canManage: boolean }) {
  const t = useTranslations('whatsappTemplates');
  const fmt = useFormat();
  const config = useQuery(orpc.crm.whatsappTemplates.config.queryOptions({ input: {} }));
  const channels = useQuery(orpc.channels.list.queryOptions({ input: { includeMessaging: true } }));
  const waChannels = (channels.data ?? []).filter((c) => c.provider === 'whatsapp' && c.status === 'active');

  const [enabled, setEnabled] = useState(false);
  const [channelConnectionId, setChannelConnectionId] = useState<string>('');
  const [monthlyCapVnd, setMonthlyCapVnd] = useState('100000.00');
  const [defaultUnitCostVnd, setDefaultUnitCostVnd] = useState('350.00');
  const [configSaved, setConfigSaved] = useState(false);

  const [editingNotice, setEditingNotice] = useState<WhatsAppTemplateNoticeType | null>(null);
  const [draft, setDraft] = useState<TemplateDraft | null>(null);
  const [templateSaved, setTemplateSaved] = useState<WhatsAppTemplateNoticeType | null>(null);

  const [consentPartyId, setConsentPartyId] = useState('');
  const [consentNotice, setConsentNotice] = useState<string | null>(null);

  const [sendNoticeType, setSendNoticeType] = useState<WhatsAppTemplateNoticeType>('order_confirmation');
  const [sendTargetId, setSendTargetId] = useState('');
  const [sendResult, setSendResult] = useState<{ id: string; deduplicated: boolean } | null>(null);

  useEffect(() => {
    const d = config.data;
    if (!d) return;
    setEnabled(d.enabled);
    setChannelConnectionId(d.channelConnectionId ?? '');
    setMonthlyCapVnd(d.monthlyCapVnd);
    setDefaultUnitCostVnd(d.defaultUnitCostVnd);
  }, [config.data]);

  const invalidateConfig = () =>
    queryClient.invalidateQueries({ queryKey: orpc.crm.whatsappTemplates.config.queryKey({ input: {} }) });

  const saveConfig = useMutation(
    orpc.crm.whatsappTemplates.setConfig.mutationOptions({
      onSuccess: () => {
        setConfigSaved(true);
        void invalidateConfig();
      },
    }),
  );

  const saveTemplate = useMutation(
    orpc.crm.whatsappTemplates.setTemplate.mutationOptions({
      onSuccess: (res) => {
        setTemplateSaved(res.noticeType);
        setEditingNotice(null);
        setDraft(null);
        void invalidateConfig();
      },
    }),
  );

  const disableTemplate = useMutation(
    orpc.crm.whatsappTemplates.disableTemplate.mutationOptions({
      onSuccess: () => {
        void invalidateConfig();
      },
    }),
  );

  const confirmConsent = useMutation(
    orpc.crm.whatsappTemplates.confirmConsent.mutationOptions({
      onSuccess: () => {
        setConsentNotice(t('consentConfirmed'));
      },
    }),
  );

  const revokeConsent = useMutation(
    orpc.crm.whatsappTemplates.revokeConsent.mutationOptions({
      onSuccess: () => {
        setConsentNotice(t('consentRevoked'));
      },
    }),
  );

  const sendManual = useMutation(
    orpc.crm.whatsappTemplates.send.mutationOptions({
      onSuccess: (res) => {
        setSendResult({ id: res.sendId, deduplicated: res.deduplicated });
        void invalidateConfig();
      },
    }),
  );

  const onSaveConfig = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setConfigSaved(false);
    saveConfig.mutate({
      enabled,
      channelConnectionId: channelConnectionId.trim() ? channelConnectionId.trim() : null,
      monthlyCapVnd: monthlyCapVnd.trim(),
      defaultUnitCostVnd: defaultUnitCostVnd.trim(),
    });
  };

  const openEditor = (tmpl: WhatsAppTemplateView) => {
    setTemplateSaved(null);
    setEditingNotice(tmpl.noticeType);
    setDraft({
      enabled: tmpl.enabled,
      templateName: tmpl.templateName,
      languageCode: tmpl.languageCode,
      displayName: tmpl.displayName,
      templatePreview: tmpl.templatePreview,
      unitCostVnd: tmpl.unitCostVnd,
      paramMap: tmpl.paramMap,
    });
  };

  const onSaveTemplate = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!editingNotice || !draft) return;
    saveTemplate.mutate({
      noticeType: editingNotice,
      enabled: draft.enabled,
      templateName: draft.templateName.trim(),
      languageCode: draft.languageCode.trim(),
      displayName: draft.displayName.trim(),
      templatePreview: draft.templatePreview.trim(),
      unitCostVnd: draft.unitCostVnd.trim(),
      paramMap: draft.paramMap,
    });
  };

  const onSendManual = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSendResult(null);
    const id = sendTargetId.trim();
    if (!id) return;
    const isBooking = sendNoticeType === 'booking_confirmation' || sendNoticeType === 'booking_reminder';
    sendManual.mutate(
      isBooking
        ? { noticeType: sendNoticeType, bookingId: id }
        : { noticeType: sendNoticeType, orderId: id },
    );
  };

  const d = config.data;
  const isBookingSend = sendNoticeType === 'booking_confirmation' || sendNoticeType === 'booking_reminder';

  return (
    <Card id="whatsapp-templates" className="block space-y-5 p-4" aria-label={t('title')}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
          <p className="mt-1 text-xs text-muted-foreground">{t('intro')}</p>
        </div>
        {d ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant={d.enabled ? 'default' : 'secondary'}>
              {d.enabled ? t('statusEnabled') : t('statusDisabled')}
            </Badge>
            <Badge variant="outline">
              {d.transportMode === 'live' ? t('transportLive') : t('transportStub')}
            </Badge>
          </div>
        ) : null}
      </div>

      {d ? (
        <div className="grid gap-3 rounded-lg border border-border bg-muted/40 p-3 sm:grid-cols-3">
          <div>
            <p className="text-xs text-muted-foreground">{t('capLabel', { month: d.monthKey })}</p>
            <p className="mt-0.5 text-sm font-semibold tabular-nums text-foreground">
              {fmt.money(d.monthlyCapVnd, 'VND')}
            </p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('spentLabel')}</p>
            <p className="mt-0.5 text-sm font-semibold tabular-nums text-foreground">
              {fmt.money(d.spentVnd, 'VND')}
            </p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">{t('remainingLabel')}</p>
            <p className="mt-0.5 text-sm font-semibold tabular-nums text-foreground">
              {fmt.money(d.remainingVnd, 'VND')}
            </p>
          </div>
          <p className="text-xs tabular-nums text-muted-foreground sm:col-span-3">
            {t('countsSummary', {
              sent: String(d.sentCount),
              queued: String(d.queuedCount),
              unknown: String(d.unknownCount),
              failed: String(d.failedCount),
              perPhoneMax: String(d.perPhoneMonthlyMax),
            })}
          </p>
        </div>
      ) : null}

      {canManage ? (
        <form className="space-y-3 border-t border-border pt-4" onSubmit={onSaveConfig}>
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('capSectionTitle')}</h4>
          <div className="flex items-center gap-2 max-md:min-h-11">
            <Checkbox
              id="wa-tpl-enabled"
              checked={enabled}
              onCheckedChange={(v) => setEnabled(v === true)}
            />
            <Label htmlFor="wa-tpl-enabled" className="cursor-pointer text-sm">
              {t('enableLabel')}
            </Label>
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor="wa-tpl-channel">{t('channelLabel')}</Label>
              <NativeSelect
                id="wa-tpl-channel"
                className="w-full max-md:min-h-11"
                value={channelConnectionId}
                onChange={(e) => setChannelConnectionId(e.target.value)}
              >
                <NativeSelectOption value="">{t('channelStubOption')}</NativeSelectOption>
                {waChannels.map((c) => (
                  <NativeSelectOption key={c.id} value={c.id}>
                    {c.displayName}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor="wa-tpl-cap">{t('monthlyCapInput')}</Label>
              <Input
                id="wa-tpl-cap"
                className="tabular-nums max-md:min-h-11"
                inputMode="decimal"
                value={monthlyCapVnd}
                onChange={(e) => setMonthlyCapVnd(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="wa-tpl-unit">{t('unitCostInput')}</Label>
              <Input
                id="wa-tpl-unit"
                className="tabular-nums max-md:min-h-11"
                inputMode="decimal"
                value={defaultUnitCostVnd}
                onChange={(e) => setDefaultUnitCostVnd(e.target.value)}
              />
            </div>
          </div>
          {saveConfig.isError ? <ErrorText message={errorMessage(saveConfig.error)} /> : null}
          {configSaved ? <p className="text-xs text-primary">{t('configSaved')}</p> : null}
          <Button type="submit" className="max-md:min-h-11" disabled={saveConfig.isPending}>
            {saveConfig.isPending ? t('saving') : t('saveConfig')}
          </Button>
        </form>
      ) : null}

      {d ? (
        <div className="space-y-3 border-t border-border pt-4">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('templatesSectionTitle')}</h4>
          <p className="text-xs text-muted-foreground">{t('templatesSectionHint')}</p>
          {disableTemplate.isError ? <ErrorText message={errorMessage(disableTemplate.error)} /> : null}
          <ul className="space-y-2">
            {d.templates.map((tmpl) => (
              <li key={tmpl.noticeType} className="rounded-lg border border-border p-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-medium text-foreground">
                        {t(`noticeTypes.${tmpl.noticeType}`)}
                      </span>
                      <Badge variant={tmpl.enabled ? 'default' : 'secondary'}>
                        {tmpl.enabled ? t('templateOn') : t('templateOff')}
                      </Badge>
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {fmt.money(tmpl.unitCostVnd, 'VND')}
                      </span>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      <span className="font-mono">{tmpl.templateName}</span> ({tmpl.languageCode})
                    </p>
                    <p className="text-xs text-foreground">{tmpl.templatePreview}</p>
                  </div>
                  {canManage ? (
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="max-md:min-h-11"
                        onClick={() => openEditor(tmpl)}
                      >
                        {t('editTemplate')}
                      </Button>
                      {tmpl.enabled ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="max-md:min-h-11"
                          disabled={disableTemplate.isPending}
                          onClick={() => disableTemplate.mutate({ noticeType: tmpl.noticeType })}
                        >
                          {t('disableTemplate')}
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
                {templateSaved === tmpl.noticeType ? (
                  <p className="mt-2 text-xs text-primary">{t('templateSaved')}</p>
                ) : null}
              </li>
            ))}
          </ul>

          {editingNotice && draft ? (
            <form className="space-y-3 rounded-lg border border-border bg-muted/30 p-3" onSubmit={onSaveTemplate}>
              <p className="text-sm font-medium text-foreground">
                {t('editingTitle', { notice: t(`noticeTypes.${editingNotice}`) })}
              </p>
              <div className="flex items-center gap-2 max-md:min-h-11">
                <Checkbox
                  id="wa-tmpl-edit-enabled"
                  checked={draft.enabled}
                  onCheckedChange={(v) => setDraft({ ...draft, enabled: v === true })}
                />
                <Label htmlFor="wa-tmpl-edit-enabled" className="cursor-pointer text-sm">
                  {t('templateEnableToggle')}
                </Label>
              </div>
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="space-y-1">
                  <Label htmlFor="wa-tmpl-name">{t('metaTemplateName')}</Label>
                  <Input
                    id="wa-tmpl-name"
                    className="font-mono max-md:min-h-11"
                    value={draft.templateName}
                    onChange={(e) => setDraft({ ...draft, templateName: e.target.value })}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="wa-tmpl-lang">{t('languageCode')}</Label>
                  <Input
                    id="wa-tmpl-lang"
                    className="max-md:min-h-11"
                    value={draft.languageCode}
                    onChange={(e) => setDraft({ ...draft, languageCode: e.target.value })}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="wa-tmpl-cost">{t('unitCostInput')}</Label>
                  <Input
                    id="wa-tmpl-cost"
                    className="tabular-nums max-md:min-h-11"
                    inputMode="decimal"
                    value={draft.unitCostVnd}
                    onChange={(e) => setDraft({ ...draft, unitCostVnd: e.target.value })}
                  />
                </div>
              </div>
              <div className="space-y-1">
                <Label htmlFor="wa-tmpl-display">{t('displayNameLabel')}</Label>
                <Input
                  id="wa-tmpl-display"
                  className="max-md:min-h-11"
                  value={draft.displayName}
                  onChange={(e) => setDraft({ ...draft, displayName: e.target.value })}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="wa-tmpl-preview">{t('previewLabel')}</Label>
                <Textarea
                  id="wa-tmpl-preview"
                  rows={2}
                  value={draft.templatePreview}
                  onChange={(e) => setDraft({ ...draft, templatePreview: e.target.value })}
                />
              </div>
              {saveTemplate.isError ? <ErrorText message={errorMessage(saveTemplate.error)} /> : null}
              <div className="flex flex-wrap items-center gap-2">
                <Button type="submit" className="max-md:min-h-11" disabled={saveTemplate.isPending}>
                  {saveTemplate.isPending ? t('saving') : t('saveTemplate')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="max-md:min-h-11"
                  onClick={() => {
                    setEditingNotice(null);
                    setDraft(null);
                  }}
                >
                  {t('cancel')}
                </Button>
              </div>
            </form>
          ) : null}
        </div>
      ) : null}

      <div className="grid gap-4 border-t border-border pt-4 md:grid-cols-2">
        <div className="space-y-2">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('consentSectionTitle')}</h4>
          <p className="text-xs text-muted-foreground">{t('consentSectionHint')}</p>
          <div className="space-y-1">
            <Label htmlFor="wa-consent-party">{t('partyIdLabel')}</Label>
            <Input
              id="wa-consent-party"
              className="font-mono max-md:min-h-11"
              placeholder={t('uuidPlaceholder')}
              value={consentPartyId}
              onChange={(e) => {
                setConsentPartyId(e.target.value);
                setConsentNotice(null);
              }}
            />
          </div>
          {confirmConsent.isError ? <ErrorText message={errorMessage(confirmConsent.error)} /> : null}
          {revokeConsent.isError ? <ErrorText message={errorMessage(revokeConsent.error)} /> : null}
          {consentNotice ? <p className="text-xs text-primary">{consentNotice}</p> : null}
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              className="max-md:min-h-11"
              disabled={!consentPartyId.trim() || confirmConsent.isPending}
              onClick={() => confirmConsent.mutate({ partyId: consentPartyId.trim() })}
            >
              {t('confirmConsentBtn')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className="max-md:min-h-11"
              disabled={!consentPartyId.trim() || revokeConsent.isPending}
              onClick={() => revokeConsent.mutate({ partyId: consentPartyId.trim() })}
            >
              {t('revokeConsentBtn')}
            </Button>
          </div>
        </div>

        {canManage ? (
          <form className="space-y-2" onSubmit={onSendManual}>
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('manualSendTitle')}</h4>
          <p className="text-xs text-muted-foreground">{t('manualSendHint')}</p>
          <div className="space-y-1">
            <Label htmlFor="wa-send-notice">{t('noticeTypeLabel')}</Label>
            <NativeSelect
              id="wa-send-notice"
              className="w-full max-md:min-h-11"
              value={sendNoticeType}
              onChange={(e) => setSendNoticeType(e.target.value as WhatsAppTemplateNoticeType)}
            >
              <NativeSelectOption value="booking_confirmation">{t('noticeTypes.booking_confirmation')}</NativeSelectOption>
              <NativeSelectOption value="booking_reminder">{t('noticeTypes.booking_reminder')}</NativeSelectOption>
              <NativeSelectOption value="order_confirmation">{t('noticeTypes.order_confirmation')}</NativeSelectOption>
              <NativeSelectOption value="payment_receipt">{t('noticeTypes.payment_receipt')}</NativeSelectOption>
            </NativeSelect>
          </div>
          <div className="space-y-1">
            <Label htmlFor="wa-send-target">
              {isBookingSend ? t('bookingIdLabel') : t('orderIdLabel')}
            </Label>
            <Input
              id="wa-send-target"
              className="font-mono max-md:min-h-11"
              placeholder={t('uuidPlaceholder')}
              value={sendTargetId}
              onChange={(e) => {
                setSendTargetId(e.target.value);
                setSendResult(null);
              }}
            />
          </div>
          {sendManual.isError ? <ErrorText message={errorMessage(sendManual.error)} /> : null}
          {sendResult ? (
            <p className="text-xs text-primary">
              {sendResult.deduplicated
                ? t('sendDeduplicated', { id: sendResult.id.slice(0, 8) })
                : t('sendQueued', { id: sendResult.id.slice(0, 8) })}
            </p>
          ) : null}
          <Button type="submit" className="max-md:min-h-11" disabled={!sendTargetId.trim() || sendManual.isPending}>
            {sendManual.isPending ? t('sending') : t('sendNowBtn')}
          </Button>
          </form>
        ) : null}
      </div>

      {d && d.recentSends.length > 0 ? (
        <div className="space-y-2 border-t border-border pt-4">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('recentSendsTitle')}</h4>
          <ul className="divide-y divide-border rounded-lg border border-border">
            {d.recentSends.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium text-foreground">{t(`noticeTypes.${s.noticeType}`)}</span>
                  <Badge variant={s.status === 'sent' ? 'default' : s.status === 'failed' ? 'destructive' : 'secondary'}>
                    {t(`sendStatus.${s.status}`)}
                  </Badge>
                  <Badge variant="outline">
                    {s.transportMode === 'live' ? t('transportLive') : t('transportStub')}
                  </Badge>
                </div>
                <div className="flex items-center gap-3 tabular-nums text-muted-foreground">
                  <span>{fmt.money(s.costVnd, 'VND')}</span>
                  <span>{fmt.dateTime(s.createdAt)}</span>
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </Card>
  );
}
