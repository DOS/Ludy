// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 8b (#6297): /$slug/sign/bulk (wizard + batch history) and /$slug/sign/bulk/$batchId (live progress & actions).
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { CopyField } from '@ludy/ui/components/copy-field';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { cn } from '@ludy/ui/lib/utils';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { NativeShareButton } from '../components/native-share-button.tsx';
import { SignBulkProgressStrip } from '../components/sign/sign-bulk-progress-strip.tsx';
import { SignBulkRosterPanel } from '../components/sign/sign-bulk-roster-panel.tsx';
import { SignBulkWizard } from '../components/sign/sign-bulk-wizard.tsx';
import { DataTable, Empty, ListSkeleton, LoadError, PageCanvas, PageHeader } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import {
  SIGN_BULK_MAX_RETRY_ATTEMPTS,
  SIGN_BULK_OPS_STATUSES,
  shouldPollSignBulkBatch,
  signApi,
  useCancelPendingSignBulkMutation,
  useExportSignBulkCsvMutation,
  useMintSignBulkLinkMutation,
  useRetryFailedSignBulkMutation,
  useSignBulkAnomalySummaryMutation,
  useSignBulkBatch,
  useSignBulkBatches,
  type SignBulkAnomalySummaryResult,
  type SignBulkOpsStatus,
  type SignBulkRecipientStatus,
  type SignBulkStatus,
  type SignBulkStatusBreakdown,
  type SignTemplateDetail,
  type SignTemplateSummary,
} from '../lib/sign-api.ts';
import { buildBulkResultsCsv, downloadBulkCsvFile } from '../lib/sign-bulk-csv.ts';
import { buildSigningUrl, copyTextToClipboard } from '../lib/sign-hash.ts';
import { toast } from '../lib/toast.ts';

const BATCH_BADGE_VARIANT: Record<SignBulkStatus, 'secondary' | 'brand' | 'success' | 'warning' | 'destructive' | 'outline'> = {
  queued: 'secondary',
  processing: 'brand',
  completed: 'success',
  partial_failure: 'warning',
  failed: 'destructive',
  cancelled: 'outline',
};

const OPS_BADGE_VARIANT: Record<SignBulkOpsStatus, 'secondary' | 'brand' | 'success' | 'warning' | 'destructive' | 'outline'> = {
  queued: 'secondary',
  sent: 'brand',
  viewed: 'outline',
  signed: 'success',
  declined: 'warning',
  failed: 'destructive',
  cancelled: 'outline',
};

function resolveRecipientOpsStatus(recipient: {
  status: SignBulkRecipientStatus;
  opsStatus?: SignBulkOpsStatus | undefined;
}): SignBulkOpsStatus {
  if (recipient.opsStatus) return recipient.opsStatus;
  if (recipient.status === 'merging') return 'queued';
  return recipient.status;
}

export function SignBulkPage() {
  const t = useTranslations('sign.bulk');
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug?: string };
  const search = useSearch({ strict: false }) as { templateId?: string };
  const navigate = useNavigate();

  const [wizardOpen, setWizardOpen] = useState(false);
  const [selectedTemplateId, setSelectedTemplateId] = useState(search.templateId ?? '');
  const appliedSearchTemplateRef = useRef<string | null>(null);
  const prevSlugForResetRef = useRef(slug);

  useEffect(() => {
    if (prevSlugForResetRef.current === slug) return;
    prevSlugForResetRef.current = slug;
    appliedSearchTemplateRef.current = null;
    setWizardOpen(false);
    setSelectedTemplateId(search.templateId ?? '');
  }, [slug, search.templateId]);

  const hasMeQuery = Boolean((orpc as { me?: { get?: { queryOptions?: () => unknown } } }).me?.get?.queryOptions);
  const meQuery = useQuery(
    hasMeQuery
      ? orpc.me.get.queryOptions()
      : { queryKey: ['me', 'get', 'bulk-noop'], queryFn: async () => null, enabled: false },
  );
  const hasOrgQuery = Boolean((orpc as { org?: { get?: { queryOptions?: () => unknown } } }).org?.get?.queryOptions);
  const orgQuery = useQuery(
    hasOrgQuery
      ? orpc.org.get.queryOptions()
      : { queryKey: ['org', 'get', 'bulk-noop'], queryFn: async () => null, enabled: false },
  );
  const roleHere =
    meQuery.data?.orgs.find((o) => o.slug === slug)?.role ?? orgQuery.data?.role ?? null;
  const hasAuthRole = Boolean(meQuery.data || orgQuery.data);
  const canWriteSign = hasAuthRole && Boolean(roleHere && roleHere !== 'viewer');

  useEffect(() => {
    if (!search.templateId) {
      appliedSearchTemplateRef.current = null;
      return;
    }
    setSelectedTemplateId(search.templateId);
    if (canWriteSign && appliedSearchTemplateRef.current !== search.templateId) {
      appliedSearchTemplateRef.current = search.templateId;
      setWizardOpen(true);
    }
  }, [search.templateId, canWriteSign]);

  const batchesQuery = useSignBulkBatches();

  const hasTemplatesQuery = Boolean(
    (orpc as { sign?: { template?: { list?: { queryOptions?: (args: unknown) => unknown } } } }).sign?.template?.list
      ?.queryOptions,
  );
  const templatesQuery = useQuery({
    ...(hasTemplatesQuery
      ? orpc.sign.template.list.queryOptions({ input: { status: 'active', limit: 100 } })
      : {
          queryKey: ['sign', 'templates', 'bulk-list'],
          queryFn: () => signApi.listTemplates({ status: 'active', limit: 100 }),
        }),
    enabled: canWriteSign && wizardOpen,
  });

  const hasTemplateDetailQuery = Boolean(
    (orpc as { sign?: { template?: { get?: { queryOptions?: (args: unknown) => unknown } } } }).sign?.template?.get
      ?.queryOptions,
  );
  const templateDetailQuery = useQuery({
    ...(hasTemplateDetailQuery
      ? orpc.sign.template.get.queryOptions({ input: { templateId: selectedTemplateId } })
      : {
          queryKey: ['sign', 'template', 'detail', selectedTemplateId],
          queryFn: () => signApi.getTemplate(selectedTemplateId),
        }),
    enabled: canWriteSign && wizardOpen && Boolean(selectedTemplateId),
  });

  const templates: readonly SignTemplateSummary[] = templatesQuery.data?.items ?? [];
  const templateDetail = (templateDetailQuery.data as SignTemplateDetail | undefined) ?? null;
  const batches = batchesQuery.data?.items ?? [];

  return (
    <PageCanvas>
      <PageHeader
        title={t('pageTitle')}
        subtitle={t('pageSubtitle')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {slug ? (
              <Link
                to="/$slug/sign/templates"
                params={{ slug }}
                className={cn(buttonVariants({ variant: 'outline' }), 'min-h-11')}
                data-testid="sign-bulk-back-templates-link"
              >
                {t('backToTemplates')}
              </Link>
            ) : null}
            {canWriteSign && !wizardOpen ? (
              <Button
                type="button"
                className="min-h-11"
                onClick={() => setWizardOpen(true)}
                data-testid="sign-bulk-new-batch-btn"
              >
                {t('newBatchButton')}
              </Button>
            ) : null}
          </div>
        }
      />

      {hasAuthRole && !canWriteSign ? (
        <Alert data-testid="sign-bulk-viewer-readonly-hint">
          <AlertDescription>{t('viewerReadOnlyHint')}</AlertDescription>
        </Alert>
      ) : null}

      {canWriteSign && wizardOpen ? (
        <SignBulkWizard
          templates={templates}
          templatesLoading={templatesQuery.isLoading}
          templatesError={templatesQuery.error}
          onRetryTemplates={() => void templatesQuery.refetch()}
          selectedTemplateId={selectedTemplateId}
          onSelectTemplateId={setSelectedTemplateId}
          templateDetail={templateDetail}
          templateDetailLoading={templateDetailQuery.isLoading}
          templateDetailError={templateDetailQuery.error}
          onRetryTemplateDetail={() => void templateDetailQuery.refetch()}
          onCancel={() => setWizardOpen(false)}
          onBatchCreated={(bulkSendId) => {
            if (slug) {
              void navigate({
                to: '/$slug/sign/bulk/$batchId',
                params: { slug, batchId: bulkSendId },
              });
            }
          }}
        />
      ) : null}

      <Card data-testid="sign-bulk-history-card">
        <CardHeader className="pb-3">
          <CardTitle className="text-base">{t('historyTitle')}</CardTitle>
        </CardHeader>
        <CardContent>
          {batchesQuery.isLoading ? <ListSkeleton rows={4} /> : null}
          {batchesQuery.isError ? (
            <LoadError
              error={batchesQuery.error}
              refetch={() => void batchesQuery.refetch()}
              isFetching={batchesQuery.isFetching}
            />
          ) : null}
          {!batchesQuery.isLoading && !batchesQuery.isError && batches.length === 0 ? (
            <Empty
              title={t('historyEmptyTitle')}
              hint={t('historyEmptyHint')}
              compact
              action={
                canWriteSign && !wizardOpen ? (
                  <Button type="button" className="min-h-11" onClick={() => setWizardOpen(true)}>
                    {t('newBatchButton')}
                  </Button>
                ) : undefined
              }
            />
          ) : null}
          {batches.length > 0 ? (
            <DataTable
              head={[t('colBatchTitle'), t('colChannel'), t('colProgress'), t('colStatus'), t('colCreatedAt'), '']}
              stacked
            >
              {batches.map((batch) => (
                <TableRow key={batch.id} data-testid={`sign-bulk-batch-row-${batch.id}`}>
                  <TableCell data-label={t('colBatchTitle')} className="font-medium text-foreground">
                    {batch.title}
                  </TableCell>
                  <TableCell data-label={t('colChannel')} className="text-xs text-muted-foreground">
                    {batch.deliveryMode === 'email' ? t('deliveryModeEmail') : t('deliveryModeLink')}
                  </TableCell>
                  <TableCell data-label={t('colProgress')} className="text-xs tabular-nums text-muted-foreground">
                    {t('progressCounts', {
                      sent: String(batch.sentCount),
                      failed: String(batch.failedCount),
                      cancelled: String(batch.cancelledCount),
                      total: String(batch.recipientCount),
                    })}
                  </TableCell>
                  <TableCell data-label={t('colStatus')}>
                    <Badge variant={BATCH_BADGE_VARIANT[batch.status]}>{t(`statuses.${batch.status}`)}</Badge>
                  </TableCell>
                  <TableCell data-label={t('colCreatedAt')} className="text-xs text-muted-foreground">
                    {f.dateTime(batch.createdAt)}
                  </TableCell>
                  <TableCell className="text-right">
                    {slug ? (
                      <Link
                        to="/$slug/sign/bulk/$batchId"
                        params={{ slug, batchId: batch.id }}
                        className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11')}
                        data-testid={`sign-bulk-open-batch-${batch.id}`}
                      >
                        {t('openBatchButton')}
                      </Link>
                    ) : null}
                  </TableCell>
                </TableRow>
              ))}
            </DataTable>
          ) : null}
        </CardContent>
      </Card>
    </PageCanvas>
  );
}

export function SignBulkBatchDetailPage() {
  const t = useTranslations('sign.bulk');
  const signT = useTranslations('sign');
  const f = useFormat();
  const gmName = useCoworkerNames().gm;

  const opsStatusLabel = (st: SignBulkOpsStatus): string => {
    switch (st) {
      case 'viewed':
        return t('opsStatusViewed');
      case 'signed':
        return t('opsStatusSigned');
      case 'declined':
        return t('opsStatusDeclined');
      default:
        return t(`recipientStatuses.${st}`);
    }
  };
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const { slug, batchId = '' } = useParams({ strict: false }) as { slug?: string; batchId?: string };

  const [statusFilter, setStatusFilter] = useState<SignBulkOpsStatus | 'all'>('all');
  const [cancelOpen, setCancelOpen] = useState(false);
  const [mintingRecipientId, setMintingRecipientId] = useState<string | null>(null);
  const [anomalySummary, setAnomalySummary] = useState<SignBulkAnomalySummaryResult | null>(null);
  const mintReqSeqRef = useRef(0);
  const anomalyReqSeqRef = useRef(0);
  const prevSlugForResetRef = useRef(slug);
  const activeBatchIdRef = useRef(batchId);
  const [latestMintedLink, setLatestMintedLink] = useState<{
    recipientId: string;
    recipientName: string;
    url: string;
  } | null>(null);

  const batchQuery = useSignBulkBatch(batchId);
  const cancelMutation = useCancelPendingSignBulkMutation();
  const retryMutation = useRetryFailedSignBulkMutation();
  const exportCsvMutation = useExportSignBulkCsvMutation();
  const anomalyMutation = useSignBulkAnomalySummaryMutation();
  const mintLinkMutation = useMintSignBulkLinkMutation();

  useEffect(() => {
    prevSlugForResetRef.current = slug;
    activeBatchIdRef.current = batchId;
    mintReqSeqRef.current += 1;
    anomalyReqSeqRef.current += 1;
    setMintingRecipientId(null);
    setLatestMintedLink(null);
    setCancelOpen(false);
    setStatusFilter('all');
    setAnomalySummary(null);
    return () => {
      mintReqSeqRef.current += 1;
      anomalyReqSeqRef.current += 1;
    };
  }, [slug, batchId]);

  const detail = batchQuery.data;
  const batch = detail?.batch ?? null;
  const recipients = detail?.recipients ?? [];
  const isActive = shouldPollSignBulkBatch(batch);

  const statusBreakdown = useMemo<SignBulkStatusBreakdown>(() => {
    if (detail?.statusBreakdown) return detail.statusBreakdown;
    const counts: SignBulkStatusBreakdown = {
      queued: 0,
      sent: 0,
      viewed: 0,
      signed: 0,
      declined: 0,
      failed: 0,
      cancelled: 0,
    };
    for (const r of recipients) {
      counts[resolveRecipientOpsStatus(r)] += 1;
    }
    return counts;
  }, [detail?.statusBreakdown, recipients]);

  const filteredRecipients = useMemo(
    () =>
      statusFilter === 'all'
        ? recipients
        : recipients.filter((r) => resolveRecipientOpsStatus(r) === statusFilter),
    [recipients, statusFilter],
  );

  const retryableCount = useMemo(
    () =>
      recipients.filter(
        (r) =>
          r.status === 'failed' &&
          r.attempts < SIGN_BULK_MAX_RETRY_ATTEMPTS &&
          r.recipientName !== '[erased]',
      ).length,
    [recipients],
  );

  const deterministicAnomalies = useMemo(() => {
    const nowMs = Date.now();
    const stalledCutoffMs = 48 * 3_600_000;
    let invalidOrErased = 0;
    let stalledOver48h = 0;
    const reasonCounts = new Map<string, number>();

    for (const r of recipients) {
      const ops = resolveRecipientOpsStatus(r);
      if (ops === 'failed') {
        const code = r.errorCode ?? 'SIGN_BULK_DISPATCH_FAILED';
        reasonCounts.set(code, (reasonCounts.get(code) ?? 0) + 1);
      }
      if (
        r.errorCode === 'SIGN_RECIPIENT_ERASED' ||
        r.errorCode === 'SIGN_INVALID_SIGNER' ||
        r.errorCode === 'SIGN_MAIL_FAILED' ||
        (batch?.deliveryMode === 'email' && !r.recipientEmail)
      ) {
        invalidOrErased += 1;
      }
      if (ops === 'sent' || ops === 'viewed') {
        const anchorIso = r.viewedAt ?? r.sentAt ?? r.processedAt;
        if (anchorIso) {
          const anchorMs = new Date(anchorIso).getTime();
          if (Number.isFinite(anchorMs) && nowMs - anchorMs >= stalledCutoffMs) {
            stalledOver48h += 1;
          }
        }
      }
    }

    return {
      invalidOrErased,
      stalledOver48h,
      reasonGroups: Array.from(reasonCounts.entries())
        .map(([errorCode, count]) => ({ errorCode, count }))
        .sort((a, b) => b.count - a.count || a.errorCode.localeCompare(b.errorCode)),
    };
  }, [recipients, batch?.deliveryMode]);

  const formatRecipientError = (errorCode: string | null): string | null => {
    if (!errorCode) return null;
    switch (errorCode) {
      case 'SIGN_BULK_DISPATCH_FAILED':
        return t('recipientErrors.dispatchFailed');
      case 'SIGN_DOCX_MERGE_FAILED':
        return t('recipientErrors.docxMergeFailed');
      case 'SIGN_RECIPIENT_ERASED':
        return t('recipientErrors.recipientErased');
      case 'SIGN_ENVELOPE_EXPIRED':
        return t('recipientErrors.expired');
      case 'SIGN_BULK_TEMPLATE_VERSION_MISMATCH':
        return t('recipientErrors.templateVersionMismatch');
      default:
        return t('recipientErrors.generic', { code: errorCode });
    }
  };

  const handleRetryFailed = async () => {
    if (!batch) return;
    try {
      await retryMutation.mutateAsync({ bulkSendId: batch.id });
      setAnomalySummary(null);
      toast(t('retryingToast'));
    } catch (error) {
      toast(errorMessage(error), 'error');
    }
  };

  const handleCancelBatch = async () => {
    if (!batch) return;
    try {
      await cancelMutation.mutateAsync({ bulkSendId: batch.id });
      setAnomalySummary(null);
      setCancelOpen(false);
      toast(t('cancelledToast'));
    } catch (error) {
      toast(errorMessage(error), 'error');
    }
  };

  const handleRunVyAnomalySummary = async () => {
    if (!batch) return;
    const activeBatchId = batch.id;
    const reqId = ++anomalyReqSeqRef.current;
    try {
      const result = await anomalyMutation.mutateAsync({
        bulkSendId: activeBatchId,
        useAi: true,
        language: locale,
      });
      if (reqId !== anomalyReqSeqRef.current || activeBatchId !== batchId) return;
      setAnomalySummary(result);
    } catch (error) {
      if (reqId === anomalyReqSeqRef.current && activeBatchId === batchId) {
        toast(errorMessage(error), 'error');
      }
    }
  };

  const copyMintedLinkWithFeedback = async (url: string) => {
    const copied = await copyTextToClipboard(url);
    if (copied) {
      toast(t('mintedLinkCopiedToast'));
      return;
    }
    toast(t('copyFailedToast'), 'error');
  };

  const handleMintLink = async (recipientId: string, recipientName: string) => {
    if (!batch || mintingRecipientId !== null) return;
    const activeBatchId = batch.id;
    const reqId = ++mintReqSeqRef.current;
    setMintingRecipientId(recipientId);
    try {
      const minted = await mintLinkMutation.mutateAsync({ bulkSendId: activeBatchId, recipientId });
      if (reqId !== mintReqSeqRef.current || activeBatchId !== batchId) return;
      const url = buildSigningUrl(minted.token);
      setLatestMintedLink({ recipientId, recipientName, url });
      await copyMintedLinkWithFeedback(url);
    } catch (error) {
      if (reqId === mintReqSeqRef.current && activeBatchId === batchId) {
        toast(errorMessage(error), 'error');
      }
    } finally {
      if (reqId === mintReqSeqRef.current && activeBatchId === batchId) {
        setMintingRecipientId(null);
      }
    }
  };

  const handleExportCsv = async (onlyFailed: boolean) => {
    if (!batch) return;
    const exportFilter: SignBulkOpsStatus | 'all' = onlyFailed ? 'failed' : statusFilter;
    try {
      const exported = await exportCsvMutation.mutateAsync({
        bulkSendId: batch.id,
        statusFilter: exportFilter,
        locale,
      });
      downloadBulkCsvFile(exported.filename, exported.csv);
      toast(t('exportOpsCsvToast', { count: String(exported.rowCount) }));
      return;
    } catch {
      const rows = onlyFailed
        ? recipients.filter((r) => resolveRecipientOpsStatus(r) === 'failed')
        : filteredRecipients;
      const csv = buildBulkResultsCsv({
        recipients: rows,
        locale,
        statusLabel: (status) => t(`recipientStatuses.${status}`),
        errorLabel: (code) => formatRecipientError(code) ?? '',
      });
      const suffix = onlyFailed ? 'failed' : 'results';
      downloadBulkCsvFile(`bulk-send-${batch.id.slice(0, 8)}-${suffix}.csv`, csv);
    }
  };

  return (
    <PageCanvas>
      <PageHeader
        title={batch ? t('batchDetailTitle', { title: batch.title }) : t('pageTitle')}
        inlineSubtitle={
          detail && batch
            ? `${t('batchSummaryTemplate', { template: detail.templateTitle })} · ${t('batchSummaryChannel', {
                channel: batch.deliveryMode === 'email' ? t('deliveryModeEmail') : t('deliveryModeLink'),
                total: String(batch.recipientCount),
              })}`
            : undefined
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {slug ? (
              <Link
                to="/$slug/sign/bulk"
                params={{ slug }}
                className={cn(buttonVariants({ variant: 'outline' }), 'min-h-11')}
                data-testid="sign-bulk-back-list-link"
              >
                {t('historyTitle')}
              </Link>
            ) : null}
          </div>
        }
      />

      {batchQuery.isLoading ? <ListSkeleton rows={4} /> : null}
      {batchQuery.isError ? (
        <LoadError
          error={batchQuery.error}
          refetch={() => void batchQuery.refetch()}
          isFetching={batchQuery.isFetching}
        />
      ) : null}

      {detail && batch ? (
        <>
          <Card data-testid="sign-bulk-detail-summary">
            <CardContent className="space-y-4 pt-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={BATCH_BADGE_VARIANT[batch.status]} data-testid="sign-bulk-batch-status">
                    {t(`statuses.${batch.status}`)}
                  </Badge>
                  {isActive ? (
                    <Badge variant="outline" aria-live="polite">
                      {t('livePollingBadge')}
                    </Badge>
                  ) : null}
                  <span className="text-sm text-muted-foreground tabular-nums">
                    {t('progressCounts', {
                      sent: String(batch.sentCount),
                      failed: String(batch.failedCount),
                      cancelled: String(batch.cancelledCount),
                      total: String(batch.recipientCount),
                    })}
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {detail.canManage &&
                  (batch.status === 'partial_failure' || batch.status === 'failed') &&
                  retryableCount > 0 ? (
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11"
                      loading={retryMutation.isPending}
                      onClick={() => void handleRetryFailed()}
                      data-testid="sign-bulk-retry-failed-btn"
                    >
                      {t('retryFailedButton', { count: String(retryableCount) })}
                    </Button>
                  ) : null}

                  {detail.canManage && isActive ? (
                    <Button
                      type="button"
                      variant="destructive"
                      className="min-h-11"
                      loading={cancelMutation.isPending}
                      onClick={() => setCancelOpen(true)}
                      data-testid="sign-bulk-cancel-batch-btn"
                    >
                      {t('cancelBatchButton')}
                    </Button>
                  ) : null}

                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    loading={exportCsvMutation.isPending}
                    onClick={() => void handleExportCsv(false)}
                    data-testid="sign-bulk-export-all-csv-btn"
                  >
                    {t('exportAllCsvButton')}
                  </Button>

                  {statusBreakdown.failed > 0 ? (
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11"
                      loading={exportCsvMutation.isPending}
                      onClick={() => void handleExportCsv(true)}
                      data-testid="sign-bulk-export-failed-csv-btn"
                    >
                      {t('exportFailedCsvButton', { count: String(statusBreakdown.failed) })}
                    </Button>
                  ) : null}
                </div>
              </div>

              {latestMintedLink ? (
                <div
                  className="flex flex-wrap items-end gap-2 rounded-lg border border-border bg-muted/30 p-3"
                  data-testid="sign-bulk-minted-link-box"
                >
                  <CopyField
                    value={latestMintedLink.url}
                    label={t('mintedLinkBoxTitle', { name: latestMintedLink.recipientName })}
                    copyLabel={t('copyLinkButton')}
                    buttonClassName="min-h-11"
                    className="min-w-full flex-1 sm:min-w-64"
                    onCopied={() => toast(t('mintedLinkCopiedToast'))}
                  />
                  <NativeShareButton
                    key={`${slug ?? ''}:${batchId}:${latestMintedLink.recipientId}`}
                    url={latestMintedLink.url}
                    title={t('shareLinkTitle')}
                    label={t('shareLinkButton')}
                    ariaLabel={t('shareLinkAria')}
                    sharedToast={t('mintedLinkSharedToast')}
                    copiedToast={t('mintedLinkCopiedToast')}
                    failedToast={t('shareFailedToast')}
                    testId="sign-bulk-minted-link-share"
                    createStaleCheck={() => {
                      const startedSlug = prevSlugForResetRef.current;
                      const startedBatchId = activeBatchIdRef.current;
                      return () =>
                        prevSlugForResetRef.current !== startedSlug ||
                        activeBatchIdRef.current !== startedBatchId;
                    }}
                  />
                </div>
              ) : null}

              <div className="space-y-2" data-testid="sign-bulk-ops-breakdown">
                <p className="text-xs font-medium text-muted-foreground">{t('opsBreakdownTitle')}</p>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
                  {SIGN_BULK_OPS_STATUSES.map((st) => {
                    const count = statusBreakdown[st];
                    const active = statusFilter === st;
                    return (
                      <Button
                        key={st}
                        type="button"
                        variant={active ? 'secondary' : 'outline'}
                        className="h-auto min-h-11 flex-col items-start justify-center gap-0.5 px-3 py-2 text-left"
                        aria-pressed={active}
                        onClick={() => setStatusFilter(active ? 'all' : st)}
                        data-testid={`sign-bulk-ops-pill-${st}`}
                      >
                        <span className="text-xs text-muted-foreground">{opsStatusLabel(st)}</span>
                        <span className="text-base font-semibold tabular-nums text-foreground">{count}</span>
                      </Button>
                    );
                  })}
                </div>
              </div>

              <SignBulkProgressStrip
                recipients={recipients}
                activeFilter={
                  statusFilter === 'viewed' || statusFilter === 'signed' || statusFilter === 'declined'
                    ? 'sent'
                    : statusFilter
                }
                onSelectFilter={(next) => setStatusFilter(next === 'merging' ? 'queued' : next)}
                resetKey={`${slug ?? ''}\0${batchId}`}
              />
            </CardContent>
          </Card>

          <Card data-testid="sign-bulk-anomaly-card">
            <CardHeader className="flex flex-col gap-2 pb-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex flex-wrap items-center gap-2">
                <CardTitle className="text-base">{t('anomalyCardTitle')}</CardTitle>
                <Badge variant={anomalySummary?.source === 'ai' ? 'brand' : 'secondary'}>
                  {anomalySummary?.source === 'ai' ? t('anomalyVyBadge', { name: gmName }) : t('anomalyDeterministicBadge')}
                </Badge>
              </div>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                loading={anomalyMutation.isPending}
                onClick={() => void handleRunVyAnomalySummary()}
                data-testid="sign-bulk-vy-anomaly-btn"
              >
                {anomalyMutation.isPending
                  ? t('anomalyRunningVyButton', { name: gmName })
                  : t('anomalyRunVyButton', { name: gmName })}
              </Button>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <div className="rounded-md border border-border/70 bg-muted/20 px-3 py-2" data-testid="sign-bulk-anomaly-invalid">
                  <p className="text-xs text-muted-foreground">{t('anomalyInvalidLabel')}</p>
                  <p className="text-base font-semibold tabular-nums text-foreground">
                    {deterministicAnomalies.invalidOrErased}
                  </p>
                </div>
                <div className="rounded-md border border-border/70 bg-muted/20 px-3 py-2" data-testid="sign-bulk-anomaly-stalled">
                  <p className="text-xs text-muted-foreground">{t('anomalyStalledLabel')}</p>
                  <p className="text-base font-semibold tabular-nums text-foreground">
                    {deterministicAnomalies.stalledOver48h}
                  </p>
                </div>
                <div className="rounded-md border border-border/70 bg-muted/20 px-3 py-2" data-testid="sign-bulk-anomaly-retryable">
                  <p className="text-xs text-muted-foreground">{t('anomalyRetryableLabel')}</p>
                  <p className="text-base font-semibold tabular-nums text-foreground">
                    {retryableCount}
                  </p>
                </div>
              </div>

              {deterministicAnomalies.reasonGroups.length > 0 ? (
                <div className="flex flex-wrap gap-2">
                  {deterministicAnomalies.reasonGroups.map((group) => (
                    <Badge key={group.errorCode} variant="destructive">
                      {group.errorCode}: {group.count}
                    </Badge>
                  ))}
                </div>
              ) : null}

              {anomalySummary ? (
                <div className="space-y-1.5 rounded-lg border border-border bg-muted/20 p-3 text-sm" data-testid="sign-bulk-anomaly-summary-text">
                  <p className="text-foreground">{anomalySummary.summaryText}</p>
                  <p className="text-xs text-muted-foreground">
                    <span className="font-medium text-foreground">{t('anomalySuggestedActionLabel')} </span>
                    {anomalySummary.suggestedNextAction}
                  </p>
                  {anomalySummary.ai !== 'used' ? (
                    <p className="text-xs text-muted-foreground">{t('anomalyAiOffHint')}</p>
                  ) : null}
                </div>
              ) : deterministicAnomalies.invalidOrErased === 0 &&
                deterministicAnomalies.stalledOver48h === 0 &&
                retryableCount === 0 ? (
                <p className="text-xs text-muted-foreground">{t('anomalyNoIssues')}</p>
              ) : null}
            </CardContent>
          </Card>

          <SignBulkRosterPanel
            batch={batch}
            templateTitle={detail.templateTitle}
            recipients={recipients}
            canManage={detail.canManage}
            slug={slug}
            formatRecipientError={formatRecipientError}
            onRefreshBatch={() => void batchQuery.refetch()}
          />

          <Card className="overflow-hidden">
            <Tabs
              value={statusFilter}
              onValueChange={(value) => setStatusFilter(value as SignBulkOpsStatus | 'all')}
            >
              <FilterBar
                variant="embedded"
                filters={
                  <TabsList
                    className="flex max-w-full flex-wrap group-data-horizontal/tabs:h-auto"
                    aria-label={t('filterStatusLabel')}
                  >
                    <TabsTrigger value="all" className="min-h-11" data-testid="sign-bulk-filter-all">
                      {t('filterAll', { count: String(recipients.length) })}
                    </TabsTrigger>
                    {SIGN_BULK_OPS_STATUSES.map((st) => (
                      <TabsTrigger key={st} value={st} className="min-h-11" data-testid={`sign-bulk-filter-${st}`}>
                        {opsStatusLabel(st)} ({statusBreakdown[st]})
                      </TabsTrigger>
                    ))}
                  </TabsList>
                }
                hasActiveFilters={statusFilter !== 'all'}
                onClearAll={() => setStatusFilter('all')}
                clearLabel={signT('filters.clearAll')}
              />

              <CardContent className="pt-4">
                <TabsContent value={statusFilter} className="mt-0">
                  <DataTable
                head={[t('colRow'), t('colName'), t('colEmail'), t('colStatus'), t('colSignedAt'), '']}
                stacked
              >
                {filteredRecipients.map((recipient) => {
                  const opsStatus = resolveRecipientOpsStatus(recipient);
                  const errText = formatRecipientError(recipient.errorCode);
                  const canMintLink =
                    detail.canManage &&
                    batch.deliveryMode === 'link' &&
                    recipient.status === 'sent' &&
                    Boolean(recipient.envelopeId);
                  return (
                    <TableRow key={recipient.id} data-testid={`sign-bulk-recipient-row-${recipient.rowIndex}`}>
                      <TableCell data-label={t('colRow')} className="tabular-nums text-xs">
                        {recipient.rowIndex}
                      </TableCell>
                      <TableCell data-label={t('colName')} className="text-sm font-medium text-foreground">
                        {recipient.recipientName}
                      </TableCell>
                      <TableCell data-label={t('colEmail')} className="text-xs text-muted-foreground">
                        <div>{recipient.recipientEmail || '-'}</div>
                        {recipient.recipientPhone ? <div>{recipient.recipientPhone}</div> : null}
                      </TableCell>
                      <TableCell data-label={t('colStatus')} className="space-y-1">
                        <Badge variant={OPS_BADGE_VARIANT[opsStatus]}>
                          {opsStatusLabel(opsStatus)}
                        </Badge>
                        {recipient.errorCode ? (
                          <p className="text-xs font-mono text-destructive">{recipient.errorCode}</p>
                        ) : null}
                        {errText ? <p className="text-xs text-destructive">{errText}</p> : null}
                      </TableCell>
                      <TableCell data-label={t('colSignedAt')} className="text-xs tabular-nums text-muted-foreground">
                        {recipient.signedAt ? f.dateTime(recipient.signedAt) : '-'}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex flex-wrap justify-end gap-2">
                          {canMintLink ? (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="min-h-11"
                              disabled={mintingRecipientId !== null}
                              loading={mintingRecipientId === recipient.id}
                              onClick={() => void handleMintLink(recipient.id, recipient.recipientName)}
                              data-testid={`sign-bulk-mint-link-${recipient.rowIndex}`}
                            >
                              {mintingRecipientId === recipient.id ? t('mintingLinkButton') : t('mintLinkButton')}
                            </Button>
                          ) : null}
                          {slug && recipient.envelopeId ? (
                            <Link
                              to="/$slug/sign/envelopes/$id"
                              params={{ slug, id: recipient.envelopeId }}
                              className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11')}
                              data-testid={`sign-bulk-open-envelope-${recipient.rowIndex}`}
                            >
                              {t('openEnvelopeLink')}
                            </Link>
                          ) : null}
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
                  </DataTable>
                </TabsContent>
              </CardContent>
            </Tabs>
          </Card>

          <ConfirmDialog
            open={cancelOpen}
            onOpenChange={setCancelOpen}
            title={t('cancelBatchConfirmTitle')}
            description={t('cancelBatchConfirmBody')}
            confirm={t('cancelBatchButton')}
            onConfirm={() => void handleCancelBatch()}
          />
        </>
      ) : null}
    </PageCanvas>
  );
}
