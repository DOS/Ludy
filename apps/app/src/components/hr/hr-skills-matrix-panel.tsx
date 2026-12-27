// SPDX-License-Identifier: AGPL-3.0-only
// Stage 47 S47-3 (#13212): Employee x Skill/Category readiness matrix panel, deterministic 4-check compliance strip,
// formula-safe UTF-8 BOM CSV export, and strict UUID-validated evidence file preview helper.
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_CERTIFICATE_CATEGORIES,
  HR_CERTIFICATE_RECORD_KINDS,
  type HrCertificateCategory,
  type HrCertificateDeterministicCheck,
  type HrCertificateRecordKind,
  type HrDepartmentView,
  type HrSkillsMatrixCell,
  type HrSkillsMatrixCellStatus,
  type HrSkillsMatrixResult,
  type LegalEntity,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { ErrorText, TableSkeleton } from '../ui.tsx';
import { useFormat, useLocaleSetting } from '../../i18n/provider.tsx';
import { errorMessage, fetchFile, orpc } from '../../lib/api.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_TARGET = 'max-md:min-h-11';
const UTF8_BOM = '\uFEFF';
const STRICT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Strip leading whitespace, control chars, and format/invisible chars (e.g. BOM, ZWSP, LRM/RLM) before checking
// spreadsheet formula triggers so obfuscated payloads like "\u200b=cmd|..." are still neutralized.
const LEADING_IGNORABLE_RE = /^[\s\p{C}\p{Cf}\u00a0\u1680\u2000-\u200f\u2028\u2029\u202f\u205f\u2060-\u206f\u3000\ufeff]+/gu;
const FORMULA_TRIGGER_RE = /^[=+\-@\t\r]/;
const INLINE_PREVIEW_MIME_ALLOWLIST = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
]);

export function safeCertificateFileHref(fileId: string | null | undefined): string | null {
  if (typeof fileId !== 'string') return null;
  const trimmed = fileId.trim();
  if (!STRICT_UUID_RE.test(trimmed)) return null;
  return `/api/files/${trimmed.toLowerCase()}`;
}

export async function previewCertificateFile(
  fileId: string | null | undefined,
  filename?: string,
  isStale?: () => boolean,
): Promise<void> {
  const safeHref = safeCertificateFileHref(fileId);
  if (!safeHref || typeof fileId !== 'string') return;
  const cleanId = fileId.trim().toLowerCase();
  const win = typeof window !== 'undefined' && typeof window.open === 'function' ? window.open('', '_blank') : null;
  if (win) {
    win.opener = null;
  }
  let blob: Blob;
  try {
    blob = await fetchFile(cleanId);
  } catch (err) {
    win?.close();
    throw err;
  }
  if (isStale?.()) {
    win?.close();
    return;
  }
  const normalizedMime = blob.type.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  const canPreviewInline = INLINE_PREVIEW_MIME_ALLOWLIST.has(normalizedMime);
  const url = URL.createObjectURL(blob);
  if (canPreviewInline && win && !win.closed) {
    win.location.href = url;
  } else {
    win?.close();
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename?.trim() || `certificate-evidence-${cleanId.slice(0, 8)}`;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    try {
      anchor.click();
    } finally {
      anchor.parentNode?.removeChild(anchor);
    }
  }
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function neutralizeSkillsMatrixFormula(raw: string): string {
  if (FORMULA_TRIGGER_RE.test(raw)) return `'${raw}`;
  const stripped = raw.replace(LEADING_IGNORABLE_RE, '');
  if (stripped.length > 0 && FORMULA_TRIGGER_RE.test(stripped)) {
    return `'${raw}`;
  }
  return raw;
}

export function escapeSkillsMatrixCsvCell(raw: string | null | undefined): string {
  const value = raw ?? '';
  const safe = neutralizeSkillsMatrixFormula(value);
  return `"${safe.replaceAll('"', '""')}"`;
}

export interface SkillsMatrixCsvLabels {
  employee: string;
  department: string;
  readinessPct: string;
  mandatoryProgress: string;
  mandatoryGaps: string;
  trainingHours: string;
  mandatoryTag: string;
  spofTag: string;
  missingEvidenceTag: string;
  statusLabels: Readonly<Record<HrSkillsMatrixCellStatus, string>>;
  proficiencyLabels: Readonly<Record<'beginner' | 'intermediate' | 'proficient' | 'expert', string>>;
}

export function buildSkillsMatrixCsv(
  matrix: HrSkillsMatrixResult,
  labels: SkillsMatrixCsvLabels,
): string {
  const headerCells = [
    labels.employee,
    labels.department,
    labels.readinessPct,
    labels.mandatoryProgress,
    labels.mandatoryGaps,
    labels.trainingHours,
    ...matrix.columns.map((col) => {
      const tags: string[] = [];
      if (col.isMandatory) tags.push(labels.mandatoryTag);
      if (col.singlePointOfFailure) tags.push(labels.spofTag);
      const suffix = tags.length > 0 ? ` [${tags.join(', ')}]` : '';
      return `${col.label}${suffix} (${col.coveragePct}%)`;
    }),
  ];

  const lines: string[] = [headerCells.map(escapeSkillsMatrixCsvCell).join(',')];

  for (const emp of matrix.employees) {
    const rowCells: string[] = [
      emp.employeeName,
      emp.departmentName ?? '',
      `${emp.readinessPct}%`,
      `${emp.mandatorySatisfied}/${emp.mandatoryTotal}`,
      String(emp.mandatoryGaps),
      emp.totalTrainingHours,
    ];
    for (const col of matrix.columns) {
      const cell = emp.cells[col.key];
      if (!cell || cell.status === 'missing') {
        rowCells.push(labels.statusLabels.missing);
        continue;
      }
      const parts: string[] = [labels.statusLabels[cell.status]];
      if (cell.proficiencyLevel) {
        parts.push(labels.proficiencyLabels[cell.proficiencyLevel]);
      }
      if (cell.expiresOn) {
        parts.push(cell.expiresOn);
      }
      if (cell.trainingHours) {
        parts.push(`${cell.trainingHours}h`);
      }
      if (!cell.hasEvidenceFile && (cell.isMandatory || cell.recordKind === 'certificate')) {
        parts.push(labels.missingEvidenceTag);
      }
      rowCells.push(parts.join(' | '));
    }
    lines.push(rowCells.map(escapeSkillsMatrixCsvCell).join(','));
  }

  return `${UTF8_BOM}${lines.join('\r\n')}`;
}

export function skillsMatrixCsvFilename(orgSlug: string | undefined, asOfDate: string): string {
  const cleanSlug = (orgSlug ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(asOfDate) ? asOfDate : 'export';
  return `${cleanSlug ? `${cleanSlug}-` : ''}hr-skills-matrix-${safeDate}.csv`;
}

export function downloadSkillsMatrixCsv(filename: string, csvContent: string): void {
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.append(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    URL.revokeObjectURL(url);
  }
}

const CHECK_BADGE_VARIANT: Record<
  HrCertificateDeterministicCheck['severity'],
  'destructive' | 'warning' | 'secondary'
> = {
  critical: 'destructive',
  warn: 'warning',
  info: 'secondary',
};

export function HrCertificateChecksStrip({
  checks,
}: {
  checks: readonly HrCertificateDeterministicCheck[];
}) {
  const t = useTranslations('hrEmployees.certificates');
  const f = useFormat();
  if (checks.length === 0) return null;

  return (
    <div
      className="space-y-2 rounded-md border bg-muted/15 p-3"
      data-testid="hr-cert-checks-strip"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-semibold text-foreground">{t('checksHeading')}</h3>
        <span className="text-xs text-subtle-foreground">{t('checksNoAiNote')}</span>
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        {checks.map((chk) => (
          <div
            key={chk.code}
            className="flex min-w-0 items-start gap-2 rounded-md border bg-background p-2.5 text-xs"
            data-testid={`hr-cert-check-${chk.code}`}
          >
            <Badge
              variant={CHECK_BADGE_VARIANT[chk.severity]}
              className="shrink-0 tabular-nums"
            >
              {t(`checkSeverity.${chk.severity}`)} · {f.number(chk.count)}
            </Badge>
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="font-medium text-foreground [overflow-wrap:anywhere]">
                {t(`checkCodes.${chk.code}`)}
              </div>
              <p className="text-subtle-foreground [overflow-wrap:anywhere]">{chk.message}</p>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

const CELL_BADGE_VARIANT: Record<
  HrSkillsMatrixCellStatus,
  'success' | 'warning' | 'destructive' | 'secondary' | 'outline'
> = {
  valid: 'success',
  expiring_soon: 'warning',
  expired: 'destructive',
  in_progress: 'secondary',
  enrolled: 'outline',
  missing: 'outline',
};

export function HrSkillsMatrixPanel({
  entities,
  departments = [],
  legalEntityId = '',
  onLegalEntityChange,
  orgSlug = '',
  initialMatrix = null,
  onSelectRecord,
}: {
  entities: readonly LegalEntity[];
  departments?: readonly HrDepartmentView[];
  legalEntityId?: string;
  onLegalEntityChange?: ((next: string) => void) | undefined;
  orgSlug?: string;
  initialMatrix?: HrSkillsMatrixResult | null;
  onSelectRecord?: ((recordId: string, cell: HrSkillsMatrixCell, employeeId: string) => void) | undefined;
}) {
  const t = useTranslations('hrEmployees.certificates');
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const language: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';

  const [prevOrgSlug, setPrevOrgSlug] = useState(orgSlug);
  const [selectedEntityId, setSelectedEntityId] = useState(legalEntityId);
  const [departmentId, setDepartmentId] = useState('');
  const [recordKind, setRecordKind] = useState<'' | HrCertificateRecordKind>('');
  const [category, setCategory] = useState<'' | HrCertificateCategory>('');
  const [mandatoryOnly, setMandatoryOnly] = useState(false);

  if (prevOrgSlug !== orgSlug) {
    setPrevOrgSlug(orgSlug);
    setSelectedEntityId(legalEntityId);
    setDepartmentId('');
    setRecordKind('');
    setCategory('');
    setMandatoryOnly(false);
  }

  const effectiveEntityId = onLegalEntityChange ? legalEntityId : (legalEntityId || selectedEntityId);
  const handleEntityChange = (next: string) => {
    if (onLegalEntityChange) {
      onLegalEntityChange(next);
    } else {
      setSelectedEntityId(next);
    }
  };
  const visibleDepartments = effectiveEntityId
    ? departments.filter((d) => d.legalEntityId === effectiveEntityId)
    : departments;
  const effectiveDepartmentId =
    departmentId && visibleDepartments.some((d) => d.id === departmentId) ? departmentId : '';

  const queryInput = {
    ...(effectiveEntityId ? { legalEntityId: effectiveEntityId } : {}),
    ...(effectiveDepartmentId ? { departmentId: effectiveDepartmentId } : {}),
    ...(recordKind ? { recordKind } : {}),
    ...(category ? { category } : {}),
    ...(mandatoryOnly ? { mandatoryOnly: true } : {}),
    language,
  };

  const isInitialFilterState =
    !effectiveEntityId && !effectiveDepartmentId && !recordKind && !category && !mandatoryOnly;

  const matrixQ = useQuery({
    ...orpc.hr.certificates.skillsMatrix.queryOptions({ input: queryInput }),
    ...ONCE,
    gcTime: 0,
    ...(initialMatrix && isInitialFilterState ? { initialData: initialMatrix } : {}),
  });

  const matrix: HrSkillsMatrixResult | undefined = matrixQ.data;

  const handleExportCsv = () => {
    if (!matrix) return;
    const csv = buildSkillsMatrixCsv(matrix, {
      employee: t('colEmployee'),
      department: t('matrix.colDepartment'),
      readinessPct: t('matrix.colReadiness'),
      mandatoryProgress: t('matrix.colMandatory'),
      mandatoryGaps: t('matrix.colGaps'),
      trainingHours: t('matrix.colHours'),
      mandatoryTag: t('mandatoryBadge'),
      spofTag: t('matrix.spofBadge'),
      missingEvidenceTag: t('missingEvidenceBadge'),
      statusLabels: {
        valid: t('matrix.cellStatuses.valid'),
        expiring_soon: t('matrix.cellStatuses.expiring_soon'),
        expired: t('matrix.cellStatuses.expired'),
        in_progress: t('matrix.cellStatuses.in_progress'),
        enrolled: t('matrix.cellStatuses.enrolled'),
        missing: t('matrix.cellStatuses.missing'),
      },
      proficiencyLabels: {
        beginner: t('proficiencyLevels.beginner'),
        intermediate: t('proficiencyLevels.intermediate'),
        proficient: t('proficiencyLevels.proficient'),
        expert: t('proficiencyLevels.expert'),
      },
    });
    downloadSkillsMatrixCsv(skillsMatrixCsvFilename(orgSlug, matrix.asOfDate), csv);
  };

  return (
    <div className="space-y-4" data-testid="hr-skills-matrix-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">{t('matrix.title')}</h3>
            {matrix && (
              <Badge variant="outline" data-testid="hr-matrix-pack-badge">
                {matrix.localizationPack === 'global'
                  ? t('matrix.packGlobal')
                  : t('matrix.packVn')}
              </Badge>
            )}
          </div>
          <p className="text-xs text-subtle-foreground [overflow-wrap:anywhere]">
            {matrix
              ? t('matrix.subtitleWithDate', {
                  date: f.date(matrix.asOfDate),
                  timezone: matrix.orgTimezone,
                })
              : t('matrix.subtitle')}
          </p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={PHONE_TARGET}
          disabled={!matrix || matrix.employees.length === 0}
          onClick={handleExportCsv}
          data-testid="hr-matrix-export-csv-btn"
        >
          {t('matrix.exportCsvBtn')}
        </Button>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {entities.length > 1 && (
          <div className="space-y-1">
            <Label htmlFor="hr-matrix-entity-filter" className="text-xs">
              {t('filterEntityAria')}
            </Label>
            <NativeSelect
              id="hr-matrix-entity-filter"
              className={PHONE_TARGET}
              value={effectiveEntityId}
              onChange={(ev) => handleEntityChange(ev.target.value)}
              data-testid="hr-matrix-entity-filter"
            >
              <NativeSelectOption value="">{t('allEntities')}</NativeSelectOption>
              {entities.map((ent) => (
                <NativeSelectOption key={ent.id} value={ent.id}>
                  {ent.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        {visibleDepartments.length > 0 && (
          <div className="space-y-1">
            <Label htmlFor="hr-matrix-dept-filter" className="text-xs">
              {t('matrix.filterDepartmentAria')}
            </Label>
            <NativeSelect
              id="hr-matrix-dept-filter"
              className={PHONE_TARGET}
              value={effectiveDepartmentId}
              onChange={(ev) => setDepartmentId(ev.target.value)}
              data-testid="hr-matrix-dept-filter"
            >
              <NativeSelectOption value="">{t('matrix.allDepartments')}</NativeSelectOption>
              {visibleDepartments.map((dept) => (
                <NativeSelectOption key={dept.id} value={dept.id}>
                  {dept.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
        <div className="space-y-1">
          <Label htmlFor="hr-matrix-kind-filter" className="text-xs">
            {t('filterRecordKindAria')}
          </Label>
          <NativeSelect
            id="hr-matrix-kind-filter"
            className={PHONE_TARGET}
            value={recordKind}
            onChange={(ev) => setRecordKind(ev.target.value as '' | HrCertificateRecordKind)}
            data-testid="hr-matrix-kind-filter"
          >
            <NativeSelectOption value="">{t('allRecordKinds')}</NativeSelectOption>
            {HR_CERTIFICATE_RECORD_KINDS.map((kind) => (
              <NativeSelectOption key={kind} value={kind}>
                {t(`recordKinds.${kind}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="hr-matrix-cat-filter" className="text-xs">
            {t('filterCategoryAria')}
          </Label>
          <NativeSelect
            id="hr-matrix-cat-filter"
            className={PHONE_TARGET}
            value={category}
            onChange={(ev) => setCategory(ev.target.value as '' | HrCertificateCategory)}
            data-testid="hr-matrix-cat-filter"
          >
            <NativeSelectOption value="">{t('allCategories')}</NativeSelectOption>
            {HR_CERTIFICATE_CATEGORIES.map((cat) => (
              <NativeSelectOption key={cat} value={cat}>
                {t(`categories.${cat}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="xs"
          variant={mandatoryOnly ? 'default' : 'outline'}
          aria-pressed={mandatoryOnly}
          className={PHONE_TARGET}
          onClick={() => setMandatoryOnly((cur) => !cur)}
          data-testid="hr-matrix-mandatory-toggle"
        >
          {t('matrix.mandatoryOnlyBtn')}
        </Button>
      </div>

      {matrix && (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6" data-testid="hr-matrix-summary">
          <div className="rounded-md border bg-muted/15 p-2.5 text-xs">
            <div className="text-subtle-foreground">{t('matrix.kpiOverallCoverage')}</div>
            <div className="mt-1 text-base font-semibold tabular-nums text-foreground">
              {matrix.summary.overallCoveragePct}%
            </div>
          </div>
          <div className="rounded-md border bg-muted/15 p-2.5 text-xs">
            <div className="text-subtle-foreground">{t('matrix.kpiMandatoryCoverage')}</div>
            <div className="mt-1 text-base font-semibold tabular-nums text-foreground">
              {matrix.summary.mandatoryCoveragePct}%
            </div>
          </div>
          <div className="rounded-md border bg-muted/15 p-2.5 text-xs">
            <div className="text-subtle-foreground">{t('matrix.kpiMandatoryGaps')}</div>
            <div className="mt-1 text-base font-semibold tabular-nums text-foreground">
              {f.number(matrix.summary.mandatoryGapCount)}
            </div>
          </div>
          <div className="rounded-md border bg-muted/15 p-2.5 text-xs">
            <div className="text-subtle-foreground">{t('matrix.kpiMissingEvidence')}</div>
            <div className="mt-1 text-base font-semibold tabular-nums text-foreground">
              {f.number(matrix.summary.missingEvidenceCount)}
            </div>
          </div>
          <div className="rounded-md border bg-muted/15 p-2.5 text-xs">
            <div className="text-subtle-foreground">{t('matrix.kpiSpof')}</div>
            <div className="mt-1 text-base font-semibold tabular-nums text-foreground">
              {f.number(matrix.summary.singlePointOfFailureCount)}
            </div>
          </div>
          <div className="rounded-md border bg-muted/15 p-2.5 text-xs">
            <div className="text-subtle-foreground">{t('matrix.kpiTrainingHours')}</div>
            <div className="mt-1 text-base font-semibold tabular-nums text-foreground">
              {matrix.summary.totalTrainingHours}h
            </div>
          </div>
        </div>
      )}

      {matrix && <HrCertificateChecksStrip checks={matrix.deterministicChecks} />}

      {matrixQ.isPending && !matrix ? (
        <TableSkeleton columns={5} rows={4} />
      ) : matrixQ.error ? (
        <ErrorText>{errorMessage(matrixQ.error)}</ErrorText>
      ) : !matrix || matrix.employees.length === 0 ? (
        <p className="text-sm text-subtle-foreground" data-testid="hr-matrix-empty-employees">
          {t('matrix.emptyEmployees')}
        </p>
      ) : matrix.columns.length === 0 ? (
        <p className="text-sm text-subtle-foreground" data-testid="hr-matrix-empty-columns">
          {t('matrix.emptyColumns')}
        </p>
      ) : (
        <div className="overflow-x-auto rounded-md border">
          <Table className="min-w-[680px] text-xs" data-testid="hr-skills-matrix-table">
            <TableHeader>
              <TableRow>
                <TableHead scope="col" className="min-w-[180px]">
                  {t('colEmployee')}
                </TableHead>
                <TableHead scope="col" className="min-w-[110px] text-right">
                  {t('matrix.colReadiness')}
                </TableHead>
                {matrix.columns.map((col) => (
                  <TableHead key={col.key} scope="col" className="min-w-[140px] whitespace-normal align-top">
                    <div className="space-y-1">
                      <div className="font-medium text-foreground [overflow-wrap:anywhere]">{col.label}</div>
                      <div className="flex flex-wrap items-center gap-1">
                        <span className="text-subtle-foreground tabular-nums">{col.coveragePct}%</span>
                        {col.isMandatory && (
                          <Badge variant="outline">{t('mandatoryBadge')}</Badge>
                        )}
                        {col.singlePointOfFailure && (
                          <Badge variant="warning" data-testid="hr-matrix-spof-badge">
                            {t('matrix.spofBadge')}
                          </Badge>
                        )}
                      </div>
                    </div>
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {matrix.employees.map((emp) => (
                <TableRow key={emp.employeeId} data-testid="hr-matrix-row">
                  <TableCell className="min-w-0 whitespace-normal align-top">
                    <div className="font-medium text-foreground [overflow-wrap:anywhere]">
                      {emp.employeeName}
                    </div>
                    {emp.departmentName && (
                      <div className="text-xs text-subtle-foreground [overflow-wrap:anywhere]">
                        {emp.departmentName}
                      </div>
                    )}
                    <div className="mt-0.5 text-xs text-subtle-foreground tabular-nums">
                      {t('matrix.hoursInline', { hours: emp.totalTrainingHours })}
                    </div>
                  </TableCell>
                  <TableCell className="text-right align-top tabular-nums">
                    <div className="font-medium text-foreground">{emp.readinessPct}%</div>
                    {emp.mandatoryTotal > 0 && (
                      <div className="text-subtle-foreground">
                        {emp.mandatorySatisfied}/{emp.mandatoryTotal}
                      </div>
                    )}
                    {emp.mandatoryGaps > 0 && (
                      <Badge variant="destructive" className="mt-1">
                        {t('matrix.gapCountBadge', { count: f.number(emp.mandatoryGaps) })}
                      </Badge>
                    )}
                  </TableCell>
                  {matrix.columns.map((col) => {
                    const cell = emp.cells[col.key];
                    if (!cell || cell.status === 'missing') {
                      return (
                        <TableCell key={col.key} className="align-top">
                          <Badge variant={col.isMandatory ? 'destructive' : 'outline'}>
                            {col.isMandatory
                              ? t('matrix.cellStatuses.missingMandatory')
                              : t('matrix.cellStatuses.missing')}
                          </Badge>
                        </TableCell>
                      );
                    }
                    const needsEvidence =
                      !cell.hasEvidenceFile && (cell.isMandatory || cell.recordKind === 'certificate');
                    const clickable = Boolean(onSelectRecord && cell.recordId);
                    const content = (
                      <div className="min-w-0 space-y-1 text-left">
                        <Badge variant={CELL_BADGE_VARIANT[cell.status]}>
                          {t(`matrix.cellStatuses.${cell.status}`)}
                        </Badge>
                        {cell.proficiencyLevel && (
                          <div className="text-subtle-foreground">
                            {t(`proficiencyLevels.${cell.proficiencyLevel}`)}
                          </div>
                        )}
                        {cell.expiresOn && (
                          <div className="text-subtle-foreground tabular-nums">
                            {f.date(cell.expiresOn)}
                          </div>
                        )}
                        {cell.trainingHours && (
                          <div className="text-subtle-foreground tabular-nums">
                            {cell.trainingHours}h
                          </div>
                        )}
                        {needsEvidence && (
                          <Badge variant="warning" data-testid="hr-matrix-missing-evidence-badge">
                            {t('missingEvidenceBadge')}
                          </Badge>
                        )}
                      </div>
                    );
                    return (
                      <TableCell key={col.key} className="align-top">
                        {clickable ? (
                          <button
                            type="button"
                            className={`w-full rounded-sm p-1 text-left hover:bg-muted/40 focus-visible:outline-2 focus-visible:outline-ring ${PHONE_TARGET}`}
                            onClick={() => onSelectRecord?.(cell.recordId!, cell, emp.employeeId)}
                            data-testid="hr-matrix-cell-btn"
                          >
                            {content}
                          </button>
                        ) : (
                          content
                        )}
                      </TableCell>
                    );
                  })}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}
