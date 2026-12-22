// SPDX-License-Identifier: AGPL-3.0-only
// Lazy-loaded Notion ZIP, Markdown (.md/.markdown/.txt), and Word (.docx) import dialog (#11750, Wave 37D Slice 1).
// Unpacks files 100% client-side with fail-closed security guards, renders a dry-run preview (note count, notebooks,
// converted wikilinks, duplicate estimate, and privacy warnings), and chunks >200 notes into idempotent oRPC batches.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState, type DragEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  MARKDOWN_IMPORT_MAX_NOTES,
  type EnexExistingNoteRef,
  type MarkdownImportCallInput,
  type MarkdownImportResult,
  type NotebookSummary,
} from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { clientForOrg, errorMessage } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import {
  buildArchiveDryRunPreview,
  chunkImportNotes,
  readBrowserFilesForImport,
  unpackImportedFiles,
  type NoteArchiveErrorCode,
  type NoteArchiveUnpackSuccess,
} from '../../lib/note-archive-import.ts';
import { isSameOrgContext } from '../../lib/notes-cache-guard.ts';
import { toast } from '../../lib/toast.ts';
import { refreshNotes } from '../notes-panel.tsx';
import { ErrorText } from '../ui.tsx';

export interface NoteArchiveImportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  notebooks: readonly NotebookSummary[];
  existingNotes?: readonly EnexExistingNoteRef[];
  defaultNotebookId?: string | null;
  onImported: (result: MarkdownImportResult, meta?: { targetNotebookId: string | null }) => void;
}

export interface ArchiveBatchResumeState {
  nextChunkIndex: number;
  importedNotes: number;
  createdNotebooks: number;
  reusedNotebooks: number;
  skippedDuplicates: number;
  noteIds: string[];
  notebookIds: string[];
}

export function createEmptyResumeState(): ArchiveBatchResumeState {
  return {
    nextChunkIndex: 0,
    importedNotes: 0,
    createdNotebooks: 0,
    reusedNotebooks: 0,
    skippedDuplicates: 0,
    noteIds: [],
    notebookIds: [],
  };
}

export interface ChunkedArchiveRunOutcome {
  result: MarkdownImportResult;
  targetNotebookId: string | null;
  abortedByOrgSwitch: boolean;
}

export async function runChunkedArchiveImport(params: {
  unpacked: NoteArchiveUnpackSuccess;
  targetNotebookId: string | null;
  ignoreFileNotebooks: boolean;
  skipDuplicates: boolean;
  batchKeys: readonly string[];
  resumeState: ArchiveBatchResumeState;
  isContextActive: () => boolean;
  onBatchProgress?: (progress: { current: number; total: number }) => void;
  onPartialCommit?: (committedNotes: number) => void;
  sendBatch: (payload: MarkdownImportCallInput) => Promise<MarkdownImportResult>;
  keyFactory?: () => string;
}): Promise<ChunkedArchiveRunOutcome> {
  const chunks = chunkImportNotes(params.unpacked.notes, MARKDOWN_IMPORT_MAX_NOTES);
  const state = params.resumeState;
  const notebookIdSet = new Set<string>(state.notebookIds);
  const makeKey = params.keyFactory ?? randomBatchKey;
  let abortedByOrgSwitch = false;

  for (let idx = state.nextChunkIndex; idx < chunks.length; idx += 1) {
    if (!params.isContextActive()) {
      abortedByOrgSwitch = true;
      break;
    }
    params.onBatchProgress?.({ current: idx + 1, total: chunks.length });
    const batchResult = await params.sendBatch({
      sourceKind: params.unpacked.sourceKind,
      notes: chunks[idx]!,
      targetNotebookId: params.targetNotebookId,
      ignoreFileNotebooks: params.ignoreFileNotebooks,
      skipDuplicates: params.skipDuplicates,
      idempotencyKey: params.batchKeys[idx] ?? makeKey(),
    });
    state.importedNotes += batchResult.importedNotes;
    state.createdNotebooks += batchResult.createdNotebooks;
    state.reusedNotebooks += batchResult.reusedNotebooks;
    state.skippedDuplicates += batchResult.skippedDuplicates;
    state.noteIds.push(...batchResult.noteIds);
    for (const nbId of batchResult.notebookIds) notebookIdSet.add(nbId);
    state.notebookIds = [...notebookIdSet];
    state.nextChunkIndex = idx + 1;
    params.onPartialCommit?.(state.importedNotes);
  }

  return {
    targetNotebookId: params.targetNotebookId,
    abortedByOrgSwitch,
    result: {
      sourceKind: params.unpacked.sourceKind,
      importedNotes: state.importedNotes,
      createdNotebooks: state.createdNotebooks,
      reusedNotebooks: state.reusedNotebooks,
      skippedDuplicates: state.skippedDuplicates,
      noteIds: [...state.noteIds],
      notebookIds: [...state.notebookIds],
    },
  };
}

export function isDefiniteClientRejection(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const record = error as { status?: unknown; statusCode?: unknown; data?: { status?: unknown } | null };
  const rawStatus = record.status ?? record.statusCode ?? record.data?.status;
  if (typeof rawStatus !== 'number' || !Number.isFinite(rawStatus)) return false;
  return rawStatus >= 400 && rawStatus < 500 && rawStatus !== 408 && rawStatus !== 429;
}

interface ArchiveUploadVars {
  originSlug: string;
  originEpoch: number;
  unpacked: NoteArchiveUnpackSuccess;
  targetNotebookId: string | null;
  ignoreFileNotebooks: boolean;
  skipDuplicates: boolean;
  batchKeys: readonly string[];
}

export function resolveStableBatchKeys(
  cache: { signature: string; keys: string[] } | null,
  signature: string,
  batchCount: number,
  keyFactory: () => string = randomBatchKey,
): { signature: string; keys: string[] } {
  if (cache !== null && cache.signature === signature && cache.keys.length === batchCount) {
    return cache;
  }
  return {
    signature,
    keys: Array.from({ length: batchCount }, () => keyFactory()),
  };
}

function randomBatchKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function resolveArchiveErrorKey(code: NoteArchiveErrorCode): string {
  switch (code) {
    case 'EMPTY_FILE':
      return 'errorEmptyFile';
    case 'ARCHIVE_TOO_LARGE':
      return 'errorArchiveTooLarge';
    case 'ENTRY_TOO_LARGE':
      return 'errorEntryTooLarge';
    case 'INFLATED_TOO_LARGE':
      return 'errorInflatedTooLarge';
    case 'TOO_MANY_ENTRIES':
      return 'errorTooManyEntries';
    case 'ZIP64_UNSUPPORTED':
      return 'errorZip64Unsupported';
    case 'ENCRYPTED_ENTRY':
      return 'errorEncryptedEntry';
    case 'UNSUPPORTED_COMPRESSION':
      return 'errorUnsupportedCompression';
    case 'UNSAFE_PATH':
      return 'errorUnsafePath';
    case 'MACRO_BLOCKED':
      return 'errorMacroBlocked';
    case 'UNSAFE_DOCTYPE':
      return 'errorUnsafeDoctype';
    case 'UNSUPPORTED_FORMAT':
      return 'errorUnsupportedFormat';
    case 'INVALID_UTF8':
      return 'errorInvalidUtf8';
    case 'NO_NOTES_FOUND':
      return 'errorNoNotesFound';
    case 'NOTE_TOO_LONG':
      return 'errorNoteTooLong';
    case 'INVALID_ARCHIVE':
      return 'errorInvalidArchive';
  }
}

export function NoteArchiveImportDialog(props: NoteArchiveImportDialogProps) {
  const tNotes = useTranslations('notes');
  const tCommon = useTranslations('common');
  const t = (key: string, values?: Record<string, string | number>) =>
    tNotes(`archiveImport.${key}` as never, values as never);

  const queryClient = useQueryClient();
  const activeSlugRef = useRef(props.slug);
  activeSlugRef.current = props.slug;

  const fileInputId = useId();
  const targetSelectId = useId();
  const skipDupId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const fileReadSeq = useRef(0);
  const prevOpen = useRef(false);
  const unpackedSeqRef = useRef(0);
  const batchKeysRef = useRef<{ signature: string; keys: string[] } | null>(null);
  const resumeStateRef = useRef<ArchiveBatchResumeState>(createEmptyResumeState());

  const initialTarget = props.defaultNotebookId ?? 'auto';
  const [selectedLabel, setSelectedLabel] = useState<string | null>(null);
  const [unpacked, setUnpacked] = useState<NoteArchiveUnpackSuccess | null>(null);
  const [readingFiles, setReadingFiles] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [parseError, setParseError] = useState<string | null>(null);
  const [targetValue, setTargetValue] = useState<string>(initialTarget);
  const [skipDuplicates, setSkipDuplicates] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{ current: number; total: number } | null>(null);
  const [committedNotesCount, setCommittedNotesCount] = useState(0);
  const [optionsLockedForRetry, setOptionsLockedForRetry] = useState(false);

  useEffect(() => {
    const opening = props.open && !prevOpen.current;
    prevOpen.current = props.open;
    if (opening) {
      fileReadSeq.current += 1;
      setSelectedLabel(null);
      setUnpacked(null);
      setReadingFiles(false);
      setDragging(false);
      setParseError(null);
      setTargetValue(initialTarget);
      setSkipDuplicates(false);
      setBatchProgress(null);
      setCommittedNotesCount(0);
      setOptionsLockedForRetry(false);
      batchKeysRef.current = null;
      resumeStateRef.current = createEmptyResumeState();
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  }, [props.open, initialTarget]);

  const preview = useMemo(() => {
    if (!unpacked) return null;
    const targetNotebookId = targetValue !== 'auto' && targetValue !== 'unfiled' ? targetValue : null;
    const overrideNotebook =
      targetNotebookId !== null
        ? (props.notebooks.find((b) => b.id === targetNotebookId)?.name ?? null)
        : null;
    return buildArchiveDryRunPreview(
      unpacked,
      props.notebooks.filter((b) => b.visibility === 'private'),
      props.existingNotes ?? [],
      {
        targetNotebookId,
        overrideNotebookName: overrideNotebook,
        unfiled: targetValue === 'unfiled',
      },
    );
  }, [unpacked, targetValue, props.notebooks, props.existingNotes]);

  const upload = useMutation({
    mutationFn: async (vars: ArchiveUploadVars): Promise<ChunkedArchiveRunOutcome> => {
      const api = clientForOrg(vars.originSlug);
      const isContextActive = () =>
        isSameOrgContext(vars.originSlug, activeSlugRef) && getCacheEpoch(queryClient) === vars.originEpoch;
      try {
        return await runChunkedArchiveImport({
          unpacked: vars.unpacked,
          targetNotebookId: vars.targetNotebookId,
          ignoreFileNotebooks: vars.ignoreFileNotebooks,
          skipDuplicates: vars.skipDuplicates,
          batchKeys: vars.batchKeys,
          resumeState: resumeStateRef.current,
          isContextActive,
          onBatchProgress: setBatchProgress,
          onPartialCommit: setCommittedNotesCount,
          sendBatch: (payload) => api.notes.importMarkdown(payload),
        });
      } catch (err) {
        if (resumeStateRef.current.importedNotes > 0 && isContextActive()) {
          void refreshNotes();
        }
        throw err;
      }
    },
    onSuccess: (outcome, vars) => {
      setBatchProgress(null);
      const r = outcome.result;
      if (outcome.abortedByOrgSwitch || !isSameOrgContext(vars.originSlug, activeSlugRef) || getCacheEpoch(queryClient) !== vars.originEpoch) {
        if (r.importedNotes > 0) {
          toast(
            t('abortedOrgSwitchToast', {
              notes: r.importedNotes,
              total: vars.unpacked.notes.length,
              org: vars.originSlug,
            }),
            'error',
          );
        }
        return;
      }
      toast(
        r.skippedDuplicates > 0
          ? t('doneSkippedToast', { notes: r.importedNotes, skipped: r.skippedDuplicates })
          : t('doneToast', { notes: r.importedNotes }),
        'success',
      );
      resumeStateRef.current = createEmptyResumeState();
      setCommittedNotesCount(0);
      setOptionsLockedForRetry(false);
      props.onOpenChange(false);
      props.onImported(r, { targetNotebookId: outcome.targetNotebookId });
    },
    onError: (err) => {
      setBatchProgress(null);
      setOptionsLockedForRetry(!isDefiniteClientRejection(err));
    },
  });

  const handleSelectedFiles = async (fileList: FileList | readonly File[] | null) => {
    const seq = ++fileReadSeq.current;
    upload.reset();
    setParseError(null);
    setUnpacked(null);
    setBatchProgress(null);
    setCommittedNotesCount(0);
    setOptionsLockedForRetry(false);
    resumeStateRef.current = createEmptyResumeState();
    batchKeysRef.current = null;

    const list = fileList ? Array.from(fileList) : [];
    if (list.length === 0) {
      setSelectedLabel(null);
      setReadingFiles(false);
      return;
    }

    setSelectedLabel(list.length === 1 ? (list[0]?.name ?? null) : t('selectedMultiFiles', { count: list.length }));
    setReadingFiles(true);

    try {
      const readRes = await readBrowserFilesForImport(list);
      if (fileReadSeq.current !== seq) return;
      if (!readRes.ok) {
        setParseError(t(resolveArchiveErrorKey(readRes.code)));
        return;
      }
      const unpackedRes = await unpackImportedFiles(readRes.files);
      if (fileReadSeq.current !== seq) return;
      if (!unpackedRes.ok) {
        if (unpackedRes.code === 'NOTE_TOO_LONG' && unpackedRes.subject) {
          setParseError(t('errorNoteTooLongNamed', { title: unpackedRes.subject }));
        } else {
          setParseError(t(resolveArchiveErrorKey(unpackedRes.code)));
        }
        return;
      }
      unpackedSeqRef.current += 1;
      batchKeysRef.current = null;
      resumeStateRef.current = createEmptyResumeState();
      setCommittedNotesCount(0);
      setUnpacked(unpackedRes);
    } catch {
      if (fileReadSeq.current === seq) {
        setParseError(t('errorInvalidArchive'));
      }
    } finally {
      if (fileReadSeq.current === seq) setReadingFiles(false);
    }
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (!dragging) setDragging(true);
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDragging(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    if (upload.isPending) return;
    void handleSelectedFiles(event.dataTransfer.files);
  };

  const canConfirm = !readingFiles && !upload.isPending && unpacked !== null && preview !== null && parseError === null;

  const handleConfirm = () => {
    if (!unpacked) return;
    const targetNotebookId = targetValue !== 'auto' && targetValue !== 'unfiled' ? targetValue : null;
    const ignoreFileNotebooks = targetValue === 'unfiled';
    const batchCount = Math.max(1, chunkImportNotes(unpacked.notes, MARKDOWN_IMPORT_MAX_NOTES).length);
    const signature = `${props.slug}:${unpackedSeqRef.current}:${targetNotebookId ?? 'auto'}:${ignoreFileNotebooks}:${skipDuplicates}`;
    const stable = resolveStableBatchKeys(batchKeysRef.current, signature, batchCount);
    batchKeysRef.current = stable;
    upload.mutate({
      originSlug: props.slug,
      originEpoch: getCacheEpoch(queryClient),
      unpacked,
      targetNotebookId,
      ignoreFileNotebooks,
      skipDuplicates,
      batchKeys: stable.keys,
    });
  };

  return (
    <Dialog open={props.open} onOpenChange={(next) => { if (!upload.isPending) props.onOpenChange(next); }}>
      <DialogContent closeLabel={tCommon('cancel')} className="sm:max-w-lg" data-testid="archive-import-dialog">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor={fileInputId}>{t('fileLabel')}</Label>
            <div
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={handleDrop}
              data-testid="archive-import-dropzone"
              className={`flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed p-4 text-center transition-colors ${
                dragging ? 'border-primary bg-primary/5' : 'border-border bg-muted/20'
              }`}
            >
              <input
                ref={fileInputRef}
                id={fileInputId}
                type="file"
                multiple
                tabIndex={-1}
                disabled={upload.isPending}
                accept=".zip,.md,.markdown,.txt,.docx,application/zip,text/markdown,text/plain,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                data-testid="archive-import-file-input"
                className="sr-only"
                onChange={(e) => {
                  const picked = e.target.files ? Array.from(e.target.files) : [];
                  e.target.value = '';
                  void handleSelectedFiles(picked);
                }}
              />
              <ProjectIcon name="upload" className="size-5 text-subtle-foreground" />
              <p className="text-sm text-foreground">{selectedLabel ?? t('dropzonePrompt')}</p>
              <Button
                type="button"
                variant="outline"
                disabled={upload.isPending}
                className="min-h-11"
                data-testid="archive-import-pick-btn"
                onClick={() => fileInputRef.current?.click()}
              >
                {selectedLabel ? t('changeFiles') : t('pickFiles')}
              </Button>
            </div>
            <p className="text-xs text-subtle-foreground">{t('fileHint')}</p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={targetSelectId}>{t('targetLabel')}</Label>
            <NativeSelect
              id={targetSelectId}
              value={targetValue}
              disabled={upload.isPending || optionsLockedForRetry}
              data-testid="archive-import-target-select"
              onChange={(e) => setTargetValue(e.target.value)}
              className="min-h-11 w-full"
            >
              <NativeSelectOption value="auto">{t('targetFromFile')}</NativeSelectOption>
              <NativeSelectOption value="unfiled">{t('targetUnfiled')}</NativeSelectOption>
              {props.notebooks.map((nb) => (
                <NativeSelectOption key={nb.id} value={nb.id}>
                  {nb.stackName ? `${nb.stackName} / ${nb.name}` : nb.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          <label htmlFor={skipDupId} className="flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
            <Checkbox
              id={skipDupId}
              checked={skipDuplicates}
              disabled={upload.isPending || optionsLockedForRetry}
              data-testid="archive-import-skip-duplicates"
              onCheckedChange={(checked) => setSkipDuplicates(checked === true)}
            />
            <span>{t('skipDuplicates')}</span>
          </label>

          {readingFiles && (
            <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3" aria-busy="true" role="status">
              <p className="text-xs text-subtle-foreground">{t('parsing')}</p>
              <Skeleton className="h-3.5 w-2/5" />
              <Skeleton className="h-3.5 w-3/4" />
            </div>
          )}

          {parseError && (
            <div
              className="rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-sm text-destructive"
              role="alert"
              data-testid="archive-import-parse-error"
            >
              {parseError}
            </div>
          )}

          {preview && (
            <section
              aria-label={t('previewHeading')}
              data-testid="archive-dry-run-preview"
              className="space-y-2 rounded-lg border border-border bg-muted/30 p-3 text-sm"
            >
              <h3 className="text-xs font-medium text-subtle-foreground">{t('previewHeading')}</h3>
              <ul className="space-y-1 text-foreground">
                <li>{t('summaryNotes', { count: preview.notesCount })}</li>
                {preview.tagsCount > 0 && <li>{t('summaryTags', { count: preview.tagsCount })}</li>}
                {preview.notebooksNew.length > 0 && (
                  <li>{t('summaryNotebooksNew', { names: preview.notebooksNew.join(', ') })}</li>
                )}
                {preview.notebooksExisting.length > 0 && (
                  <li>{t('summaryNotebooksReuse', { names: preview.notebooksExisting.join(', ') })}</li>
                )}
                {preview.convertedWikilinks > 0 && (
                  <li>{t('summaryWikilinks', { count: preview.convertedWikilinks })}</li>
                )}
                {preview.duplicateTitles > 0 && (
                  <li className="text-subtle-foreground">{t('summaryDuplicateTitles', { count: preview.duplicateTitles })}</li>
                )}
                {preview.strippedRemoteImages > 0 && (
                  <li className="text-subtle-foreground">
                    {t('summaryStrippedImages', { count: preview.strippedRemoteImages })}
                  </li>
                )}
                {preview.warnings
                  .filter((w) => w.kind !== 'stripped_remote_images')
                  .map((w) => (
                    <li key={w.kind} className="text-subtle-foreground">
                      {w.kind === 'skipped_assets'
                        ? t('warningSkippedAssets', { count: w.count })
                        : w.kind === 'skipped_nested_archives'
                          ? t('warningSkippedNestedArchives', { count: w.count })
                          : t('warningTruncatedCsv', { count: w.count })}
                    </li>
                  ))}
                {preview.batchCount > 1 && (
                  <li className="text-subtle-foreground">{t('summaryBatchCount', { count: preview.batchCount })}</li>
                )}
              </ul>
              <p className="text-xs text-subtle-foreground">{t('privacyNotice')}</p>
            </section>
          )}

          {committedNotesCount > 0 && preview && (
            <div
              className="rounded-lg border border-border bg-muted/30 p-3 text-sm text-foreground"
              role="status"
              data-testid="archive-import-partial-progress"
            >
              {t('partialCommitNotice', {
                imported: committedNotesCount,
                total: preview.notesCount,
              })}
            </div>
          )}

          {upload.error && <ErrorText>{errorMessage(upload.error)}</ErrorText>}
        </div>

        <DialogFooter>
          <DialogClose render={<Button type="button" variant="outline" className="min-h-11" disabled={upload.isPending} />}>
            {tCommon('cancel')}
          </DialogClose>
          <Button
            type="button"
            disabled={!canConfirm}
            loading={upload.isPending}
            data-testid="archive-import-confirm"
            className="min-h-11"
            onClick={handleConfirm}
          >
            {upload.isPending
              ? batchProgress && batchProgress.total > 1
                ? t('importingBatch', { current: batchProgress.current, total: batchProgress.total })
                : t('importing')
              : t('confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
