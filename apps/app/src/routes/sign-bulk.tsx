// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 8b (#6297): /o/$slug/sign/bulk (wizard + batch history) and /o/$slug/sign/bulk/$batchId (live progress & actions).
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { SignBulkWizard } from '../components/sign/sign-bulk-wizard.tsx';
import { DataTable, Empty, ListSkeleton, LoadError, PageHeader } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import {
  SIGN_BULK_MAX_RETRY_ATTEMPTS,
  SIGN_BULK_RECIPIENT_STATUSES,
  shouldPollSignBulkBatch,
  signApi,
  useCancelSignBulkMutation,
  useMintSignBulkLinkMutation,
  useRetryFailedSignBulkMutation,
  useSignBulkBatch,
  useSignBulkBatches,
  type SignBulkRecipientStatus,
  type SignBulkStatus,
  type SignTemplateDetail,
  type SignTemplateSummary,
} from '../lib/sign-api.ts';
import { buildBulkResultsCsv } from '../lib/sign-bulk-csv.ts';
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

const RECIPIENT_BADGE_VARIANT: Record<SignBulkRecipientStatus, 'secondary' | 'brand' | 'success' | 'destructive' | 'outline'> = {
  queued: 'secondary',
  merging: 'brand',
  sent: 'success',
  failed: 'destructive',
  cancelled: 'outline',
};

function downloadCsvFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}

export function parseSignBulkSearch(search: Record<string, unknown>): { templateId?: string } {
  const raw = search.templateId;
  if (typeof raw === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)) {
    return { templateId: raw.toLowerCase() };
  }
  return {};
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
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-5 px-3 py-4 sm:px-6">
      <PageHeader
        title={t('pageTitle')}
        subtitle={t('pageSubtitle')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {slug ? (
              <Link
                to="/o/$slug/sign/templates"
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
                to: '/o/$slug/sign/bulk/$batchId',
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
                        to="/o/$slug/sign/bulk/$batchId"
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
    </div>
  );
}

export function SignBulkBatchDetailPage() {
  const t = useTranslations('sign.bulk');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const { slug, batchId = '' } = useParams({ strict: false }) as { slug?: string; batchId?: string };

  const [statusFilter, setStatusFilter] = useState<SignBulkRecipientStatus | 'all'>('all');
  const [cancelOpen, setCancelOpen] = useState(false);
  const [mintingRecipientId, setMintingRecipientId] = useState<string | null>(null);
  const mintReqSeqRef = useRef(0);
  const mintedLinkInputRef = useRef<HTMLInputElement | null>(null);
  const [latestMintedLink, setLatestMintedLink] = useState<{
    recipientId: string;
    recipientName: string;
    url: string;
  } | null>(null);

  const batchQuery = useSignBulkBatch(batchId);
  const cancelMutation = useCancelSignBulkMutation();
  const retryMutation = useRetryFailedSignBulkMutation();
  const mintLinkMutation = useMintSignBulkLinkMutation();

  useEffect(() => {
    mintReqSeqRef.current += 1;
    setMintingRecipientId(null);
    setLatestMintedLink(null);
    setCancelOpen(false);
    setStatusFilter('all');
    return () => {
      mintReqSeqRef.current += 1;
    };
  }, [batchId]);

  const detail = batchQuery.data;
  const batch = detail?.batch ?? null;
  const recipients = detail?.recipients ?? [];
  const isActive = shouldPollSignBulkBatch(batch);

  const filteredRecipients = useMemo(
    () => (statusFilter === 'all' ? recipients : recipients.filter((r) => r.status === statusFilter)),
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

  const formatRecipientError = (errorCode: string | null): string => {
    if (!errorCode) return t('recipientErrors.none');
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
      toast(t('retryingToast'));
    } catch (error) {
      toast(errorMessage(error), 'error');
    }
  };

  const handleCancelBatch = async () => {
    if (!batch) return;
    try {
      await cancelMutation.mutateAsync(batch.id);
      setCancelOpen(false);
      toast(t('cancelledToast'));
    } catch (error) {
      toast(errorMessage(error), 'error');
    }
  };

  const copyMintedLinkWithFeedback = async (url: string) => {
    const copied = await copyTextToClipboard(url);
    if (copied) {
      toast(t('mintedLinkCopiedToast'));
      return;
    }
    requestAnimationFrame(() => {
      mintedLinkInputRef.current?.focus();
      mintedLinkInputRef.current?.select();
    });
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

  const handleExportCsv = (onlyFailed: boolean) => {
    if (!batch) return;
    const rows = onlyFailed ? recipients.filter((r) => r.status === 'failed') : recipients;
    const csv = buildBulkResultsCsv({
      recipients: rows,
      locale,
      statusLabel: (status) => t(`recipientStatuses.${status}`),
      errorLabel: formatRecipientError,
    });
    const suffix = onlyFailed ? 'failed' : 'results';
    downloadCsvFile(`bulk-send-${batch.id.slice(0, 8)}-${suffix}.csv`, csv);
  };

  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-5 px-3 py-4 sm:px-6">
      <PageHeader
        title={batch ? t('batchDetailTitle', { title: batch.title }) : t('pageTitle')}
        subtitle={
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
                to="/o/$slug/sign/bulk"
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
                    onClick={() => handleExportCsv(false)}
                    data-testid="sign-bulk-export-all-csv-btn"
                  >
                    {t('exportAllCsvButton')}
                  </Button>

                  {batch.failedCount > 0 ? (
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11"
                      onClick={() => handleExportCsv(true)}
                      data-testid="sign-bulk-export-failed-csv-btn"
                    >
                      {t('exportFailedCsvButton', { count: String(batch.failedCount) })}
                    </Button>
                  ) : null}
                </div>
              </div>

              {latestMintedLink ? (
                <div
                  className="space-y-2 rounded-lg border border-border bg-muted/30 p-3"
                  data-testid="sign-bulk-minted-link-box"
                >
                  <p id="sign-bulk-minted-link-title" className="text-xs font-semibold text-foreground">
                    {t('mintedLinkBoxTitle', { name: latestMintedLink.recipientName })}
                  </p>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <Input
                      ref={mintedLinkInputRef}
                      readOnly
                      aria-labelledby="sign-bulk-minted-link-title"
                      value={latestMintedLink.url}
                      className="min-h-11 font-mono text-xs"
                      data-testid="sign-bulk-minted-link-input"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11 shrink-0"
                      onClick={() => void copyMintedLinkWithFeedback(latestMintedLink.url)}
                      data-testid="sign-bulk-copy-minted-link-btn"
                    >
                      {t('copyLinkButton')}
                    </Button>
                  </div>
                </div>
              ) : null}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="space-y-3 pb-3">
              <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label={t('filterStatusLabel')}>
                <Button
                  type="button"
                  role="tab"
                  aria-selected={statusFilter === 'all'}
                  variant={statusFilter === 'all' ? 'default' : 'outline'}
                  className="min-h-11"
                  onClick={() => setStatusFilter('all')}
                  data-testid="sign-bulk-filter-all"
                >
                  {t('filterAll', { count: String(recipients.length) })}
                </Button>
                {SIGN_BULK_RECIPIENT_STATUSES.map((st) => (
                  <Button
                    key={st}
                    type="button"
                    role="tab"
                    aria-selected={statusFilter === st}
                    variant={statusFilter === st ? 'default' : 'outline'}
                    className="min-h-11"
                    onClick={() => setStatusFilter(st)}
                    data-testid={`sign-bulk-filter-${st}`}
                  >
                    {t(`recipientStatuses.${st}`)}
                  </Button>
                ))}
              </div>
            </CardHeader>

            <CardContent>
              <DataTable
                head={[t('colRow'), t('colName'), t('colEmail'), t('colStatus'), '']}
                stacked
              >
                {filteredRecipients.map((recipient) => {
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
                        <Badge variant={RECIPIENT_BADGE_VARIANT[recipient.status]}>
                          {t(`recipientStatuses.${recipient.status}`)}
                        </Badge>
                        {errText ? <p className="text-xs text-destructive">{errText}</p> : null}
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
                              to="/o/$slug/sign/envelopes/$id"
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
            </CardContent>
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
    </div>
  );
}
