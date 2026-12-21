// SPDX-License-Identifier: AGPL-3.0-only
// Stage 13B (#6741, S13-2): Monthly BHXH C12 Excel/CSV Reconciliation panel inside /hr/declarations.
// Client parses .xlsx via browser readFirstSheet(..., { refuseMacros: true, refuseFormulas: true })
// before calling hr.payroll.c12.preview + hr.payroll.c12.save; server computes SHA-256 & all figures.
// Never mutates payroll runs or posts accounting vouchers.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useRef, useState, type ChangeEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  HR_C12_IMPORT_MAX_BYTES,
  HR_C12_IMPORT_MAX_ROWS,
  vietnamToday,
  type HrC12DiscrepancyRow,
  type HrC12DiscrepancyStatus,
  type HrC12ListResult,
  type HrC12PreviewResult,
  type HrC12ReconcileStatus,
  type HrC12ReconcileView,
  type HrC12SheetRow,
  type HrC12SummaryResult,
} from '@ludy/kernel-contract';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { applyOptimisticQueueRow, useMountedRef } from './hr/hr-optimistic-queue.ts';
import { HrDataTableSkeleton, HrHubSkeleton } from './hr/hr-skeletons.tsx';
import { StepUpPrompt } from './two-factor.tsx';
import { DataTable, ErrorText, LoadError } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, clientForOrg, errorMessage, isStepUpRequired, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { readFirstSheet } from '../lib/xlsx.ts';

const PHONE_INPUT_TARGET = 'max-md:min-h-11';
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';
const NUM = 'text-right tabular-nums';

type PendingC12File =
  | {
      fileName: string;
      fileType: 'csv';
      csvText: string;
    }
  | {
      fileName: string;
      fileType: 'xlsx';
      headers: string[];
      rows: HrC12SheetRow[];
    };

function foldHeaderClient(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function looksLikeC12HeaderRow(cells: readonly string[]): boolean {
  let hits = 0;
  for (const raw of cells) {
    const f = foldHeaderClient(raw);
    if (
      f === 'ho va ten' ||
      f === 'ho ten' ||
      f === 'ten nhan vien' ||
      f === 'full name' ||
      f === 'employee name' ||
      f === 'ma nv' ||
      f === 'ma nhan vien' ||
      f === 'employee code' ||
      f === 'ma so bhxh' ||
      f === 'so so bhxh' ||
      f === 'so bhxh' ||
      f === 'ma bhxh' ||
      f === 'insurance number' ||
      f === 'muc dong' ||
      f === 'muc luong dong' ||
      f === 'tien luong dong bhxh' ||
      f === 'luong dong bhxh' ||
      f === 'wage base' ||
      f === 'nld dong' ||
      f === 'nguoi lao dong dong' ||
      f === 'employee contrib' ||
      f === 'don vi dong' ||
      f === 'nsdld dong' ||
      f === 'employer contrib'
    ) {
      hits += 1;
    }
  }
  return hits >= 2;
}

export async function parseC12XlsxToSheet(bytes: Uint8Array): Promise<{
  headers: string[];
  rows: HrC12SheetRow[];
}> {
  const sheetRows = await readFirstSheet(bytes, { refuseMacros: true, refuseFormulas: true });
  const rowNumbers = [...sheetRows.keys()].sort((a, b) => a - b);
  if (rowNumbers.length < 2) {
    throw new Error('empty_sheet');
  }

  let headerIdx = 0;
  for (let i = 0; i < Math.min(rowNumbers.length, 15); i += 1) {
    const rMap = sheetRows.get(rowNumbers[i]!)!;
    const maxC = Math.max(0, ...rMap.keys());
    const candidateCells: string[] = [];
    for (let c = 0; c <= maxC; c += 1) {
      candidateCells.push((rMap.get(c)?.value ?? '').trim());
    }
    if (looksLikeC12HeaderRow(candidateCells)) {
      headerIdx = i;
      break;
    }
  }

  const headerRowNum = rowNumbers[headerIdx]!;
  const headerCells = sheetRows.get(headerRowNum)!;
  const maxCol = Math.max(0, ...headerCells.keys());
  const headers: string[] = [];
  for (let c = 0; c <= maxCol; c += 1) {
    headers.push((headerCells.get(c)?.value ?? '').trim());
  }

  const rows: HrC12SheetRow[] = [];
  for (const rowNo of rowNumbers.slice(headerIdx + 1)) {
    const cellMap = sheetRows.get(rowNo)!;
    const cells: string[] = [];
    let hasValue = false;
    for (let c = 0; c <= maxCol; c += 1) {
      const v = (cellMap.get(c)?.value ?? '').trim();
      if (v) hasValue = true;
      cells.push(v);
    }
    if (hasValue) rows.push({ rowNumber: rowNo, cells });
    if (rows.length > HR_C12_IMPORT_MAX_ROWS) {
      throw new Error(`Exceeded maximum ${HR_C12_IMPORT_MAX_ROWS} rows`);
    }
  }
  if (rows.length === 0) {
    throw new Error('empty_sheet');
  }
  return { headers, rows };
}

function rowStatusBadgeVariant(
  status: HrC12DiscrepancyStatus,
): 'success' | 'warning' | 'destructive' | 'outline' {
  if (status === 'matched') return 'success';
  if (status === 'base_mismatch') return 'warning';
  if (status === 'missing_on_ludy') return 'destructive';
  return 'outline';
}

function recordStatusBadgeVariant(status: HrC12ReconcileStatus): 'brand' | 'success' | 'secondary' {
  if (status === 'confirmed') return 'success';
  if (status === 'previewed') return 'brand';
  return 'secondary';
}

export function HrBhxhC12ReconcilePanel({ orgSlug }: { orgSlug: string }) {
  const t = useTranslations('hrDeclarations.c12');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const f = useFormat();
  const api = orgSlug ? clientForOrg(orgSlug) : client;

  const [periodMonth, setPeriodMonth] = useState(() => vietnamToday().slice(0, 7));
  const [legalEntityId, setLegalEntityId] = useState('');
  const [matchByInsuranceNumber, setMatchByInsuranceNumber] = useState(false);
  const [pendingFile, setPendingFile] = useState<PendingC12File | null>(null);
  const [preview, setPreview] = useState<HrC12PreviewResult | null>(null);
  const [selectedSaved, setSelectedSaved] = useState<HrC12ReconcileView | null>(null);
  const [lySummary, setLySummary] = useState<HrC12SummaryResult | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [stalePreviewNotice, setStalePreviewNotice] = useState(false);

  const previewReqRef = useRef(0);
  const mountedRef = useMountedRef();
  const orgSlugRef = useRef(orgSlug);
  orgSlugRef.current = orgSlug;
  const selectedSavedRef = useRef(selectedSaved);
  selectedSavedRef.current = selectedSaved;
  const inFlightC12CountRef = useRef(0);

  const onParamChange = () => {
    previewReqRef.current += 1;
    previewMut.reset();
    saveMut.reset();
    setFileError(null);
    setLySummary(null);
    if (pendingFile) {
      setPreview(null);
      setStalePreviewNotice(true);
    }
  };

  const entitiesQ = useQuery({
    queryKey: ['legalEntities', 'list', orgSlug],
    queryFn: () => api.legalEntities.list(),
    staleTime: 30_000,
  });

  const historyQueryKey = ['hr', 'c12', 'list', orgSlug, legalEntityId] as const;

  const historyQ = useQuery({
    queryKey: historyQueryKey,
    queryFn: () =>
      api.hr.payroll.c12.list({
        ...(legalEntityId ? { legalEntityId } : {}),
        limit: 15,
      }),
    retry: false,
  });

  const prepareC12StatusOptimistic = async (
    reconcileId: string,
    nextStatus: HrC12ReconcileStatus,
  ) => {
    inFlightC12CountRef.current += 1;
    const startedOrg = getCurrentOrg();
    const startedOrgSlug = orgSlugRef.current;
    const previousSelectedSaved =
      selectedSavedRef.current?.id === reconcileId ? selectedSavedRef.current : undefined;
    if (previousSelectedSaved) {
      setSelectedSaved({ ...previousSelectedSaved, status: nextStatus });
    }
    if (typeof queryClient?.cancelQueries === 'function') {
      await queryClient.cancelQueries({ queryKey: ['hr', 'c12', 'list', startedOrgSlug] });
    }
    if (getCurrentOrg() !== startedOrg || orgSlugRef.current !== startedOrgSlug) {
      return {
        reconcileId,
        startedOrg,
        startedOrgSlug,
        queryKey: historyQueryKey,
        previousRow: undefined as HrC12ReconcileView | undefined,
        previousSelectedSaved: undefined as HrC12ReconcileView | undefined,
      };
    }
    const previousData = queryClient?.getQueryData?.<HrC12ListResult>(historyQueryKey);
    const previousRow = previousData?.records.find((row) => row.id === reconcileId);
    if (previousData && typeof queryClient?.setQueryData === 'function') {
      queryClient.setQueryData<HrC12ListResult>(historyQueryKey, (current) =>
        current
          ? {
              ...current,
              records: applyOptimisticQueueRow(
                current.records,
                reconcileId,
                '',
                nextStatus,
                (row) => ({ ...row, status: nextStatus }),
              ),
            }
          : current,
      );
    }
    return {
      reconcileId,
      startedOrg,
      startedOrgSlug,
      queryKey: historyQueryKey,
      previousRow,
      previousSelectedSaved,
    };
  };

  const rollbackC12StatusOptimistic = (
    err: unknown,
    context: Awaited<ReturnType<typeof prepareC12StatusOptimistic>> | undefined,
  ) => {
    inFlightC12CountRef.current = Math.max(0, inFlightC12CountRef.current - 1);
    const sameOrg =
      !context ||
      (context.startedOrg === getCurrentOrg() && context.startedOrgSlug === orgSlugRef.current);
    if (!sameOrg) return;
    if (context?.previousRow && typeof queryClient?.setQueryData === 'function') {
      const prevRow = context.previousRow;
      queryClient.setQueryData<HrC12ListResult>(context.queryKey, (current) =>
        current
          ? {
              ...current,
              records: current.records.map((row) => (row.id === prevRow.id ? prevRow : row)),
            }
          : current,
      );
    }
    if (mountedRef.current && context?.previousSelectedSaved) {
      const prevSaved = context.previousSelectedSaved;
      setSelectedSaved((cur) => (cur?.id === prevSaved.id ? prevSaved : cur));
    }
    toast(t('toast.rollbackFailed', { message: errorMessage(err) }), 'error');
  };

  const completeC12StatusOptimistic = async (
    res: HrC12ReconcileView,
    toastMessage: string,
    selectOnSuccess: boolean,
    context: Awaited<ReturnType<typeof prepareC12StatusOptimistic>> | undefined,
  ) => {
    inFlightC12CountRef.current = Math.max(0, inFlightC12CountRef.current - 1);
    const sameOrg =
      !context ||
      (context.startedOrg === getCurrentOrg() && context.startedOrgSlug === orgSlugRef.current);
    if (!sameOrg) return;
    if (typeof queryClient?.setQueryData === 'function' && context) {
      queryClient.setQueryData<HrC12ListResult>(context.queryKey, (current) =>
        current
          ? {
              ...current,
              records: current.records.map((row) => (row.id === res.id ? res : row)),
            }
          : current,
      );
    }
    if (mountedRef.current) {
      if (selectOnSuccess) {
        setSelectedSaved(res);
      } else {
        setSelectedSaved((cur) => (cur?.id === res.id ? res : cur));
      }
    }
    toast(toastMessage);
    if (mountedRef.current && inFlightC12CountRef.current === 0) await historyQ.refetch();
  };

  const runPreview = (filePayload: PendingC12File) => {
    const requestId = (previewReqRef.current += 1);
    previewMut.mutate({
      filePayload,
      legalEntityId,
      periodMonth,
      matchByInsuranceNumber,
      requestId,
    });
  };

  const previewMut = useMutation({
    mutationFn: async (vars: {
      filePayload: PendingC12File;
      legalEntityId: string;
      periodMonth: string;
      matchByInsuranceNumber: boolean;
      requestId: number;
    }) =>
      api.hr.payroll.c12.preview({
        ...(vars.legalEntityId ? { legalEntityId: vars.legalEntityId } : {}),
        periodMonth: vars.periodMonth,
        fileType: vars.filePayload.fileType,
        fileName: vars.filePayload.fileName,
        ...(vars.filePayload.fileType === 'csv'
          ? { csvText: vars.filePayload.csvText }
          : { headers: vars.filePayload.headers, rows: vars.filePayload.rows }),
        matchByInsuranceNumber: vars.matchByInsuranceNumber,
      }),
    onSuccess: (res, vars) => {
      if (vars.requestId !== previewReqRef.current) {
        return;
      }
      setFileError(null);
      setStalePreviewNotice(false);
      setSelectedSaved(null);
      setLySummary(null);
      setPreview(res);
    },
    onError: (err, vars) => {
      if (vars.requestId !== previewReqRef.current) {
        return;
      }
      if (!isStepUpRequired(err)) {
        setPreview(null);
        setLySummary(null);
        setFileError(errorMessage(err));
      }
    },
  });

  const saveMut = useMutation({
    mutationFn: async (filePayload: PendingC12File) =>
      api.hr.payroll.c12.save({
        ...(legalEntityId ? { legalEntityId } : {}),
        periodMonth,
        fileType: filePayload.fileType,
        fileName: filePayload.fileName,
        ...(filePayload.fileType === 'csv'
          ? { csvText: filePayload.csvText }
          : { headers: filePayload.headers, rows: filePayload.rows }),
        matchByInsuranceNumber,
      }),
    onMutate: () => ({
      startedOrg: getCurrentOrg(),
      startedOrgSlug: orgSlugRef.current,
    }),
    onSuccess: async (res, _vars, context) => {
      const sameOrg =
        !context ||
        (context.startedOrg === getCurrentOrg() && context.startedOrgSlug === orgSlugRef.current);
      if (!sameOrg) return;
      if (mountedRef.current) {
        setSelectedSaved(res.reconcile);
        setPreview(null);
      }
      toast(t('toast.saved'));
      if (mountedRef.current) await historyQ.refetch();
    },
    onError: (err, _vars, context) => {
      const sameOrg =
        !context ||
        (context.startedOrg === getCurrentOrg() && context.startedOrgSlug === orgSlugRef.current);
      if (sameOrg && !isStepUpRequired(err)) toast(errorMessage(err), 'error');
    },
  });

  const confirmMut = useMutation({
    mutationFn: (reconcileId: string) => api.hr.payroll.c12.confirm({ reconcileId }),
    onMutate: (reconcileId) => prepareC12StatusOptimistic(reconcileId, 'confirmed'),
    onError: (err, _reconcileId, context) => rollbackC12StatusOptimistic(err, context),
    onSuccess: (res, _reconcileId, context) =>
      completeC12StatusOptimistic(res, t('toast.confirmed'), true, context),
  });

  const archiveMut = useMutation({
    mutationFn: (reconcileId: string) => api.hr.payroll.c12.archive({ reconcileId }),
    onMutate: (reconcileId) => prepareC12StatusOptimistic(reconcileId, 'archived'),
    onError: (err, _reconcileId, context) => rollbackC12StatusOptimistic(err, context),
    onSuccess: (res, _reconcileId, context) =>
      completeC12StatusOptimistic(res, t('toast.archived'), false, context),
  });

  const lyMut = useMutation({
    mutationFn: async (args: {
      reconcileId?: string;
      sourceFile?: PendingC12File;
      currentPreview?: HrC12PreviewResult;
    }) => {
      if (args.reconcileId) {
        return api.hr.payroll.c12.summary({
          reconcileId: args.reconcileId,
          lang: locale,
          withAi: true,
        });
      }
      const p = args.currentPreview!;
      const sf = args.sourceFile!;
      return api.hr.payroll.c12.summary({
        legalEntityId: p.legalEntityId,
        periodMonth: p.periodMonth,
        lang: locale,
        withAi: true,
        source: {
          legalEntityId: p.legalEntityId,
          periodMonth: p.periodMonth,
          fileType: sf.fileType,
          fileName: sf.fileName,
          ...(sf.fileType === 'csv'
            ? { csvText: sf.csvText }
            : { headers: sf.headers, rows: sf.rows }),
          matchByInsuranceNumber: p.usedInsuranceNumberMatch,
        },
      });
    },
    onSuccess: (res) => {
      setLySummary(res);
    },
  });

  const onFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setFileError(null);
    if (file.size === 0 || file.size > HR_C12_IMPORT_MAX_BYTES) {
      setFileError(t('fileTooLarge'));
      return;
    }
    try {
      const lower = file.name.toLowerCase();
      const rawBytes = new Uint8Array(await file.arrayBuffer());

      if (lower.endsWith('.xlsx')) {
        const { headers, rows } = await parseC12XlsxToSheet(rawBytes);
        const payload: PendingC12File = {
          fileName: file.name,
          fileType: 'xlsx',
          headers,
          rows,
        };
        setPendingFile(payload);
        runPreview(payload);
        return;
      }
      if (lower.endsWith('.csv')) {
        const csvText = new TextDecoder('utf-8').decode(rawBytes);
        const payload: PendingC12File = {
          fileName: file.name,
          fileType: 'csv',
          csvText,
        };
        setPendingFile(payload);
        runPreview(payload);
        return;
      }
      setFileError(t('unsupportedFile'));
    } catch (err) {
      setFileError(errorMessage(err));
    }
  };

  const stepUpAction =
    isStepUpRequired(previewMut.error) && pendingFile
      ? 'preview'
      : isStepUpRequired(saveMut.error) && pendingFile
        ? 'save'
        : null;

  const entities = entitiesQ.data ?? [];
  const activeRows: readonly HrC12DiscrepancyRow[] = preview
    ? preview.rows
    : selectedSaved
      ? selectedSaved.discrepancies
      : [];
  const activeCounts = preview?.counts ?? selectedSaved?.counts ?? null;
  const activeTotals = preview?.totals ?? selectedSaved?.totals ?? null;
  const records: readonly HrC12ReconcileView[] = historyQ.data?.records ?? [];

  return (
    <Card className="mt-6 block space-y-4 p-4 print:hidden" data-testid="hr-bhxh-c12-panel">
      <div>
        <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
        <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        <p className="mt-1 text-xs text-muted-foreground">{t('readOnlyNote')}</p>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        {entities.length > 1 && (
          <div className="space-y-1">
            <Label htmlFor="hr-c12-entity">{t('entityLabel')}</Label>
            <NativeSelect
              id="hr-c12-entity"
              value={legalEntityId}
              onChange={(e) => {
                setLegalEntityId(e.target.value);
                onParamChange();
              }}
              className={`w-full ${PHONE_SELECT_TARGET}`}
              data-testid="hr-c12-entity"
            >
              <NativeSelectOption value="">{t('defaultEntity')}</NativeSelectOption>
              {entities.map((ent) => (
                <NativeSelectOption key={ent.id} value={ent.id}>
                  {ent.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        <div className="space-y-1">
          <Label htmlFor="hr-c12-month">{t('monthLabel')}</Label>
          <Input
            id="hr-c12-month"
            type="month"
            value={periodMonth}
            onChange={(e) => {
              setPeriodMonth(e.target.value);
              onParamChange();
            }}
            className={PHONE_INPUT_TARGET}
            data-testid="hr-c12-month"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-c12-file">{t('fileLabel')}</Label>
          <Input
            id="hr-c12-file"
            type="file"
            accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            onChange={onFileChange}
            disabled={previewMut.isPending}
            className={PHONE_INPUT_TARGET}
            data-testid="hr-c12-file"
          />
        </div>
      </div>

      {entitiesQ.error && (
        <LoadError
          error={entitiesQ.error}
          refetch={entitiesQ.refetch}
          isFetching={entitiesQ.isFetching}
        />
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <label
          htmlFor="hr-c12-match-ins"
          className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-muted-foreground"
        >
          <Checkbox
            id="hr-c12-match-ins"
            checked={matchByInsuranceNumber}
            onCheckedChange={(checked) => {
              setMatchByInsuranceNumber(Boolean(checked));
              onParamChange();
            }}
            data-testid="hr-c12-match-ins"
          />
          <span>{t('matchByInsuranceLabel')}</span>
        </label>

        {pendingFile && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            loading={previewMut.isPending}
            className={PHONE_TARGET}
            onClick={() => runPreview(pendingFile)}
            data-testid="hr-c12-repreview"
          >
            {t('repreviewBtn')}
          </Button>
        )}
      </div>

      {stalePreviewNotice && pendingFile && !preview && (
        <Alert role="status" data-testid="hr-c12-stale-preview-notice">
          {t('stalePreviewNotice')}
        </Alert>
      )}

      {stepUpAction && pendingFile && (
        <StepUpPrompt
          action={t('stepUpAction')}
          onVerified={() => {
            if (stepUpAction === 'preview') runPreview(pendingFile);
            else saveMut.mutate(pendingFile);
          }}
          onCancel={() => {
            previewMut.reset();
            saveMut.reset();
          }}
        />
      )}

      {fileError && <ErrorText>{fileError}</ErrorText>}
      {saveMut.error && !isStepUpRequired(saveMut.error) && (
        <ErrorText>{errorMessage(saveMut.error)}</ErrorText>
      )}
      {confirmMut.error && <ErrorText>{errorMessage(confirmMut.error)}</ErrorText>}
      {archiveMut.error && <ErrorText>{errorMessage(archiveMut.error)}</ErrorText>}
      {lyMut.error && <ErrorText>{errorMessage(lyMut.error)}</ErrorText>}

      {previewMut.isPending && !activeCounts && (
        <HrHubSkeleton
          columns={7}
          rows={3}
          hasReadinessBanner
          hasStatStrip={false}
          hasToolbar={false}
          testId="hr-c12-preview-skeleton"
        />
      )}

      {activeCounts && activeTotals && (
        <div
          className="space-y-3 rounded-lg bg-muted/30 p-3"
          data-testid="hr-c12-result"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="secondary">
                {t('counts.total', { count: f.number(activeCounts.totalC12Rows) })}
              </Badge>
              <Badge variant="success">
                {t('counts.matched', { count: f.number(activeCounts.matchedCount) })}
              </Badge>
              {activeCounts.baseMismatchCount > 0 && (
                <Badge variant="warning">
                  {t('counts.mismatch', { count: f.number(activeCounts.baseMismatchCount) })}
                </Badge>
              )}
              {activeCounts.missingOnLudyCount > 0 && (
                <Badge variant="destructive">
                  {t('counts.missingOnLudy', { count: f.number(activeCounts.missingOnLudyCount) })}
                </Badge>
              )}
              {activeCounts.missingOnC12Count > 0 && (
                <Badge variant="outline">
                  {t('counts.missingOnC12', { count: f.number(activeCounts.missingOnC12Count) })}
                </Badge>
              )}
            </div>

            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                loading={lyMut.isPending}
                className={PHONE_TARGET}
                onClick={() =>
                  lyMut.mutate(
                    selectedSaved
                      ? { reconcileId: selectedSaved.id }
                      : { sourceFile: pendingFile!, currentPreview: preview! },
                  )
                }
                data-testid="hr-c12-ask-ly"
              >
                {t('askLyBtn')}
              </Button>
              {preview && pendingFile && (
                <Button
                  type="button"
                  size="sm"
                  loading={saveMut.isPending}
                  className={PHONE_TARGET}
                  onClick={() => saveMut.mutate(pendingFile)}
                  data-testid="hr-c12-save-btn"
                >
                  {t('saveBtn')}
                </Button>
              )}
              {selectedSaved && selectedSaved.status === 'previewed' && (
                <Button
                  type="button"
                  size="sm"
                  loading={confirmMut.isPending && confirmMut.variables === selectedSaved.id}
                  className={PHONE_TARGET}
                  onClick={() => confirmMut.mutate(selectedSaved.id)}
                  data-testid="hr-c12-confirm-btn"
                >
                  {t('confirmBtn')}
                </Button>
              )}
            </div>
          </div>

          {preview?.duplicateRecordId && (
            <Alert data-testid="hr-c12-duplicate-alert">{t('duplicateWarning')}</Alert>
          )}

          {preview && (
            <p className="text-xs text-muted-foreground" data-testid="hr-c12-deterministic">
              {preview.deterministicSummary}
            </p>
          )}

          <dl className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-3">
            <div className="rounded-md bg-background/80 p-2">
              <dt className="text-muted-foreground">{t('totals.wageBase')}</dt>
              <dd className="mt-0.5 font-medium tabular-nums">
                C12: {f.money(activeTotals.c12TotalWage, 'VND')} | Ludy:{' '}
                {f.money(activeTotals.ludyTotalWage, 'VND')}
              </dd>
              <dd className="text-muted-foreground tabular-nums">
                {t('totals.diff')}: {f.money(activeTotals.wageDiff, 'VND')}
              </dd>
            </div>
            <div className="rounded-md bg-background/80 p-2">
              <dt className="text-muted-foreground">{t('totals.employeeContrib')}</dt>
              <dd className="mt-0.5 font-medium tabular-nums">
                C12: {f.money(activeTotals.c12TotalEmployeeContrib, 'VND')} | Ludy:{' '}
                {f.money(activeTotals.ludyTotalEmployeeContrib, 'VND')}
              </dd>
              <dd className="text-muted-foreground tabular-nums">
                {t('totals.diff')}: {f.money(activeTotals.employeeContribDiff, 'VND')}
              </dd>
            </div>
            <div className="rounded-md bg-background/80 p-2">
              <dt className="text-muted-foreground">{t('totals.employerContrib')}</dt>
              <dd className="mt-0.5 font-medium tabular-nums">
                C12: {f.money(activeTotals.c12TotalEmployerContrib, 'VND')} | Ludy:{' '}
                {f.money(activeTotals.ludyTotalEmployerContrib, 'VND')}
              </dd>
              <dd className="text-muted-foreground tabular-nums">
                {t('totals.diff')}: {f.money(activeTotals.employerContribDiff, 'VND')}
              </dd>
            </div>
          </dl>

          {lySummary && (
            <div
              className="space-y-1 rounded-md bg-background/80 p-3 text-sm"
              data-testid="hr-c12-ly-summary"
            >
              <div className="flex items-center gap-2">
                <Badge variant="proposal">{t('lyBadge')}</Badge>
                <span className="text-xs text-muted-foreground">
                  {t(`lyStates.${lySummary.aiState}`)}
                </span>
              </div>
              <p className="text-foreground">{lySummary.summary}</p>
            </div>
          )}

          {activeRows.length > 100 && (
            <Alert role="status" data-testid="hr-c12-truncation-notice">
              {t('rowsTruncatedNotice', {
                shown: f.number(100),
                total: f.number(activeRows.length),
              })}
            </Alert>
          )}

          {activeRows.length > 0 && (
            <DataTable
              scrollFade
              stickyFirstCol
              numeric={[3, 4, 5, 6, 7]}
              head={[
                t('cols.alias'),
                t('cols.employee'),
                t('cols.status'),
                t('cols.c12Wage'),
                t('cols.ludyWage'),
                t('cols.wageDiff'),
                t('cols.c12Emp'),
                t('cols.ludyEmp'),
                t('cols.note'),
              ]}
            >
              {activeRows.slice(0, 100).map((row) => (
                <TableRow
                  key={`${row.alias}-${row.rowNumber ?? 'ludy'}`}
                  data-testid={`hr-c12-row-${row.alias}`}
                >
                  <TableCell className="font-mono text-xs">{row.alias}</TableCell>
                  <TableCell>
                    <div className="font-medium">{row.employeeName ?? '-'}</div>
                    <div className="text-xs text-muted-foreground">
                      {t(`matchedBy.${row.matchedBy}`)}
                    </div>
                  </TableCell>
                  <TableCell>
                    <Badge variant={rowStatusBadgeVariant(row.status)}>
                      {t(`statuses.${row.status}`)}
                    </Badge>
                  </TableCell>
                  <TableCell className={NUM}>{f.money(row.c12Wage, 'VND')}</TableCell>
                  <TableCell className={NUM}>{f.money(row.ludyWage, 'VND')}</TableCell>
                  <TableCell className={NUM}>{f.money(row.wageDiff, 'VND')}</TableCell>
                  <TableCell className={NUM}>{f.money(row.c12EmployeeContrib, 'VND')}</TableCell>
                  <TableCell className={NUM}>{f.money(row.ludyEmployeeContrib, 'VND')}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{row.note ?? '-'}</TableCell>
                </TableRow>
              ))}
            </DataTable>
          )}
        </div>
      )}

      <div className="space-y-2" data-testid="hr-c12-history">
        <h3 className="text-sm font-semibold text-foreground">
          {t('historyTitle', { count: f.number(records.length) })}
        </h3>
        {historyQ.error ? (
          <LoadError
            error={historyQ.error}
            refetch={historyQ.refetch}
            isFetching={historyQ.isFetching}
          />
        ) : historyQ.isPending ? (
          <HrDataTableSkeleton columns={6} rows={3} testId="hr-c12-history-skeleton" />
        ) : records.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('historyEmpty')}</p>
        ) : (
          <DataTable
            stacked
            scrollFade
            numeric={[4]}
            head={[
              t('historyCols.period'),
              t('historyCols.file'),
              t('historyCols.status'),
              t('historyCols.counts'),
              t('historyCols.wageDiff'),
              t('historyCols.actions'),
            ]}
          >
            {records.map((rec) => (
              <TableRow key={rec.id} data-testid={`hr-c12-record-${rec.id}`}>
                <TableCell data-label={t('historyCols.period')} className="tabular-nums font-medium">
                  {rec.periodMonth}
                </TableCell>
                <TableCell data-label={t('historyCols.file')}>{rec.sourceFilename}</TableCell>
                <TableCell data-label={t('historyCols.status')}>
                  <Badge variant={recordStatusBadgeVariant(rec.status)}>
                    {t(`recordStatuses.${rec.status}`)}
                  </Badge>
                </TableCell>
                <TableCell data-label={t('historyCols.counts')} className="tabular-nums text-xs">
                  {rec.counts.matchedCount}/{rec.counts.totalC12Rows}
                </TableCell>
                <TableCell data-label={t('historyCols.wageDiff')} className={NUM}>
                  {f.money(rec.totals.wageDiff, 'VND')}
                </TableCell>
                <TableCell className="text-right">
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={`${PHONE_TARGET} max-md:min-w-11`}
                      onClick={() => {
                        setStalePreviewNotice(false);
                        setPreview(null);
                        setLySummary(null);
                        setSelectedSaved(rec);
                      }}
                      data-testid={`hr-c12-open-${rec.id}`}
                    >
                      {t('openBtn')}
                    </Button>
                    {rec.status === 'previewed' && (
                      <Button
                        type="button"
                        size="sm"
                        loading={confirmMut.isPending && confirmMut.variables === rec.id}
                        disabled={
                          (confirmMut.isPending && confirmMut.variables === rec.id) ||
                          (archiveMut.isPending && archiveMut.variables === rec.id)
                        }
                        className={`${PHONE_TARGET} max-md:min-w-11`}
                        onClick={() => confirmMut.mutate(rec.id)}
                        data-testid={`hr-c12-confirm-${rec.id}`}
                      >
                        {t('confirmBtn')}
                      </Button>
                    )}
                    {rec.status !== 'archived' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        loading={archiveMut.isPending && archiveMut.variables === rec.id}
                        disabled={
                          (confirmMut.isPending && confirmMut.variables === rec.id) ||
                          (archiveMut.isPending && archiveMut.variables === rec.id)
                        }
                        className={`${PHONE_TARGET} max-md:min-w-11`}
                        onClick={() => archiveMut.mutate(rec.id)}
                        data-testid={`hr-c12-archive-${rec.id}`}
                      >
                        {t('archiveBtn')}
                      </Button>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </DataTable>
        )}
      </div>
    </Card>
  );
}
