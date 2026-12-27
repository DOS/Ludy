// SPDX-License-Identifier: AGPL-3.0-only
// Clarify / Apollo 3-step Deals CSV import modal (#10560):
// Step 1: Upload CSV (drag-and-drop or file picker, <= 1 MB, <= 200 rows) + downloadable UTF-8 BOM sample template.
// Step 2: Column mapping overrides, createMissingParties & skipDuplicates toggles, live Decimal pipeline totals & preview table.
// Step 3: Summary stat tiles, per-row skipped/error reasons, formula-safe rejects CSV download, and close-and-refresh CTA.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  DEAL_IMPORT_MAX_BYTES,
  DEAL_IMPORT_MAX_ROWS,
  type CrmCustomFieldRejectedCell,
  type DealImportCsvResult,
  type DealImportErrorCode,
  type DealImportRowResult,
  type PipelineStage,
  type SalesPipeline,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { Switch } from '@ludy/ui/components/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { refreshDeals } from './deal-form.tsx';
import { ErrorText } from './ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc } from '../lib/api.ts';
import {
  DEAL_IMPORT_FIELDS,
  DEAL_SAMPLE_FILENAME,
  buildDealSampleCsv,
  foldHeader,
  parseDealCsvFile,
  previewDealCsvRows,
  rejectsCsv,
  type DealCsvFileError,
  type DealCsvPreviewRow,
  type DealImportField,
  type ParsedCsv,
} from '../lib/deal-csv.ts';
import { formatMoney } from '../lib/format.ts';
import { activePipelinesOf, defaultPipelineOf, stagesForPipeline } from '../lib/pipelines.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

type Step = 'upload' | 'map' | 'summary';

const PREVIEW_ROW_CAP = 50;
const REJECTS_FILENAME = 'ludy-deals-import-errors.csv';

export interface DealImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  stages: readonly PipelineStage[];
  pipelines?: readonly SalesPipeline[] | undefined;
  pipelineId?: string | null | undefined;
  baseCurrency?: string | undefined;
}

interface CombinedSummary {
  totalRows: number;
  createdDeals: number;
  createdCompanies: number;
  createdContacts: number;
  linkedContacts: number;
  duplicateRows: number;
  errorRows: number;
  skippedRows: number;
  failedRows: {
    rowNo: number;
    title: string;
    customer: string;
    rawCells: readonly string[];
    status: 'skipped_duplicate' | 'error';
    errorCode: DealImportErrorCode;
  }[];
  customFieldRejects: CrmCustomFieldRejectedCell[];
}

function UploadIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="17 8 12 3 7 8" />
      <line x1="12" y1="3" x2="12" y2="15" />
    </svg>
  );
}

function DownloadIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <polyline points="7 10 12 15 17 10" />
      <line x1="12" y1="15" x2="12" y2="3" />
    </svg>
  );
}

function FileIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
      <line x1="8" y1="13" x2="16" y2="13" />
      <line x1="8" y1="17" x2="13" y2="17" />
    </svg>
  );
}

function CheckIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}

function triggerDownload(filename: string, content: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function combineSummary(
  previewItems: readonly DealCsvPreviewRow[],
  serverResult: DealImportCsvResult,
): CombinedSummary {
  const itemByRowNo = new Map<number, DealCsvPreviewRow>(previewItems.map((it) => [it.rowNo, it]));
  const serverByRowNo = new Map<number, DealImportRowResult>(serverResult.rows.map((r) => [r.rowNo, r]));

  const failedRows: CombinedSummary['failedRows'] = [];
  let clientErrors = 0;

  for (const item of previewItems) {
    const customer = item.payload.companyName || item.payload.contactName || item.payload.contactEmail || item.payload.contactPhone || '';
    if (item.errorCode !== null) {
      clientErrors++;
      failedRows.push({
        rowNo: item.rowNo,
        title: item.payload.title,
        customer,
        rawCells: item.rawCells,
        status: 'error',
        errorCode: item.errorCode,
      });
      continue;
    }
    const srv = serverByRowNo.get(item.rowNo);
    if (srv && srv.status !== 'created' && srv.errorCode !== null) {
      failedRows.push({
        rowNo: item.rowNo,
        title: item.payload.title,
        customer,
        rawCells: item.rawCells,
        status: srv.status,
        errorCode: srv.errorCode,
      });
    }
  }

  // Defensive check: include any server error row not found in map.
  for (const srv of serverResult.rows) {
    if (srv.status !== 'created' && srv.errorCode !== null && !itemByRowNo.has(srv.rowNo)) {
      failedRows.push({
        rowNo: srv.rowNo,
        title: '',
        customer: '',
        rawCells: [],
        status: srv.status,
        errorCode: srv.errorCode,
      });
    }
  }

  const errorRows = clientErrors + serverResult.errorRows;
  return {
    totalRows: previewItems.length,
    createdDeals: serverResult.createdDeals,
    createdCompanies: serverResult.createdCompanies,
    createdContacts: serverResult.createdContacts,
    linkedContacts: serverResult.linkedContacts,
    duplicateRows: serverResult.duplicateRows,
    errorRows,
    skippedRows: serverResult.duplicateRows + errorRows,
    failedRows,
    customFieldRejects: serverResult.customFieldRejects ?? [],
  };
}

function DealImportDialogBody({
  stages,
  pipelines,
  initialPipelineId,
  baseCurrency,
  onPendingChange,
  onClose,
}: {
  stages: readonly PipelineStage[];
  pipelines: readonly SalesPipeline[];
  initialPipelineId: string | null;
  baseCurrency: string;
  onPendingChange: (pending: boolean) => void;
  onClose: () => void;
}) {
  const t = useTranslations('deals');
  const tCf = useTranslations('crmCustomFields');
  const common = useTranslations('common');
  const { locale } = useLocaleSetting();
  const fileInputId = useId();
  const createMissingId = useId();
  const skipDuplicatesId = useId();
  const pipelineSelectId = useId();

  const fileInputRef = useRef<HTMLInputElement>(null);
  const stepHeadingRef = useRef<HTMLHeadingElement>(null);

  const activePipelines = activePipelinesOf(pipelines);
  const hasMultiplePipelines = activePipelines.length >= 2;
  const defaultPipeline = defaultPipelineOf(activePipelines);
  const [pickedPipelineId, setPickedPipelineId] = useState<string | null>(
    () => initialPipelineId ?? defaultPipeline?.id ?? null,
  );
  const selectedPipelineId = hasMultiplePipelines
    ? (pickedPipelineId && activePipelines.some((p) => p.id === pickedPipelineId)
        ? pickedPipelineId
        : (defaultPipeline?.id ?? null))
    : (initialPipelineId && activePipelines.some((p) => p.id === initialPipelineId)
        ? initialPipelineId
        : (defaultPipeline?.id ?? initialPipelineId ?? null));

  const needsPipelineStages =
    Boolean(selectedPipelineId) &&
    !stages.some((s) => s.pipelineId === selectedPipelineId);
  const pipelineStagesQuery = useQuery({
    ...orpc.crm.pipeline.stages.queryOptions({
      input: selectedPipelineId ? { pipelineId: selectedPipelineId } : {},
    }),
    enabled: needsPipelineStages,
  });
  const effectiveStages = needsPipelineStages
    ? (pipelineStagesQuery.data ?? [])
    : stagesForPipeline(stages, selectedPipelineId);

  const dealCustomFieldsQuery = useQuery({
    ...orpc.crm.crmCustomFields.list.queryOptions({ input: { entityType: 'deal' } }),
    retry: false,
    staleTime: 60_000,
  });
  const dealCustomFields = useMemo(
    () => (Array.isArray(dealCustomFieldsQuery.data) ? dealCustomFieldsQuery.data : []),
    [dealCustomFieldsQuery.data],
  );

  const [step, setStep] = useState<Step>('upload');
  const [dragging, setDragging] = useState(false);
  const [filename, setFilename] = useState<string>('');
  const [parsed, setParsed] = useState<ParsedCsv | null>(null);
  const [mapping, setMapping] = useState<(DealImportField | null)[]>([]);
  const [customFieldMapping, setCustomFieldMapping] = useState<(string | null)[]>([]);
  const [fileError, setFileError] = useState<{ code: DealCsvFileError; rowCount?: number } | null>(null);
  const [createMissingParties, setCreateMissingParties] = useState(true);
  const [skipDuplicates, setSkipDuplicates] = useState(true);
  const [summary, setSummary] = useState<CombinedSummary | null>(null);

  useEffect(() => {
    if (step !== 'upload') {
      stepHeadingRef.current?.focus();
    }
  }, [step]);

  const preview = useMemo(() => {
    if (!parsed) return null;
    return previewDealCsvRows(parsed.rows, mapping, effectiveStages, baseCurrency, customFieldMapping, dealCustomFields, parsed.numeric);
  }, [parsed, mapping, effectiveStages, baseCurrency, customFieldMapping, dealCustomFields]);

  const fieldLabel = (field: DealImportField): string => t(`importCsv.fields.${field}`);
  const reasonLabel = (code: DealImportErrorCode): string => t(`importCsv.reasons.${code}`);

  const fileErrorText = (err: { code: DealCsvFileError; rowCount?: number }): string => {
    switch (err.code) {
      case 'FILE_TOO_LARGE':
        return t('importCsv.fileErrors.tooLarge');
      case 'TOO_MANY_ROWS':
        return t('importCsv.fileErrors.tooManyRows', { count: err.rowCount ?? DEAL_IMPORT_MAX_ROWS + 1, max: DEAL_IMPORT_MAX_ROWS });
      case 'UNTERMINATED_QUOTES':
        return t('importCsv.fileErrors.unterminatedQuotes');
      case 'EMPTY_FILE':
        return t('importCsv.fileErrors.empty');
      case 'INVALID_FILE':
      default:
        return t('importCsv.fileErrors.invalid');
    }
  };

  const handleFile = async (file: File | null | undefined) => {
    if (!file) return;
    setFileError(null);
    if (file.size > DEAL_IMPORT_MAX_BYTES) {
      setFileError({ code: 'FILE_TOO_LARGE' });
      return;
    }
    const text = await file.text();
    const res = parseDealCsvFile(text, file.size, baseCurrency);
    if (!res.ok) {
      setFileError({ code: res.error, ...(res.rowCount !== undefined ? { rowCount: res.rowCount } : {}) });
      return;
    }
    setFilename(file.name);
    setParsed(res.parsed);
    setMapping(res.mapping);
    const takenCf = new Set<string>();
    setCustomFieldMapping(
      res.parsed.header.map((colHeader, idx) => {
        if (res.mapping[idx] !== null) return null;
        const folded = foldHeader(colHeader);
        const match = dealCustomFields.find(
          (def) => !takenCf.has(def.id) && (foldHeader(def.name) === folded || def.key === folded.replace(/\s+/g, '_')),
        );
        if (!match) return null;
        takenCf.add(match.id);
        return match.id;
      }),
    );
    setSummary(null);
    setStep('map');
  };

  const onFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    void handleFile(file);
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    const file = e.dataTransfer.files?.[0];
    void handleFile(file);
  };

  const updateMapping = (colIndex: number, rawValue: string) => {
    if (rawValue.startsWith('cf:')) {
      const cfKey = rawValue.slice(3);
      setMapping((prev) => prev.map((current, idx) => (idx === colIndex ? null : current)));
      setCustomFieldMapping((prev) =>
        prev.map((current, idx) => {
          if (idx === colIndex) return cfKey;
          if (current === cfKey) return null;
          return current;
        }),
      );
      return;
    }
    const nextField = rawValue === '' ? null : (rawValue as DealImportField);
    setCustomFieldMapping((prev) => prev.map((current, idx) => (idx === colIndex ? null : current)));
    setMapping((prev) =>
      prev.map((current, idx) => {
        if (idx === colIndex) return nextField;
        if (nextField !== null && current === nextField) return null;
        return current;
      }),
    );
  };

  const chunkProgressRef = useRef<{
    runKey: string;
    nextIndex: number;
    merged: DealImportCsvResult;
    mergedCfRejects: CrmCustomFieldRejectedCell[];
  } | null>(null);

  const importMutation = useMutation({
    mutationFn: async () => {
      if (!preview) throw new Error('missing preview');
      const snapshotItems = preview.items;
      const validPayloads = snapshotItems.filter((it) => it.errorCode === null).map((it) => it.payload);
      onPendingChange(true);
      try {
        const CHUNK_BYTE_BUDGET = 450_000;
        const encoder = new TextEncoder();
        const baseRequest = {
          rows: [] as typeof validPayloads,
          createMissingParties,
          skipDuplicates,
          ...(selectedPipelineId ? { pipelineId: selectedPipelineId } : {}),
        };
        const headerBytes = encoder.encode(JSON.stringify(baseRequest)).byteLength;
        const chunks: (typeof validPayloads)[] = [];
        let currentChunk: typeof validPayloads = [];
        let currentBytes = headerBytes;
        for (const payload of validPayloads) {
          const rowBytes = encoder.encode(JSON.stringify(payload)).byteLength + 1;
          if (currentChunk.length > 0 && currentBytes + rowBytes > CHUNK_BYTE_BUDGET) {
            chunks.push(currentChunk);
            currentChunk = [];
            currentBytes = headerBytes;
          }
          currentChunk.push(payload);
          currentBytes += rowBytes;
        }
        if (currentChunk.length > 0 || chunks.length === 0) {
          chunks.push(currentChunk);
        }

        const runKey = JSON.stringify({ chunks, createMissingParties, skipDuplicates, selectedPipelineId });
        const progress =
          chunkProgressRef.current && chunkProgressRef.current.runKey === runKey
            ? chunkProgressRef.current
            : {
                runKey,
                nextIndex: 0,
                merged: {
                  totalRows: 0,
                  createdDeals: 0,
                  createdCompanies: 0,
                  createdContacts: 0,
                  linkedContacts: 0,
                  skippedRows: 0,
                  duplicateRows: 0,
                  errorRows: 0,
                  rows: [],
                },
                mergedCfRejects: [],
              };
        chunkProgressRef.current = progress;

        for (let idx = progress.nextIndex; idx < chunks.length; idx++) {
          const chunkRows = chunks[idx]!;
          try {
            const part = await client.crm.deals.importCsv({
              rows: chunkRows,
              createMissingParties,
              skipDuplicates,
              ...(selectedPipelineId ? { pipelineId: selectedPipelineId } : {}),
            });
            progress.merged.totalRows += part.totalRows;
            progress.merged.createdDeals += part.createdDeals;
            progress.merged.createdCompanies += part.createdCompanies;
            progress.merged.createdContacts += part.createdContacts;
            progress.merged.linkedContacts += part.linkedContacts;
            progress.merged.skippedRows += part.skippedRows;
            progress.merged.duplicateRows += part.duplicateRows;
            progress.merged.errorRows += part.errorRows;
            progress.merged.rows.push(...part.rows);
            if (part.customFieldRejects && part.customFieldRejects.length > 0) {
              progress.mergedCfRejects.push(...part.customFieldRejects);
            }
            progress.nextIndex = idx + 1;
          } catch (error) {
            if (progress.nextIndex > 0) refreshDeals();
            throw error;
          }
        }
        chunkProgressRef.current = null;
        const result: DealImportCsvResult =
          progress.mergedCfRejects.length > 0
            ? { ...progress.merged, customFieldRejects: progress.mergedCfRejects }
            : progress.merged;
        return { result, snapshotItems };
      } finally {
        onPendingChange(false);
      }
    },
    onSuccess: ({ result, snapshotItems }) => {
      setSummary(combineSummary(snapshotItems, result));
      setStep('summary');
      refreshDeals();
    },
  });

  useEffect(() => {
    onPendingChange(importMutation.isPending);
    return () => onPendingChange(false);
  }, [importMutation.isPending, onPendingChange]);

  const handleDownloadSample = () => {
    triggerDownload(DEAL_SAMPLE_FILENAME, buildDealSampleCsv());
  };

  const handleDownloadRejects = () => {
    if (!parsed || !summary || summary.failedRows.length === 0) return;
    const rawRows = summary.failedRows.map((r) => [...r.rawCells]);
    const reasons = summary.failedRows.map((r) => reasonLabel(r.errorCode));
    const csv = rejectsCsv(parsed.header, rawRows, reasons, t('importCsv.rejectsReasonColumn'));
    triggerDownload(REJECTS_FILENAME, csv);
  };

  const handleDoneAndClose = () => {
    refreshDeals();
    onClose();
  };

  const steps: { id: Step; label: string }[] = [
    { id: 'upload', label: t('importCsv.steps.upload') },
    { id: 'map', label: t('importCsv.steps.map') },
    { id: 'summary', label: t('importCsv.steps.summary') },
  ];
  const activeStepIndex = steps.findIndex((s) => s.id === step);

  return (
    <DialogContent closeLabel={common('close')} className="flex max-h-[90vh] flex-col gap-0 p-0 sm:max-w-4xl">
      <DialogHeader className="border-b border-border/70 px-6 py-4">
        <DialogTitle>{t('importCsv.title')}</DialogTitle>
        <DialogDescription>{t('importCsv.description')}</DialogDescription>
        <ol aria-label={t('importCsv.stepsAria')} className="mt-3 flex flex-wrap items-center gap-2 text-xs">
          {steps.map((s, idx) => {
            const done = idx < activeStepIndex;
            const active = idx === activeStepIndex;
            return (
              <li
                key={s.id}
                aria-current={active ? 'step' : undefined}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-medium',
                  active && 'border-primary/40 bg-primary/10 text-foreground',
                  done && 'border-success/30 bg-success/10 text-success',
                  !active && !done && 'border-border/70 bg-muted/40 text-muted-foreground',
                )}
              >
                <span className="inline-flex size-4 items-center justify-center rounded-full bg-background text-xs font-semibold">
                  {done ? <CheckIcon className="size-3" /> : idx + 1}
                </span>
                <span>{s.label}</span>
              </li>
            );
          })}
        </ol>
      </DialogHeader>

      <div className="flex-1 overflow-y-auto px-6 py-5">
        {step === 'upload' && (
          <div className="space-y-4">
            <div
              data-testid="deal-import-dropzone"
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
              className={cn(
                'flex flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed px-6 py-10 text-center transition-colors',
                dragging ? 'border-primary bg-primary/5' : 'border-border bg-muted/20',
              )}
            >
              <div className="flex size-11 items-center justify-center rounded-full bg-primary/10 text-primary">
                <UploadIcon className="size-5" />
              </div>
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">{t('importCsv.upload.dropPrompt')}</p>
                <p className="text-xs text-muted-foreground">{t('importCsv.upload.limits', { maxRows: DEAL_IMPORT_MAX_ROWS })}</p>
              </div>
              <input
                ref={fileInputRef}
                id={fileInputId}
                type="file"
                accept=".csv,text/csv"
                className="sr-only"
                data-testid="deal-import-file-input"
                aria-label={t('importCsv.upload.pickFile')}
                onChange={onFileChange}
              />
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                <Button
                  type="button"
                  size="sm"
                  className={PHONE_TARGET}
                  data-testid="deal-import-pick-file"
                  onClick={() => fileInputRef.current?.click()}
                >
                  {t('importCsv.upload.pickFile')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={PHONE_TARGET}
                  data-testid="deal-import-download-sample"
                  onClick={handleDownloadSample}
                >
                  <DownloadIcon className="mr-1.5 size-4" />
                  {t('importCsv.upload.downloadSample')}
                </Button>
              </div>
            </div>

            {fileError && (
              <div role="alert" data-testid="deal-import-file-error" className="rounded-lg border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive">
                {fileErrorText(fileError)}
              </div>
            )}

            <div className="rounded-lg border border-border/70 bg-muted/30 px-4 py-3 text-xs text-muted-foreground">
              <p className="font-medium text-foreground">{t('importCsv.upload.columnsHintTitle')}</p>
              <p className="mt-1 leading-relaxed">{t('importCsv.upload.columnsHintBody')}</p>
            </div>
          </div>
        )}

        {step === 'map' && parsed && preview && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm">
                <FileIcon className="size-4 text-muted-foreground" />
                <h3 ref={stepHeadingRef} tabIndex={-1} className="font-medium text-foreground outline-none">
                  {filename}
                </h3>
                <span className="text-xs text-muted-foreground">({t('importCsv.map.rowCount', { count: parsed.rows.length })})</span>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={PHONE_TARGET}
                data-testid="deal-import-change-file"
                disabled={importMutation.isPending}
                onClick={() => {
                  setStep('upload');
                  setFileError(null);
                  importMutation.reset();
                }}
              >
                {t('importCsv.map.changeFile')}
              </Button>
            </div>

            <section aria-label={t('importCsv.map.mappingHeading')} className="space-y-2.5">
              <p className="text-xs font-semibold text-muted-foreground">
                {t('importCsv.map.mappingHeading')}
              </p>
              <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                {parsed.header.map((colHeader, idx) => {
                  const sampleVal = parsed.rows[0]?.[idx] ?? '';
                  const current = mapping[idx] ?? null;
                  const currentCf = customFieldMapping[idx] ?? null;
                  const selectValue = current ?? (currentCf ? `cf:${currentCf}` : '');
                  return (
                    <div key={`${colHeader}-${idx}`} className="rounded-lg border border-border/70 bg-card p-2.5">
                      <label className="block space-y-1">
                        <span className="block truncate text-xs font-medium text-foreground">
                          {colHeader || t('importCsv.map.unnamedColumn', { index: idx + 1 })}
                        </span>
                        <NativeSelect
                          aria-label={t('importCsv.map.selectAria', { column: colHeader || String(idx + 1) })}
                          data-testid={`deal-import-map-col-${idx}`}
                          value={selectValue}
                          disabled={importMutation.isPending}
                          onChange={(e) => {
                            updateMapping(idx, e.target.value);
                          }}
                          className="w-full text-xs max-md:min-h-11"
                        >
                          <option value="">{t('importCsv.map.ignoreColumn')}</option>
                          {DEAL_IMPORT_FIELDS.map((field) => (
                            <option key={field} value={field}>
                              {fieldLabel(field)}
                            </option>
                          ))}
                          {dealCustomFields.length > 0 && (
                            <optgroup label={tCf('csv.groupLabel')}>
                              {dealCustomFields.map((def) => (
                                <option key={def.id} value={`cf:${def.id}`}>
                                  {def.name}
                                </option>
                              ))}
                            </optgroup>
                          )}
                        </NativeSelect>
                      </label>
                      {sampleVal && (
                        <p className="mt-1 truncate text-xs text-muted-foreground">
                          {t('importCsv.map.sampleCell', { value: sampleVal })}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            </section>

            {preview.customFieldWarnings.length > 0 && (
              <p role="status" className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground">
                {tCf('csv.previewWarnings', {
                  count: String(preview.customFieldWarnings.length),
                  rows: [...new Set(preview.customFieldWarnings.map((w) => w.rowNo))].slice(0, 8).join(', '),
                })}
              </p>
            )}

            <section aria-label={t('importCsv.map.optionsHeading')} className="grid gap-3 rounded-lg border border-border/70 bg-muted/20 p-3.5 sm:grid-cols-2">
              {hasMultiplePipelines && (
                <div className="space-y-1 sm:col-span-2">
                  <label htmlFor={pipelineSelectId} className="block text-sm font-medium text-foreground">
                    {t('form.pipeline')}
                  </label>
                  <NativeSelect
                    id={pipelineSelectId}
                    data-testid="deal-import-pipeline"
                    className={`w-full sm:max-w-xs ${PHONE_TARGET}`}
                    value={selectedPipelineId ?? ''}
                    disabled={importMutation.isPending}
                    onChange={(e) => setPickedPipelineId(e.target.value || null)}
                  >
                    {activePipelines.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </NativeSelect>
                </div>
              )}
              <div className="flex items-start justify-between gap-3">
                <label htmlFor={createMissingId} className="cursor-pointer space-y-0.5 text-sm">
                  <span className="block font-medium text-foreground">{t('importCsv.map.createMissingLabel')}</span>
                  <span className="block text-xs text-muted-foreground">{t('importCsv.map.createMissingHint')}</span>
                </label>
                <Switch
                  id={createMissingId}
                  data-testid="deal-import-toggle-create-parties"
                  checked={createMissingParties}
                  disabled={importMutation.isPending}
                  onCheckedChange={setCreateMissingParties}
                />
              </div>
              <div className="flex items-start justify-between gap-3">
                <label htmlFor={skipDuplicatesId} className="cursor-pointer space-y-0.5 text-sm">
                  <span className="block font-medium text-foreground">{t('importCsv.map.skipDuplicatesLabel')}</span>
                  <span className="block text-xs text-muted-foreground">{t('importCsv.map.skipDuplicatesHint')}</span>
                </label>
                <Switch
                  id={skipDuplicatesId}
                  data-testid="deal-import-toggle-skip-duplicates"
                  checked={skipDuplicates}
                  disabled={importMutation.isPending}
                  onCheckedChange={setSkipDuplicates}
                />
              </div>
            </section>

            <div aria-live="polite" className="flex flex-wrap items-center gap-2">
              <Badge variant="success" data-testid="deal-import-valid-count">
                {t('importCsv.map.validBadge', { count: preview.validCount })}
              </Badge>
              {preview.stageFallbackCount > 0 && (
                <Badge variant="warning" data-testid="deal-import-stage-fallback">
                  {t('importCsv.map.stageFallbackBadge', { count: preview.stageFallbackCount })}
                </Badge>
              )}
              {preview.errorCount > 0 && (
                <Badge variant="destructive" data-testid="deal-import-error-count">
                  {t('importCsv.map.errorBadge', { count: preview.errorCount })}
                </Badge>
              )}
              <Badge variant="brand" data-testid="deal-import-total-amount" className="tabular-nums">
                {t('importCsv.map.totalPipelineBadge', { amount: formatMoney(preview.totalAmount, locale, baseCurrency) })}
              </Badge>
            </div>

            <div className="overflow-hidden rounded-lg border border-border/70">
              <Table className="text-xs">
                <TableHeader className="bg-muted/40 text-muted-foreground">
                  <TableRow>
                    <TableHead className="px-2.5">#</TableHead>
                    <TableHead className="px-2.5">{t('importCsv.fields.title')}</TableHead>
                    <TableHead className="px-2.5">{t('importCsv.preview.customer')}</TableHead>
                    <TableHead className="px-2.5">{t('importCsv.fields.stageName')}</TableHead>
                    <TableHead className="px-2.5 text-right">{t('importCsv.fields.amountWithCurrency', { currency: baseCurrency })}</TableHead>
                    <TableHead className="px-2.5">{t('importCsv.fields.expectedClose')}</TableHead>
                    <TableHead className="px-2.5">{t('importCsv.preview.status')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {preview.items.slice(0, PREVIEW_ROW_CAP).map((row) => {
                    const customer = [row.payload.companyName, row.payload.contactName].filter(Boolean).join(' / ') || row.payload.contactEmail || row.payload.contactPhone || '';
                    return (
                      <TableRow key={row.rowNo} className={cn(row.errorCode !== null && 'bg-destructive/5')}>
                        <TableCell className="px-2.5 py-2 tabular-nums text-muted-foreground">{row.rowNo}</TableCell>
                        <TableCell className="max-w-[180px] truncate px-2.5 py-2 font-medium text-foreground">
                          {row.payload.title || '-'}
                        </TableCell>
                        <TableCell className="max-w-[180px] truncate px-2.5 py-2 text-foreground">
                          {customer || '-'}
                        </TableCell>
                        <TableCell className="px-2.5 py-2">
                          <span className="text-foreground">{row.resolvedStageName}</span>
                          {row.stageFallback && row.errorCode === null && (
                            <Badge variant="warning" className="ml-1.5 text-xs">
                              {t('importCsv.preview.stageDefaulted')}
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell className="px-2.5 py-2 text-right tabular-nums text-foreground">
                          {row.normalizedAmount !== null ? formatMoney(row.normalizedAmount, locale, baseCurrency) : row.payload.amount || '-'}
                        </TableCell>
                        <TableCell className="px-2.5 py-2 tabular-nums text-muted-foreground">
                          {row.payload.expectedClose ?? '-'}
                        </TableCell>
                        <TableCell className="px-2.5 py-2">
                          {row.errorCode === null ? (
                            <Badge variant="success">{t('importCsv.preview.valid')}</Badge>
                          ) : (
                            <Badge variant="destructive">{reasonLabel(row.errorCode)}</Badge>
                          )}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
            {preview.items.length > PREVIEW_ROW_CAP && (
              <p className="text-xs text-muted-foreground">
                {t('importCsv.preview.cappedNotice', { shown: PREVIEW_ROW_CAP, total: preview.items.length })}
              </p>
            )}

            {importMutation.isError && <ErrorText>{errorMessage(importMutation.error)}</ErrorText>}
          </div>
        )}

        {step === 'summary' && summary && (
          <div className="space-y-5">
            <div aria-live="polite" className="space-y-1">
              <h3 ref={stepHeadingRef} tabIndex={-1} className="text-base font-semibold text-foreground outline-none">
                {t('importCsv.summary.heading')}
              </h3>
              <p className="text-sm text-muted-foreground">
                {t('importCsv.summary.subheading', { created: summary.createdDeals, total: summary.totalRows })}
              </p>
            </div>

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="rounded-lg border border-success/30 bg-success/5 p-3">
                <p className="text-xs text-muted-foreground">{t('importCsv.summary.createdDeals')}</p>
                <p data-testid="deal-import-stat-created" className="mt-1 text-2xl font-semibold tabular-nums text-success">
                  {summary.createdDeals}
                </p>
              </div>
              <div className="rounded-lg border border-border/70 bg-card p-3">
                <p className="text-xs text-muted-foreground">{t('importCsv.summary.newParties')}</p>
                <p data-testid="deal-import-stat-parties" className="mt-1 text-2xl font-semibold tabular-nums text-foreground">
                  {summary.createdCompanies + summary.createdContacts}
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {t('importCsv.summary.newPartiesDetail', {
                    companies: summary.createdCompanies,
                    contacts: summary.createdContacts,
                  })}
                </p>
              </div>
              <div className="rounded-lg border border-warning/30 bg-warning/5 p-3">
                <p className="text-xs text-muted-foreground">{t('importCsv.summary.duplicates')}</p>
                <p data-testid="deal-import-stat-duplicates" className="mt-1 text-2xl font-semibold tabular-nums text-warning">
                  {summary.duplicateRows}
                </p>
              </div>
              <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3">
                <p className="text-xs text-muted-foreground">{t('importCsv.summary.errors')}</p>
                <p data-testid="deal-import-stat-errors" className="mt-1 text-2xl font-semibold tabular-nums text-destructive">
                  {summary.errorRows}
                </p>
              </div>
            </div>

            {summary.customFieldRejects.length > 0 && (
              <p role="status" className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground">
                {tCf('csv.rejectedSummary', {
                  count: String(summary.customFieldRejects.length),
                  rows: [...new Set(summary.customFieldRejects.map((r) => r.rowNo))].slice(0, 8).join(', '),
                })}
              </p>
            )}

            {summary.failedRows.length > 0 && (
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs font-semibold text-muted-foreground">
                    {t('importCsv.summary.skippedListTitle', { count: summary.failedRows.length })}
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className={PHONE_TARGET}
                    data-testid="deal-import-download-rejects"
                    onClick={handleDownloadRejects}
                  >
                    <DownloadIcon className="mr-1.5 size-4" />
                    {t('importCsv.summary.downloadRejects')}
                  </Button>
                </div>
                <div className="overflow-hidden rounded-lg border border-border/70">
                  <Table container={{ className: 'max-h-56 overflow-y-auto' }} className="text-xs">
                    <TableHeader className="sticky top-0 bg-muted/80 text-muted-foreground backdrop-blur">
                      <TableRow>
                        <TableHead className="px-2.5">#</TableHead>
                        <TableHead className="px-2.5">{t('importCsv.fields.title')}</TableHead>
                        <TableHead className="px-2.5">{t('importCsv.preview.customer')}</TableHead>
                        <TableHead className="px-2.5">{t('importCsv.summary.reasonColumn')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {summary.failedRows.map((row) => (
                        <TableRow key={`${row.rowNo}-${row.errorCode}`}>
                          <TableCell className="px-2.5 py-2 tabular-nums text-muted-foreground">{row.rowNo}</TableCell>
                          <TableCell className="max-w-[180px] truncate px-2.5 py-2 text-foreground">{row.title || '-'}</TableCell>
                          <TableCell className="max-w-[180px] truncate px-2.5 py-2 text-muted-foreground">{row.customer || '-'}</TableCell>
                          <TableCell className="px-2.5 py-2">
                            <Badge variant={row.status === 'skipped_duplicate' ? 'warning' : 'destructive'}>
                              {reasonLabel(row.errorCode)}
                            </Badge>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      <DialogFooter className="border-t border-border/70 px-6 py-3.5">
        {step === 'upload' && (
          <Button type="button" variant="outline" className={PHONE_TARGET} onClick={onClose}>
            {t('importCsv.actions.cancel')}
          </Button>
        )}
        {step === 'map' && preview && (
          <>
            <Button
              type="button"
              variant="outline"
              className={PHONE_TARGET}
              disabled={importMutation.isPending}
              onClick={() => {
                setStep('upload');
                importMutation.reset();
              }}
            >
              {t('importCsv.actions.back')}
            </Button>
            <Button
              type="button"
              className={PHONE_TARGET}
              data-testid="deal-import-submit-btn"
              disabled={preview.validCount === 0 || importMutation.isPending}
              onClick={() => importMutation.mutate()}
            >
              {importMutation.isPending
                ? t('importCsv.actions.importing')
                : t('importCsv.actions.importCount', { count: preview.validCount })}
            </Button>
          </>
        )}
        {step === 'summary' && (
          <Button
            type="button"
            className={PHONE_TARGET}
            data-testid="deal-import-done-btn"
            onClick={handleDoneAndClose}
          >
            {t('importCsv.actions.doneAndView')}
          </Button>
        )}
      </DialogFooter>
    </DialogContent>
  );
}

export function DealImportDialog({
  open,
  onOpenChange,
  stages,
  pipelines = [],
  pipelineId = null,
  baseCurrency: baseCurrencyProp,
}: DealImportDialogProps) {
  const orgQuery = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: open && baseCurrencyProp === undefined,
  });
  const baseCurrency = baseCurrencyProp ?? orgQuery.data?.baseCurrency ?? 'VND';
  const pendingRef = useRef(false);
  const handlePendingChange = useCallback((pending: boolean) => {
    pendingRef.current = pending;
  }, []);
  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (!next && pendingRef.current) return;
      onOpenChange(next);
    },
    [onOpenChange],
  );
  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      {open ? (
        <DealImportDialogBody
          stages={stages}
          pipelines={pipelines}
          initialPipelineId={pipelineId}
          baseCurrency={baseCurrency}
          onPendingChange={handlePendingChange}
          onClose={() => handleOpenChange(false)}
        />
      ) : null}
    </Dialog>
  );
}
