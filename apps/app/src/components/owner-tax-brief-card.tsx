// SPDX-License-Identifier: AGPL-3.0-only
// 1-Page Owner Tax Confirmation Brief Card & Period WORM Manifest Controls (#8734 BRIEF-3; Refs #8572).
// Displays deterministic VAT / CIT (householdExempt aware) / PIT / FCT / Total Payable table,
// Ly's in-screen readiness note (<CoworkerAttribution>, zero chat, deterministic AI-off fallback),
// confirmation status badge (Chưa xác nhận / Đã xác nhận / Cần xác nhận lại do có bút toán mới),
// single-click Confirm button (R2, or R3 with StepUpPrompt when hardBlockers > 0, handling TAX_BRIEF_STALE),
// and Period WORM Manifest build / download / server-verify controls for locked months.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type {
  OwnerTaxBriefNoteOut,
  OwnerTaxBriefOut,
  PeriodArchive,
  PeriodArchiveVerification,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { apiFetch, client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { isStepUpRequired } from '../lib/errors.ts';
import { formatMoney } from '../lib/format.ts';
import { shortSha256 } from '../lib/month-end-hub.ts';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { StepUpPrompt } from './two-factor.tsx';
import { CardSkeleton, ErrorText, LoadError, MoneyText, Notice } from './ui.tsx';

function readErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  if ('code' in error && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  if ('data' in error) {
    const data = (error as { data?: unknown }).data;
    if (data && typeof data === 'object' && 'code' in data && typeof (data as { code?: unknown }).code === 'string') {
      return (data as { code: string }).code;
    }
  }
  return null;
}

function confirmationBadgeVariant(
  status: OwnerTaxBriefOut['confirmationStatus'],
): 'success' | 'warning' | 'secondary' {
  if (status === 'confirmed') return 'success';
  if (status === 'invalidated') return 'warning';
  return 'secondary';
}

async function saveDownloadedBlob(response: Response, filename: string) {
  const url = URL.createObjectURL(await response.blob());
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export function OwnerTaxBriefCardContent({
  brief,
  noteData,
  periodArchive,
  isOwner,
  isPeriodUnlocked,
  confirmPending,
  confirmError,
  staleNotice,
  showStepUp,
  onConfirm,
  onStepUpVerified,
  onStepUpCancel,
  archiveBuildPending,
  archiveBuildError,
  archiveDownloadPending,
  archiveDownloadError,
  archiveVerifyPending,
  archiveVerifyError,
  archiveVerifyResult,
  onBuildArchive,
  onDownloadArchive,
  onVerifyArchive,
}: {
  brief: OwnerTaxBriefOut;
  noteData?: OwnerTaxBriefNoteOut | undefined;
  periodArchive?: PeriodArchive | null | undefined;
  isOwner: boolean;
  isPeriodUnlocked?: boolean | undefined;
  confirmPending: boolean;
  confirmError: string | null;
  staleNotice: boolean;
  showStepUp: boolean;
  onConfirm: () => void;
  onStepUpVerified: () => void;
  onStepUpCancel: () => void;
  archiveBuildPending: boolean;
  archiveBuildError: string | null;
  archiveDownloadPending: boolean;
  archiveDownloadError: string | null;
  archiveVerifyPending: boolean;
  archiveVerifyError: string | null;
  archiveVerifyResult: PeriodArchiveVerification | null;
  onBuildArchive: () => void;
  onDownloadArchive: () => void;
  onVerifyArchive: () => void;
}) {
  const t = useTranslations('financeMonthEndHub.ownerTaxBrief');
  const locale = useLocale() === 'en' ? 'en' : 'vi';

  const aiUsed = noteData?.ai === 'used' && !noteData.fallback;
  const noteText =
    noteData && noteData.note.trim().length > 0
      ? noteData.note
      : brief.confirmationStatus === 'invalidated'
        ? t('fallbackNoteInvalidated')
        : brief.risk.hardBlockers > 0
          ? t('fallbackNoteBlockers')
          : t('fallbackNoteReady');

  const isConfirmed = brief.confirmationStatus === 'confirmed';
  const requiresR3 = brief.risk.requiredRiskLevel === 'R3' || brief.risk.hardBlockers > 0;

  return (
    <Card className="mb-4 space-y-4 p-4" data-testid="owner-tax-brief-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground">{t('title')}</h2>
            <Badge
              variant={confirmationBadgeVariant(brief.confirmationStatus)}
              data-testid="owner-tax-brief-status-badge"
              data-confirmation-status={brief.confirmationStatus}
            >
              {t(`status.${brief.confirmationStatus}`)}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle', { period: brief.period })}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="ghost" data-testid="owner-tax-brief-risk-level">
            {requiresR3 ? t('riskLevelR3') : t('riskLevelR2')}
          </Badge>
          {isOwner && (
            <Button
              type="button"
              size="sm"
              className="min-h-11"
              disabled={isConfirmed || confirmPending}
              loading={confirmPending}
              onClick={onConfirm}
              data-testid="owner-tax-brief-confirm-btn"
            >
              {confirmPending
                ? t('confirmingButton')
                : brief.confirmationStatus === 'invalidated'
                  ? t('reconfirmButton')
                  : isConfirmed
                    ? t('confirmedButton')
                    : t('confirmButton')}
            </Button>
          )}
        </div>
      </div>

      {staleNotice && (
        <div data-testid="owner-tax-brief-stale-notice">
          <Notice>{t('staleRefreshedNotice')}</Notice>
        </div>
      )}

      {showStepUp && (
        <StepUpPrompt
          action={t('stepUpAction', { period: brief.period })}
          onVerified={onStepUpVerified}
          onCancel={onStepUpCancel}
        />
      )}

      {confirmError && !showStepUp && <ErrorText>{confirmError}</ErrorText>}

      {brief.confirmationStatus === 'confirmed' && brief.latestConfirmation && (
        <div
          className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-success/30 bg-success/10 px-3 py-2 text-xs text-foreground"
          role="status"
          data-testid="owner-tax-brief-confirmed-meta"
        >
          <span className="font-medium text-success">
            {t('confirmedMeta', {
              by: brief.latestConfirmation.confirmedByName ?? t('ownerFallbackName'),
              when: brief.latestConfirmation.confirmedAt.slice(0, 16).replace('T', ' '),
            })}
          </span>
          <span className="font-mono text-muted-foreground">
            SHA-256: {shortSha256(brief.latestConfirmation.briefSha256)}
          </span>
        </div>
      )}

      {brief.confirmationStatus === 'invalidated' && (
        <div
          className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
          role="status"
          data-testid="owner-tax-brief-invalidated-banner"
        >
          <p className="font-medium text-warning">{t('invalidatedHint')}</p>
        </div>
      )}

      <div className="overflow-x-auto">
        <Table data-testid="owner-tax-brief-table">
          <TableHeader>
            <TableRow>
              <TableHead>{t('table.taxType')}</TableHead>
              <TableHead>{t('table.basis')}</TableHead>
              <TableHead className="text-right">{t('table.payable')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow data-testid="tax-brief-row-vat">
              <TableCell className="font-medium text-foreground">{t('table.vat')}</TableCell>
              <TableCell className="text-xs text-muted-foreground">
                {t('table.vatBasis', {
                  output: formatMoney(brief.vat.outputVat, locale, 'VND'),
                  deductible: formatMoney(brief.vat.deductible, locale, 'VND'),
                })}
              </TableCell>
              <TableCell className="text-right">
                <MoneyText>{formatMoney(brief.vat.payable, locale, 'VND')}</MoneyText>
              </TableCell>
            </TableRow>

            <TableRow data-testid="tax-brief-row-cit">
              <TableCell className="font-medium text-foreground">
                <span className="inline-flex flex-wrap items-center gap-1.5">
                  <span>{t('table.cit')}</span>
                  {brief.cit.householdExempt && (
                    <Badge variant="secondary" data-testid="tax-brief-cit-household-exempt">
                      {t('table.householdExemptBadge')}
                    </Badge>
                  )}
                </span>
              </TableCell>
              <TableCell className="text-xs text-muted-foreground">
                {brief.cit.householdExempt
                  ? t('table.citHouseholdExemptNote')
                  : brief.cit.quarter && brief.cit.ratePercent
                    ? t('table.citQuarterBasis', {
                        quarter: brief.cit.quarter,
                        rate: brief.cit.ratePercent,
                      })
                    : t('table.citLedgerBasis')}
              </TableCell>
              <TableCell className="text-right">
                <MoneyText>{formatMoney(brief.cit.payable, locale, 'VND')}</MoneyText>
              </TableCell>
            </TableRow>

            <TableRow data-testid="tax-brief-row-pit">
              <TableCell className="font-medium text-foreground">{t('table.pit')}</TableCell>
              <TableCell className="text-xs text-muted-foreground">{t('table.pitBasis')}</TableCell>
              <TableCell className="text-right">
                <MoneyText>{formatMoney(brief.pit.payable, locale, 'VND')}</MoneyText>
              </TableCell>
            </TableRow>

            <TableRow data-testid="tax-brief-row-fct">
              <TableCell className="font-medium text-foreground">{t('table.fct')}</TableCell>
              <TableCell className="text-xs text-muted-foreground">{t('table.fctBasis')}</TableCell>
              <TableCell className="text-right">
                <MoneyText>{formatMoney(brief.fct.payable, locale, 'VND')}</MoneyText>
              </TableCell>
            </TableRow>

            <TableRow className="bg-muted/30 font-semibold" data-testid="tax-brief-row-total">
              <TableCell className="font-semibold text-foreground">{t('table.totalPayable')}</TableCell>
              <TableCell className="text-xs font-normal text-muted-foreground">
                {t('table.fingerprintLabel', { hash: shortSha256(brief.ledgerFingerprint) })}
              </TableCell>
              <TableCell className="text-right font-semibold text-foreground">
                <MoneyText className="font-semibold">
                  {formatMoney(brief.totalTaxPayable, locale, 'VND')}
                </MoneyText>
              </TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </div>

      <ProposalSurface
        as="section"
        proposed={aiUsed}
        data-testid="owner-tax-brief-ly-note"
        data-ai-mode={aiUsed ? 'ai' : 'fallback'}
      >
        <CoworkerAttribution
          coworker="finance"
          title={t('lyNoteTitle')}
          titleAs="h3"
          badgeLabel={aiUsed ? t('lyAiBadge') : t('lyFallbackBadge')}
          badgeVariant={aiUsed ? 'proposal' : 'secondary'}
          source={aiUsed ? t('lyAiSource') : t('lyFallbackSource')}
          tag={aiUsed ? 'ai' : 'rule'}
        />
        <p className="mt-2 text-sm leading-relaxed text-foreground" data-testid="owner-tax-brief-ly-note-text">
          {noteText}
        </p>
      </ProposalSurface>

      {isOwner && (
        <div
          className="space-y-2 border-t border-border pt-3"
          data-testid="owner-tax-brief-period-archive"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-xs font-semibold text-foreground">{t('archive.title')}</h3>
                {periodArchive && (
                  <Badge variant="success" data-testid="period-archive-built-badge">
                    {t('archive.builtBadge')}
                  </Badge>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                {periodArchive
                  ? t('archive.summary', {
                      parts: String(periodArchive.parts),
                      receipts: String(periodArchive.taxFilingReceipts),
                      documents: String(periodArchive.documents),
                      sha: shortSha256(periodArchive.manifestSha256),
                    })
                  : isPeriodUnlocked
                    ? t('archive.lockRequiredHint')
                    : t('archive.notBuiltHint')}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {!periodArchive && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="min-h-11"
                  disabled={archiveBuildPending || isPeriodUnlocked !== false}
                  loading={archiveBuildPending}
                  onClick={onBuildArchive}
                  data-testid="period-archive-build-btn"
                >
                  {archiveBuildPending ? t('archive.buildingButton') : t('archive.buildButton')}
                </Button>
              )}
              {periodArchive && (
                <>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="min-h-11"
                    disabled={archiveDownloadPending}
                    loading={archiveDownloadPending}
                    onClick={onDownloadArchive}
                    data-testid="period-archive-download-btn"
                  >
                    <NavIcon name="portalList" className="size-4" />
                    <span>
                      {archiveDownloadPending ? t('archive.downloadingButton') : t('archive.downloadButton')}
                    </span>
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="min-h-11"
                    disabled={archiveVerifyPending}
                    loading={archiveVerifyPending}
                    onClick={onVerifyArchive}
                    data-testid="period-archive-verify-btn"
                  >
                    <NavIcon name="signVerify" className="size-4" />
                    <span>
                      {archiveVerifyPending ? t('archive.verifyingButton') : t('archive.verifyButton')}
                    </span>
                  </Button>
                </>
              )}
            </div>
          </div>

          {archiveBuildError && <ErrorText>{archiveBuildError}</ErrorText>}
          {archiveDownloadError && <ErrorText>{archiveDownloadError}</ErrorText>}
          {archiveVerifyError && <ErrorText>{archiveVerifyError}</ErrorText>}

          {archiveVerifyResult && (
            <div
              className={cn(
                'rounded-lg border px-3 py-2 text-xs',
                archiveVerifyResult.ok
                  ? 'border-success/30 bg-success/10 text-success'
                  : 'border-destructive/30 bg-destructive/10 text-destructive',
              )}
              role={archiveVerifyResult.ok ? 'status' : 'alert'}
              data-testid="period-archive-verify-result"
            >
              {archiveVerifyResult.ok
                ? t('archive.verifyOk', { checked: String(archiveVerifyResult.checked) })
                : t('archive.verifyFailed', {
                    problems: String(Array.isArray(archiveVerifyResult.problems) ? archiveVerifyResult.problems.length : 0),
                    checked: String(archiveVerifyResult.checked ?? 0),
                  })}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}

export function OwnerTaxBriefCard({
  month,
  legalEntityId,
  ready,
  isOwner,
  isPeriodUnlocked,
}: {
  month: string;
  legalEntityId?: string | undefined;
  ready: boolean;
  isOwner: boolean;
  isPeriodUnlocked?: boolean | undefined;
}) {
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const [staleNotice, setStaleNotice] = useState(false);
  const [buildKey, setBuildKey] = useState(() => crypto.randomUUID());

  const briefInput = { period: month, ...(legalEntityId ? { legalEntityId } : {}) };

  const briefQuery = useQuery({
    ...orpc.financeMonthEnd.taxBrief.queryOptions({ input: briefInput }),
    enabled: ready,
  });

  const noteQuery = useQuery({
    ...orpc.financeMonthEnd.taxBriefNote.queryOptions({
      input: { ...briefInput, lang: locale },
    }),
    enabled: ready && Boolean(briefQuery.data),
    staleTime: 5 * 60_000,
    retry: false,
  });

  const periodArchiveQuery = useQuery({
    ...orpc.periodArchive.get.queryOptions({ input: briefInput }),
    enabled: ready && isOwner,
  });

  const confirmMutation = useMutation({
    mutationFn: ({ ledgerFingerprint, briefSha256 }: { ledgerFingerprint: string; briefSha256: string }) =>
      client.financeMonthEnd.confirmTaxBrief({
        ...briefInput,
        ledgerFingerprint,
        briefSha256,
      }),
    onSuccess: () => {
      setStaleNotice(false);
      void queryClient.invalidateQueries({ queryKey: orpc.financeMonthEnd.taxBrief.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.financeMonthEnd.taxBriefNote.key() });
    },
    onError: (err) => {
      if (readErrorCode(err) === 'TAX_BRIEF_STALE') {
        setStaleNotice(true);
        void briefQuery.refetch();
        void noteQuery.refetch();
      }
    },
  });

  const buildArchiveMutation = useMutation({
    mutationFn: () =>
      client.periodArchive.build({
        ...briefInput,
        idempotencyKey: buildKey,
      }),
    onSuccess: () => {
      setBuildKey(crypto.randomUUID());
      void queryClient.invalidateQueries({ queryKey: orpc.periodArchive.get.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.financeClosingDossier.preview.key() });
    },
  });

  const entityQs = legalEntityId ? `?legalEntityId=${encodeURIComponent(legalEntityId)}` : '';
  const archiveBase = `/api/finance-archive/period/${encodeURIComponent(month)}`;

  const downloadArchiveMutation = useMutation({
    mutationFn: async () => {
      const response = await apiFetch(`${archiveBase}/manifest${entityQs}`);
      if (!response.ok) {
        throw new Error(response.statusText || 'manifest_download_failed');
      }
      await saveDownloadedBlob(response, `luu-tru-ky-${month}-manifest.json`);
    },
  });

  const verifyArchiveMutation = useMutation({
    mutationFn: async () => {
      const response = await apiFetch(`${archiveBase}/verify${entityQs}`);
      if (!response.ok) {
        throw new Error(response.statusText || 'manifest_verify_failed');
      }
      return (await response.json()) as PeriodArchiveVerification;
    },
  });

  const resetConfirm = confirmMutation.reset;
  const resetBuild = buildArchiveMutation.reset;
  const resetDownload = downloadArchiveMutation.reset;
  const resetVerify = verifyArchiveMutation.reset;
  useEffect(() => {
    setStaleNotice(false);
    resetConfirm();
    resetBuild();
    resetDownload();
    resetVerify();
  }, [month, legalEntityId, resetConfirm, resetBuild, resetDownload, resetVerify]);

  if (briefQuery.isError) {
    return (
      <div className="mb-4">
        <LoadError
          error={briefQuery.error}
          refetch={briefQuery.refetch}
          isFetching={briefQuery.isFetching}
        />
      </div>
    );
  }

  if (!briefQuery.data) {
    return (
      <div className="mb-4">
        <CardSkeleton />
      </div>
    );
  }

  const brief = briefQuery.data;
  const showStepUp = isStepUpRequired(confirmMutation.error);
  const confirmErr =
    confirmMutation.isError && !showStepUp && readErrorCode(confirmMutation.error) !== 'TAX_BRIEF_STALE'
      ? errorMessage(confirmMutation.error)
      : null;

  return (
    <OwnerTaxBriefCardContent
      brief={brief}
      noteData={noteQuery.data}
      periodArchive={periodArchiveQuery.data ?? null}
      isOwner={isOwner}
      isPeriodUnlocked={isPeriodUnlocked}
      confirmPending={confirmMutation.isPending}
      confirmError={confirmErr}
      staleNotice={staleNotice}
      showStepUp={showStepUp}
      onConfirm={() => {
        setStaleNotice(false);
        confirmMutation.mutate({ ledgerFingerprint: brief.ledgerFingerprint, briefSha256: brief.briefSha256 });
      }}
      onStepUpVerified={() => {
        confirmMutation.mutate({ ledgerFingerprint: brief.ledgerFingerprint, briefSha256: brief.briefSha256 });
      }}
      onStepUpCancel={() => confirmMutation.reset()}
      archiveBuildPending={buildArchiveMutation.isPending}
      archiveBuildError={buildArchiveMutation.isError ? errorMessage(buildArchiveMutation.error) : null}
      archiveDownloadPending={downloadArchiveMutation.isPending}
      archiveDownloadError={downloadArchiveMutation.isError ? errorMessage(downloadArchiveMutation.error) : null}
      archiveVerifyPending={verifyArchiveMutation.isPending}
      archiveVerifyError={verifyArchiveMutation.isError ? errorMessage(verifyArchiveMutation.error) : null}
      archiveVerifyResult={verifyArchiveMutation.data ?? null}
      onBuildArchive={() => buildArchiveMutation.mutate()}
      onDownloadArchive={() => downloadArchiveMutation.mutate()}
      onVerifyArchive={() => verifyArchiveMutation.mutate()}
    />
  );
}
