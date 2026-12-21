// SPDX-License-Identifier: AGPL-3.0-only
// Calm DocuSign Step-1 collapsible accordion setup wizard for draft eSign envelopes (Slice 88, #8764).
import { useEffect, useId, useRef, useState, type ChangeEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { useAiAvailability, type AiAvailabilityStatus } from '../../lib/ai-availability.ts';
import {
  SIGN_UPLOAD_ACCEPT,
  type SignDocxConvertCompletedResult,
  type SignDriveImportCompletedResult,
} from '../../lib/sign-api.ts';
import {
  SIGN_PHOTO_ACCEPT,
  SIGN_PHOTO_PDF_MAX_PHOTOS,
  convertPhotosToPdfFile,
  isSupportedPhotoFile,
  type PhotoRotateDeg,
} from '../../lib/sign-photo-to-pdf.ts';
import type { SignDeliveryMode, SignRoutingMode, SignSignerRole } from '../../lib/sign-fields.ts';
import {
  canAddSetupExtraDoc,
  canAddSetupRecipient,
  computeSetupReadinessSuggestion,
  formatSetupFileSize,
  isRecipientDraftPopulated,
  type SetupAccordionSection,
  type SetupAdditionalDocument,
  type SetupRecipientDraft,
  type SetupReminderPreset,
} from '../../lib/sign-setup-wizard.ts';
import { ErrorText } from '../ui.tsx';
import { DocxConversionNotice, type DocxConversionStatus } from './docx-conversion-notice.tsx';
import { GoogleDriveImportButton } from './google-drive-import-button.tsx';

export interface SignSetupWizardFieldsProps {
  formError: string | null;
  title: string;
  onTitleChange: (value: string) => void;
  selectedFile: File | null;
  initialFile: File | null;
  docxStatus: DocxConversionStatus;
  docxResult: SignDocxConvertCompletedResult | null;
  onPrimaryFileChange: (event: ChangeEvent<HTMLInputElement>) => void;
  onPhotoPdfReady?: (pdfFile: File) => void;
  driveImported?: SignDriveImportCompletedResult | null;
  onDriveImported?: (result: SignDriveImportCompletedResult) => void;
  onDriveImportError?: (message: string) => void;
  additionalDocs: readonly SetupAdditionalDocument[];
  onAddExtraDoc: (file: File | null) => void;
  onRemoveExtraDoc: (localId: string) => void;
  openSections: ReadonlySet<SetupAccordionSection>;
  onToggleSection: (section: SetupAccordionSection) => void;
  onExpandSection: (section: SetupAccordionSection) => void;
  selfSignMode: boolean;
  onToggleSelfSign: (enabled: boolean) => void;
  routingMode: SignRoutingMode;
  onRoutingModeChange: (mode: SignRoutingMode) => void;
  recipients: readonly SetupRecipientDraft[];
  onAddRecipient: () => void;
  onUpdateRecipient: (localId: string, patch: Partial<SetupRecipientDraft>) => void;
  onRemoveRecipient: (localId: string) => void;
  onReorderRecipient: (localId: string, direction: 'up' | 'down') => void;
  subject: string;
  onSubjectChange: (value: string) => void;
  message: string;
  onMessageChange: (value: string) => void;
  reminderPreset: SetupReminderPreset;
  onReminderPresetChange: (preset: SetupReminderPreset) => void;
  busy: boolean;
  submitDisabled: boolean;
  onSubmitToStudio: () => void;
  liveAnnouncement: string;
  aiStatusOverride?: AiAvailabilityStatus | undefined;
}

export function SignSetupWizardFields({
  formError,
  title,
  onTitleChange,
  selectedFile,
  initialFile,
  docxStatus,
  docxResult,
  onPrimaryFileChange,
  onPhotoPdfReady,
  driveImported = null,
  onDriveImported,
  onDriveImportError,
  additionalDocs,
  onAddExtraDoc,
  onRemoveExtraDoc,
  openSections,
  onToggleSection,
  onExpandSection,
  selfSignMode,
  onToggleSelfSign,
  routingMode,
  onRoutingModeChange,
  recipients,
  onAddRecipient,
  onUpdateRecipient,
  onRemoveRecipient,
  onReorderRecipient,
  subject,
  onSubjectChange,
  message,
  onMessageChange,
  reminderPreset,
  onReminderPresetChange,
  busy,
  submitDisabled,
  onSubmitToStudio,
  liveAnnouncement,
  aiStatusOverride,
}: SignSetupWizardFieldsProps) {
  const t = useTranslations('sign');
  const idPrefix = useId();
  const extraDocInputRef = useRef<HTMLInputElement | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const photoCounterRef = useRef(0);
  const [photoQueue, setPhotoQueue] = useState<
    Array<{ localId: string; file: File; previewUrl: string; rotateDeg: PhotoRotateDeg }>
  >([]);
  const photoQueueRef = useRef(photoQueue);
  photoQueueRef.current = photoQueue;
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [buildingPhotoPdf, setBuildingPhotoPdf] = useState(false);

  useEffect(() => {
    return () => {
      for (const item of photoQueueRef.current) {
        if (item.previewUrl) {
          try {
            URL.revokeObjectURL(item.previewUrl);
          } catch {
            // Ignore revoke errors.
          }
        }
      }
    };
  }, []);

  const handlePhotoFilesPicked = (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setPhotoError(null);
    const picked = Array.from(files);
    const valid = picked.filter(isSupportedPhotoFile);
    if (valid.length < picked.length) {
      setPhotoError(t('setupWizard.photoInvalidType'));
    }
    if (valid.length === 0) return;
    const currentLen = photoQueueRef.current.length;
    const remaining = Math.max(0, SIGN_PHOTO_PDF_MAX_PHOTOS - currentLen);
    if (remaining === 0) {
      setPhotoError(t('setupWizard.photoMaxLimit', { max: String(SIGN_PHOTO_PDF_MAX_PHOTOS) }));
      return;
    }
    const toAdd = valid.slice(0, remaining).map((file) => ({
      localId: `photo-${++photoCounterRef.current}`,
      file,
      previewUrl: typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : '',
      rotateDeg: 0 as PhotoRotateDeg,
    }));
    if (valid.length > remaining) {
      setPhotoError(t('setupWizard.photoMaxLimit', { max: String(SIGN_PHOTO_PDF_MAX_PHOTOS) }));
    }
    setPhotoQueue((prev) => [...prev, ...toAdd]);
  };

  const handleRotatePhoto = (localId: string) => {
    setPhotoQueue((prev) =>
      prev.map((item) =>
        item.localId === localId
          ? { ...item, rotateDeg: (((item.rotateDeg + 90) % 360) as PhotoRotateDeg) }
          : item,
      ),
    );
  };

  const handleMovePhoto = (index: number, delta: -1 | 1) => {
    setPhotoQueue((prev) => {
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const current = next[index]!;
      next[index] = next[target]!;
      next[target] = current;
      return next;
    });
  };

  const handleRemovePhoto = (localId: string) => {
    setPhotoQueue((prev) => {
      const removed = prev.find((item) => item.localId === localId);
      if (removed?.previewUrl) {
        try {
          URL.revokeObjectURL(removed.previewUrl);
        } catch {
          // Ignore revoke errors.
        }
      }
      return prev.filter((item) => item.localId !== localId);
    });
  };

  const handleBuildPhotoPdf = async () => {
    if (!onPhotoPdfReady || photoQueue.length === 0 || buildingPhotoPdf) return;
    setPhotoError(null);
    setBuildingPhotoPdf(true);
    try {
      const pdfFile = await convertPhotosToPdfFile(
        photoQueue.map((item) => ({ file: item.file, rotateDeg: item.rotateDeg })),
      );
      onPhotoPdfReady(pdfFile);
      for (const item of photoQueue) {
        if (item.previewUrl) {
          try {
            URL.revokeObjectURL(item.previewUrl);
          } catch {
            // Ignore revoke errors.
          }
        }
      }
      setPhotoQueue([]);
    } catch {
      setPhotoError(t('setupWizard.photoBuildError'));
    } finally {
      setBuildingPhotoPdf(false);
    }
  };
  const aiAvailability = useAiAvailability('sign', { enabled: aiStatusOverride === undefined });
  const aiStatus: AiAvailabilityStatus = aiStatusOverride ?? aiAvailability.status;

  const anyExtraDocConverting = additionalDocs.some((doc) => doc.status === 'converting');
  const readiness = computeSetupReadinessSuggestion({
    hasPrimaryFile: selectedFile !== null || driveImported !== null,
    additionalFileCount: additionalDocs.length,
    anyDocxConverting: docxStatus === 'converting' || anyExtraDocConverting,
    selfSignMode,
    recipients,
  });

  const populatedRecipientCount = recipients.filter(isRecipientDraftPopulated).length;
  const totalDocumentCount = (selectedFile || driveImported ? 1 : 0) + additionalDocs.length;

  const vyHintText = (() => {
    switch (readiness.kind) {
      case 'docx_converting':
        return t('setupWizard.vyHintDocxConverting');
      case 'add_document':
        return t('setupWizard.vyHintAddDocument');
      case 'self_sign_ready':
        return t('setupWizard.vyHintSelfSignReady', { docs: String(readiness.documentCount) });
      case 'multi_signer_ready':
        return t('setupWizard.vyHintMultiSignerReady', {
          docs: String(readiness.documentCount),
          recipients: String(readiness.recipientCount),
        });
      case 'add_signer_or_self':
      default:
        return t('setupWizard.vyHintAddSignerOrSelf');
    }
  })();

  const docsOpen = openSections.has('documents');
  const recipientsOpen = openSections.has('recipients');
  const messageOpen = openSections.has('message');

  const docsPanelId = `${idPrefix}-panel-documents`;
  const recipientsPanelId = `${idPrefix}-panel-recipients`;
  const messagePanelId = `${idPrefix}-panel-message`;

  const documentsSummary =
    totalDocumentCount === 0
      ? t('setupWizard.documentsSummaryEmpty')
      : t('setupWizard.documentsSummaryCount', { count: String(totalDocumentCount) });

  const recipientsSummary = selfSignMode
    ? t('setupWizard.recipientsSummarySelf')
    : populatedRecipientCount > 0
      ? t('setupWizard.recipientsSummaryCount', { count: String(populatedRecipientCount) })
      : t('setupWizard.recipientsSummaryNone');

  const messageSummary =
    reminderPreset === 'smart'
      ? t('setupWizard.messageSummarySmartOn')
      : t('setupWizard.messageSummarySmartOff');

  const primaryKind = selectedFile?.name.toLowerCase().endsWith('.docx') ? 'DOCX' : 'PDF';
  const studioActionDisabled = busy || submitDisabled;
  const addExtraDocDisabled = busy || !canAddSetupExtraDoc(additionalDocs.length);
  const addRecipientDisabled = busy || !canAddSetupRecipient(recipients.length);

  return (
    <div className="space-y-3" data-testid="sign-setup-wizard">
      {formError ? <ErrorText>{formError}</ErrorText> : null}

      {/* 1-line Vy readiness suggestion bar (deterministic when AI is off; never auto-sends) */}
      <div
        role="region"
        aria-label={t('setupWizard.vyBarLabel')}
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/20 bg-primary/5 px-3 py-2 text-xs"
        data-testid="sign-setup-vy-bar"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <NavIcon name="appAi" className="size-4 shrink-0 text-primary" aria-hidden="true" />
          <span className="min-w-0 truncate text-foreground">{vyHintText}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Badge variant="outline" className="text-xs font-normal">
            {aiStatus === 'ready' ? t('setupWizard.vyAiReadyBadge') : t('setupWizard.vyAiOffBadge')}
          </Badge>
          {readiness.kind === 'add_document' ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="min-h-11 px-2.5 text-xs max-md:min-h-11"
              onClick={() => onExpandSection('documents')}
              data-testid="sign-setup-vy-action-btn"
            >
              {t('setupWizard.vyJumpToDocuments')}
            </Button>
          ) : readiness.kind === 'add_signer_or_self' ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="min-h-11 px-2.5 text-xs max-md:min-h-11"
              onClick={() => {
                onExpandSection('recipients');
                onToggleSelfSign(true);
              }}
              data-testid="sign-setup-vy-action-btn"
            >
              {t('setupWizard.vyQuickSelfSign')}
            </Button>
          ) : null}
        </div>
      </div>

      {/* Section 1: Documents (open by default for zero-extra-click E2E compatibility) */}
      <section
        className="rounded-lg border border-border bg-card"
        data-testid="sign-setup-section-documents"
      >
        <button
          type="button"
          className="flex min-h-11 w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm font-medium text-foreground transition-colors hover:bg-muted/40 max-md:min-h-11"
          aria-expanded={docsOpen}
          aria-controls={docsPanelId}
          onClick={() => onToggleSection('documents')}
          data-testid="sign-setup-toggle-documents"
        >
          <span>{t('setupWizard.sectionDocuments')}</span>
          <span className="flex items-center gap-2 text-xs font-normal text-muted-foreground">
            <span>{documentsSummary}</span>
            <NavIcon
              name="expand"
              className={cn('size-4 transition-transform', docsOpen ? 'rotate-180' : '')}
              aria-hidden="true"
            />
          </span>
        </button>

        <div id={docsPanelId} hidden={!docsOpen} className="space-y-3 border-t border-border px-3 py-3">
          <div className="space-y-1.5">
            <Label htmlFor="sign-new-pdf">{t('pdfLabel')}</Label>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                id="sign-new-pdf"
                type="file"
                accept={SIGN_UPLOAD_ACCEPT}
                autoFocus
                onChange={onPrimaryFileChange}
                className="min-w-0 flex-1"
                data-testid="sign-upload-pdf-input"
              />
              {onDriveImported && onDriveImportError ? (
                <GoogleDriveImportButton
                  disabled={busy}
                  onImported={onDriveImported}
                  onError={onDriveImportError}
                  testId="sign-envelope-google-drive-import-btn"
                />
              ) : null}
            </div>
            {selectedFile ? (
              <div
                className="flex items-center gap-3 rounded-lg border border-border bg-muted/30 p-2.5"
                data-testid="sign-setup-primary-preview"
              >
                <div
                  className="flex h-12 w-10 shrink-0 flex-col items-center justify-center rounded border border-border bg-background text-xs font-semibold text-primary"
                  aria-hidden="true"
                >
                  {primaryKind}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <p
                      className="truncate text-xs font-medium text-foreground"
                      data-testid={initialFile === selectedFile ? 'sign-dropped-file-name' : 'sign-setup-primary-file-name'}
                    >
                      {selectedFile.name}
                    </p>
                    <Badge variant="secondary" className="shrink-0 text-xs">
                      {t('setupWizard.primaryDocBadge')}
                    </Badge>
                  </div>
                  <p className="text-xs text-muted-foreground">{formatSetupFileSize(selectedFile.size)}</p>
                </div>
              </div>
            ) : driveImported ? (
              <div
                className="flex items-center gap-3 rounded-lg border border-border bg-muted/30 p-2.5"
                data-testid="sign-setup-drive-preview"
              >
                <div
                  className="flex h-12 w-10 shrink-0 flex-col items-center justify-center rounded border border-border bg-background text-xs font-semibold text-primary"
                  aria-hidden="true"
                >
                  PDF
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <p className="truncate text-xs font-medium text-foreground" data-testid="sign-setup-drive-file-name">
                      {driveImported.filename}
                    </p>
                    <Badge variant="secondary" className="shrink-0 text-xs">
                      {t('driveImportBadge')}
                    </Badge>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {t('driveImportReadySummary', { pages: String(driveImported.pageCount) })}
                  </p>
                </div>
              </div>
            ) : null}
            <DocxConversionNotice status={docxStatus} result={docxResult} />
          </div>

          {onPhotoPdfReady ? (
            <div className="space-y-2 rounded-lg border border-dashed border-border bg-muted/20 p-2.5" data-testid="sign-photo-to-pdf-section">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-foreground">{t('setupWizard.photoSectionTitle')}</p>
                  <p className="text-xs text-muted-foreground">
                    {t('setupWizard.photoSectionHint', { max: String(SIGN_PHOTO_PDF_MAX_PHOTOS) })}
                  </p>
                </div>
                <input
                  ref={photoInputRef}
                  type="file"
                  accept={SIGN_PHOTO_ACCEPT}
                  multiple
                  aria-label={t('setupWizard.photoInputAria')}
                  tabIndex={-1}
                  className="sr-only"
                  data-testid="sign-photo-upload-input"
                  onChange={(e) => {
                    handlePhotoFilesPicked(e.target.files);
                    e.currentTarget.value = '';
                  }}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 shrink-0 text-xs"
                  disabled={busy || buildingPhotoPdf || photoQueue.length >= SIGN_PHOTO_PDF_MAX_PHOTOS}
                  onClick={() => photoInputRef.current?.click()}
                  data-testid="sign-photo-pick-btn"
                >
                  {t('setupWizard.photoPickButton')}
                </Button>
              </div>
              {photoError ? <ErrorText>{photoError}</ErrorText> : null}
              {photoQueue.length > 0 ? (
                <div className="space-y-2" data-testid="sign-photo-preview-strip">
                  <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3" aria-label={t('setupWizard.photoListAria')}>
                    {photoQueue.map((item, idx) => (
                      <li
                        key={item.localId}
                        className="flex flex-col gap-1.5 rounded-md border border-border bg-background p-2"
                        data-testid={`sign-photo-item-${idx + 1}`}
                      >
                        <div className="relative flex aspect-[3/4] w-full items-center justify-center overflow-hidden rounded bg-muted/40">
                          {item.previewUrl ? (
                            <img
                              src={item.previewUrl}
                              alt={t('setupWizard.photoPreviewAlt', { index: String(idx + 1), name: item.file.name })}
                              className={cn(
                                'max-h-full max-w-full object-contain transition-transform',
                                item.rotateDeg === 90 && 'rotate-90',
                                item.rotateDeg === 180 && 'rotate-180',
                                item.rotateDeg === 270 && '-rotate-90',
                              )}
                            />
                          ) : (
                            <span className="text-xs text-muted-foreground">{idx + 1}</span>
                          )}
                        </div>
                        <p className="truncate text-xs font-medium text-foreground">
                          {idx + 1}. {item.file.name}
                        </p>
                        <div className="grid grid-cols-2 gap-1">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11 px-1 text-xs"
                            disabled={buildingPhotoPdf}
                            aria-label={t('setupWizard.photoRotateAria', { index: String(idx + 1) })}
                            onClick={() => handleRotatePhoto(item.localId)}
                          >
                            {t('setupWizard.photoRotateButton')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11 px-1 text-xs"
                            disabled={buildingPhotoPdf}
                            aria-label={t('setupWizard.photoRemoveAria', { index: String(idx + 1) })}
                            onClick={() => handleRemovePhoto(item.localId)}
                          >
                            {t('setupWizard.photoRemoveButton')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11 px-1 text-xs"
                            disabled={buildingPhotoPdf || idx === 0}
                            aria-label={t('setupWizard.photoMoveUpAria', { index: String(idx + 1) })}
                            onClick={() => handleMovePhoto(idx, -1)}
                          >
                            {t('setupWizard.photoMoveUpButton')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11 px-1 text-xs"
                            disabled={buildingPhotoPdf || idx === photoQueue.length - 1}
                            aria-label={t('setupWizard.photoMoveDownAria', { index: String(idx + 1) })}
                            onClick={() => handleMovePhoto(idx, 1)}
                          >
                            {t('setupWizard.photoMoveDownButton')}
                          </Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                  <Button
                    type="button"
                    size="sm"
                    className="min-h-11 w-full text-xs"
                    disabled={busy || buildingPhotoPdf}
                    loading={buildingPhotoPdf}
                    onClick={() => void handleBuildPhotoPdf()}
                    data-testid="sign-photo-build-pdf-btn"
                  >
                    {t('setupWizard.photoBuildPdfButton', { count: String(photoQueue.length) })}
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="space-y-1.5">
            <Label htmlFor="sign-new-title">{t('titleLabel')}</Label>
            <Input
              id="sign-new-title"
              placeholder={t('titlePlaceholder')}
              value={title}
              onChange={(e) => onTitleChange(e.target.value)}
            />
          </div>

          {/* Additional files */}
          <div className="space-y-2 pt-1">
            {additionalDocs.length > 0 ? (
              <ul className="space-y-1.5" data-testid="sign-setup-extra-docs-list">
                {additionalDocs.map((doc) => (
                  <li
                    key={doc.localId}
                    className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/20 px-2.5 py-1.5 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-medium text-foreground">{doc.file.name}</span>
                        <Badge variant="outline" className="shrink-0 text-xs">
                          {t('setupWizard.extraDocBadge')}
                        </Badge>
                      </div>
                      <p className="text-xs text-muted-foreground">
                        {formatSetupFileSize(doc.file.size)}
                        {doc.status === 'converting' ? ` - ${t('setupWizard.extraDocConverting')}` : ''}
                        {doc.error ? ` - ${doc.error}` : ''}
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="min-h-11 min-w-11 shrink-0 px-2 text-xs"
                      aria-label={t('setupWizard.removeExtraDocAria', { name: doc.file.name })}
                      onClick={() => onRemoveExtraDoc(doc.localId)}
                    >
                      <NavIcon name="close" className="size-4" aria-hidden="true" />
                    </Button>
                  </li>
                ))}
              </ul>
            ) : null}
            <input
              ref={extraDocInputRef}
              type="file"
              accept={SIGN_UPLOAD_ACCEPT}
              aria-label={t('setupWizard.extraDocInputLabel')}
              tabIndex={-1}
              className="sr-only"
              data-testid="sign-setup-extra-doc-input"
              onChange={(e) => {
                const file = e.target.files?.[0] ?? null;
                onAddExtraDoc(file);
                e.currentTarget.value = '';
              }}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 w-full justify-center text-xs aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              aria-disabled={addExtraDocDisabled}
              onClick={() => {
                if (addExtraDocDisabled) return;
                extraDocInputRef.current?.click();
              }}
              data-testid="sign-setup-add-extra-doc-btn"
            >
              {t('setupWizard.addExtraDocButton')}
            </Button>
          </div>
        </div>
      </section>

      {/* Section 2: Recipients & 1-click Self-Sign */}
      <section
        className="rounded-lg border border-border bg-card"
        data-testid="sign-setup-section-recipients"
      >
        <button
          type="button"
          className="flex min-h-11 w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm font-medium text-foreground transition-colors hover:bg-muted/40 max-md:min-h-11"
          aria-expanded={recipientsOpen}
          aria-controls={recipientsPanelId}
          onClick={() => onToggleSection('recipients')}
          data-testid="sign-setup-toggle-recipients"
        >
          <span>{t('setupWizard.sectionRecipients')}</span>
          <span className="flex items-center gap-2 text-xs font-normal text-muted-foreground">
            <span>{recipientsSummary}</span>
            <NavIcon
              name="expand"
              className={cn('size-4 transition-transform', recipientsOpen ? 'rotate-180' : '')}
              aria-hidden="true"
            />
          </span>
        </button>

        <div id={recipientsPanelId} hidden={!recipientsOpen} className="space-y-3 border-t border-border px-3 py-3">
          {/* 1-click Self-Sign toggle */}
          <div className="space-y-1">
            <Button
              type="button"
              variant={selfSignMode ? 'default' : 'outline'}
              className="min-h-11 w-full justify-between px-3 text-xs"
              aria-pressed={selfSignMode}
              onClick={() => onToggleSelfSign(!selfSignMode)}
              data-testid="sign-setup-self-sign-toggle"
            >
              <span>{t('setupWizard.selfSignToggleLabel')}</span>
              <Badge variant={selfSignMode ? 'secondary' : 'outline'} className="text-xs">
                {selfSignMode ? t('setupWizard.recipientsSummarySelf') : t('setupWizard.vyQuickSelfSign')}
              </Badge>
            </Button>
            <p className="text-xs text-muted-foreground">{t('setupWizard.selfSignToggleHint')}</p>
          </div>

          {!selfSignMode ? (
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-routing-mode`} className="text-xs">
                {t('setupWizard.routingModeLabel')}
              </Label>
              <NativeSelect
                id={`${idPrefix}-routing-mode`}
                value={routingMode}
                className="min-h-11 w-full text-xs"
                onChange={(e) => onRoutingModeChange(e.target.value as SignRoutingMode)}
                data-testid="sign-setup-routing-mode"
              >
                <NativeSelectOption value="parallel">{t('setupWizard.routingParallel')}</NativeSelectOption>
                <NativeSelectOption value="sequential">{t('setupWizard.routingSequential')}</NativeSelectOption>
              </NativeSelect>
            </div>
          ) : null}

          {recipients.length > 0 ? (
            <div className="space-y-2.5" data-testid="sign-setup-recipients-list">
              {recipients.map((recipient, idx) => {
                const order = idx + 1;
                const nameId = `${idPrefix}-rec-name-${recipient.localId}`;
                const emailId = `${idPrefix}-rec-email-${recipient.localId}`;
                const roleId = `${idPrefix}-rec-role-${recipient.localId}`;
                const deliveryId = `${idPrefix}-rec-delivery-${recipient.localId}`;
                return (
                  <div
                    key={recipient.localId}
                    className="space-y-2 rounded-lg border border-border bg-muted/20 p-2.5"
                    data-testid={`sign-setup-recipient-row-${idx}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-medium text-foreground">
                        {recipient.isSelf
                          ? t('setupWizard.recipientsSummarySelf')
                          : t('setupWizard.recipientRowLabel', { order: String(order) })}
                      </span>
                      {!selfSignMode ? (
                        <div className="flex items-center gap-1">
                          {routingMode === 'sequential' ? (
                            <>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="min-h-11 min-w-11 px-2 text-xs"
                                disabled={idx === 0}
                                aria-label={t('setupWizard.moveRecipientUpAria', { order: String(order) })}
                                onClick={() => onReorderRecipient(recipient.localId, 'up')}
                              >
                                ↑
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="min-h-11 min-w-11 px-2 text-xs"
                                disabled={idx === recipients.length - 1}
                                aria-label={t('setupWizard.moveRecipientDownAria', { order: String(order) })}
                                onClick={() => onReorderRecipient(recipient.localId, 'down')}
                              >
                                ↓
                              </Button>
                            </>
                          ) : null}
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="min-h-11 min-w-11 px-2 text-xs"
                            aria-label={t('setupWizard.removeRecipientAria', { order: String(order) })}
                            onClick={() => onRemoveRecipient(recipient.localId)}
                            data-testid={`sign-setup-remove-recipient-${idx}`}
                          >
                            <NavIcon name="close" className="size-4" aria-hidden="true" />
                          </Button>
                        </div>
                      ) : null}
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label htmlFor={nameId} className="text-xs">
                          {t('setupWizard.recipientNameLabel')}
                        </Label>
                        <Input
                          id={nameId}
                          value={recipient.name}
                          placeholder={t('setupWizard.recipientNamePlaceholder')}
                          onChange={(e) => onUpdateRecipient(recipient.localId, { name: e.target.value })}
                          data-testid={`sign-setup-recipient-name-${idx}`}
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={emailId} className="text-xs">
                          {t('setupWizard.recipientEmailLabel')}
                        </Label>
                        <Input
                          id={emailId}
                          type="email"
                          value={recipient.email}
                          placeholder={t('setupWizard.recipientEmailPlaceholder')}
                          onChange={(e) => onUpdateRecipient(recipient.localId, { email: e.target.value })}
                          data-testid={`sign-setup-recipient-email-${idx}`}
                        />
                      </div>
                    </div>
                    {!selfSignMode ? (
                      <div className="grid gap-2 sm:grid-cols-2">
                        <div className="space-y-1">
                          <Label htmlFor={roleId} className="text-xs">
                            {t('setupWizard.recipientRoleLabel')}
                          </Label>
                          <NativeSelect
                            id={roleId}
                            value={recipient.signerRole}
                            className="min-h-11 w-full text-xs"
                            onChange={(e) =>
                              onUpdateRecipient(recipient.localId, { signerRole: e.target.value as SignSignerRole })
                            }
                          >
                            <NativeSelectOption value="signer">{t('signer.roles.signer')}</NativeSelectOption>
                            <NativeSelectOption value="approver">{t('signer.roles.approver')}</NativeSelectOption>
                            <NativeSelectOption value="cc">{t('signer.roles.cc')}</NativeSelectOption>
                          </NativeSelect>
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor={deliveryId} className="text-xs">
                            {t('setupWizard.recipientDeliveryLabel')}
                          </Label>
                          <NativeSelect
                            id={deliveryId}
                            value={recipient.deliveryMode}
                            className="min-h-11 w-full text-xs"
                            onChange={(e) =>
                              onUpdateRecipient(recipient.localId, { deliveryMode: e.target.value as SignDeliveryMode })
                            }
                          >
                            <NativeSelectOption value="link">{t('signer.deliveries.link')}</NativeSelectOption>
                            <NativeSelectOption value="email">{t('signer.deliveries.email')}</NativeSelectOption>
                          </NativeSelect>
                        </div>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}

          {!selfSignMode ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 w-full justify-center text-xs aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              aria-disabled={addRecipientDisabled}
              onClick={() => {
                if (addRecipientDisabled) return;
                onAddRecipient();
              }}
              data-testid="sign-setup-add-recipient-btn"
            >
              {t('setupWizard.addRecipientButton')}
            </Button>
          ) : null}
        </div>
      </section>

      {/* Section 3: Message & Smart reminders */}
      <section
        className="rounded-lg border border-border bg-card"
        data-testid="sign-setup-section-message"
      >
        <button
          type="button"
          className="flex min-h-11 w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm font-medium text-foreground transition-colors hover:bg-muted/40 max-md:min-h-11"
          aria-expanded={messageOpen}
          aria-controls={messagePanelId}
          onClick={() => onToggleSection('message')}
          data-testid="sign-setup-toggle-message"
        >
          <span>{t('setupWizard.sectionMessage')}</span>
          <span className="flex items-center gap-2 text-xs font-normal text-muted-foreground">
            <span>{messageSummary}</span>
            <NavIcon
              name="expand"
              className={cn('size-4 transition-transform', messageOpen ? 'rotate-180' : '')}
              aria-hidden="true"
            />
          </span>
        </button>

        <div id={messagePanelId} hidden={!messageOpen} className="space-y-3 border-t border-border px-3 py-3">
          <div className="space-y-1.5">
            <Label htmlFor="sign-setup-subject" className="text-xs">
              {t('setupWizard.subjectLabel')}
            </Label>
            <Input
              id="sign-setup-subject"
              placeholder={t('setupWizard.subjectPlaceholder')}
              value={subject}
              onChange={(e) => onSubjectChange(e.target.value)}
              data-testid="sign-setup-subject-input"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="sign-setup-message" className="text-xs">
              {t('setupWizard.messageLabel')}
            </Label>
            <Textarea
              id="sign-setup-message"
              rows={3}
              placeholder={t('setupWizard.messagePlaceholder')}
              value={message}
              onChange={(e) => onMessageChange(e.target.value)}
              data-testid="sign-setup-message-input"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="sign-setup-reminders" className="text-xs">
              {t('setupWizard.remindersLabel')}
            </Label>
            <NativeSelect
              id="sign-setup-reminders"
              value={reminderPreset}
              className="min-h-11 w-full text-xs"
              onChange={(e) => onReminderPresetChange(e.target.value as SetupReminderPreset)}
              data-testid="sign-setup-reminders-select"
            >
              <NativeSelectOption value="smart">{t('setupWizard.remindersSmart')}</NativeSelectOption>
              <NativeSelectOption value="off">{t('setupWizard.remindersOff')}</NativeSelectOption>
            </NativeSelect>
          </div>
        </div>
      </section>

      {/* Direct Prepare Studio CTA */}
      <div className="flex justify-end pt-1">
        <Button
          type="button"
          variant="secondary"
          className="min-h-11 w-full justify-center text-xs aria-disabled:cursor-not-allowed aria-disabled:opacity-50 sm:w-auto"
          aria-disabled={studioActionDisabled}
          onClick={() => {
            if (studioActionDisabled) return;
            onSubmitToStudio();
          }}
          data-testid="sign-create-next-studio-btn"
        >
          {t('setupWizard.nextPlaceFieldsButton')}
        </Button>
      </div>

      {/* Empty-on-mount polite live region */}
      <div
        role="status"
        aria-live="polite"
        className="sr-only"
        data-testid="sign-setup-live-region"
      >
        {liveAnnouncement}
      </div>
    </div>
  );
}
