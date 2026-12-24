// SPDX-License-Identifier: AGPL-3.0-only
// Customer Referral Program & Automated Reward Vouchers panel (#12507, Wave G3).
// - Zero-setup one-toggle org referral program with VN (VND) / Global defaults.
// - Owner/Admin configure reward rules, monthly anti-fraud caps, and share link targets; members/viewers read-only.
// - Shows Referral ROI rollup, conversions & single-use reward vouchers ledger, and Uy's VIP referral-invite campaign drafter
//   with 100% deterministic AI-off fallback. Strictly honors Vy-only chat rule (zero coworker chat buttons or drawers).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  CRM_PROMO_DISCOUNT_KINDS,
  REFERRAL_CONVERSION_STATUSES,
  REFERRAL_MONTHLY_CAP_MAX,
  REFERRAL_MONTHLY_CAP_MIN,
  REFERRAL_SHARE_TARGET_KINDS,
  REFERRAL_VOUCHER_VALIDITY_MAX_DAYS,
  REFERRAL_VOUCHER_VALIDITY_MIN_DAYS,
  type CrmPromoDiscountKind,
  type ReferralCampaignSuggestOutput,
  type ReferralConversionStatus,
  type ReferralShareTargetKind,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { copyTextToClipboard } from '../lib/sign-hash.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { DataTable, Empty, ErrorText, MoneyText, TableSkeleton } from './ui.tsx';

function conversionBadgeVariant(status: ReferralConversionStatus): 'success' | 'warning' | 'destructive' | 'secondary' | 'outline' {
  switch (status) {
    case 'rewarded':
      return 'success';
    case 'pending':
      return 'warning';
    case 'revoked':
    case 'rejected':
      return 'destructive';
    case 'capped':
      return 'secondary';
  }
}

export function ReferralProgramPanel({
  canManage,
  canEdit,
  compactSettings = false,
}: {
  canManage: boolean;
  canEdit: boolean;
  compactSettings?: boolean;
}) {
  const t = useTranslations('deals.referrals');
  const f = useFormat();
  const { locale } = useLocaleSetting();

  const enabledId = useId();
  const refereeKindId = useId();
  const refereeValueId = useId();
  const rewardKindId = useId();
  const rewardValueId = useId();
  const minOrderId = useId();
  const monthlyCapId = useId();
  const validityDaysId = useId();
  const shareTargetId = useId();
  const shareTargetSlugId = useId();
  const statusFilterId = useId();
  const campaignSubjectId = useId();
  const campaignBodyId = useId();

  const programQuery = useQuery({
    ...orpc.crm.referrals.getProgram.queryOptions({ input: {} }),
    retry: false,
  });

  const [statusFilter, setStatusFilter] = useState<'all' | ReferralConversionStatus>('all');

  const roiQuery = useQuery({
    ...orpc.crm.referrals.roi.queryOptions({ input: { days: 90 } }),
    enabled: !compactSettings,
    retry: false,
  });

  const conversionsQuery = useQuery({
    ...orpc.crm.referrals.listConversions.queryOptions({
      input: {
        limit: 50,
        ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
      },
    }),
    enabled: !compactSettings,
    retry: false,
  });

  const [enabled, setEnabled] = useState(false);
  const [refereeDiscountKind, setRefereeDiscountKind] = useState<CrmPromoDiscountKind>('percent');
  const [refereeDiscountValue, setRefereeDiscountValue] = useState('10');
  const [referrerRewardKind, setReferrerRewardKind] = useState<CrmPromoDiscountKind>('fixed');
  const [referrerRewardValue, setReferrerRewardValue] = useState('50000');
  const [minOrderAmount, setMinOrderAmount] = useState('200000');
  const [monthlyRewardCap, setMonthlyRewardCap] = useState('5');
  const [voucherValidityDays, setVoucherValidityDays] = useState('60');
  const [shareTargetKind, setShareTargetKind] = useState<ReferralShareTargetKind>('auto');
  const [shareTargetSlug, setShareTargetSlug] = useState('');
  const [dirty, setDirty] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [campaignDraft, setCampaignDraft] = useState<ReferralCampaignSuggestOutput | null>(null);
  const [campaignSubject, setCampaignSubject] = useState('');
  const [campaignBody, setCampaignBody] = useState('');
  const [campaignError, setCampaignError] = useState<string | null>(null);

  useEffect(() => {
    if (!programQuery.data || dirty) return;
    const p = programQuery.data;
    setEnabled(p.enabled);
    setRefereeDiscountKind(p.refereeDiscountKind);
    setRefereeDiscountValue(p.refereeDiscountValue);
    setReferrerRewardKind(p.referrerRewardKind);
    setReferrerRewardValue(p.referrerRewardValue);
    setMinOrderAmount(p.minOrderAmount);
    setMonthlyRewardCap(String(p.monthlyRewardCapPerReferrer));
    setVoucherValidityDays(String(p.voucherValidityDays));
    setShareTargetKind(p.shareTargetKind);
    setShareTargetSlug(p.shareTargetSlug ?? '');
  }, [programQuery.data, dirty]);

  const saveMutation = useMutation({
    mutationFn: () =>
      client.crm.referrals.saveProgram({
        enabled,
        refereeDiscountKind,
        refereeDiscountValue: refereeDiscountValue.trim() || '0',
        referrerRewardKind,
        referrerRewardValue: referrerRewardValue.trim() || '0',
        minOrderAmount: minOrderAmount.trim() || '0',
        monthlyRewardCapPerReferrer: Math.max(
          REFERRAL_MONTHLY_CAP_MIN,
          Math.min(REFERRAL_MONTHLY_CAP_MAX, Number.parseInt(monthlyRewardCap, 10) || 5),
        ),
        voucherValidityDays: Math.max(
          REFERRAL_VOUCHER_VALIDITY_MIN_DAYS,
          Math.min(REFERRAL_VOUCHER_VALIDITY_MAX_DAYS, Number.parseInt(voucherValidityDays, 10) || 60),
        ),
        shareTargetKind,
        shareTargetSlug: shareTargetKind === 'auto' ? null : (shareTargetSlug.trim() || null),
      }),
    onSuccess: (saved) => {
      setDirty(false);
      setFormError(null);
      setEnabled(saved.enabled);
      setRefereeDiscountKind(saved.refereeDiscountKind);
      setRefereeDiscountValue(saved.refereeDiscountValue);
      setReferrerRewardKind(saved.referrerRewardKind);
      setReferrerRewardValue(saved.referrerRewardValue);
      setMinOrderAmount(saved.minOrderAmount);
      setMonthlyRewardCap(String(saved.monthlyRewardCapPerReferrer));
      setVoucherValidityDays(String(saved.voucherValidityDays));
      setShareTargetKind(saved.shareTargetKind);
      setShareTargetSlug(saved.shareTargetSlug ?? '');
      void queryClient.invalidateQueries({ queryKey: orpc.crm.referrals.key() });
      toast(t('savedToast'), 'success');
    },
    onError: (err) => setFormError(errorMessage(err)),
  });

  const campaignMutation = useMutation({
    mutationFn: () =>
      client.crm.referrals.suggestCampaign({
        locale: locale === 'en' ? 'en' : 'vi',
      }),
    onSuccess: (res) => {
      setCampaignDraft(res);
      setCampaignSubject(res.subject);
      setCampaignBody(res.bodyText);
      setCampaignError(null);
    },
    onError: (err) => setCampaignError(errorMessage(err)),
  });

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!canManage) return;
    setFormError(null);
    saveMutation.mutate();
  };

  const handleCopy = async (value: string, successText: string) => {
    const ok = await copyTextToClipboard(value);
    toast(ok ? successText : t('copyFailed'), ok ? 'success' : 'error');
  };

  const program = programQuery.data;
  const currency = program?.currency ?? 'VND';
  const roi = roiQuery.data;
  const conversions = conversionsQuery.data?.items ?? [];

  return (
    <div className="space-y-6" id={compactSettings ? undefined : 'crm-referrals'} data-testid="referral-program-panel">
      <Card className="space-y-4 p-4" data-testid="referral-program-settings-card">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
              <Badge variant={enabled ? 'success' : 'outline'}>
                {enabled ? t('statusEnabled') : t('statusDisabled')}
              </Badge>
              {program?.isDefault && <Badge variant="secondary">{t('defaultBadge')}</Badge>}
            </div>
            <p className="text-sm text-muted-foreground">{t('subtitle', { currency })}</p>
          </div>
        </div>

        {programQuery.isError && <ErrorText>{errorMessage(programQuery.error)}</ErrorText>}

        <form onSubmit={handleSubmit} className="space-y-4">
          <label
            htmlFor={enabledId}
            className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-lg border border-border bg-muted/20 px-3 py-2 text-sm font-medium text-foreground"
          >
            <Checkbox
              id={enabledId}
              checked={enabled}
              disabled={!canManage}
              data-testid="referral-program-enabled"
              onCheckedChange={(checked) => {
                setDirty(true);
                setEnabled(checked === true);
              }}
            />
            <span>{t('enableToggle')}</span>
          </label>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor={refereeKindId}>{t('refereeKindLabel')}</Label>
              <NativeSelect
                id={refereeKindId}
                className="min-h-11 w-full"
                disabled={!canManage}
                value={refereeDiscountKind}
                onChange={(e) => {
                  setDirty(true);
                  setRefereeDiscountKind(e.target.value as CrmPromoDiscountKind);
                }}
                data-testid="referral-referee-kind"
              >
                {CRM_PROMO_DISCOUNT_KINDS.map((kind) => (
                  <NativeSelectOption key={kind} value={kind}>
                    {t(`discountKinds.${kind}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1">
              <Label htmlFor={refereeValueId}>
                {refereeDiscountKind === 'percent'
                  ? t('refereeValuePercentLabel')
                  : t('refereeValueFixedLabel', { currency })}
              </Label>
              <Input
                id={refereeValueId}
                type="text"
                inputMode="decimal"
                className="min-h-11 tabular-nums"
                disabled={!canManage}
                value={refereeDiscountValue}
                onChange={(e) => {
                  setDirty(true);
                  setRefereeDiscountValue(e.target.value);
                }}
                data-testid="referral-referee-value"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor={rewardKindId}>{t('rewardKindLabel')}</Label>
              <NativeSelect
                id={rewardKindId}
                className="min-h-11 w-full"
                disabled={!canManage}
                value={referrerRewardKind}
                onChange={(e) => {
                  setDirty(true);
                  setReferrerRewardKind(e.target.value as CrmPromoDiscountKind);
                }}
                data-testid="referral-reward-kind"
              >
                {CRM_PROMO_DISCOUNT_KINDS.map((kind) => (
                  <NativeSelectOption key={kind} value={kind}>
                    {t(`discountKinds.${kind}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1">
              <Label htmlFor={rewardValueId}>
                {referrerRewardKind === 'percent'
                  ? t('rewardValuePercentLabel')
                  : t('rewardValueFixedLabel', { currency })}
              </Label>
              <Input
                id={rewardValueId}
                type="text"
                inputMode="decimal"
                className="min-h-11 tabular-nums"
                disabled={!canManage}
                value={referrerRewardValue}
                onChange={(e) => {
                  setDirty(true);
                  setReferrerRewardValue(e.target.value);
                }}
                data-testid="referral-reward-value"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor={minOrderId}>{t('minOrderLabel', { currency })}</Label>
              <Input
                id={minOrderId}
                type="text"
                inputMode="decimal"
                className="min-h-11 tabular-nums"
                disabled={!canManage}
                value={minOrderAmount}
                onChange={(e) => {
                  setDirty(true);
                  setMinOrderAmount(e.target.value);
                }}
                data-testid="referral-min-order"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor={monthlyCapId}>{t('monthlyCapLabel')}</Label>
              <Input
                id={monthlyCapId}
                type="number"
                min={REFERRAL_MONTHLY_CAP_MIN}
                max={REFERRAL_MONTHLY_CAP_MAX}
                className="min-h-11 tabular-nums"
                disabled={!canManage}
                value={monthlyRewardCap}
                onChange={(e) => {
                  setDirty(true);
                  setMonthlyRewardCap(e.target.value);
                }}
                data-testid="referral-monthly-cap"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor={validityDaysId}>{t('validityDaysLabel')}</Label>
              <Input
                id={validityDaysId}
                type="number"
                min={REFERRAL_VOUCHER_VALIDITY_MIN_DAYS}
                max={REFERRAL_VOUCHER_VALIDITY_MAX_DAYS}
                className="min-h-11 tabular-nums"
                disabled={!canManage}
                value={voucherValidityDays}
                onChange={(e) => {
                  setDirty(true);
                  setVoucherValidityDays(e.target.value);
                }}
                data-testid="referral-validity-days"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor={shareTargetId}>{t('shareTargetLabel')}</Label>
              <NativeSelect
                id={shareTargetId}
                className="min-h-11 w-full"
                disabled={!canManage}
                value={shareTargetKind}
                onChange={(e) => {
                  setDirty(true);
                  setShareTargetKind(e.target.value as ReferralShareTargetKind);
                }}
                data-testid="referral-share-target"
              >
                {REFERRAL_SHARE_TARGET_KINDS.map((kind) => (
                  <NativeSelectOption key={kind} value={kind}>
                    {t(`shareTargets.${kind}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            {shareTargetKind !== 'auto' && (
              <div className="space-y-1">
                <Label htmlFor={shareTargetSlugId}>{t('shareTargetSlugLabel')}</Label>
                <Input
                  id={shareTargetSlugId}
                  type="text"
                  className="min-h-11 font-mono text-sm"
                  disabled={!canManage}
                  placeholder={t('shareTargetSlugPlaceholder')}
                  value={shareTargetSlug}
                  onChange={(e) => {
                    setDirty(true);
                    setShareTargetSlug(e.target.value);
                  }}
                  data-testid="referral-share-target-slug"
                />
              </div>
            )}
          </div>

          {program?.resolvedShareBasePath && (
            <p className="text-xs text-muted-foreground" data-testid="referral-share-base-preview">
              {t('shareBasePreview', { path: `${program.resolvedShareBasePath}?ref=REF-XXXX` })}
            </p>
          )}

          {formError && <ErrorText>{formError}</ErrorText>}

          {canManage ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="submit"
                size="sm"
                className={PHONE_TARGET}
                loading={saveMutation.isPending}
                data-testid="referral-program-save"
              >
                {t('saveAction')}
              </Button>
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">{t('readOnlyHint')}</p>
          )}
        </form>
      </Card>

      {!compactSettings && (
        <>
          {roi && (
            <StatStrip columns={4}>
              <StatCard label={t('roi.activeCodes')} value={f.number(roi.activeCodes)} />
              <StatCard
                label={t('roi.rewardedConversions')}
                value={f.number(roi.rewardedConversions)}
                hint={
                  roi.cappedConversions > 0
                    ? t('roi.cappedHint', { count: f.number(roi.cappedConversions) })
                    : t('roi.vouchersHint', {
                        issued: f.number(roi.vouchersIssued),
                        redeemed: f.number(roi.vouchersRedeemed),
                      })
                }
              />
              <StatCard
                label={t('roi.referredRevenue')}
                value={
                  roi.byCurrency.length === 0 ? (
                    t('dash')
                  ) : (
                    <div className="space-y-0.5">
                      {roi.byCurrency.map((item) => (
                        <div key={item.currency}>
                          <MoneyText>{f.money(item.referredRevenue, item.currency)}</MoneyText>
                        </div>
                      ))}
                    </div>
                  )
                }
              />
              <StatCard
                label={t('roi.roiMultiple')}
                value={
                  roi.byCurrency.length === 0 ? (
                    t('dash')
                  ) : (
                    <div className="space-y-0.5">
                      {roi.byCurrency.map((item) => (
                        <div key={item.currency}>
                          {item.roiMultiple ? `${item.roiMultiple}x (${item.currency})` : t('dash')}
                        </div>
                      ))}
                    </div>
                  )
                }
              />
            </StatStrip>
          )}

          <Card className="space-y-3 p-4" data-testid="referral-conversions-card">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-foreground">{t('conversions.title')}</h3>
                <p className="text-xs text-muted-foreground">{t('conversions.subtitle')}</p>
              </div>
              <NativeSelect
                id={statusFilterId}
                aria-label={t('conversions.filterLabel')}
                className="min-h-11 w-auto md:min-h-9"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as 'all' | ReferralConversionStatus)}
                data-testid="referral-conversions-filter"
              >
                <NativeSelectOption value="all">{t('conversions.allStatuses')}</NativeSelectOption>
                {REFERRAL_CONVERSION_STATUSES.map((status) => (
                  <NativeSelectOption key={status} value={status}>
                    {t(`conversionStatus.${status}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            {conversionsQuery.isError ? (
              <ErrorText>{errorMessage(conversionsQuery.error)}</ErrorText>
            ) : conversionsQuery.isPending ? (
              <TableSkeleton columns={6} />
            ) : conversions.length === 0 ? (
              <Empty title={t('conversions.emptyTitle')} hint={t('conversions.emptyHint')} />
            ) : (
              <DataTable
                head={[
                  t('conversions.cols.referrer'),
                  t('conversions.cols.referee'),
                  t('conversions.cols.code'),
                  t('conversions.cols.status'),
                  t('conversions.cols.orderAmount'),
                  t('conversions.cols.voucher'),
                ]}
                numeric={[4]}
              >
                {conversions.map((row) => (
                  <TableRow key={row.id} data-testid="referral-conversion-row">
                    <TableCell className="text-sm font-medium text-foreground">
                      {row.referrerName || t('dash')}
                    </TableCell>
                    <TableCell className="text-sm text-foreground">
                      {row.refereeName || t('dash')}
                    </TableCell>
                    <TableCell className="font-mono text-xs text-foreground">{row.referralCode}</TableCell>
                    <TableCell className="text-sm">
                      <div className="space-y-0.5">
                        <Badge variant={conversionBadgeVariant(row.status)}>
                          {t(`conversionStatus.${row.status}`)}
                        </Badge>
                        {row.rejectionReason && (
                          <p className="text-xs text-muted-foreground">
                            {t(`rejectionReason.${row.rejectionReason}`)}
                          </p>
                        )}
                      </div>
                    </TableCell>
                    <TableCell className="text-right text-sm tabular-nums">
                      {row.qualifyingAmount && row.currency ? (
                        <MoneyText>{f.money(row.qualifyingAmount, row.currency)}</MoneyText>
                      ) : (
                        t('dash')
                      )}
                    </TableCell>
                    <TableCell className="text-sm">
                      {row.rewardPromoCode ? (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-xs font-medium text-foreground">{row.rewardPromoCode}</span>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className={PHONE_TARGET}
                            onClick={() => void handleCopy(row.rewardPromoCode as string, t('copiedVoucherToast'))}
                          >
                            {t('copyAction')}
                          </Button>
                        </div>
                      ) : (
                        t('dash')
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </DataTable>
            )}
          </Card>

          {/* Uy VIP referral-invite campaign copy drafter (100% AI-off deterministic fallback; zero coworker chat buttons) */}
          <Card className="space-y-3 p-4" data-testid="referral-uy-campaign-card">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-0.5">
                <h3 className="text-sm font-semibold text-foreground">{t('campaign.title')}</h3>
                <p className="text-xs text-muted-foreground">{t('campaign.subtitle')}</p>
              </div>
              {canEdit ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  loading={campaignMutation.isPending}
                  onClick={() => campaignMutation.mutate()}
                  data-testid="referral-campaign-generate"
                >
                  {t('campaign.generateButton')}
                </Button>
              ) : (
                <p className="text-xs text-muted-foreground">{t('campaign.viewerNotice')}</p>
              )}
            </div>

            {campaignError && <ErrorText>{campaignError}</ErrorText>}

            {campaignDraft && (
              <div className="space-y-3" data-testid="referral-campaign-result" data-state={campaignDraft.ai}>
                <p className="text-xs text-muted-foreground" role="status">
                  {t(`campaign.state.${campaignDraft.ai}`)}
                </p>
                <ProposalSurface proposed={campaignDraft.tainted} className="space-y-3">
                  <CoworkerAttribution
                    coworker="marketing"
                    badgeLabel={
                      campaignDraft.tainted ? t('campaign.aiBadge') : t('campaign.deterministicBadge')
                    }
                    badgeVariant={campaignDraft.tainted ? 'proposal' : 'secondary'}
                    tag={campaignDraft.tainted ? 'ai' : null}
                  />
                  <div className="space-y-1">
                    <Label htmlFor={campaignSubjectId} className="text-xs">
                      {t('campaign.subjectLabel')}
                    </Label>
                    <Input
                      id={campaignSubjectId}
                      value={campaignSubject}
                      onChange={(e) => setCampaignSubject(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={campaignBodyId} className="text-xs">
                      {t('campaign.bodyLabel')}
                    </Label>
                    <Textarea
                      id={campaignBodyId}
                      rows={5}
                      value={campaignBody}
                      onChange={(e) => setCampaignBody(e.target.value)}
                    />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs text-muted-foreground">
                      {t('campaign.vipAudienceNote', { count: f.number(campaignDraft.audienceCount) })}
                    </p>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      onClick={() =>
                        void handleCopy(
                          `${campaignSubject}\n\n${campaignBody}`,
                          t('copiedCampaignToast'),
                        )
                      }
                      data-testid="referral-campaign-copy"
                    >
                      {t('campaign.copyAllAction')}
                    </Button>
                  </div>
                </ProposalSurface>
              </div>
            )}
          </Card>
        </>
      )}
    </div>
  );
}
