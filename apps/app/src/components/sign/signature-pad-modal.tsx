// SPDX-License-Identifier: AGPL-3.0-only
// Mobile-friendly signature pad dialog with Draw canvas, Be Vietnam Pro typed signature, Photo upload cleanup, and 1-click saved profile (#3325, #3817, #7784).
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import {
  SIGNATURE_CAPTION_MAX_CHARS,
  sanitizeSignatureCaption,
  strokesWithCaptionToPngDataUrl,
  typedTextWithCaptionToPngDataUrl,
} from '../../features/sign/signature-caption.ts';
import {
  SIGNATURE_CANVAS_HEIGHT,
  SIGNATURE_CANVAS_WIDTH,
  SIGNATURE_PHOTO_ACCEPT,
  cleanupSignatureOrStampImageFile,
  hasSubstantiveSignatureStrokes,
  rawBase64ToPngDataUrl,
  renderStrokesToCanvas,
  strokesToPngDataUrl,
  typedTextToPngDataUrl,
  type CleanedSignatureUploadResult,
  type SignaturePoint,
  type SignatureStroke,
} from '../../lib/sign-signature.ts';

export interface SavedSignatureOption {
  signatureKind: 'draw' | 'type';
  signatureTypedText: string | null;
  signaturePngBase64: string;
}

export interface SignaturePadModalProps {
  open: boolean;
  mode?: 'signature' | 'initials';
  defaultName?: string;
  defaultCaption?: string;
  savedSignature?: SavedSignatureOption | null;
  canSaveProfile?: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (result: {
    pngDataUrl: string;
    kind: 'drawn' | 'typed';
    typedText?: string;
    caption?: string;
    saveForNextTime?: boolean;
    applyToAllInitials?: boolean;
  }) => void;
  showApplyAllInitials?: boolean;
}

export function SignaturePadModal({
  open,
  mode = 'signature',
  defaultName = '',
  defaultCaption = '',
  savedSignature = null,
  canSaveProfile = false,
  showApplyAllInitials = false,
  onOpenChange,
  onConfirm,
}: SignaturePadModalProps) {
  const t = useTranslations('sign.ceremony');
  const common = useTranslations('common');
  const [tab, setTab] = useState<'draw' | 'type' | 'upload'>('draw');
  const [strokes, setStrokes] = useState<SignatureStroke[]>([]);
  const [typedName, setTypedName] = useState(defaultName);
  const [caption, setCaption] = useState(mode === 'initials' ? '' : defaultCaption);
  const [uploadedFile, setUploadedFile] = useState<File | null>(null);
  const [removeBackground, setRemoveBackground] = useState(true);
  const [uploadedResult, setUploadedResult] = useState<CleanedSignatureUploadResult | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [processingUpload, setProcessingUpload] = useState(false);
  const [saveForNextTime, setSaveForNextTime] = useState(false);
  const [applyToAllInitials, setApplyToAllInitials] = useState(true);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawingStrokeRef = useRef<SignaturePoint[] | null>(null);

  useEffect(() => {
    if (!open) return;
    drawingStrokeRef.current = null;
    setStrokes([]);
    setUploadedFile(null);
    setRemoveBackground(true);
    setUploadedResult(null);
    setUploadError(null);
    setProcessingUpload(false);
    setSaveForNextTime(false);
    setApplyToAllInitials(true);
    setTypedName(mode === 'initials' ? '' : defaultName);
    setCaption(mode === 'initials' ? '' : defaultCaption);
  }, [open, mode, defaultName, defaultCaption]);

  useEffect(() => {
    if (!open || !uploadedFile) return;
    let cancelled = false;
    setProcessingUpload(true);
    setUploadError(null);
    void cleanupSignatureOrStampImageFile(uploadedFile, {
      mode: 'signature',
      removeBackground,
    })
      .then((res) => {
        if (cancelled) return;
        setUploadedResult(res);
        setProcessingUpload(false);
      })
      .catch(() => {
        if (cancelled) return;
        setUploadedResult(null);
        setUploadError(t('uploadPhotoInvalid'));
        setProcessingUpload(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, uploadedFile, removeBackground, t]);

  useEffect(() => {
    if (!open || tab !== 'draw' || !canvasRef.current) return;
    renderStrokesToCanvas(canvasRef.current, strokes, {
      width: SIGNATURE_CANVAS_WIDTH,
      height: SIGNATURE_CANVAS_HEIGHT,
    });
  }, [open, tab, strokes]);

  const toCanvasPoint = (event: React.PointerEvent<HTMLCanvasElement>): SignaturePoint => {
    const rect = event.currentTarget.getBoundingClientRect();
    const scaleX = rect.width > 0 ? SIGNATURE_CANVAS_WIDTH / rect.width : 1;
    const scaleY = rect.height > 0 ? SIGNATURE_CANVAS_HEIGHT / rect.height : 1;
    return {
      x: Math.max(0, Math.min(SIGNATURE_CANVAS_WIDTH, (event.clientX - rect.left) * scaleX)),
      y: Math.max(0, Math.min(SIGNATURE_CANVAS_HEIGHT, (event.clientY - rect.top) * scaleY)),
    };
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = toCanvasPoint(event);
    const nextStroke: SignaturePoint[] = [point];
    drawingStrokeRef.current = nextStroke;
    setStrokes((prev) => [...prev, nextStroke]);
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingStrokeRef.current) return;
    const point = toCanvasPoint(event);
    drawingStrokeRef.current.push(point);
    const current = drawingStrokeRef.current;
    setStrokes((prev) => [...prev.slice(0, -1), [...current]]);
  };

  const finishStroke = () => {
    drawingStrokeRef.current = null;
  };

  const handlePhotoFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    event.target.value = '';
    if (!file) return;
    setUploadedFile(file);
  };

  const canConfirm =
    tab === 'draw'
      ? hasSubstantiveSignatureStrokes(strokes)
      : tab === 'type'
        ? typedName.trim().length > 0
        : Boolean(uploadedResult && !processingUpload);

  const handleUseSaved = () => {
    if (!savedSignature) return;
    const pngDataUrl = rawBase64ToPngDataUrl(savedSignature.signaturePngBase64);
    if (!pngDataUrl) return;
    onConfirm({
      pngDataUrl,
      kind: savedSignature.signatureKind === 'type' ? 'typed' : 'drawn',
      ...(savedSignature.signatureTypedText ? { typedText: savedSignature.signatureTypedText } : {}),
      ...(showApplyAllInitials ? { applyToAllInitials } : {}),
    });
    onOpenChange(false);
  };

  const sanitizedCaption = mode === 'signature' ? sanitizeSignatureCaption(caption) : '';
  const showCaptionComposer = mode === 'signature' && (tab === 'draw' || tab === 'type');

  const handleConfirm = () => {
    if (tab === 'draw') {
      const pngDataUrl = sanitizedCaption
        ? strokesWithCaptionToPngDataUrl(strokes, sanitizedCaption)
        : strokesToPngDataUrl(strokes);
      if (!pngDataUrl) return;
      onConfirm({
        pngDataUrl,
        kind: 'drawn',
        ...(mode === 'signature' ? { caption: sanitizedCaption } : {}),
        ...(canSaveProfile && saveForNextTime ? { saveForNextTime: true } : {}),
        ...(showApplyAllInitials ? { applyToAllInitials } : {}),
      });
      onOpenChange(false);
      return;
    }
    if (tab === 'upload') {
      if (!uploadedResult) return;
      // Save uploaded cleaned photo via existing signatureKind: 'draw' (0-migration DB constraint).
      onConfirm({
        pngDataUrl: uploadedResult.pngDataUrl,
        kind: 'drawn',
        ...(canSaveProfile && saveForNextTime ? { saveForNextTime: true } : {}),
        ...(showApplyAllInitials ? { applyToAllInitials } : {}),
      });
      onOpenChange(false);
      return;
    }
    const pngDataUrl = sanitizedCaption
      ? typedTextWithCaptionToPngDataUrl(typedName, sanitizedCaption)
      : typedTextToPngDataUrl(typedName);
    if (!pngDataUrl) return;
    onConfirm({
      pngDataUrl,
      kind: 'typed',
      typedText: typedName.trim(),
      ...(mode === 'signature' ? { caption: sanitizedCaption } : {}),
      ...(canSaveProfile && saveForNextTime ? { saveForNextTime: true } : {}),
      ...(showApplyAllInitials ? { applyToAllInitials } : {}),
    });
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[90dvh] overflow-y-auto sm:max-w-lg max-sm:fixed max-sm:inset-x-0 max-sm:bottom-0 max-sm:top-auto max-sm:left-0 max-sm:right-0 max-sm:translate-x-0 max-sm:translate-y-0 max-sm:max-w-none max-sm:rounded-t-2xl max-sm:rounded-b-none max-sm:border-x-0 max-sm:border-b-0"
        closeLabel={common('close')}
        data-testid="signature-pad-dialog"
      >
        <DialogHeader>
          <DialogTitle>{mode === 'initials' ? t('initialsPadTitle') : t('padTitle')}</DialogTitle>
        </DialogHeader>

        {savedSignature ? (
          <div
            className="flex flex-col gap-2 rounded-lg border border-border bg-muted p-3 sm:flex-row sm:items-center sm:justify-between"
            data-testid="signature-pad-saved-banner"
          >
            <div className="flex items-center gap-3">
              <div className="flex h-12 w-28 items-center justify-center rounded border border-field-border bg-image-surface p-1">
                <img
                  src={rawBase64ToPngDataUrl(savedSignature.signaturePngBase64)}
                  alt={mode === 'initials' ? t('savedInitialsLabel') : t('savedSignatureLabel')}
                  className="max-h-full max-w-full object-contain"
                />
              </div>
              <span className="text-xs font-medium text-foreground">
                {mode === 'initials' ? t('savedInitialsLabel') : t('savedSignatureLabel')}
              </span>
            </div>
            <Button
              type="button"
              size="sm"
              className="min-h-11"
              onClick={handleUseSaved}
              data-testid="signature-pad-use-saved"
            >
              {t('useSavedSignature')}
            </Button>
          </div>
        ) : null}

        <Tabs value={tab} onValueChange={(next) => setTab(next as 'draw' | 'type' | 'upload')}>
          <TabsList className="grid h-auto w-full grid-cols-3">
            <TabsTrigger value="draw" className="min-h-11" data-testid="signature-pad-tab-draw">
              {t('tabDraw')}
            </TabsTrigger>
            <TabsTrigger value="type" className="min-h-11" data-testid="signature-pad-tab-type">
              {t('tabType')}
            </TabsTrigger>
            <TabsTrigger value="upload" className="min-h-11" data-testid="signature-pad-tab-upload">
              {t('tabUpload')}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="draw" className="mt-3 space-y-2">
            <div className="overflow-hidden rounded-lg border border-field-border bg-image-surface">
              <canvas
                ref={canvasRef}
                aria-label={mode === 'initials' ? t('initialsPadTitle') : t('padTitle')}
                data-testid="signature-draw-canvas"
                width={SIGNATURE_CANVAS_WIDTH}
                height={SIGNATURE_CANVAS_HEIGHT}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={finishStroke}
                onPointerCancel={finishStroke}
                className="h-48 w-full touch-none select-none sm:h-44"
              />
              {sanitizedCaption ? (
                <div
                  className="border-t border-field-border px-4 py-1.5 text-center text-xs font-medium text-foreground [overflow-wrap:anywhere] dark:text-background"
                  data-testid="signature-caption-live-preview"
                >
                  {sanitizedCaption}
                </div>
              ) : null}
            </div>
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs text-muted-foreground">{t('drawHint')}</p>
              <Button type="button" variant="outline" size="sm" className="min-h-11" onClick={() => setStrokes([])}>
                {t('clearPad')}
              </Button>
            </div>
          </TabsContent>

          <TabsContent value="type" className="mt-3 space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="typed-signature-input">{t('typeLabel')}</Label>
              <Input
                id="typed-signature-input"
                className="min-h-11"
                placeholder={t('typePlaceholder')}
                value={typedName}
                onChange={(e) => setTypedName(e.target.value)}
              />
            </div>
            <div className="flex min-h-32 flex-col items-center justify-center rounded-lg border border-field-border bg-muted px-4 py-3">
              <span className="max-w-full truncate text-3xl font-semibold italic text-foreground">
                {typedName.trim() || t('typePlaceholder')}
              </span>
              {sanitizedCaption ? (
                <span
                  className="mt-2 w-full border-t border-field-border pt-1.5 text-center text-xs font-medium text-foreground [overflow-wrap:anywhere]"
                  data-testid="signature-caption-live-preview"
                >
                  {sanitizedCaption}
                </span>
              ) : null}
            </div>
          </TabsContent>

          <TabsContent value="upload" className="mt-3 space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="signature-photo-upload-input">{t('uploadPhotoLabel')}</Label>
              <Input
                id="signature-photo-upload-input"
                type="file"
                accept={SIGNATURE_PHOTO_ACCEPT}
                className="min-h-11"
                onChange={handlePhotoFileChange}
                data-testid="signature-pad-upload-input"
              />
              <p className="text-xs text-muted-foreground">{t('uploadPhotoHint')}</p>
            </div>

            <label
              htmlFor="signature-pad-remove-bg"
              className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground"
            >
              <Checkbox
                id="signature-pad-remove-bg"
                checked={removeBackground}
                onCheckedChange={(checked) => setRemoveBackground(Boolean(checked))}
                data-testid="signature-pad-remove-bg"
              />
              <span>{t('removeBackgroundToggle')}</span>
            </label>

            {uploadError ? (
              <p className="text-xs font-medium text-destructive" role="alert" data-testid="signature-pad-upload-error">
                {uploadError}
              </p>
            ) : null}

            {uploadedResult ? (
              <div className="space-y-2" data-testid="signature-pad-upload-preview">
                <div className="flex h-32 items-center justify-center rounded-lg border border-field-border bg-image-surface p-2">
                  <img
                    src={uploadedResult.pngDataUrl}
                    alt={mode === 'initials' ? t('initialsPadTitle') : t('padTitle')}
                    className="max-h-full max-w-full object-contain"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <Badge variant="outline">
                    {uploadedResult.widthPx}x{uploadedResult.heightPx} px
                  </Badge>
                  <Badge variant="outline">
                    {Math.max(1, Math.round(uploadedResult.byteLength / 1024))} KB
                  </Badge>
                  <Badge variant={uploadedResult.metrics.transparentRatio >= 0.25 ? 'success' : 'warning'}>
                    {t('transparentBgPercent', {
                      percent: String(Math.round(uploadedResult.metrics.transparentRatio * 100)),
                    })}
                  </Badge>
                </div>
              </div>
            ) : null}
          </TabsContent>
        </Tabs>

        {showCaptionComposer ? (
          <div className="space-y-1.5" data-testid="signature-caption-composer">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="signature-caption-input">{t('captionLabel')}</Label>
              <span className="text-xs text-muted-foreground tabular-nums" data-testid="signature-caption-counter">
                {Array.from(sanitizedCaption).length}/{SIGNATURE_CAPTION_MAX_CHARS}
              </span>
            </div>
            <Input
              id="signature-caption-input"
              className="min-h-11"
              maxLength={SIGNATURE_CAPTION_MAX_CHARS}
              placeholder={t('captionPlaceholder')}
              aria-describedby="signature-caption-hint"
              value={caption}
              onChange={(e) => setCaption(e.target.value)}
              data-testid="signature-caption-input"
            />
            <p id="signature-caption-hint" className="text-xs text-muted-foreground">
              {t('captionHint')}
            </p>
          </div>
        ) : null}

        {showApplyAllInitials ? (
          <label
            htmlFor="signature-pad-apply-all-initials"
            className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground"
          >
            <Checkbox
              id="signature-pad-apply-all-initials"
              checked={applyToAllInitials}
              onCheckedChange={(checked) => setApplyToAllInitials(Boolean(checked))}
              data-testid="signature-pad-apply-all-initials"
            />
            <span>{t('applyToAllInitials')}</span>
          </label>
        ) : null}

        {canSaveProfile ? (
          <label
            htmlFor="signature-pad-save-profile"
            className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground"
          >
            <Checkbox
              id="signature-pad-save-profile"
              checked={saveForNextTime}
              onCheckedChange={(checked) => setSaveForNextTime(Boolean(checked))}
              data-testid="signature-pad-save-profile"
            />
            <span>{t('saveSignatureForNextTime')}</span>
          </label>
        ) : null}

        <DialogFooter className="gap-2 sm:gap-2">
          <Button type="button" variant="outline" className="min-h-11" onClick={() => onOpenChange(false)}>
            {common('cancel')}
          </Button>
          <Button type="button" className="min-h-11" disabled={!canConfirm} onClick={handleConfirm} data-testid="signature-pad-apply">
            {mode === 'initials' ? t('applyInitials') : t('applySignature')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
