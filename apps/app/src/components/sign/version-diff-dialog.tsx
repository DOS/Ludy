// SPDX-License-Identifier: AGPL-3.0-only
// PDF Contract Version Diff modal (So sanh ban sua doi, #3822, #6722):
// compares two uploaded or org-stored PDFs deterministically (100% AI-off parity) with word-level
// side-by-side and inline redline rendering, smart material-change filters, and optional Vy risk deltas.
import { useMutation } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  MAX_UPLOAD_BYTES,
  type SignDiffChangeTag,
  type SignDiffHunk,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { useAiBlock } from '../ai-action-button.tsx';
import { AiMeter } from '../ai-meter.tsx';
import { ErrorText } from '../ui.tsx';
import { errorMessage } from '../../lib/api.ts';
import {
  downloadSignPdfBytes,
  signApi,
  uploadSignPdf,
  type SignDiffCompareResult,
  type SignEnvelopeSummary,
} from '../../lib/sign-api.ts';
import { copyTextToClipboard } from '../../lib/sign-hash.ts';
import { extractPdfPagesText, looksLikePdfBytes } from '../../lib/sign-pdf.ts';
import { toast } from '../../lib/toast.ts';

type DiffViewMode = 'inline' | 'side-by-side';
type DiffFilterMode = 'all' | 'changes' | 'material';

export interface VersionDiffDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  existingEnvelopes: readonly Pick<SignEnvelopeSummary, 'id' | 'title' | 'sourceFileId'>[];
  initialV1EnvelopeId?: string | undefined;
  initialV2EnvelopeId?: string | undefined;
  initialResult?: SignDiffCompareResult | undefined;
  initialViewMode?: DiffViewMode | undefined;
  initialFilterMode?: DiffFilterMode | undefined;
  onEnvelopeCreated?: ((envelopeId: string) => void) | undefined;
}

const SEVERITY_BADGE = {
  low: 'secondary',
  medium: 'warning',
  high: 'destructive',
} as const;

const HUNK_BADGE = {
  added: 'success',
  removed: 'destructive',
  modified: 'warning',
  unchanged: 'outline',
} as const;

const MATERIAL_TAGS: ReadonlySet<SignDiffChangeTag> = new Set(['money', 'date', 'term']);
const DISPLAY_TAGS: readonly SignDiffChangeTag[] = ['money', 'date', 'term', 'party'];

function isMaterialHunk(hunk: SignDiffHunk): boolean {
  if (hunk.kind === 'unchanged') return false;
  return (hunk.changeTags ?? []).some((tag) => MATERIAL_TAGS.has(tag));
}

function tagBadgeVariant(tag: SignDiffChangeTag): 'warning' | 'secondary' | 'outline' {
  if (tag === 'money') return 'warning';
  if (tag === 'date') return 'secondary';
  return 'outline';
}

function renderInlineRedlineBlock(hunk: SignDiffHunk) {
  const segments = hunk.inlineSegments;
  if (segments && segments.length > 0) {
    return (
      <div className="rounded bg-muted/30 px-2.5 py-1.5 leading-relaxed text-foreground break-words" data-testid={`diff-inline-hunk-${hunk.index}`}>
        {segments.map((seg, idx) => {
          if (seg.kind === 'removed') {
            return (
              <del
                key={idx}
                className="rounded bg-destructive/15 px-0.5 text-destructive line-through"
                data-diff-seg="removed"
              >
                {seg.text}
              </del>
            );
          }
          if (seg.kind === 'added') {
            return (
              <ins
                key={idx}
                className="rounded bg-success/15 px-0.5 text-success underline"
                data-diff-seg="added"
              >
                {seg.text}
              </ins>
            );
          }
          return <span key={idx}>{seg.text}</span>;
        })}
      </div>
    );
  }

  return (
    <div className="space-y-1 rounded bg-muted/30 px-2.5 py-1.5 leading-relaxed text-foreground break-words" data-testid={`diff-inline-hunk-${hunk.index}`}>
      {hunk.beforeText && hunk.kind !== 'added' ? (
        <p>
          <del className="rounded bg-destructive/15 px-0.5 text-destructive line-through" data-diff-seg="removed">
            {hunk.beforeText}
          </del>
        </p>
      ) : null}
      {hunk.afterText && hunk.kind !== 'removed' ? (
        <p>
          <ins className="rounded bg-success/15 px-0.5 text-success underline" data-diff-seg="added">
            {hunk.afterText}
          </ins>
        </p>
      ) : null}
    </div>
  );
}

function renderSideBySideBlock(hunk: SignDiffHunk, beforeLabel: string, afterLabel: string) {
  const segments = hunk.inlineSegments;
  const hasSegments = Boolean(segments && segments.length > 0);

  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" data-testid={`diff-sbs-hunk-${hunk.index}`}>
      <div className="min-w-0 rounded bg-destructive/10 px-2.5 py-1.5 leading-relaxed text-foreground break-words">
        <p className="mb-1 text-[11px] font-medium text-destructive">{beforeLabel}</p>
        {hasSegments ? (
          <div>
            {segments!
              .filter((seg) => seg.kind !== 'added')
              .map((seg, idx) =>
                seg.kind === 'removed' ? (
                  <del
                    key={idx}
                    className="rounded bg-destructive/15 px-0.5 text-destructive line-through"
                    data-diff-seg="removed"
                  >
                    {seg.text}
                  </del>
                ) : (
                  <span key={idx}>{seg.text}</span>
                ),
              )}
          </div>
        ) : hunk.beforeText && hunk.kind !== 'added' ? (
          <del className="rounded bg-destructive/15 px-0.5 text-destructive line-through" data-diff-seg="removed">
            {hunk.beforeText}
          </del>
        ) : (
          <span className="text-muted-foreground">-</span>
        )}
      </div>

      <div className="min-w-0 rounded bg-success/10 px-2.5 py-1.5 leading-relaxed text-foreground break-words">
        <p className="mb-1 text-[11px] font-medium text-success">{afterLabel}</p>
        {hasSegments ? (
          <div>
            {segments!
              .filter((seg) => seg.kind !== 'removed')
              .map((seg, idx) =>
                seg.kind === 'added' ? (
                  <ins
                    key={idx}
                    className="rounded bg-success/15 px-0.5 text-success underline"
                    data-diff-seg="added"
                  >
                    {seg.text}
                  </ins>
                ) : (
                  <span key={idx}>{seg.text}</span>
                ),
              )}
          </div>
        ) : hunk.afterText && hunk.kind !== 'removed' ? (
          <ins className="rounded bg-success/15 px-0.5 text-success underline" data-diff-seg="added">
            {hunk.afterText}
          </ins>
        ) : (
          <span className="text-muted-foreground">-</span>
        )}
      </div>
    </div>
  );
}

export function VersionDiffDialog({
  open,
  onOpenChange,
  existingEnvelopes,
  initialV1EnvelopeId,
  initialV2EnvelopeId,
  initialResult,
  initialViewMode = 'inline',
  initialFilterMode = 'changes',
  onEnvelopeCreated,
}: VersionDiffDialogProps) {
  const t = useTranslations('sign.diff');
  const tSign = useTranslations('sign');
  const common = useTranslations('common');

  const [envIdV1, setEnvIdV1] = useState(initialV1EnvelopeId ?? '');
  const [envIdV2, setEnvIdV2] = useState(initialV2EnvelopeId ?? '');
  const [fileV1, setFileV1] = useState<File | null>(null);
  const [fileV2, setFileV2] = useState<File | null>(null);
  const [includeAi, setIncludeAi] = useState(true);
  // With AI off or the budget spent the comparison still runs without the AI part: the box that asks for it says why it is off.
  const aiBlock = useAiBlock('sign');
  const aiBlocked = aiBlock.reason !== null;
  const includeAiNow = includeAi && !aiBlocked;
  const aiReasonId = useId();
  const [viewMode, setViewMode] = useState<DiffViewMode>(initialViewMode);
  const [filterMode, setFilterMode] = useState<DiffFilterMode>(initialFilterMode);
  const [formError, setFormError] = useState<string | null>(null);
  const [result, setResult] = useState<SignDiffCompareResult | null>(initialResult ?? null);
  const [resolvedV2Source, setResolvedV2Source] = useState<{
    title: string;
    existingFileId?: string;
    uploadedFile?: File;
  } | null>(null);

  const wasOpenRef = useRef(false);
  const autoComparePendingRef = useRef(false);

  const selectableEnvelopes = useMemo(
    () => existingEnvelopes.filter((e) => e.sourceFileId !== null),
    [existingEnvelopes],
  );

  const compareMutation = useMutation({
    mutationFn: async (overrides?: { envIdV1?: string; envIdV2?: string }) => {
      const targetV1 = overrides?.envIdV1 ?? envIdV1;
      const targetV2 = overrides?.envIdV2 ?? envIdV2;
      const env1 = selectableEnvelopes.find((e) => e.id === targetV1) ?? null;
      const env2 = selectableEnvelopes.find((e) => e.id === targetV2) ?? null;
      const fileIdV1 = env1?.sourceFileId ?? null;
      const fileIdV2 = env2?.sourceFileId ?? null;
      if ((!fileIdV1 && !fileV1) || (!fileIdV2 && !fileV2)) {
        throw new Error(t('missingBothError'));
      }

      const bytesV1 = fileIdV1
        ? await downloadSignPdfBytes(fileIdV1)
        : new Uint8Array(await fileV1!.arrayBuffer());
      const bytesV2 = fileIdV2
        ? await downloadSignPdfBytes(fileIdV2)
        : new Uint8Array(await fileV2!.arrayBuffer());

      const rawPagesV1 = await extractPdfPagesText(bytesV1);
      const rawPagesV2 = await extractPdfPagesText(bytesV2);
      const pagesV1 = rawPagesV1.length > 0 ? rawPagesV1 : [{ page: 1, text: '' }];
      const pagesV2 = rawPagesV2.length > 0 ? rawPagesV2 : [{ page: 1, text: '' }];

      const titleV1 = env1 ? env1.title : fileV1!.name.replace(/\.pdf$/i, '');
      const titleV2 = env2 ? env2.title : fileV2!.name.replace(/\.pdf$/i, '');

      const compared = await signApi.comparePdfVersions({
        titleV1,
        titleV2,
        ...(fileIdV1 ? { fileIdV1 } : {}),
        ...(fileIdV2 ? { fileIdV2 } : {}),
        pagesV1,
        pagesV2,
        includeAi: includeAiNow,
      });

      setResolvedV2Source({
        title: titleV2,
        ...(fileIdV2 ? { existingFileId: fileIdV2 } : {}),
        ...(fileV2 ? { uploadedFile: fileV2 } : {}),
      });
      return compared;
    },
    onSuccess: (data) => {
      setFormError(null);
      setResult(data);
    },
    onError: (err) => {
      setFormError(errorMessage(err));
    },
  });

  // Poll-safe open transition sync: pre-select initial v1/v2 envelopes once per open without overwriting user edits on background refetch.
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      wasOpenRef.current = true;
      if (initialV1EnvelopeId !== undefined || initialV2EnvelopeId !== undefined) {
        setEnvIdV1(initialV1EnvelopeId ?? '');
        setEnvIdV2(initialV2EnvelopeId ?? '');
        setFileV1(null);
        setFileV2(null);
        if (!initialResult) {
          setResult(null);
        }
        setFormError(null);
        autoComparePendingRef.current = Boolean(initialV1EnvelopeId && initialV2EnvelopeId && !initialResult);
      }
    } else if (!open) {
      wasOpenRef.current = false;
      autoComparePendingRef.current = false;
    }
  }, [open, initialV1EnvelopeId, initialV2EnvelopeId, initialResult]);

  // Auto-trigger comparison once both pre-selected envelopes are available in selectableEnvelopes.
  useEffect(() => {
    if (!open || !autoComparePendingRef.current) return;
    if (!initialV1EnvelopeId || !initialV2EnvelopeId) return;
    const hasV1 = selectableEnvelopes.some((e) => e.id === initialV1EnvelopeId);
    const hasV2 = selectableEnvelopes.some((e) => e.id === initialV2EnvelopeId);
    if (hasV1 && hasV2 && !compareMutation.isPending) {
      autoComparePendingRef.current = false;
      compareMutation.mutate({ envIdV1: initialV1EnvelopeId, envIdV2: initialV2EnvelopeId });
    }
  }, [open, initialV1EnvelopeId, initialV2EnvelopeId, selectableEnvelopes, compareMutation]);

  const handleFilePick = async (
    event: React.ChangeEvent<HTMLInputElement>,
    slot: 'v1' | 'v2',
  ) => {
    setFormError(null);
    const file = event.target.files?.[0] ?? null;
    if (!file) {
      if (slot === 'v1') setFileV1(null);
      else setFileV2(null);
      return;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      setFormError(tSign('pdfTooLarge'));
      return;
    }
    const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
    if (!looksLikePdfBytes(head)) {
      setFormError(tSign('pdfInvalidType'));
      return;
    }
    if (slot === 'v1') {
      setFileV1(file);
      setEnvIdV1('');
    } else {
      setFileV2(file);
      setEnvIdV2('');
    }
  };

  const createFromV2Mutation = useMutation({
    mutationFn: async () => {
      if (!resolvedV2Source) throw new Error(t('missingBothError'));
      const sourceFileId = resolvedV2Source.existingFileId
        ? resolvedV2Source.existingFileId
        : (await uploadSignPdf(resolvedV2Source.uploadedFile!)).fileId;
      return signApi.createEnvelope({
        title: resolvedV2Source.title || 'Revised Contract v2',
        routingMode: 'parallel',
        sourceFileId,
      });
    },
    onSuccess: (created) => {
      onOpenChange(false);
      onEnvelopeCreated?.(created.envelopeId);
    },
    onError: (err) => {
      setFormError(errorMessage(err));
    },
  });

  const materialCount = useMemo(() => {
    if (!result) return 0;
    if (typeof result.diff.stats.materialCount === 'number') {
      return result.diff.stats.materialCount;
    }
    return result.diff.hunks.filter(isMaterialHunk).length;
  }, [result]);

  const visibleHunks = useMemo(() => {
    if (!result) return [];
    if (filterMode === 'all') return result.diff.hunks;
    if (filterMode === 'material') return result.diff.hunks.filter(isMaterialHunk);
    return result.diff.hunks.filter((h) => h.kind !== 'unchanged');
  }, [result, filterMode]);

  const handleCopySummary = async () => {
    if (!result) return;
    const lines: string[] = [
      `${t('copySummaryHeader')} (+${result.diff.stats.addedCount} / -${result.diff.stats.removedCount} / ~${result.diff.stats.modifiedCount}, ${t('filterMaterial')}: ${materialCount})`,
    ];
    if (result.summaryText) {
      lines.push('', `${t('vyDeltaHeading')}: ${result.summaryText}`);
    }
    if (result.riskDeltas.length > 0) {
      for (const delta of result.riskDeltas) {
        lines.push(`- [${delta.severity}] ${delta.title}: ${delta.explanation}`);
      }
    }
    const highlights = result.diff.hunks.filter(isMaterialHunk).slice(0, 5);
    const fallbackChanges = highlights.length > 0
      ? highlights
      : result.diff.hunks.filter((h) => h.kind !== 'unchanged').slice(0, 5);
    if (fallbackChanges.length > 0) {
      lines.push('', t('copySummaryTopChangesHeading'));
      for (const h of fallbackChanges) {
        const before = h.beforeText ? h.beforeText.slice(0, 140) : '-';
        const after = h.afterText ? h.afterText.slice(0, 140) : '-';
        lines.push(`- [${h.kind}] ${before} -> ${after}`);
      }
    }
    const ok = await copyTextToClipboard(lines.join('\n'));
    if (ok) {
      toast(t('copySummaryToast'));
    } else {
      toast(t('copySummaryFailedToast'), 'error');
    }
  };

  const tagLabel = (tag: SignDiffChangeTag): string => {
    if (tag === 'money') return t('tagMoney');
    if (tag === 'date') return t('tagDate');
    if (tag === 'term') return t('tagTerm');
    return t('tagParty');
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-4xl" closeLabel={common('close')}>
        <DialogHeader>
          <DialogTitle>{t('dialogTitle')}</DialogTitle>
          <DialogDescription>{t('dialogDescription')}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4 text-xs">
          <AiMeter module="sign" />
          {formError ? <ErrorText>{formError}</ErrorText> : null}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-2 rounded-md border bg-muted/20 p-3">
              <p className="font-semibold text-foreground">{t('v1Heading')}</p>
              <div className="space-y-1">
                <Label htmlFor="sign-diff-file-v1">{t('sourceUploadLabel')}</Label>
                <Input
                  id="sign-diff-file-v1"
                  type="file"
                  accept="application/pdf,.pdf"
                  className="min-h-11"
                  onChange={(e) => void handleFilePick(e, 'v1')}
                  data-testid="sign-diff-file-v1"
                />
              </div>
              {selectableEnvelopes.length > 0 ? (
                <div className="space-y-1">
                  <Label htmlFor="sign-diff-env-v1">{t('sourceExistingOption')}</Label>
                  <NativeSelect
                    id="sign-diff-env-v1"
                    value={envIdV1}
                    className="min-h-11 w-full"
                    onChange={(e) => {
                      setEnvIdV1(e.target.value);
                      if (e.target.value) setFileV1(null);
                    }}
                    data-testid="sign-diff-env-v1"
                  >
                    <NativeSelectOption value="">{t('sourceNoneOption')}</NativeSelectOption>
                    {selectableEnvelopes.map((env) => (
                      <NativeSelectOption key={env.id} value={env.id}>
                        {env.title}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              ) : null}
            </div>

            <div className="space-y-2 rounded-md border bg-muted/20 p-3">
              <p className="font-semibold text-foreground">{t('v2Heading')}</p>
              <div className="space-y-1">
                <Label htmlFor="sign-diff-file-v2">{t('sourceUploadLabel')}</Label>
                <Input
                  id="sign-diff-file-v2"
                  type="file"
                  accept="application/pdf,.pdf"
                  className="min-h-11"
                  onChange={(e) => void handleFilePick(e, 'v2')}
                  data-testid="sign-diff-file-v2"
                />
              </div>
              {selectableEnvelopes.length > 0 ? (
                <div className="space-y-1">
                  <Label htmlFor="sign-diff-env-v2">{t('sourceExistingOption')}</Label>
                  <NativeSelect
                    id="sign-diff-env-v2"
                    value={envIdV2}
                    className="min-h-11 w-full"
                    onChange={(e) => {
                      setEnvIdV2(e.target.value);
                      if (e.target.value) setFileV2(null);
                    }}
                    data-testid="sign-diff-env-v2"
                  >
                    <NativeSelectOption value="">{t('sourceNoneOption')}</NativeSelectOption>
                    {selectableEnvelopes.map((env) => (
                      <NativeSelectOption key={env.id} value={env.id}>
                        {env.title}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              ) : null}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor="sign-diff-include-ai" className="flex min-h-11 cursor-pointer items-center gap-2">
              <Checkbox
                id="sign-diff-include-ai"
                checked={includeAiNow}
                disabled={aiBlocked}
                aria-describedby={aiBlocked ? aiReasonId : undefined}
                onCheckedChange={(checked) => setIncludeAi(Boolean(checked))}
                data-testid="sign-diff-include-ai-checkbox"
              />
              <span>{t('includeAiLabel')}</span>
            </label>
            <Button
              type="button"
              className="min-h-11"
              loading={compareMutation.isPending}
              onClick={() => compareMutation.mutate(undefined)}
              data-testid="sign-diff-run-btn"
            >
              {compareMutation.isPending ? t('comparingButton') : t('compareButton')}
            </Button>
          </div>
          {aiBlock.reason !== null ? (
            <p id={aiReasonId} className="text-xs text-muted-foreground" data-testid="sign-diff-ai-blocked">
              {aiBlock.reason}
            </p>
          ) : null}

          {result ? (
            <div className="space-y-3 border-t pt-3" data-testid="sign-diff-results">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap gap-1.5">
                  <Badge variant="success">{t('statsAdded', { count: String(result.diff.stats.addedCount) })}</Badge>
                  <Badge variant="destructive">{t('statsRemoved', { count: String(result.diff.stats.removedCount) })}</Badge>
                  <Badge variant="warning">{t('statsModified', { count: String(result.diff.stats.modifiedCount) })}</Badge>
                  <Badge variant="outline">{t('statsUnchanged', { count: String(result.diff.stats.unchangedCount) })}</Badge>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11"
                  onClick={() => void handleCopySummary()}
                  data-testid="diff-copy-summary-btn"
                >
                  {t('copySummaryButton')}
                </Button>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('viewModeGroupLabel')}>
                  <Button
                    type="button"
                    size="sm"
                    variant={viewMode === 'inline' ? 'default' : 'outline'}
                    className="min-h-11"
                    aria-pressed={viewMode === 'inline'}
                    onClick={() => setViewMode('inline')}
                    data-testid="diff-mode-inline"
                  >
                    {t('viewModeInline')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={viewMode === 'side-by-side' ? 'default' : 'outline'}
                    className="min-h-11"
                    aria-pressed={viewMode === 'side-by-side'}
                    onClick={() => setViewMode('side-by-side')}
                    data-testid="diff-mode-side-by-side"
                  >
                    {t('viewModeSideBySide')}
                  </Button>
                </div>

                <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('filterGroupLabel')}>
                  <Button
                    type="button"
                    size="sm"
                    variant={filterMode === 'all' ? 'secondary' : 'outline'}
                    className="min-h-11"
                    aria-pressed={filterMode === 'all'}
                    onClick={() => setFilterMode('all')}
                    data-testid="diff-filter-all"
                  >
                    {t('filterAll')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={filterMode === 'changes' ? 'secondary' : 'outline'}
                    className="min-h-11"
                    aria-pressed={filterMode === 'changes'}
                    onClick={() => setFilterMode('changes')}
                    data-testid="diff-filter-changes"
                  >
                    {t('filterChanges')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={filterMode === 'material' ? 'secondary' : 'outline'}
                    className="min-h-11 gap-1.5"
                    aria-pressed={filterMode === 'material'}
                    onClick={() => setFilterMode('material')}
                    data-testid="diff-filter-material"
                  >
                    <span>{t('filterMaterial')}</span>
                    <Badge variant="warning" data-testid="diff-material-count-badge">
                      {materialCount}
                    </Badge>
                  </Button>
                </div>
              </div>

              {includeAiNow && (result.ai === 'off' || result.ai === 'budget') ? (
                <p className="rounded-md border bg-muted/40 p-2.5 text-muted-foreground" data-testid="sign-diff-ai-off-notice">
                  {t('vyAiOffNotice')}
                </p>
              ) : null}

              {result.summaryText || result.riskDeltas.length > 0 ? (
                <div
                  className="space-y-2 rounded-md border border-dashed border-proposal bg-proposal/10 p-3"
                  data-testid="sign-diff-vy-delta-card"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-foreground">{t('vyDeltaHeading')}</span>
                    <Badge variant="secondary">{t('vyProposalBadge')}</Badge>
                  </div>
                  {result.summaryText ? <p className="text-foreground">{result.summaryText}</p> : null}
                  {result.riskDeltas.map((delta, idx) => (
                    <div key={`${idx}-${delta.title}`} className="space-y-1 rounded border bg-card p-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant={SEVERITY_BADGE[delta.severity]}>{delta.severity}</Badge>
                        <span className="font-medium text-foreground">{delta.title}</span>
                      </div>
                      {delta.beforeQuote ? (
                        <p className="italic text-muted-foreground">
                          {t('beforeLabel')} &ldquo;{delta.beforeQuote}&rdquo;
                        </p>
                      ) : null}
                      {delta.afterQuote ? (
                        <p className="italic text-muted-foreground">
                          {t('afterLabel')} &ldquo;{delta.afterQuote}&rdquo;
                        </p>
                      ) : null}
                      <p className="text-foreground">{delta.explanation}</p>
                    </div>
                  ))}
                </div>
              ) : null}

              {result.diff.stats.identical ? (
                <p className="rounded-md border bg-muted/30 p-3 text-muted-foreground">{t('identicalNotice')}</p>
              ) : visibleHunks.length === 0 ? (
                <p className="rounded-md border bg-muted/30 p-3 text-muted-foreground" data-testid="sign-diff-empty-filter">
                  {t('emptyFilterNotice')}
                </p>
              ) : (
                <ul className="max-h-80 space-y-2 overflow-y-auto" data-testid="sign-diff-hunk-list">
                  {visibleHunks.map((hunk) => {
                    const tags = (hunk.changeTags ?? []).filter((tag) => DISPLAY_TAGS.includes(tag));
                    return (
                      <li key={hunk.index} className="space-y-1.5 rounded-md border bg-card p-2.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant={HUNK_BADGE[hunk.kind]}>
                            {hunk.kind === 'added'
                              ? t('kindAdded')
                              : hunk.kind === 'removed'
                                ? t('kindRemoved')
                                : hunk.kind === 'modified'
                                  ? t('kindModified')
                                  : t('kindUnchanged')}
                          </Badge>
                          {hunk.kind !== 'unchanged'
                            ? tags.map((tag) => (
                                <Badge key={tag} variant={tagBadgeVariant(tag)} data-testid={`diff-hunk-tag-${tag}`}>
                                  {tagLabel(tag)}
                                </Badge>
                              ))
                            : null}
                          {hunk.pageV1 !== null ? (
                            <span className="text-muted-foreground">{t('pageV1Badge', { page: String(hunk.pageV1) })}</span>
                          ) : null}
                          {hunk.pageV2 !== null ? (
                            <span className="text-muted-foreground">{t('pageV2Badge', { page: String(hunk.pageV2) })}</span>
                          ) : null}
                        </div>

                        {viewMode === 'side-by-side'
                          ? renderSideBySideBlock(hunk, t('beforeLabel'), t('afterLabel'))
                          : renderInlineRedlineBlock(hunk)}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          ) : null}
        </div>

        <DialogFooter className="gap-2">
          {result && resolvedV2Source ? (
            <Button
              type="button"
              variant="secondary"
              className="min-h-11"
              loading={createFromV2Mutation.isPending}
              onClick={() => createFromV2Mutation.mutate()}
              data-testid="sign-diff-create-from-v2-btn"
            >
              {t('createEnvelopeFromV2Button')}
            </Button>
          ) : null}
          <Button type="button" variant="outline" className="min-h-11" onClick={() => onOpenChange(false)}>
            {common('close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
