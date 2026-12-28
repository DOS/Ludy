// SPDX-License-Identifier: AGPL-3.0-only
// Contact Detail & Inbox Sidebar Referral & Advocate card (#12507, Wave G3).
// - Displays Advocate badge, personal referral code & shareable link with 1-tap Copy and creation (`ensureCode`),
//   earned single-use reward vouchers, owner/admin pause/resume/revoke controls, and Dy's thank-you / reward draft
//   (inline editable & copyable, 100% deterministic AI-off fallback, zero auto-send, zero coworker chat drawer).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { ReferralMessageSuggestOutput } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Textarea } from '@ludy/ui/components/textarea';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { copyTextToClipboard } from '../lib/sign-hash.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { ErrorText } from './ui.tsx';

function invalidateReferralQueries(partyId: string) {
  void queryClient.invalidateQueries({ queryKey: orpc.crm.referrals.getParty.queryOptions({ input: { partyId } }).queryKey });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.referrals.listConversions.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.referrals.roi.key() });
}

function absoluteShareUrl(sharePath: string): string {
  if (typeof window === 'undefined') return sharePath;
  return `${window.location.origin}${sharePath.startsWith('/') ? sharePath : `/${sharePath}`}`;
}

export function PartyReferralCard({
  partyId,
  canEdit,
  canManage,
  compact = false,
  paused = false,
}: {
  partyId: string;
  conversationId?: string;
  canEdit: boolean;
  canManage: boolean;
  compact?: boolean;
  paused?: boolean;
}) {
  const t = useTranslations('contacts.referrals');
  const locale = useLocale();
  const f = useFormat();
  const draftId = useId();

  const [suggestedDraft, setSuggestedDraft] = useState<ReferralMessageSuggestOutput | null>(null);
  const [draftText, setDraftText] = useState('');
  const [suggestError, setSuggestError] = useState<string | null>(null);

  const summaryQuery = useQuery({
    ...orpc.crm.referrals.getParty.queryOptions({ input: { partyId } }),
    enabled: !paused,
    refetchOnWindowFocus: !paused,
    refetchOnReconnect: !paused,
    retry: false,
    staleTime: 30_000,
  });

  const summary = summaryQuery.data ?? null;

  const ensureCodeMutation = useMutation({
    mutationFn: () => client.crm.referrals.ensureCode({ partyId }),
    onSuccess: (updated) => {
      invalidateReferralQueries(partyId);
      if (updated.code) {
        toast(t('codeCreatedToast', { code: updated.code }), 'success');
      }
    },
  });

  const setStatusMutation = useMutation({
    mutationFn: (vars: { codeId: string; status: 'active' | 'paused' | 'revoked' }) =>
      client.crm.referrals.setCodeStatus(vars),
    onSuccess: () => {
      invalidateReferralQueries(partyId);
      toast(t('statusUpdatedToast'), 'success');
    },
  });

  const suggestMutation = useMutation({
    mutationFn: () =>
      client.crm.referrals.suggestMessage({
        partyId,
        locale: locale.startsWith('en') ? 'en' : 'vi',
      }),
    onSuccess: (res) => {
      setSuggestedDraft(res);
      setDraftText(res.message);
      setSuggestError(null);
    },
    onError: (err) => setSuggestError(errorMessage(err)),
  });

  const handleCopy = async (value: string, message: string) => {
    const ok = await copyTextToClipboard(value);
    toast(ok ? message : t('copyFailed'), ok ? 'success' : 'error');
  };

  if (summaryQuery.isPending) return null;
  if (summaryQuery.isError) {
    return (
      <Card className="space-y-2 p-3" data-testid="party-referral-card-error">
        <ErrorText>{errorMessage(summaryQuery.error)}</ErrorText>
      </Card>
    );
  }
  if (!summary || typeof summary.partyId !== 'string') return null;

  const earnedVouchers = Array.isArray(summary.earnedVouchers) ? summary.earnedVouchers : [];
  const hasAvailableVoucher = earnedVouchers.some((v) => v.status === 'available');

  return (
    <Card className={compact ? 'space-y-2.5 p-3' : 'space-y-3 p-4'} data-testid="party-referral-card">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <h2 className="text-sm font-semibold text-foreground">{t('title')}</h2>
            {summary.isAdvocate && (
              <Badge variant="success" data-testid="party-advocate-badge">
                {t('advocateBadge')}
              </Badge>
            )}
          </div>
          {!compact && <p className="text-xs text-muted-foreground">{t('hint')}</p>}
        </div>
        {summary.codeStatus && (
          <Badge variant={summary.codeStatus === 'active' ? 'success' : summary.codeStatus === 'paused' ? 'warning' : 'destructive'}>
            {t(`codeStatus.${summary.codeStatus}`)}
          </Badge>
        )}
      </div>

      {summary.code ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-2.5 py-2">
            <span className="font-mono text-xs font-semibold text-foreground" data-testid="party-referral-code">
              {summary.code}
            </span>
            <div className="flex flex-wrap gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                onClick={() => void handleCopy(summary.code as string, t('copiedCodeToast'))}
                data-testid="party-referral-copy-code"
              >
                {t('copyCode')}
              </Button>
              {summary.sharePath && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  onClick={() => void handleCopy(absoluteShareUrl(summary.sharePath as string), t('copiedLinkToast'))}
                  data-testid="party-referral-copy-link"
                >
                  {t('copyLink')}
                </Button>
              )}
            </div>
          </div>

          <dl className="grid grid-cols-3 gap-2 text-xs">
            <div className="rounded-md border border-border/60 p-2">
              <dt className="text-muted-foreground">{t('stats.successful')}</dt>
              <dd className="font-semibold tabular-nums text-foreground">{f.number(summary.totalSuccessfulReferrals)}</dd>
            </div>
            <div className="rounded-md border border-border/60 p-2">
              <dt className="text-muted-foreground">{t('stats.pending')}</dt>
              <dd className="font-semibold tabular-nums text-foreground">{f.number(summary.pendingReferrals)}</dd>
            </div>
            <div className="rounded-md border border-border/60 p-2">
              <dt className="text-muted-foreground">{t('stats.monthlyCap')}</dt>
              <dd className="font-semibold tabular-nums text-foreground">
                {`${f.number(summary.rewardsEarnedThisMonth)}/${f.number(summary.monthlyRewardCap)}`}
              </dd>
            </div>
          </dl>

          {canManage && summary.codeId && summary.codeStatus !== 'revoked' && (
            <div className="flex flex-wrap gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className={PHONE_TARGET}
                loading={setStatusMutation.isPending}
                onClick={() =>
                  setStatusMutation.mutate({
                    codeId: summary.codeId as string,
                    status: summary.codeStatus === 'active' ? 'paused' : 'active',
                  })
                }
                data-testid="party-referral-toggle-status"
              >
                {summary.codeStatus === 'active' ? t('pauseAction') : t('resumeAction')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className={PHONE_TARGET}
                loading={setStatusMutation.isPending}
                onClick={() =>
                  setStatusMutation.mutate({
                    codeId: summary.codeId as string,
                    status: 'revoked',
                  })
                }
                data-testid="party-referral-revoke"
              >
                {t('revokeAction')}
              </Button>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-2">
          <p className="text-xs text-muted-foreground">
            {summary.programEnabled ? t('noCodeYet') : t('programOffHint')}
          </p>
          {canEdit && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              loading={ensureCodeMutation.isPending}
              onClick={() => ensureCodeMutation.mutate()}
              data-testid="party-referral-ensure-code"
            >
              {t('createCodeAction')}
            </Button>
          )}
        </div>
      )}

      {summary.referredBy && (
        <p className="text-xs text-muted-foreground" data-testid="party-referred-by">
          {t('referredByLine', {
            referrer: summary.referredBy.referrerName || summary.referredBy.code,
            code: summary.referredBy.code,
          })}
        </p>
      )}

      {earnedVouchers.length > 0 && (
        <div className="space-y-1.5 border-t border-border/60 pt-2" data-testid="party-referral-vouchers">
          <p className="text-xs font-medium text-foreground">{t('vouchersTitle')}</p>
          <ul className="space-y-1.5">
            {earnedVouchers.slice(0, compact ? 3 : 10).map((voucher) => (
              <li
                key={voucher.promoCodeId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 px-2.5 py-1.5 text-xs"
              >
                <div className="space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono font-medium text-foreground">{voucher.code}</span>
                    <Badge variant={voucher.status === 'available' ? 'success' : 'secondary'}>
                      {t(`voucherStatus.${voucher.status}`)}
                    </Badge>
                  </div>
                  <p className="text-muted-foreground tabular-nums">
                    {voucher.discountKind === 'percent'
                      ? `${voucher.discountValue}%`
                      : f.money(voucher.discountValue, voucher.currency ?? summary.currency ?? 'VND')}
                    {voucher.expiresAt ? ` · ${t('expiresOn', { date: f.date(voucher.expiresAt) })}` : ''}
                  </p>
                </div>
                {voucher.status === 'available' && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className={PHONE_TARGET}
                    onClick={() => void handleCopy(voucher.code, t('copiedVoucherToast'))}
                  >
                    {t('copyCode')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {canEdit && (summary.code || hasAvailableVoucher) && (
        <div className="space-y-2 border-t border-border/60 pt-2">
          <div className="flex flex-wrap gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              loading={suggestMutation.isPending}
              onClick={() => suggestMutation.mutate()}
              data-testid="party-referral-suggest-message"
            >
              {hasAvailableVoucher ? t('draftThankYouAction') : t('draftInviteAction')}
            </Button>
          </div>

          {suggestError && <ErrorText>{suggestError}</ErrorText>}

          {suggestedDraft && (
            <ProposalSurface proposed={suggestedDraft.tainted} className="space-y-2" data-testid="party-referral-draft-box">
              <CoworkerAttribution
                coworker="sales"
                badgeLabel={suggestedDraft.tainted ? t('aiBadge') : t('deterministicBadge')}
                badgeVariant={suggestedDraft.tainted ? 'proposal' : 'secondary'}
                tag={suggestedDraft.tainted ? 'ai' : null}
              />
              <Textarea
                id={draftId}
                aria-label={t('draftTextareaLabel')}
                rows={4}
                value={draftText}
                onChange={(e) => setDraftText(e.target.value)}
                data-testid="party-referral-draft-textarea"
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-muted-foreground">{t('humanReviewNote')}</p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  onClick={() => void handleCopy(draftText, t('copiedDraftToast'))}
                  data-testid="party-referral-draft-copy"
                >
                  {t('copyDraftAction')}
                </Button>
              </div>
            </ProposalSurface>
          )}
        </div>
      )}

      {(ensureCodeMutation.error || setStatusMutation.error) && (
        <ErrorText>{errorMessage(ensureCodeMutation.error ?? setStatusMutation.error)}</ErrorText>
      )}
    </Card>
  );
}
