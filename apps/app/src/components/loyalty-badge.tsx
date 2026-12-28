// SPDX-License-Identifier: AGPL-3.0-only
// Customer Loyalty Tier badge and detail/Inbox card (#12391, Wave F5):
// - Zero raw colors: maps LoyaltyAccentColor strictly to @ludy/ui Badge semantic variants.
// - Compact mode for Inbox sidebar (above Chat Commerce direct orders) and full mode for Contact/Company detail.
// - Owner/Admin manual VIP override dialog with localized closeLabel and 44px mobile touch targets.
// - Dy loyalty recognition message draft (inline copyable/editable draft, zero auto-send, zero chat drawer).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  LOYALTY_OVERRIDE_REASON_MAX,
  type LoyaltyAccentColor,
  type LoyaltyMessageKind,
  type LoyaltyMessageSuggestOutput,
  type PartyLoyaltyCompact,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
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
import { Textarea } from '@ludy/ui/components/textarea';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { ErrorText } from './ui.tsx';

export type LoyaltyBadgeVariant = 'secondary' | 'brand' | 'warning' | 'success' | 'proposal' | 'destructive';

export function loyaltyBadgeVariant(color: LoyaltyAccentColor): LoyaltyBadgeVariant {
  switch (color) {
    case 'sky':
      return 'brand';
    case 'amber':
      return 'warning';
    case 'emerald':
      return 'success';
    case 'violet':
      return 'proposal';
    case 'rose':
      return 'destructive';
    case 'slate':
    default:
      return 'secondary';
  }
}

export function LoyaltyTierBadge({
  loyalty,
  showOrders = false,
  testId = 'loyalty-tier-badge',
}: {
  loyalty: Pick<PartyLoyaltyCompact, 'tierCode' | 'tierName' | 'accentColor' | 'isManualOverride' | 'isRepeatBuyer' | 'orderCount'>;
  showOrders?: boolean;
  testId?: string;
}) {
  const t = useTranslations('contacts.loyalty');
  const f = useFormat();
  return (
    <span className="inline-flex flex-wrap items-center gap-1" data-testid={testId}>
      <Badge variant={loyaltyBadgeVariant(loyalty.accentColor)} data-testid={`${testId}-tier`}>
        {loyalty.tierName}
      </Badge>
      {loyalty.isRepeatBuyer && (
        <Badge variant="outline" data-testid={`${testId}-repeat`}>
          {showOrders ? t('repeatOrdersBadge', { count: f.number(loyalty.orderCount) }) : t('repeatBadge')}
        </Badge>
      )}
    </span>
  );
}

function invalidateLoyaltyQueries(partyId: string) {
  void queryClient.invalidateQueries({ queryKey: orpc.crm.loyalty.getParty.queryOptions({ input: { partyId } }).queryKey });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.contacts.get.queryOptions({ input: { partyId } }).queryKey });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.contacts.list.key() });
}

export function PartyLoyaltyCard({
  partyId,
  conversationId,
  canEdit,
  canManage,
  compact = false,
  initialLoyalty = null,
  paused = false,
}: {
  partyId: string;
  conversationId?: string;
  canEdit: boolean;
  canManage: boolean;
  compact?: boolean;
  initialLoyalty?: PartyLoyaltyCompact | null;
  paused?: boolean;
}) {
  const t = useTranslations('contacts.loyalty');
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const f = useFormat();

  const [overrideOpen, setOverrideOpen] = useState(false);
  const [selectedTierCode, setSelectedTierCode] = useState<string>('');
  const [overrideReason, setOverrideReason] = useState('');
  const [overrideError, setOverrideError] = useState<string | null>(null);

  const [messageKind, setMessageKind] = useState<LoyaltyMessageKind | ''>('');
  const [suggestedDraft, setSuggestedDraft] = useState<LoyaltyMessageSuggestOutput | null>(null);
  const [draftText, setDraftText] = useState('');
  const [suggestError, setSuggestError] = useState<string | null>(null);

  const tierSelectId = useId();
  const reasonInputId = useId();
  const draftTextareaId = useId();

  const summaryQuery = useQuery({
    ...orpc.crm.loyalty.getParty.queryOptions({ input: { partyId } }),
    enabled: !paused,
    refetchOnWindowFocus: !paused,
    refetchOnReconnect: !paused,
    retry: false,
    staleTime: 30_000,
  });

  const tiersQuery = useQuery({
    ...orpc.crm.loyalty.tiers.queryOptions({ input: {} }),
    enabled: !paused && overrideOpen && canManage,
    refetchOnWindowFocus: !paused,
    refetchOnReconnect: !paused,
    retry: false,
  });

  const summary = summaryQuery.data ?? null;

  const overrideMutation = useMutation({
    mutationFn: () =>
      client.crm.loyalty.setOverride({
        partyId,
        tierCode: selectedTierCode === '' ? null : selectedTierCode,
        reason: overrideReason.trim() === '' ? null : overrideReason.trim(),
      }),
    onSuccess: () => {
      invalidateLoyaltyQueries(partyId);
      setOverrideOpen(false);
      setOverrideError(null);
      toast(t('overrideSaved'), 'success');
    },
    onError: (err) => setOverrideError(errorMessage(err)),
  });

  const suggestMutation = useMutation({
    mutationFn: (kind?: LoyaltyMessageKind) =>
      client.crm.loyalty.suggestMessage({
        partyId,
        ...(conversationId ? { conversationId } : {}),
        ...(kind ? { kind } : {}),
        locale: locale.startsWith('en') ? 'en' : 'vi',
      }),
    onSuccess: (res) => {
      setSuggestedDraft(res);
      setDraftText(res.message);
      setMessageKind(res.kind);
      setSuggestError(null);
    },
    onError: (err) => setSuggestError(errorMessage(err)),
  });

  const openOverrideDialog = () => {
    setSelectedTierCode(summary?.manualTierCode ?? '');
    setOverrideReason(summary?.manualOverrideReason ?? '');
    setOverrideError(null);
    setOverrideOpen(true);
  };

  const handleOverrideSubmit = (e: FormEvent) => {
    e.preventDefault();
    overrideMutation.mutate();
  };

  const handleCopyDraft = async () => {
    if (!draftText.trim()) return;
    try {
      await navigator.clipboard.writeText(draftText);
      toast(t('copiedToast'), 'success');
    } catch {
      toast(t('copyFailedToast'), 'error');
    }
  };

  const displayTier = summary
    ? {
        tierCode: summary.tierCode,
        tierName: summary.tierName,
        accentColor: summary.accentColor,
        isManualOverride: summary.isManualOverride,
        isRepeatBuyer: summary.isRepeatBuyer,
        orderCount: summary.orderCount,
      }
    : initialLoyalty;

  if (!displayTier && summaryQuery.isLoading) {
    return (
      <div className="rounded-md border border-border bg-muted/30 p-3 text-xs text-muted-foreground" data-testid="party-loyalty-loading">
        {t('loading')}
      </div>
    );
  }

  if (!displayTier) return null;

  const ltvText = summary
    ? f.money(summary.ltvTotal, summary.currency)
    : initialLoyalty
      ? f.money(initialLoyalty.ltvTotal, initialLoyalty.currency)
      : '0';
  const orderCount = summary?.orderCount ?? initialLoyalty?.orderCount ?? 0;

  const inner = (
    <div className={compact ? 'space-y-2 text-xs' : 'space-y-3 text-sm'} data-testid="party-loyalty-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {!compact && <h2 className="text-sm font-semibold text-foreground">{t('title')}</h2>}
          <LoyaltyTierBadge loyalty={displayTier} showOrders={!compact} testId="party-loyalty-badge" />
          {displayTier.isManualOverride && (
            <Badge variant="outline" data-testid="party-loyalty-manual-badge">
              {t('manualBadge')}
            </Badge>
          )}
        </div>
        {canManage && summary && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            onClick={openOverrideDialog}
            data-testid="party-loyalty-override-open"
          >
            {t('overrideAction')}
          </Button>
        )}
      </div>

      <dl className={compact ? 'grid grid-cols-2 gap-2' : 'grid grid-cols-2 gap-3'}>
        <div>
          <dt className="text-xs text-muted-foreground">{t('ltvLabel')}</dt>
          <dd className="font-semibold text-foreground tabular-nums" data-testid="party-loyalty-ltv">
            {ltvText}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{t('ordersLabel')}</dt>
          <dd className="font-semibold text-foreground tabular-nums" data-testid="party-loyalty-orders">
            {t('ordersValue', { count: f.number(orderCount) })}
          </dd>
        </div>
        {!compact && summary && summary.windowMode === 'rolling_12m' && (
          <div className="col-span-2">
            <dt className="text-xs text-muted-foreground">{t('rolling12mLabel')}</dt>
            <dd className="text-sm text-foreground tabular-nums">
              {f.money(summary.windowSpend, summary.currency)} ({t('ordersValue', { count: f.number(summary.windowOrderCount) })})
            </dd>
          </div>
        )}
      </dl>

      {summary && (
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            {summary.nextTierName === null ? (
              <span data-testid="party-loyalty-top-tier">{t('topTierReached')}</span>
            ) : summary.amountToNextTier && !/^0+(?:\.0+)?$/.test(summary.amountToNextTier) ? (
              <span data-testid="party-loyalty-next-tier">
                {t('nextTierProgress', {
                  amount: f.money(summary.amountToNextTier, summary.currency),
                  tier: summary.nextTierName,
                })}
              </span>
            ) : (
              <span />
            )}
            <span className="tabular-nums">{summary.progressPct}%</span>
          </div>
          <div
            role="progressbar"
            aria-label={t('progressAriaLabel')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={summary.progressPct}
            className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
          >
            <div
              className="h-full rounded-full bg-primary transition-all"
              style={{ width: `${Math.min(100, Math.max(0, summary.progressPct))}%` }}
            />
          </div>
          {summary.manualOverrideReason && (
            <p className="text-xs text-muted-foreground" data-testid="party-loyalty-override-reason">
              {t('overrideReasonDisplay', { reason: summary.manualOverrideReason })}
            </p>
          )}
        </div>
      )}

      {canEdit && (
        <div className="space-y-2 border-t border-border/60 pt-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              loading={suggestMutation.isPending}
              onClick={() => suggestMutation.mutate(messageKind || undefined)}
              data-testid="party-loyalty-suggest-btn"
            >
              {t('suggestMessageAction')}
            </Button>
            {suggestedDraft && (
              <Badge variant={suggestedDraft.tainted ? 'proposal' : 'outline'} data-testid="party-loyalty-suggest-state">
                {suggestedDraft.ai === 'used' ? t('suggestStateAi') : t('suggestStateTemplate')}
              </Badge>
            )}
          </div>
          {suggestError && <ErrorText>{suggestError}</ErrorText>}
          {suggestedDraft && (
            <div className="space-y-2 rounded-md border border-border bg-muted/30 p-2.5" data-testid="party-loyalty-draft-box">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label htmlFor={draftTextareaId} className="text-xs font-medium text-foreground">
                  {t('draftLabel')}
                </Label>
                <div className="flex flex-wrap gap-1">
                  {(['tier_upgrade', 'near_tier', 'vip_thanks'] as const).map((k) => (
                    <Button
                      key={k}
                      type="button"
                      size="sm"
                      variant={messageKind === k ? 'default' : 'ghost'}
                      className={PHONE_TARGET}
                      disabled={suggestMutation.isPending}
                      onClick={() => suggestMutation.mutate(k)}
                    >
                      {t(`kinds.${k}`)}
                    </Button>
                  ))}
                </div>
              </div>
              <Textarea
                id={draftTextareaId}
                rows={compact ? 4 : 5}
                value={draftText}
                onChange={(e) => setDraftText(e.target.value)}
                className="text-xs"
                data-testid="party-loyalty-draft-textarea"
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">{t('draftHumanReviewHint')}</span>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={PHONE_TARGET}
                    onClick={() => void handleCopyDraft()}
                    data-testid="party-loyalty-draft-copy"
                  >
                    {t('copyDraft')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className={PHONE_TARGET}
                    onClick={() => {
                      setSuggestedDraft(null);
                      setDraftText('');
                    }}
                  >
                    {tCommon('close')}
                  </Button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      <Dialog open={overrideOpen} onOpenChange={setOverrideOpen}>
        <DialogContent closeLabel={tCommon('close')} data-testid="party-loyalty-override-dialog">
          <form onSubmit={handleOverrideSubmit} className="space-y-4">
            <DialogHeader>
              <DialogTitle>{t('overrideDialogTitle')}</DialogTitle>
              <DialogDescription>{t('overrideDialogDesc')}</DialogDescription>
            </DialogHeader>
            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor={tierSelectId}>{t('overrideTierLabel')}</Label>
                <NativeSelect
                  id={tierSelectId}
                  className="min-h-11 w-full"
                  value={selectedTierCode}
                  onChange={(e) => setSelectedTierCode(e.target.value)}
                  data-testid="party-loyalty-override-select"
                >
                  <NativeSelectOption value="">{t('overrideAutoOption')}</NativeSelectOption>
                  {(tiersQuery.data?.tiers ?? []).map((tier) => (
                    <NativeSelectOption key={tier.code} value={tier.code}>
                      {tier.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={reasonInputId}>{t('overrideReasonLabel')}</Label>
                <Input
                  id={reasonInputId}
                  value={overrideReason}
                  maxLength={LOYALTY_OVERRIDE_REASON_MAX}
                  placeholder={t('overrideReasonPlaceholder')}
                  className="min-h-11"
                  onChange={(e) => setOverrideReason(e.target.value)}
                  data-testid="party-loyalty-override-reason-input"
                />
              </div>
              {overrideError && <ErrorText>{overrideError}</ErrorText>}
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                className={PHONE_TARGET}
                disabled={overrideMutation.isPending}
                onClick={() => setOverrideOpen(false)}
              >
                {tCommon('cancel')}
              </Button>
              <Button
                type="submit"
                className={PHONE_TARGET}
                loading={overrideMutation.isPending}
                data-testid="party-loyalty-override-save"
              >
                {t('saveAction')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );

  if (compact) {
    return <div className="rounded-md border border-border bg-card p-3">{inner}</div>;
  }

  return <Card className="p-4">{inner}</Card>;
}
