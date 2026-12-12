// SPDX-License-Identifier: AGPL-3.0-only
// Zalo OA follower broadcast panel (#8182, owner decision 2026-12-12):
// - AI-off experience: owner/admin drafts text (<= 2000 chars), optional Social library image, and optional https button,
//   sees live eligible follower count and VND cost estimate, configures monthly VND cap (default 0.00, MFA-gated),
//   and sends directly; Uy's AI-drafted broadcasts appear in the same list with an AI badge.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  ZALO_BROADCAST_BODY_MAX,
  ZALO_BROADCAST_BUTTON_LABEL_MAX,
  ZALO_BROADCAST_DEFAULT_COOLDOWN_DAYS,
  ZALO_BROADCAST_DEFAULT_RECENCY_DAYS,
  type ZaloBroadcastConfigView,
  type ZaloBroadcastItemView,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { ErrorText } from './ui.tsx';

const PRESET_RECENCY_DAYS = [30, 90, 180] as const;

export function ZaloBroadcastPanel({ isOwner }: { isOwner: boolean }) {
  const t = useTranslations('conversations');
  const fmt = useFormat();
  const overviewKey = orpc.conversations.zaloBroadcastOverview.queryKey({ input: {} });
  const overview = useQuery(orpc.conversations.zaloBroadcastOverview.queryOptions({ input: {} }));

  const [selectedOaId, setSelectedOaId] = useState<string>('');
  const [cfgEnabled, setCfgEnabled] = useState(false);
  const [cfgUnitCost, setCfgUnitCost] = useState('0.00');
  const [cfgMonthlyCap, setCfgMonthlyCap] = useState('0.00');
  const [cfgCooldownDays, setCfgCooldownDays] = useState(String(ZALO_BROADCAST_DEFAULT_COOLDOWN_DAYS));
  const [cfgDirty, setCfgDirty] = useState(false);

  const [editingId, setEditingId] = useState<string | undefined>(undefined);
  const [body, setBody] = useState('');
  const [mediaFileId, setMediaFileId] = useState('');
  const [buttonLabel, setButtonLabel] = useState('');
  const [buttonUrl, setButtonUrl] = useState('');
  const [recencyDays, setRecencyDays] = useState<number>(ZALO_BROADCAST_DEFAULT_RECENCY_DAYS);

  const accounts = overview.data?.accounts ?? [];
  const activeAccount: ZaloBroadcastConfigView | undefined =
    accounts.find((a) => a.channelConnectionId === selectedOaId) ?? accounts[0];

  useEffect(() => {
    if (!activeAccount) return;
    if (selectedOaId !== activeAccount.channelConnectionId) {
      setSelectedOaId(activeAccount.channelConnectionId);
    }
    if (!cfgDirty) {
      setCfgEnabled(activeAccount.enabled);
      setCfgUnitCost(activeAccount.unitCostVnd);
      setCfgMonthlyCap(activeAccount.monthlyCapVnd);
      setCfgCooldownDays(String(activeAccount.cooldownDays));
    }
  }, [activeAccount, cfgDirty, selectedOaId]);

  const saveConfig = useMutation({
    scope: { id: 'zalo-broadcast-config' },
    mutationFn: () => {
      if (!activeAccount) throw new Error('No Zalo OA selected');
      const cooldownParsed = Number.parseInt(cfgCooldownDays, 10);
      return client.conversations.zaloBroadcastConfigSet({
        channelConnectionId: activeAccount.channelConnectionId,
        enabled: cfgEnabled,
        unitCostVnd: cfgUnitCost.trim() || '0.00',
        monthlyCapVnd: cfgMonthlyCap.trim() || '0.00',
        cooldownDays: Number.isInteger(cooldownParsed) ? cooldownParsed : ZALO_BROADCAST_DEFAULT_COOLDOWN_DAYS,
        defaultRecencyDays: activeAccount.defaultRecencyDays,
      });
    },
    onSuccess: () => {
      setCfgDirty(false);
      void queryClient.invalidateQueries({ queryKey: overviewKey });
    },
  });

  const saveDraft = useMutation({
    scope: { id: 'zalo-broadcast-draft' },
    mutationFn: () => {
      if (!activeAccount) throw new Error('No Zalo OA selected');
      const trimmedLabel = buttonLabel.trim();
      const trimmedUrl = buttonUrl.trim();
      return client.conversations.zaloBroadcastDraftSave({
        ...(editingId ? { broadcastId: editingId } : {}),
        channelConnectionId: activeAccount.channelConnectionId,
        body: body.trim(),
        mediaFileId: mediaFileId || null,
        buttonLabel: trimmedLabel || null,
        buttonUrl: trimmedUrl || null,
        recencyDays,
      });
    },
    onSuccess: () => {
      setEditingId(undefined);
      setBody('');
      setMediaFileId('');
      setButtonLabel('');
      setButtonUrl('');
      void queryClient.invalidateQueries({ queryKey: overviewKey });
    },
  });

  const sendBroadcast = useMutation({
    scope: { id: 'zalo-broadcast-send' },
    mutationFn: (item: { broadcastId: string; revision: number }) =>
      client.conversations.zaloBroadcastSend({ broadcastId: item.broadcastId, revision: item.revision }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: overviewKey });
    },
  });

  const heading = <h2 className="text-sm font-medium text-muted-foreground">{t('zaloBroadcast.title')}</h2>;

  if (overview.isError) {
    return (
      <Card className="block space-y-2 p-4" data-testid="zalo-broadcast-error">
        {heading}
        <ErrorText>{errorMessage(overview.error)}</ErrorText>
        <Button type="button" size="sm" variant="outline" className="min-h-11" onClick={() => void overview.refetch()}>
          {t('retention.retry')}
        </Button>
      </Card>
    );
  }
  if (!overview.data) return null;

  if (!activeAccount) {
    return (
      <Card className="block space-y-2 p-4" data-testid="zalo-broadcast-empty">
        {heading}
        <p className="text-sm text-muted-foreground">{t('zaloBroadcast.noOa')}</p>
      </Card>
    );
  }

  const broadcastsForOa = overview.data.broadcasts.filter((b) => b.channelConnectionId === activeAccount.channelConnectionId);
  const editingDraft = editingId ? broadcastsForOa.find((b) => b.id === editingId) : undefined;
  const isPresetRecency = PRESET_RECENCY_DAYS.includes(recencyDays as (typeof PRESET_RECENCY_DAYS)[number]);
  const liveAudienceForRecency =
    recencyDays === 30
      ? activeAccount.countsByRecency.days30
      : recencyDays === 90
        ? activeAccount.countsByRecency.days90
        : recencyDays === 180
          ? activeAccount.countsByRecency.days180
          : editingDraft && editingDraft.recencyDays === recencyDays
            ? editingDraft.audienceCount
            : activeAccount.eligibleCount;
  const previewCostVnd = money(activeAccount.unitCostVnd).times(liveAudienceForRecency).toFixed(2);
  const buttonMismatch = (buttonLabel.trim() === '') !== (buttonUrl.trim() === '');

  const loadDraftForEdit = (item: ZaloBroadcastItemView) => {
    setEditingId(item.id);
    setBody(item.body);
    setMediaFileId(item.mediaFileId ?? '');
    setButtonLabel(item.buttonLabel ?? '');
    setButtonUrl(item.buttonUrl ?? '');
    setRecencyDays(item.recencyDays);
  };

  return (
    <Card className="block space-y-4 p-4" data-testid="zalo-broadcast-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {heading}
        <Badge variant={activeAccount.enabled ? 'secondary' : 'outline'}>
          {activeAccount.enabled ? t('zaloBroadcast.statusEnabled') : t('zaloBroadcast.statusDisabled')}
        </Badge>
      </div>
      <p className="text-xs text-muted-foreground">{t('zaloBroadcast.hint')}</p>

      {accounts.length > 1 && (
        <div className="space-y-1">
          <Label htmlFor="zalo-broadcast-oa">{t('zaloBroadcast.oaLabel')}</Label>
          <NativeSelect
            id="zalo-broadcast-oa"
            className="min-h-11"
            value={activeAccount.channelConnectionId}
            onChange={(e) => {
              setSelectedOaId(e.target.value);
              setCfgDirty(false);
              setEditingId(undefined);
            }}
          >
            {accounts.map((a) => (
              <option key={a.channelConnectionId} value={a.channelConnectionId}>
                {a.displayName}
              </option>
            ))}
          </NativeSelect>
        </div>
      )}

      <dl className="grid grid-cols-1 gap-2 rounded-md border border-border p-3 text-sm sm:grid-cols-3">
        <div>
          <dt className="text-xs text-muted-foreground">{t('zaloBroadcast.eligibleSummary')}</dt>
          <dd className="font-medium text-foreground">
            {t('zaloBroadcast.eligibleBuckets', {
              d30: String(activeAccount.countsByRecency.days30),
              d90: String(activeAccount.countsByRecency.days90),
              d180: String(activeAccount.countsByRecency.days180),
            })}
          </dd>
          <p className="text-xs text-muted-foreground">{t('zaloBroadcast.optedOutCount', { count: String(activeAccount.optedOutCount) })}</p>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t('zaloBroadcast.monthlyBudgetSummary', { month: activeAccount.monthKey })}</dt>
          <dd className="font-medium text-foreground">
            {fmt.money(activeAccount.spentThisMonthVnd, 'VND')} / {fmt.money(activeAccount.monthlyCapVnd, 'VND')}
          </dd>
          <p className="text-xs text-muted-foreground">
            {t('zaloBroadcast.remainingBudget', { amount: fmt.money(activeAccount.remainingThisMonthVnd, 'VND') })}
          </p>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t('zaloBroadcast.cooldownLabel')}</dt>
          <dd className="font-medium text-foreground">
            {activeAccount.cooldownActive && activeAccount.nextAllowedAt
              ? t('zaloBroadcast.cooldownActiveUntil', { at: fmt.dateTime(activeAccount.nextAllowedAt) })
              : t('zaloBroadcast.cooldownReady', { days: String(activeAccount.cooldownDays) })}
          </dd>
        </div>
      </dl>

      {isOwner && (
        <div className="space-y-3 rounded-md border border-border p-3">
          <p className="text-sm font-medium text-foreground">{t('zaloBroadcast.capSettingsTitle')}</p>
          <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground">
            <Checkbox
              checked={cfgEnabled}
              onCheckedChange={(v) => {
                setCfgEnabled(v === true);
                setCfgDirty(true);
              }}
            />
            <span>{t('zaloBroadcast.enableLabel')}</span>
          </label>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor="zalo-broadcast-unit-cost">{t('zaloBroadcast.unitCostLabel')}</Label>
              <Input
                id="zalo-broadcast-unit-cost"
                className="min-h-11"
                inputMode="decimal"
                value={cfgUnitCost}
                onChange={(e) => {
                  setCfgUnitCost(e.target.value);
                  setCfgDirty(true);
                }}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="zalo-broadcast-monthly-cap">{t('zaloBroadcast.monthlyCapLabel')}</Label>
              <Input
                id="zalo-broadcast-monthly-cap"
                className="min-h-11"
                inputMode="decimal"
                value={cfgMonthlyCap}
                onChange={(e) => {
                  setCfgMonthlyCap(e.target.value);
                  setCfgDirty(true);
                }}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="zalo-broadcast-cooldown-days">{t('zaloBroadcast.cooldownDaysLabel')}</Label>
              <Input
                id="zalo-broadcast-cooldown-days"
                className="min-h-11"
                inputMode="numeric"
                value={cfgCooldownDays}
                onChange={(e) => {
                  setCfgCooldownDays(e.target.value);
                  setCfgDirty(true);
                }}
              />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">{t('zaloBroadcast.mfaNote')}</p>
          {saveConfig.isError && <ErrorText>{errorMessage(saveConfig.error)}</ErrorText>}
          <Button type="button" size="sm" variant="outline" className="min-h-11" disabled={saveConfig.isPending} onClick={() => saveConfig.mutate()}>
            {t('zaloBroadcast.saveCap')}
          </Button>
        </div>
      )}

      <div className="space-y-3 rounded-md border border-border p-3">
        <p className="text-sm font-medium text-foreground">
          {editingId ? t('zaloBroadcast.editDraftTitle') : t('zaloBroadcast.composeTitle')}
        </p>
        <div className="space-y-1">
          <Label htmlFor="zalo-broadcast-recency">{t('zaloBroadcast.recencyLabel')}</Label>
          <NativeSelect
            id="zalo-broadcast-recency"
            className="min-h-11"
            value={String(recencyDays)}
            onChange={(e) => setRecencyDays(Number.parseInt(e.target.value, 10))}
          >
            {!isPresetRecency && (
              <option value={String(recencyDays)}>{t('zaloBroadcast.recencyDaysOption', { days: String(recencyDays) })}</option>
            )}
            <option value="30">{t('zaloBroadcast.recencyDaysOption', { days: '30' })}</option>
            <option value="90">{t('zaloBroadcast.recencyDaysOption', { days: '90' })}</option>
            <option value="180">{t('zaloBroadcast.recencyDaysOption', { days: '180' })}</option>
          </NativeSelect>
        </div>
        <p className="text-xs text-muted-foreground" data-testid="zalo-broadcast-estimate">
          {t('zaloBroadcast.estimateLine', {
            count: String(liveAudienceForRecency),
            cost: fmt.money(previewCostVnd, 'VND'),
          })}
        </p>
        <div className="space-y-1">
          <Label htmlFor="zalo-broadcast-body">{t('zaloBroadcast.bodyLabel')}</Label>
          <Textarea
            id="zalo-broadcast-body"
            rows={4}
            maxLength={ZALO_BROADCAST_BODY_MAX}
            placeholder={t('zaloBroadcast.bodyPlaceholder')}
            value={body}
            onChange={(e) => setBody(e.target.value)}
          />
          <p className="text-xs text-muted-foreground">
            {body.length} / {ZALO_BROADCAST_BODY_MAX}
          </p>
        </div>
        <div className="space-y-1">
          <Label htmlFor="zalo-broadcast-image">{t('zaloBroadcast.imageLabel')}</Label>
          <NativeSelect
            id="zalo-broadcast-image"
            className="min-h-11"
            value={mediaFileId}
            onChange={(e) => setMediaFileId(e.target.value)}
          >
            <option value="">{t('zaloBroadcast.noImage')}</option>
            {overview.data.libraryImages.map((img) => (
              <option key={img.fileId} value={img.fileId}>
                {img.filename}
              </option>
            ))}
          </NativeSelect>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="zalo-broadcast-btn-label">{t('zaloBroadcast.buttonLabel')}</Label>
            <Input
              id="zalo-broadcast-btn-label"
              className="min-h-11"
              maxLength={ZALO_BROADCAST_BUTTON_LABEL_MAX}
              placeholder={t('zaloBroadcast.buttonLabelPlaceholder')}
              value={buttonLabel}
              onChange={(e) => setButtonLabel(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="zalo-broadcast-btn-url">{t('zaloBroadcast.buttonUrlLabel')}</Label>
            <Input
              id="zalo-broadcast-btn-url"
              className="min-h-11"
              type="url"
              placeholder="https://example.com"
              value={buttonUrl}
              onChange={(e) => setButtonUrl(e.target.value)}
            />
          </div>
        </div>
        {buttonMismatch && <ErrorText>{t('zaloBroadcast.buttonPairError')}</ErrorText>}
        {saveDraft.isError && <ErrorText>{errorMessage(saveDraft.error)}</ErrorText>}
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            className="min-h-11"
            disabled={saveDraft.isPending || body.trim().length === 0 || buttonMismatch}
            onClick={() => saveDraft.mutate()}
          >
            {t('zaloBroadcast.saveDraft')}
          </Button>
          {editingId && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11"
              onClick={() => {
                setEditingId(undefined);
                setBody('');
                setMediaFileId('');
                setButtonLabel('');
                setButtonUrl('');
              }}
            >
              {t('cancel')}
            </Button>
          )}
        </div>
      </div>

      {broadcastsForOa.length > 0 && (
        <div className="space-y-2">
          <p className="text-sm font-medium text-foreground">{t('zaloBroadcast.historyTitle')}</p>
          {sendBroadcast.isError && <ErrorText>{errorMessage(sendBroadcast.error)}</ErrorText>}
          <ul className="space-y-2">
            {broadcastsForOa.map((item) => (
              <li key={item.id} className="space-y-2 rounded-md border border-border p-3 text-sm">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant={item.status === 'sent' ? 'secondary' : 'outline'}>
                      {t(`zaloBroadcast.status_${item.status}`)}
                    </Badge>
                    {item.origin === 'ai' && <Badge variant="proposal">{t('zaloBroadcast.aiDraftBadge')}</Badge>}
                  </div>
                  <span className="text-xs text-muted-foreground">
                    {t('zaloBroadcast.rowMeta', {
                      count: String(item.audienceCount),
                      cost: fmt.money(item.estimatedCostVnd, 'VND'),
                    })}
                  </span>
                </div>
                <p className="whitespace-pre-wrap break-words text-foreground">{item.body}</p>
                {item.mediaFilename && (
                  <p className="text-xs text-muted-foreground">{t('zaloBroadcast.rowImage', { filename: item.mediaFilename })}</p>
                )}
                {item.buttonLabel && item.buttonUrl && (
                  <p className="text-xs text-muted-foreground">
                    {t('zaloBroadcast.rowButton', { label: item.buttonLabel, url: item.buttonUrl })}
                  </p>
                )}
                {item.status === 'sent' && (
                  <p className="text-xs text-muted-foreground">
                    {t('zaloBroadcast.rowDelivered', { sent: String(item.sentCount), failed: String(item.failedCount) })}
                  </p>
                )}
                {item.errorCode && <ErrorText>{errorMessage({ code: item.errorCode })}</ErrorText>}
                {item.status === 'draft' && (
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" size="sm" variant="outline" className="min-h-11" onClick={() => loadDraftForEdit(item)}>
                      {t('zaloBroadcast.editAction')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      className="min-h-11"
                      disabled={sendBroadcast.isPending || !activeAccount.enabled || activeAccount.cooldownActive}
                      onClick={() => sendBroadcast.mutate({ broadcastId: item.id, revision: item.revision })}
                    >
                      {t('zaloBroadcast.sendAction')}
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}
