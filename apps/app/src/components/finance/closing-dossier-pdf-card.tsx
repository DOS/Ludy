// SPDX-License-Identifier: AGPL-3.0-only
// Closing Dossier PDF card & 1-click Blob download (Wave 33-2, Refs #13539, #13401).
// Shows locked-month readiness summary (hard blockers, warnings, explanation count) and downloads the
// deterministic Vietnamese monthly closing PDF packet ("Tải hồ sơ khóa sổ PDF") with split
// API/worker job polling, client-side SHA-256 verification, delayed Object URL revoke, scope-safe
// state reset on period/entity change, and zero chat buttons per DESIGN.md 1.1.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type {
  FinanceClosingDossierPreviewOut,
  FinanceClosingDossierReadyOut,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { cn } from '@ludy/ui/lib/utils';
import { client, errorMessage, orpc } from '../../lib/api.ts';
import { ApiError } from '../../lib/errors.ts';
import {
  closingDossierRiskBadgeVariant,
  closingDossierWarningCount,
  formatPeriodOptionLabel,
  isClosingDossierForbiddenError,
  isClosingDossierPeriodOpenError,
  readApiErrorCode,
} from '../../lib/cfo-dossier.ts';
import { formatFileSize } from '../../lib/format.ts';
import { closeMonths, defaultCloseMonth } from '../../lib/month-close.ts';
import {
  computeFileSha256Hex,
  decodeBase64ToBlob,
  shortSha256,
} from '../../lib/month-end-hub.ts';
import { CardSkeleton, ErrorText, LoadError } from '../ui.tsx';

const POLL_INTERVAL_MS = 1_000;
const POLL_MAX_ATTEMPTS = 30;

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

type DownloadedMeta = Pick<
  FinanceClosingDossierReadyOut,
  'filename' | 'sha256' | 'pageCount' | 'bytes'
>;

export interface ClosingDossierPdfCardContentProps {
  period: string;
  periods?: readonly string[] | undefined;
  onPeriodChange?: ((period: string) => void) | undefined;
  preview?: FinanceClosingDossierPreviewOut | null | undefined;
  state: 'ready' | 'unlocked' | 'forbidden' | 'loading' | 'error';
  loadError?: unknown;
  onRetry?: (() => void) | undefined;
  isFetching?: boolean | undefined;
  downloadPending?: boolean | undefined;
  downloadError?: string | null | undefined;
  downloaded?: DownloadedMeta | null | undefined;
  onDownload?: (() => void) | undefined;
  monthEndHrefSlug?: string | undefined;
  className?: string | undefined;
}

export function ClosingDossierPdfCardContent({
  period,
  periods,
  onPeriodChange,
  preview,
  state,
  loadError,
  onRetry,
  isFetching = false,
  downloadPending = false,
  downloadError = null,
  downloaded = null,
  onDownload,
  monthEndHrefSlug,
  className,
}: ClosingDossierPdfCardContentProps) {
  const t = useTranslations('financeClosingDossier');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const headingId = useId();
  const periodSelectId = useId();

  const warningCount = preview ? closingDossierWarningCount(preview.crossAudit) : 0;
  const riskBand = preview?.crossAudit.riskBand ?? 'unknown';
  const riskLabel =
    riskBand === 'low_risk'
      ? t('risk.low_risk')
      : riskBand === 'needs_review'
        ? t('risk.needs_review')
        : riskBand === 'high_risk'
          ? t('risk.high_risk')
          : riskBand === 'no_data'
            ? t('risk.no_data')
            : riskBand;

  return (
    <article
      aria-labelledby={headingId}
      className={cn('min-w-0', className)}
      data-testid="closing-dossier-pdf-card"
    >
      <Card padding="md" className="min-w-0 gap-4 sm:p-5">
        <header className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id={headingId} className="text-base font-semibold text-foreground">
                {t('title')}
              </h2>
              {state === 'ready' && preview && (
                <Badge
                  variant={preview.ready ? 'success' : 'warning'}
                  data-testid="closing-dossier-readiness-badge"
                >
                  {preview.ready ? t('status.ready') : t('status.hasBlockers')}
                </Badge>
              )}
              {state === 'unlocked' && (
                <Badge variant="secondary" data-testid="closing-dossier-unlocked-badge">
                  {t('status.unlocked')}
                </Badge>
              )}
              {state === 'forbidden' && (
                <Badge variant="outline" data-testid="closing-dossier-forbidden-badge">
                  {t('status.ownerOnly')}
                </Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground">{t('subtitle', { period })}</p>
          </div>

          {periods && onPeriodChange && (
            <div className="flex flex-wrap items-center gap-2">
              <label
                htmlFor={periodSelectId}
                className="text-xs font-medium whitespace-nowrap text-subtle-foreground"
              >
                {t('periodLabel')}
              </label>
              <NativeSelect
                id={periodSelectId}
                value={period}
                onChange={(e) => onPeriodChange(e.target.value)}
                className="w-32 text-xs [&_select]:min-h-11"
                data-testid="closing-dossier-period-select"
              >
                {periods.map((item) => (
                  <NativeSelectOption key={item} value={item}>
                    {formatPeriodOptionLabel(item)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}
        </header>

        {state === 'loading' && <CardSkeleton className="min-h-[120px]" />}

        {state === 'error' && (
          <LoadError
            error={loadError}
            refetch={onRetry ?? (() => {})}
            isFetching={isFetching}
          />
        )}

        {state === 'unlocked' && (
          <Alert data-testid="closing-dossier-unlocked-alert">
            <AlertTitle>{t('unlocked.title', { period })}</AlertTitle>
            <AlertDescription className="space-y-2 text-xs">
              <p>{t('unlocked.body')}</p>
              {monthEndHrefSlug && (
                <Link
                  to="/$slug/accounting/month-end"
                  params={{ slug: monthEndHrefSlug }}
                  search={{ month: period }}
                  className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11')}
                >
                  {t('unlocked.openMonthEnd')}
                </Link>
              )}
            </AlertDescription>
          </Alert>
        )}

        {state === 'forbidden' && (
          <Alert data-testid="closing-dossier-forbidden-alert">
            <AlertTitle>{t('forbidden.title')}</AlertTitle>
            <AlertDescription className="text-xs">{t('forbidden.body')}</AlertDescription>
          </Alert>
        )}

        {state === 'ready' && preview && (
          <>
            <div
              className="grid grid-cols-1 gap-3 sm:grid-cols-3"
              data-testid="closing-dossier-summary-grid"
            >
              <div className="rounded-lg border border-border bg-background/60 p-3">
                <p className="text-xs text-muted-foreground">{t('metrics.hardBlockers')}</p>
                <p
                  className={cn(
                    'mt-1 text-xl font-semibold tabular-nums',
                    preview.crossAudit.hardBlockers > 0 ? 'text-destructive' : 'text-success',
                  )}
                  data-testid="closing-dossier-hard-blockers"
                >
                  {preview.crossAudit.hardBlockers}
                </p>
              </div>

              <div className="rounded-lg border border-border bg-background/60 p-3">
                <p className="text-xs text-muted-foreground">{t('metrics.warnings')}</p>
                <p
                  className="mt-1 text-xl font-semibold tabular-nums text-foreground"
                  data-testid="closing-dossier-warnings"
                >
                  {warningCount}
                </p>
              </div>

              <div className="rounded-lg border border-border bg-background/60 p-3">
                <p className="text-xs text-muted-foreground">{t('metrics.explanations')}</p>
                <p
                  className="mt-1 text-xl font-semibold tabular-nums text-foreground"
                  data-testid="closing-dossier-explanations"
                >
                  {preview.explanationCount}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <Badge variant={closingDossierRiskBadgeVariant(riskBand)}>
                {t('meta.riskScore', {
                  score: riskBand === 'no_data' ? '--' : String(preview.crossAudit.score),
                  band: riskLabel,
                })}
              </Badge>
              <Badge variant="outline">
                {t('meta.lockedThrough', { date: preview.lockedThrough })}
              </Badge>
              <Badge variant="outline">
                {t('meta.receipts', { count: String(preview.receiptCount) })}
              </Badge>
              <Badge variant="outline">
                {t('meta.archiveHashes', { count: String(preview.archiveHashCount) })}
              </Badge>
            </div>
          </>
        )}

        {downloadError && (
          <div role="alert" data-testid="closing-dossier-download-error">
            <ErrorText>{downloadError}</ErrorText>
          </div>
        )}

        <div
          role="status"
          aria-live="polite"
          data-testid="closing-dossier-download-success"
          className={
            downloaded
              ? 'space-y-1 rounded-lg border border-success/30 bg-success/10 px-3 py-2.5 text-xs text-foreground'
              : 'sr-only'
          }
        >
          {downloaded && (
            <>
              <p className="font-medium text-success">
                {t('download.success', {
                  filename: downloaded.filename,
                  pages: String(downloaded.pageCount),
                  size: formatFileSize(downloaded.bytes, locale),
                })}
              </p>
              <p className="break-all font-mono text-muted-foreground" data-testid="closing-dossier-sha256">
                SHA-256: {downloaded.sha256}
              </p>
            </>
          )}
        </div>

        <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-border/70 pt-3">
          <div className="min-w-0 text-xs text-muted-foreground">
            {preview ? (
              <span className="font-mono" data-testid="closing-dossier-payload-sha256">
                {t('meta.payloadSha', { sha: shortSha256(preview.payloadSha256) })}
              </span>
            ) : (
              <span>{t('download.hint')}</span>
            )}
          </div>

          <Button
            type="button"
            size="sm"
            className="min-h-11 gap-2 px-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            disabled={state !== 'ready' || downloadPending}
            loading={downloadPending}
            onClick={onDownload}
            data-testid="closing-dossier-download-btn"
          >
            {downloadPending ? t('download.pending') : t('download.button')}
          </Button>
        </footer>
      </Card>
    </article>
  );
}

export class ClosingDossierPollTimeoutError extends ApiError {
  readonly jobId: string;

  constructor(jobId: string) {
    super('CLOSING_DOSSIER_PDF_BUSY', 503, null);
    this.name = 'ClosingDossierPollTimeoutError';
    this.jobId = jobId;
  }
}

const TERMINAL_POLL_ERROR_CODES = new Set([
  'CLOSING_DOSSIER_PDF_FAILED',
  'CLOSING_DOSSIER_PDF_BUSY',
  'CLOSING_DOSSIER_PDF_INVALID',
  'CLOSING_DOSSIER_PDF_INTEGRITY_MISMATCH',
  'CLOSING_DOSSIER_TOO_LARGE',
  'CLOSING_DOSSIER_PDF_UNAVAILABLE',
  'MODULE_OFF',
  'ARCHIVE_PERIOD_OPEN',
  'FORBIDDEN',
  'UNAUTHORIZED',
]);

function isTerminalClosingDossierPollError(error: unknown): boolean {
  if (error instanceof ClosingDossierPollTimeoutError) return false;
  const code = readApiErrorCode(error);
  if (code && TERMINAL_POLL_ERROR_CODES.has(code)) return true;
  if (error instanceof ApiError && (error.status === 403 || error.status === 404)) return true;
  return false;
}

interface ClosingDossierActiveJob {
  scopeKey: string;
  jobId: string;
  payloadSha256: string | null;
}

interface ClosingDossierPdfDownloadDeps {
  renderPdf: () => Promise<Awaited<ReturnType<typeof client.financeClosingDossier.renderPdf>>>;
  poll: (jobId: string) => Promise<Awaited<ReturnType<typeof client.financeClosingDossier.poll>>>;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  pollIntervalMs?: number | undefined;
  pollMaxAttempts?: number | undefined;
}

export async function runClosingDossierPdfPollOrRender(
  state: {
    capturedScope: string;
    expectedPayloadSha256?: string | null | undefined;
    activeJobRef: { current: ClosingDossierActiveJob | null };
    isStale: () => boolean;
  },
  deps: ClosingDossierPdfDownloadDeps,
): Promise<FinanceClosingDossierReadyOut | null> {
  const { capturedScope, activeJobRef, isStale } = state;
  const expectedPayloadSha256 = state.expectedPayloadSha256 ?? null;
  if (isStale()) return null;

  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const pollIntervalMs = deps.pollIntervalMs ?? POLL_INTERVAL_MS;
  const pollMaxAttempts = deps.pollMaxAttempts ?? POLL_MAX_ATTEMPTS;

  const runOnce = async (allowResume: boolean): Promise<FinanceClosingDossierReadyOut | null> => {
    const canResume =
      allowResume &&
      activeJobRef.current !== null &&
      activeJobRef.current.scopeKey === capturedScope &&
      activeJobRef.current.payloadSha256 === expectedPayloadSha256;
    const resumedJobId = canResume ? activeJobRef.current!.jobId : null;

    let jobId: string;
    let checkImmediately = false;

    if (resumedJobId) {
      jobId = resumedJobId;
      checkImmediately = true;
    } else {
      if (activeJobRef.current?.scopeKey === capturedScope) {
        activeJobRef.current = null;
      }
      const initial = await deps.renderPdf();
      if (isStale()) return null;
      if (initial.status === 'ready') {
        if (activeJobRef.current?.scopeKey === capturedScope) {
          activeJobRef.current = null;
        }
        return initial;
      }
      jobId = initial.jobId;
      activeJobRef.current = {
        scopeKey: capturedScope,
        jobId,
        payloadSha256: expectedPayloadSha256,
      };
    }

    const clearIfSameJob = () => {
      if (
        !isStale() &&
        activeJobRef.current?.scopeKey === capturedScope &&
        activeJobRef.current.jobId === jobId
      ) {
        activeJobRef.current = null;
      }
    };

    try {
      for (let attempt = 0; attempt < pollMaxAttempts; attempt += 1) {
        if (isStale()) return null;
        if (!(checkImmediately && attempt === 0)) {
          await sleep(pollIntervalMs);
          if (isStale()) return null;
        }
        const polled = await deps.poll(jobId);
        if (isStale()) return null;
        if (polled.status === 'ready') {
          clearIfSameJob();
          if (
            resumedJobId &&
            expectedPayloadSha256 !== null &&
            polled.payloadSha256 !== expectedPayloadSha256
          ) {
            return runOnce(false);
          }
          return polled;
        }
      }
      throw new ClosingDossierPollTimeoutError(jobId);
    } catch (error) {
      if (isTerminalClosingDossierPollError(error)) {
        clearIfSameJob();
      }
      throw error;
    }
  };

  return runOnce(true);
}

export function ClosingDossierPdfCard({
  slug,
  legalEntityId,
  ready = true,
  isOwner = true,
  period: controlledPeriod,
  showMonthEndLink = false,
  className,
}: {
  slug: string;
  legalEntityId?: string | undefined;
  ready?: boolean;
  isOwner?: boolean;
  period?: string | undefined;
  showMonthEndLink?: boolean;
  className?: string | undefined;
}) {
  const today = useMemo(() => new Date(), []);
  const periods = useMemo(() => closeMonths(today), [today]);
  const [internalPeriod, setInternalPeriod] = useState<string>(() => defaultCloseMonth(today));
  const period = controlledPeriod ?? internalPeriod;
  const scopeKey = `${slug}\n${legalEntityId ?? ''}\n${period}`;
  const scopeKeyRef = useRef(scopeKey);
  const runIdRef = useRef(0);
  const activeJobRef = useRef<ClosingDossierActiveJob | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      runIdRef.current += 1;
    };
  }, []);
  useLayoutEffect(() => {
    if (scopeKeyRef.current !== scopeKey) {
      scopeKeyRef.current = scopeKey;
      runIdRef.current += 1;
      activeJobRef.current = null;
    }
    return () => {
      runIdRef.current += 1;
    };
  }, [scopeKey]);

  const [downloadedState, setDownloadedState] = useState<{
    scopeKey: string;
    meta: DownloadedMeta;
  } | null>(null);
  const [downloadErrorState, setDownloadErrorState] = useState<{
    scopeKey: string;
    message: string;
  } | null>(null);

  const input = {
    period,
    ...(legalEntityId ? { legalEntityId } : {}),
  };

  const previewQuery = useQuery({
    ...orpc.financeClosingDossier.preview.queryOptions({ input }),
    enabled: ready && isOwner,
    retry: (count, error) => {
      if (isClosingDossierPeriodOpenError(error) || isClosingDossierForbiddenError(error)) {
        return false;
      }
      return count < 1;
    },
  });

  const downloadMutation = useMutation({
    mutationFn: async ({
      scopeKey: capturedScope,
      runId: capturedRunId,
    }: {
      scopeKey: string;
      runId: number;
    }) => {
      const isStale = () =>
        !mountedRef.current ||
        runIdRef.current !== capturedRunId ||
        scopeKeyRef.current !== capturedScope;
      const res = await runClosingDossierPdfPollOrRender(
        {
          capturedScope,
          expectedPayloadSha256: previewQuery.data?.payloadSha256 ?? null,
          activeJobRef,
          isStale,
        },
        {
          renderPdf: () => client.financeClosingDossier.renderPdf(input),
          poll: (jobId) => client.financeClosingDossier.poll({ jobId }),
        },
      );
      if (!res || isStale()) return null;
      if (previewQuery.data && res.payloadSha256 !== previewQuery.data.payloadSha256) {
        void previewQuery.refetch();
      }
      const blob = decodeBase64ToBlob(res.pdfBase64, res.contentType);
      const computedSha = await computeFileSha256Hex(blob);
      if (isStale()) return null;
      if (computedSha !== res.sha256.toLowerCase()) {
        throw new ApiError('CLOSING_DOSSIER_PDF_INTEGRITY_MISMATCH', 500, null);
      }
      triggerBlobDownload(blob, res.filename);
      return {
        scopeKey: capturedScope,
        meta: {
          filename: res.filename,
          sha256: res.sha256,
          pageCount: res.pageCount,
          bytes: res.bytes,
        },
      };
    },
    onSuccess: (result, { scopeKey: capturedScope, runId: capturedRunId }) => {
      if (
        result &&
        mountedRef.current &&
        runIdRef.current === capturedRunId &&
        result.scopeKey === scopeKeyRef.current &&
        capturedScope === scopeKeyRef.current
      ) {
        setDownloadedState(result);
        setDownloadErrorState(null);
      }
    },
    onError: (err, { scopeKey: capturedScope, runId: capturedRunId }) => {
      if (
        mountedRef.current &&
        runIdRef.current === capturedRunId &&
        capturedScope === scopeKeyRef.current
      ) {
        setDownloadErrorState({ scopeKey: capturedScope, message: errorMessage(err) });
      }
    },
  });

  const handlePeriodChange = (next: string) => {
    runIdRef.current += 1;
    activeJobRef.current = null;
    setInternalPeriod(next);
    setDownloadedState(null);
    setDownloadErrorState(null);
    downloadMutation.reset();
  };

  const activeDownloaded =
    downloadedState && downloadedState.scopeKey === scopeKey ? downloadedState.meta : null;
  const activeDownloadError =
    downloadErrorState && downloadErrorState.scopeKey === scopeKey
      ? downloadErrorState.message
      : null;

  const pickerProps = controlledPeriod
    ? {}
    : { periods, onPeriodChange: handlePeriodChange };

  if (!isOwner) {
    return (
      <ClosingDossierPdfCardContent
        period={period}
        {...pickerProps}
        state="forbidden"
        monthEndHrefSlug={showMonthEndLink ? slug : undefined}
        {...(className !== undefined ? { className } : {})}
      />
    );
  }

  if (previewQuery.isError) {
    if (isClosingDossierPeriodOpenError(previewQuery.error)) {
      return (
        <ClosingDossierPdfCardContent
          period={period}
          {...pickerProps}
          state="unlocked"
          monthEndHrefSlug={showMonthEndLink ? slug : undefined}
          {...(className !== undefined ? { className } : {})}
        />
      );
    }
    if (isClosingDossierForbiddenError(previewQuery.error)) {
      return (
        <ClosingDossierPdfCardContent
          period={period}
          {...pickerProps}
          state="forbidden"
          monthEndHrefSlug={showMonthEndLink ? slug : undefined}
          {...(className !== undefined ? { className } : {})}
        />
      );
    }
    return (
      <ClosingDossierPdfCardContent
        period={period}
        {...pickerProps}
        state="error"
        loadError={previewQuery.error}
        onRetry={() => {
          void previewQuery.refetch();
        }}
        isFetching={previewQuery.isFetching}
        monthEndHrefSlug={showMonthEndLink ? slug : undefined}
        {...(className !== undefined ? { className } : {})}
      />
    );
  }

  if (!previewQuery.data) {
    return (
      <ClosingDossierPdfCardContent
        period={period}
        {...pickerProps}
        state="loading"
        monthEndHrefSlug={showMonthEndLink ? slug : undefined}
        {...(className !== undefined ? { className } : {})}
      />
    );
  }

  return (
    <ClosingDossierPdfCardContent
      period={period}
      {...pickerProps}
      preview={previewQuery.data}
      state="ready"
      downloadPending={
        downloadMutation.isPending &&
        downloadMutation.variables?.scopeKey === scopeKey &&
        downloadMutation.variables?.runId === runIdRef.current
      }
      downloadError={activeDownloadError}
      downloaded={activeDownloaded}
      onDownload={() => {
        setDownloadErrorState(null);
        const runId = ++runIdRef.current;
        downloadMutation.mutate({ scopeKey, runId });
      }}
      monthEndHrefSlug={showMonthEndLink ? slug : undefined}
      {...(className !== undefined ? { className } : {})}
    />
  );
}
