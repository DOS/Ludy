// SPDX-License-Identifier: AGPL-3.0-only
// 3-step Zero-Friction Project Migration Importer modal (#11625):
// Step 1: Upload (.json, .csv, .tsv, .xlsx parsed in-browser) or Paste + downloadable UTF-8 BOM sample template.
// Step 2: Map columns, statuses, org members, optional Slice 3 @Vy smart-mapping slot (step2AssistSlot), and preview.
// Step 3: Import summary stats, rejected/skipped rows list, and formula-safe rejects CSV download.
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  PROJECT_IMPORT_MAX_COLUMNS,
  PROJECT_IMPORT_MAX_TASKS,
  PROJECT_IMPORT_STATUSES,
  PROJECT_IMPORT_TABULAR_FIELDS,
  inferImportTaskStatus,
  type ProjectImportRejectReason,
  type ProjectImportResult,
  type ProjectImportStatus,
  type ProjectImportTabularField,
  type ProjectVisibility,
} from '@ludy/kernel-contract';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type ReactNode,
} from 'react';
import { useTranslations } from 'use-intl';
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
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Switch } from '@ludy/ui/components/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { useLocaleSetting } from '../../i18n/provider.tsx';
import { client, errorMessage, orpc } from '../../lib/api.ts';
import {
  PROJECT_IMPORT_REJECTS_FILENAME,
  PROJECT_IMPORT_SAMPLE_FILENAME,
  applyColumnMappingPatch,
  buildInitialStatusMapping,
  buildProjectImportPreview,
  buildProjectImportRejectsCsv,
  buildProjectSampleCsv,
  matchSeatForHint,
  readProjectImportFile,
  readProjectImportPaste,
  type ProjectImportClientErrorCode,
  type ProjectImportSourceData,
} from '../../lib/project-import.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';
import { refreshProjectQueries } from '../project-task-dialog.tsx';
import { ErrorText } from '../ui.tsx';
import { ProjectImportVyAssistCard } from './project-import-vy-assist-card.tsx';

type Step = 'upload' | 'map' | 'summary';

const PREVIEW_ROW_CAP = 50;
// Stay safely under /api/rpc/*'s 1 MiB JSON body limit.
const MAX_RPC_PAYLOAD_BYTES = 950_000;

export interface ProjectImportStep2AssistSlotArgs {
  format: 'trello_json' | 'asana_json' | 'asana_csv' | 'csv' | 'tsv' | 'xlsx' | 'paste';
  headers: string[];
  sampleRows: string[][];
  distinctStatuses: string[];
  duplicateCount: number;
  overdueCount: number;
  columnMapping: Record<string, string>;
  statusMapping: Record<string, 'todo' | 'in_progress' | 'in_review' | 'done'>;
  onApplyMapping: (patch: {
    columnMapping?: Record<string, string>;
    statusMapping?: Record<string, 'todo' | 'in_progress' | 'in_review' | 'done'>;
  }) => void;
}

export interface ProjectImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  mode: 'new' | 'existing';
  targetProjectId?: string | undefined;
  targetProjectName?: string | undefined;
  onImported?: ((result: ProjectImportResult) => void) | undefined;
  step2AssistSlot?: ((args: ProjectImportStep2AssistSlotArgs) => ReactNode) | undefined;
}

interface CombinedImportSummary {
  result: ProjectImportResult;
  allRejectedRows: Array<{
    rowNo: number;
    title: string;
    reasonCode: ProjectImportRejectReason;
    detail?: string | undefined;
  }>;
}

function triggerCsvDownload(filename: string, content: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function ProjectImportDialogBody({
  mode,
  targetProjectId,
  targetProjectName,
  onImported,
  step2AssistSlot,
  onPendingChange,
  onClose,
}: {
  mode: 'new' | 'existing';
  targetProjectId?: string | undefined;
  targetProjectName?: string | undefined;
  onImported?: ((result: ProjectImportResult) => void) | undefined;
  step2AssistSlot?: ((args: ProjectImportStep2AssistSlotArgs) => ReactNode) | undefined;
  onPendingChange: (pending: boolean) => void;
  onClose: () => void;
}) {
  const t = useTranslations('projects');
  const common = useTranslations('common');
  const { locale } = useLocaleSetting();
  const fileInputId = useId();
  const pasteInputId = useId();
  const projectNameId = useId();
  const visibilityId = useId();
  const skipDuplicatesId = useId();

  const fileInputRef = useRef<HTMLInputElement>(null);
  const stepHeadingRef = useRef<HTMLHeadingElement>(null);
  const idempotencyKeyRef = useRef<{ signature: string; key: string } | null>(null);

  const [step, setStep] = useState<Step>('upload');
  const [dragging, setDragging] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [sourceLabel, setSourceLabel] = useState('');
  const [source, setSource] = useState<ProjectImportSourceData | null>(null);
  const [sourceRevision, setSourceRevision] = useState(0);
  const [clientError, setClientError] = useState<ProjectImportClientErrorCode | null>(null);

  const [projectName, setProjectName] = useState('');
  const [visibility, setVisibility] = useState<ProjectVisibility>('org');
  const [columnMapping, setColumnMapping] = useState<Record<string, string>>({});
  const [statusMapping, setStatusMapping] = useState<Record<string, ProjectImportStatus>>({});
  const [memberMapping, setMemberMapping] = useState<Record<string, string>>({});
  const [skipDuplicates, setSkipDuplicates] = useState(true);
  const [summary, setSummary] = useState<CombinedImportSummary | null>(null);

  const seatsQuery = useQuery({
    ...orpc.projects.importSeats.queryOptions({
      input: targetProjectId ? { projectId: targetProjectId } : {},
    }),
    enabled: step === 'map',
  });
  const seats = seatsQuery.data?.seats ?? [];

  useEffect(() => {
    if (step !== 'upload') {
      stepHeadingRef.current?.focus();
    }
  }, [step]);

  const preview = useMemo(() => {
    if (!source) return null;
    return buildProjectImportPreview({
      source,
      columnMapping,
      statusMapping,
      memberMapping,
      seats,
      skipDuplicates,
    });
  }, [source, columnMapping, statusMapping, memberMapping, seats, skipDuplicates]);

  const columnsTruncatedTotal = useMemo(() => {
    if (!preview) return null;
    for (const w of preview.warnings) {
      if (w.startsWith('COLUMNS_TRUNCATED:')) {
        const n = Number(w.slice('COLUMNS_TRUNCATED:'.length));
        if (Number.isFinite(n) && n > PROJECT_IMPORT_MAX_COLUMNS) return n;
      }
    }
    return null;
  }, [preview]);

  const applyParsedSource = useCallback(
    (nextSource: ProjectImportSourceData, label: string) => {
      setSource(nextSource);
      setSourceLabel(label);
      setSourceRevision((rev) => rev + 1);
      setClientError(null);
      setSummary(null);
      if (mode === 'new') {
        setProjectName(nextSource.suggestedProjectName ?? '');
      }
      setColumnMapping(nextSource.kind === 'tabular' ? nextSource.columnMapping : {});
      setStatusMapping(buildInitialStatusMapping(nextSource));
      setMemberMapping({});
      setStep('map');
    },
    [mode],
  );

  const handleFile = async (file: File | null | undefined) => {
    if (!file) return;
    setClientError(null);
    const res = await readProjectImportFile(file);
    if (!res.ok) {
      setClientError(res.code);
      return;
    }
    applyParsedSource(res.source, res.sourceLabel);
  };

  const handlePasteContinue = () => {
    setClientError(null);
    const res = readProjectImportPaste(pasteText);
    if (!res.ok) {
      setClientError(res.code);
      return;
    }
    applyParsedSource(res.source, t('import.pasteSourceLabel'));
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

  const handleApplyAssistMapping = useCallback(
    (patch: {
      columnMapping?: Record<string, string>;
      statusMapping?: Record<string, ProjectImportStatus>;
    }) => {
      if (patch.columnMapping && source?.kind === 'tabular') {
        const normalizedPatch: Record<string, string> = {};
        for (const [header, field] of Object.entries(patch.columnMapping)) {
          if (field === 'due_date') normalizedPatch[header] = 'dueOn';
          else if (field === 'section') normalizedPatch[header] = 'column';
          else if (field === 'ignore') normalizedPatch[header] = '';
          else normalizedPatch[header] = field;
        }
        setColumnMapping((prev) => {
          const applied = applyColumnMappingPatch(source.headers, prev, normalizedPatch);
          const hadTitle = Object.values(prev).includes('title');
          const hasTitle = Object.values(applied).includes('title');
          if (hadTitle && !hasTitle) {
            const prevTitleHeader = Object.entries(prev).find(([, f]) => f === 'title')?.[0];
            if (prevTitleHeader && prevTitleHeader in applied) {
              applied[prevTitleHeader] = 'title';
            }
          }
          return applied;
        });
      }
      if (patch.statusMapping) {
        setStatusMapping((prev) => {
          const next = { ...prev };
          for (const [k, v] of Object.entries(patch.statusMapping!)) {
            if ((PROJECT_IMPORT_STATUSES as readonly string[]).includes(v)) {
              next[k] = v;
            }
          }
          return next;
        });
      }
    },
    [source],
  );

  const importMutation = useMutation({
    mutationFn: async () => {
      if (!source || !preview) throw new Error('missing preview');
      const clientRejects = [...preview.rejectedRows];
      const payloadBody = {
        sourceFormat: preview.format,
        ...(mode === 'existing'
          ? { targetProjectId: targetProjectId! }
          : {
              projectName: projectName.trim(),
              projectDescription:
                source.kind === 'structured' ? source.suggestedDescription : null,
              visibility,
            }),
        columns: preview.columns.map((c) => ({
          name: c.name,
          taskStatus: c.taskStatus,
          color: c.color,
        })),
        labels: preview.labels.map((l) => ({
          name: l.name,
          colorToken: l.colorToken,
        })),
        tasks: preview.tasks.map((task) => ({
          rowNo: task.rowNo,
          title: task.title,
          description: task.description,
          status: task.status,
          columnName: task.columnName,
          dueOn: task.dueOn,
          priority: task.priority,
          labels: task.labels,
          assigneeHint:
            task.assigneeHint && memberMapping[task.assigneeHint] === ''
              ? null
              : task.assigneeHint,
          assigneePositionId: task.resolvedPositionId,
          checklist: task.checklist,
        })),
        skipDuplicates,
        language: (locale === 'en' ? 'en' : 'vi') as 'vi' | 'en',
      };
      const serialized = JSON.stringify(payloadBody);
      if (new TextEncoder().encode(serialized).byteLength > MAX_RPC_PAYLOAD_BYTES) {
        throw new Error(t('import.errors.payloadTooLarge'));
      }
      if (!idempotencyKeyRef.current || idempotencyKeyRef.current.signature !== serialized) {
        idempotencyKeyRef.current = { signature: serialized, key: crypto.randomUUID() };
      }
      const idempotencyKey = idempotencyKeyRef.current.key;
      onPendingChange(true);
      try {
        const result = await client.projects.importProject({
          idempotencyKey,
          ...payloadBody,
        });
        return { result, clientRejects };
      } finally {
        onPendingChange(false);
      }
    },
    onSuccess: ({ result, clientRejects }) => {
      const allRejectedRows = [
        ...clientRejects,
        ...result.rejectedRows.map((r) => ({
          rowNo: r.rowNo,
          title: r.title,
          reasonCode: r.reasonCode,
        })),
      ].sort((a, b) => a.rowNo - b.rowNo);
      setSummary({ result, allRejectedRows });
      setStep('summary');
      void refreshProjectQueries();
    },
  });

  useEffect(() => {
    onPendingChange(importMutation.isPending);
    return () => onPendingChange(false);
  }, [importMutation.isPending, onPendingChange]);

  const errorText = (code: ProjectImportClientErrorCode): string => {
    switch (code) {
      case 'FILE_TOO_LARGE':
        return t('import.errors.fileTooLarge');
      case 'PASTE_TOO_LARGE':
        return t('import.errors.pasteTooLarge');
      case 'XLSX_MACRO':
        return t('import.errors.xlsxMacro');
      case 'XLSX_FORMULA':
        return t('import.errors.xlsxFormula');
      case 'XLSX_TOO_WIDE':
        return t('import.errors.xlsxTooWide');
      case 'XLSX_TOO_MANY_ROWS':
        return t('import.errors.xlsxTooManyRows');
      case 'XLSX_UNSUPPORTED':
        return t('import.errors.xlsxUnsupported');
      case 'XLSX_INVALID':
        return t('import.errors.xlsxInvalid');
      case 'INVALID_JSON':
        return t('import.errors.invalidJson');
      case 'UNSUPPORTED_JSON':
        return t('import.errors.unsupportedJson');
      case 'UNTERMINATED_QUOTES':
        return t('import.errors.unterminatedQuotes');
      case 'EMPTY_INPUT':
        return t('import.errors.emptyInput');
      case 'INVALID_FILE':
      default:
        return t('import.errors.invalidFile');
    }
  };

  const reasonLabel = (code: ProjectImportRejectReason): string => t(`import.reasons.${code}`);
  const statusLabel = (status: ProjectImportStatus): string => t(`import.statuses.${status}`);
  const fieldLabel = (field: ProjectImportTabularField): string => t(`import.fields.${field}`);

  const handleDownloadSample = () => {
    triggerCsvDownload(PROJECT_IMPORT_SAMPLE_FILENAME, buildProjectSampleCsv(locale));
  };

  const handleDownloadRejects = () => {
    if (!summary || summary.allRejectedRows.length === 0) return;
    const csv = buildProjectImportRejectsCsv(
      summary.allRejectedRows,
      {
        rowNo: t('import.rejectsHeaders.rowNo'),
        title: t('import.rejectsHeaders.title'),
        reason: t('import.rejectsHeaders.reason'),
        detail: t('import.rejectsHeaders.detail'),
      },
      reasonLabel,
    );
    triggerCsvDownload(PROJECT_IMPORT_REJECTS_FILENAME, csv);
  };

  const handleDone = () => {
    void refreshProjectQueries();
    if (summary) {
      onImported?.(summary.result);
    }
    onClose();
  };

  const steps: { id: Step; label: string }[] = [
    { id: 'upload', label: t('import.steps.upload') },
    { id: 'map', label: t('import.steps.map') },
    { id: 'summary', label: t('import.steps.summary') },
  ];
  const activeStepIndex = steps.findIndex((s) => s.id === step);

  const canSubmit =
    preview !== null &&
    preview.tasks.length > 0 &&
    seatsQuery.isSuccess &&
    !importMutation.isPending &&
    (mode === 'existing' ? Boolean(targetProjectId) : projectName.trim().length > 0);

  return (
    <DialogContent
      closeLabel={common('close')}
      className="flex max-h-[90vh] flex-col gap-0 p-0 sm:max-w-4xl"
    >
      <DialogHeader className="border-b border-border/70 px-6 py-4">
        <DialogTitle>
          {mode === 'existing' ? t('import.titleExisting') : t('import.titleNew')}
        </DialogTitle>
        <DialogDescription>
          {mode === 'existing' && targetProjectName
            ? t('import.descriptionExisting', { name: targetProjectName })
            : t('import.descriptionNew')}
        </DialogDescription>
        <ol aria-label={t('import.stepsAria')} className="mt-3 flex flex-wrap items-center gap-2 text-xs">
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
                  {done ? <ProjectIcon name="check" className="size-3" /> : idx + 1}
                </span>
                <span>{s.label}</span>
              </li>
            );
          })}
        </ol>
      </DialogHeader>

      <div className="flex-1 overflow-y-auto px-6 py-5">
        {step === 'upload' && (
          <div className="space-y-5">
            <div
              data-testid="project-import-dropzone"
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
              className={cn(
                'flex flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed px-6 py-8 text-center transition-colors',
                dragging ? 'border-primary bg-primary/5' : 'border-border bg-muted/20',
              )}
            >
              <div className="flex size-11 items-center justify-center rounded-full bg-primary/10 text-primary">
                <ProjectIcon name="upload" className="size-5" />
              </div>
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">{t('import.upload.dropPrompt')}</p>
                <p className="text-xs text-muted-foreground">
                  {t('import.upload.limits', { maxTasks: String(PROJECT_IMPORT_MAX_TASKS) })}
                </p>
              </div>
              <input
                ref={fileInputRef}
                id={fileInputId}
                type="file"
                accept=".json,.csv,.tsv,.xlsx,application/json,text/csv,text/tab-separated-values,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                className="sr-only"
                data-testid="project-import-file-input"
                aria-label={t('import.upload.pickFile')}
                onChange={onFileChange}
              />
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                <Button
                  type="button"
                  size="sm"
                  className={cn('min-h-11 md:min-h-9', PHONE_TARGET)}
                  data-testid="project-import-pick-file"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <ProjectIcon name="upload" className="mr-1.5 size-4" />
                  {t('import.upload.pickFile')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={cn('min-h-11 md:min-h-9', PHONE_TARGET)}
                  data-testid="project-import-download-sample"
                  onClick={handleDownloadSample}
                >
                  <ProjectIcon name="download" className="mr-1.5 size-4" />
                  {t('import.upload.downloadSample')}
                </Button>
              </div>
            </div>

            <div className="space-y-2 rounded-xl border border-border/70 bg-card p-4">
              <Label htmlFor={pasteInputId} className="text-xs font-semibold text-foreground">
                {t('import.upload.pasteLabel')}
              </Label>
              <Textarea
                id={pasteInputId}
                data-testid="project-import-paste-input"
                rows={4}
                value={pasteText}
                onChange={(e) => setPasteText(e.target.value)}
                placeholder={t('import.upload.pastePlaceholder')}
                className="font-mono text-xs"
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-muted-foreground">{t('import.upload.pasteHint')}</p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={cn('min-h-11 md:min-h-9', PHONE_TARGET)}
                  data-testid="project-import-parse-paste"
                  disabled={pasteText.trim().length === 0}
                  onClick={handlePasteContinue}
                >
                  {t('import.upload.parsePasteButton')}
                </Button>
              </div>
            </div>

            {clientError && (
              <div
                role="alert"
                data-testid="project-import-file-error"
                className="rounded-lg border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-sm text-destructive"
              >
                {errorText(clientError)}
              </div>
            )}

            <div className="rounded-lg border border-border/70 bg-muted/30 px-4 py-3 text-xs text-muted-foreground">
              <p className="font-medium text-foreground">{t('import.upload.supportedTitle')}</p>
              <p className="mt-1 leading-relaxed">{t('import.upload.supportedBody')}</p>
            </div>
          </div>
        )}

        {step === 'map' && source && preview && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <ProjectIcon name="file" className="size-4 text-muted-foreground" />
                <h3 ref={stepHeadingRef} tabIndex={-1} className="font-medium text-foreground outline-none">
                  {sourceLabel}
                </h3>
                <Badge variant="outline" data-testid="project-import-format-badge">
                  {t(`import.formats.${preview.format}`)}
                </Badge>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={cn('min-h-11 md:min-h-9', PHONE_TARGET)}
                data-testid="project-import-change-source"
                disabled={importMutation.isPending}
                onClick={() => {
                  setStep('upload');
                  setClientError(null);
                  importMutation.reset();
                }}
              >
                {t('import.map.changeSource')}
              </Button>
            </div>

            {mode === 'new' ? (
              <div className="grid gap-3 rounded-lg border border-border/70 bg-muted/20 p-3.5 sm:grid-cols-3">
                <div className="space-y-1 sm:col-span-2">
                  <Label htmlFor={projectNameId} className="text-xs font-medium text-foreground">
                    {t('import.map.projectNameLabel')}
                  </Label>
                  <Input
                    id={projectNameId}
                    data-testid="project-import-name-input"
                    value={projectName}
                    maxLength={200}
                    disabled={importMutation.isPending}
                    onChange={(e) => setProjectName(e.target.value)}
                    placeholder={t('import.map.projectNamePlaceholder')}
                    className="min-h-11 md:min-h-9"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={visibilityId} className="text-xs font-medium text-foreground">
                    {t('visibility.label')}
                  </Label>
                  <NativeSelect
                    id={visibilityId}
                    data-testid="project-import-visibility-select"
                    value={visibility}
                    disabled={importMutation.isPending}
                    onChange={(e) => setVisibility(e.target.value as ProjectVisibility)}
                    className="min-h-11 w-full text-xs md:min-h-9"
                  >
                    <option value="org">{t('visibility.org')}</option>
                    <option value="private">{t('visibility.private')}</option>
                  </NativeSelect>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border/70 bg-muted/20 px-3.5 py-2.5 text-xs">
                <span className="text-muted-foreground">{t('import.map.targetProjectLabel')}:</span>
                <span className="font-semibold text-foreground">{targetProjectName}</span>
              </div>
            )}

            {columnsTruncatedTotal !== null && (
              <div
                role="status"
                data-testid="project-import-columns-truncated-warning"
                className="rounded-lg border border-warning/40 bg-warning/10 px-3.5 py-2.5 text-xs text-foreground"
              >
                {t('import.map.columnsTruncatedNotice', {
                  total: String(columnsTruncatedTotal),
                  max: String(PROJECT_IMPORT_MAX_COLUMNS),
                })}
              </div>
            )}

            {source.kind === 'tabular' &&
              source.headers.length > 0 &&
              (step2AssistSlot ? (
                step2AssistSlot({
                  format: source.format,
                  headers: source.headers,
                  sampleRows: source.rows.slice(0, 5),
                  distinctStatuses: preview.distinctStatuses,
                  duplicateCount: preview.duplicateCount,
                  overdueCount: preview.overdueCount,
                  columnMapping,
                  statusMapping,
                  onApplyMapping: handleApplyAssistMapping,
                })
              ) : (
                <ProjectImportVyAssistCard
                  format={source.format}
                  headers={source.headers}
                  sampleRows={source.rows.slice(0, 5)}
                  distinctStatuses={preview.distinctStatuses}
                  duplicateCount={preview.duplicateCount}
                  overdueCount={preview.overdueCount}
                  totalRowCount={source.rows.length}
                  columnMapping={columnMapping}
                  statusMapping={statusMapping}
                  onApplyMapping={handleApplyAssistMapping}
                  importSessionKey={`${mode}:${targetProjectId ?? ''}:${sourceRevision}:${sourceLabel}:${source.format}`}
                  disabled={importMutation.isPending}
                />
              ))}

            {source.kind === 'tabular' && source.headers.length > 0 && (
              <section aria-label={t('import.map.columnsHeading')} className="space-y-2.5">
                <p className="text-xs font-semibold text-muted-foreground">
                  {t('import.map.columnsHeading')}
                </p>
                <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                  {source.headers.map((header, idx) => {
                    const sampleVal = source.rows[0]?.[idx] ?? '';
                    const current = columnMapping[header] ?? '';
                    return (
                      <div key={header} className="rounded-lg border border-border/70 bg-card p-2.5">
                        <label className="block space-y-1">
                          <span className="block truncate text-xs font-medium text-foreground">
                            {header}
                          </span>
                          <NativeSelect
                            aria-label={t('import.map.columnSelectAria', { column: header })}
                            data-testid={`project-import-map-col-${idx}`}
                            value={current}
                            disabled={importMutation.isPending}
                            onChange={(e) => {
                              const nextField = e.target.value;
                              setColumnMapping((prev) =>
                                applyColumnMappingPatch(source.headers, prev, { [header]: nextField }),
                              );
                            }}
                            className="min-h-11 w-full text-xs md:min-h-9"
                          >
                            <option value="">{t('import.map.ignoreColumn')}</option>
                            {PROJECT_IMPORT_TABULAR_FIELDS.map((field) => (
                              <option key={field} value={field}>
                                {fieldLabel(field)}
                              </option>
                            ))}
                          </NativeSelect>
                        </label>
                        {sampleVal && (
                          <p className="mt-1 truncate text-xs text-muted-foreground">
                            {t('import.map.sampleCell', { value: sampleVal })}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {preview.distinctStatuses.length > 0 && (
              <section aria-label={t('import.map.statusHeading')} className="space-y-2.5">
                <p className="text-xs font-semibold text-muted-foreground">
                  {t('import.map.statusHeading')}
                </p>
                <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                  {preview.distinctStatuses.map((rawStatus, idx) => {
                    const value = statusMapping[rawStatus] ?? inferImportTaskStatus(rawStatus);
                    return (
                      <div key={rawStatus} className="rounded-lg border border-border/70 bg-card p-2.5">
                        <label className="block space-y-1">
                          <span className="block truncate text-xs font-medium text-foreground">
                            {rawStatus}
                          </span>
                          <NativeSelect
                            aria-label={t('import.map.statusSelectAria', { status: rawStatus })}
                            data-testid={`project-import-map-status-${idx}`}
                            value={value}
                            disabled={importMutation.isPending}
                            onChange={(e) => {
                              const next = e.target.value as ProjectImportStatus;
                              setStatusMapping((prev) => ({ ...prev, [rawStatus]: next }));
                            }}
                            className="min-h-11 w-full text-xs md:min-h-9"
                          >
                            {PROJECT_IMPORT_STATUSES.map((st) => (
                              <option key={st} value={st}>
                                {statusLabel(st)}
                              </option>
                            ))}
                          </NativeSelect>
                        </label>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {seatsQuery.isError && (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3.5 py-2.5 text-xs text-foreground"
              >
                <span>{t('import.map.seatsLoadError')}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={cn('min-h-11 md:min-h-8', PHONE_TARGET)}
                  onClick={() => void seatsQuery.refetch()}
                >
                  {t('import.map.seatsRetry')}
                </Button>
              </div>
            )}

            {preview.distinctAssigneeHints.length > 0 && (
              <section aria-label={t('import.map.membersHeading')} className="space-y-2.5">
                <p className="text-xs font-semibold text-muted-foreground">
                  {t('import.map.membersHeading')}
                </p>
                <div className="grid gap-2.5 sm:grid-cols-2">
                  {preview.distinctAssigneeHints.map((hint, idx) => {
                    const autoSeat = matchSeatForHint(seats, hint);
                    const selected =
                      memberMapping[hint] !== undefined
                        ? memberMapping[hint]
                        : (autoSeat?.positionId ?? '');
                    return (
                      <div key={hint} className="rounded-lg border border-border/70 bg-card p-2.5">
                        <label className="block space-y-1">
                          <span className="block truncate text-xs font-medium text-foreground">
                            {hint}
                          </span>
                          <NativeSelect
                            aria-label={t('import.map.memberSelectAria', { member: hint })}
                            data-testid={`project-import-map-member-${idx}`}
                            value={selected}
                            disabled={importMutation.isPending}
                            onChange={(e) => {
                              const nextVal = e.target.value;
                              setMemberMapping((prev) => ({ ...prev, [hint]: nextVal }));
                            }}
                            className="min-h-11 w-full text-xs md:min-h-9"
                          >
                            <option value="">{t('import.map.unassignedOption')}</option>
                            {seats.map((seat) => (
                              <option key={seat.positionId} value={seat.positionId}>
                                {seat.displayName || seat.email || seat.positionTitle} ({seat.positionTitle})
                              </option>
                            ))}
                          </NativeSelect>
                        </label>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            <section className="flex items-start justify-between gap-3 rounded-lg border border-border/70 bg-muted/20 p-3.5">
              <label htmlFor={skipDuplicatesId} className="cursor-pointer space-y-0.5 text-sm">
                <span className="block font-medium text-foreground">
                  {t('import.map.skipDuplicatesLabel')}
                </span>
                <span className="block text-xs text-muted-foreground">
                  {t('import.map.skipDuplicatesHint')}
                </span>
              </label>
              <Switch
                id={skipDuplicatesId}
                data-testid="project-import-toggle-skip-duplicates"
                checked={skipDuplicates}
                disabled={importMutation.isPending}
                onCheckedChange={setSkipDuplicates}
              />
            </section>

            <div aria-live="polite" className="flex flex-wrap items-center gap-2">
              <Badge variant="success" data-testid="project-import-ready-count">
                {t('import.map.readyBadge', { count: String(preview.tasks.length) })}
              </Badge>
              {preview.columns.length > 0 && (
                <Badge variant="outline" data-testid="project-import-columns-count">
                  {t('import.map.columnsBadge', { count: String(preview.columns.length) })}
                </Badge>
              )}
              {preview.labels.length > 0 && (
                <Badge variant="outline" data-testid="project-import-labels-count">
                  {t('import.map.labelsBadge', { count: String(preview.labels.length) })}
                </Badge>
              )}
              {preview.unassignedFallbackCount > 0 && (
                <Badge variant="warning" data-testid="project-import-unassigned-count">
                  {t('import.map.unassignedBadge', { count: String(preview.unassignedFallbackCount) })}
                </Badge>
              )}
              {preview.overdueCount > 0 && (
                <Badge variant="warning" data-testid="project-import-overdue-count">
                  {t('import.map.overdueBadge', { count: String(preview.overdueCount) })}
                </Badge>
              )}
              {preview.rejectedRows.length > 0 && (
                <Badge variant="destructive" data-testid="project-import-rejected-count">
                  {t('import.map.rejectedBadge', { count: String(preview.rejectedRows.length) })}
                </Badge>
              )}
            </div>

            <div className="overflow-hidden rounded-lg border border-border/70">
              <Table className="text-xs">
                <TableHeader className="bg-muted/40 text-muted-foreground">
                  <TableRow>
                    <TableHead className="px-2.5">#</TableHead>
                    <TableHead className="px-2.5">{t('import.fields.title')}</TableHead>
                    <TableHead className="px-2.5">{t('import.fields.status')}</TableHead>
                    <TableHead className="px-2.5">{t('import.fields.priority')}</TableHead>
                    <TableHead className="px-2.5">{t('import.fields.dueOn')}</TableHead>
                    <TableHead className="px-2.5">{t('import.fields.assignee')}</TableHead>
                    <TableHead className="px-2.5">{t('import.fields.checklist')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {preview.tasks.slice(0, PREVIEW_ROW_CAP).map((task) => (
                    <TableRow key={`${task.rowNo}-${task.title}`}>
                      <TableCell className="px-2.5 py-2 tabular-nums text-muted-foreground">
                        {task.rowNo}
                      </TableCell>
                      <TableCell className="max-w-[220px] truncate px-2.5 py-2 font-medium text-foreground">
                        {task.title}
                      </TableCell>
                      <TableCell className="px-2.5 py-2">
                        <Badge variant="outline">
                          {task.columnName ? `${task.columnName} (${statusLabel(task.status)})` : statusLabel(task.status)}
                        </Badge>
                      </TableCell>
                      <TableCell className="px-2.5 py-2 text-muted-foreground">
                        {t(`import.priorities.${task.priority}`)}
                      </TableCell>
                      <TableCell className="px-2.5 py-2 tabular-nums text-muted-foreground">
                        {task.dueOn ?? '-'}
                      </TableCell>
                      <TableCell className="max-w-[140px] truncate px-2.5 py-2 text-muted-foreground">
                        {task.resolvedAssigneeLabel ??
                          (task.assigneeFallback ? t('import.map.unassignedFallback') : '-')}
                      </TableCell>
                      <TableCell className="px-2.5 py-2 tabular-nums text-muted-foreground">
                        {task.checklist.length > 0 ? String(task.checklist.length) : '-'}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
            {preview.tasks.length > PREVIEW_ROW_CAP && (
              <p className="text-xs text-muted-foreground">
                {t('import.preview.cappedNotice', {
                  shown: String(PREVIEW_ROW_CAP),
                  total: String(preview.tasks.length),
                })}
              </p>
            )}

            {importMutation.isError && <ErrorText>{errorMessage(importMutation.error)}</ErrorText>}
          </div>
        )}

        {step === 'summary' && summary && (
          <div className="space-y-5">
            <div aria-live="polite" className="space-y-1">
              <h3 ref={stepHeadingRef} tabIndex={-1} className="text-base font-semibold text-foreground outline-none">
                {t('import.summary.heading')}
              </h3>
              <p className="text-sm text-muted-foreground">
                {t('import.summary.subheading', {
                  imported: String(summary.result.importedTasks),
                  columns: String(summary.result.createdColumns),
                  labels: String(summary.result.createdLabels),
                })}
              </p>
            </div>

            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="rounded-lg border border-success/30 bg-success/5 p-3">
                <p className="text-xs text-muted-foreground">{t('import.summary.importedTasks')}</p>
                <p
                  data-testid="project-import-stat-imported"
                  className="mt-1 text-2xl font-semibold tabular-nums text-success"
                >
                  {summary.result.importedTasks}
                </p>
              </div>
              <div className="rounded-lg border border-border/70 bg-card p-3">
                <p className="text-xs text-muted-foreground">{t('import.summary.columnsAndLabels')}</p>
                <p
                  data-testid="project-import-stat-structure"
                  className="mt-1 text-2xl font-semibold tabular-nums text-foreground"
                >
                  {summary.result.createdColumns + summary.result.createdLabels}
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {t('import.summary.structureDetail', {
                    columns: String(summary.result.createdColumns),
                    labels: String(summary.result.createdLabels),
                  })}
                </p>
              </div>
              <div className="rounded-lg border border-warning/30 bg-warning/5 p-3">
                <p className="text-xs text-muted-foreground">{t('import.summary.unassignedFallback')}</p>
                <p
                  data-testid="project-import-stat-unassigned"
                  className="mt-1 text-2xl font-semibold tabular-nums text-warning"
                >
                  {summary.result.unassignedFallbackTasks}
                </p>
              </div>
              <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-3">
                <p className="text-xs text-muted-foreground">{t('import.summary.skippedRows')}</p>
                <p
                  data-testid="project-import-stat-skipped"
                  className="mt-1 text-2xl font-semibold tabular-nums text-destructive"
                >
                  {summary.allRejectedRows.length}
                </p>
              </div>
            </div>

            {summary.allRejectedRows.length > 0 && (
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs font-semibold text-muted-foreground">
                    {t('import.summary.rejectsListTitle', { count: String(summary.allRejectedRows.length) })}
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className={cn('min-h-11 md:min-h-9', PHONE_TARGET)}
                    data-testid="project-import-download-rejects"
                    onClick={handleDownloadRejects}
                  >
                    <ProjectIcon name="download" className="mr-1.5 size-4" />
                    {t('import.summary.downloadRejects')}
                  </Button>
                </div>
                <div className="overflow-hidden rounded-lg border border-border/70">
                  <Table container={{ className: 'max-h-56 overflow-y-auto' }} className="text-xs">
                    <TableHeader className="sticky top-0 bg-muted/80 text-muted-foreground backdrop-blur">
                      <TableRow>
                        <TableHead className="px-2.5">#</TableHead>
                        <TableHead className="px-2.5">{t('import.fields.title')}</TableHead>
                        <TableHead className="px-2.5">{t('import.summary.reasonColumn')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {summary.allRejectedRows.slice(0, PREVIEW_ROW_CAP).map((row, idx) => (
                        <TableRow key={`${row.rowNo}-${row.reasonCode}-${idx}`}>
                          <TableCell className="px-2.5 py-2 tabular-nums text-muted-foreground">
                            {row.rowNo}
                          </TableCell>
                          <TableCell className="max-w-[220px] truncate px-2.5 py-2 text-foreground">
                            {row.title || '-'}
                          </TableCell>
                          <TableCell className="px-2.5 py-2">
                            <Badge variant={row.reasonCode === 'DUPLICATE_TITLE' ? 'warning' : 'destructive'}>
                              {reasonLabel(row.reasonCode)}
                            </Badge>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                {summary.allRejectedRows.length > PREVIEW_ROW_CAP && (
                  <p className="text-xs text-muted-foreground">
                    {t('import.summary.rejectsCappedNotice', {
                      shown: String(PREVIEW_ROW_CAP),
                      total: String(summary.allRejectedRows.length),
                    })}
                  </p>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <DialogFooter className="border-t border-border/70 px-6 py-3.5">
        {step === 'upload' && (
          <Button type="button" variant="outline" className={cn('min-h-11 md:min-h-9', PHONE_TARGET)} onClick={onClose}>
            {t('import.actions.cancel')}
          </Button>
        )}
        {step === 'map' && preview && (
          <>
            <Button
              type="button"
              variant="outline"
              className={cn('min-h-11 md:min-h-9', PHONE_TARGET)}
              disabled={importMutation.isPending}
              onClick={() => {
                setStep('upload');
                importMutation.reset();
              }}
            >
              {t('import.actions.back')}
            </Button>
            <Button
              type="button"
              className={cn('min-h-11 md:min-h-9', PHONE_TARGET)}
              data-testid="project-import-submit-btn"
              disabled={!canSubmit}
              onClick={() => importMutation.mutate()}
            >
              {importMutation.isPending
                ? t('import.actions.importing')
                : t('import.actions.importCount', { count: String(preview.tasks.length) })}
            </Button>
          </>
        )}
        {step === 'summary' && (
          <Button
            type="button"
            className={cn('min-h-11 md:min-h-9', PHONE_TARGET)}
            data-testid="project-import-done-btn"
            onClick={handleDone}
          >
            {mode === 'new' ? t('import.actions.openProject') : t('import.actions.done')}
          </Button>
        )}
      </DialogFooter>
    </DialogContent>
  );
}

export function ProjectImportDialog({
  open,
  onOpenChange,
  mode,
  targetProjectId,
  targetProjectName,
  onImported,
  step2AssistSlot,
}: ProjectImportDialogProps) {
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
        <ProjectImportDialogBody
          mode={mode}
          targetProjectId={targetProjectId}
          targetProjectName={targetProjectName}
          onImported={onImported}
          step2AssistSlot={step2AssistSlot}
          onPendingChange={handlePendingChange}
          onClose={() => handleOpenChange(false)}
        />
      ) : null}
    </Dialog>
  );
}
