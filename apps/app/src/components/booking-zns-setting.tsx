// SPDX-License-Identifier: AGPL-3.0-only
// Zalo ZNS booking reminder settings inside SalesProcessCard (#6829):
// Owner approves one fixed Zalo-approved booking reminder template and sets the monthly VND cap (with step-up MFA).
// Owners and admins see current monthly spend and can turn ZNS reminders off at once.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { useZaloZnsVisible } from '../lib/zns-visibility.ts';

export function BookingZnsSetting() {
  const t = useTranslations('booking');
  const channels = useQuery(orpc.channels.list.queryOptions({ input: { includeMessaging: true } }));
  const znsVisible = useZaloZnsVisible({ channels: channels.data });
  const config = useQuery({
    ...orpc.crm.bookings.znsConfig.queryOptions({ input: {} }),
    enabled: znsVisible,
  });
  const zaloChannels = (channels.data ?? []).filter((c) => c.provider === 'zalo_oa' && c.status === 'active');

  const [channelConnectionId, setChannelConnectionId] = useState('');
  const [templateId, setTemplateId] = useState('');
  const [templateName, setTemplateName] = useState('');
  const [templatePreview, setTemplatePreview] = useState('');
  const [unitCostVnd, setUnitCostVnd] = useState('350');
  const [monthlyCapVnd, setMonthlyCapVnd] = useState('100000');
  const [enabled, setEnabled] = useState(true);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    const d = config.data;
    if (!d) return;
    if (d.channelConnectionId) setChannelConnectionId(d.channelConnectionId);
    if (d.templateId) setTemplateId(d.templateId);
    if (d.templateName) setTemplateName(d.templateName);
    if (d.templatePreview) setTemplatePreview(d.templatePreview);
    if (d.unitCostVnd) setUnitCostVnd(d.unitCostVnd);
    if (d.monthlyCapVnd) setMonthlyCapVnd(d.monthlyCapVnd);
    if (d.configured) setEnabled(d.enabled);
  }, [config.data]);

  const effectiveChannelId = channelConnectionId || zaloChannels[0]?.id || '';

  const save = useMutation(
    orpc.crm.bookings.setZnsConfig.mutationOptions({
      onSuccess: () => {
        setSaved(true);
        void queryClient.invalidateQueries({ queryKey: orpc.crm.bookings.znsConfig.queryKey({ input: {} }) });
      },
    }),
  );

  const disable = useMutation(
    orpc.crm.bookings.disableZnsConfig.mutationOptions({
      onSuccess: () => {
        setSaved(false);
        void queryClient.invalidateQueries({ queryKey: orpc.crm.bookings.znsConfig.queryKey({ input: {} }) });
      },
    }),
  );

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSaved(false);
    if (!effectiveChannelId) return;
    save.mutate({
      enabled,
      channelConnectionId: effectiveChannelId,
      templateId: templateId.trim(),
      templateName: templateName.trim(),
      templatePreview: templatePreview.trim(),
      unitCostVnd: unitCostVnd.trim(),
      monthlyCapVnd: monthlyCapVnd.trim(),
    });
  };

  if (!znsVisible) return null;

  const d = config.data;

  return (
    <section className="space-y-3 border-t border-border pt-4" aria-label={t('znsTitle')}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-medium text-foreground">{t('znsTitle')}</h3>
          <p className="mt-1 text-xs text-muted-foreground">{t('znsIntro')}</p>
        </div>
        {d ? (
          <span className="rounded-full border border-border px-2.5 py-0.5 text-xs font-medium text-foreground">
            {d.enabled ? t('znsStatusEnabled') : t('znsStatusDisabled')}
          </span>
        ) : null}
      </div>

      {d?.configured ? (
        <p className="text-xs text-muted-foreground">
          {t('znsUsage', {
            month: d.monthKey,
            spent: d.spentVnd,
            cap: d.monthlyCapVnd ?? '0.00',
            remaining: d.remainingVnd,
            sent: String(d.sentCount),
            queued: String(d.queuedCount),
            unknown: String(d.unknownCount),
            failed: String(d.failedCount),
          })}
        </p>
      ) : null}

      <form className="space-y-3" onSubmit={onSubmit}>
        <div className="space-y-1">
          <Label htmlFor="booking-zns-channel">{t('znsChannelLabel')}</Label>
          <NativeSelect
            id="booking-zns-channel"
            className="min-h-11 w-full"
            value={effectiveChannelId}
            onChange={(e) => setChannelConnectionId(e.target.value)}
            disabled={zaloChannels.length === 0}
          >
            {zaloChannels.length === 0 ? <NativeSelectOption value="">{t('znsChannelEmpty')}</NativeSelectOption> : null}
            {zaloChannels.map((c) => (
              <NativeSelectOption key={c.id} value={c.id}>
                {c.displayName}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="booking-zns-template-id">{t('znsTemplateIdLabel')}</Label>
            <Input
              id="booking-zns-template-id"
              required
              maxLength={64}
              value={templateId}
              onChange={(e) => setTemplateId(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="booking-zns-template-name">{t('znsTemplateNameLabel')}</Label>
            <Input
              id="booking-zns-template-name"
              required
              maxLength={120}
              value={templateName}
              onChange={(e) => setTemplateName(e.target.value)}
            />
          </div>
        </div>

        <div className="space-y-1">
          <Label htmlFor="booking-zns-template-preview">{t('znsTemplatePreviewLabel')}</Label>
          <Textarea
            id="booking-zns-template-preview"
            required
            rows={2}
            maxLength={500}
            value={templatePreview}
            onChange={(e) => setTemplatePreview(e.target.value)}
          />
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="booking-zns-unit-cost">{t('znsUnitCostLabel')}</Label>
            <Input
              id="booking-zns-unit-cost"
              required
              inputMode="decimal"
              value={unitCostVnd}
              onChange={(e) => setUnitCostVnd(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="booking-zns-monthly-cap">{t('znsMonthlyCapLabel')}</Label>
            <Input
              id="booking-zns-monthly-cap"
              required
              inputMode="decimal"
              value={monthlyCapVnd}
              onChange={(e) => setMonthlyCapVnd(e.target.value)}
            />
          </div>
        </div>

        <label htmlFor="booking-zns-enabled" className="flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
          <Checkbox
            id="booking-zns-enabled"
            checked={enabled}
            onCheckedChange={(checked) => setEnabled(checked === true)}
          />
          <span>{t('znsEnableLabel')}</span>
        </label>

        <p className="text-xs text-muted-foreground">{t('znsOwnerOnly')}</p>

        <div className="flex flex-wrap gap-2">
          <Button type="submit" className="min-h-11" loading={save.isPending} disabled={save.isPending || !effectiveChannelId}>
            {t('znsSave')}
          </Button>
          {d?.enabled ? (
            <Button type="button" variant="outline" className="min-h-11" loading={disable.isPending} onClick={() => disable.mutate({})}>
              {t('znsDisable')}
            </Button>
          ) : null}
        </div>

        {saved ? <p className="text-xs text-foreground" role="status">{t('znsSaved')}</p> : null}
        {save.error ? <ErrorText>{errorMessage(save.error)}</ErrorText> : null}
        {disable.error ? <ErrorText>{errorMessage(disable.error)}</ErrorText> : null}
      </form>
    </section>
  );
}
