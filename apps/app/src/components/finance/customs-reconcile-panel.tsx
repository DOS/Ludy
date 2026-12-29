// SPDX-License-Identifier: AGPL-3.0-only
// VNACCS customs import VAT (TK 33312) reconciliation panel for apps/app/src/routes/vat.tsx (Refs #13836).
// - Parses .xml, .xlsx, and .csv declarations (<= 700 KB via RPC body limit) using read-only
//   financeCustoms.parse (zero GDT credentials/CAPTCHA, ADR-0036 O3).
// - Reconciles against live ledger TK 33312/1331/3333/3332/33381 via financeCustoms.reconcile (#13707 no_data aware).
// - Computes 01/GTGT [23a]/[24a] auto-defaults while preserving explicit accountant overrides, and downloads
//   01/GTGT HTKK XML directly via financeCustoms.xmlPreview.
// - Stages draft journal voucher proposals bound to the exact reconciled snapshot via
//   financeCustoms.stageProposal -> Runtime.execute() approval gate (zero auto-posting).
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useLocale, useTranslations } from 'use-intl';
import {
  CUSTOMS_MAX_FILE_BYTES,
  canonicalVnaccsDeclarationKey,
  type CustomsDraftKind,
  type CustomsGntReceipt,
  type CustomsParseOut,
  type CustomsReconcileOut,
  type CustomsStageProposalOut,
  type CustomsXmlPreviewOut,
  type VnaccsDeclaration,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { clientForOrg, errorMessage } from '../../lib/api.ts';
import { sanitizeDownloadFilename } from '../../lib/save-file.ts';
import { DataTable, Empty, ErrorText } from '../ui.tsx';

const NUM = 'text-right font-mono tabular-nums';
const ACCEPTED_EXT_RE = /\.(xml|xlsx|csv)$/i;
const WHOLE_DONG_RE = /^\d{1,14}$/;

export interface CustomsIndicatorOverrides {
  ct23a: string | null;
  ct24a: string | null;
}

interface ReconciledSnapshot {
  readonly scopeKey: string;
  readonly result: CustomsReconcileOut;
  readonly declarations: readonly VnaccsDeclaration[];
  readonly gntReceipts: readonly CustomsGntReceipt[];
}

export interface CustomsReconcilePanelProps {
  orgId: string;
  slug: string;
  period: string;
  periodTo: string;
  legalEntityId?: string | null | undefined;
  canStage: boolean;
  ready: boolean;
  carriedForward?: string | null;
  deductChoice?: 'none' | 'all' | 'suggested';
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file'));
    reader.readAsDataURL(file);
  });
}

function triggerXmlDownload(filename: string, xml: string): void {
  const blob = new Blob([xml], { type: 'application/xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = sanitizeDownloadFilename(filename);
  anchor.rel = 'noopener noreferrer';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function statusBadgeVariant(status: CustomsReconcileOut['status']): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (status === 'matched') return 'default';
  if (status === 'mismatch') return 'destructive';
  if (status === 'incomplete') return 'secondary';
  return 'outline';
}

function rowBadgeVariant(status: 'pass' | 'warn' | 'fail' | 'missing_source'): 'default' | 'secondary' | 'destructive' | 'outline' {
  if (status === 'pass') return 'default';
  if (status === 'fail') return 'destructive';
  if (status === 'warn') return 'secondary';
  return 'outline';
}

export function CustomsReconcilePanel({
  orgId,
  slug,
  period,
  periodTo,
  legalEntityId,
  canStage,
  ready,
  carriedForward,
  deductChoice,
}: CustomsReconcilePanelProps) {
  const t = useTranslations('vat.customs');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const f = useFormat();
  const fileInputId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const gntNoId = useId();
  const gntDateId = useId();
  const gntSubcodeId = useId();
  const gntAmountId = useId();
  const ct23aInputId = useId();
  const ct24aInputId = useId();

  const scopeKey = `${slug}:${orgId}:${legalEntityId ?? 'default'}:${period}`;
  const scopeSeqRef = useRef(0);
  const parseSeqRef = useRef(0);
  const activeScopeKeyRef = useRef(scopeKey);
  activeScopeKeyRef.current = scopeKey;

  const [declarations, setDeclarations] = useState<VnaccsDeclaration[]>([]);
  const declarationsRef = useRef<VnaccsDeclaration[]>([]);
  declarationsRef.current = declarations;
  const [parseWarnings, setParseWarnings] = useState<string[]>([]);
  const [parseSkipped, setParseSkipped] = useState<number>(0);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [gntReceipts, setGntReceipts] = useState<CustomsGntReceipt[]>([]);
  const [gntNo, setGntNo] = useState('');
  const [gntDate, setGntDate] = useState(periodTo);
  const [gntSubcode, setGntSubcode] = useState('1702');
  const [gntAmount, setGntAmount] = useState('');
  const [gntError, setGntError] = useState<string | null>(null);
  const [overrides, setOverrides] = useState<CustomsIndicatorOverrides>({ ct23a: null, ct24a: null });
  const [reconciledSnapshot, setReconciledSnapshot] = useState<ReconciledSnapshot | null>(null);
  const [staged, setStaged] = useState<CustomsStageProposalOut[]>([]);
  const [xmlStatus, setXmlStatus] = useState<string | null>(null);
  const [outOfPeriodPolicy, setOutOfPeriodPolicy] = useState<'reject' | 'skip'>('reject');
  const [numberLocale, setNumberLocale] = useState<'auto' | 'vi' | 'en'>('auto');
  const [customsMode, setCustomsMode] = useState<'add' | 'included' | null>(null);

  const invalidatePreview = () => {
    scopeSeqRef.current += 1;
    setReconciledSnapshot(null);
    setStaged([]);
    setXmlStatus(null);
  };

  // Strip heavy hsLines & warnings when sending declarations back under /api/rpc/* 1 MiB body limit.
  const compactDecls = (items: readonly VnaccsDeclaration[]): VnaccsDeclaration[] =>
    items.map((d) => ({ ...d, hsLines: [], warnings: [] }));

  // Clear all staged state and bump request sequences on org/entity/period change so stale responses never leak.
  useEffect(() => {
    scopeSeqRef.current += 1;
    parseSeqRef.current += 1;
    setDeclarations([]);
    setParseWarnings([]);
    setParseSkipped(0);
    setUploadError(null);
    setGntReceipts([]);
    setGntNo('');
    setGntDate(periodTo);
    setGntAmount('');
    setGntError(null);
    setOverrides({ ct23a: null, ct24a: null });
    setReconciledSnapshot(null);
    setStaged([]);
    setXmlStatus(null);
    setCustomsMode(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, [scopeKey, periodTo]);

  const parseMutation = useMutation({
    mutationFn: async (vars: { file: File; capturedScopeKey: string; seq: number; orgSlug: string }): Promise<{ res: CustomsParseOut; capturedScopeKey: string; seq: number }> => {
      if (!ACCEPTED_EXT_RE.test(vars.file.name)) {
        throw new Error(t('errors.unsupportedFile'));
      }
      if (vars.file.size === 0 || vars.file.size > CUSTOMS_MAX_FILE_BYTES) {
        throw new Error(t('errors.fileSize'));
      }
      const pinnedClient = clientForOrg(vars.orgSlug);
      const contentBase64 = await fileToBase64(vars.file);
      if (parseSeqRef.current !== vars.seq || activeScopeKeyRef.current !== vars.capturedScopeKey) {
        throw new Error('SCOPE_CHANGED');
      }
      const res = await pinnedClient.financeCustoms.parse({
        period,
        ...(legalEntityId ? { legalEntityId } : {}),
        outOfPeriodPolicy,
        numberLocale,
        file: {
          filename: vars.file.name,
          contentBase64,
          ...(vars.file.type ? { mimeType: vars.file.type } : {}),
        },
      });
      return { res, capturedScopeKey: vars.capturedScopeKey, seq: vars.seq };
    },
    onSuccess: ({ res, capturedScopeKey, seq }) => {
      if (parseSeqRef.current !== seq || activeScopeKeyRef.current !== capturedScopeKey) return;
      // Merge subsequent uploads by canonical VNACCS base key (11-digit stem for 12-digit declarations)
      // synchronously via ref to avoid React updater timing issues or double-counting amended pairs.
      const byNo = new Map(declarationsRef.current.map((d) => [canonicalVnaccsDeclarationKey(d.declarationNo), d]));
      for (const incoming of res.declarations) {
        const key = canonicalVnaccsDeclarationKey(incoming.declarationNo);
        const existing = byNo.get(key);
        if (existing) {
          if (
            existing.declarationNo !== incoming.declarationNo ||
            existing.clearanceDate !== incoming.clearanceDate ||
            existing.direction !== incoming.direction ||
            existing.cifVnd !== incoming.cifVnd ||
            existing.importVatVnd !== incoming.importVatVnd ||
            existing.importDutyVnd !== incoming.importDutyVnd ||
            existing.sctVnd !== incoming.sctVnd ||
            existing.envTaxVnd !== incoming.envTaxVnd
          ) {
            setUploadError(t('errors.conflictingDuplicate', { declNo: incoming.declarationNo }));
            return;
          }
          continue;
        }
        if (byNo.size >= 500) {
          setUploadError(t('errors.tooManyDeclarations'));
          return;
        }
        byNo.set(key, incoming);
      }
      const merged = [...byNo.values()];
      declarationsRef.current = merged;
      setDeclarations(merged);
      setUploadError(null);
      setParseWarnings((prev) => [...prev, ...res.warnings].slice(0, 50));
      setParseSkipped((prev) => prev + res.skippedOutOfPeriodCount);
      invalidatePreview();
    },
    onError: (err) => {
      if (err instanceof Error && err.message === 'SCOPE_CHANGED') return;
      setUploadError(errorMessage(err));
    },
  });

  const effectiveCt23aOverride = useMemo(() => {
    if (overrides.ct23a === null || overrides.ct23a.trim() === '') return undefined;
    const raw = overrides.ct23a.trim();
    return WHOLE_DONG_RE.test(raw) ? BigInt(raw).toString() : undefined;
  }, [overrides.ct23a]);

  const effectiveCt24aOverride = useMemo(() => {
    if (overrides.ct24a === null || overrides.ct24a.trim() === '') return undefined;
    const raw = overrides.ct24a.trim();
    return WHOLE_DONG_RE.test(raw) ? BigInt(raw).toString() : undefined;
  }, [overrides.ct24a]);

  const reconcileMutation = useMutation({
    mutationFn: async () => {
      const capturedScopeKey = scopeKey;
      const seq = scopeSeqRef.current;
      const snapDecls = compactDecls(declarations);
      const snapGnts = [...gntReceipts];
      const res = await clientForOrg(slug).financeCustoms.reconcile({
        period,
        ...(legalEntityId ? { legalEntityId } : {}),
        declarations: snapDecls,
        ...(snapGnts.length > 0 ? { gntReceipts: snapGnts } : {}),
        ...(effectiveCt23aOverride !== undefined ? { htkkCt23a: effectiveCt23aOverride } : {}),
        ...(effectiveCt24aOverride !== undefined ? { htkkCt24a: effectiveCt24aOverride } : {}),
      });
      return { capturedScopeKey, seq, res, snapDecls, snapGnts };
    },
    onSuccess: ({ capturedScopeKey, seq, res, snapDecls, snapGnts }) => {
      if (scopeSeqRef.current !== seq || activeScopeKeyRef.current !== capturedScopeKey) return;
      setStaged([]);
      setReconciledSnapshot({ scopeKey: capturedScopeKey, result: res, declarations: snapDecls, gntReceipts: snapGnts });
    },
  });

  const stageMutation = useMutation({
    mutationFn: async (vars: { draftKind: CustomsDraftKind; entryDate: string }) => {
      if (!reconciledSnapshot || reconciledSnapshot.scopeKey !== scopeKey) {
        throw new Error('PREVIEW_STALE');
      }
      const capturedScopeKey = scopeKey;
      const seq = scopeSeqRef.current;
      const res = await clientForOrg(slug).financeCustoms.stageProposal({
        period,
        ...(legalEntityId ? { legalEntityId } : {}),
        draftKind: vars.draftKind,
        entryDate: vars.entryDate,
        declarations: compactDecls(reconciledSnapshot.declarations),
        ...(reconciledSnapshot.gntReceipts.length > 0 ? { gntReceipts: [...reconciledSnapshot.gntReceipts] } : {}),
      });
      return { capturedScopeKey, seq, res };
    },
    onSuccess: ({ capturedScopeKey, seq, res }) => {
      if (scopeSeqRef.current !== seq || activeScopeKeyRef.current !== capturedScopeKey) return;
      setStaged((prev) => [res, ...prev.filter((item) => item.proposalId !== res.proposalId)]);
    },
  });

  const exportXmlMutation = useMutation({
    mutationFn: async (): Promise<{ capturedScopeKey: string; seq: number; res: CustomsXmlPreviewOut }> => {
      const capturedScopeKey = scopeKey;
      const seq = scopeSeqRef.current;
      const res = await clientForOrg(slug).financeCustoms.xmlPreview({
        period,
        ...(legalEntityId ? { legalEntityId } : {}),
        declarations: compactDecls(declarations),
        ...(gntReceipts.length > 0 ? { gntReceipts: [...gntReceipts] } : {}),
        ...(effectiveCt23aOverride !== undefined ? { importedGoodsValue: effectiveCt23aOverride } : {}),
        ...(effectiveCt24aOverride !== undefined ? { importedGoodsVat: effectiveCt24aOverride } : {}),
        ...(customsMode !== null ? { customsMode } : {}),
        ...(carriedForward !== undefined && carriedForward !== null ? { carriedForward } : {}),
        ...(deductChoice === 'suggested' ? { deductSuggested: true } : deductChoice === 'all' ? { deductInput: true } : {}),
      });
      return { capturedScopeKey, seq, res };
    },
    onSuccess: ({ capturedScopeKey, seq, res }) => {
      if (scopeSeqRef.current !== seq || activeScopeKeyRef.current !== capturedScopeKey) return;
      triggerXmlDownload(res.filename, res.xml);
      setXmlStatus(t('indicators.exportXmlDone', { ct23a: f.money(res.ct23a, 'VND'), ct24a: f.money(res.ct24a, 'VND') }));
    },
  });

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !slug) return;
    parseSeqRef.current += 1;
    parseMutation.mutate({ file, capturedScopeKey: scopeKey, seq: parseSeqRef.current, orgSlug: slug });
  };

  const handleAddGnt = (event: React.FormEvent) => {
    event.preventDefault();
    if (!ready || !orgId) return;
    const cleanedNo = gntNo.trim();
    const cleanedAmount = gntAmount.trim();
    if (!cleanedNo) {
      setGntError(t('gnt.errors.receiptNoRequired'));
      return;
    }
    if (!WHOLE_DONG_RE.test(cleanedAmount)) {
      setGntError(t('gnt.errors.amountInvalid'));
      return;
    }
    const normalizedAmount = BigInt(cleanedAmount).toString();
    if (normalizedAmount === '0') {
      setGntError(t('gnt.errors.amountInvalid'));
      return;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(gntDate)) {
      setGntError(t('gnt.errors.dateInvalid'));
      return;
    }
    setGntError(null);
    const id = `gnt_${Date.now()}_${gntReceipts.length + 1}`;
    const subcode = gntSubcode.trim();
    setGntReceipts((prev) => [
      ...prev,
      {
        id,
        orgId,
        ...(legalEntityId ? { legalEntityId } : {}),
        period,
        receiptNo: cleanedNo,
        paymentDate: gntDate,
        taxType: subcode === '1001' ? 'PIT' : subcode === '1052' ? 'CIT' : 'VAT',
        budgetSubCode: subcode,
        amount: normalizedAmount,
      },
    ]);
    setGntNo('');
    setGntAmount('');
    invalidatePreview();
  };

  const reconciled = reconciledSnapshot?.scopeKey === scopeKey ? reconciledSnapshot.result : null;

  const ct23aValue =
    overrides.ct23a !== null ? overrides.ct23a : (reconciled?.vat01GtgtSummary.ct23aComputed ?? '');
  const ct24aValue =
    overrides.ct24a !== null ? overrides.ct24a : (reconciled?.vat01GtgtSummary.ct24aComputed ?? '');

  const ct23aSource =
    overrides.ct23a !== null && overrides.ct23a.trim() !== ''
      ? 'edited'
      : reconciled?.hasData && reconciled.sourcesPresent.declarations
        ? 'customs'
        : 'none';
  const ct24aSource =
    overrides.ct24a !== null && overrides.ct24a.trim() !== ''
      ? 'edited'
      : reconciled?.hasData && reconciled.sourcesPresent.declarations
        ? 'customs'
        : 'none';

  const ct23aInvalid = overrides.ct23a !== null && overrides.ct23a.trim() !== '' && !WHOLE_DONG_RE.test(overrides.ct23a.trim());
  const ct24aInvalid = overrides.ct24a !== null && overrides.ct24a.trim() !== '' && !WHOLE_DONG_RE.test(overrides.ct24a.trim());

  return (
    <div className="space-y-6" data-testid="customs-reconcile-panel">
      <Card className="p-4 sm:p-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 space-y-1">
            <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
            <p className="text-sm text-muted-foreground break-words">{t('subtitle')}</p>
            <p className="text-xs text-subtle-foreground break-words">{t('securityNote')}</p>
          </div>
          <Badge variant="outline" className="self-start whitespace-nowrap">
            {t('periodBadge', { period })}
          </Badge>
        </div>

        <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end">
          <div className="min-w-0 flex-1 space-y-1.5">
            <Label htmlFor={fileInputId} className="text-xs font-medium text-foreground">
              {t('uploadLabel')}
            </Label>
            <Input
              ref={fileInputRef}
              id={fileInputId}
              type="file"
              accept=".xml,.xlsx,.csv"
              disabled={!ready || parseMutation.isPending}
              onChange={handleFileChange}
              className="min-h-11 file:mr-3 file:min-h-8 file:rounded file:border-0 file:bg-muted file:px-3 file:text-xs file:font-medium"
              data-testid="customs-file-input"
            />
          </div>
          <div className="w-full space-y-1.5 sm:w-48">
            <Label htmlFor={`${fileInputId}-policy`} className="text-xs font-medium text-foreground">
              {t('outOfPeriodLabel')}
            </Label>
            <NativeSelect
              id={`${fileInputId}-policy`}
              className="min-h-11 w-full"
              value={outOfPeriodPolicy}
              onChange={(e) => {
                setOutOfPeriodPolicy(e.target.value as 'reject' | 'skip');
                invalidatePreview();
              }}
              data-testid="customs-out-of-period-policy"
            >
              <NativeSelectOption value="reject">{t('outOfPeriodReject')}</NativeSelectOption>
              <NativeSelectOption value="skip">{t('outOfPeriodSkip')}</NativeSelectOption>
            </NativeSelect>
          </div>
          <div className="w-full space-y-1.5 sm:w-44">
            <Label htmlFor={`${fileInputId}-locale`} className="text-xs font-medium text-foreground">
              {t('numberLocaleLabel')}
            </Label>
            <NativeSelect
              id={`${fileInputId}-locale`}
              className="min-h-11 w-full"
              value={numberLocale}
              onChange={(e) => setNumberLocale(e.target.value as 'auto' | 'vi' | 'en')}
              data-testid="customs-number-locale"
            >
              <NativeSelectOption value="auto">{t('numberLocaleAuto')}</NativeSelectOption>
              <NativeSelectOption value="vi">{t('numberLocaleVi')}</NativeSelectOption>
              <NativeSelectOption value="en">{t('numberLocaleEn')}</NativeSelectOption>
            </NativeSelect>
          </div>
          <Button
            type="button"
            variant="default"
            className="min-h-11 w-full sm:w-auto"
            disabled={!ready || !orgId || ct23aInvalid || ct24aInvalid || reconcileMutation.isPending}
            loading={reconcileMutation.isPending}
            onClick={() => reconcileMutation.mutate()}
            data-testid="customs-reconcile-btn"
          >
            {t('reconcileBtn')}
          </Button>
        </div>

        {parseMutation.isPending && (
          <p className="mt-2 text-xs text-muted-foreground" role="status" aria-live="polite">
            {t('parsing')}
          </p>
        )}
        {parseSkipped > 0 && (
          <p className="mt-2 text-xs text-warning" role="status">
            {t('skippedOutOfPeriod', { count: parseSkipped })}
          </p>
        )}
        {uploadError && (
          <div className="mt-2" data-testid="customs-upload-error">
            <ErrorText>{uploadError}</ErrorText>
          </div>
        )}
        {parseWarnings.length > 0 && (
          <Alert className="mt-3" data-testid="customs-parse-warnings">
            <AlertDescription>
              <p className="font-medium">{t('warningsTitle', { count: parseWarnings.length })}</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs">
                {parseWarnings.slice(0, 8).map((w, idx) => (
                  <li key={`${idx}:${w.slice(0, 24)}`} className="break-words">
                    {w}
                  </li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}
      </Card>

      <Card className="p-4 sm:p-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-foreground">
            {t('declarationsTitle', { count: String(declarations.length) })}
          </h3>
          {declarations.length > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11"
              onClick={() => {
                parseSeqRef.current += 1;
                declarationsRef.current = [];
                setDeclarations([]);
                setUploadError(null);
                setParseWarnings([]);
                setParseSkipped(0);
                invalidatePreview();
              }}
              data-testid="customs-clear-btn"
            >
              {t('clearBtn')}
            </Button>
          )}
        </div>
        {declarations.length === 0 ? (
          <Empty title={t('emptyDeclarationsTitle')} hint={t('emptyDeclarationsHint')} />
        ) : (
          <div className="overflow-x-auto">
            <DataTable
              numeric={[3, 4, 5, 6]}
              head={[
                t('cols.declNo'),
                t('cols.direction'),
                t('cols.clearanceDate'),
                t('cols.cifVnd'),
                t('cols.importDuty'),
                t('cols.importVat'),
                t('cols.totalTaxes'),
              ]}
            >
              {declarations.map((decl) => (
                <TableRow key={decl.id}>
                  <TableCell className="font-mono text-xs whitespace-nowrap">{decl.declarationNo}</TableCell>
                  <TableCell>
                    <Badge variant={decl.direction === 'import' ? 'default' : 'outline'}>
                      {decl.direction === 'import' ? t('directionImport') : t('directionExport')}
                    </Badge>
                  </TableCell>
                  <TableCell className="whitespace-nowrap">{f.date(decl.clearanceDate)}</TableCell>
                  <TableCell className={NUM}>{f.money(decl.cifVnd, 'VND')}</TableCell>
                  <TableCell className={NUM}>{f.money(decl.importDutyVnd, 'VND')}</TableCell>
                  <TableCell className={NUM}>{f.money(decl.importVatVnd, 'VND')}</TableCell>
                  <TableCell className={NUM}>{f.money(decl.totalTaxesVnd, 'VND')}</TableCell>
                </TableRow>
              ))}
            </DataTable>
          </div>
        )}
      </Card>

      <Card className="p-4 sm:p-5">
        <div className="mb-3 space-y-1">
          <h3 className="text-sm font-semibold text-foreground">
            {t('gnt.title', { count: String(gntReceipts.length) })}
          </h3>
          <p className="text-xs text-muted-foreground break-words">{t('gnt.subtitle')}</p>
        </div>
        <form onSubmit={handleAddGnt} className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <div className="space-y-1">
            <Label htmlFor={gntNoId} className="text-xs">{t('gnt.receiptNo')}</Label>
            <Input
              id={gntNoId}
              className="min-h-11"
              value={gntNo}
              onChange={(e) => setGntNo(e.target.value)}
              placeholder="GNT-001"
              data-testid="customs-gnt-no"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={gntDateId} className="text-xs">{t('gnt.paymentDate')}</Label>
            <Input
              id={gntDateId}
              type="date"
              className="min-h-11"
              value={gntDate}
              onChange={(e) => setGntDate(e.target.value)}
              data-testid="customs-gnt-date"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={gntSubcodeId} className="text-xs">{t('gnt.subcode')}</Label>
            <NativeSelect
              id={gntSubcodeId}
              className="min-h-11 w-full"
              value={gntSubcode}
              onChange={(e) => setGntSubcode(e.target.value)}
              data-testid="customs-gnt-subcode"
            >
              <NativeSelectOption value="1702">{t('gnt.subcode1702')}</NativeSelectOption>
              <NativeSelectOption value="1901">{t('gnt.subcode1901')}</NativeSelectOption>
              <NativeSelectOption value="1751">{t('gnt.subcode1751')}</NativeSelectOption>
              <NativeSelectOption value="2021">{t('gnt.subcode2021')}</NativeSelectOption>
              <NativeSelectOption value="1701">{t('gnt.subcode1701Domestic')}</NativeSelectOption>
            </NativeSelect>
          </div>
          <div className="space-y-1">
            <Label htmlFor={gntAmountId} className="text-xs">{t('gnt.amount')}</Label>
            <Input
              id={gntAmountId}
              inputMode="numeric"
              className="min-h-11 font-mono"
              value={gntAmount}
              onChange={(e) => setGntAmount(e.target.value)}
              placeholder="10000000"
              data-testid="customs-gnt-amount"
            />
          </div>
          <div className="flex items-end">
            <Button
              type="submit"
              variant="outline"
              className="min-h-11 w-full"
              disabled={!ready || !orgId}
              data-testid="customs-gnt-add-btn"
            >
              {t('gnt.addBtn')}
            </Button>
          </div>
        </form>
        {gntError && <div className="mt-2"><ErrorText>{gntError}</ErrorText></div>}
        {gntReceipts.length > 0 && (
          <div className="mt-3 overflow-x-auto">
            <DataTable
              numeric={[3]}
              head={[t('gnt.receiptNo'), t('gnt.paymentDate'), t('gnt.subcode'), t('gnt.amount'), '']}
            >
              {gntReceipts.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="font-mono text-xs whitespace-nowrap">{r.receiptNo}</TableCell>
                  <TableCell className="whitespace-nowrap">{f.date(r.paymentDate)}</TableCell>
                  <TableCell className="font-mono text-xs">{r.budgetSubCode ?? '-'}</TableCell>
                  <TableCell className={NUM}>{f.money(r.amount, 'VND')}</TableCell>
                  <TableCell className="text-right">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="min-h-11"
                      onClick={() => {
                        setGntReceipts((prev) => prev.filter((item) => item.id !== r.id));
                        invalidatePreview();
                      }}
                    >
                      {t('gnt.removeBtn')}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </DataTable>
          </div>
        )}
      </Card>

      <Card className="p-4 sm:p-5" data-testid="customs-indicators-card">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-foreground">{t('indicators.title')}</h3>
            <p className="text-xs text-muted-foreground break-words">{t('indicators.subtitle')}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <NativeSelect
              aria-label={t('indicators.customsModeLabel')}
              className="min-h-11 w-56"
              value={customsMode ?? ''}
              onChange={(e) => setCustomsMode(e.target.value === 'add' || e.target.value === 'included' ? e.target.value : null)}
              data-testid="customs-mode-select"
            >
              <NativeSelectOption value="">{t('indicators.customsModeAuto')}</NativeSelectOption>
              <NativeSelectOption value="add">{t('indicators.customsModeAdd')}</NativeSelectOption>
              <NativeSelectOption value="included">{t('indicators.customsModeIncluded')}</NativeSelectOption>
            </NativeSelect>
            {(overrides.ct23a !== null || overrides.ct24a !== null) && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="min-h-11"
                onClick={() => {
                  setOverrides({ ct23a: null, ct24a: null });
                  invalidatePreview();
                }}
                data-testid="customs-reset-overrides-btn"
              >
                {t('indicators.resetBtn')}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11"
              disabled={!ready || !orgId || ct23aInvalid || ct24aInvalid || carriedForward === null || exportXmlMutation.isPending}
              loading={exportXmlMutation.isPending}
              onClick={() => exportXmlMutation.mutate()}
              data-testid="customs-export-xml-btn"
            >
              {t('indicators.exportXmlBtn')}
            </Button>
          </div>
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label htmlFor={ct23aInputId} className="text-xs font-medium">{t('indicators.ct23aLabel')}</Label>
              <Badge variant={ct23aSource === 'edited' ? 'secondary' : 'outline'} data-testid="customs-23a-source">
                {t(`indicators.source.${ct23aSource}`)}
              </Badge>
            </div>
            <Input
              id={ct23aInputId}
              inputMode="numeric"
              className={cn('min-h-11 font-mono', ct23aInvalid && 'border-destructive')}
              value={ct23aValue}
              placeholder="0"
              onChange={(e) => {
                setOverrides((prev) => ({ ...prev, ct23a: e.target.value }));
                invalidatePreview();
              }}
              data-testid="customs-ct23a-input"
            />
            {ct23aInvalid && <p className="text-xs text-destructive">{t('indicators.invalidWholeDong')}</p>}
          </div>
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Label htmlFor={ct24aInputId} className="text-xs font-medium">{t('indicators.ct24aLabel')}</Label>
              <Badge variant={ct24aSource === 'edited' ? 'secondary' : 'outline'} data-testid="customs-24a-source">
                {t(`indicators.source.${ct24aSource}`)}
              </Badge>
            </div>
            <Input
              id={ct24aInputId}
              inputMode="numeric"
              className={cn('min-h-11 font-mono', ct24aInvalid && 'border-destructive')}
              value={ct24aValue}
              placeholder="0"
              onChange={(e) => {
                setOverrides((prev) => ({ ...prev, ct24a: e.target.value }));
                invalidatePreview();
              }}
              data-testid="customs-ct24a-input"
            />
            {ct24aInvalid && <p className="text-xs text-destructive">{t('indicators.invalidWholeDong')}</p>}
            {reconciled?.hasData && (
              <p className="text-xs text-subtle-foreground break-words">
                {t(`indicators.basis.${reconciled.vat01GtgtSummary.ct24aBasis}`)}
              </p>
            )}
          </div>
        </div>
        {xmlStatus && (
          <p className="mt-2 text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="customs-xml-status">
            {xmlStatus}
          </p>
        )}
        {exportXmlMutation.error && (
          <div className="mt-2"><ErrorText>{errorMessage(exportXmlMutation.error)}</ErrorText></div>
        )}
      </Card>

      {reconcileMutation.error && (
        <div data-testid="customs-reconcile-error">
          <ErrorText>{errorMessage(reconcileMutation.error)}</ErrorText>
        </div>
      )}

      {reconciled && (
        <Card className="p-4 sm:p-5" data-testid="customs-tieout-card">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-0.5">
              <h3 className="text-sm font-semibold text-foreground">{t('tieout.title')}</h3>
              {reconciled.totals.excludedDomesticGntCount > 0 && (
                <p className="text-xs text-muted-foreground">
                  {t('tieout.excludedDomestic', { count: String(reconciled.totals.excludedDomesticGntCount) })}
                </p>
              )}
              {reconciled.totals.excludedExportCount > 0 && (
                <p className="text-xs text-muted-foreground">
                  {t('tieout.excludedExports', { count: String(reconciled.totals.excludedExportCount) })}
                </p>
              )}
            </div>
            <Badge variant={statusBadgeVariant(reconciled.status)} data-testid="customs-tieout-status">
              {t(`tieout.status.${reconciled.status}`)}
            </Badge>
          </div>

          {!reconciled.hasData || reconciled.status === 'no_data' ? (
            <Empty title={t('tieout.noDataTitle')} hint={t('tieout.noDataHint')} />
          ) : (
            <div className="space-y-4">
              <div className="overflow-x-auto">
                <DataTable
                  numeric={[2, 3, 4]}
                  head={[
                    t('tieout.cols.account'),
                    t('tieout.cols.check'),
                    t('tieout.cols.expected'),
                    t('tieout.cols.actual'),
                    t('tieout.cols.diff'),
                    t('tieout.cols.status'),
                  ]}
                >
                  {reconciled.rows.map((row) => (
                    <TableRow key={row.key}>
                      <TableCell className="font-mono text-xs whitespace-nowrap">{row.accountCode}</TableCell>
                      <TableCell className="min-w-[180px] text-xs">{locale === 'en' ? row.labelEn : row.labelVi}</TableCell>
                      <TableCell className={NUM}>{row.expectedAmount !== undefined ? f.money(row.expectedAmount, 'VND') : '-'}</TableCell>
                      <TableCell className={NUM}>{row.actualAmount !== undefined ? f.money(row.actualAmount, 'VND') : '-'}</TableCell>
                      <TableCell className={NUM}>{row.differenceAmount !== undefined ? f.money(row.differenceAmount, 'VND') : '-'}</TableCell>
                      <TableCell>
                        <Badge variant={rowBadgeVariant(row.status)}>
                          {t(`tieout.rowStatus.${row.status}`)}
                        </Badge>
                      </TableCell>
                    </TableRow>
                  ))}
                </DataTable>
              </div>

              {reconciled.findings.length > 0 && (
                <div className="space-y-2 border-t border-border pt-4" data-testid="customs-findings-section">
                  <h4 className="text-sm font-semibold text-foreground">
                    {t('tieout.findingsTitle', { count: String(reconciled.findings.length) })}
                  </h4>
                  <ul className="space-y-2">
                    {reconciled.findings.map((finding) => (
                      <li
                        key={finding.id}
                        className="rounded-lg border border-border p-3 text-xs"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant={finding.severity === 'high' ? 'destructive' : 'secondary'}>
                            {finding.severity}
                          </Badge>
                          <span className="font-medium text-foreground">
                            {locale === 'en' ? finding.titleEn : finding.titleVi}
                          </span>
                        </div>
                        <p className="mt-1 text-muted-foreground break-words">
                          {locale === 'en' ? finding.descriptionEn : finding.descriptionVi}
                        </p>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {reconciled.draftVouchers.length > 0 && (
                <div className="space-y-3 border-t border-border pt-4" data-testid="customs-drafts-section">
                  <div>
                    <h4 className="text-sm font-semibold text-foreground">{t('drafts.title')}</h4>
                    <p className="text-xs text-muted-foreground break-words">{t('drafts.subtitle')}</p>
                  </div>
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3">
                    {reconciled.draftVouchers.map((draft) => {
                      const alreadyStaged = staged.find((s) => s.draftKind === draft.kind && s.entryDate === draft.date);
                      return (
                        <div
                          key={`${draft.kind}:${draft.date}`}
                          className="flex flex-col justify-between gap-3 rounded-lg border border-border p-3"
                        >
                          <div className="space-y-1">
                            <p className="text-xs font-semibold text-foreground">{t(`drafts.kinds.${draft.kind}`)}</p>
                            <p className="text-xs text-muted-foreground">{f.date(draft.date)}</p>
                            <p className="font-mono text-sm font-medium text-foreground">{f.money(draft.total, 'VND')}</p>
                            <ul className="space-y-0.5 text-xs text-muted-foreground">
                              {draft.lines.map((line, idx) => (
                                <li key={`${draft.kind}:${draft.date}:${idx}`} className="font-mono">
                                  {line.debit !== '0'
                                    ? `${t('drafts.debitShort')} ${line.account}: ${f.money(line.debit, 'VND')}`
                                    : `${t('drafts.creditShort')} ${line.account}: ${f.money(line.credit, 'VND')}`}
                                </li>
                              ))}
                            </ul>
                          </div>
                          {alreadyStaged ? (
                            <Badge variant="secondary" className="self-start">
                              {t('drafts.stagedBadge')}
                            </Badge>
                          ) : (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="min-h-11 w-full"
                              disabled={!canStage || !reconciledSnapshot || reconciledSnapshot.declarations.length === 0 || stageMutation.isPending}
                              loading={
                                stageMutation.isPending &&
                                stageMutation.variables?.draftKind === draft.kind &&
                                stageMutation.variables?.entryDate === draft.date
                              }
                              onClick={() => stageMutation.mutate({ draftKind: draft.kind, entryDate: draft.date })}
                              data-testid={`customs-stage-${draft.kind}`}
                            >
                              {t('drafts.stageBtn')}
                            </Button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                  {stageMutation.error && <ErrorText>{errorMessage(stageMutation.error)}</ErrorText>}
                </div>
              )}
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
