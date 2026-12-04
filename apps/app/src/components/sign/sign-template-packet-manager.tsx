// SPDX-License-Identifier: AGPL-3.0-only
// Template multi-document bundle manager (#5437, Slice 7a-2):
// manages 1-5 PDF or Word (.docx) documents per template with 25 MiB / 200 page counters and safe reorder/remove.
import { useMutation } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { cn } from '@ludy/ui/lib/utils';
import type { Locale } from '../../i18n/locale.ts';
import { errorMessage } from '../../lib/api.ts';
import { formatMegabytes } from '../../lib/format.ts';
import {
  SIGN_MAX_PACKET_DOCS,
  SIGN_MAX_PAGES,
  SIGN_PACKET_MAX_BYTES,
  SIGN_UPLOAD_ACCEPT,
  convertSignDocx,
  signApi,
  uploadSignPdf,
  type SignTemplateDocumentSummary,
} from '../../lib/sign-api.ts';
import type { DraftFieldPlacement } from '../../lib/sign-fields.ts';
import { toast } from '../../lib/toast.ts';
import { ConfirmDialog } from '../confirm-dialog.tsx';
import { inspectSelectedSignUploadFile } from './docx-conversion-notice.tsx';

export interface SignTemplatePacketManagerProps {
  templateId: string;
  orgSlug?: string | undefined;
  canEdit: boolean;
  documents: readonly SignTemplateDocumentSummary[];
  activeDocIndex: number;
  fields: readonly DraftFieldPlacement[];
  onSelectDocument: (docIndex: number, targetPage?: number) => void;
  onBeforeMutatePacket?: () => Promise<void>;
  onBundleChanged: () => Promise<void> | void;
}

function stripExtension(filename: string): string {
  const leaf = filename.split(/[\\/]/).pop() ?? filename;
  const cleaned = leaf.replace(/\.(pdf|docx)$/i, '').trim();
  return cleaned || leaf.trim() || 'Document';
}

export function SignTemplatePacketManager({
  templateId,
  orgSlug,
  canEdit,
  documents,
  activeDocIndex,
  fields,
  onSelectDocument,
  onBeforeMutatePacket,
  onBundleChanged,
}: SignTemplatePacketManagerProps) {
  const t = useTranslations('sign.packet');
  const locale: Locale = useLocale() === 'en' ? 'en' : 'vi';
  const tTemplates = useTranslations('sign.templates');
  const tSign = useTranslations('sign');
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [uploadStage, setUploadStage] = useState<'idle' | 'uploading' | 'converting'>('idle');
  const [removeTarget, setRemoveTarget] = useState<SignTemplateDocumentSummary | null>(null);

  const totalPages = documents.reduce((sum, d) => sum + (d.pageCount ?? 0), 0);
  const totalBytes = documents.reduce((sum, d) => sum + (d.sizeBytes ?? 0), 0);
  const maxMbLabel = String(Math.round(SIGN_PACKET_MAX_BYTES / (1024 * 1024)));

  const fieldCountForDoc = (docIndex: number): number =>
    fields.filter((f) => (f.docIndex ?? 1) === docIndex).length;

  const addMutation = useMutation({
    mutationFn: async (file: File) => {
      const checked = await inspectSelectedSignUploadFile(file);
      if (!checked.ok) {
        throw new Error(tSign(checked.errorKey));
      }
      await onBeforeMutatePacket?.();
      if (checked.kind === 'docx') {
        setUploadStage('converting');
        const converted = await convertSignDocx(file, orgSlug);
        return signApi.addTemplateDocument({
          templateId,
          sourceFileId: converted.fileId,
          title: stripExtension(file.name),
          ...(converted.sourceDocxFileId ? { sourceDocxFileId: converted.sourceDocxFileId } : {}),
          sourceDocxSha256: converted.sourceDocxSha256,
        });
      }
      setUploadStage('uploading');
      const uploaded = await uploadSignPdf(file, orgSlug);
      return signApi.addTemplateDocument({
        templateId,
        sourceFileId: uploaded.fileId,
        title: stripExtension(file.name),
      });
    },
    onSuccess: async (res, file) => {
      toast(t('addedToast', { title: stripExtension(file.name) }));
      await onBundleChanged();
      onSelectDocument(res.docIndex, 1);
    },
    onError: (err) => toast(errorMessage(err), 'error'),
    onSettled: () => setUploadStage('idle'),
  });

  const removeMutation = useMutation({
    mutationFn: async (doc: SignTemplateDocumentSummary) => {
      if (!doc.id) return null;
      await onBeforeMutatePacket?.();
      return { doc, res: await signApi.removeTemplateDocument({ templateId, documentId: doc.id }) };
    },
    onSuccess: async (out) => {
      if (!out) return;
      setRemoveTarget(null);
      toast(t('removedToast', { title: out.doc.title }));
      await onBundleChanged();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const reorderMutation = useMutation({
    mutationFn: async (orderedIds: string[]) => {
      await onBeforeMutatePacket?.();
      return signApi.reorderTemplateDocuments({ templateId, documentIds: orderedIds });
    },
    onSuccess: async () => {
      toast(t('reorderedToast'));
      await onBundleChanged();
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const busy = addMutation.isPending || removeMutation.isPending || reorderMutation.isPending;

  const handleMove = (idx: number, delta: -1 | 1) => {
    const targetIdx = idx + delta;
    if (targetIdx < 0 || targetIdx >= documents.length) return;
    if (documents.some((d) => !d.id)) return;
    const ids = documents.map((d) => d.id!);
    const swap = ids[idx]!;
    ids[idx] = ids[targetIdx]!;
    ids[targetIdx] = swap;
    reorderMutation.mutate(ids);
  };

  return (
    <Card data-testid="sign-tpl-packet-manager">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm">{tTemplates('packetSectionTitle', { count: String(documents.length) })}</CardTitle>
        <p className="text-xs text-muted-foreground" data-testid="sign-tpl-packet-counters">
          {t('counters', {
            docs: String(documents.length),
            maxDocs: String(SIGN_MAX_PACKET_DOCS),
            pages: String(totalPages),
            maxPages: String(SIGN_MAX_PAGES),
            mb: formatMegabytes(totalBytes, locale),
            maxMb: maxMbLabel,
          })}
        </p>
      </CardHeader>
      <CardContent className="space-y-2.5 text-xs">
        <div className="space-y-1.5">
          {documents.map((doc, idx) => {
            const key = doc.id ?? `doc-${doc.docIndex}`;
            const isSelected = doc.docIndex === activeDocIndex;
            const fieldsInDoc = fieldCountForDoc(doc.docIndex);
            return (
              <div
                key={key}
                className={cn(
                  'rounded-md border p-2 transition-colors',
                  isSelected ? 'border-primary bg-primary/5' : 'border-border bg-background',
                )}
                data-testid={`sign-tpl-packet-doc-row-${doc.docIndex}`}
              >
                <button
                  type="button"
                  onClick={() => onSelectDocument(doc.docIndex)}
                  className="flex min-h-11 w-full items-start justify-between gap-2 text-left"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <p className="truncate font-medium text-foreground">
                      {t('docTabLabel', { index: String(doc.docIndex), title: doc.title })}
                    </p>
                    <p className="text-[11px] text-muted-foreground">
                      {doc.pageCount !== null ? t('pagesCount', { count: String(doc.pageCount) }) : t('inspectPending')}
                      {doc.sizeBytes !== null ? ` · ${formatMegabytes(doc.sizeBytes, locale)} MB` : ''}
                      {fieldsInDoc > 0 ? ` · ${t('docFieldsCount', { count: String(fieldsInDoc) })}` : ''}
                      {(doc.mergeVariables?.length ?? 0) > 0
                        ? ` · ${tTemplates('mergeVarsBadge', { count: String(doc.mergeVariables!.length) })}`
                        : ''}
                    </p>
                  </div>
                  {doc.inspectStatus === 'pending' ? (
                    <Badge variant="outline">{t('inspectPending')}</Badge>
                  ) : doc.inspectStatus === 'failed' ? (
                    <Badge variant="destructive">{t('inspectFailed')}</Badge>
                  ) : null}
                </button>
                {doc.inspectStatus === 'failed' && doc.inspectError ? (
                  <p className="mt-1 text-[11px] text-destructive">{doc.inspectError}</p>
                ) : null}
                {canEdit && documents.length > 1 ? (
                  <div className="mt-1.5 flex flex-wrap gap-1 border-t border-border/60 pt-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11 px-2 text-xs"
                      aria-label={`${t('moveUp')} ${doc.docIndex}. ${doc.title}`}
                      disabled={busy || idx === 0}
                      onClick={() => handleMove(idx, -1)}
                      data-testid={`sign-tpl-packet-move-up-${doc.docIndex}`}
                    >
                      {t('moveUp')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11 px-2 text-xs"
                      aria-label={`${t('moveDown')} ${doc.docIndex}. ${doc.title}`}
                      disabled={busy || idx === documents.length - 1}
                      onClick={() => handleMove(idx, 1)}
                      data-testid={`sign-tpl-packet-move-down-${doc.docIndex}`}
                    >
                      {t('moveDown')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="min-h-11 px-2 text-xs text-destructive hover:text-destructive"
                      aria-label={`${t('removeButton')} ${doc.docIndex}. ${doc.title}`}
                      disabled={busy || !doc.id}
                      onClick={() => setRemoveTarget(doc)}
                      data-testid={`sign-tpl-packet-remove-${doc.docIndex}`}
                    >
                      {t('removeButton')}
                    </Button>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>

        {canEdit && documents.length < SIGN_MAX_PACKET_DOCS ? (
          <div>
            <label htmlFor="sign-tpl-packet-file-input" className="sr-only">
              {t('addButton')}
            </label>
            <input
              id="sign-tpl-packet-file-input"
              ref={fileInputRef}
              type="file"
              accept={SIGN_UPLOAD_ACCEPT}
              className="hidden"
              data-testid="sign-tpl-packet-file-input"
              onChange={(e) => {
                const selected = e.target.files?.[0];
                e.target.value = '';
                if (selected) {
                  addMutation.mutate(selected);
                }
              }}
            />
            <Button
              type="button"
              variant="outline"
              className="min-h-11 w-full"
              disabled={busy}
              loading={addMutation.isPending}
              onClick={() => fileInputRef.current?.click()}
              data-testid="sign-tpl-packet-add-btn"
            >
              {uploadStage === 'converting'
                ? t('convertingDocx')
                : uploadStage === 'uploading'
                  ? t('addingPdf')
                  : t('addButton')}
            </Button>
          </div>
        ) : null}
      </CardContent>

      <ConfirmDialog
        open={removeTarget !== null}
        onOpenChange={(open) => {
          if (!open && !removeMutation.isPending) setRemoveTarget(null);
        }}
        title={t('removeConfirmTitle')}
        description={t('removeConfirmDescription', { title: removeTarget?.title ?? '' })}
        confirm={t('removeConfirmButton')}
        destructive={true}
        disabled={removeMutation.isPending}
        onConfirm={() => {
          if (removeTarget) removeMutation.mutate(removeTarget);
        }}
      />
    </Card>
  );
}
