// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36D Slice 3 (#11628): On-demand metered @Vy Import Cleanup & Smart Column/Status
// Mapping card for ProjectImportDialog Step 2 (step2AssistSlot).
// Zero auto-spend on mount; strips emails, phones, URLs, and UUIDs client-side BEFORE calling
// orpc.projects.importAssist.vySuggest (which also enforces server-side redaction & bounds);
// clamps outputs strictly to closed enums; applies mappings ONLY on explicit user click;
// fenced against org switches, cache-epoch bumps, and import-session changes.
import { useMutation } from '@tanstack/react-query';
import {
  PROJECT_IMPORT_ASSIST_CELL_CHARS_MAX,
  PROJECT_IMPORT_ASSIST_FIELDS,
  PROJECT_IMPORT_ASSIST_HEADER_CHARS_MAX,
  PROJECT_IMPORT_ASSIST_HEADERS_MAX,
  PROJECT_IMPORT_ASSIST_SAMPLE_ROWS_MAX,
  PROJECT_IMPORT_ASSIST_STATUS_CHARS_MAX,
  PROJECT_IMPORT_ASSIST_STATUSES,
  PROJECT_IMPORT_ASSIST_STATUSES_MAX,
  type ProjectImportAssistAiState,
  type ProjectImportAssistConfidence,
  type ProjectImportAssistField,
  type ProjectImportAssistFormat,
  type ProjectImportAssistNoteSeverity,
  type ProjectImportAssistResult,
  type ProjectImportAssistStatus,
} from '@ludy/kernel-contract';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText, RowsSkeleton } from '../ui.tsx';

export interface ProjectImportVyAssistApplyPatch {
  columnMapping?: Record<string, ProjectImportAssistField>;
  statusMapping?: Record<string, ProjectImportAssistStatus>;
}

export interface ProjectImportVyAssistCardProps {
  format: string;
  headers: readonly string[];
  sampleRows: readonly (readonly string[])[];
  distinctStatuses: readonly string[];
  duplicateCount: number;
  overdueCount: number;
  totalRowCount?: number | undefined;
  columnMapping: Readonly<Record<string, string>>;
  statusMapping: Readonly<Record<string, string>>;
  onApplyMapping: (patch: ProjectImportVyAssistApplyPatch) => void;
  importSessionKey?: string | undefined;
  initialResult?: ProjectImportAssistResult | null | undefined;
  disabled?: boolean | undefined;
}

const ALLOWED_FIELD_SET: ReadonlySet<string> = new Set(PROJECT_IMPORT_ASSIST_FIELDS);
const ALLOWED_STATUS_SET: ReadonlySet<string> = new Set(PROJECT_IMPORT_ASSIST_STATUSES);

const CLIENT_EMAIL_RE =
  /(?:mailto:\s*)?(?<![\p{L}\p{N}_.%+-])[\p{L}\p{N}_%+-]+(?:\.[\p{L}\p{N}_%+-]+)*@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+(?![\p{L}\p{N}-])/giu;
const CLIENT_OBFUSCATED_EMAIL_RE =
  /\b[a-z0-9._%+-]+\s*(?:\[\s*at\s*\]|\(\s*at\s*\))\s*[a-z0-9.-]+\s*(?:\[\s*dot\s*\]|\(\s*dot\s*\))\s*[a-z]{2,}\b/gi;
const CLIENT_DATE_RE =
  /^\s*(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T ]\d{1,2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?|\d{1,2}[-/]\d{1,2}[-/]\d{2,4})\s*$/;
const CLIENT_VN_PHONE_RE =
  /(?<![\p{L}\p{N}.+-])(?:\(\+84\)|\+84|84|0)[ .-]?(?:(?:3|5|7|8|9)\d(?:[ .-]?\d){7}|2\d(?:[ .-]?\d){7,9})(?![\p{L}\p{N}-]|\.\d)/gu;
const CLIENT_INTL_PHONE_RE =
  /(?<![\p{L}\p{N}])(?:\+\d{1,3}[\s.-]?(?:\(\d{1,4}\)[\s.-]?)?\d(?:[\s.-]?\d){6,13}|\(\d{2,4}\)[\s.-]?\d{3,4}[\s.-]?\d{3,4}|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b)(?![\p{L}\p{N}])/gu;
const CLIENT_URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>'")]+/gi;
const CLIENT_UUID_RE =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/** Normalizes any Slice 1 importer format string into the closed ProjectImportAssistFormat enum. */
export function normalizeImportAssistFormat(raw: string): ProjectImportAssistFormat {
  const lower = raw.trim().toLowerCase();
  if (lower === 'trello' || lower === 'trello_json') return 'trello_json';
  if (lower === 'asana_csv' || lower === 'asana') return 'asana_csv';
  if (lower === 'asana_json') return 'asana_json';
  if (lower === 'csv' || lower === 'generic_csv') return 'csv';
  if (lower === 'tsv' || lower === 'generic_tsv') return 'tsv';
  if (lower === 'xlsx' || lower === 'excel' || lower === 'excel_xlsx') return 'xlsx';
  if (lower === 'paste') return 'paste';
  return 'unknown';
}

/** Client-side PII redaction for preview sample cells before transmitting over RPC. */
export function redactImportSampleCell(
  raw: string,
  maxChars = PROJECT_IMPORT_ASSIST_CELL_CHARS_MAX,
): string {
  const trimmed = raw.replace(/\s+/g, ' ').trim();
  if (!trimmed) return '';
  let out = trimmed
    .replace(CLIENT_EMAIL_RE, '[REDACTED_EMAIL]')
    .replace(CLIENT_OBFUSCATED_EMAIL_RE, '[REDACTED_EMAIL]');
  if (!CLIENT_DATE_RE.test(out)) {
    out = out
      .replace(CLIENT_VN_PHONE_RE, '[REDACTED_PHONE]')
      .replace(CLIENT_INTL_PHONE_RE, '[REDACTED_PHONE]');
  }
  out = out.replace(CLIENT_URL_RE, '[REDACTED_URL]').replace(CLIENT_UUID_RE, '[REDACTED_ID]');
  return out.slice(0, maxChars);
}

/** Bounds and PII-redacts Step 2 preview payloads before sending to @Vy. */
export function sanitizeImportSamplesForVy(args: {
  headers: readonly string[];
  sampleRows: readonly (readonly string[])[];
  distinctStatuses: readonly string[];
}): {
  headers: string[];
  sampleRows: string[][];
  distinctStatuses: string[];
} {
  const headers: string[] = [];
  const keptIndices: number[] = [];
  const seenHeaders = new Set<string>();
  const boundedHeaders = args.headers.slice(0, PROJECT_IMPORT_ASSIST_HEADERS_MAX);
  for (let i = 0; i < boundedHeaders.length; i += 1) {
    const clean = (boundedHeaders[i] ?? '').trim().slice(0, PROJECT_IMPORT_ASSIST_HEADER_CHARS_MAX);
    if (!clean || seenHeaders.has(clean)) continue;
    seenHeaders.add(clean);
    headers.push(clean);
    keptIndices.push(i);
  }

  const sampleRows = args.sampleRows
    .slice(0, PROJECT_IMPORT_ASSIST_SAMPLE_ROWS_MAX)
    .map((row) =>
      keptIndices.map((origIdx) =>
        redactImportSampleCell(String(row[origIdx] ?? ''), PROJECT_IMPORT_ASSIST_CELL_CHARS_MAX),
      ),
    );

  const distinctStatuses: string[] = [];
  const seenStatuses = new Set<string>();
  for (const s of args.distinctStatuses.slice(0, PROJECT_IMPORT_ASSIST_STATUSES_MAX)) {
    const clean = s.trim().slice(0, PROJECT_IMPORT_ASSIST_STATUS_CHARS_MAX);
    if (!clean || seenStatuses.has(clean)) continue;
    seenStatuses.add(clean);
    distinctStatuses.push(clean);
  }

  return { headers, sampleRows, distinctStatuses };
}

type AiNoticeKey =
  | 'stateOff'
  | 'statePaused'
  | 'stateForbidden'
  | 'stateBudget'
  | 'stateBusy'
  | 'stateRefused'
  | 'stateUnavailable';

function aiStateNoticeKey(aiState: ProjectImportAssistAiState): AiNoticeKey | null {
  switch (aiState) {
    case 'off':
      return 'stateOff';
    case 'paused':
      return 'statePaused';
    case 'forbidden':
      return 'stateForbidden';
    case 'budget':
      return 'stateBudget';
    case 'busy':
      return 'stateBusy';
    case 'refused':
      return 'stateRefused';
    case 'unavailable':
      return 'stateUnavailable';
    default:
      return null;
  }
}

function confidenceBadgeVariant(
  confidence: ProjectImportAssistConfidence,
): 'success' | 'warning' | 'secondary' {
  if (confidence === 'high') return 'success';
  if (confidence === 'medium') return 'warning';
  return 'secondary';
}

function noteSeverityBadgeVariant(
  severity: ProjectImportAssistNoteSeverity,
): 'warning' | 'secondary' {
  return severity === 'warn' ? 'warning' : 'secondary';
}

const FIELD_LABEL_KEYS: Record<ProjectImportAssistField, `fields.${ProjectImportAssistField}`> = {
  title: 'fields.title',
  description: 'fields.description',
  status: 'fields.status',
  priority: 'fields.priority',
  due_date: 'fields.due_date',
  assignee: 'fields.assignee',
  labels: 'fields.labels',
  checklist: 'fields.checklist',
  section: 'fields.section',
  ignore: 'fields.ignore',
};

const STATUS_LABEL_KEYS: Record<
  ProjectImportAssistStatus,
  `statuses.${ProjectImportAssistStatus}`
> = {
  todo: 'statuses.todo',
  in_progress: 'statuses.in_progress',
  in_review: 'statuses.in_review',
  done: 'statuses.done',
};

function currentFieldDisplay(
  raw: string | undefined,
  t: ReturnType<typeof useTranslations<'projects.importVyAssist'>>,
): string {
  const normalized =
    raw === 'dueOn' ? 'due_date' : raw === 'column' ? 'section' : raw;
  if (!normalized || !ALLOWED_FIELD_SET.has(normalized)) return t('fields.ignore');
  return t(FIELD_LABEL_KEYS[normalized as ProjectImportAssistField]);
}

function currentStatusDisplay(
  raw: string | undefined,
  t: ReturnType<typeof useTranslations<'projects.importVyAssist'>>,
): string {
  if (!raw || !ALLOWED_STATUS_SET.has(raw)) return '-';
  return t(STATUS_LABEL_KEYS[raw as ProjectImportAssistStatus]);
}

export function ProjectImportVyAssistCard({
  format,
  headers,
  sampleRows,
  distinctStatuses,
  duplicateCount,
  overdueCount,
  totalRowCount,
  columnMapping,
  statusMapping,
  onApplyMapping,
  importSessionKey,
  initialResult = null,
  disabled = false,
}: ProjectImportVyAssistCardProps) {
  const t = useTranslations('projects.importVyAssist');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';

  const sessionSignature = useMemo(
    () =>
      [
        importSessionKey ?? '',
        format,
        locale,
        headers.join('\u0001'),
      ].join('\u0002'),
    [importSessionKey, format, locale, headers],
  );

  const activeSessionRef = useRef(sessionSignature);
  activeSessionRef.current = sessionSignature;
  const prevSessionRef = useRef(sessionSignature);
  const requestSeqRef = useRef(0);

  const [result, setResult] = useState<ProjectImportAssistResult | null>(initialResult);
  const [actionError, setActionError] = useState<string | null>(null);
  const [applied, setApplied] = useState(false);

  const runAssist = useMutation(
    orpc.projects.importAssist.vySuggest.mutationOptions({
      onMutate: () => {
        const seq = requestSeqRef.current + 1;
        requestSeqRef.current = seq;
        return {
          originOrg: captureCurrentOrg(),
          originEpoch: getCacheEpoch(queryClient),
          originSession: activeSessionRef.current,
          seq,
        };
      },
      onSuccess: (res, _vars, context) => {
        const originOrg = context?.originOrg;
        const originEpoch = context?.originEpoch ?? getCacheEpoch(queryClient);
        const originSession = context?.originSession ?? '';
        const seq = context?.seq ?? requestSeqRef.current;
        if (
          requestSeqRef.current !== seq ||
          !isSameOrgContext(originOrg) ||
          getCacheEpoch(queryClient) !== originEpoch ||
          (originSession !== '' && activeSessionRef.current !== originSession)
        ) {
          return;
        }
        setResult(res);
        setActionError(null);
        setApplied(false);
      },
      onError: (err, _vars, context) => {
        const originOrg = context?.originOrg;
        const originEpoch = context?.originEpoch ?? getCacheEpoch(queryClient);
        const originSession = context?.originSession ?? '';
        const seq = context?.seq ?? requestSeqRef.current;
        if (
          requestSeqRef.current !== seq ||
          !isSameOrgContext(originOrg) ||
          getCacheEpoch(queryClient) !== originEpoch ||
          (originSession !== '' && activeSessionRef.current !== originSession)
        ) {
          return;
        }
        setActionError(errorMessage(err));
      },
    }),
  );

  const resetMutationRef = useRef(runAssist.reset);
  resetMutationRef.current = runAssist.reset;

  useEffect(() => {
    if (prevSessionRef.current !== sessionSignature) {
      prevSessionRef.current = sessionSignature;
      requestSeqRef.current += 1;
      resetMutationRef.current();
      setResult(null);
      setActionError(null);
      setApplied(false);
    }
  }, [sessionSignature]);

  const sanitized = useMemo(
    () => sanitizeImportSamplesForVy({ headers, sampleRows, distinctStatuses }),
    [headers, sampleRows, distinctStatuses],
  );

  const handleRun = () => {
    if (disabled || runAssist.isPending || sanitized.headers.length === 0) return;
    setActionError(null);
    setApplied(false);
    runAssist.mutate({
      format: normalizeImportAssistFormat(format),
      locale,
      headers: sanitized.headers,
      sampleRows: sanitized.sampleRows,
      distinctStatuses: sanitized.distinctStatuses,
      duplicateCount: Math.max(0, Math.min(100_000, Math.trunc(duplicateCount || 0))),
      overdueCount: Math.max(0, Math.min(100_000, Math.trunc(overdueCount || 0))),
      ...(typeof totalRowCount === 'number' && Number.isFinite(totalRowCount)
        ? { totalRowCount: Math.max(0, Math.min(100_000, Math.trunc(totalRowCount))) }
        : {}),
    });
  };

  const handleApply = () => {
    if (disabled || !result) return;
    const allowedHeaderSet = new Set(sanitized.headers);
    const allowedStatusKeySet = new Set(sanitized.distinctStatuses);

    const suggestionProposesTitle = result.columnMappings.some(
      (item) => allowedHeaderSet.has(item.header) && item.field === 'title',
    );
    const nextColumnMapping: Record<string, ProjectImportAssistField> = {};
    for (const item of result.columnMappings) {
      if (!allowedHeaderSet.has(item.header) || !ALLOWED_FIELD_SET.has(item.field)) continue;
      // Omit low-confidence unmatched 'ignore' entries so manual/fallback mappings survive,
      // and never clear the only existing title mapping unless the proposal maps another title.
      if (item.field === 'ignore') {
        if (item.confidence === 'low') continue;
        if (!suggestionProposesTitle && columnMapping[item.header] === 'title') continue;
      }
      nextColumnMapping[item.header] = item.field;
    }

    const nextStatusMapping: Record<string, ProjectImportAssistStatus> = {};
    for (const item of result.statusMappings) {
      if (!allowedStatusKeySet.has(item.rawStatus) || !ALLOWED_STATUS_SET.has(item.targetStatus)) {
        continue;
      }
      // Do not overwrite an existing manual/inferred status mapping with a low-confidence fallback.
      if (item.confidence === 'low' && Boolean(statusMapping[item.rawStatus])) continue;
      nextStatusMapping[item.rawStatus] = item.targetStatus;
    }

    onApplyMapping({
      ...(Object.keys(nextColumnMapping).length > 0 ? { columnMapping: nextColumnMapping } : {}),
      ...(Object.keys(nextStatusMapping).length > 0 ? { statusMapping: nextStatusMapping } : {}),
    });
    setApplied(true);
  };

  const handleDismiss = () => {
    requestSeqRef.current += 1;
    setResult(null);
    setActionError(null);
    setApplied(false);
  };

  const activeResult = result && result.locale === locale ? result : null;
  const noticeKey = activeResult ? aiStateNoticeKey(activeResult.aiState) : null;

  return (
    <Card
      padding="md"
      className="space-y-3"
      data-testid="project-import-vy-assist-card"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <ProjectIcon name="sparkles" className="text-proposal" />
            <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <Button
          type="button"
          size="sm"
          variant={activeResult ? 'outline' : 'default'}
          className="min-h-11 shrink-0 gap-1.5 px-3"
          disabled={disabled || runAssist.isPending || sanitized.headers.length === 0}
          onClick={handleRun}
          data-testid={
            activeResult ? 'project-import-vy-assist-refresh' : 'project-import-vy-assist-run'
          }
        >
          <ProjectIcon name="sparkles" />
          <span>
            {runAssist.isPending
              ? t('loadingBtn')
              : activeResult
                ? t('refreshBtn')
                : t('runBtn')}
          </span>
        </Button>
      </div>

      {!activeResult && !runAssist.isPending && !actionError && (
        <p
          className="text-xs text-muted-foreground"
          data-testid="project-import-vy-assist-idle"
        >
          {t('idleHint')}
        </p>
      )}

      {actionError && (
        <div data-testid="project-import-vy-assist-error">
          <ErrorText>{actionError}</ErrorText>
        </div>
      )}

      {runAssist.isPending && !activeResult && (
        <div data-testid="project-import-vy-assist-loading">
          <RowsSkeleton rows={2} />
        </div>
      )}

      {activeResult && (
        <ProposalSurface
          as="section"
          proposed={activeResult.source === 'ai'}
          className="space-y-4"
          data-testid="project-import-vy-assist-surface"
          data-assist-source={activeResult.source}
          data-assist-ai-state={activeResult.aiState}
        >
          <CoworkerAttribution
            coworker="gm"
            title={t('surfaceTitle')}
            titleAs="p"
            badgeLabel={activeResult.source === 'ai' ? t('badgeAi') : t('badgeDeterministic')}
            badgeVariant={activeResult.source === 'ai' ? 'proposal' : 'secondary'}
            badgeTestId="project-import-vy-assist-source-badge"
            source={t('humanApprovalNote')}
          />

          {noticeKey && (
            <div
              role="status"
              className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
              data-testid="project-import-vy-assist-ai-notice"
            >
              {t(noticeKey)}
            </div>
          )}

          <p
            className="text-sm leading-relaxed text-foreground"
            data-testid="project-import-vy-assist-summary"
          >
            {activeResult.summary}
          </p>

          {activeResult.cleanupNotes.length > 0 && (
            <div className="space-y-2" data-testid="project-import-vy-assist-notes">
              <h4 className="text-xs font-semibold text-muted-foreground">{t('notesHeading')}</h4>
              <ul className="space-y-1.5">
                {activeResult.cleanupNotes.map((note, idx) => (
                  <li
                    key={`${note.kind}-${idx}`}
                    className="flex flex-wrap items-start gap-2 rounded-lg border border-border bg-background/80 px-3 py-2 text-xs text-foreground"
                  >
                    <Badge
                      variant={noteSeverityBadgeVariant(note.severity)}
                      className="shrink-0 text-xs"
                    >
                      {t(`noteSeverity.${note.severity}`)}
                    </Badge>
                    <span className="min-w-0 flex-1 leading-relaxed">{note.message}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {activeResult.columnMappings.length > 0 && (
            <div className="space-y-2">
              <h4 className="text-xs font-semibold text-muted-foreground">
                {t('columnsHeading', { count: String(activeResult.columnMappings.length) })}
              </h4>
              <div
                className="rounded-lg border border-border bg-background/80"
                data-testid="project-import-vy-assist-columns-table"
              >
                <Table
                  className="min-w-[520px] text-xs"
                  container={{
                    tabIndex: 0,
                    role: 'region',
                    'aria-label': t('columnsTableAria'),
                  }}
                >
                  <TableHeader>
                    <TableRow className="bg-muted/40 text-muted-foreground">
                      <TableHead className="px-3 py-2 text-xs font-medium">
                        {t('colSourceHeader')}
                      </TableHead>
                      <TableHead className="px-3 py-2 text-xs font-medium">
                        {t('colCurrentField')}
                      </TableHead>
                      <TableHead className="px-3 py-2 text-xs font-medium">
                        {t('colSuggestedField')}
                      </TableHead>
                      <TableHead className="px-3 py-2 text-xs font-medium">
                        {t('colReason')}
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {activeResult.columnMappings.map((col) => (
                      <TableRow key={col.header} className="align-top">
                        <TableCell className="px-3 py-2 font-medium whitespace-normal text-foreground">
                          {col.header}
                        </TableCell>
                        <TableCell className="px-3 py-2 whitespace-nowrap text-muted-foreground">
                          {currentFieldDisplay(columnMapping[col.header], t)}
                        </TableCell>
                        <TableCell className="px-3 py-2 whitespace-nowrap">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant="outline" className="text-xs">
                              {t(FIELD_LABEL_KEYS[col.field])}
                            </Badge>
                            <Badge
                              variant={confidenceBadgeVariant(col.confidence)}
                              className="text-xs"
                            >
                              {t(`confidence.${col.confidence}`)}
                            </Badge>
                          </div>
                        </TableCell>
                        <TableCell className="px-3 py-2 whitespace-normal text-muted-foreground">
                          {col.reason}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </div>
          )}

          {activeResult.statusMappings.length > 0 && (
            <div className="space-y-2">
              <h4 className="text-xs font-semibold text-muted-foreground">
                {t('statusesHeading', { count: String(activeResult.statusMappings.length) })}
              </h4>
              <div
                className="rounded-lg border border-border bg-background/80"
                data-testid="project-import-vy-assist-statuses-table"
              >
                <Table
                  className="min-w-[520px] text-xs"
                  container={{
                    tabIndex: 0,
                    role: 'region',
                    'aria-label': t('statusesTableAria'),
                  }}
                >
                  <TableHeader>
                    <TableRow className="bg-muted/40 text-muted-foreground">
                      <TableHead className="px-3 py-2 text-xs font-medium">
                        {t('colRawStatus')}
                      </TableHead>
                      <TableHead className="px-3 py-2 text-xs font-medium">
                        {t('colCurrentStatus')}
                      </TableHead>
                      <TableHead className="px-3 py-2 text-xs font-medium">
                        {t('colSuggestedStatus')}
                      </TableHead>
                      <TableHead className="px-3 py-2 text-xs font-medium">
                        {t('colReason')}
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {activeResult.statusMappings.map((st) => (
                      <TableRow key={st.rawStatus} className="align-top">
                        <TableCell className="px-3 py-2 font-medium whitespace-normal text-foreground">
                          {st.rawStatus}
                        </TableCell>
                        <TableCell className="px-3 py-2 whitespace-nowrap text-muted-foreground">
                          {currentStatusDisplay(statusMapping[st.rawStatus], t)}
                        </TableCell>
                        <TableCell className="px-3 py-2 whitespace-nowrap">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant="outline" className="text-xs">
                              {t(STATUS_LABEL_KEYS[st.targetStatus])}
                            </Badge>
                            <Badge
                              variant={confidenceBadgeVariant(st.confidence)}
                              className="text-xs"
                            >
                              {t(`confidence.${st.confidence}`)}
                            </Badge>
                          </div>
                        </TableCell>
                        <TableCell className="px-3 py-2 whitespace-normal text-muted-foreground">
                          {st.reason}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
            {applied ? (
              <span
                role="status"
                className="text-xs font-medium text-foreground"
                data-testid="project-import-vy-assist-applied"
              >
                {t('appliedNotice')}
              </span>
            ) : (
              <span className="text-xs text-muted-foreground">{t('applyConfirmHint')}</span>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 px-3"
                disabled={disabled}
                onClick={handleDismiss}
                data-testid="project-import-vy-assist-dismiss"
              >
                {t('dismissBtn')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="default"
                className="min-h-11 px-4"
                disabled={disabled}
                onClick={handleApply}
                data-testid="project-import-vy-assist-apply"
              >
                {t('applyBtn')}
              </Button>
            </div>
          </div>
        </ProposalSurface>
      )}
    </Card>
  );
}
