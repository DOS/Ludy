// SPDX-License-Identifier: AGPL-3.0-only
// 2-step Bulk Employee Excel/CSV Import & Selectable-Column Export modal panel (#5381 Stage 7D).
// Client parses .xlsx via browser readFirstSheet (Gate T12: zero untrusted Excel XML parsed in kernel)
// before calling hr.payroll.employees.bulkPreview and hr.payroll.employees.bulkCommit.
import { useMutation } from '@tanstack/react-query';
import { startTransition, useState, type ChangeEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_BULK_EXPORT_MAX_ROWS,
  HR_BULK_IMPORT_MAX_BYTES,
  HR_BULK_IMPORT_MAX_ROWS,
  HR_EMPLOYEE_DEFAULT_EXPORT_COLUMNS,
  HR_EMPLOYEE_EXPORT_COLUMNS,
  HR_EMPLOYEE_SENSITIVE_ID_COLUMNS,
  HR_EMPLOYEE_WAGE_COLUMNS,
  type HrBulkFileExportResult,
  type HrBulkFileFormat,
  type HrBulkImportCommitResult,
  type HrBulkImportPreviewResult,
  type HrBulkImportSourceRow,
  type HrEmployeeExportColumn,
  type LegalEntity,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { SheetBody, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { cn } from '@ludy/ui/lib/utils';
import { SCROLL_FRAME_FOCUS_CLASS, useHorizontalScrollFade } from './hr/hr-scroll-fade.ts';
import { HrBulkPreviewSkeleton } from './hr/hr-skeletons.tsx';
import { ErrorText } from './ui.tsx';
import { client, errorMessage } from '../lib/api.ts';
import { readFirstSheet } from '../lib/xlsx.ts';
import { toast } from '../lib/toast.ts';

export interface HrBulkExportSummary {
  exportedCount: number;
  limit: number;
  truncated: boolean;
}

export function resolveExportSummaryFromResult(
  res: Pick<HrBulkFileExportResult, 'rowCount' | 'exportedCount' | 'limit' | 'truncated'>,
): HrBulkExportSummary {
  const limit = res.limit ?? HR_BULK_EXPORT_MAX_ROWS;
  const exportedCount = res.exportedCount ?? res.rowCount;
  // Explicit server `truncated` flag wins (`false` even at exact 5,000 rows); if talking to an older server
  // during rollout where `truncated` is omitted, treat hitting `limit` as potentially truncated rather than silent.
  const truncated = res.truncated ?? exportedCount >= limit;
  return { exportedCount, limit, truncated };
}

export interface HrEmployeeBulkModalProps {
  entities: readonly LegalEntity[];
  onClose: () => void;
  onImported: () => Promise<void> | void;
  initialTab?: 'import' | 'export';
  initialExportSummary?: HrBulkExportSummary | null;
  inSheet?: boolean;
}

const PHONE_TARGET = 'max-md:min-h-11';
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';
const SENSITIVE_COL_SET = new Set<HrEmployeeExportColumn>([
  ...HR_EMPLOYEE_WAGE_COLUMNS,
  ...HR_EMPLOYEE_SENSITIVE_ID_COLUMNS,
]);

type BulkFieldKey = Exclude<keyof HrBulkImportSourceRow, 'rowNumber'>;

function foldHeader(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const XLSX_HEADER_MAP = new Map<string, BulkFieldKey>([
  ['ho va ten', 'displayName'],
  ['ho ten', 'displayName'],
  ['displayname', 'displayName'],
  ['display name', 'displayName'],
  ['full name', 'displayName'],
  ['name', 'displayName'],
  ['phap nhan', 'legalEntity'],
  ['legal entity', 'legalEntity'],
  ['legalentity', 'legalEntity'],
  ['mst phap nhan', 'legalEntity'],
  ['phong ban', 'department'],
  ['department', 'department'],
  ['chuc danh', 'jobTitle'],
  ['job title', 'jobTitle'],
  ['jobtitle', 'jobTitle'],
  ['vi tri', 'jobTitle'],
  ['email thanh vien', 'memberEmail'],
  ['member email', 'memberEmail'],
  ['memberemail', 'memberEmail'],
  ['email', 'memberEmail'],
  ['ngay sinh', 'birthDate'],
  ['birth date', 'birthDate'],
  ['birthdate', 'birthDate'],
  ['dob', 'birthDate'],
  ['dia chi', 'address'],
  ['address', 'address'],
  ['so cccd cmnd', 'identityNumber'],
  ['so cccd', 'identityNumber'],
  ['cccd', 'identityNumber'],
  ['cmnd', 'identityNumber'],
  ['identity number', 'identityNumber'],
  ['identitynumber', 'identityNumber'],
  ['ma so thue tncn', 'taxCode'],
  ['ma so thue', 'taxCode'],
  ['tax code', 'taxCode'],
  ['taxcode', 'taxCode'],
  ['so so bhxh', 'insuranceNumber'],
  ['so bhxh', 'insuranceNumber'],
  ['bhxh', 'insuranceNumber'],
  ['insurance number', 'insuranceNumber'],
  ['insurancenumber', 'insuranceNumber'],
  ['ma ngan hang', 'bankCode'],
  ['bank code', 'bankCode'],
  ['bankcode', 'bankCode'],
  ['so tai khoan', 'accountNumber'],
  ['account number', 'accountNumber'],
  ['accountnumber', 'accountNumber'],
  ['loai hop dong', 'contractType'],
  ['contract type', 'contractType'],
  ['contracttype', 'contractType'],
  ['hinh thuc hop dong', 'contractForm'],
  ['contract form', 'contractForm'],
  ['contractform', 'contractForm'],
  ['ngay hieu luc', 'effectiveFrom'],
  ['ngay vao lam', 'effectiveFrom'],
  ['effective from', 'effectiveFrom'],
  ['effectivefrom', 'effectiveFrom'],
  ['hire date', 'effectiveFrom'],
  ['thoi han thang', 'termMonths'],
  ['term months', 'termMonths'],
  ['termmonths', 'termMonths'],
  ['ngay het han hd', 'contractEndOn'],
  ['contract end on', 'contractEndOn'],
  ['contractendon', 'contractEndOn'],
  ['vung luong', 'region'],
  ['vung', 'region'],
  ['region', 'region'],
  ['bo phan hach toan', 'payFunction'],
  ['pay function', 'payFunction'],
  ['payfunction', 'payFunction'],
  ['hinh thuc tra luong', 'payBasis'],
  ['pay basis', 'payBasis'],
  ['paybasis', 'payBasis'],
  ['luong co ban', 'baseWage'],
  ['base wage', 'baseWage'],
  ['basewage', 'baseWage'],
  ['don gia gio', 'hourlyRate'],
  ['hourly rate', 'hourlyRate'],
  ['hourlyrate', 'hourlyRate'],
  ['don gia san pham', 'pieceRate'],
  ['piece rate', 'pieceRate'],
  ['piecerate', 'pieceRate'],
  ['gio chuan ngay', 'scheduledHoursPerDay'],
  ['scheduled hours per day', 'scheduledHoursPerDay'],
  ['scheduledhoursperday', 'scheduledHoursPerDay'],
  ['cu tru thue', 'taxResident'],
  ['tax resident', 'taxResident'],
  ['taxresident', 'taxResident'],
  ['lao dong nuoc ngoai', 'isForeign'],
  ['is foreign', 'isForeign'],
  ['isforeign', 'isForeign'],
  ['mien gpld', 'workPermitExempt'],
  ['work permit exempt', 'workPermitExempt'],
  ['workpermitexempt', 'workPermitExempt'],
  ['so gpld', 'workPermitNumber'],
  ['work permit number', 'workPermitNumber'],
  ['workpermitnumber', 'workPermitNumber'],
  ['han gpld', 'workPermitExpiresOn'],
  ['work permit expires on', 'workPermitExpiresOn'],
  ['workpermitexpireson', 'workPermitExpiresOn'],
]);

function downloadBase64File(fileName: string, mimeType: string, contentBase64: string): void {
  const binary = atob(contentBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export interface ParseBulkRowsMessages {
  maxRowsExceeded?: string;
}

export async function parseXlsxFileToBulkRows(
  bytes: Uint8Array,
  messages?: ParseBulkRowsMessages,
): Promise<HrBulkImportSourceRow[]> {
  const sheetRows = await readFirstSheet(bytes, { refuseMacros: true, refuseFormulas: true });
  const rowNumbers = [...sheetRows.keys()].sort((a, b) => a - b);
  if (rowNumbers.length < 2) return [];
  const headerRowNum = rowNumbers[0]!;
  const headerCells = sheetRows.get(headerRowNum)!;
  const colToKey = new Map<number, BulkFieldKey>();
  for (const [colIdx, cell] of headerCells.entries()) {
    const mapped = XLSX_HEADER_MAP.get(foldHeader(cell.value));
    if (mapped) colToKey.set(colIdx, mapped);
  }

  const rows: HrBulkImportSourceRow[] = [];
  for (const rowNo of rowNumbers.slice(1)) {
    const cells = sheetRows.get(rowNo)!;
    const item: HrBulkImportSourceRow = { rowNumber: rowNo };
    let hasValue = false;
    for (const [colIdx, key] of colToKey.entries()) {
      const val = cells.get(colIdx)?.value?.trim() ?? '';
      if (!val) continue;
      hasValue = true;
      if (key === 'termMonths' || key === 'taxResident' || key === 'isForeign' || key === 'workPermitExempt') {
        item[key] = val;
      } else {
        item[key] = val;
      }
    }
    if (hasValue) rows.push(item);
    if (rows.length > HR_BULK_IMPORT_MAX_ROWS) {
      throw new Error(messages?.maxRowsExceeded ?? `Exceeded maximum ${HR_BULK_IMPORT_MAX_ROWS} rows`);
    }
  }
  return rows;
}

export function HrEmployeeBulkModal({
  entities,
  onClose,
  onImported,
  initialTab = 'import',
  initialExportSummary = null,
  inSheet = false,
}: HrEmployeeBulkModalProps) {
  const t = useTranslations('hrEmployees.bulk');
  const tt = useTranslations('hrEmployees.toast');
  const defaultEntityId = entities.find((e) => e.isDefault)?.id ?? entities[0]?.id ?? '';

  const [tab, setTab] = useState<'import' | 'export'>(initialTab);
  const [importEntityId, setImportEntityId] = useState(defaultEntityId);
  const [preview, setPreview] = useState<HrBulkImportPreviewResult | null>(null);
  const [commitResult, setCommitResult] = useState<HrBulkImportCommitResult | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);

  const [exportFormat, setExportFormat] = useState<HrBulkFileFormat>('xlsx');
  const [exportEntityId, setExportEntityId] = useState('');
  const [exportStatus, setExportStatus] = useState<'' | 'active' | 'ended'>('');
  const [exportCols, setExportCols] = useState<HrEmployeeExportColumn[]>([...HR_EMPLOYEE_DEFAULT_EXPORT_COLUMNS]);
  const [exportSummary, setExportSummary] = useState<HrBulkExportSummary | null>(initialExportSummary);
  const scrollFade = useHorizontalScrollFade(preview?.previewRows.length ?? 0);

  const downloadTemplate = useMutation({
    mutationFn: (format: HrBulkFileFormat) => client.hr.payroll.employees.bulkTemplate({ format }),
    onSuccess: (res) => {
      downloadBase64File(res.fileName, res.mimeType, res.contentBase64);
      toast(t('templateDownloadedToast'), 'success');
    },
    onError: (err) => {
      toast(tt('actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const runPreview = useMutation({
    mutationFn: async (file: File) => {
      if (file.size === 0 || file.size > HR_BULK_IMPORT_MAX_BYTES) {
        throw new Error(t('fileTooLarge'));
      }
      const lower = file.name.toLowerCase();
      if (lower.endsWith('.xlsx')) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const rows = await parseXlsxFileToBulkRows(bytes, {
          maxRowsExceeded: t('maxRowsExceeded', { max: HR_BULK_IMPORT_MAX_ROWS }),
        });
        if (rows.length === 0) throw new Error(t('emptyRows'));
        return client.hr.payroll.employees.bulkPreview({
          fileType: 'xlsx',
          fileName: file.name,
          byteLength: file.size,
          rows,
          ...(importEntityId ? { defaultLegalEntityId: importEntityId } : {}),
        });
      }
      if (lower.endsWith('.csv')) {
        const csvText = await file.text();
        return client.hr.payroll.employees.bulkPreview({
          fileType: 'csv',
          fileName: file.name,
          byteLength: file.size,
          csvText,
          ...(importEntityId ? { defaultLegalEntityId: importEntityId } : {}),
        });
      }
      throw new Error(t('unsupportedFile'));
    },
    onSuccess: (data) => {
      setParseError(null);
      setCommitResult(null);
      setPreview(data);
      toast(t('previewReadyToast', { count: String(data.totalRows) }), 'success');
    },
    onError: (err) => {
      setPreview(null);
      setCommitResult(null);
      const msg = errorMessage(err);
      setParseError(msg);
      toast(tt('actionFailed', { message: msg }), 'error');
    },
  });

  const runCommit = useMutation({
    mutationFn: async () => {
      if (!preview || preview.errorCount > 0 || preview.commitRows.length === 0) {
        throw new Error(t('emptyRows'));
      }
      return client.hr.payroll.employees.bulkCommit({ rows: preview.commitRows });
    },
    onSuccess: async (res) => {
      setCommitResult(res);
      setPreview(null);
      toast(
        t('commitSuccess', {
          count: String(res.importedCount),
          linked: String(res.linkedMemberCount),
        }),
        'success',
      );
      await onImported();
    },
    onError: (err) => {
      toast(tt('actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const runExport = useMutation({
    mutationFn: () =>
      client.hr.payroll.employees.bulkExport({
        format: exportFormat,
        ...(exportEntityId ? { legalEntityId: exportEntityId } : {}),
        ...(exportStatus ? { status: exportStatus } : {}),
        columns: exportCols.length > 0 ? exportCols : [...HR_EMPLOYEE_DEFAULT_EXPORT_COLUMNS],
      }),
    onMutate: () => {
      setExportSummary(null);
    },
    onSuccess: (res) => {
      const summary = resolveExportSummaryFromResult(res);
      setExportSummary(summary);
      downloadBase64File(res.fileName, res.mimeType, res.contentBase64);
      toast(t('exportDone', { count: String(summary.exportedCount) }), 'success');
    },
    onError: (err) => {
      setExportSummary(null);
      toast(tt('actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const onFilePick = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || runPreview.isPending) return;
    setParseError(null);
    runPreview.mutate(file);
  };

  const toggleExportColumn = (col: HrEmployeeExportColumn) => {
    setExportCols((prev) => {
      if (prev.includes(col)) {
        if (prev.length === 1) return prev;
        return prev.filter((c) => c !== col);
      }
      return [...prev, col];
    });
  };

  const importBody = (
    <div className="space-y-4">
      <div className="rounded-md bg-muted/30 p-3">
        <p className="text-xs text-muted-foreground">{t('templateHint')}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            loading={downloadTemplate.isPending}
            onClick={() => downloadTemplate.mutate('xlsx')}
            data-testid="hr-bulk-template-xlsx"
          >
            {t('templateXlsx')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            loading={downloadTemplate.isPending}
            onClick={() => downloadTemplate.mutate('csv')}
            data-testid="hr-bulk-template-csv"
          >
            {t('templateCsv')}
          </Button>
        </div>
        {downloadTemplate.error && <ErrorText>{errorMessage(downloadTemplate.error)}</ErrorText>}
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        {entities.length > 0 && (
          <div className="space-y-1">
            <Label htmlFor="hr-bulk-default-entity">{t('defaultEntity')}</Label>
            <NativeSelect
              id="hr-bulk-default-entity"
              className={PHONE_SELECT_TARGET}
              value={importEntityId}
              onChange={(e) => setImportEntityId(e.target.value)}
              data-testid="hr-bulk-default-entity"
            >
              {entities.map((entity) => (
                <NativeSelectOption key={entity.id} value={entity.id}>
                  {entity.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        <div className="space-y-1">
          <Label htmlFor="hr-bulk-file-input">{t('fileLabel')}</Label>
          <Input
            id="hr-bulk-file-input"
            type="file"
            accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            className={PHONE_TARGET}
            disabled={runPreview.isPending}
            onChange={onFilePick}
            data-testid="hr-bulk-file-input"
          />
          <p className="text-xs text-muted-foreground">{t('fileHint')}</p>
        </div>
      </div>

      {runPreview.isPending && <HrBulkPreviewSkeleton />}
      {parseError && <ErrorText>{parseError}</ErrorText>}

      {commitResult && (
        <p className="rounded-md border border-primary/30 bg-primary/5 p-3 text-sm text-foreground" data-testid="hr-bulk-commit-success">
          {t('commitSuccess', { count: String(commitResult.importedCount), linked: String(commitResult.linkedMemberCount) })}
        </p>
      )}

      {preview && (
        <div className="space-y-3" data-testid="hr-bulk-preview">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">{t('summaryTotal', { count: String(preview.totalRows) })}</Badge>
            <Badge variant="success">{t('summaryValid', { count: String(preview.validCount) })}</Badge>
            <Badge variant={preview.errorCount > 0 ? 'destructive' : 'secondary'}>
              {t('summaryErrors', { count: String(preview.errorCount) })}
            </Badge>
          </div>

          {preview.errors.length > 0 && (
            <ul
              className="max-h-48 space-y-1 overflow-y-auto rounded-md border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive"
              data-testid="hr-bulk-errors"
            >
              {preview.errors.map((err, i) => (
                <li key={`${err.rowNumber}-${err.field}-${i}`}>
                  #{err.rowNumber} ({err.field}): {err.message}
                </li>
              ))}
            </ul>
          )}

          <div data-slot="table-scroll-frame" className={cn(SCROLL_FRAME_FOCUS_CLASS, 'bg-muted/30')}>
            <Table
              container={{
                ref: scrollFade.scrollRef,
                tabIndex: 0,
                role: 'group',
                'aria-label': t('previewTableAria'),
                onScroll: scrollFade.onScroll,
                style: scrollFade.maskStyle,
                className: scrollFade.unmaskedContainerClassName,
              }}
              className="min-w-[640px] text-xs"
            >
              <TableHeader>
                <TableRow className="bg-muted/40">
                  <TableHead scope="col">{t('colRow')}</TableHead>
                  <TableHead scope="col">{t('colName')}</TableHead>
                  <TableHead scope="col">{t('colEntity')}</TableHead>
                  <TableHead scope="col">{t('colDepartment')}</TableHead>
                  <TableHead scope="col">{t('colContract')}</TableHead>
                  <TableHead scope="col" className="text-right">{t('colWage')}</TableHead>
                  <TableHead scope="col">{t('colId')}</TableHead>
                  <TableHead scope="col">{t('colStatus')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {preview.previewRows.map((row) => (
                  <TableRow key={row.rowNumber} data-testid="hr-bulk-preview-row">
                    <TableCell className="tabular-nums">{row.rowNumber}</TableCell>
                    <TableCell className="font-medium text-foreground">{row.displayName || '-'}</TableCell>
                    <TableCell>{row.legalEntityName ?? '-'}</TableCell>
                    <TableCell>{row.departmentName ?? '-'}</TableCell>
                    <TableCell>{row.contractType ?? '-'}</TableCell>
                    <TableCell className="text-right tabular-nums">{row.baseWage ?? '-'}</TableCell>
                    <TableCell className="tabular-nums">{row.identityMasked ?? '-'}</TableCell>
                    <TableCell>
                      <Badge variant={row.valid ? 'success' : 'destructive'}>
                        {row.valid ? t('statusValid') : t('statusInvalid')}
                      </Badge>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              className={PHONE_TARGET}
              disabled={preview.errorCount > 0 || preview.commitRows.length === 0 || runCommit.isPending}
              loading={runCommit.isPending}
              onClick={() => runCommit.mutate()}
              data-testid="hr-bulk-commit"
            >
              {t('commitButton', { count: String(preview.commitRows.length) })}
            </Button>
            {runCommit.error && <ErrorText>{errorMessage(runCommit.error)}</ErrorText>}
          </div>
        </div>
      )}
    </div>
  );

  const exportBody = (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="space-y-1">
          <Label htmlFor="hr-bulk-export-format">{t('exportFormat')}</Label>
          <NativeSelect
            id="hr-bulk-export-format"
            className={PHONE_SELECT_TARGET}
            value={exportFormat}
            onChange={(e) => setExportFormat(e.target.value as HrBulkFileFormat)}
            data-testid="hr-bulk-export-format"
          >
            <NativeSelectOption value="xlsx">{t('formatXlsx')}</NativeSelectOption>
            <NativeSelectOption value="csv">{t('formatCsv')}</NativeSelectOption>
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-bulk-export-entity">{t('exportEntity')}</Label>
          <NativeSelect
            id="hr-bulk-export-entity"
            className={PHONE_SELECT_TARGET}
            value={exportEntityId}
            onChange={(e) => setExportEntityId(e.target.value)}
            data-testid="hr-bulk-export-entity"
          >
            <NativeSelectOption value="">{t('allEntities')}</NativeSelectOption>
            {entities.map((entity) => (
              <NativeSelectOption key={entity.id} value={entity.id}>
                {entity.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-bulk-export-status">{t('exportStatus')}</Label>
          <NativeSelect
            id="hr-bulk-export-status"
            className={PHONE_SELECT_TARGET}
            value={exportStatus}
            onChange={(e) => setExportStatus(e.target.value as '' | 'active' | 'ended')}
            data-testid="hr-bulk-export-status"
          >
            <NativeSelectOption value="">{t('allStatuses')}</NativeSelectOption>
            <NativeSelectOption value="active">{t('statusActive')}</NativeSelectOption>
            <NativeSelectOption value="ended">{t('statusEnded')}</NativeSelectOption>
          </NativeSelect>
        </div>
      </div>

      <div className="space-y-2" role="group" aria-labelledby="hr-bulk-export-cols-label">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Label id="hr-bulk-export-cols-label">{t('columnsLabel')}</Label>
          <div className="flex gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              onClick={() => setExportCols([...HR_EMPLOYEE_DEFAULT_EXPORT_COLUMNS])}
            >
              {t('selectSafeOnly')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              onClick={() => setExportCols([...HR_EMPLOYEE_EXPORT_COLUMNS])}
            >
              {t('selectAll')}
            </Button>
          </div>
        </div>
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {HR_EMPLOYEE_EXPORT_COLUMNS.map((col) => {
            const checked = exportCols.includes(col);
            const sensitive = SENSITIVE_COL_SET.has(col);
            return (
              <label
                key={col}
                className="flex min-h-11 cursor-pointer items-center justify-between gap-2 rounded-md bg-muted/30 px-2.5 py-1.5 text-xs text-foreground"
              >
                <span className="flex items-center gap-2">
                  <Checkbox
                    checked={checked}
                    onCheckedChange={() => toggleExportColumn(col)}
                    data-testid={`hr-bulk-col-${col}`}
                  />
                  {t(`columns.${col}`)}
                </span>
                {sensitive && <Badge variant="warning">{t('sensitiveColumnTag')}</Badge>}
              </label>
            );
          })}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="button"
          className={PHONE_TARGET}
          loading={runExport.isPending}
          onClick={() => runExport.mutate()}
          data-testid="hr-bulk-export-submit"
        >
          {t('exportButton')}
        </Button>
        {exportSummary !== null && (
          <span className="text-xs text-foreground" data-testid="hr-bulk-export-done">
            {t('exportDone', { count: String(exportSummary.exportedCount) })}
          </span>
        )}
        {runExport.error && <ErrorText>{errorMessage(runExport.error)}</ErrorText>}
      </div>

      {exportSummary?.truncated && (
        <Alert
          className="border-warning/40 bg-warning/10 text-foreground"
          data-testid="hr-bulk-export-truncated"
        >
          <AlertTitle>{t('exportTruncatedTitle')}</AlertTitle>
          <AlertDescription className="text-foreground">
            {t('exportTruncatedWarning', {
              exported: String(exportSummary.exportedCount),
              limit: String(exportSummary.limit),
            })}
          </AlertDescription>
        </Alert>
      )}
    </div>
  );

  const tabsContent = (
    <Tabs
      value={tab}
      onValueChange={(next) => startTransition(() => setTab(next as 'import' | 'export'))}
      className="space-y-4"
    >
      <TabsList
        variant="line"
        aria-label={t('title')}
        className="w-full justify-start overflow-x-auto border-b border-border pb-1.5"
      >
        <TabsTrigger
          value="import"
          className="max-md:min-h-11 flex-none px-3"
          data-testid="hr-bulk-tab-import"
        >
          {t('importTab')}
        </TabsTrigger>
        <TabsTrigger
          value="export"
          className="max-md:min-h-11 flex-none px-3"
          data-testid="hr-bulk-tab-export"
        >
          {t('exportTab')}
        </TabsTrigger>
      </TabsList>
      <TabsContent value="import">{tab === 'import' ? importBody : null}</TabsContent>
      <TabsContent value="export">{tab === 'export' ? exportBody : null}</TabsContent>
    </Tabs>
  );

  if (inSheet) {
    return (
      <>
        <SheetHeader>
          <SheetTitle>{t('title')}</SheetTitle>
          <SheetDescription>{t('subtitle')}</SheetDescription>
        </SheetHeader>
        <SheetBody className="space-y-4">
          {tabsContent}
        </SheetBody>
        <SheetFooter>
          <Button type="button" variant="ghost" className={PHONE_TARGET} onClick={onClose} data-testid="hr-bulk-close">
            {t('close')}
          </Button>
        </SheetFooter>
      </>
    );
  }

  return (
    <Card className="mb-6 block p-4" aria-label={t('title')} data-testid="hr-employee-bulk-modal">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-medium text-foreground">{t('title')}</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <Button type="button" variant="ghost" size="sm" className={PHONE_TARGET} onClick={onClose} data-testid="hr-bulk-close">
          {t('close')}
        </Button>
      </div>
      {tabsContent}
    </Card>
  );
}
