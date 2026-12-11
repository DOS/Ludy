// SPDX-License-Identifier: AGPL-3.0-only
// Pre-submit filled draft review dialog & watermarked HTML/Print download (#8119, Slice 58).
// Works 100% offline, with AI off, and in in_person mode (zero storage writes).
import { useMemo } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import type { EvaluateSignFieldLogicResult } from '@ludy/kernel-contract';
import type { PublicSignField } from '../../lib/sign-api.ts';
import type { CeremonyFieldAnswer } from '../../lib/sign-ceremony-validation.ts';
import type { SignFieldType } from '../../lib/sign-fields.ts';
import {
  buildCeremonyDraftPreviewModel,
  downloadWatermarkedDraftPreview,
  openWatermarkedDraftPreviewForPrint,
  renderWatermarkedDraftPreviewHtml,
  sanitizeDraftPreviewFilename,
  type CeremonyDraftPreviewDocumentMeta,
  type CeremonyDraftPreviewHtmlLabels,
  type CeremonyDraftPreviewViewStateSlice,
} from '../../lib/sign-ceremony-preview.ts';

export interface CeremonyDraftPreviewDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly viewState: CeremonyDraftPreviewViewStateSlice;
  readonly packetDocuments: readonly CeremonyDraftPreviewDocumentMeta[];
  readonly visibleFields: readonly PublicSignField[];
  readonly answers: Readonly<Record<string, CeremonyFieldAnswer>>;
  readonly logicEval?: EvaluateSignFieldLogicResult | undefined;
  readonly onJumpToField: (fieldId: string) => void;
}

const ALL_FIELD_TYPES: readonly SignFieldType[] = [
  'signature',
  'initials',
  'stamp',
  'date',
  'text',
  'number',
  'formula',
  'checkbox',
  'dropdown',
  'radio',
  'attachment',
  'pricing_table',
];

export function CeremonyDraftPreviewDialog({
  open,
  onOpenChange,
  viewState,
  packetDocuments,
  visibleFields,
  answers,
  logicEval,
  onJumpToField,
}: CeremonyDraftPreviewDialogProps) {
  const t = useTranslations('sign.ceremonyPreview');
  const tField = useTranslations('sign.fields');
  const common = useTranslations('common');
  const locale = useLocale();

  const model = useMemo(
    () =>
      buildCeremonyDraftPreviewModel({
        viewState,
        packetDocuments,
        visibleFields,
        answers,
        logicEval,
        locale,
      }),
    [viewState, packetDocuments, visibleFields, answers, logicEval, locale],
  );

  const buildHtmlLabels = (): CeremonyDraftPreviewHtmlLabels => {
    const fieldTypeLabels = Object.fromEntries(
      ALL_FIELD_TYPES.map((ft) => [ft, tField(`types.${ft}`)]),
    ) as Record<SignFieldType, string>;

    return {
      watermarkText: t('watermarkText'),
      bannerNotice: t('watermarkNotice'),
      orgLabel: t('orgLabel'),
      documentCountLabel: t('documentCountLabel'),
      signerLabel: t('signerLabel'),
      roleLabel: t('roleLabel'),
      progressLabel: t('progressLabel'),
      missingCountLabel: t('missingCountLabel'),
      readyStatusLabel: t('allRequiredDone'),
      pagePrefix: t('pagePrefix'),
      requiredBadge: t('requiredBadge'),
      missingBadge: t('missingBadge'),
      emptyValue: t('emptyValue'),
      signatureAlt: t('signatureAlt'),
      pricingPackageLabel: t('pricingPackageLabel'),
      pricingTotalLabel: t('pricingTotalLabel'),
      attachmentLabel: t('attachmentLabel'),
      noFieldsMessage: t('noFieldsInDoc'),
      footerDisclaimer: t('footerDisclaimer'),
      fieldTypeLabels,
    };
  };

  const handleDownloadHtml = () => {
    const html = renderWatermarkedDraftPreviewHtml(model, buildHtmlLabels());
    downloadWatermarkedDraftPreview(
      html,
      sanitizeDraftPreviewFilename(model.title),
    );
  };

  const handleOpenPrint = () => {
    const html = renderWatermarkedDraftPreviewHtml(model, buildHtmlLabels());
    openWatermarkedDraftPreviewForPrint(
      html,
      sanitizeDraftPreviewFilename(model.title),
    );
  };

  const handleJump = (fieldId: string) => {
    onOpenChange(false);
    onJumpToField(fieldId);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[88vh] overflow-y-auto overflow-x-hidden sm:max-w-2xl"
        closeLabel={common('close')}
        data-testid="ceremony-draft-preview-dialog"
      >
        <DialogHeader>
          <DialogTitle className="text-base [overflow-wrap:anywhere]">
            {t('dialogTitle')}
          </DialogTitle>
          <DialogDescription className="text-xs [overflow-wrap:anywhere]">
            {t('dialogSubtitle')}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div
            role="note"
            className="rounded-lg border border-dashed border-warning bg-warning/10 p-3 text-xs text-foreground"
            data-testid="ceremony-draft-preview-watermark-banner"
          >
            <p className="font-semibold uppercase tracking-wide">
              {t('watermarkText')}
            </p>
            <p className="mt-1 text-muted-foreground">{t('watermarkNotice')}</p>
          </div>

          <Card className="border-border/80 bg-muted/30">
            <CardContent className="grid grid-cols-1 gap-2 p-3 text-xs sm:grid-cols-2">
              <div className="min-w-0">
                <span className="text-muted-foreground">{t('orgLabel')}: </span>
                <span className="font-medium text-foreground [overflow-wrap:anywhere]">
                  {model.orgName}
                </span>
              </div>
              <div className="min-w-0">
                <span className="text-muted-foreground">{t('signerLabel')}: </span>
                <span className="font-medium text-foreground [overflow-wrap:anywhere]">
                  {model.signerName}
                  {model.roleLabel ? ` · ${model.roleLabel}` : ''}
                </span>
              </div>
              <div className="min-w-0">
                <span className="text-muted-foreground">
                  {t('documentCountLabel')}:{' '}
                </span>
                <span className="font-medium tabular-nums text-foreground">
                  {model.documentCount}
                </span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-muted-foreground">
                  {t('progressLabel')}:
                </span>
                <Badge
                  variant={model.missingRequiredCount > 0 ? 'destructive' : 'brand'}
                  className="tabular-nums"
                  data-testid="ceremony-draft-preview-progress-badge"
                >
                  {t('progressCounter', {
                    filled: String(model.filledRequiredCount),
                    required: String(model.requiredCount),
                  })}
                </Badge>
                {model.missingRequiredCount > 0 ? (
                  <Badge
                    variant="destructive"
                    className="tabular-nums"
                    data-testid="ceremony-draft-preview-missing-badge"
                  >
                    {t('missingCounter', {
                      count: String(model.missingRequiredCount),
                    })}
                  </Badge>
                ) : (
                  <Badge
                    variant="outline"
                    data-testid="ceremony-draft-preview-ready-badge"
                  >
                    {t('allRequiredDone')}
                  </Badge>
                )}
              </div>
            </CardContent>
          </Card>

          <div className="space-y-3" data-testid="ceremony-draft-preview-docs">
            {model.documents.map((doc) => (
              <Card key={doc.docKey} className="border-border/80">
                <CardHeader className="px-3 py-2.5">
                  <CardTitle className="text-sm [overflow-wrap:anywhere]">
                    {model.documentCount > 1
                      ? `#${String(doc.docIndex)} · ${doc.title}`
                      : doc.title}
                  </CardTitle>
                </CardHeader>
                <CardContent className="space-y-3 px-3 pb-3 pt-0">
                  {doc.pages.length === 0 ? (
                    <p className="text-xs italic text-muted-foreground">
                      {t('noFieldsInDoc')}
                    </p>
                  ) : (
                    doc.pages.map((page) => (
                      <div
                        key={`${doc.docKey}-p${String(page.pageNumber)}`}
                        className="space-y-2"
                      >
                        <div className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                          {t('pageHeading', { page: String(page.pageNumber) })}
                        </div>
                        <div className="divide-y divide-border/60 rounded-lg border border-border/70">
                          {page.fields.map((field) => {
                            const typeLabel = tField(`types.${field.fieldType}`);
                            const fieldTitle = field.label || typeLabel;
                            return (
                              <div
                                key={field.fieldId}
                                className={
                                  field.isMissingRequired
                                    ? 'flex flex-col gap-2 bg-destructive/5 p-2.5 sm:flex-row sm:items-start sm:justify-between'
                                    : 'flex flex-col gap-2 p-2.5 sm:flex-row sm:items-start sm:justify-between'
                                }
                                data-testid={`ceremony-draft-preview-field-${field.fieldId}`}
                              >
                                <div className="min-w-0 flex-1 space-y-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span className="text-xs font-medium text-foreground [overflow-wrap:anywhere]">
                                      {fieldTitle}
                                    </span>
                                    <Badge variant="outline" className="text-xs">
                                      {typeLabel}
                                    </Badge>
                                    {field.isMissingRequired ? (
                                      <Badge variant="destructive" className="text-xs">
                                        {t('missingBadge')}
                                      </Badge>
                                    ) : null}
                                  </div>

                                  {field.signaturePngDataUrl ? (
                                    <div className="inline-flex rounded-md border border-border bg-card p-1.5">
                                      <img
                                        src={field.signaturePngDataUrl}
                                        alt={t('signatureAlt')}
                                        className="max-h-12 max-w-44 object-contain"
                                        data-testid={`ceremony-draft-preview-sig-${field.fieldId}`}
                                      />
                                    </div>
                                  ) : field.pricingPackageName &&
                                    field.pricingGrandTotalVnd ? (
                                    <div className="space-y-0.5 text-xs text-foreground">
                                      <div>
                                        <span className="text-muted-foreground">
                                          {t('pricingPackageLabel')}:{' '}
                                        </span>
                                        <span className="font-medium">
                                          {field.pricingPackageName}
                                        </span>
                                      </div>
                                      <div className="tabular-nums">
                                        <span className="text-muted-foreground">
                                          {t('pricingTotalLabel')}:{' '}
                                        </span>
                                        <span className="font-semibold">
                                          {field.pricingGrandTotalVnd}
                                        </span>
                                      </div>
                                    </div>
                                  ) : field.formattedValue ? (
                                    <p className="text-xs text-foreground [overflow-wrap:anywhere]">
                                      {field.formattedValue}
                                    </p>
                                  ) : (
                                    <p className="text-xs italic text-muted-foreground">
                                      {t('emptyValue')}
                                    </p>
                                  )}
                                </div>

                                {field.isMissingRequired ? (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    className="max-md:min-h-11 shrink-0 border-destructive/50 text-destructive hover:bg-destructive/10"
                                    onClick={() => handleJump(field.fieldId)}
                                    data-testid={`ceremony-draft-preview-jump-${field.fieldId}`}
                                  >
                                    {t('jumpToFieldButton')}
                                  </Button>
                                ) : null}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ))
                  )}
                </CardContent>
              </Card>
            ))}
          </div>
        </div>

        <DialogFooter className="flex flex-col gap-2 border-t border-border/60 pt-3 sm:flex-row sm:justify-between">
          <Button
            type="button"
            variant="outline"
            className="max-md:min-h-11"
            onClick={() => onOpenChange(false)}
            data-testid="ceremony-draft-preview-close-btn"
          >
            {common('close')}
          </Button>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Button
              type="button"
              variant="outline"
              className="max-md:min-h-11"
              onClick={handleDownloadHtml}
              data-testid="ceremony-draft-preview-download-btn"
            >
              {t('downloadHtmlButton')}
            </Button>
            <Button
              type="button"
              className="max-md:min-h-11"
              onClick={handleOpenPrint}
              data-testid="ceremony-draft-preview-print-btn"
            >
              {t('printPdfButton')}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
