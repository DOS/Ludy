// SPDX-License-Identifier: AGPL-3.0-only
// MISA 5-catalog master sync panel and built-in Excel export preset quick bar (Wave 33-1, Refs #13538).
// - Displays independent sync status for all 5 backend catalog slots: partners (customers & vendors),
//   items, units, accounts, and general_ledger (NKC).
// - Uploads .xlsx files (<= 10 MiB) via POST /api/files (purpose='import') so /api/rpc/*'s 1 MiB body limit
//   is never hit, then invokes orpc.financeMisaCatalog.uploadAndSync.
// - Provides per-slot preview (bounded rows), merge/replace radio selector, and destructive clear confirmation.
// - Exposes Smart Pro, EasyBooks, MISA SME, Fast Accounting, and Bravo quick export actions wired to
//   /api/export/custom.xlsx?preset=...&voucherKind=... plus the full ExportTemplateDrawer.
// Strictly deterministic (works with AI off) and honors DESIGN.md 1.1 (zero coworker chat buttons/drawers).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  EXPORT_TEMPLATE_VOUCHER_KINDS,
  MISA_CATALOG_SLOTS,
  MISA_CATALOG_STALE_PENDING_MINUTES,
  MISA_CATALOG_SYNC_MODES,
  type ExportTemplateBuiltinId,
  type ExportTemplateVoucherKind,
  type MisaCatalogSlot,
  type MisaCatalogSyncMode,
  type MisaCatalogUploadAndSyncResult,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { ConfirmDialog } from '../confirm-dialog.tsx';
import { ExportTemplateDrawer } from '../export-template-drawer.tsx';
import { ErrorText, LoadError, RowsSkeleton } from '../ui.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import { apiFetch, client, errorMessage, getCurrentOrg, orpc, queryClient, uploadFiles } from '../../lib/api.ts';
import {
  MISA_CATALOG_ACCEPT,
  MISA_CATALOG_BUILTIN_PRESETS,
  MISA_CATALOG_PRESET_LABELS,
  buildMisaCatalogSlotRows,
  buildPresetExportUrl,
  canManageMisaCatalog,
  formatCatalogDecimal,
  formatCatalogFileSize,
  hasPendingMisaCatalogSync,
  isMisaCatalogPendingStale,
  validateMisaCatalogFile,
  type MisaCatalogFileValidationError,
} from '../../lib/misa-catalog.ts';
import { ApiError } from '../../lib/errors.ts';

export interface MisaCatalogSyncPanelProps {
  slug: string;
  legalEntityId?: string | undefined;
  role?: string | undefined;
  ready?: boolean | undefined;
}

const PREVIEW_LIMIT = 20;

export function MisaCatalogSyncPanel({
  slug,
  legalEntityId,
  role,
  ready = true,
}: MisaCatalogSyncPanelProps) {
  const t = useTranslations('misaCatalog');
  const tTemplates = useTranslations('exportTemplates');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const f = useFormat();
  const canManage = canManageMisaCatalog(role);

  const headingId = useId();
  const uploadHeadingId = useId();
  const slotSelectId = useId();
  const modeFieldsetName = useId();
  const fileInputId = useId();
  const fileHintId = useId();
  const fileErrorId = useId();
  const previewTitleId = useId();
  const exportKindId = useId();
  const exportFromId = useId();
  const exportToId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const clearButtonRefs = useRef<Partial<Record<MisaCatalogSlot, HTMLButtonElement | null>>>({});

  const [selectedSlot, setSelectedSlot] = useState<MisaCatalogSlot>('partners');
  const [syncMode, setSyncMode] = useState<MisaCatalogSyncMode>('merge');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<MisaCatalogFileValidationError | 'missing' | null>(null);
  const [lastSync, setLastSync] = useState<MisaCatalogUploadAndSyncResult | null>(null);
  const [previewSlot, setPreviewSlot] = useState<MisaCatalogSlot | null>(null);
  const [exportVoucherKind, setExportVoucherKind] = useState<ExportTemplateVoucherKind>('purchase');
  const [exportFrom, setExportFrom] = useState('');
  const [exportTo, setExportTo] = useState('');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const listInput = legalEntityId ? { legalEntityId } : {};
  const list = useQuery({
    ...orpc.financeMisaCatalog.list.queryOptions({ input: listInput }),
    enabled: ready,
    refetchInterval: (query) =>
      query.state.status !== 'error' && hasPendingMisaCatalogSync(query.state.data) ? 2_000 : false,
  });

  // Re-render right at the earliest pending row's 15-minute expiry so React Query structural sharing
  // never leaves the "Syncing" badge stuck after polling stops.
  useEffect(() => {
    const rows = list.data;
    if (!rows || rows.length === 0) return;
    let earliestExpiry = Infinity;
    const staleMs = MISA_CATALOG_STALE_PENDING_MINUTES * 60_000;
    for (const row of rows) {
      if (row.syncStatus !== 'pending' || !row.syncRequestedAt) continue;
      const requestedMs = Date.parse(row.syncRequestedAt);
      if (!Number.isFinite(requestedMs)) continue;
      const expiry = requestedMs + staleMs;
      if (expiry > nowMs && expiry < earliestExpiry) {
        earliestExpiry = expiry;
      }
    }
    if (!Number.isFinite(earliestExpiry)) return;
    const delay = Math.min(Math.max(earliestExpiry - Date.now(), 0), 2_147_483_647);
    const timer = setTimeout(() => setNowMs(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [list.data, nowMs]);

  const previewRowVersion = previewSlot
    ? list.data?.find((row) => row.catalogSlot === previewSlot)
    : undefined;
  const previewVersionKey = previewRowVersion
    ? `${previewRowVersion.catalogSlot}:${previewRowVersion.syncStatus}:${previewRowVersion.updatedAt}:${previewRowVersion.entryCount}`
    : '';
  const prevPreviewSlotRef = useRef<MisaCatalogSlot | null>(null);
  const prevPreviewVersionRef = useRef<string>('');
  useEffect(() => {
    if (!previewSlot || !previewVersionKey) {
      prevPreviewSlotRef.current = previewSlot;
      prevPreviewVersionRef.current = previewVersionKey;
      return;
    }
    if (
      prevPreviewSlotRef.current === previewSlot &&
      prevPreviewVersionRef.current &&
      prevPreviewVersionRef.current !== previewVersionKey
    ) {
      void queryClient.invalidateQueries({ queryKey: orpc.financeMisaCatalog.get.key() });
    }
    prevPreviewSlotRef.current = previewSlot;
    prevPreviewVersionRef.current = previewVersionKey;
  }, [previewSlot, previewVersionKey]);

  const preview = useQuery({
    ...orpc.financeMisaCatalog.get.queryOptions({
      input: {
        catalogSlot: previewSlot ?? 'partners',
        previewLimit: PREVIEW_LIMIT,
        ...(legalEntityId ? { legalEntityId } : {}),
      },
    }),
    enabled: ready && previewSlot !== null,
  });

  const invalidate = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.financeMisaCatalog.list.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.financeMisaCatalog.get.key() }),
    ]);
  };

  const uploadAndSync = useMutation({
    onMutate: () => {
      setLastSync(null);
    },
    mutationFn: async (params: {
      file: File;
      expectedSlot: MisaCatalogSlot;
      mode: MisaCatalogSyncMode;
    }) => {
      const { files } = await uploadFiles([params.file], 'import', slug);
      const uploaded = files[0];
      if (!uploaded) {
        throw new Error(t('uploadMissingResult'));
      }
      return client.financeMisaCatalog.uploadAndSync({
        fileId: uploaded.fileId,
        expectedSlot: params.expectedSlot,
        mode: params.mode,
        ...(legalEntityId ? { legalEntityId } : {}),
      });
    },
    onSuccess: async (result) => {
      setLastSync(result);
      setSelectedFile(null);
      setFileError(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
      await invalidate();
    },
  });

  const clearSlot = useMutation(
    orpc.financeMisaCatalog.clear.mutationOptions({
      onSuccess: async (result) => {
        if (previewSlot === result.catalogSlot) setPreviewSlot(null);
        if (lastSync?.catalogSlot === result.catalogSlot) setLastSync(null);
        await invalidate();
      },
    }),
  );

  const downloadPreset = useMutation({
    mutationFn: async (target: {
      presetId: ExportTemplateBuiltinId;
      misaPurchaseKind?: 'services' | 'goods';
    }) => {
      const url = buildPresetExportUrl(
        target.presetId,
        exportVoucherKind,
        legalEntityId,
        {
          ...(exportFrom ? { from: exportFrom } : {}),
          ...(exportTo ? { to: exportTo } : {}),
        },
        target.misaPurchaseKind,
      );
      const response = await apiFetch(url, { orgSlug: slug });
      const objectUrl = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = objectUrl;
      const suffix = target.misaPurchaseKind ? `-${target.misaPurchaseKind}` : '';
      link.download = `${slug || getCurrentOrg() || 'org'}-${target.presetId}-${exportVoucherKind}${suffix}.xlsx`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    },
  });

  const slotRows = buildMisaCatalogSlotRows(list.data ?? []);
  const syncedSlotCount = slotRows.filter((row) => row.synced).length;

  const fileErrorText =
    fileError === 'missing'
      ? t('validation.missingFile')
      : fileError === 'invalid_type'
        ? t('validation.invalidType')
        : fileError === 'empty'
          ? t('validation.emptyFile')
          : fileError === 'too_large'
            ? t('validation.tooLarge', {
                size: selectedFile ? formatCatalogFileSize(selectedFile.size) : '',
              })
            : null;

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const nextFile = event.target.files?.[0] ?? null;
    setSelectedFile(nextFile);
    uploadAndSync.reset();
    if (!nextFile) {
      setFileError(null);
      return;
    }
    setFileError(validateMisaCatalogFile(nextFile));
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canManage || uploadAndSync.isPending) return;
    if (!selectedFile) {
      setFileError('missing');
      fileInputRef.current?.focus();
      return;
    }
    const validationError = validateMisaCatalogFile(selectedFile);
    if (validationError) {
      setFileError(validationError);
      fileInputRef.current?.focus();
      return;
    }
    setFileError(null);
    uploadAndSync.mutate({
      file: selectedFile,
      expectedSlot: selectedSlot,
      mode: syncMode,
    });
  };

  const fileDescribedBy = fileErrorText ? `${fileHintId} ${fileErrorId}` : fileHintId;

  return (
    <Card
      className="mt-6 block space-y-6 p-4 sm:p-5"
      role="region"
      aria-labelledby={headingId}
      data-testid="misa-catalog-sync-panel"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id={headingId} ref={headingRef} tabIndex={-1} className="text-base font-semibold text-foreground outline-hidden focus-visible:ring-2 focus-visible:ring-ring">
              {t('title')}
            </h2>
            <Badge variant={syncedSlotCount > 0 ? 'secondary' : 'outline'} className="tabular-nums">
              {t('syncedSummary', { count: String(syncedSlotCount), total: String(MISA_CATALOG_SLOTS.length) })}
            </Badge>
          </div>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
      </div>

      {list.isLoading ? (
        <RowsSkeleton />
      ) : list.isError ? (
        <LoadError error={list.error} refetch={list.refetch} isFetching={list.isFetching} />
      ) : (
        <div className="space-y-3">
          {clearSlot.error && <ErrorText>{errorMessage(clearSlot.error)}</ErrorText>}
          <ul className="divide-y rounded-lg border" data-testid="misa-catalog-slot-list">
            {slotRows.map((row) => {
              const stalePending = isMisaCatalogPendingStale(row, nowMs);
              return (
              <li
                key={row.catalogSlot}
                className="flex flex-col gap-3 p-3 sm:flex-row sm:items-center sm:justify-between"
                data-testid={`misa-catalog-slot-${row.catalogSlot}`}
              >
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">{t(`slots.${row.catalogSlot}.label`)}</span>
                    {row.synced ? (
                      <Badge variant="secondary" className="tabular-nums">
                        {t('rowCount', { count: f.decimal(String(row.entryCount), 0) })}
                      </Badge>
                    ) : (
                      <Badge variant="outline">{t('notSynced')}</Badge>
                    )}
                    {row.skippedCount > 0 && (
                      <Badge
                        variant="outline"
                        className="tabular-nums"
                        data-testid={`misa-catalog-skipped-${row.catalogSlot}`}
                      >
                        {t('skippedBadge', { count: f.decimal(String(row.skippedCount), 0) })}
                      </Badge>
                    )}
                    {row.syncMode && row.synced && (
                      <Badge variant="outline">{t(`modes.${row.syncMode}.badge`)}</Badge>
                    )}
                    {row.syncStatus === 'pending' && !stalePending && (
                      <Badge variant="outline" data-testid={`misa-catalog-status-pending-${row.catalogSlot}`}>
                        {t('syncPendingBadge')}
                      </Badge>
                    )}
                    {stalePending && (
                      <Badge variant="outline" data-testid={`misa-catalog-status-stale-${row.catalogSlot}`}>
                        {t('syncStaleBadge')}
                      </Badge>
                    )}
                    {row.syncStatus === 'failed' && (
                      <Badge variant="destructive" data-testid={`misa-catalog-status-failed-${row.catalogSlot}`}>
                        {t('syncFailedBadge')}
                      </Badge>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground">{t(`slots.${row.catalogSlot}.hint`)}</p>
                  {row.syncStatus === 'pending' && !stalePending && row.pendingFileName && (
                    <p className="break-all text-xs text-muted-foreground">
                      {t('syncPendingFile', { name: row.pendingFileName })}
                    </p>
                  )}
                  {stalePending && (
                    <p className="break-words text-xs font-medium text-destructive" role="alert">
                      {t('syncStaleNotice', { minutes: String(MISA_CATALOG_STALE_PENDING_MINUTES) })}
                      {row.pendingFileName ? ` (${row.pendingFileName})` : ''}
                    </p>
                  )}
                  {row.syncStatus === 'failed' && (
                    <p className="break-words text-xs font-medium text-destructive" role="alert">
                      {row.syncErrorCode
                        ? errorMessage(
                            new ApiError(
                              row.syncErrorCode,
                              422,
                              row.syncErrorMessage ?? t('syncErrorFallback'),
                            ),
                          )
                        : (row.syncErrorMessage ?? t('syncErrorFallback'))}
                    </p>
                  )}
                  <p className="text-xs text-subtle-foreground">
                    {row.updatedAt && row.synced
                      ? t('lastSyncedAt', { date: f.dateTime(row.updatedAt) })
                      : t('neverSynced')}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {row.synced && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                      aria-expanded={previewSlot === row.catalogSlot}
                      onClick={() =>
                        setPreviewSlot((prev) => (prev === row.catalogSlot ? null : row.catalogSlot))
                      }
                      data-testid={`misa-catalog-preview-${row.catalogSlot}`}
                    >
                      {previewSlot === row.catalogSlot ? t('hidePreview') : t('preview')}
                    </Button>
                  )}
                  {canManage && row.synced && (
                    <ConfirmDialog
                      destructive
                      disabled={clearSlot.isPending}
                      finalFocus={() => {
                        const btn = clearButtonRefs.current[row.catalogSlot];
                        return btn?.isConnected ? btn : (headingRef.current ?? true);
                      }}
                      title={t('clearConfirmTitle', { slot: t(`slots.${row.catalogSlot}.label`) })}
                      description={t('clearConfirmDesc', {
                        slot: t(`slots.${row.catalogSlot}.label`),
                        count: f.decimal(String(row.entryCount), 0),
                      })}
                      confirm={t('clearConfirmBtn')}
                      render={
                        <Button
                          ref={(node) => {
                            clearButtonRefs.current[row.catalogSlot] = node;
                          }}
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="min-h-11 text-destructive hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring"
                          loading={
                            clearSlot.isPending && clearSlot.variables?.catalogSlot === row.catalogSlot
                          }
                          aria-label={t('clearAriaLabel', { slot: t(`slots.${row.catalogSlot}.label`) })}
                          data-testid={`misa-catalog-clear-${row.catalogSlot}`}
                        />
                      }
                      onConfirm={() => {
                        if (!clearSlot.isPending) {
                          clearSlot.mutate({
                            catalogSlot: row.catalogSlot,
                            ...(legalEntityId ? { legalEntityId } : {}),
                          });
                        }
                      }}
                    >
                      {t('clear')}
                    </ConfirmDialog>
                  )}
                </div>
              </li>
              );
            })}
          </ul>
        </div>
      )}

      {previewSlot !== null && (
        <section
          className="space-y-2 rounded-lg border bg-muted/30 p-3"
          aria-labelledby={previewTitleId}
          data-testid="misa-catalog-preview-panel"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 id={previewTitleId} className="text-sm font-medium text-foreground">
              {t('previewTitle', { slot: t(`slots.${previewSlot}.label`) })}
            </h3>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => setPreviewSlot(null)}
            >
              {t('closePreview')}
            </Button>
          </div>
          {preview.isLoading ? (
            <RowsSkeleton />
          ) : preview.isError ? (
            <ErrorText>{errorMessage(preview.error)}</ErrorText>
          ) : !preview.data || preview.data.entries.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('previewEmpty')}</p>
          ) : (
            <>
              <div
                tabIndex={0}
                role="region"
                aria-labelledby={previewTitleId}
                className="overflow-x-auto rounded-md border bg-background focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
              >
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead scope="col">{t('columns.code')}</TableHead>
                      <TableHead scope="col">{t('columns.name')}</TableHead>
                      {previewSlot === 'partners' && (
                        <TableHead scope="col">{t('columns.taxCode')}</TableHead>
                      )}
                      {previewSlot === 'items' && (
                        <TableHead scope="col">{t('columns.unit')}</TableHead>
                      )}
                      {previewSlot === 'accounts' && (
                        <TableHead scope="col">{t('columns.parentCode')}</TableHead>
                      )}
                      {previewSlot === 'general_ledger' && (
                        <>
                          <TableHead scope="col">{t('columns.entryDate')}</TableHead>
                          <TableHead scope="col">{t('columns.debitCredit')}</TableHead>
                          <TableHead scope="col" className="text-right">
                            {t('columns.amount')}
                          </TableHead>
                        </>
                      )}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {preview.data.entries.map((entry) => (
                      <TableRow key={entry.entryKey}>
                        <TableCell className="whitespace-nowrap font-mono text-xs">{entry.code}</TableCell>
                        <TableCell className="min-w-40 text-sm">{entry.name ?? '-'}</TableCell>
                        {previewSlot === 'partners' && (
                          <TableCell className="whitespace-nowrap font-mono text-xs">
                            {entry.taxCode ?? '-'}
                          </TableCell>
                        )}
                        {previewSlot === 'items' && (
                          <TableCell className="whitespace-nowrap text-xs">{entry.unit ?? '-'}</TableCell>
                        )}
                        {previewSlot === 'accounts' && (
                          <TableCell className="whitespace-nowrap font-mono text-xs">
                            {entry.parentCode ?? '-'}
                          </TableCell>
                        )}
                        {previewSlot === 'general_ledger' && (
                          <>
                            <TableCell className="whitespace-nowrap text-xs">
                              {entry.entryDate ?? '-'}
                            </TableCell>
                            <TableCell className="whitespace-nowrap font-mono text-xs">
                              {entry.debitAccount ?? '-'}/{entry.creditAccount ?? '-'}
                            </TableCell>
                            <TableCell className="whitespace-nowrap text-right tabular-nums text-xs">
                              {formatCatalogDecimal(entry.amount, locale) || '-'}
                            </TableCell>
                          </>
                        )}
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
              {preview.data.previewTruncated && (
                <p className="text-xs text-muted-foreground">
                  {t('previewTruncated', {
                    shown: String(preview.data.entries.length),
                    total: f.decimal(String(preview.data.entryCount), 0),
                  })}
                </p>
              )}
            </>
          )}
        </section>
      )}

      <section className="space-y-4 border-t pt-5" aria-labelledby={uploadHeadingId}>
        <div className="space-y-1">
          <h3 id={uploadHeadingId} className="text-sm font-semibold text-foreground">
            {t('uploadHeading')}
          </h3>
          <p className="text-xs text-muted-foreground">{t('uploadHint')}</p>
        </div>

        {!canManage ? (
          <Alert role="note">
            <AlertDescription>{t('readOnlyNotice')}</AlertDescription>
          </Alert>
        ) : (
          <form className="space-y-4" onSubmit={handleSubmit} noValidate aria-labelledby={uploadHeadingId}>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={slotSelectId} className="text-xs font-medium text-foreground">
                  {t('slotSelectLabel')}
                </Label>
                <NativeSelect
                  id={slotSelectId}
                  name="expectedSlot"
                  className="min-h-11 w-full"
                  disabled={uploadAndSync.isPending}
                  value={selectedSlot}
                  onChange={(event) => {
                    setSelectedSlot(event.target.value as MisaCatalogSlot);
                    uploadAndSync.reset();
                  }}
                >
                  {MISA_CATALOG_SLOTS.map((slot) => (
                    <NativeSelectOption key={slot} value={slot}>
                      {t(`slots.${slot}.label`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="flex flex-col gap-1.5">
                <Label htmlFor={fileInputId} className="text-xs font-medium text-foreground">
                  {t('fileLabel')}
                </Label>
                <Input
                  ref={fileInputRef}
                  id={fileInputId}
                  name="catalogFile"
                  type="file"
                  accept={MISA_CATALOG_ACCEPT}
                  disabled={uploadAndSync.isPending}
                  className="min-h-11 w-full cursor-pointer py-2 file:mr-3 file:rounded-sm file:border-0 file:bg-secondary file:px-2.5 file:py-1 file:text-xs file:font-medium file:text-secondary-foreground focus-visible:ring-2 focus-visible:ring-ring"
                  aria-invalid={fileErrorText ? 'true' : 'false'}
                  aria-describedby={fileDescribedBy}
                  onChange={handleFileChange}
                />
                <p id={fileHintId} className="break-all text-xs text-subtle-foreground">
                  {selectedFile
                    ? t('fileSelected', {
                        name: selectedFile.name,
                        size: formatCatalogFileSize(selectedFile.size),
                      })
                    : t('fileHint')}
                </p>
                {fileErrorText && (
                  <p id={fileErrorId} className="text-xs font-medium text-destructive" role="alert">
                    {fileErrorText}
                  </p>
                )}
              </div>
            </div>

            <fieldset className="space-y-2">
              <legend className="text-xs font-medium text-foreground">{t('modeLegend')}</legend>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {MISA_CATALOG_SYNC_MODES.map((mode) => {
                  const checked = syncMode === mode;
                  return (
                    <label
                      key={mode}
                      className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md border p-3 text-sm transition-colors hover:bg-muted/40 focus-within:ring-2 focus-within:ring-ring"
                    >
                      <input
                        type="radio"
                        name={modeFieldsetName}
                        value={mode}
                        disabled={uploadAndSync.isPending}
                        checked={checked}
                        onChange={() => {
                          setSyncMode(mode);
                          uploadAndSync.reset();
                        }}
                        className="mt-1 size-4 shrink-0 accent-primary"
                        data-testid={`misa-catalog-mode-${mode}`}
                      />
                      <span className="min-w-0 space-y-0.5">
                        <span className="block font-medium text-foreground">
                          {t(`modes.${mode}.title`)}
                        </span>
                        <span className="block text-xs text-muted-foreground">
                          {t(`modes.${mode}.desc`)}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </fieldset>

            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="submit"
                className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                loading={uploadAndSync.isPending}
                disabled={uploadAndSync.isPending}
                data-testid="misa-catalog-submit"
              >
                {uploadAndSync.isPending ? t('syncing') : t('uploadAndSyncBtn')}
              </Button>
            </div>

            {uploadAndSync.error && (
              <div role="alert">
                <ErrorText>{errorMessage(uploadAndSync.error)}</ErrorText>
              </div>
            )}

            {lastSync && (
              <Alert role="status" aria-live="polite" data-testid="misa-catalog-sync-result">
                <AlertTitle>{t('syncQueuedTitle', { slot: t(`slots.${lastSync.catalogSlot}.label`) })}</AlertTitle>
                <AlertDescription>
                  <p>{t('syncQueuedDesc')}</p>
                </AlertDescription>
              </Alert>
            )}
          </form>
        )}
      </section>

      <section
        className="space-y-3 border-t pt-5"
        aria-label={t('exportPresetsHeading')}
        data-testid="misa-catalog-export-presets"
      >
        <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
          <div className="min-w-0 space-y-1">
            <h3 className="text-sm font-semibold text-foreground">{t('exportPresetsHeading')}</h3>
            <p className="text-xs text-muted-foreground">{t('exportPresetsHint')}</p>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3 lg:w-auto">
            <div className="flex flex-col gap-1 sm:w-40">
              <Label htmlFor={exportKindId} className="text-xs font-normal text-muted-foreground">
                {tTemplates('voucherKindLabel')}
              </Label>
              <NativeSelect
                id={exportKindId}
                className="min-h-11 w-full"
                value={exportVoucherKind}
                onChange={(event) =>
                  setExportVoucherKind(event.target.value as ExportTemplateVoucherKind)
                }
                data-testid="misa-catalog-export-voucher-kind"
              >
                {EXPORT_TEMPLATE_VOUCHER_KINDS.map((kind) => (
                  <NativeSelectOption key={kind} value={kind}>
                    {tTemplates(`voucherKinds.${kind}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="flex flex-col gap-1 sm:w-40">
              <Label htmlFor={exportFromId} className="text-xs font-normal text-muted-foreground">
                {t('exportFromLabel')}
              </Label>
              <Input
                id={exportFromId}
                type="date"
                className="min-h-11 w-full"
                value={exportFrom}
                onChange={(event) => setExportFrom(event.target.value)}
                data-testid="misa-catalog-export-from"
              />
            </div>
            <div className="flex flex-col gap-1 sm:w-40">
              <Label htmlFor={exportToId} className="text-xs font-normal text-muted-foreground">
                {t('exportToLabel')}
              </Label>
              <Input
                id={exportToId}
                type="date"
                className="min-h-11 w-full"
                value={exportTo}
                onChange={(event) => setExportTo(event.target.value)}
                data-testid="misa-catalog-export-to"
              />
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {MISA_CATALOG_BUILTIN_PRESETS.flatMap((presetId) => {
            if (presetId === 'misa_sme' && exportVoucherKind === 'purchase') {
              return (
                [
                  { kind: 'services' as const, label: t('misaServicesPurchase') },
                  { kind: 'goods' as const, label: t('misaGoodsPurchase') },
                ] as const
              ).map(({ kind, label }) => (
                <Button
                  key={`${presetId}-${kind}`}
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                  loading={
                    downloadPreset.isPending &&
                    downloadPreset.variables?.presetId === presetId &&
                    downloadPreset.variables?.misaPurchaseKind === kind
                  }
                  disabled={downloadPreset.isPending}
                  onClick={() => downloadPreset.mutate({ presetId, misaPurchaseKind: kind })}
                  data-testid={`misa-catalog-export-preset-misa_sme-${kind}`}
                >
                  {label}
                </Button>
              ));
            }
            return [
              <Button
                key={presetId}
                type="button"
                size="sm"
                variant={presetId === 'smart_pro' || presetId === 'easybooks' ? 'secondary' : 'outline'}
                className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
                loading={downloadPreset.isPending && downloadPreset.variables?.presetId === presetId}
                disabled={downloadPreset.isPending}
                onClick={() => downloadPreset.mutate({ presetId })}
                data-testid={`misa-catalog-export-preset-${presetId}`}
              >
                {MISA_CATALOG_PRESET_LABELS[presetId]}
              </Button>,
            ];
          })}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => setDrawerOpen(true)}
            data-testid="misa-catalog-open-template-drawer"
          >
            {t('manageTemplates')}
          </Button>
        </div>

        {downloadPreset.error && (
          <div role="alert">
            <ErrorText>{errorMessage(downloadPreset.error)}</ErrorText>
          </div>
        )}
      </section>

      <ExportTemplateDrawer
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        voucherKind={exportVoucherKind}
        canManage={canManage}
        legalEntityId={legalEntityId}
        from={exportFrom || undefined}
        to={exportTo || undefined}
      />
    </Card>
  );
}
