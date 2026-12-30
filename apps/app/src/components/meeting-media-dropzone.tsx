// SPDX-License-Identifier: AGPL-3.0-only
// Accessible drag-and-drop media upload dropzone with real byte-based progress, cancel, and retry feedback (#13870).
// Preserves the real <input type="file"> element for labels, keyboard/screen-reader semantics, and mounted tests.
// Core upload works 100% with AI off.
import { useEffect, useId, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { useFormat } from '../i18n/provider.tsx';
import {
  MEETING_AUDIO_ACCEPT,
  MEETING_VIDEO_ACCEPT,
  formatUploadBytes,
  needsAudioExtraction,
  validateMeetingMediaFile,
  type MeetingMediaValidationError,
  type MeetingUploadProgress,
} from '../lib/meeting-upload.ts';
import { ErrorText } from './ui.tsx';

function UploadCloudIcon({ className }: { className?: string | undefined }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 14.899A7 7 0 1 1 15.71 8h1.79a4.5 4.5 0 0 1 2.5 8.242" />
      <path d="M12 12v9" />
      <path d="m16 16-4-4-4 4" />
    </svg>
  );
}

function FileMediaIcon({ className }: { className?: string | undefined }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" />
      <path d="M14 2v4a2 2 0 0 0 2 2h4" />
      <path d="M10 15.5v-5l4 2.5-4 2.5Z" />
    </svg>
  );
}

function CheckCircleIcon({ className }: { className?: string | undefined }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="10" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

export interface MeetingMediaDropzoneProps {
  id: string;
  kind: 'audio' | 'video';
  file: File | null;
  onFileChange: (file: File | null) => void;
  disabled?: boolean | undefined;
  uploaded?: boolean | undefined;
  progress?: MeetingUploadProgress | null | undefined;
  cancelled?: boolean | undefined;
  retryable?: boolean | undefined;
  onCancel?: (() => void) | undefined;
  onRetry?: (() => void) | undefined;
  onValidationErrorChange?: ((error: MeetingMediaValidationError | null) => void) | undefined;
  describedBy?: string | undefined;
  testId?: string | undefined;
  accept?: string | undefined;
  resetKey?: string | undefined;
}

interface ValidationErrorDetail {
  error: MeetingMediaValidationError;
  extractAudio: boolean;
}

export function MeetingMediaDropzone({
  id,
  kind,
  file,
  onFileChange,
  disabled = false,
  uploaded = false,
  progress = null,
  cancelled = false,
  retryable = false,
  onCancel,
  onRetry,
  onValidationErrorChange,
  describedBy,
  testId,
  accept,
  resetKey,
}: MeetingMediaDropzoneProps) {
  const t = useTranslations('meetings');
  const f = useFormat();
  const baseId = useId();
  const errorId = `${baseId}-error`;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const [dragging, setDragging] = useState(false);
  const [validationError, setValidationError] = useState<ValidationErrorDetail | null>(null);

  const onValidationErrorChangeRef = useRef(onValidationErrorChange);
  onValidationErrorChangeRef.current = onValidationErrorChange;

  const setValidation = (next: ValidationErrorDetail | null) => {
    setValidationError(next);
    onValidationErrorChangeRef.current?.(next?.error ?? null);
  };

  useEffect(() => {
    setValidation(null);
    dragDepthRef.current = 0;
    setDragging(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, resetKey]);

  useEffect(() => {
    if (disabled) {
      dragDepthRef.current = 0;
      setDragging(false);
    }
  }, [disabled]);

  const resolvedAccept = accept ?? (kind === 'audio' ? MEETING_AUDIO_ACCEPT : MEETING_VIDEO_ACCEPT);
  const isUploading = progress !== null;
  const isRetrying = progress?.retrying === true;
  const isProcessing = progress !== null && progress.percent >= 100 && !isRetrying;
  const extractAudio = kind === 'audio' && file !== null && needsAudioExtraction(file);
  const mergedDescribedBy = [describedBy, validationError !== null ? errorId : null].filter(Boolean).join(' ') || undefined;

  const clearNativeInput = () => {
    if (inputRef.current) {
      try {
        inputRef.current.value = '';
      } catch {
        // Ignore browsers/harnesses that disallow resetting a file input value.
      }
    }
  };

  const applyCandidate = (candidate: File | null, fromDrop = false) => {
    if (candidate === null) {
      setValidation(null);
      onFileChange(null);
      clearNativeInput();
      return;
    }
    const problem = validateMeetingMediaFile(kind, candidate);
    if (problem !== null) {
      setValidation({ error: problem, extractAudio: kind === 'audio' && needsAudioExtraction(candidate) });
      onFileChange(null);
      clearNativeInput();
      return;
    }
    setValidation(null);
    if (fromDrop) {
      clearNativeInput();
    }
    onFileChange(candidate);
  };

  const handleInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (disabled || isUploading) return;
    applyCandidate(event.target.files?.[0] ?? null, false);
  };

  const handleDragEnter = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (disabled || isUploading || uploaded) {
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
      return;
    }
    dragDepthRef.current += 1;
    setDragging(true);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (disabled || isUploading || uploaded) {
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
      return;
    }
    if (!dragging) setDragging(true);
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (disabled || isUploading || uploaded) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDragging(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragging(false);
    if (disabled || isUploading || uploaded) return;
    const dropped = event.dataTransfer?.files?.[0] ?? null;
    if (dropped) {
      applyCandidate(dropped, true);
    }
  };

  const openPicker = () => {
    if (disabled || isUploading || uploaded) return;
    clearNativeInput();
    inputRef.current?.click();
  };

  const handleRemove = () => {
    if (disabled || isUploading || uploaded) return;
    applyCandidate(null);
  };

  const loadedText = progress ? formatUploadBytes(progress.loaded, f.number) : '';
  const totalText = progress ? formatUploadBytes(progress.total, f.number) : '';
  const zoneTestId = `${id}-dropzone`;
  const zoneClasses = [
    'rounded-lg border-2 border-dashed p-3 transition-colors motion-reduce:transition-none',
    dragging
      ? 'border-primary bg-primary/5'
      : validationError !== null
        ? 'border-destructive/60 bg-destructive/5'
        : uploaded
          ? 'border-border bg-muted/40'
          : 'border-border bg-muted/20',
    disabled && !isUploading && !uploaded ? 'opacity-60' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className="space-y-2">
      <div
        className={zoneClasses}
        data-testid={zoneTestId}
        data-dragging={dragging ? 'true' : 'false'}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <Input
          ref={inputRef}
          id={id}
          data-testid={testId}
          type="file"
          accept={resolvedAccept}
          disabled={disabled || isUploading || uploaded}
          aria-describedby={mergedDescribedBy}
          aria-invalid={validationError !== null || undefined}
          tabIndex={-1}
          className="sr-only"
          onChange={handleInputChange}
        />

        {file === null ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex min-w-0 flex-1 items-start gap-2.5">
              <div className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
                <UploadCloudIcon className="size-4" />
              </div>
              <div className="min-w-0 space-y-0.5">
                <p className="text-sm font-medium text-foreground">
                  {dragging
                    ? t('record.mediaUpload.dropActive')
                    : kind === 'audio'
                      ? t('record.mediaUpload.dropPromptAudio')
                      : t('record.mediaUpload.dropPromptVideo')}
                </p>
                <p className="text-xs text-muted-foreground">
                  {kind === 'audio' ? t('record.mediaUpload.acceptedAudio') : t('record.mediaUpload.acceptedVideo')}
                </p>
              </div>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="shrink-0 max-md:min-h-11 max-md:min-w-11"
              disabled={disabled || isUploading || uploaded}
              aria-label={kind === 'audio' ? t('record.mediaUpload.chooseAudioFile') : t('record.mediaUpload.chooseVideoFile')}
              aria-describedby={mergedDescribedBy}
              aria-invalid={validationError !== null || undefined}
              onClick={openPicker}
              data-testid={`${id}-pick`}
            >
              {t('record.mediaUpload.chooseFile')}
            </Button>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                <div className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-foreground">
                  {uploaded ? <CheckCircleIcon className="size-4 text-primary" /> : <FileMediaIcon className="size-4" />}
                </div>
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="min-w-0 max-w-full truncate text-sm font-medium text-foreground" data-testid={`${id}-filename`}>
                      {file.name}
                    </span>
                    {uploaded && (
                      <Badge variant="secondary" data-testid={`${id}-uploaded-badge`}>
                        {t('record.mediaUpload.uploadedBadge')}
                      </Badge>
                    )}
                  </div>
                  <p className="text-xs tabular-nums text-muted-foreground">
                    {formatUploadBytes(file.size, f.number)}
                  </p>
                  {extractAudio && !uploaded && (
                    <p className="text-xs text-muted-foreground" data-testid={`${id}-extract-note`}>
                      {t('record.mediaUpload.extractAudioNote')}
                    </p>
                  )}
                </div>
              </div>

              {!isUploading && !uploaded && (
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="max-md:min-h-11 max-md:min-w-11"
                    disabled={disabled}
                    aria-label={kind === 'audio' ? t('record.mediaUpload.replaceAudioFile') : t('record.mediaUpload.replaceVideoFile')}
                    aria-describedby={mergedDescribedBy}
                    aria-invalid={validationError !== null || undefined}
                    onClick={openPicker}
                    data-testid={`${id}-replace`}
                  >
                    {t('record.mediaUpload.replaceFile')}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="max-md:min-h-11 max-md:min-w-11"
                    disabled={disabled}
                    aria-label={t('record.mediaUpload.removeFileAria', { name: file.name })}
                    onClick={handleRemove}
                    data-testid={`${id}-remove`}
                  >
                    {t('record.mediaUpload.removeFile')}
                  </Button>
                </div>
              )}
            </div>

            {progress !== null && (
              <div className="space-y-2" data-testid={`${id}-progress-wrap`}>
                <div className="flex flex-wrap items-center gap-3">
                  <div
                    role="progressbar"
                    aria-label={t('record.mediaUpload.progressLabel', { name: file.name })}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={progress.percent}
                    aria-valuetext={t('record.mediaUpload.progressValue', {
                      percent: String(progress.percent),
                      loaded: loadedText,
                      total: totalText,
                    })}
                    className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-muted"
                    data-testid={`${id}-progress`}
                  >
                    <div
                      className="h-full rounded-full bg-primary transition-[width] duration-150 motion-reduce:transition-none"
                      style={{ width: `${progress.percent}%` }}
                    />
                  </div>
                  <span
                    className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground"
                    data-testid={`${id}-progress-text`}
                  >
                    {`${progress.percent}% · ${loadedText} / ${totalText}`}
                  </span>
                </div>
                {isProcessing ? (
                  <p role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid={`${id}-processing`}>
                    {t('record.mediaUpload.processing')}
                  </p>
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    {isRetrying ? (
                      <p role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid={`${id}-retrying`}>
                        {t('record.mediaUpload.retrying')}
                      </p>
                    ) : (
                      <span />
                    )}
                    {onCancel && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="max-md:min-h-11 max-md:min-w-11"
                        aria-label={t('record.mediaUpload.cancelAria', { name: file.name })}
                        onClick={onCancel}
                        data-testid={`${id}-cancel`}
                      >
                        {t('record.mediaUpload.cancel')}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}

            {!isUploading && !uploaded && (cancelled || retryable) && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card/60 px-3 py-2">
                {cancelled && (
                  <p role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid={`${id}-cancelled`}>
                    {t('record.mediaUpload.cancelled')}
                  </p>
                )}
                {onRetry && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="shrink-0 max-md:min-h-11 max-md:min-w-11"
                    disabled={disabled}
                    onClick={onRetry}
                    data-testid={`${id}-retry`}
                  >
                    {t('record.mediaUpload.retry')}
                  </Button>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {validationError !== null && (
        <div className="flex flex-wrap items-start justify-between gap-2" data-testid={`${id}-validation-error`}>
          <div className="min-w-0 flex-1">
            <ErrorText id={errorId}>
              {validationError.error === 'empty'
                ? t('record.mediaUpload.errors.empty')
                : validationError.error === 'type'
                  ? kind === 'audio'
                    ? t('record.mediaUpload.errors.typeAudio')
                    : t('record.mediaUpload.errors.typeVideo')
                  : kind === 'audio' && !validationError.extractAudio
                    ? t('record.mediaUpload.errors.tooLargeAudio')
                    : t('record.mediaUpload.errors.tooLargeVideo')}
            </ErrorText>
          </div>
          {file === null && !disabled && !isUploading && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="shrink-0 max-md:min-h-11 max-md:min-w-11"
              onClick={() => setValidation(null)}
              data-testid={`${id}-dismiss-error`}
            >
              {t('record.mediaUpload.dismissError')}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
