// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 75 (#8405): weekly team digest dialog on the Documents screen. For each staff member it lists signers
// still to sign, overdue VietQR deposits and installments, and renewals due in the next 30 days, with per-currency
// totals and 1-tap copy of a Zalo-ready text per person or for the whole team. Copy only: a person sends each text.
// The optional Vy summary (the existing pipeline pulse and renewal briefs) is an AI draft the person edits and chooses
// to include; the digest itself is deterministic and works fully with AI off.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { SignSignerProgressItem } from '@ludy/kernel-contract';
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
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { AiActionButton } from '../ai-action-button.tsx';
import { Empty, ErrorText, TableSkeleton } from '../ui.tsx';
import { useAiAvailability, type AiAvailabilityStatus } from '../../lib/ai-availability.ts';
import { errorMessage } from '../../lib/api.ts';
import { signApi } from '../../lib/sign-api.ts';
import { formatOverdueMoney, formatYmdDisplay } from '../../lib/sign-overdue-followup.ts';
import { formatCurrencyTotals, RENEWAL_CALENDAR_SOURCE_LIMIT } from '../../lib/sign-renewal-calendar.ts';
import {
  buildStaffDigestText,
  buildTeamDigest,
  buildTeamDigestText,
  TEAM_DIGEST_SIGNER_BUCKETS,
  TEAM_DIGEST_UNASSIGNED,
  teamDigestSendersUnknown,
  teamDigestSignersTruncated,
  vnYmdFromIso,
  type TeamDigest,
  type TeamDigestCaveats,
  type TeamDigestLocale,
  type TeamDigestMember,
  type TeamDigestStaff,
} from '../../lib/sign-team-digest.ts';
import { toast } from '../../lib/toast.ts';

/** Rows shown per section of a staff card; the copied text lists more. */
export const TEAM_DIGEST_ROWS_SHOWN = 5;

/** The combined Vy draft: up to three lines from the org-wide pipeline pulse and renewal briefs. */
export interface TeamDigestVyResult {
  lines: readonly string[];
  /** True when at least one brief came from the AI (otherwise both are deterministic fallbacks). */
  fromAi: boolean;
  /** True when AI is off for both briefs. */
  aiOff: boolean;
}

export interface TeamDigestVy {
  aiStatus: AiAvailabilityStatus;
  pending: boolean;
  result: TeamDigestVyResult | null;
  onRequest: () => void;
}

export interface SignTeamDigestPanelProps {
  digest: TeamDigest;
  isLoading?: boolean | undefined;
  isError?: boolean | undefined;
  caveats?: TeamDigestCaveats | undefined;
  /** Left out (viewers, or the API missing), the panel shows no AI control. */
  vy?: TeamDigestVy | undefined;
}

async function copyTextSafe(text: string, successMessage: string, errorText: string): Promise<void> {
  try {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      toast(errorText, 'error');
      return;
    }
    await navigator.clipboard.writeText(text);
    toast(successMessage, 'success');
  } catch {
    toast(errorText, 'error');
  }
}

/** Merges the two org-wide briefs into at most three lines, alternating so both are represented. */
export function mergeTeamDigestVyLines(
  pulse: readonly string[] | null | undefined,
  renewal: readonly string[] | null | undefined,
): string[] {
  const a = (pulse ?? []).map((line) => line.trim()).filter((line) => line.length > 0);
  const b = (renewal ?? []).map((line) => line.trim()).filter((line) => line.length > 0);
  const merged: string[] = [];
  for (let index = 0; merged.length < 3 && (index < a.length || index < b.length); index += 1) {
    const fromA = a[index];
    const fromB = b[index];
    if (fromA !== undefined && merged.length < 3) merged.push(fromA);
    if (fromB !== undefined && merged.length < 3) merged.push(fromB);
  }
  return merged;
}

/** The person's edited Vy draft as at most three clean lines (list markers and blank lines dropped). */
export function teamDigestVyLinesFromDraft(draft: string): string[] {
  return draft
    .split('\n')
    .map((line) => line.replace(/^[-*]\s*/, '').trim())
    .filter((line) => line.length > 0)
    .slice(0, 3);
}

function StaffCard({
  staff,
  todayYmd,
  locale,
  caveats,
}: {
  staff: TeamDigestStaff;
  todayYmd: string;
  locale: TeamDigestLocale;
  caveats: TeamDigestCaveats;
}) {
  const t = useTranslations('sign.teamDigest');
  const headingId = useId();
  const noneText = t('totalNone');
  const signerState = (bucket: (typeof TEAM_DIGEST_SIGNER_BUCKETS)[number]): string =>
    bucket === 'expiring_soon' ? t('signerExpiring') : bucket === 'opened_not_signed' ? t('signerOpened') : t('signerNotOpened');

  return (
    <section
      aria-labelledby={headingId}
      data-testid={`sign-team-digest-staff-${staff.staffKey}`}
      className="min-w-0 space-y-2 rounded-lg border border-border p-3"
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <h3 id={headingId} className="break-words text-sm font-semibold text-foreground">
            {staff.displayName}
          </h3>
          <p className="text-xs text-muted-foreground">
            {t('summaryLine', {
              signers: staff.pendingSigners.length,
              payments: staff.overduePayments.length,
              renewals: staff.renewals.length,
            })}
          </p>
          {staff.overduePayments.length > 0 ? (
            <p className="text-xs font-medium text-foreground" data-testid={`sign-team-digest-total-${staff.staffKey}`}>
              {t('overdueTotalLabel', { total: formatCurrencyTotals(staff.overdueTotals, locale, noneText) })}
            </p>
          ) : null}
          {staff.staffKey === TEAM_DIGEST_UNASSIGNED ? (
            <p className="text-xs text-muted-foreground">{t('unassignedHint')}</p>
          ) : null}
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11 shrink-0 text-xs"
          aria-label={t('copyStaffLabel', { name: staff.displayName })}
          data-testid={`sign-team-digest-copy-${staff.staffKey}`}
          onClick={() =>
            void copyTextSafe(
              buildStaffDigestText(staff, todayYmd, locale, caveats),
              t('copyStaffSuccess', { name: staff.displayName }),
              t('copyError'),
            )
          }
        >
          {t('copyStaffButton')}
        </Button>
      </div>

      {staff.pendingSigners.length > 0 ? (
        <div className="space-y-1">
          <h4 className="text-xs font-medium text-foreground">{t('sectionSigners')}</h4>
          <ul className="space-y-1 text-xs">
            {staff.pendingSigners.slice(0, TEAM_DIGEST_ROWS_SHOWN).map((row) => (
              <li key={row.signerId} className="flex flex-wrap items-center gap-1.5 break-words">
                <span className="text-foreground">{row.envelopeTitle}</span>
                {row.signerName ? <span className="text-muted-foreground">{row.signerName}</span> : null}
                <Badge variant={row.bucket === 'expiring_soon' ? 'warning' : 'secondary'}>{signerState(row.bucket)}</Badge>
                {row.expiresYmd ? (
                  <span className="text-muted-foreground">
                    {t('expiresOn', { date: formatYmdDisplay(row.expiresYmd) })}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
          {staff.pendingSigners.length > TEAM_DIGEST_ROWS_SHOWN ? (
            <p className="text-xs text-muted-foreground">
              {t('moreRows', { count: staff.pendingSigners.length - TEAM_DIGEST_ROWS_SHOWN })}
            </p>
          ) : null}
        </div>
      ) : null}

      {staff.overduePayments.length > 0 ? (
        <div className="space-y-1">
          <h4 className="text-xs font-medium text-foreground">{t('sectionPayments')}</h4>
          <ul className="space-y-1 text-xs">
            {staff.overduePayments.slice(0, TEAM_DIGEST_ROWS_SHOWN).map((row) => (
              <li key={row.id} className="flex flex-wrap items-center gap-1.5 break-words">
                <span className="text-foreground">{row.envelopeTitle}</span>
                <span className="text-muted-foreground">
                  {row.kind === 'deposit' ? t('kindDeposit') : t('kindInstallment', { label: row.label })}
                </span>
                <span className="font-medium text-foreground">
                  {row.amount === null ? t('noAmount') : formatOverdueMoney(row.amount, row.currency, locale)}
                </span>
                <Badge variant="destructive">{t('daysOverdue', { days: row.daysOverdue })}</Badge>
              </li>
            ))}
          </ul>
          {staff.overduePayments.length > TEAM_DIGEST_ROWS_SHOWN ? (
            <p className="text-xs text-muted-foreground">
              {t('moreRows', { count: staff.overduePayments.length - TEAM_DIGEST_ROWS_SHOWN })}
            </p>
          ) : null}
          {staff.missingAmountCount > 0 ? (
            <p className="text-xs text-muted-foreground">{t('missingAmountNote', { count: staff.missingAmountCount })}</p>
          ) : null}
        </div>
      ) : null}

      {staff.renewals.length > 0 ? (
        <div className="space-y-1">
          <h4 className="text-xs font-medium text-foreground">{t('sectionRenewals')}</h4>
          <ul className="space-y-1 text-xs">
            {staff.renewals.slice(0, TEAM_DIGEST_ROWS_SHOWN).map((row) => (
              <li key={row.id} className="flex flex-wrap items-center gap-1.5 break-words">
                <span className="text-foreground">{row.envelopeTitle}</span>
                {row.counterpartyName ? <span className="text-muted-foreground">{row.counterpartyName}</span> : null}
                <span className="text-muted-foreground">
                  {row.dateKind === 'notice'
                    ? t('renewalNotice', { date: formatYmdDisplay(row.dateYmd) })
                    : t('renewalExpiry', { date: formatYmdDisplay(row.dateYmd) })}
                </span>
                <Badge variant="warning">{t('daysLeft', { days: row.daysUntil })}</Badge>
              </li>
            ))}
          </ul>
          {staff.renewals.length > TEAM_DIGEST_ROWS_SHOWN ? (
            <p className="text-xs text-muted-foreground">
              {t('moreRows', { count: staff.renewals.length - TEAM_DIGEST_ROWS_SHOWN })}
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/** The digest content (no dialog shell), so it renders in tests without a portal. */
export function SignTeamDigestPanel({
  digest,
  isLoading = false,
  isError = false,
  caveats = {},
  vy,
}: SignTeamDigestPanelProps) {
  const t = useTranslations('sign.teamDigest');
  const localeRaw = useLocale();
  const locale: TeamDigestLocale = localeRaw === 'en' ? 'en' : 'vi';
  const vyFieldId = useId();
  const vyIncludeId = useId();
  const [vyDraft, setVyDraft] = useState<{ source: TeamDigestVyResult; text: string } | null>(null);
  const [includeFor, setIncludeFor] = useState<TeamDigestVyResult | null>(null);

  const vyResult = vy?.result ?? null;
  // A new Vy result replaces the person's edits and is left out of the copy until the person ticks it again.
  const draftText =
    vyResult === null ? '' : vyDraft !== null && vyDraft.source === vyResult ? vyDraft.text : vyResult.lines.join('\n');
  const includeChecked = vyResult !== null && includeFor === vyResult;
  const vyLinesForCopy = includeChecked ? teamDigestVyLinesFromDraft(draftText) : [];

  const vyNote = vyResult?.fromAi ? t('vyDraftNote') : vyResult?.aiOff ? t('vyOffNote') : t('vyFallbackNote');

  if (isLoading) {
    return (
      <div data-testid="sign-team-digest-loading">
        <TableSkeleton columns={3} rows={3} />
      </div>
    );
  }
  if (isError) {
    return (
      <ErrorText>
        <span data-testid="sign-team-digest-error">{t('loadError')}</span>
      </ErrorText>
    );
  }

  return (
    <div className="min-w-0 space-y-3" data-testid="sign-team-digest-panel">
      {caveats.signersMissing ? (
        <Alert data-testid="sign-team-digest-signers-error">
          <AlertDescription className="text-xs">{t('signersPartialError')}</AlertDescription>
        </Alert>
      ) : null}
      {caveats.installmentsMissing ? (
        <Alert data-testid="sign-team-digest-installments-error">
          <AlertDescription className="text-xs">{t('installmentsPartialError')}</AlertDescription>
        </Alert>
      ) : null}
      {caveats.renewalsMissing ? (
        <Alert data-testid="sign-team-digest-renewals-error">
          <AlertDescription className="text-xs">{t('renewalsPartialError')}</AlertDescription>
        </Alert>
      ) : null}
      {caveats.truncated ? (
        <Alert data-testid="sign-team-digest-truncated">
          <AlertDescription className="text-xs">{t('truncatedNote')}</AlertDescription>
        </Alert>
      ) : null}
      {caveats.sendersUnknown ? (
        <Alert data-testid="sign-team-digest-senders-unknown">
          <AlertDescription className="text-xs">{t('sendersUnknownNote')}</AlertDescription>
        </Alert>
      ) : null}

      {vy ? (
        <div data-testid="sign-team-digest-vy" className="space-y-2 rounded-md border border-border bg-muted/20 p-3">
          <AiActionButton
            type="button"
            size="sm"
            variant="secondary"
            aiModule="sign"
            className="min-h-11 text-xs"
            loading={vy.pending}
            disabled={vy.pending}
            data-testid="sign-team-digest-vy-btn"
            onClick={vy.onRequest}
          >
            {t('vyButton')}
          </AiActionButton>
          {vy.aiStatus === 'off' ? (
            <p className="text-xs text-muted-foreground" data-testid="sign-team-digest-vy-off">
              {t('vyAiOffHint')}
            </p>
          ) : null}
          <div aria-live="polite">
            {vyResult !== null && vyResult.lines.length > 0 ? (
              <div className="space-y-2" data-testid="sign-team-digest-vy-result">
                <p className="text-xs text-muted-foreground" data-testid="sign-team-digest-vy-scope">
                  {t('vyScopeNote')}
                </p>
                <Label htmlFor={vyFieldId} className="text-xs font-medium">
                  {t('vyEditLabel')}
                </Label>
                <Textarea
                  id={vyFieldId}
                  data-testid="sign-team-digest-vy-text"
                  value={draftText}
                  rows={3}
                  onChange={(event) => {
                    setVyDraft({ source: vyResult, text: event.target.value });
                  }}
                />
                <p className="text-xs text-muted-foreground" data-testid="sign-team-digest-vy-note">
                  {vyNote}
                </p>
                <div className="flex min-h-11 items-center gap-2.5">
                  <Checkbox
                    id={vyIncludeId}
                    data-testid="sign-team-digest-vy-include"
                    checked={includeChecked}
                    onCheckedChange={(checked) => {
                      setIncludeFor(checked === true ? vyResult : null);
                    }}
                  />
                  <Label htmlFor={vyIncludeId} className="cursor-pointer text-xs font-normal">
                    {t('vyIncludeLabel')}
                  </Label>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {digest.staff.length === 0 ? (
        <div data-testid="sign-team-digest-empty">
          <Empty compact title={t('emptyTitle')} hint={t('emptyHint')} />
        </div>
      ) : (
        <>
          <p className="text-xs text-muted-foreground" data-testid="sign-team-digest-summary">
            {t('summaryLine', {
              signers: digest.pendingSignerCount,
              payments: digest.overduePaymentCount,
              renewals: digest.renewalCount,
            })}
            {digest.overduePaymentCount > 0
              ? ` ${t('overdueTotalLabel', { total: formatCurrencyTotals(digest.overdueTotals, locale, t('totalNone')) })}`
              : ''}
          </p>
          {digest.staff.map((staff) => (
            <StaffCard key={staff.staffKey} staff={staff} todayYmd={digest.todayYmd} locale={locale} caveats={caveats} />
          ))}
        </>
      )}

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-xs text-muted-foreground">{t('copyOnlyHint')}</p>
        <Button
          type="button"
          className="min-h-11 shrink-0"
          data-testid="sign-team-digest-copy-all"
          disabled={digest.staff.length === 0}
          onClick={() =>
            void copyTextSafe(
              buildTeamDigestText(digest, locale, { caveats, vyLines: vyLinesForCopy }),
              t('copyAllSuccess'),
              t('copyError'),
            )
          }
        >
          {t('copyAllButton')}
        </Button>
      </div>
    </div>
  );
}

export interface SignTeamDigestDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug?: string | undefined;
  /** Vy spends AI budget, so it follows `canAskVy = canWriteSign`: viewers get no Vy control. */
  canUseVy?: boolean | undefined;
  members?: readonly TeamDigestMember[] | null | undefined;
}

function currentVnTodayYmd(): string {
  return vnYmdFromIso(new Date().toISOString()) ?? new Date().toISOString().slice(0, 10);
}

export function SignTeamDigestDialog({ open, onOpenChange, slug, canUseVy = false, members }: SignTeamDigestDialogProps) {
  const t = useTranslations('sign.teamDigest');
  const common = useTranslations('common');
  const localeRaw = useLocale();
  const locale: TeamDigestLocale = localeRaw === 'en' ? 'en' : 'vi';
  const orgKey = slug ?? '';

  const signersSupported = typeof signApi.getSignerProgress === 'function';
  const installmentsSupported = typeof signApi.listPortfolioInstallments === 'function';
  const renewalsSupported = typeof signApi.listRenewalEnvelopes === 'function';
  const envelopesSupported = typeof signApi.listEnvelopes === 'function';

  // One page per pending signer bucket, so signed rows never use up the 100-row cap.
  const signersQuery = useQuery({
    queryKey: ['sign', 'team-digest', orgKey, 'signers'],
    queryFn: async () => {
      const pages = await Promise.all(
        TEAM_DIGEST_SIGNER_BUCKETS.map(async (bucket) => {
          const page = await signApi.getSignerProgress({ bucket, limit: RENEWAL_CALENDAR_SOURCE_LIMIT });
          return { bucket, items: page.items, counts: page.counts };
        }),
      );
      const items: SignSignerProgressItem[] = pages.flatMap((page) => page.items);
      // The server counts every row in a bucket, so a page shorter than its count was cut off.
      return { items, truncated: teamDigestSignersTruncated(pages) };
    },
    enabled: open && signersSupported,
    retry: false,
  });
  const installmentsQuery = useQuery({
    queryKey: ['sign', 'team-digest', orgKey, 'overdue-installments'],
    queryFn: () => signApi.listPortfolioInstallments({ bucket: 'overdue', limit: RENEWAL_CALENDAR_SOURCE_LIMIT }),
    enabled: open && installmentsSupported,
    retry: false,
  });
  // Same key and request as the renewal radar on this screen, so an open digest reuses its cached list.
  const renewalsQuery = useQuery({
    queryKey: ['sign', 'renewals', slug],
    queryFn: () => signApi.listRenewalEnvelopes({ limit: RENEWAL_CALENDAR_SOURCE_LIMIT }),
    enabled: open && renewalsSupported,
    retry: false,
  });
  // Installments and deposits do not carry who sent the contract: the latest completed contracts map them to a sender.
  const envelopesQuery = useQuery({
    queryKey: ['sign', 'team-digest', orgKey, 'completed-envelopes'],
    queryFn: () => signApi.listEnvelopes({ status: 'completed', limit: RENEWAL_CALENDAR_SOURCE_LIMIT }),
    enabled: open && envelopesSupported,
    retry: false,
  });

  const signersError = signersSupported && signersQuery.isError;
  const installmentsError = installmentsSupported && installmentsQuery.isError;
  const renewalsError = renewalsSupported && renewalsQuery.isError;
  const envelopesError = envelopesSupported && envelopesQuery.isError;
  const isLoading =
    (signersSupported && signersQuery.isLoading) ||
    (installmentsSupported && installmentsQuery.isLoading) ||
    (renewalsSupported && renewalsQuery.isLoading) ||
    (envelopesSupported && envelopesQuery.isLoading);
  const isError =
    (!signersSupported || signersError) && (!installmentsSupported || installmentsError) && (!renewalsSupported || renewalsError);

  const installmentsData = installmentsQuery.data;
  const renewalItems = renewalsQuery.data?.items;
  const digest = useMemo(
    () =>
      buildTeamDigest({
        todayYmd: installmentsData?.todayYmd ?? currentVnTodayYmd(),
        fallbackLabel: t('staffFallback'),
        signerProgress: signersQuery.data?.items,
        installments: installmentsData?.items,
        renewals: renewalItems,
        deposits: renewalsQuery.data?.deposits,
        envelopes: envelopesQuery.data?.items,
        members,
      }),
    [t, installmentsData, signersQuery.data, renewalItems, renewalsQuery.data, envelopesQuery.data, members],
  );

  const paymentCount = digest.staff.reduce((sum, staff) => sum + staff.overduePayments.length, 0);
  const caveats: TeamDigestCaveats = useMemo(
    () => ({
      signersMissing: signersError,
      installmentsMissing: installmentsError,
      renewalsMissing: renewalsError,
      truncated:
        Boolean(signersQuery.data?.truncated) ||
        (installmentsData !== undefined && installmentsData.totalMatched > installmentsData.items.length) ||
        (renewalItems !== undefined && renewalItems.length >= RENEWAL_CALENDAR_SOURCE_LIMIT),
      // Payments map to a sender through the latest completed contracts; say so when that list is incomplete.
      sendersUnknown: teamDigestSendersUnknown({
        paymentCount,
        envelopesSupported,
        envelopesFailed: envelopesError,
        envelopes: envelopesQuery.data,
      }),
    }),
    [
      signersError,
      installmentsError,
      renewalsError,
      signersQuery.data,
      installmentsData,
      renewalItems,
      paymentCount,
      envelopesSupported,
      envelopesError,
      envelopesQuery.data,
    ],
  );

  // Results are kept per org they were asked for, so a late reply never shows on another business.
  const aiAvailability = useAiAvailability('sign');
  const [vyResults, setVyResults] = useState<Readonly<Record<string, TeamDigestVyResult>>>({});
  const vySupported =
    typeof signApi.getPipelinePulseBrief === 'function' && typeof signApi.getRenewalBrief === 'function';
  const vyMutation = useMutation({
    mutationFn: async (vars: { slug: string; language: TeamDigestLocale }) => {
      const [pulse, renewal] = await Promise.allSettled([
        signApi.getPipelinePulseBrief({ windowDays: 30, language: vars.language }),
        signApi.getRenewalBrief({ language: vars.language }),
      ]);
      if (pulse.status === 'rejected' && renewal.status === 'rejected') throw pulse.reason;
      const pulseValue = pulse.status === 'fulfilled' ? pulse.value : null;
      const renewalValue = renewal.status === 'fulfilled' ? renewal.value : null;
      const result: TeamDigestVyResult = {
        lines: mergeTeamDigestVyLines(pulseValue?.lines, renewalValue?.lines),
        fromAi: pulseValue?.source === 'ai' || renewalValue?.source === 'ai',
        aiOff: (pulseValue === null || pulseValue.ai === 'off') && (renewalValue === null || renewalValue.ai === 'off'),
      };
      return result;
    },
    onSuccess: (res, vars) => setVyResults((prev) => ({ ...prev, [vars.slug]: res })),
    onError: (err) => toast(errorMessage(err), 'error'),
  });
  const vy: TeamDigestVy | undefined =
    canUseVy && vySupported
      ? {
          aiStatus: aiAvailability.status,
          pending: vyMutation.isPending && vyMutation.variables?.slug === orgKey,
          result: vyResults[orgKey] ?? null,
          onRequest: () => vyMutation.mutate({ slug: orgKey, language: locale }),
        }
      : undefined;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[90vh] overflow-y-auto sm:max-w-3xl"
        closeLabel={common('close')}
        data-testid="sign-team-digest-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('dialogTitle')}</DialogTitle>
          <DialogDescription>{t('dialogDescription')}</DialogDescription>
        </DialogHeader>
        <SignTeamDigestPanel digest={digest} isLoading={isLoading} isError={isError} caveats={caveats} vy={vy} />
        <DialogFooter>
          <Button type="button" variant="outline" className="min-h-11" onClick={() => onOpenChange(false)}>
            {common('close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
