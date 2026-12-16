// SPDX-License-Identifier: AGPL-3.0-only
// Stage 12D (#6673, S12-4): 2-step Attendance Machine Excel/CSV Import & Reconcile panel inside /hr/attendance.
// Client parses .xlsx via browser readFirstSheet (Gate T12: zero untrusted Excel XML parsed in kernel)
// and computes SHA-256 before calling hr.attendance.import.preview + hr.attendance.import.commit.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState, type ChangeEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_ATTENDANCE_IMPORT_MAX_BYTES,
  HR_ATTENDANCE_IMPORT_MAX_ROWS,
  HR_ATTENDANCE_IMPORT_VENDOR_INPUTS,
  vietnamMonth,
  type HrAttendanceImportAnomaliesBriefResult,
  type HrAttendanceImportBatchView,
  type HrAttendanceImportCommitResult,
  type HrAttendanceImportPreviewResult,
  type HrAttendanceImportSheetRow,
  type HrAttendanceImportVendorInput,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { formatMinutesLabel, formatVietnamTime } from './hr-attendance-checkin-card.tsx';
import { DataTable, ErrorText, LoadError } from './ui.tsx';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { readFirstSheet } from '../lib/xlsx.ts';

const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';
const PHONE_INPUT_TARGET = 'max-md:min-h-11';

export async function sha256HexBytes(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export interface ParseAttendanceSheetMessages {
  emptySheet?: string;
  maxRowsExceeded?: string;
}

export async function parseAttendanceXlsxToSheet(
  bytes: Uint8Array,
  messages?: ParseAttendanceSheetMessages,
): Promise<{
  headers: string[];
  rows: HrAttendanceImportSheetRow[];
}> {
  const sheetRows = await readFirstSheet(bytes, { refuseMacros: true, refuseFormulas: true });
  const rowNumbers = [...sheetRows.keys()].sort((a, b) => a - b);
  if (rowNumbers.length < 2) {
    throw new Error(messages?.emptySheet ?? 'empty_sheet');
  }
  const headerRowNum = rowNumbers[0]!;
  const headerCells = sheetRows.get(headerRowNum)!;
  const maxCol = Math.max(0, ...headerCells.keys());
  const headers: string[] = [];
  for (let c = 0; c <= maxCol; c += 1) {
    headers.push((headerCells.get(c)?.value ?? '').trim());
  }

  const rows: HrAttendanceImportSheetRow[] = [];
  for (const rowNo of rowNumbers.slice(1)) {
    const cellMap = sheetRows.get(rowNo)!;
    const cells: string[] = [];
    let hasValue = false;
    for (let c = 0; c <= maxCol; c += 1) {
      const v = (cellMap.get(c)?.value ?? '').trim();
      if (v) hasValue = true;
      cells.push(v);
    }
    if (hasValue) rows.push({ rowNumber: rowNo, cells });
    if (rows.length > HR_ATTENDANCE_IMPORT_MAX_ROWS) {
      throw new Error(messages?.maxRowsExceeded ?? `Exceeded maximum ${HR_ATTENDANCE_IMPORT_MAX_ROWS} rows`);
    }
  }
  if (rows.length === 0) {
    throw new Error(messages?.emptySheet ?? 'empty_sheet');
  }
  return { headers, rows };
}

export interface HrAttendanceImportPanelProps {
  legalEntityId: string;
  onCommitted: () => Promise<void> | void;
  onClose?: () => void;
}

export function HrAttendanceImportPanel({ legalEntityId, onCommitted, onClose }: HrAttendanceImportPanelProps) {
  const t = useTranslations('hrAttendance.import');
  const ta = useTranslations('hrMy.attendance');
  const f = useFormat();
  const { locale } = useLocaleSetting();

  const [vendorFormat, setVendorFormat] = useState<HrAttendanceImportVendorInput>('auto');
  const [preview, setPreview] = useState<HrAttendanceImportPreviewResult | null>(null);
  const [commitResult, setCommitResult] = useState<HrAttendanceImportCommitResult | null>(null);
  const [lyBrief, setLyBrief] = useState<HrAttendanceImportAnomaliesBriefResult | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);

  const batchesQ = useQuery({
    ...orpc.hr.attendance.import.batches.queryOptions({
      input: { ...(legalEntityId ? { legalEntityId } : {}), limit: 15 },
    }),
  });

  const previewMut = useMutation({
    mutationFn: async (file: File) => {
      if (file.size === 0 || file.size > HR_ATTENDANCE_IMPORT_MAX_BYTES) {
        throw new Error(t('fileTooLarge'));
      }
      const lower = file.name.toLowerCase();
      const rawBytes = new Uint8Array(await file.arrayBuffer());
      const fileSha256 = await sha256HexBytes(rawBytes);

      if (lower.endsWith('.xlsx')) {
        const { headers, rows } = await parseAttendanceXlsxToSheet(rawBytes, {
          emptySheet: t('emptySheet'),
          maxRowsExceeded: t('maxRowsExceeded', { max: HR_ATTENDANCE_IMPORT_MAX_ROWS }),
        });
        return client.hr.attendance.import.preview({
          ...(legalEntityId ? { legalEntityId } : {}),
          fileType: 'xlsx',
          vendorFormat,
          fileName: file.name,
          fileSha256,
          headers,
          rows,
        });
      }
      if (lower.endsWith('.csv')) {
        const csvText = new TextDecoder('utf-8').decode(rawBytes);
        return client.hr.attendance.import.preview({
          ...(legalEntityId ? { legalEntityId } : {}),
          fileType: 'csv',
          vendorFormat,
          fileName: file.name,
          fileSha256,
          csvText,
        });
      }
      throw new Error(t('unsupportedFile'));
    },
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: (res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setFileError(null);
      setCommitResult(null);
      setLyBrief(null);
      setPreview(res);
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setPreview(null);
      setCommitResult(null);
      setLyBrief(null);
      const msg = errorMessage(err);
      setFileError(msg);
      toast(msg, 'error');
    },
  });

  const commitMut = useMutation({
    mutationFn: async () => {
      if (!preview || preview.commitRows.length === 0 || preview.duplicateBatch) {
        throw new Error(t('noCommitRows'));
      }
      return client.hr.attendance.import.commit({
        legalEntityId: preview.legalEntityId,
        vendorFormat: preview.detectedVendorFormat,
        sourceFilename: preview.sourceFilename,
        fileSha256: preview.fileSha256,
        periodMonth: preview.periodMonth,
        totalRows: preview.totalRows,
        skippedDuplicates: preview.skippedDuplicates,
        anomalyCount: preview.anomalyCount,
        errorCount: preview.errorCount,
        rows: preview.commitRows,
      });
    },
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setCommitResult(res);
      setPreview(null);
      setLyBrief(null);
      toast(
        t('commitSuccess', {
          imported: res.importedLogs,
          skipped: res.skippedDuplicates,
        }),
        'success',
      );
      await batchesQ.refetch();
      await onCommitted();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const askLyMut = useMutation({
    mutationFn: async () => {
      if (!preview) throw new Error(t('noCommitRows'));
      return client.hr.attendance.import.anomaliesBrief({
        month: preview.periodMonth ?? vietnamMonth(new Date()),
        legalEntityId: preview.legalEntityId,
        lang: locale === 'en' ? 'en' : 'vi',
        importAnomalies: preview.importAnomalies,
      });
    },
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: (res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setLyBrief(res);
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const onFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    previewMut.mutate(file);
  };

  const batches: readonly HrAttendanceImportBatchView[] = batchesQ.data?.batches ?? [];

  return (
    <Card className="block space-y-4 p-4 print:hidden" data-testid="hr-attendance-import-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold">{t('title')}</h2>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
          <p className="mt-1 text-xs text-muted-foreground">{t('biometricFreeNote')}</p>
        </div>
        {onClose && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={PHONE_TARGET}
            onClick={onClose}
            data-testid="hr-attendance-import-close"
          >
            {t('closeBtn')}
          </Button>
        )}
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <Label htmlFor="hr-attendance-import-vendor" className="text-xs text-muted-foreground">
            {t('vendorLabel')}
          </Label>
          <NativeSelect
            id="hr-attendance-import-vendor"
            value={vendorFormat}
            onChange={(e) => setVendorFormat(e.target.value as HrAttendanceImportVendorInput)}
            className={`mt-1 w-full ${PHONE_SELECT_TARGET}`}
            data-testid="hr-attendance-import-vendor"
          >
            {HR_ATTENDANCE_IMPORT_VENDOR_INPUTS.map((v) => (
              <NativeSelectOption key={v} value={v}>
                {t(`vendors.${v}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div>
          <Label htmlFor="hr-attendance-import-file" className="text-xs text-muted-foreground">
            {t('fileLabel')}
          </Label>
          <Input
            id="hr-attendance-import-file"
            type="file"
            accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            onChange={onFileChange}
            disabled={previewMut.isPending}
            className={`mt-1 ${PHONE_INPUT_TARGET}`}
            data-testid="hr-attendance-import-file"
          />
        </div>
      </div>

      {fileError && <ErrorText>{fileError}</ErrorText>}
      {commitMut.error && <ErrorText>{errorMessage(commitMut.error)}</ErrorText>}
      {askLyMut.error && <ErrorText>{errorMessage(askLyMut.error)}</ErrorText>}

      {commitResult && (
        <div
          className="rounded-md bg-muted/30 p-3 text-sm"
          data-testid="hr-attendance-import-committed"
        >
          <p className="font-medium">
            {t('commitSuccess', {
              imported: commitResult.importedLogs,
              skipped: commitResult.skippedDuplicates,
            })}
          </p>
        </div>
      )}

      {preview && (
        <div className="space-y-3 rounded-lg bg-muted/30 p-3" data-testid="hr-attendance-import-preview">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="outline">{t(`vendors.${preview.detectedVendorFormat}`)}</Badge>
              <Badge variant="secondary">{t('summaryTotal', { count: preview.totalRows })}</Badge>
              <Badge variant="brand">{t('summaryReady', { count: preview.readyCount })}</Badge>
              {preview.skippedDuplicates > 0 && (
                <Badge variant="outline">{t('summarySkipped', { count: preview.skippedDuplicates })}</Badge>
              )}
              {preview.anomalyCount > 0 && (
                <Badge variant="warning">{t('summaryAnomalies', { count: preview.anomalyCount })}</Badge>
              )}
              {preview.errorCount > 0 && (
                <Badge variant="destructive">{t('summaryErrors', { count: preview.errorCount })}</Badge>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              {preview.importAnomalies.length > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  loading={askLyMut.isPending}
                  className={PHONE_TARGET}
                  onClick={() => askLyMut.mutate()}
                  data-testid="hr-attendance-import-ask-ly"
                >
                  {t('askLyBtn')}
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                loading={commitMut.isPending}
                disabled={preview.duplicateBatch || preview.commitRows.length === 0}
                className={PHONE_TARGET}
                onClick={() => commitMut.mutate()}
                data-testid="hr-attendance-import-commit-btn"
              >
                {t('commitBtn', { count: preview.commitRows.length })}
              </Button>
            </div>
          </div>

          <p className="text-xs text-muted-foreground">{preview.deterministicSummary}</p>

          {preview.duplicateBatch && (
            <div data-testid="hr-attendance-import-duplicate-banner">
              <ErrorText>{t('duplicateBatchWarning')}</ErrorText>
            </div>
          )}
          {preview.lockedMonths.length > 0 && (
            <div data-testid="hr-attendance-import-locked-banner">
              <ErrorText>{t('lockedMonthsWarning', { months: preview.lockedMonths.join(', ') })}</ErrorText>
            </div>
          )}

          {lyBrief && (
            <div
              className="space-y-1 rounded-md bg-background/80 p-3 text-sm"
              data-testid="hr-attendance-import-ly-brief"
            >
              {lyBrief.summary && <p className="font-medium">{lyBrief.summary}</p>}
              {lyBrief.highlights.length > 0 && (
                <ul className="list-disc pl-5 text-xs text-muted-foreground space-y-0.5">
                  {lyBrief.highlights.map((h) => (
                    <li key={h}>{h}</li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {preview.previewRows.length > 0 && (
            <DataTable
              stacked
              head={[
                t('colRow'),
                t('colEmployee'),
                t('colDate'),
                t('colIn'),
                t('colOut'),
                t('colDuration'),
                t('colReconcile'),
              ]}
            >
              {preview.previewRows.slice(0, 100).map((row) => (
                <TableRow key={`${row.rowNumber}:${row.rawCode ?? row.rawName ?? ''}`} data-testid={`hr-import-row-${row.rowNumber}`}>
                  <TableCell data-label={t('colRow')} className="tabular-nums">{row.rowNumber}</TableCell>
                  <TableCell data-label={t('colEmployee')}>
                    <div className="font-medium">{row.employeeName ?? row.rawName ?? row.rawCode ?? '-'}</div>
                    {row.rawCode && row.employeeName && (
                      <div className="text-xs text-muted-foreground">{row.rawCode}</div>
                    )}
                  </TableCell>
                  <TableCell data-label={t('colDate')} className="tabular-nums">{row.workDate ?? '-'}</TableCell>
                  <TableCell data-label={t('colIn')} className="tabular-nums">{formatVietnamTime(row.checkedInAt)}</TableCell>
                  <TableCell data-label={t('colOut')} className="tabular-nums">{formatVietnamTime(row.checkedOutAt)}</TableCell>
                  <TableCell data-label={t('colDuration')} className="tabular-nums">{formatMinutesLabel(row.workedMinutes)}</TableCell>
                  <TableCell data-label={t('colReconcile')}>
                    <div className="flex flex-wrap gap-1">
                      <Badge
                        variant={
                          row.disposition === 'ready'
                            ? 'brand'
                            : row.disposition === 'duplicate_skip'
                              ? 'secondary'
                              : 'destructive'
                        }
                      >
                        {t(`dispositions.${row.disposition}`)}
                      </Badge>
                      {row.issues.map((issue) => (
                        <Badge key={issue} variant="warning">
                          {t(`issues.${issue}`)}
                        </Badge>
                      ))}
                      {row.anomalies.map((kind) => (
                        <Badge key={kind} variant="outline">
                          {ta(`anomalies.${kind}`)}
                        </Badge>
                      ))}
                    </div>
                    {row.message && <p className="mt-0.5 text-xs text-muted-foreground">{row.message}</p>}
                  </TableCell>
                </TableRow>
              ))}
            </DataTable>
          )}
        </div>
      )}

      <div className="space-y-2" data-testid="hr-attendance-import-history">
        <h3 className="text-sm font-semibold">{t('historyTitle', { count: batches.length })}</h3>
        {batchesQ.isError ? (
          <LoadError error={batchesQ.error} refetch={batchesQ.refetch} isFetching={batchesQ.isFetching} />
        ) : batches.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('historyEmpty')}</p>
        ) : (
          <DataTable
            stacked
            head={[
              t('colFile'),
              t('colVendor'),
              t('colMonth'),
              t('colImported'),
              t('colSkipped'),
              t('colStatus'),
            ]}
          >
            {batches.map((b) => (
              <TableRow key={b.id} data-testid={`hr-import-batch-${b.id}`}>
                <TableCell data-label={t('colFile')} className="font-medium">{b.sourceFilename}</TableCell>
                <TableCell data-label={t('colVendor')}>{t(`vendors.${b.vendorFormat}`)}</TableCell>
                <TableCell data-label={t('colMonth')} className="tabular-nums">{b.periodMonth ?? '-'}</TableCell>
                <TableCell data-label={t('colImported')} className="tabular-nums">{b.importedLogs}</TableCell>
                <TableCell data-label={t('colSkipped')} className="tabular-nums">{b.skippedDuplicates}</TableCell>
                <TableCell data-label={t('colStatus')}>
                  <Badge variant={b.status === 'committed' ? 'brand' : 'secondary'}>
                    {t(`batchStatuses.${b.status}`)}
                  </Badge>
                  {b.committedAt && (
                    <span className="ml-2 text-xs text-muted-foreground">{f.dateTime(b.committedAt)}</span>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </DataTable>
        )}
      </div>
    </Card>
  );
}
