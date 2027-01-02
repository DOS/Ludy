// Bank statements (issue #326): import a bank's Excel or CSV export into one bank account's statement lines, checked
// line by line before anything is stored (new, already there, needs a look, unreadable), then read the account's lines
// per month. Each line shows its voucher (stage 2a): none yet, a báo Có or báo Nợ waiting for approval, or the posted
// one; "Enter voucher" opens the voucher form prefilled from the line, with the party Ludy suggests.
import { useMutation, useQueries, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  ACCOUNTING_STANDARD_META,
  isGlobalPack,
  isInternationalRegime,
  vietnamToday,
  type BankAccountBalanceCheck,
  type BankCashTransferCandidate,
  type BankFeeSettlementCandidate,
  type BankImportPreview,
  type BankImportResult,
  type BankInternalTransferCandidate,
  type BankLine,
  type BankLineStatus,
  type BankLineVoucher,
  type BankRowError,
  type BankSignDepositCandidate,
  type BankStatementParsePdfResult,
  type DocumentRequestByBankLineRow,
  type InternationalAccountingRegime,
  type PdfBankCodeContract,
  type SkippedStatementRow,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Card, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { CollapsibleAlertBar } from '@ludy/ui/components/collapsible-alert-bar';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Stepper, type StepperStep } from '@ludy/ui/components/stepper';
import { StickyActionBar } from '@ludy/ui/components/sticky-action-bar';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { BankFeeSettlementBanner, BankFeeSettlementDialog, formatInvoiceRef } from '../components/bank-fee-settlement-dialog.tsx';
import { BankInternalTransferLine } from '../components/bank-internal-transfer-line.tsx';
import { BankMatchGroups } from '../components/bank-match-groups.tsx';
import { BankMultiMatchPanel } from '../components/bank-multi-match-panel.tsx';
import { BankPayrollLine } from '../components/bank-payroll-line.tsx';
import { BankSignDepositLine } from '../components/bank-sign-deposit-line.tsx';
import { BankSupplierLine } from '../components/bank-supplier-line.tsx';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { BANK_SHORTCUT_ENTRIES, ShortcutLegendDialog } from '../components/finance/spot-check-dialog.tsx';
import { useKeyboardBatchGrid } from '../components/finance/use-keyboard-batch-grid.ts';
import { ConfidenceReasonChips, ConfidenceTierBadge } from '../components/proposal-badges.tsx';
import { SkippedStatementRowsAlert } from '../components/skipped-statement-rows-alert.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { DateInput } from '../components/date-input.tsx';
import { CardSkeleton, DataTable, Empty, ErrorText, LoadError, Notice, PageCanvas, PageHeader, Spinner, TableSkeleton } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient, uploadFiles } from '../lib/api.ts';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { isZeroAmount } from '../lib/decimal.ts';
import { bankLineConfidenceOf, filterBankLinesByConfidence, indexBankMatchConfidence } from '../lib/bank-confidence.ts';
import {
  BANK_STATEMENT_DIRECTION_FILTERS,
  BANK_STATEMENT_SEARCH_MAX_LENGTH,
  bankStatementCsvFilename,
  buildBankStatementCsv,
  downloadBankStatementCsv,
  filterBankStatementLines,
  summarizeBankStatementTotals,
  type BankStatementDirectionFilter,
} from '../lib/bank-statement-csv.ts';
import { scrollBehavior } from '../lib/media.ts';
import { canApproveProposals, countByConfidenceTier, type ConfidenceFilter } from '../lib/review.ts';
import { useScrollRoom } from '../lib/scroll-room.ts';
import { DocumentRequestDrawer } from '../components/document-request-drawer.tsx';
import { DocumentRequestListPanel } from '../components/document-request-list-panel.tsx';
import { copyText, documentRequestShareUrl } from '../lib/document-request-link.ts';
import { toast } from '../lib/toast.ts';
import { VoucherFormPanel } from './vouchers.tsx';
import {
  MAX_PDF_STATEMENT_BYTES,
  MAX_STATEMENT_BYTES,
  STATEMENT_COLUMNS,
  findColumns,
  headerLabels,
  isPdfStatementFile,
  lastFullMonth,
  readStatementFile,
  readStatementRows,
  resolveStatementBalanceVerification,
  type StatementColumn,
  type StatementMapping,
} from '../lib/bank-statement.ts';
import type { SheetRows } from '../lib/xlsx.ts';

const NUM = 'text-right tabular-nums';
// The preview lists this many rows; the counts cover them all.
const PREVIEW_ROWS = 300;
// Owners and admins see payroll and supplier payment matches on the first open money-out lines of the month (#8170).
const PAYROLL_LINES_MAX = 50;
// Members see eSign VietQR deposit matches on the first open money-in lines of the month (#4723).
const SIGN_DEPOSIT_LINES_MAX = 50;
// Members see internal transfer pair matches and cash deposit/withdrawal hints on the first open lines (#6764).
const INTERNAL_TRANSFER_LINES_MAX = 50;
// Longer staleTime for batched bank line match queries so tab switches and re-renders do not refetch immediately (#8170).
const BANK_MATCH_STALE_TIME_MS = 60_000;
const DOCUMENT_REQUEST_CHUNK_SIZE = 500;

type FileState =
  | { status: 'none' }
  | { status: 'reading' }
  | { status: 'reading_pdf'; name: string }
  | { status: 'read'; name: string; rows: SheetRows }
  | { status: 'read_pdf'; name: string; pdf: BankStatementParsePdfResult }
  | {
      status: 'problem';
      problem: 'too_large' | 'too_large_pdf' | 'unreadable' | 'pdf_unreadable' | 'no_columns' | 'too_many' | 'no_lines';
      message?: string;
    };

export interface BankPdfPreviewMeta {
  bankCode: PdfBankCodeContract;
  accountNumberMask: string | null;
  openingBalance: string | null;
  closingBalance: string | null;
  balanceVerified: boolean;
  balanceMismatchCount: number;
  warnings: readonly string[];
}

const STATUS_VARIANT: Record<BankLineStatus, 'success' | 'secondary' | 'warning'> = { new: 'success', duplicate: 'secondary', ambiguous: 'warning', conflict: 'warning' };

export function StatementImportPreview({
  data,
  importing,
  onImport,
  skippedRows = [],
  skippedRowCount = 0,
  pdfMeta = null,
}: {
  data: BankImportPreview;
  importing: boolean;
  onImport: () => void;
  skippedRows?: readonly SkippedStatementRow[];
  skippedRowCount?: number;
  pdfMeta?: BankPdfPreviewMeta | null;
}) {
  const t = useTranslations('bank');
  const f = useFormat();
  const importBarRef = useRef<HTMLDivElement>(null);
  useScrollRoom(importBarRef, 'bottom');
  const toStore = data.counts.new + data.counts.ambiguous + data.counts.conflict;
  const feedSkipped = data.feed?.leftOut ?? 0;
  // Every conflict row is listed (#2191), whatever the cap: an import stores them all, so none may go unseen. The other
  // rows fill what is left of the cap, in the file's order.
  const shownRows = [...data.rows.filter((r) => r.status === 'conflict'), ...data.rows.filter((r) => r.status !== 'conflict')].slice(0, Math.max(PREVIEW_ROWS, data.counts.conflict));
  const range = { from: data.from ? f.date(data.from) : '', to: data.to ? f.date(data.to) : '' };
  const verification = resolveStatementBalanceVerification({
    balanceRowCount: data.rows.filter((r) => r.balance !== null).length,
    breakCount: data.breaks.length,
    pdfBalanceVerified: pdfMeta?.balanceVerified,
    pdfBalanceMismatchCount: pdfMeta?.balanceMismatchCount,
  });
  const showVerificationBar = pdfMeta !== null || verification.status !== 'unknown';
  return (
    <div className="space-y-3">
      {showVerificationBar && (
        <div
          className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs"
          role={verification.status === 'mismatch' ? 'alert' : 'status'}
          data-testid="bank-import-verification-bar"
        >
          {pdfMeta && (
            <Badge variant="outline" className="h-auto max-w-full whitespace-normal text-left leading-snug" data-testid="bank-detected-badge">
              {t('pdfBankDetected', { bank: t(`pdfBankNames.${pdfMeta.bankCode}`) })}
            </Badge>
          )}
          {pdfMeta?.accountNumberMask && (
            <Badge variant="secondary" className="h-auto max-w-full font-mono whitespace-normal text-left leading-snug" data-testid="bank-pdf-account-mask">
              {t('pdfAccountMask', { mask: pdfMeta.accountNumberMask })}
            </Badge>
          )}
          {verification.status === 'verified' && (
            <Badge variant="success" className="h-auto max-w-full whitespace-normal text-left leading-snug" data-testid="bank-balance-verification-badge">
              {t('balanceVerifiedBadge')}
            </Badge>
          )}
          {verification.status === 'mismatch' && (
            <Badge variant="warning" className="h-auto max-w-full whitespace-normal text-left leading-snug" data-testid="bank-balance-verification-badge">
              {t('balanceMismatchBadge')}
            </Badge>
          )}
          {pdfMeta?.openingBalance && (
            <span className="text-muted-foreground tabular-nums" data-testid="bank-pdf-opening-balance">
              {t('pdfOpeningBalance', { amount: f.money(pdfMeta.openingBalance) })}
            </span>
          )}
          {pdfMeta?.closingBalance && (
            <span className="text-muted-foreground tabular-nums" data-testid="bank-pdf-closing-balance">
              {t('pdfClosingBalance', { amount: f.money(pdfMeta.closingBalance) })}
            </span>
          )}
        </div>
      )}
      {verification.status === 'mismatch' && pdfMeta && data.breaks.length === 0 && (
        <Alert className="border-warning/30 bg-warning/10 text-warning" role="alert" data-testid="bank-balance-mismatch-alert">
          <AlertDescription className="text-warning">
            {t('balanceMismatchDetail', { count: verification.mismatchCount })}
          </AlertDescription>
        </Alert>
      )}
      {pdfMeta && pdfMeta.warnings.length > 0 && (
        <CollapsibleAlertBar
          tone="warning"
          count={pdfMeta.warnings.length}
          title={t('pdfWarningsTitle')}
          defaultOpen
          role="note"
          data-testid="bank-pdf-warnings"
        >
          <ul className="list-disc space-y-1 pl-4">
            {pdfMeta.warnings.map((warning, index) => (
              <li key={`${index}:${warning}`}>{warning}</li>
            ))}
          </ul>
        </CollapsibleAlertBar>
      )}
      <p className="text-sm text-foreground">
        {feedSkipped > 0
          ? t('summaryWithFeed', { ...data.counts, duplicate: data.counts.duplicate - feedSkipped, feedSkipped, ...range })
          : t('summary', { ...data.counts, ...range })}
        {data.order === 'newest_first' && ` ${t('newestFirst')}`}
      </p>
      {data.counts.ambiguous > 0 && <Notice>{t('ambiguousNote')}</Notice>}
      {data.counts.conflict > 0 && (
        <CollapsibleAlertBar
          tone="warning"
          count={data.counts.conflict}
          title={t('status.conflict')}
          defaultOpen
          role="note"
          data-testid="bank-conflict-note"
        >
          <p>{t('conflictNote', { count: data.counts.conflict })}</p>
        </CollapsibleAlertBar>
      )}
      {data.feed && data.feed.leftOut > 0 && (
        <CollapsibleAlertBar
          tone="warning"
          count={data.feed.leftOut}
          title={t('feedSkippedTitle')}
          defaultOpen
          role="note"
          data-testid="bank-feed-skipped"
        >
          <p>{t('feedSkipped', { count: data.feed.leftOut, from: f.date(data.feed.from) })}</p>
        </CollapsibleAlertBar>
      )}
      {data.breaks.length > 0 && (
        <CollapsibleAlertBar
          tone="warning"
          count={data.breaks.length}
          title={t('breaksTitle')}
          defaultOpen
          role="note"
        >
          <p>{t('breaks', { count: data.breaks.length, date: f.date(data.breaks[0]?.date ?? ''), expected: f.money(data.breaks[0]?.expected ?? '0'), balance: f.money(data.breaks[0]?.balance ?? '0') })}</p>
        </CollapsibleAlertBar>
      )}
      <SkippedStatementRowsAlert rows={skippedRows} count={skippedRowCount} testId="bank-skipped-rows" />
      {/* Left as a table on a phone: the preview lists up to PREVIEW_ROWS rows, which as cards would be a very long scroll before the Import button (#6192). */}
      <div className="accounting-table-region">
      <DataTable numeric={[4, 5, 6]} head={[t('columns.row'), t('columns.date'), t('columns.reference'), t('columns.description'), t('columns.moneyIn'), t('columns.moneyOut'), t('columns.balance'), t('columns.status')]}>
        {shownRows.map((row) => {
          const out = row.amount?.startsWith('-') ?? false;
          return (
            <TableRow key={row.rowNo}>
              <TableCell data-label={t('columns.row')} className="text-muted-foreground tabular-nums">{row.rowNo}</TableCell>
              <TableCell data-label={t('columns.date')} className="tabular-nums">{row.date ? f.date(row.date) : ''}</TableCell>
              <TableCell data-label={t('columns.reference')} className="font-mono text-xs">{row.reference ?? ''}</TableCell>
              <TableCell className="text-foreground">{row.description}</TableCell>
              <TableCell data-label={t('columns.moneyIn')} className={NUM}>{row.amount && !out ? f.money(row.amount) : ''}</TableCell>
              <TableCell data-label={t('columns.moneyOut')} className={NUM}>{row.amount && out ? f.money(row.amount.slice(1)) : ''}</TableCell>
              <TableCell data-label={t('columns.balance')} className={NUM}>{row.balance ? f.money(row.balance) : ''}</TableCell>
              <TableCell>
                {row.status ? (
                  <>
                    <Badge variant={STATUS_VARIANT[row.status]} className="accounting-status-badge">{t(`status.${row.status}`)}</Badge>
                    {row.clash && <p className="mt-1 text-xs text-subtle-foreground">{t('clash', { date: f.date(row.clash.date), amount: f.money(row.clash.amount) })}</p>}
                  </>
                ) : (
                  <span className="text-destructive">{row.errors.map((e: BankRowError) => t(`errors.${e}`)).join(', ')}</span>
                )}
              </TableCell>
            </TableRow>
          );
        })}
      </DataTable>
      </div>
      {data.rows.length > shownRows.length && <p className="text-xs text-subtle-foreground">{t('moreRows', { count: data.rows.length - shownRows.length })}</p>}
      <StickyActionBar
        ref={importBarRef}
        placement="sticky"
        className="rounded-xl border"
        data-testid="bank-import-action-bar"
        status={!data.ok ? <span className="text-destructive">{t('fixRows')}</span> : t('importReady', { count: toStore })}
        actions={
          <Button loading={importing} size="lg" className="min-h-11 md:min-h-10" disabled={!data.ok || toStore === 0 || importing} onClick={onImport}>
            {t('import', { count: toStore })}
          </Button>
        }
      />
    </div>
  );
}

export function StatementImportedNotice({
  result,
  skippedRows = [],
  skippedRowCount = 0,
}: {
  result: BankImportResult;
  skippedRows?: readonly SkippedStatementRow[];
  skippedRowCount?: number;
}) {
  const t = useTranslations('bank');
  const f = useFormat();
  const stored = result.counts.new + result.counts.ambiguous + result.counts.conflict;
  const feedSkipped = result.feed?.leftOut ?? 0;
  const notice = (
    <Notice>
      {feedSkipped > 0 && result.feed
        ? t('importedWithFeed', {
            stored,
            duplicate: result.counts.duplicate - feedSkipped,
            feedSkipped,
            from: f.date(result.feed.from),
          })
        : t('imported', { ...result.counts, stored })}
    </Notice>
  );
  if (skippedRowCount === 0 && skippedRows.length === 0) return notice;
  return (
    <div className="space-y-3">
      {notice}
      <SkippedStatementRowsAlert rows={skippedRows} count={skippedRowCount} testId="bank-imported-skipped-rows" />
    </div>
  );
}

export function StatementImport({
  bankAccount,
  slug,
  isInternational = false,
  onImported,
}: {
  bankAccount: string;
  slug?: string;
  isInternational?: boolean | undefined;
  onImported: (result: BankImportResult, to: string | null) => void;
}) {
  const t = useTranslations('bank');
  const [file, setFile] = useState<FileState>({ status: 'none' });
  const [mapping, setMapping] = useState<StatementMapping | null>(null);
  // One key per checked file: a retry is the same import.
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const pick = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  const parsed = useMemo(
    () => (file.status === 'read' && mapping ? readStatementRows(file.rows, mapping) : null),
    [file, mapping],
  );
  const statement = file.status === 'read_pdf' ? file.pdf.rows : (parsed?.rows ?? null);
  const skippedRows = file.status === 'read' ? (parsed?.skipped ?? []) : [];
  const skippedRowCount = file.status === 'read' ? (parsed?.skippedCount ?? 0) : 0;
  const pdfMeta: BankPdfPreviewMeta | null = file.status === 'read_pdf' ? file.pdf : null;
  // The lines go to the books of the entity chosen in the shell (#1280).
  const entity = useChosenEntity();
  const activeFilename = (file.status === 'read' || file.status === 'read_pdf' ? file.name : '').slice(0, 200);
  const input =
    statement && statement.length > 0 && entity.ready
      ? { bankAccount, filename: activeFilename, rows: statement, legalEntityId: entity.legalEntityId }
      : null;
  const imported = useMutation(
    orpc.bank.import.mutationOptions({
      onSuccess: (result) => {
        void queryClient.invalidateQueries();
        onImported(result, preview.data?.to ?? null);
      },
    }),
  );
  const preview = useQuery({
    ...orpc.bank.preview.queryOptions({ input: input ?? { bankAccount, filename: '', rows: [{ rowNo: 1, date: '', description: '', moneyIn: '', moneyOut: '', balance: '', reference: '' }] } }),
    enabled: input !== null && !imported.data,
  });

  const choose = async (picked: File | undefined) => {
    const current = ++pick.current;
    imported.reset();
    setIdempotencyKey(crypto.randomUUID());
    setMapping(null);
    if (!picked) return setFile({ status: 'none' });
    if (isPdfStatementFile(picked)) {
      if (picked.size <= 0) return setFile({ status: 'problem', problem: 'no_lines' });
      if (picked.size > MAX_PDF_STATEMENT_BYTES) return setFile({ status: 'problem', problem: 'too_large_pdf' });
      setFile({ status: 'reading_pdf', name: picked.name });
      try {
        const uploaded = await uploadFiles([picked], 'document', slug);
        if (current !== pick.current) return;
        const stored = uploaded.files[0];
        if (!stored) throw new Error('upload_failed');
        const pdfResult = await client.bank.parsePdf({
          fileId: stored.fileId,
          ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
        });
        if (current !== pick.current) return;
        if (pdfResult.rows.length === 0) {
          setFile({ status: 'problem', problem: 'no_lines' });
          return;
        }
        setFile({ status: 'read_pdf', name: picked.name, pdf: pdfResult });
      } catch (err) {
        if (current === pick.current) {
          setFile({ status: 'problem', problem: 'pdf_unreadable', message: errorMessage(err) });
        }
      }
      return;
    }
    if (picked.size > MAX_STATEMENT_BYTES) return setFile({ status: 'problem', problem: 'too_large' });
    setFile({ status: 'reading' });
    try {
      const rows = await readStatementFile(new Uint8Array(await picked.arrayBuffer()), picked.name);
      if (current !== pick.current) return;
      const found = findColumns(rows);
      if (!found) return setFile({ status: 'problem', problem: 'no_columns' });
      const read = readStatementRows(rows, found);
      if (read === null) return setFile({ status: 'problem', problem: 'too_many' });
      if (read.rows.length === 0 && read.skippedCount === 0) return setFile({ status: 'problem', problem: 'no_lines' });
      setMapping(found);
      setFile({ status: 'read', name: picked.name, rows });
    } catch {
      if (current === pick.current) setFile({ status: 'problem', problem: 'unreadable' });
    }
  };

  const setColumn = (field: StatementColumn, value: string) => {
    if (!mapping) return;
    setMapping({ ...mapping, columns: { ...mapping.columns, [field]: value === '' ? null : Number(value) } });
    setIdempotencyKey(crypto.randomUUID());
  };

  const data = preview.data;

  return (
    <Card className="mb-6 block space-y-4 p-4" data-testid="bank-statement-import-card">
      <div>
        <h2 className="text-sm font-semibold text-foreground">{t('importTitle')}</h2>
        <p className="text-sm text-muted-foreground">{isInternational ? t('intl.importHint') : t('importHint')}</p>
      </div>
      {/* A file area like the Inbox's (#3602): the browser's own "Choose file" text is in the browser's language, so the input is hidden and this area, in the app's language, opens it or takes a dropped file. */}
      <div
        className={cn('flex flex-col items-center gap-2 rounded-xl border border-dashed px-4 py-6 text-center transition-colors', dragging ? 'border-ring bg-primary/10' : 'bg-card')}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          void choose(e.dataTransfer.files[0]);
        }}>
        <input
          ref={inputRef}
          type="file"
          hidden
          aria-label={t('file')}
          accept=".xlsx,.csv,.pdf,text/csv,application/pdf"
          data-testid="bank-statement-file-input"
          onChange={(e) => {
            void choose(e.target.files?.[0]);
            e.target.value = '';
          }}
        />
        <p className="text-sm text-foreground">{t('dropHere')}</p>
        <Button
          type="button"
          variant="outline"
          loading={file.status === 'reading' || file.status === 'reading_pdf'}
          className="h-auto min-h-11 max-w-full whitespace-normal py-2"
          onClick={() => inputRef.current?.click()}
          data-testid="bank-statement-pick-button"
        >
          {t('pickFile')}
        </Button>
        <p className="max-w-full break-words text-xs text-subtle-foreground" aria-live="polite" data-testid="bank-statement-file-hint">
          {file.status === 'read' || file.status === 'read_pdf'
            ? t('chosenFile', { name: file.name })
            : isInternational
              ? t('intl.fileFormats')
              : t('fileFormats')}
        </p>
      </div>
      {file.status === 'reading' && <Spinner />}
      {file.status === 'reading_pdf' && (
        <p className="text-xs text-muted-foreground" role="status" data-testid="bank-pdf-reading">
          {t('pdfReading')}
        </p>
      )}
      {file.status === 'problem' && <ErrorText>{file.message || t(`problems.${file.problem}`)}</ErrorText>}
      {((file.status === 'read' && mapping) || file.status === 'read_pdf') && (
        <div className="space-y-4">
          {file.status === 'read' && mapping && (
            <div className="flex flex-wrap gap-3">
              {STATEMENT_COLUMNS.map((field) => (
                <label key={field} className="text-xs">
                  <span className="text-subtle-foreground">{t(`columns.${field}`)}</span>
                  <NativeSelect aria-label={t(`columns.${field}`)} className="mt-1 w-44" value={mapping.columns[field] ?? ''} onChange={(e) => setColumn(field, e.target.value)}>
                    <NativeSelectOption value="">{t('noColumn')}</NativeSelectOption>
                    {headerLabels(file.rows, mapping.headerRow).map((h) => (
                      <NativeSelectOption key={h.col} value={h.col}>
                        {h.label}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </label>
              ))}
            </div>
          )}
          {statement && statement.length === 0 && (
            <>
              <Notice>{t('problems.no_lines')}</Notice>
              <SkippedStatementRowsAlert rows={skippedRows} count={skippedRowCount} testId="bank-skipped-rows" />
            </>
          )}
          {preview.isLoading && <Spinner />}
          {preview.error && <ErrorText>{errorMessage(preview.error)}</ErrorText>}
          {data && !imported.data && (
            <StatementImportPreview
              data={data}
              importing={imported.isPending}
              onImport={() => input && imported.mutate({ ...input, idempotencyKey })}
              skippedRows={skippedRows}
              skippedRowCount={skippedRowCount}
              pdfMeta={pdfMeta}
            />
          )}
          {imported.error && <ErrorText>{errorMessage(imported.error)}</ErrorText>}
          {imported.data && <StatementImportedNotice result={imported.data} skippedRows={skippedRows} skippedRowCount={skippedRowCount} />}
        </div>
      )}
    </Card>
  );
}

// The voucher form for one line, once Ludy has read what the line makes.
function LineVoucher({ slug, line, onClose }: { slug: string; line: BankLine; onClose: () => void }) {
  const t = useTranslations('vouchers');
  const made = useQuery(orpc.bank.lineVoucher.queryOptions({ input: { bankLineId: line.id } }));
  if (made.isLoading) return <CardSkeleton className="mb-6" />;
  if (made.error) return <LoadError error={made.error} refetch={made.refetch} isFetching={made.isFetching} />;
  if (!made.data) return null;
  if (!made.data.voucher) {
    return (
      <Alert className="mb-6">
        <AlertDescription>
          {t('form.noVoucher')}{' '}
          <Button type="button" variant="link" size="sm" className="h-auto p-0 text-link underline max-md:min-h-11" onClick={onClose}>
            {t('form.close')}
          </Button>
        </AlertDescription>
      </Alert>
    );
  }
  return <VoucherFormPanel slug={slug} onClose={onClose} fromLine={made.data} />;
}

// Link an open bank statement line to an already-posted unlinked bank voucher (#8168).
function LinkVoucherPanel({ line, onClose }: { line: BankLine; onClose: () => void }) {
  const t = useTranslations('bank');
  const f = useFormat();
  const list = useQuery(orpc.bank.linkableVouchers.queryOptions({ input: { bankLineId: line.id } }));
  const [linkingId, setLinkingId] = useState<string | null>(null);
  const [linkError, setLinkError] = useState<unknown>(null);

  async function doLink(voucherId: string) {
    setLinkingId(voucherId);
    setLinkError(null);
    try {
      await client.bank.linkVoucher({ bankLineId: line.id, voucherId });
      await queryClient.invalidateQueries();
      onClose();
    } catch (err) {
      setLinkError(err);
    } finally {
      setLinkingId(null);
    }
  }

  if (list.isLoading) return <CardSkeleton className="mb-6" />;
  if (list.isError) return <LoadError error={list.error} refetch={list.refetch} isFetching={list.isFetching} />;
  const vouchers = list.data?.vouchers ?? [];

  return (
    <Card className="mb-6 p-4 accounting-panel-reveal" data-testid="bank-link-voucher-panel">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-foreground">{t('linkPanel.title')}</h2>
          <p className="mt-0.5 text-xs text-subtle-foreground">
            {t('linkPanel.subtitle', { date: f.date(line.date), amount: f.money(line.amount.replace(/^-/, '')) })}
          </p>
        </div>
        <Button type="button" variant="ghost" size="sm" className="max-md:min-h-11 pointer-coarse:min-h-11" onClick={onClose}>
          {t('linkPanel.close')}
        </Button>
      </div>
      {linkError !== null && (
        <div className="mt-2">
          <ErrorText>{errorMessage(linkError)}</ErrorText>
        </div>
      )}
      {vouchers.length === 0 ? (
        <Alert className="mt-3">
          <AlertDescription>{t('linkPanel.empty')}</AlertDescription>
        </Alert>
      ) : (
        <ul className="mt-3 divide-y divide-border rounded-md border border-border">
          {vouchers.map((v) => (
            <li key={v.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-xs">
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono font-medium text-foreground">{v.code}</span>
                  <span className="text-muted-foreground tabular-nums">{f.date(v.date)}</span>
                  <Badge variant="outline">
                    {v.daysApart === 0 ? t('linkPanel.sameDay') : t('linkPanel.daysApart', { days: String(v.daysApart) })}
                  </Badge>
                </div>
                {v.party && <p className="text-foreground">{v.party.name}</p>}
                <p className="truncate text-muted-foreground">{v.description}</p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="max-md:min-h-11 pointer-coarse:min-h-11"
                loading={linkingId === v.id}
                disabled={linkingId !== null && linkingId !== v.id}
                onClick={() => void doLink(v.id)}
              >
                {t('linkPanel.choose')}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function LineState({
  slug,
  line,
  canEnter,
  onEnter,
  onLink,
}: {
  slug: string;
  line: BankLine;
  canEnter: boolean;
  onEnter: () => void;
  onLink: () => void;
}) {
  const t = useTranslations('bank');
  const f = useFormat();
  const [unlinking, setUnlinking] = useState(false);
  const [unlinkError, setUnlinkError] = useState<unknown>(null);

  async function handleUnlink(linkId: string) {
    setUnlinking(true);
    setUnlinkError(null);
    try {
      await client.bank.unlinkVoucher({ linkId });
      await queryClient.invalidateQueries();
    } catch (err) {
      setUnlinkError(err);
    } finally {
      setUnlinking(false);
    }
  }

  if (line.state.status === 'matched') {
    const linkId = line.state.linkId;
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant="success" className="accounting-status-badge">{line.state.code}</Badge>
        {canEnter && linkId ? (
          <ConfirmDialog
            destructive
            disabled={unlinking}
            title={t('unlinkConfirmTitle')}
            description={t('unlinkConfirmDesc', { code: line.state.code })}
            confirm={t('unlinkConfirmBtn')}
            render={
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="max-md:min-h-11 pointer-coarse:min-h-11"
                loading={unlinking}
                aria-label={t('unlinkVoucherFor', { code: line.state.code })}
              />
            }
            onConfirm={() => {
              if (!unlinking) void handleUnlink(linkId);
            }}
          >
            {t('unlinkVoucher')}
          </ConfirmDialog>
        ) : null}
        {unlinkError !== null && <ErrorText>{errorMessage(unlinkError)}</ErrorText>}
      </div>
    );
  }
  if (line.state.status === 'proposed') {
    return (
      // The proposal waiting for a person, in its chip (DESIGN.md §4.4, #2000); the chip is the link that opens it.
      <Badge
        variant="proposal"
        className="accounting-status-badge hover:underline max-md:h-auto max-md:min-h-11 pointer-coarse:h-auto pointer-coarse:min-h-11"
        render={<Link to="/$slug/inbox/$id" params={{ slug, id: line.state.proposalId }} />}
      >
        {t('state.proposed')}
      </Badge>
    );
  }
  if (!canEnter) return <span className="text-subtle-foreground">{t('state.open')}</span>;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="max-md:min-h-11 pointer-coarse:min-h-11"
        aria-label={t('makeVoucherFor', { date: f.date(line.date), amount: f.money(line.amount.replace(/^-/, '')) })}
        onClick={onEnter}
      >
        {t('makeVoucher')}
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="max-md:min-h-11 pointer-coarse:min-h-11"
        aria-label={t('linkVoucherFor', { date: f.date(line.date), amount: f.money(line.amount.replace(/^-/, '')) })}
        onClick={onLink}
      >
        {t('linkVoucher')}
      </Button>
    </div>
  );
}

function BalanceCheckCard({ check }: { check: BankAccountBalanceCheck }) {
  const t = useTranslations('bank');
  const f = useFormat();
  const causeHint = (() => {
    if (check.matched || !check.likelyCause) return null;
    switch (check.likelyCause) {
      case 'manual_voucher':
        return t('balanceCheck.causes.manual_voucher', { count: check.manualVoucherCount, account: check.bankAccount });
      case 'duplicate_import':
        return t('balanceCheck.causes.duplicate_import', { count: check.duplicateLineCount });
      case 'missing_statement_page':
        return t('balanceCheck.causes.missing_statement_page', { count: check.balanceBreakCount });
      case 'unknown':
        return t('balanceCheck.causes.unknown', { account: check.bankAccount });
    }
  })();
  return (
    <Card className="mb-4 p-4" data-testid="bank-balance-check" data-matched={check.matched ? 'true' : 'false'}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-foreground">{t('balanceCheck.title')}</h2>
          <p className="text-xs text-subtle-foreground">{t('balanceCheck.asOf', { date: f.date(check.asOfDate) })}</p>
        </div>
        <Badge variant={check.matched ? 'success' : 'warning'} className="accounting-status-badge" data-testid="bank-balance-check-status">
          {check.matched ? t('balanceCheck.matched') : t('balanceCheck.mismatched')}
        </Badge>
      </div>
      <dl className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
        <div>
          <dt className="text-xs text-subtle-foreground">{t('balanceCheck.statementBalance')}</dt>
          <dd className="mt-0.5 font-sans text-sm font-medium tabular-nums whitespace-nowrap text-foreground" data-testid="bank-balance-statement">
            {f.money(check.statementBalance)}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-subtle-foreground">{t('balanceCheck.ledgerBalance', { account: check.bankAccount })}</dt>
          <dd className="mt-0.5 font-sans text-sm font-medium tabular-nums whitespace-nowrap text-foreground" data-testid="bank-balance-ledger">
            {f.money(check.ledgerBalance)}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-subtle-foreground">{t('balanceCheck.difference')}</dt>
          <dd
            className={cn('mt-0.5 font-sans text-sm font-medium tabular-nums whitespace-nowrap', check.matched ? 'text-success' : 'text-warning')}
            data-testid="bank-balance-difference"
          >
            {f.money(check.difference)}
          </dd>
        </div>
      </dl>
      {causeHint && (
        <CollapsibleAlertBar
          tone="warning"
          title={t('balanceCheck.mismatched')}
          defaultOpen
          role="note"
          className="mt-3"
          data-testid="bank-balance-cause"
        >
          <p>{causeHint}</p>
        </CollapsibleAlertBar>
      )}
    </Card>
  );
}

export function InternationalBankCoaBanner({
  slug,
  regime,
}: {
  slug: string;
  regime: InternationalAccountingRegime | null;
}) {
  const t = useTranslations('bank');
  const meta = regime ? ACCOUNTING_STANDARD_META[regime] : null;
  return (
    <Card className="mb-4 p-4" data-testid="bank-intl-coa-banner">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary" data-testid="bank-intl-standard-badge">
              {meta ? meta.displayLabel : t('intl.standardNotConfigured')}
            </Badge>
            <span className="text-sm font-medium text-foreground">{t('intl.bannerTitle')}</span>
          </div>
          <p className="text-xs text-muted-foreground">{t('intl.bannerSubtitle')}</p>
          <div className="flex flex-wrap items-center gap-1.5 pt-1" data-testid="bank-intl-coa-hints">
            <span className="text-xs text-subtle-foreground">{t('intl.coaHintsLabel')}</span>
            <Badge variant="outline" className="font-mono text-xs">
              1000 · {t('intl.coaCash')}
            </Badge>
            <Badge variant="outline" className="font-mono text-xs">
              1010 · {t('intl.coaBank')}
            </Badge>
            <Badge variant="outline" className="font-mono text-xs">
              1100 · {t('intl.coaAr')}
            </Badge>
            <Badge variant="outline" className="font-mono text-xs">
              2000 · {t('intl.coaAp')}
            </Badge>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link
            to="/$slug/ledger"
            params={{ slug }}
            search={{ report: 'trialBalance' }}
            className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11')}
            data-testid="bank-intl-trial-balance-link"
          >
            {t('intl.openTrialBalance')}
          </Link>
        </div>
      </div>
    </Card>
  );
}

export function BankPage() {
  const t = useTranslations('bank');
  const tShortcuts = useTranslations('financeIntake.shortcuts');
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const navigate = useNavigate();
  const search: { account?: string; month?: string; docRequests?: 'open' } = useSearch({ strict: false });
  // The statement lines of the entity chosen in the shell (#1280).
  const entity = useChosenEntity();
  const todayYmd = vietnamToday();
  const org = useQuery(orpc.org.get.queryOptions());
  const orgMatchesSlug = org.data?.slug === undefined || org.data.slug === slug;
  const isGlobalOrg = org.data?.slug === slug && isGlobalPack(org.data);
  const booksEffective = useQuery({
    ...orpc.booksRegime.effective.queryOptions({
      input: entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {},
    }),
    enabled: isGlobalOrg && entity.ready,
  });
  const activeIntlRegime: InternationalAccountingRegime | null =
    isGlobalOrg && booksEffective.data && isInternationalRegime(booksEffective.data.regime)
      ? booksEffective.data.regime
      : null;
  const accounts = useQuery({
    ...(isGlobalOrg
      ? orpc.accounts.list.queryOptions({
          input: entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : { date: todayYmd },
        })
      : orpc.accounts.list.queryOptions()),
    enabled: !org.isPending && orgMatchesSlug && entity.ready,
  });
  // The org's bank accounts: under Vietnam regimes TT133 accounts under 112 (excluding the 112 group header);
  // under international regimes, account 1010 and its sub-accounts.
  const bankAccounts = useMemo(() => {
    const all = accounts.data ?? [];
    if (isGlobalOrg || activeIntlRegime !== null) {
      const intl = all.filter((a) => a.code === '1010' || a.rootCode === '1010' || a.rootCode.startsWith('1010.'));
      if (intl.length > 0 || !search.account) return intl;
      // Allow read-only viewing of an explicitly requested legacy 112x account if one was linked before standard setup.
      return all.filter((a) => a.code === search.account && a.rootCode.startsWith('112') && a.code !== '112');
    }
    return all.filter((a) => a.rootCode.startsWith('112') && a.code !== '112');
  }, [accounts.data, activeIntlRegime, isGlobalOrg, search.account]);
  const defaultBankAccount = isGlobalOrg || activeIntlRegime !== null ? '1010' : '1121';
  const [picked, setPicked] = useState<string | null>(search.account ?? null);
  const validPicked = picked && bankAccounts.some((a) => a.code === picked) ? picked : null;
  const account = validPicked ?? bankAccounts.find((a) => a.active)?.code ?? null;
  const current = bankAccounts.find((a) => a.code === account);
  const [month, setMonth] = useState(() => search.month ?? lastFullMonth());
  // A link to another account or month while the page is open (back and forward between two of them) moves it there.
  useEffect(() => {
    if (search.account) setPicked(search.account);
  }, [search.account]);
  useEffect(() => {
    if (search.month) setMonth(search.month);
  }, [search.month]);
  const canImport =
    orgMatchesSlug &&
    (org.data?.role === 'owner' || org.data?.role === 'admin' || org.data?.role === 'member') &&
    (!isGlobalOrg || activeIntlRegime !== null);
  // Bank accounts are sub-accounts of 112 (VN) or 1010 (Global) in the chart of accounts, which owners and admins keep (#319).
  const canManageAccounts = orgMatchesSlug && (org.data?.role === 'owner' || org.data?.role === 'admin');
  const lines = useQuery({
    ...orpc.bank.lines.queryOptions({ input: { bankAccount: account ?? defaultBankAccount, period: month, legalEntityId: entity.legalEntityId } }),
    enabled: !org.isPending && orgMatchesSlug && entity.ready && account !== null && /^\d{4}-\d{2}$/.test(month),
  });
  const balanceCheck = useQuery({
    ...orpc.bank.balanceCheck.queryOptions({
      input: {
        month,
        bankAccount: account ?? defaultBankAccount,
        ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
      },
    }),
    enabled: !org.isPending && orgMatchesSlug && entity.ready && account !== null && /^\d{4}-\d{2}$/.test(month),
  });
  const accountBalanceCheck = balanceCheck.data?.accounts[0] ?? null;
  // The first open money-out lines of the month, for owners and admins: batched payroll and supplier payment matches (#8170).
  const openOutflowLineIds = canManageAccounts
    ? (lines.data?.lines ?? [])
        .filter((l) => l.amount.startsWith('-') && l.state.status === 'open')
        .slice(0, PAYROLL_LINES_MAX)
        .map((l) => l.id)
    : [];
  const openOutflowLines = new Set(openOutflowLineIds);
  const payrollMatches = useQuery({
    ...orpc.bank.payrollMatches.queryOptions({ input: { bankLineIds: openOutflowLineIds } }),
    enabled: canManageAccounts && openOutflowLineIds.length > 0,
    staleTime: BANK_MATCH_STALE_TIME_MS,
  });
  const payrollCandidatesByLine = new Map(
    (payrollMatches.data?.matches ?? []).map((m) => [m.bankLineId, m.candidates]),
  );
  const supplierMatches = useQuery({
    ...orpc.bank.supplierMatches.queryOptions({ input: { bankLineIds: openOutflowLineIds } }),
    enabled: canManageAccounts && openOutflowLineIds.length > 0,
    staleTime: BANK_MATCH_STALE_TIME_MS,
  });
  const supplierMatchByLine = new Map(
    (supplierMatches.data?.matches ?? []).map((m) => [m.bankLineId, m]),
  );
  const openInflowLineIds = canImport
    ? (lines.data?.lines ?? [])
        .filter((l) => !l.amount.startsWith('-') && !isZeroAmount(l.amount) && l.state.status === 'open')
        .slice(0, SIGN_DEPOSIT_LINES_MAX)
        .map((l) => l.id)
    : [];
  const openInflowLines = new Set(openInflowLineIds);
  const signDepositMatches = useQuery({
    ...orpc.bank.signDepositMatches.queryOptions({ input: { bankLineIds: openInflowLineIds } }),
    enabled: !org.isPending && orgMatchesSlug && !isGlobalOrg && openInflowLineIds.length > 0,
    staleTime: BANK_MATCH_STALE_TIME_MS,
  });
  const signDepositCandidatesByLine = new Map(
    (signDepositMatches.data?.matches ?? []).map((m) => [m.bankLineId, m.candidates]),
  );
  const openLineIds = canImport
    ? (lines.data?.lines ?? [])
        .filter((l) => !isZeroAmount(l.amount) && l.state.status === 'open')
        .slice(0, INTERNAL_TRANSFER_LINES_MAX)
        .map((l) => l.id)
    : [];
  const openLineSet = new Set(openLineIds);
  // Open lines a multi-invoice match may take (#9176): the panel offers the other ones of the same direction.
  const openBankLines = useMemo(
    () => (canImport ? (lines.data?.lines ?? []).filter((l) => !isZeroAmount(l.amount) && l.state.status === 'open') : []),
    [canImport, lines.data?.lines],
  );
  const internalTransferMatches = useQuery({
    ...orpc.bank.internalTransferMatches.queryOptions({ input: { bankLineIds: openLineIds } }),
    enabled: openLineIds.length > 0,
    staleTime: BANK_MATCH_STALE_TIME_MS,
  });
  const internalTransferByLine = new Map(
    (internalTransferMatches.data?.matches ?? []).map((m) => [m.bankLineId, m]),
  );
  const feeSettlementCandidates = useQuery({
    ...orpc.bank.feeSettlementCandidates.queryOptions({
      input: {
        bankAccount: account ?? defaultBankAccount,
        period: month,
        ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
      },
    }),
    enabled: canImport && entity.ready && account !== null && /^\d{4}-\d{2}$/.test(month),
    staleTime: BANK_MATCH_STALE_TIME_MS,
  });
  const feeCandidatesByLine = useMemo(() => {
    const map = new Map<string, BankFeeSettlementCandidate[]>();
    for (const candidate of feeSettlementCandidates.data?.candidates ?? []) {
      const list = map.get(candidate.bankLineId);
      if (list) list.push(candidate);
      else map.set(candidate.bankLineId, [candidate]);
    }
    return map;
  }, [feeSettlementCandidates.data?.candidates]);
  const financeAi = useAiAvailability('finance', { enabled: canImport });
  const financeAiOn = financeAi.status === 'ready';

  const documentRequestChunks = useMemo(() => {
    if (!canImport || openBankLines.length === 0) return [];
    const chunks: string[][] = [];
    for (let i = 0; i < openBankLines.length; i += DOCUMENT_REQUEST_CHUNK_SIZE) {
      chunks.push(openBankLines.slice(i, i + DOCUMENT_REQUEST_CHUNK_SIZE).map((l) => l.id));
    }
    return chunks;
  }, [canImport, openBankLines]);

  const documentRequestQueries = useQueries({
    queries: documentRequestChunks.map((bankLineIds) => ({
      ...orpc.financeDocumentRequests.byBankLines.queryOptions({
        input: { bankLineIds },
      }),
      enabled: canImport && bankLineIds.length > 0,
      staleTime: BANK_MATCH_STALE_TIME_MS,
    })),
  });
  const requestsByLineCacheRef = useRef<{
    datas: ReadonlyArray<readonly DocumentRequestByBankLineRow[] | undefined>;
    map: Map<string, DocumentRequestByBankLineRow>;
  }>({
    datas: [],
    map: new Map(),
  });
  const documentRequestDatas = documentRequestQueries.map((q) => q.data);
  if (
    documentRequestDatas.length !== requestsByLineCacheRef.current.datas.length ||
    documentRequestDatas.some((data, index) => data !== requestsByLineCacheRef.current.datas[index])
  ) {
    const map = new Map<string, DocumentRequestByBankLineRow>();
    for (const rows of documentRequestDatas) {
      for (const r of rows ?? []) {
        const existing = map.get(r.bank_line_id);
        if (!existing) {
          map.set(r.bank_line_id, r);
        } else if (
          (existing.item_status === 'matched' || existing.status === 'completed') &&
          r.item_status !== 'matched' &&
          r.status !== 'completed'
        ) {
          map.set(r.bank_line_id, r);
        }
      }
    }
    requestsByLineCacheRef.current = { datas: documentRequestDatas, map };
  }
  const requestsByLine = requestsByLineCacheRef.current.map;

  // The line whose voucher is being entered.
  const [entering, setEntering] = useState<BankLine | null>(null);
  const [linking, setLinking] = useState<BankLine | null>(null);
  const [enteringDeposit, setEnteringDeposit] = useState<BankLineVoucher | null>(null);
  const [enteringTransfer, setEnteringTransfer] = useState<{
    fromLine: BankLineVoucher;
    counterBankLine?: { id: string; bankAccount: string; date: string };
  } | null>(null);
  const [selectedLineIds, setSelectedLineIds] = useState<Set<string>>(new Set());
  const [documentRequestDrawerOpen, setDocumentRequestDrawerOpen] = useState(false);
  const [docRequestsPanelOpen, setDocRequestsPanelOpen] = useState(() => search.docRequests === 'open');
  const docRequestsTriggerRef = useRef<HTMLButtonElement | null>(null);
  const booksHealth = useQuery({
    ...orpc.financeBooksHealth.summary.queryOptions({
      input: {
        month,
        ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
      },
    }),
    enabled: entity.ready && /^\d{4}-(0[1-9]|1[0-2])$/.test(month),
    staleTime: BANK_MATCH_STALE_TIME_MS,
  });
  const docRequestAlertCount =
    (booksHealth.data?.receivedPendingReview ?? 0) + (booksHealth.data?.overdueCount ?? 0);
  useEffect(() => {
    if (search.docRequests === 'open') setDocRequestsPanelOpen(true);
  }, [search.docRequests]);
  const [rotatedLink, setRotatedLink] = useState<{
    requestId: string;
    recipientName: string;
    url: string;
    expiresAt: string;
  } | null>(null);
  const [copiedRotatedLink, setCopiedRotatedLink] = useState(false);
  const [confirmRotateRequest, setConfirmRotateRequest] = useState<DocumentRequestByBankLineRow | null>(null);
  const [confirmRevokeRequest, setConfirmRevokeRequest] = useState<DocumentRequestByBankLineRow | null>(null);
  const [feeSettlementTarget, setFeeSettlementTarget] = useState<BankFeeSettlementCandidate | null>(null);
  const [queuedFeeProposal, setQueuedFeeProposal] = useState<{
    proposalId: string;
    invoiceRef: string;
    feeAmount: string;
    feeAccount: string;
  } | null>(null);
  const rotatedLinkBannerRef = useRef<HTMLDivElement>(null);
  const rotateTriggerRef = useRef<HTMLButtonElement | null>(null);
  const revokeTriggerRef = useRef<HTMLButtonElement | null>(null);
  const feeTriggerRef = useRef<HTMLButtonElement | null>(null);

  const rotateLinkMutation = useMutation({
    mutationFn: async (req: DocumentRequestByBankLineRow) => {
      const res = await client.financeDocumentRequests.linkRotate({ requestId: req.request_id });
      return { res, recipientName: req.recipient_name };
    },
    onSuccess: ({ res, recipientName }) => {
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      setRotatedLink({
        requestId: res.requestId,
        recipientName,
        url: documentRequestShareUrl(origin, res.uploadToken),
        expiresAt: res.linkExpiresAt,
      });
      setCopiedRotatedLink(false);
      setConfirmRotateRequest(null);
      toast(t('doc_req_link_rotated'), 'success');
      void queryClient.invalidateQueries({ queryKey: orpc.financeDocumentRequests.byBankLines.key() });
    },
    onError: (err) => {
      setConfirmRotateRequest(null);
      toast(`${t('doc_req_link_action_failed')}: ${errorMessage(err)}`, 'error');
    },
  });

  const revokeLinkMutation = useMutation({
    mutationFn: async (req: DocumentRequestByBankLineRow) => {
      return client.financeDocumentRequests.linkRevoke({ requestId: req.request_id });
    },
    onSuccess: (res) => {
      if (rotatedLink?.requestId === res.requestId) {
        setRotatedLink(null);
      }
      setConfirmRevokeRequest(null);
      toast(t('doc_req_link_revoked'), 'success');
      void queryClient.invalidateQueries({ queryKey: orpc.financeDocumentRequests.byBankLines.key() });
    },
    onError: (err) => {
      setConfirmRevokeRequest(null);
      toast(`${t('doc_req_link_action_failed')}: ${errorMessage(err)}`, 'error');
    },
  });

  const handleCopyRotatedLink = async () => {
    if (!rotatedLink) return;
    const ok = await copyText(rotatedLink.url, { clipboard: typeof navigator !== 'undefined' ? navigator.clipboard : undefined });
    if (ok) {
      setCopiedRotatedLink(true);
      setTimeout(() => setCopiedRotatedLink(false), 2000);
    } else {
      toast(t('doc_req_copy_failed'), 'error');
    }
  };
  const searchInputId = useId();
  const [searchQuery, setSearchQuery] = useState('');
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const [directionFilter, setDirectionFilter] = useState<BankStatementDirectionFilter>('all');
  const [lineStatusFilter, setLineStatusFilter] = useState<'all' | 'open' | 'matched'>('all');
  const [confidenceFilter, setConfidenceFilter] = useState<ConfidenceFilter>('all');
  const [csvExportStatus, setCsvExportStatus] = useState<
    { kind: 'exported'; count: number } | { kind: 'error' } | null
  >(null);

  useEffect(() => {
    setSelectedLineIds(new Set());
    setRotatedLink(null);
    setCopiedRotatedLink(false);
    setConfirmRotateRequest(null);
    setConfirmRevokeRequest(null);
    setFeeSettlementTarget(null);
    setQueuedFeeProposal(null);
    setDocumentRequestDrawerOpen(false);
    setCsvExportStatus(null);
  }, [account, month, entity.legalEntityId]);
  useEffect(() => {
    if (rotatedLink) {
      rotatedLinkBannerRef.current?.scrollIntoView?.({ behavior: scrollBehavior(), block: 'nearest' });
    }
  }, [rotatedLink]);
  const openBankLineIdSet = useMemo(() => new Set(openBankLines.map((l) => l.id)), [openBankLines]);
  const activeSelectedCount = useMemo(
    () => [...selectedLineIds].filter((id) => openBankLineIdSet.has(id)).length,
    [selectedLineIds, openBankLineIdSet],
  );

  // Reset local filter and export state on org or legal-entity switch so filters never leak across tenants.
  useEffect(() => {
    setSearchQuery('');
    setDirectionFilter('all');
    setLineStatusFilter('all');
    setConfidenceFilter('all');
    setCsvExportStatus(null);
  }, [slug, entity.legalEntityId]);

  const matchGroups = useQuery({
    ...orpc.bank.matchGroups.queryOptions({ input: { bankAccount: account ?? defaultBankAccount, period: month, legalEntityId: entity.legalEntityId } }),
    enabled: !org.isPending && orgMatchesSlug && canImport && entity.ready && account !== null && /^\d{4}-\d{2}$/.test(month),
    staleTime: BANK_MATCH_STALE_TIME_MS,
  });
  const matchByLine = useMemo(() => indexBankMatchConfidence(matchGroups.data), [matchGroups.data]);
  const matchGroupsReady = Boolean(matchGroups.data);
  const counterpartiesByLine = useMemo(() => {
    const map = new Map<string, string[]>();
    const add = (lineId: string, value: string | null | undefined) => {
      if (!value) return;
      const list = map.get(lineId);
      if (list) list.push(value);
      else map.set(lineId, [value]);
    };
    for (const [lineId, match] of matchByLine) {
      add(lineId, match.suggested?.party.name);
      add(lineId, match.suggested?.party.taxCode);
      for (const candidate of match.candidates) {
        add(lineId, candidate.party.name);
        add(lineId, candidate.party.taxCode);
      }
    }
    for (const match of supplierMatches.data?.matches ?? []) {
      for (const candidate of match.candidates) {
        add(match.bankLineId, candidate.partyName);
      }
    }
    for (const [lineId, req] of requestsByLine) {
      add(lineId, req.recipient_name);
    }
    return map;
  }, [matchByLine, supplierMatches.data?.matches, requestsByLine]);
  const rawBankLines = orgMatchesSlug ? lines.data?.lines : undefined;
  const statusAndQueryLines = useMemo(
    () =>
      filterBankStatementLines(rawBankLines ?? [], {
        status: lineStatusFilter,
        direction: 'all',
        query: deferredSearchQuery,
        counterpartiesByLine,
      }),
    [rawBankLines, lineStatusFilter, deferredSearchQuery, counterpartiesByLine],
  );
  const baseFilteredLines = useMemo(
    () =>
      directionFilter === 'all'
        ? statusAndQueryLines
        : filterBankStatementLines(statusAndQueryLines, { direction: directionFilter }),
    [statusAndQueryLines, directionFilter],
  );
  const directionPool = useMemo(
    () => filterBankLinesByConfidence(statusAndQueryLines, confidenceFilter, matchByLine, matchGroupsReady),
    [statusAndQueryLines, confidenceFilter, matchByLine, matchGroupsReady],
  );
  const directionCounts = useMemo(() => summarizeBankStatementTotals(directionPool), [directionPool]);
  const confidenceTierCounts = useMemo(
    () =>
      countByConfidenceTier(
        baseFilteredLines.map((line) => {
          const conf = bankLineConfidenceOf(line, matchByLine, matchGroupsReady);
          return { confidenceTier: conf?.confidenceTier };
        }),
      ),
    [baseFilteredLines, matchByLine, matchGroupsReady],
  );
  const visibleBankLines = useMemo(
    () => filterBankLinesByConfidence(baseFilteredLines, confidenceFilter, matchByLine, matchGroupsReady),
    [baseFilteredLines, confidenceFilter, matchByLine, matchGroupsReady],
  );
  const statementTotals = useMemo(
    () => summarizeBankStatementTotals(visibleBankLines),
    [visibleBankLines],
  );
  const hasActiveFilters =
    searchQuery.trim() !== '' ||
    directionFilter !== 'all' ||
    lineStatusFilter !== 'all' ||
    confidenceFilter !== 'all';
  const clearFilters = useCallback(() => {
    setSearchQuery('');
    setDirectionFilter('all');
    setLineStatusFilter('all');
    setConfidenceFilter('all');
    setCsvExportStatus(null);
  }, []);
  const exportCsvDisabled =
    org.isPending ||
    !orgMatchesSlug ||
    lines.isLoading ||
    (visibleBankLines.length === 0 && searchQuery === deferredSearchQuery);
  // The table follows the deferred query; the export reads the live one, so a click right after typing never writes stale rows (#12463).
  const handleExportCsv = useCallback(() => {
    if (org.isPending || !orgMatchesSlug || lines.isLoading) return;
    const exportLines = filterBankLinesByConfidence(
      filterBankStatementLines(rawBankLines ?? [], {
        status: lineStatusFilter,
        direction: directionFilter,
        query: searchQuery,
        counterpartiesByLine,
      }),
      confidenceFilter,
      matchByLine,
      matchGroupsReady,
    );
    if (exportLines.length === 0) return;
    const csv = buildBankStatementCsv({
      lines: exportLines,
      resolveConfidenceTier: (line) =>
        canImport ? (bankLineConfidenceOf(line, matchByLine, matchGroupsReady)?.confidenceTier ?? null) : null,
      labels: {
        headers: {
          date: t('statementCsv.headers.date'),
          description: t('statementCsv.headers.description'),
          reference: t('statementCsv.headers.reference'),
          direction: t('statementCsv.headers.direction'),
          amount: t('statementCsv.headers.amount'),
          balance: t('statementCsv.headers.balance'),
          status: t('statementCsv.headers.status'),
          confidenceTier: t('statementCsv.headers.confidenceTier'),
          voucherCode: t('statementCsv.headers.voucherCode'),
        },
        direction: {
          inflow: t('statementCsv.direction.inflow'),
          outflow: t('statementCsv.direction.outflow'),
          zero: t('statementCsv.direction.zero'),
        },
        status: {
          open: t('statementCsv.status.open'),
          proposed: t('statementCsv.status.proposed'),
          matched: t('statementCsv.status.matched'),
        },
        confidence: {
          high: t('statementCsv.confidence.high'),
          medium: t('statementCsv.confidence.medium'),
          low: t('statementCsv.confidence.low'),
        },
      },
    });
    const filename = bankStatementCsvFilename({
      orgSlug: slug,
      period: month,
      bankAccount: account ?? undefined,
      status: lineStatusFilter,
      direction: directionFilter,
      confidence: confidenceFilter,
    });
    try {
      if (downloadBankStatementCsv(filename, csv)) {
        setCsvExportStatus({ kind: 'exported', count: exportLines.length });
      } else {
        setCsvExportStatus({ kind: 'error' });
        toast(t('statementCsv.exportFailed'), 'error');
      }
    } catch {
      setCsvExportStatus({ kind: 'error' });
      toast(t('statementCsv.exportFailed'), 'error');
    }
  }, [
    org.isPending,
    orgMatchesSlug,
    lines.isLoading,
    rawBankLines,
    searchQuery,
    counterpartiesByLine,
    canImport,
    matchByLine,
    matchGroupsReady,
    t,
    slug,
    month,
    account,
    lineStatusFilter,
    directionFilter,
    confidenceFilter,
  ]);
  const inflowLines = useMemo(
    () => visibleBankLines.filter((l) => !l.amount.trim().startsWith('-') && !isZeroAmount(l.amount)),
    [visibleBankLines],
  );
  const outflowLines = useMemo(
    () => visibleBankLines.filter((l) => l.amount.trim().startsWith('-') && !isZeroAmount(l.amount)),
    [visibleBankLines],
  );
  const zeroLines = useMemo(
    () => visibleBankLines.filter((l) => isZeroAmount(l.amount)),
    [visibleBankLines],
  );
  const showInflows = directionFilter === 'all' || directionFilter === 'inflow';
  const showOutflows = directionFilter === 'all' || directionFilter === 'outflow';
  const showZero = directionFilter === 'all';
  const visibleBankLineIds = useMemo(
    () => [
      ...(showInflows ? inflowLines : []),
      ...(showOutflows ? outflowLines : []),
      ...(showZero ? zeroLines : []),
    ].map((line) => line.id),
    [showInflows, showOutflows, showZero, inflowLines, outflowLines, zeroLines],
  );
  const bankShortcutEntries = useMemo(
    () =>
      BANK_SHORTCUT_ENTRIES.filter((entry) => canImport || entry.id !== 'preview').map((entry) =>
        entry.id === 'preview' ? { ...entry, label: tShortcuts('bankPreviewLabel') } : entry,
      ),
    [canImport, tShortcuts],
  );
  const handleBankPreviewShortcut = useCallback(
    (lineId: string) => {
      if (!canImport) return;
      const found = visibleBankLines.find((l) => l.id === lineId);
      if (!found || found.state.status !== 'open') return;
      setEnteringDeposit(null);
      setEnteringTransfer(null);
      setLinking(null);
      setEntering(found);
    },
    [canImport, visibleBankLines],
  );
  const {
    legendOpen: bankLegendOpen,
    setLegendOpen: setBankLegendOpen,
    legendTriggerRef: bankLegendTriggerRef,
    getRowProps: getBankRowProps,
  } = useKeyboardBatchGrid({
    rowIds: visibleBankLineIds,
    onPreview: canImport ? handleBankPreviewShortcut : undefined,
    onEscape: useCallback(() => {
      if (entering) {
        setEntering(null);
        return true;
      }
      if (linking) {
        setLinking(null);
        return true;
      }
      if (enteringDeposit) {
        setEnteringDeposit(null);
        return true;
      }
      if (enteringTransfer) {
        setEnteringTransfer(null);
        return true;
      }
      return false;
    }, [entering, linking, enteringDeposit, enteringTransfer]),
  });
  const allBankLines = rawBankLines ?? [];
  const hasLines = allBankLines.length > 0;
  const allLinesMatched = hasLines && allBankLines.every((l) => l.state.status === 'matched');
  const balanceMatched = Boolean(accountBalanceCheck?.matched);
  const bankSteps: StepperStep[] = [
    { id: 'import', label: t('stepper.importStatement'), status: hasLines ? 'completed' : 'current' },
    { id: 'match', label: t('stepper.matchVouchers'), status: allLinesMatched ? 'completed' : hasLines ? 'current' : 'upcoming' },
    { id: 'balance', label: t('stepper.checkBalance'), status: balanceMatched && allLinesMatched ? 'completed' : allLinesMatched ? 'current' : 'upcoming' },
  ];

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        info={t('subtitleInfo')}
        actions={
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
            {entity.legalEntityId && (
              <Button
                ref={docRequestsTriggerRef}
                type="button"
                variant="outline"
                size="sm"
                className="h-auto min-h-11 max-w-full whitespace-normal py-2"
                data-testid="bank-open-doc-requests-panel"
                onClick={() => setDocRequestsPanelOpen(true)}
              >
                {docRequestAlertCount > 0
                  ? t('doc_req_panel_open_with_count', { count: String(docRequestAlertCount) })
                  : t('doc_req_panel_open')}
              </Button>
            )}
            <Link to="/$slug/bank/matched" params={{ slug }} className="inline-flex items-center text-link hover:underline max-md:min-h-11 pointer-coarse:min-h-11">
              {t('matchedLink')}
            </Link>
            {/* The numbers that let a statement file find its account live in Settings (#3589). */}
            {canManageAccounts && (
              <Link to="/$slug/settings/connections" params={{ slug }} hash="bank-account-numbers" className="inline-flex items-center text-link hover:underline max-md:min-h-11 pointer-coarse:min-h-11">
                {t('accountNumbersLink')}
              </Link>
            )}
          </div>
        }
      />
      {isGlobalOrg && !booksEffective.isPending && !booksEffective.error && (
        <InternationalBankCoaBanner slug={slug} regime={activeIntlRegime} />
      )}
      {org.error && !org.data ? (
        <LoadError error={org.error} refetch={org.refetch} isFetching={org.isFetching} />
      ) : isGlobalOrg && booksEffective.error && !booksEffective.data ? (
        <LoadError error={booksEffective.error} refetch={booksEffective.refetch} isFetching={booksEffective.isFetching} />
      ) : org.isPending || !orgMatchesSlug || !entity.ready || (isGlobalOrg && booksEffective.isPending) || accounts.isPending || accounts.isLoading ? (
        <TableSkeleton columns={7} rows={6} rowClassName="min-h-11 py-2" />
      ) : accounts.error ? (
        <LoadError error={accounts.error} refetch={accounts.refetch} isFetching={accounts.isFetching} />
      ) : account === null ? (
        <Empty
          title={isGlobalOrg ? t('intl.noAccounts') : t('noAccounts')}
          hint={isGlobalOrg ? t('intl.noAccountsHint') : t('noAccountsHint')}
          action={
            canManageAccounts ? (
              isGlobalOrg ? (
                <Link
                  to="/$slug/settings/accounting"
                  params={{ slug }}
                  hash="books-regime"
                  className={cn(buttonVariants({ variant: 'outline' }), 'min-h-11 md:min-h-9')}
                  data-testid="bank-intl-open-accounting-settings"
                >
                  {t('intl.openAccountingSettings')}
                </Link>
              ) : (
                <Link to="/$slug/settings/connections" params={{ slug }} hash="bank-account-numbers" className={cn(buttonVariants({ variant: 'outline' }), 'min-h-11 md:min-h-9')}>
                  {t('openSettings')}
                </Link>
              )
            ) : undefined
          }
        />
      ) : (
        <>
          <Stepper
            tabIndex={0}
            className="mb-4"
            steps={bankSteps}
            ariaLabel={t('stepper.label')}
            completedLabel={t('stepper.completed')}
            data-testid="bank-reconciliation-stepper"
          />
          {canImport && current?.active && (
            <StatementImport
              key={`${account}:${entity.legalEntityId ?? ''}`}
              bankAccount={account}
              slug={slug}
              isInternational={isGlobalOrg}
              onImported={(_result, to) => to && setMonth(to.slice(0, 7))}
            />
          )}
          {accountBalanceCheck && <BalanceCheckCard check={accountBalanceCheck} />}
          {canImport && /^\d{4}-\d{2}$/.test(month) && (
            <BankMatchGroups key={`${account}:${month}`} slug={slug} bankAccount={account} month={month} canApprove={canApproveProposals(org.data?.role, org.data?.permissions)} />
          )}
          {entering && (
            <div key={entering.id} className="accounting-panel-reveal">
              <LineVoucher slug={slug} line={entering} onClose={() => setEntering(null)} />
            </div>
          )}
          {linking && <LinkVoucherPanel key={`link:${linking.id}`} line={linking} onClose={() => setLinking(null)} />}
          {enteringDeposit && (
            <div key={`deposit:${enteringDeposit.line.id}`} className="accounting-panel-reveal">
              <VoucherFormPanel slug={slug} onClose={() => setEnteringDeposit(null)} fromLine={enteringDeposit} />
            </div>
          )}
          {enteringTransfer && (
            <div
              key={`transfer:${enteringTransfer.fromLine.line.id}:${enteringTransfer.counterBankLine?.id ?? 'cash'}`}
              className="accounting-panel-reveal"
            >
              <VoucherFormPanel
                slug={slug}
                onClose={() => setEnteringTransfer(null)}
                fromLine={enteringTransfer.fromLine}
                {...(enteringTransfer.counterBankLine ? { initialCounterBankLine: enteringTransfer.counterBankLine } : {})}
              />
            </div>
          )}
          <Card className="overflow-hidden gap-0 py-0">
            <CardHeader className="flex flex-wrap items-center justify-between gap-2 border-b py-3">
              <div className="min-w-0">
                <CardTitle className="text-sm font-medium">{t('filterTitle')}</CardTitle>
                <p className="hidden text-xs text-subtle-foreground sm:block">
                  {canImport ? tShortcuts('bankInlineHint') : tShortcuts('bankInlineHintReadOnly')}
                </p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 shrink-0"
                  disabled={exportCsvDisabled}
                  aria-label={t('statementCsv.exportAria', { count: visibleBankLines.length })}
                  data-testid="bank-statement-export-csv"
                  onClick={handleExportCsv}
                >
                  {t('statementCsv.exportButton')}
                </Button>
                <Button
                  ref={bankLegendTriggerRef}
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 shrink-0"
                  aria-label={tShortcuts('buttonAria')}
                  data-testid="bank-shortcuts-btn"
                  onClick={() => setBankLegendOpen(true)}
                >
                  {tShortcuts('buttonLabel')}
                </Button>
              </div>
            </CardHeader>
            <FilterBar
              variant="embedded"
              filters={
                <div className="w-full space-y-3">
                  <div className="flex flex-wrap items-end gap-3">
                    <label className="text-xs">
                      <span className="text-subtle-foreground">{t('account')}</span>
                      <NativeSelect aria-label={t('account')} className="mt-1 w-80 max-w-full max-md:min-h-11 pointer-coarse:min-h-11 [&_select]:pointer-coarse:min-h-11" value={account} onChange={(e) => setPicked(e.target.value)}>
                        {bankAccounts.map((a) => (
                          <NativeSelectOption key={a.code} value={a.code}>
                            {`${a.code} ${a.name}${a.active ? '' : ` (${t('inactive')})`}`}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </label>
                    <label className="text-xs">
                      <span className="text-subtle-foreground">{t('month')}</span>
                      <DateInput kind="month" aria-label={t('month')} className="mt-1 w-44" inputClassName="max-md:min-h-11 pointer-coarse:min-h-11" value={month} onChange={setMonth} />
                    </label>
                    <label className="text-xs">
                      <span className="text-subtle-foreground">{t('filterStatus')}</span>
                      <NativeSelect
                        aria-label={t('filterStatus')}
                        className="mt-1 w-40 max-md:min-h-11 pointer-coarse:min-h-11 [&_select]:pointer-coarse:min-h-11"
                        value={lineStatusFilter}
                        onChange={(e) => {
                          setLineStatusFilter(e.target.value as 'all' | 'open' | 'matched');
                          setCsvExportStatus(null);
                        }}
                        data-testid="bank-status-filter"
                      >
                        <NativeSelectOption value="all">{t('filterStatusAll')}</NativeSelectOption>
                        <NativeSelectOption value="open">{t('filterStatusOpen')}</NativeSelectOption>
                        <NativeSelectOption value="matched">{t('filterStatusMatched')}</NativeSelectOption>
                      </NativeSelect>
                    </label>
                    <div className="min-w-56 flex-1 text-xs sm:max-w-xs">
                      <label htmlFor={searchInputId} className="block text-subtle-foreground">
                        {t('statementFilters.searchLabel')}
                      </label>
                      <Input
                        id={searchInputId}
                        type="search"
                        maxLength={BANK_STATEMENT_SEARCH_MAX_LENGTH}
                        placeholder={
                          canImport
                            ? t('statementFilters.searchPlaceholder')
                            : t('statementFilters.searchPlaceholderReadOnly')
                        }
                        className="mt-1 w-full max-md:min-h-11 pointer-coarse:min-h-11"
                        value={searchQuery}
                        onChange={(e) => {
                          setSearchQuery(e.target.value.slice(0, BANK_STATEMENT_SEARCH_MAX_LENGTH));
                          setCsvExportStatus(null);
                        }}
                        data-testid="bank-statement-search-input"
                      />
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('statementFilters.directionLabel')} data-testid="bank-direction-filter-group">
                    {BANK_STATEMENT_DIRECTION_FILTERS.map((dir) => {
                      const pressed = directionFilter === dir;
                      const label =
                        dir === 'all'
                          ? t('statementFilters.directionAll', { count: directionCounts.visibleCount })
                          : dir === 'inflow'
                            ? t('statementFilters.directionInflow', { count: directionCounts.inflowCount })
                            : t('statementFilters.directionOutflow', { count: directionCounts.outflowCount });
                      return (
                        <Button
                          key={dir}
                          type="button"
                          variant={pressed ? 'secondary' : 'outline'}
                          size="sm"
                          className="min-h-11"
                          aria-pressed={pressed}
                          data-testid={`bank-filter-direction-${dir}`}
                          onClick={() => {
                            setDirectionFilter((currentDir) => (dir === 'all' ? 'all' : currentDir === dir ? 'all' : dir));
                            setCsvExportStatus(null);
                          }}
                        >
                          {label}
                        </Button>
                      );
                    })}
                  </div>
                  {canImport && matchGroupsReady && (
                    <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('confidenceFilter.label')} data-testid="bank-confidence-filter-group">
                      <Button
                        type="button"
                        variant={confidenceFilter === 'all' ? 'secondary' : 'outline'}
                        size="sm"
                        className="min-h-11"
                        aria-pressed={confidenceFilter === 'all'}
                        data-testid="bank-filter-confidence-all"
                        onClick={() => {
                          setConfidenceFilter('all');
                          setCsvExportStatus(null);
                        }}
                      >
                        {t('confidenceFilter.all', { count: baseFilteredLines.length })}
                      </Button>
                      <Button
                        type="button"
                        variant={confidenceFilter === 'high' ? 'secondary' : 'outline'}
                        size="sm"
                        className="min-h-11"
                        aria-pressed={confidenceFilter === 'high'}
                        data-testid="bank-filter-confidence-high"
                        onClick={() => {
                          setConfidenceFilter((currentTier) => (currentTier === 'high' ? 'all' : 'high'));
                          setCsvExportStatus(null);
                        }}
                      >
                        {t('confidenceFilter.high', { count: confidenceTierCounts.high })}
                      </Button>
                      <Button
                        type="button"
                        variant={confidenceFilter === 'medium' ? 'secondary' : 'outline'}
                        size="sm"
                        className="min-h-11"
                        aria-pressed={confidenceFilter === 'medium'}
                        data-testid="bank-filter-confidence-medium"
                        onClick={() => {
                          setConfidenceFilter((currentTier) => (currentTier === 'medium' ? 'all' : 'medium'));
                          setCsvExportStatus(null);
                        }}
                      >
                        {t('confidenceFilter.medium', { count: confidenceTierCounts.medium })}
                      </Button>
                      <Button
                        type="button"
                        variant={confidenceFilter === 'low' ? 'secondary' : 'outline'}
                        size="sm"
                        className="min-h-11"
                        aria-pressed={confidenceFilter === 'low'}
                        data-testid="bank-filter-confidence-low"
                        onClick={() => {
                          setConfidenceFilter((currentTier) => (currentTier === 'low' ? 'all' : 'low'));
                          setCsvExportStatus(null);
                        }}
                      >
                        {t('confidenceFilter.low', { count: confidenceTierCounts.low })}
                      </Button>
                    </div>
                  )}
                </div>
              }
              hasActiveFilters={hasActiveFilters}
              onClearAll={clearFilters}
              clearLabel={t('clearFilter')}
            />
            {orgMatchesSlug && lines.data && !lines.isLoading && allBankLines.length > 0 && (
              <section
                aria-label={t('statementSummary.label')}
                className="accounting-panel-reveal border-b border-border bg-muted/25 px-4 py-3"
                data-testid="bank-statement-summary-strip"
              >
                <dl className="grid grid-cols-2 gap-x-6 gap-y-2 sm:flex sm:flex-wrap sm:items-baseline">
                  <div className="flex flex-col sm:flex-row sm:items-baseline sm:gap-2">
                    <dt className="text-xs text-subtle-foreground">{t('statementSummary.visibleCount')}</dt>
                    <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="bank-kpi-visible-count">
                      {t('statementSummary.visibleCountValue', {
                        shown: statementTotals.visibleCount,
                        total: allBankLines.length,
                      })}
                    </dd>
                  </div>
                  <div className="flex flex-col sm:flex-row sm:items-baseline sm:gap-2">
                    <dt className="text-xs text-subtle-foreground">{t('statementSummary.inflow')}</dt>
                    <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="bank-kpi-inflow">
                      {f.money(statementTotals.inflow)}
                    </dd>
                  </div>
                  <div className="flex flex-col sm:flex-row sm:items-baseline sm:gap-2">
                    <dt className="text-xs text-subtle-foreground">{t('statementSummary.outflow')}</dt>
                    <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="bank-kpi-outflow">
                      {f.money(statementTotals.outflow)}
                    </dd>
                  </div>
                  <div className="flex flex-col sm:flex-row sm:items-baseline sm:gap-2">
                    <dt className="text-xs text-subtle-foreground">{t('statementSummary.net')}</dt>
                    <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="bank-kpi-net">
                      {f.money(statementTotals.net)}
                    </dd>
                  </div>
                  <div className="col-span-2 flex flex-col sm:col-span-1 sm:flex-row sm:items-baseline sm:gap-2">
                    <dt className="text-xs text-subtle-foreground">{t('statementSummary.open')}</dt>
                    <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="bank-kpi-open">
                      {t('statementSummary.openValue', {
                        count: statementTotals.openCount,
                        net: f.money(statementTotals.openNet),
                      })}
                    </dd>
                  </div>
                </dl>
                <p
                  role="status"
                  aria-live="polite"
                  className="mt-1.5 text-xs text-subtle-foreground"
                  data-testid="bank-statement-live-status"
                >
                  {csvExportStatus?.kind === 'exported'
                    ? t('statementCsv.exportedStatus', { count: csvExportStatus.count })
                    : csvExportStatus?.kind === 'error'
                      ? t('statementCsv.exportFailed')
                      : t('statementSummary.liveStatus', {
                          shown: statementTotals.visibleCount,
                          total: allBankLines.length,
                          inflow: f.money(statementTotals.inflow),
                          outflow: f.money(statementTotals.outflow),
                          net: f.money(statementTotals.net),
                          openCount: statementTotals.openCount,
                        })}
                </p>
              </section>
            )}
            {lines.isLoading ? (
              <div className="p-4">
                <TableSkeleton columns={canImport ? 8 : 7} rows={6} rowClassName="min-h-11 py-2" />
              </div>
            ) : lines.error ? (
              <div className="p-4">
                <LoadError error={lines.error} refetch={lines.refetch} isFetching={lines.isFetching} />
              </div>
            ) : lines.data && lines.data.lines.length === 0 ? (
              <div className="p-4">
                <Empty title={t('empty')} hint={canImport ? t('emptyHint') : undefined} compact />
              </div>
            ) : lines.data && visibleBankLines.length === 0 ? (
              <div className="p-4" data-testid="bank-statement-filtered-empty">
                <Empty
                  title={
                    confidenceFilter !== 'all' && searchQuery.trim() === '' && directionFilter === 'all' && lineStatusFilter === 'all'
                      ? t('confidenceFilter.empty')
                      : hasActiveFilters
                        ? t('statementFilters.emptyFiltered')
                        : t('emptyFiltered')
                  }
                  hint={hasActiveFilters ? t('statementFilters.emptyFilteredHint') : undefined}
                  action={
                    hasActiveFilters ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11"
                        onClick={clearFilters}
                        data-testid="bank-statement-clear-filters"
                      >
                        {t('clearFilter')}
                      </Button>
                    ) : undefined
                  }
                  compact
                />
              </div>
            ) : lines.data ? (
              <div className="accounting-table-region accounting-stacked-cv [&>div]:rounded-none [&>div]:border-0">
                {queuedFeeProposal && (
                  <div
                    className="accounting-panel-reveal flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 p-4 text-sm"
                    role="status"
                    aria-live="polite"
                    data-testid="bank-fee-settlement-queued-banner"
                  >
                    <p className="min-w-0 flex-1 text-foreground">
                      {t('feeSettlement.queuedBannerTitle', {
                        invoice: queuedFeeProposal.invoiceRef,
                        feeAmount: f.money(queuedFeeProposal.feeAmount),
                        feeAccount: queuedFeeProposal.feeAccount,
                      })}
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                      <Link
                        to="/$slug/inbox/$id"
                        params={{ slug, id: queuedFeeProposal.proposalId }}
                        className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11')}
                        data-testid="bank-fee-settlement-queued-link"
                      >
                        {t('feeSettlement.openApprovalQueue')}
                      </Link>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-11"
                        onClick={() => setQueuedFeeProposal(null)}
                      >
                        {t('done')}
                      </Button>
                    </div>
                  </div>
                )}
                {rotatedLink && (
                  <div
                    ref={rotatedLinkBannerRef}
                    className="accounting-panel-reveal space-y-2 border-b border-border bg-muted/40 p-4"
                    data-testid="bank-rotated-link-banner"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="space-y-0.5">
                        <p className="text-sm font-semibold text-foreground" role="status">
                          {t('doc_req_rotated_link_title', { recipient: rotatedLink.recipientName })}
                        </p>
                        <p className="text-xs text-muted-foreground">{t('upload_link_once_notice')}</p>
                        <p className="text-xs text-muted-foreground">
                          {t('upload_link_expires', { date: f.date(vietnamToday(new Date(rotatedLink.expiresAt))) })}
                        </p>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-11"
                        onClick={() => setRotatedLink(null)}
                      >
                        {t('done')}
                      </Button>
                    </div>
                    <div className="flex flex-col gap-2 sm:flex-row">
                      <Input
                        readOnly
                        value={rotatedLink.url}
                        aria-label={t('upload_link_input_label')}
                        className="min-h-11 font-mono text-xs"
                        onFocus={(e) => e.currentTarget.select()}
                      />
                      <Button
                        type="button"
                        className="min-h-11 shrink-0"
                        onClick={() => void handleCopyRotatedLink()}
                      >
                        {copiedRotatedLink ? t('copied') : t('copy_upload_link')}
                      </Button>
                    </div>
                  </div>
                )}
                {canImport &&
                  (() => {
                    const visibleOpenIds = visibleBankLines
                      .filter((l) => l.state.status === 'open' && !isZeroAmount(l.amount))
                      .map((l) => l.id);
                    if (visibleOpenIds.length === 0) return null;
                    const selectableOpenIds = visibleOpenIds.slice(0, 50);
                    const allVisibleSelected = selectableOpenIds.every((id) => selectedLineIds.has(id));
                    return (
                      <div className="flex min-h-11 items-center gap-2 border-b border-border px-4 py-1 text-sm text-muted-foreground">
                        <label className="inline-flex min-h-11 cursor-pointer items-center gap-2">
                          <Checkbox
                            checked={allVisibleSelected}
                            onCheckedChange={(c) => {
                              if (c) {
                                setSelectedLineIds(new Set(selectableOpenIds));
                              } else {
                                setSelectedLineIds(new Set());
                              }
                            }}
                            aria-label={t('selectAll')}
                          />
                          <span>{t('selectAll')}</span>
                        </label>
                      </div>
                    );
                  })()}
                {(() => {
                  const renderBankRow = (line: BankLine) => {
                    const lineConfidence = canImport ? bankLineConfidenceOf(line, matchByLine, matchGroupsReady) : null;
                    return (
                <TableRow key={line.id} {...getBankRowProps(line.id)}>
                  {canImport && (
                    <TableCell>
                      {line.state.status === 'open' && !isZeroAmount(line.amount) && (
                        <label className="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center">
                          <Checkbox
                            checked={selectedLineIds.has(line.id)}
                            disabled={!selectedLineIds.has(line.id) && activeSelectedCount >= 50}
                            onCheckedChange={(c) => {
                              const next = new Set([...selectedLineIds].filter((id) => openBankLineIdSet.has(id)));
                              if (c) {
                                if (next.size < 50) next.add(line.id);
                              } else {
                                next.delete(line.id);
                              }
                              setSelectedLineIds(next);
                            }}
                            aria-label={t('selectRowFor', {
                              date: f.date(line.date),
                              amount: f.money(line.amount.replace(/^-/, '')),
                            })}
                          />
                        </label>
                      )}
                    </TableCell>
                  )}
                  <TableCell data-label={t('columns.date')} className="text-muted-foreground tabular-nums">{f.date(line.date)}</TableCell>
                  <TableCell data-label={t('columns.reference')} className="font-mono text-xs">{line.reference ?? ''}</TableCell>
                  <TableCell className="text-foreground">
                    {line.description}
                    {(() => {
                      const req = requestsByLine.get(line.id);
                      if (!req) return null;
                      const isMatched = req.item_status === 'matched' || req.status === 'completed';
                      const isReceived = !isMatched && (req.item_status === 'received' || req.receivedCount > 0);
                      const isOverdue = !isMatched && !isReceived && req.due_date < todayYmd;
                      const canManageLink = canImport && req.status !== 'completed' && req.status !== 'cancelled';
                      return (
                        <>
                          <Badge
                            variant={isMatched ? 'success' : isReceived ? 'secondary' : isOverdue ? 'destructive' : 'warning'}
                            className="ml-2"
                          >
                            {isMatched
                              ? t('doc_req_matched')
                              : isReceived
                                ? t('doc_req_received')
                                : isOverdue
                                  ? t('doc_req_overdue')
                                  : t('doc_req_pending')}
                          </Badge>
                          {canManageLink && (
                            <div
                              className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground"
                              data-testid="bank-line-doc-req-actions"
                            >
                              {req.hasActiveLink ? (
                                <>
                                  <span className="tabular-nums">
                                    {t('doc_req_link_quota', {
                                      uploaded: String(req.uploadCount),
                                      max: String(req.maxUploads),
                                    })}
                                  </span>
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    className="min-h-11"
                                    aria-label={t('doc_req_rotate_link_for', { recipient: req.recipient_name })}
                                    disabled={rotateLinkMutation.isPending || revokeLinkMutation.isPending}
                                    onClick={(e) => {
                                      rotateTriggerRef.current = e.currentTarget;
                                      setConfirmRotateRequest(req);
                                    }}
                                  >
                                    {t('doc_req_rotate_link')}
                                  </Button>
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    className="min-h-11 text-destructive"
                                    aria-label={t('doc_req_revoke_link_for', { recipient: req.recipient_name })}
                                    disabled={rotateLinkMutation.isPending || revokeLinkMutation.isPending}
                                    onClick={(e) => {
                                      revokeTriggerRef.current = e.currentTarget;
                                      setConfirmRevokeRequest(req);
                                    }}
                                  >
                                    {t('doc_req_revoke_link')}
                                  </Button>
                                </>
                              ) : (
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  className="min-h-11"
                                  aria-label={t('doc_req_generate_link_for', { recipient: req.recipient_name })}
                                  disabled={rotateLinkMutation.isPending || revokeLinkMutation.isPending}
                                  onClick={(e) => {
                                    rotateTriggerRef.current = e.currentTarget;
                                    setConfirmRotateRequest(req);
                                  }}
                                >
                                  {t('doc_req_generate_link')}
                                </Button>
                              )}
                            </div>
                          )}
                        </>
                      );
                    })()}
                    {line.ambiguous && (
                      <Badge variant="warning" className="ml-2">
                        {t('status.ambiguous')}
                      </Badge>
                    )}
                    {lineConfidence && (
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5" data-testid="bank-line-confidence">
                        <ConfidenceTierBadge
                          tier={lineConfidence.confidenceTier}
                          score={lineConfidence.confidenceScore}
                        />
                        <ConfidenceReasonChips reasons={lineConfidence.confidenceReasons} />
                      </div>
                    )}
                    {openOutflowLines.has(line.id) && (
                      <BankPayrollLine
                        slug={slug}
                        line={line}
                        bankAccount={account}
                        candidates={payrollMatches.isError ? [] : (payrollCandidatesByLine.get(line.id) ?? [])}
                      />
                    )}
                    {openOutflowLines.has(line.id) && (
                      <BankSupplierLine
                        slug={slug}
                        line={line}
                        match={supplierMatches.isError ? null : (supplierMatchByLine.get(line.id) ?? null)}
                      />
                    )}
                    {!isGlobalOrg && openInflowLines.has(line.id) && (
                      <BankSignDepositLine
                        line={line}
                        candidates={signDepositCandidatesByLine.get(line.id) ?? []}
                        onPrepareProposal={(pickedLine: BankLine, candidate: BankSignDepositCandidate) => {
                          setEntering(null);
                          setEnteringTransfer(null);
                          setEnteringDeposit({
                            bankAccount: account,
                            line: pickedLine,
                            voucher: {
                              type: candidate.voucherType,
                              date: pickedLine.date,
                              amount: candidate.amount,
                              description: `${candidate.memoToken} - ${candidate.title}`.slice(0, 300),
                              counterAccount: candidate.suggestedCreditAccount,
                            },
                            suggested: null,
                            candidates: [],
                          });
                        }}
                      />
                    )}
                    {openLineSet.has(line.id) && (
                      <BankInternalTransferLine
                        line={line}
                        match={internalTransferByLine.get(line.id)}
                        isInternational={isGlobalOrg}
                        onPreparePair={(pickedLine: BankLine, pair: BankInternalTransferCandidate) => {
                          setEntering(null);
                          setEnteringDeposit(null);
                          const isOutflow = pickedLine.amount.startsWith('-');
                          setEnteringTransfer({
                            fromLine: {
                              bankAccount: account,
                              line: pickedLine,
                              voucher: {
                                type: isOutflow ? 'bank_debit' : 'bank_credit',
                                date: pickedLine.date,
                                amount: pair.amount,
                                description: t('internalTransfer.defaultDescription'),
                                counterAccount: pair.counterBankAccount,
                              },
                              suggested: null,
                              candidates: [],
                            },
                            counterBankLine: {
                              id: pair.counterBankLineId,
                              bankAccount: pair.counterBankAccount,
                              date: pair.counterDate,
                            },
                          });
                        }}
                        onPrepareCash={(pickedLine: BankLine, cash: BankCashTransferCandidate) => {
                          setEntering(null);
                          setEnteringDeposit(null);
                          const isOutflow = pickedLine.amount.startsWith('-');
                          setEnteringTransfer({
                            fromLine: {
                              bankAccount: account,
                              line: pickedLine,
                              voucher: {
                                type: isOutflow ? 'bank_debit' : 'bank_credit',
                                date: pickedLine.date,
                                amount: cash.amount,
                                description:
                                  cash.kind === 'cash_deposit'
                                    ? t('internalTransfer.cashDepositDescription')
                                    : t('internalTransfer.cashWithdrawalDescription'),
                                counterAccount: cash.counterAccount,
                              },
                              suggested: null,
                              candidates: [],
                            },
                          });
                        }}
                      />
                    )}
                    {canImport && line.state.status === 'open' && !isZeroAmount(line.amount) && (
                      <BankFeeSettlementBanner
                        candidates={feeSettlementCandidates.isError ? [] : (feeCandidatesByLine.get(line.id) ?? [])}
                        canMatch={canImport}
                        aiEnabled={financeAiOn}
                        onSelect={(candidate, trigger) => {
                          feeTriggerRef.current = trigger;
                          setFeeSettlementTarget(candidate);
                        }}
                      />
                    )}
                    {canImport && line.state.status === 'open' && !isZeroAmount(line.amount) && (
                      <BankMultiMatchPanel slug={slug} line={line} otherLines={openBankLines} />
                    )}
                  </TableCell>
                  <TableCell data-label={t('columns.moneyIn')} className={NUM}>{line.amount.startsWith('-') ? '' : f.money(line.amount)}</TableCell>
                  <TableCell data-label={t('columns.moneyOut')} className={NUM}>{line.amount.startsWith('-') ? f.money(line.amount.slice(1)) : ''}</TableCell>
                  <TableCell data-label={t('columns.balance')} className={NUM}>{line.balance === null ? '' : f.money(line.balance)}</TableCell>
                  <TableCell className="text-xs">
                    <LineState
                      slug={slug}
                      line={line}
                      canEnter={canImport}
                      onEnter={() => {
                        setEnteringDeposit(null);
                        setEnteringTransfer(null);
                        setLinking(null);
                        setEntering(line);
                      }}
                      onLink={() => {
                        setEntering(null);
                        setEnteringDeposit(null);
                        setEnteringTransfer(null);
                        setLinking(line);
                      }}
                    />
                  </TableCell>
                </TableRow>
                    );
                  };
                  const sharedHead = canImport
                    ? ['', t('columns.date'), t('columns.reference'), t('columns.description'), t('columns.moneyIn'), t('columns.moneyOut'), t('columns.balance'), t('voucherColumn')]
                    : [t('columns.date'), t('columns.reference'), t('columns.description'), t('columns.moneyIn'), t('columns.moneyOut'), t('columns.balance'), t('voucherColumn')];
                  const sharedNumeric = canImport ? [4, 5, 6] : [3, 4, 5];
                  const inflowTotals = summarizeBankStatementTotals(inflowLines);
                  const outflowTotals = summarizeBankStatementTotals(outflowLines);

                  return (
                    <div className="divide-y divide-border" data-testid="bank-split-tables">
                      {showInflows && (
                        <section
                          aria-label={t('splitTables.inflowsRegion')}
                          data-testid="bank-inflows-section"
                          className="min-w-0"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-success/5 px-4 py-2.5">
                            <h3 className="text-xs font-semibold text-foreground">
                              {t('splitTables.inflowsTitle')}
                            </h3>
                            <span className="text-xs font-medium text-success tabular-nums" data-testid="bank-inflows-subtotal">
                              {t('splitTables.inflowsSummary', {
                                count: inflowLines.length,
                                total: f.money(inflowTotals.inflow),
                              })}
                            </span>
                          </div>
                          {inflowLines.length === 0 ? (
                            <p className="px-4 py-4 text-xs text-muted-foreground" data-testid="bank-inflows-empty">
                              {t('splitTables.inflowsEmpty')}
                            </p>
                          ) : (
                            <DataTable
                              stacked
                              numeric={sharedNumeric}
                              head={sharedHead}
                              foot={
                                <TableRow>
                                  <TableCell className="text-foreground" colSpan={canImport ? 4 : 3}>
                                    {t('total')}
                                  </TableCell>
                                  <TableCell data-label={t('columns.moneyIn')} className={NUM}>
                                    {f.money(inflowTotals.inflow)}
                                  </TableCell>
                                  <TableCell />
                                  <TableCell />
                                  <TableCell />
                                </TableRow>
                              }
                            >
                              {inflowLines.map(renderBankRow)}
                            </DataTable>
                          )}
                        </section>
                      )}

                      {showOutflows && (
                        <section
                          aria-label={t('splitTables.outflowsRegion')}
                          data-testid="bank-outflows-section"
                          className="min-w-0"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-destructive/5 px-4 py-2.5">
                            <h3 className="text-xs font-semibold text-foreground">
                              {t('splitTables.outflowsTitle')}
                            </h3>
                            <span className="text-xs font-medium text-destructive tabular-nums" data-testid="bank-outflows-subtotal">
                              {t('splitTables.outflowsSummary', {
                                count: outflowLines.length,
                                total: f.money(outflowTotals.outflow),
                              })}
                            </span>
                          </div>
                          {outflowLines.length === 0 ? (
                            <p className="px-4 py-4 text-xs text-muted-foreground" data-testid="bank-outflows-empty">
                              {t('splitTables.outflowsEmpty')}
                            </p>
                          ) : (
                            <DataTable
                              stacked
                              numeric={sharedNumeric}
                              head={sharedHead}
                              foot={
                                <TableRow>
                                  <TableCell className="text-foreground" colSpan={canImport ? 4 : 3}>
                                    {t('total')}
                                  </TableCell>
                                  <TableCell />
                                  <TableCell data-label={t('columns.moneyOut')} className={NUM}>
                                    {f.money(outflowTotals.outflow)}
                                  </TableCell>
                                  <TableCell />
                                  <TableCell />
                                </TableRow>
                              }
                            >
                              {outflowLines.map(renderBankRow)}
                            </DataTable>
                          )}
                        </section>
                      )}

                      {showZero && zeroLines.length > 0 && (
                        <section
                          aria-label={t('splitTables.otherRegion')}
                          data-testid="bank-zero-section"
                          className="min-w-0"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/30 px-4 py-2.5">
                            <h3 className="text-xs font-semibold text-foreground">
                              {t('splitTables.otherTitle')}
                            </h3>
                            <span className="text-xs text-muted-foreground tabular-nums">
                              {t('splitTables.otherSummary', { count: zeroLines.length })}
                            </span>
                          </div>
                          <DataTable stacked numeric={sharedNumeric} head={sharedHead}>
                            {zeroLines.map(renderBankRow)}
                          </DataTable>
                        </section>
                      )}
                    </div>
                  );
                })()}
              </div>
            ) : null}
          </Card>
        </>
      )}

      {(() => {
        const selectedOpenLines = openBankLines.filter((l) => selectedLineIds.has(l.id));
        if (selectedOpenLines.length === 0) return null;
        return (
          <>
            <StickyActionBar>
              <Button className="h-auto min-h-11 max-w-full whitespace-normal py-2" onClick={() => setDocumentRequestDrawerOpen(true)}>
                {t('document_request_action', { count: String(selectedOpenLines.length), max: '50' })}
              </Button>
            </StickyActionBar>
            {documentRequestDrawerOpen && entity.legalEntityId && (
              <DocumentRequestDrawer
                bankLines={selectedOpenLines}
                legalEntityId={entity.legalEntityId}
                open={documentRequestDrawerOpen}
                onOpenChange={setDocumentRequestDrawerOpen}
              />
            )}
          </>
        );
      })()}
      {entity.legalEntityId && (
        <DocumentRequestListPanel
          key={entity.legalEntityId}
          slug={slug}
          legalEntityId={entity.legalEntityId}
          open={docRequestsPanelOpen}
          onOpenChange={(next) => {
            setDocRequestsPanelOpen(next);
            if (!next && search.docRequests === 'open') {
              void navigate({
                to: '/$slug/bank',
                params: { slug },
                search: (prev: { account?: string; month?: string; docRequests?: 'open' }) => {
                  const { docRequests: _omit, ...rest } = prev;
                  return rest;
                },
                replace: true,
              });
            }
          }}
          canManage={canImport}
          triggerRef={docRequestsTriggerRef}
        />
      )}
      <ConfirmDialog
        open={confirmRotateRequest !== null}
        onOpenChange={(next) => {
          if (!next) setConfirmRotateRequest(null);
        }}
        finalFocus={() => (rotateTriggerRef.current?.isConnected ? rotateTriggerRef.current : true)}
        title={confirmRotateRequest?.hasActiveLink ? t('doc_req_rotate_confirm_title') : t('doc_req_generate_confirm_title')}
        description={
          confirmRotateRequest?.hasActiveLink
            ? t('doc_req_rotate_confirm_desc', { recipient: confirmRotateRequest.recipient_name })
            : t('doc_req_generate_confirm_desc', { recipient: confirmRotateRequest?.recipient_name ?? '' })
        }
        confirm={confirmRotateRequest?.hasActiveLink ? t('doc_req_rotate_link') : t('doc_req_generate_link')}
        onConfirm={() => {
          if (confirmRotateRequest) rotateLinkMutation.mutate(confirmRotateRequest);
        }}
      />

      <ConfirmDialog
        open={confirmRevokeRequest !== null}
        onOpenChange={(next) => {
          if (!next) setConfirmRevokeRequest(null);
        }}
        finalFocus={() => (revokeTriggerRef.current?.isConnected ? revokeTriggerRef.current : true)}
        destructive
        title={t('doc_req_revoke_confirm_title')}
        description={t('doc_req_revoke_confirm_desc', { recipient: confirmRevokeRequest?.recipient_name ?? '' })}
        confirm={t('doc_req_revoke_link')}
        onConfirm={() => {
          if (confirmRevokeRequest) revokeLinkMutation.mutate(confirmRevokeRequest);
        }}
      />
      <BankFeeSettlementDialog
        candidate={feeSettlementTarget}
        accounts={accounts.data ?? []}
        legalEntityId={entity.legalEntityId}
        open={feeSettlementTarget !== null}
        onOpenChange={(next) => {
          if (!next) setFeeSettlementTarget(null);
        }}
        finalFocus={() => (feeTriggerRef.current?.isConnected ? feeTriggerRef.current : true)}
        onSuccess={(result, candidate) => {
          const invoiceRef = formatInvoiceRef(candidate.invoiceSeries, candidate.invoiceNumber);
          setQueuedFeeProposal({
            proposalId: result.proposalId,
            invoiceRef,
            feeAmount: result.feeAmount,
            feeAccount: result.feeAccount,
          });
          toast(t('feeSettlement.queuedToast', { invoice: invoiceRef }), 'success');
        }}
      />
      <ShortcutLegendDialog
        open={bankLegendOpen}
        onOpenChange={setBankLegendOpen}
        shortcuts={bankShortcutEntries}
        finalFocus={() => (bankLegendTriggerRef.current?.isConnected ? bankLegendTriggerRef.current : true)}
      />
    </PageCanvas>
  );
}
