// SPDX-License-Identifier: AGPL-3.0-only
// Sender-side Signer KYC Attachment Verification Card on /$slug/sign/envelopes/$id (Slice 5e, #4443).
// Provides 100% AI-off deterministic MIME/size/SHA-256 & Vietnamese MST/CCCD/name checks, side-by-side preview,
// optional metered Vy review ('sign.kyc_check', tainted 'De xuat'), and explicit human confirmation.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, queryClient } from '../../lib/api.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import {
  downloadSignFile,
  downloadSignPdfBytes,
  signApi,
  type SignKycAttachmentSlotContract,
} from '../../lib/sign-api.ts';
import { copyTextToClipboard } from '../../lib/sign-hash.ts';
import { extractPdfPagesText } from '../../lib/sign-pdf.ts';
import { toast } from '../../lib/toast.ts';
import { ErrorText } from '../ui.tsx';

export interface EnvelopeKycCardProps {
  envelopeId: string;
  hasUploadedAttachments: boolean;
  sourceKind?: string | null | undefined;
  onDownloadAttachment: (fileId: string, filename: string) => Promise<void> | void;
  onDownloadWatermarkedKycPdf?: (() => Promise<void> | void) | undefined;
}

type AiNoticeKey =
  | 'aiOffNotice'
  | 'aiBusyNotice'
  | 'aiNoTextNotice'
  | 'aiEmptyNotice'
  | 'aiFailedNotice';

function statusBadgeVariant(
  status: 'unverified' | 'pending' | 'matched' | 'mismatch' | 'needs_review',
): 'outline' | 'brand' | 'success' | 'destructive' | 'secondary' {
  switch (status) {
    case 'matched':
      return 'success';
    case 'mismatch':
      return 'destructive';
    case 'needs_review':
      return 'brand';
    case 'pending':
      return 'secondary';
    default:
      return 'outline';
  }
}

interface KycSlotRowProps {
  envelopeId: string;
  slot: SignKycAttachmentSlotContract;
  canWrite: boolean;
  confidentialAiExcluded: boolean;
  onDownloadAttachment: (fileId: string, filename: string) => Promise<void> | void;
}

function KycSlotRow({
  envelopeId,
  slot,
  canWrite,
  confidentialAiExcluded,
  onDownloadAttachment,
}: KycSlotRowProps) {
  const t = useTranslations('sign');
  const f = useFormat();
  const check = slot.check;
  const findings = check?.findings ?? null;

  const [expectedEntity, setExpectedEntity] = useState(
    findings?.expectedEntityName ?? slot.obligationCounterpartyName ?? '',
  );
  const [expectedTaxCode, setExpectedTaxCode] = useState(findings?.expectedTaxCode ?? '');
  const [idQrOrText, setIdQrOrText] = useState('');
  const [manualNote, setManualNote] = useState(findings?.manualNote ?? '');
  const [entityDirty, setEntityDirty] = useState(false);
  const [taxCodeDirty, setTaxCodeDirty] = useState(false);
  const [noteDirty, setNoteDirty] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [imagePreviewUrl, setImagePreviewUrl] = useState<string | null>(null);
  const [aiNoticeKey, setAiNoticeKey] = useState<AiNoticeKey | null>(null);
  const [slotError, setSlotError] = useState<string | null>(null);

  const isImage = slot.contentType === 'image/png' || slot.contentType === 'image/jpeg';

  useEffect(() => {
    if (!entityDirty) {
      setExpectedEntity(findings?.expectedEntityName ?? slot.obligationCounterpartyName ?? '');
    }
    if (!taxCodeDirty) {
      setExpectedTaxCode(findings?.expectedTaxCode ?? '');
    }
    if (!noteDirty) {
      setManualNote(findings?.manualNote ?? '');
    }
  }, [
    entityDirty,
    taxCodeDirty,
    noteDirty,
    findings?.expectedEntityName,
    findings?.expectedTaxCode,
    findings?.manualNote,
    slot.obligationCounterpartyName,
  ]);

  useEffect(() => {
    if (!previewOpen || !isImage) {
      setImagePreviewUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
      return;
    }
    let cancelled = false;
    let createdUrl: string | null = null;
    void downloadSignFile(slot.fileId)
      .then((blob) => {
        if (cancelled) return;
        createdUrl = URL.createObjectURL(blob);
        setImagePreviewUrl(createdUrl);
      })
      .catch((err) => {
        if (!cancelled) setSlotError(errorMessage(err));
      });
    return () => {
      cancelled = true;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [isImage, previewOpen, slot.fileId]);

  const invalidateKyc = async () => {
    await queryClient.invalidateQueries({ queryKey: ['sign', 'kyc', envelopeId] });
  };

  const loadAttachmentPdfPages = async (): Promise<Array<{ page: number; text: string }> | undefined> => {
    if (slot.contentType !== 'application/pdf') return undefined;
    try {
      const bytes = await downloadSignPdfBytes(slot.fileId);
      const pages = await extractPdfPagesText(bytes);
      return pages.length > 0 ? pages : [];
    } catch {
      return undefined;
    }
  };

  const deterministicMutation = useMutation({
    mutationFn: async () => {
      setSlotError(null);
      setAiNoticeKey(null);
      const pages = await loadAttachmentPdfPages();
      const trimmedEntity = expectedEntity.trim();
      const trimmedTaxCode = expectedTaxCode.trim();
      return signApi.runKycDeterministic({
        envelopeId,
        fieldId: slot.fieldId,
        ...(entityDirty || trimmedEntity ? { expectedEntityName: trimmedEntity || null } : {}),
        ...(taxCodeDirty || trimmedTaxCode ? { expectedTaxCode: trimmedTaxCode || null } : {}),
        ...(idQrOrText.trim() ? { idQrOrText: idQrOrText.trim() } : {}),
        ...(pages !== undefined ? { attachmentPages: pages } : {}),
      });
    },
    onSuccess: async () => {
      setEntityDirty(false);
      setTaxCodeDirty(false);
      toast(t('kyc.deterministicDoneToast'));
      await invalidateKyc();
    },
    onError: (err) => {
      setSlotError(errorMessage(err));
    },
  });

  const analyzeVyMutation = useMutation({
    mutationFn: async () => {
      setSlotError(null);
      setAiNoticeKey(null);
      const pages = await loadAttachmentPdfPages();
      const trimmedEntity = expectedEntity.trim();
      const trimmedTaxCode = expectedTaxCode.trim();
      return signApi.analyzeKycWithVy({
        envelopeId,
        fieldId: slot.fieldId,
        ...(entityDirty || trimmedEntity ? { expectedEntityName: trimmedEntity || null } : {}),
        ...(taxCodeDirty || trimmedTaxCode ? { expectedTaxCode: trimmedTaxCode || null } : {}),
        ...(pages && pages.length > 0 ? { attachmentPages: pages } : {}),
      });
    },
    onSuccess: async (res) => {
      if (res.ai === 'off' || res.ai === 'budget') {
        setAiNoticeKey('aiOffNotice');
      } else if (res.ai === 'busy') {
        setAiNoticeKey('aiBusyNotice');
      } else if (res.ai === 'no_text') {
        setAiNoticeKey('aiNoTextNotice');
      } else if (res.ai === 'empty') {
        setAiNoticeKey('aiEmptyNotice');
      } else if (res.ai === 'failed' || res.ai === 'not_ready') {
        setAiNoticeKey('aiFailedNotice');
      } else {
        setEntityDirty(false);
        setTaxCodeDirty(false);
        setAiNoticeKey(null);
      }
      await invalidateKyc();
    },
    onError: (err) => {
      setSlotError(errorMessage(err));
    },
  });

  const confirmMutation = useMutation({
    mutationFn: async (nextStatus: 'matched' | 'mismatch') => {
      setSlotError(null);
      const trimmedEntity = expectedEntity.trim();
      const trimmedTaxCode = expectedTaxCode.trim();
      return signApi.confirmKycCheck({
        envelopeId,
        fieldId: slot.fieldId,
        status: nextStatus,
        manualNote: manualNote.trim() || null,
        ...(entityDirty || trimmedEntity ? { expectedEntityName: trimmedEntity || null } : {}),
        ...(taxCodeDirty || trimmedTaxCode ? { expectedTaxCode: trimmedTaxCode || null } : {}),
      });
    },
    onSuccess: async (saved) => {
      setEntityDirty(false);
      setTaxCodeDirty(false);
      setNoteDirty(false);
      toast(saved.status === 'matched' ? t('kyc.confirmedMatchedToast') : t('kyc.confirmedMismatchToast'));
      await invalidateKyc();
    },
    onError: (err) => {
      setSlotError(errorMessage(err));
    },
  });

  const effectiveStatus = check?.status ?? 'unverified';
  const docKind = findings?.documentKind ?? 'other';
  const entityInputId = `kyc-expected-entity-${slot.fieldId}`;
  const mstInputId = `kyc-expected-mst-${slot.fieldId}`;
  const idQrInputId = `kyc-id-qr-text-${slot.fieldId}`;
  const noteInputId = `kyc-manual-note-${slot.fieldId}`;

  return (
    <div
      className="space-y-3 rounded-lg border bg-card p-3 text-xs"
      data-testid={`sign-kyc-slot-${slot.fieldId}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-medium text-foreground">
              {slot.fieldLabel || t(`kyc.docKind.${docKind}`)}
            </span>
            <Badge variant="outline" className="text-xs">
              {slot.contentType === 'application/pdf'
                ? 'PDF'
                : slot.contentType === 'image/png'
                  ? 'PNG'
                  : 'JPEG'}
            </Badge>
            <span className="text-xs text-muted-foreground">({f.fileSize(slot.sizeBytes)})</span>
          </div>
          <p className="text-xs text-muted-foreground">
            {t('kyc.signerLabel', { name: slot.signerName, role: slot.signerRoleLabel })}
          </p>
          <p className="truncate font-mono text-xs text-muted-foreground">{slot.filename}</p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {check ? (
            <Badge variant="secondary" className="text-xs">
              {t(`kyc.mode.${check.mode}`)}
            </Badge>
          ) : null}
          <Badge
            variant={statusBadgeVariant(effectiveStatus)}
            data-testid={`sign-kyc-status-${slot.fieldId}`}
          >
            {t(`kyc.status.${effectiveStatus}`)}
          </Badge>
        </div>
      </div>

      <div className="flex items-center justify-between gap-2 rounded bg-muted/50 px-2 py-1 font-mono text-xs">
        <span className="truncate">{slot.fileSha256}</span>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 shrink-0 px-2 text-xs max-md:min-h-11"
          onClick={async () => {
            if (await copyTextToClipboard(slot.fileSha256)) {
              toast(t('evidence.copiedToast'));
            }
          }}
        >
          {t('evidence.copyDigest')}
        </Button>
      </div>

      {canWrite ? (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor={entityInputId} className="text-xs">
              {t('kyc.expectedEntityLabel')}
            </Label>
            <Input
              id={entityInputId}
              value={expectedEntity}
              placeholder={t('kyc.expectedEntityPlaceholder')}
              className="h-8 text-xs max-md:min-h-11"
              onChange={(e) => {
                setExpectedEntity(e.target.value);
                setEntityDirty(true);
              }}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={mstInputId} className="text-xs">
              {t('kyc.expectedTaxCodeLabel')}
            </Label>
            <Input
              id={mstInputId}
              value={expectedTaxCode}
              placeholder={t('kyc.expectedTaxCodePlaceholder')}
              className="h-8 font-mono text-xs max-md:min-h-11"
              onChange={(e) => {
                setExpectedTaxCode(e.target.value);
                setTaxCodeDirty(true);
              }}
            />
          </div>
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor={idQrInputId} className="text-xs">
              {t('kyc.idQrOrTextLabel')}
            </Label>
            <Input
              id={idQrInputId}
              value={idQrOrText}
              placeholder={t('kyc.idQrOrTextPlaceholder')}
              className="h-8 font-mono text-xs max-md:min-h-11"
              onChange={(e) => setIdQrOrText(e.target.value)}
              data-testid={`sign-kyc-id-qr-input-${slot.fieldId}`}
            />
          </div>
        </div>
      ) : null}

      <div className="flex flex-wrap gap-1.5">
        {canWrite ? (
          <>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              loading={deterministicMutation.isPending}
              onClick={() => deterministicMutation.mutate()}
              data-testid={`sign-kyc-run-deterministic-${slot.fieldId}`}
            >
              {deterministicMutation.isPending
                ? t('kyc.runningDeterministic')
                : t('kyc.runDeterministicButton')}
            </Button>
            {!confidentialAiExcluded ? (
              <AiActionButton
                aiModule="sign"
                type="button"
                size="sm"
                variant="outline"
                className="gap-1.5 max-md:min-h-11"
                loading={analyzeVyMutation.isPending}
                onClick={() => analyzeVyMutation.mutate()}
                data-testid={`sign-kyc-analyze-vy-${slot.fieldId}`}
              >
                <span>
                  {analyzeVyMutation.isPending
                    ? t('kyc.analyzingVy')
                    : isImage
                      ? t('kyc.analyzeVyImageButton')
                      : t('kyc.analyzeVyButton')}
                </span>
                <Badge variant="outline" className="px-1.5 py-0 text-xs">
                  {t('kyc.proposalBadge')}
                </Badge>
              </AiActionButton>
            ) : null}
          </>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="max-md:min-h-11"
          aria-expanded={previewOpen}
          onClick={() => setPreviewOpen((prev) => !prev)}
          data-testid={`sign-kyc-toggle-preview-${slot.fieldId}`}
        >
          {previewOpen ? t('kyc.togglePreviewHide') : t('kyc.togglePreviewShow')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="max-md:min-h-11"
          onClick={() => void onDownloadAttachment(slot.fileId, slot.filename)}
          data-testid={`sign-kyc-download-${slot.fieldId}`}
        >
          {t('kyc.downloadButton')}
        </Button>
      </div>

      {slotError ? <ErrorText>{slotError}</ErrorText> : null}

      {aiNoticeKey ? (
        <Alert data-testid={`sign-kyc-ai-notice-${slot.fieldId}`}>
          <AlertDescription className="text-xs">{t(`kyc.${aiNoticeKey}`)}</AlertDescription>
        </Alert>
      ) : null}

      {previewOpen ? (
        <div
          className="grid grid-cols-1 gap-2 rounded border bg-muted/40 p-2.5 sm:grid-cols-2"
          data-testid={`sign-kyc-preview-pane-${slot.fieldId}`}
        >
          <div className="space-y-1">
            <p className="font-medium text-foreground">
              {t('kyc.signerLabel', { name: slot.signerName, role: slot.signerRoleLabel })}
            </p>
            {slot.signerEmail ? <p className="text-muted-foreground">{slot.signerEmail}</p> : null}
            {expectedEntity.trim() ? (
              <p className="text-foreground">
                {t('kyc.category.entity_name')}: <span className="font-medium">{expectedEntity.trim()}</span>
              </p>
            ) : null}
            {expectedTaxCode.trim() ? (
              <p className="font-mono text-foreground">
                {t('kyc.category.tax_code')}: {expectedTaxCode.trim()}
              </p>
            ) : null}
          </div>
          <div className="space-y-1.5">
            {isImage ? (
              imagePreviewUrl ? (
                <img
                  src={imagePreviewUrl}
                  alt={t('kyc.imagePreviewAlt', { signer: slot.signerName })}
                  className="max-h-56 w-full rounded border bg-card object-contain"
                />
              ) : null
            ) : findings?.extractedTextPreview ? (
              <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap rounded border bg-card p-2 font-mono text-xs text-foreground">
                {findings.extractedTextPreview}
              </pre>
            ) : (
              <p className="text-muted-foreground">{t('kyc.pdfPreviewHint')}</p>
            )}
          </div>
        </div>
      ) : null}

      {findings?.maskedIdNumber || findings?.extractedSignerName ? (
        <div
          className="flex flex-wrap items-center gap-2 rounded border border-border bg-muted/40 px-2.5 py-1.5 text-xs"
          data-testid={`sign-kyc-id-summary-${slot.fieldId}`}
        >
          {findings.extractedSignerName ? (
            <span className="text-foreground">
              {t('kyc.extractedSignerNameLabel', { name: findings.extractedSignerName })}
            </span>
          ) : null}
          {findings.maskedIdNumber ? (
            <Badge
              variant="secondary"
              className="font-mono text-xs"
              data-testid={`sign-kyc-masked-id-${slot.fieldId}`}
            >
              {t('kyc.maskedIdLabel', { masked: findings.maskedIdNumber })}
            </Badge>
          ) : null}
        </div>
      ) : null}

      {findings && findings.deterministicChecks.length > 0 ? (
        <div className="space-y-1.5 border-t pt-2" data-testid={`sign-kyc-deterministic-list-${slot.fieldId}`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-medium text-foreground">{t('kyc.deterministicHeading')}</p>
            <div className="flex flex-wrap gap-1.5 font-mono text-xs text-muted-foreground">
              {findings.extractedTaxCodes.length > 0 ? (
                <span>{t('kyc.extractedMstLabel', { codes: findings.extractedTaxCodes.join(', ') })}</span>
              ) : null}
              {findings.extractedNationalIds.length > 0 ? (
                <span>{t('kyc.extractedCccdLabel', { ids: findings.extractedNationalIds.join(', ') })}</span>
              ) : null}
            </div>
          </div>
          <ul className="space-y-1">
            {findings.deterministicChecks.map((item, idx) => (
              <li
                key={`${item.category}-${idx}`}
                className="flex flex-col gap-0.5 rounded border bg-muted/40 px-2 py-1.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="font-medium text-foreground">{t(`kyc.category.${item.category}`)}</span>
                  <Badge variant={statusBadgeVariant(item.status)} className="text-xs">
                    {t(`kyc.status.${item.status}`)}
                  </Badge>
                </div>
                <p className="text-xs text-muted-foreground">{item.detail}</p>
                {item.extractedValue || item.expectedValue ? (
                  <p className="font-mono text-xs text-foreground">
                    {item.extractedValue ?? '-'}
                    {item.expectedValue ? ` / ${item.expectedValue}` : ''}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {findings?.aiProposal ? (
        <div
          className="space-y-2 rounded border border-dashed bg-muted/40 p-2.5"
          data-testid={`sign-kyc-ai-proposal-${slot.fieldId}`}
        >
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <div className="flex items-center gap-1.5">
              <span className="font-medium text-foreground">{t('kyc.vyProposalHeading')}</span>
              <Badge variant="outline" className="text-xs">
                {t('kyc.proposalBadge')}
              </Badge>
            </div>
            <Badge variant={statusBadgeVariant(findings.aiProposal.suggestedStatus)} className="text-xs">
              {t(`kyc.status.${findings.aiProposal.suggestedStatus}`)}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">{t('kyc.vyProposalHint')}</p>
          {findings.aiProposal.summaryNote ? (
            <p className="text-foreground">{findings.aiProposal.summaryNote}</p>
          ) : null}
          <ul className="space-y-1.5">
            {findings.aiProposal.findings.map((item, idx) => (
              <li key={`${item.category}-${item.pageNumber}-${idx}`} className="space-y-1 rounded border bg-card p-2">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <span className="font-medium text-foreground">{t(`kyc.category.${item.category}`)}</span>
                  <Badge
                    variant={
                      item.assessment === 'match'
                        ? 'success'
                        : item.assessment === 'mismatch'
                          ? 'destructive'
                          : 'outline'
                    }
                    className="text-xs"
                  >
                    {t(`kyc.assessment.${item.assessment}`)}
                  </Badge>
                </div>
                <p className="text-foreground">{item.explanation}</p>
                <p className="rounded bg-muted/50 px-1.5 py-1 font-mono text-xs text-muted-foreground">
                  {t('kyc.pageQuoteLabel', { page: String(item.pageNumber), quote: item.quoteExcerpt })}
                </p>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {canWrite ? (
        <div className="space-y-2 border-t pt-2">
          <div className="space-y-1">
            <Label htmlFor={noteInputId} className="text-xs">
              {t('kyc.manualNoteLabel')}
            </Label>
            <Input
              id={noteInputId}
              value={manualNote}
              placeholder={t('kyc.manualNotePlaceholder')}
              className="h-8 text-xs max-md:min-h-11"
              onChange={(e) => {
                setManualNote(e.target.value);
                setNoteDirty(true);
              }}
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              className="max-md:min-h-11"
              loading={confirmMutation.isPending && confirmMutation.variables === 'matched'}
              onClick={() => confirmMutation.mutate('matched')}
              data-testid={`sign-kyc-confirm-matched-${slot.fieldId}`}
            >
              {t('kyc.confirmMatchedButton')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="destructive"
              className="max-md:min-h-11"
              loading={confirmMutation.isPending && confirmMutation.variables === 'mismatch'}
              onClick={() => confirmMutation.mutate('mismatch')}
              data-testid={`sign-kyc-confirm-mismatch-${slot.fieldId}`}
            >
              {t('kyc.confirmMismatchButton')}
            </Button>
          </div>
        </div>
      ) : (
        <p className="border-t pt-2 text-xs text-muted-foreground">{t('kyc.viewerReadOnly')}</p>
      )}

      {check?.checkedAt ? (
        <p className="text-xs text-muted-foreground">
          {t('kyc.confirmedAtHint', { time: f.dateTime(check.checkedAt) })}
        </p>
      ) : null}
    </div>
  );
}

export const SIGN_KYC_POLL_INTERVAL_MS = 2_500;

export function kycRefetchIntervalMs(
  data: { items: ReadonlyArray<{ check: { status: string } | null }> } | undefined,
  status?: string,
): number | false {
  if (status === 'error') return false;
  return data?.items.some((item) => item.check?.status === 'pending') ? SIGN_KYC_POLL_INTERVAL_MS : false;
}

export function EnvelopeKycCard({
  envelopeId,
  hasUploadedAttachments,
  sourceKind,
  onDownloadAttachment,
  onDownloadWatermarkedKycPdf,
}: EnvelopeKycCardProps) {
  const t = useTranslations('sign');
  const confidentialAiExcluded = sourceKind === 'hr_contract' || sourceKind === 'meeting_minutes';
  const [downloadingWatermarked, setDownloadingWatermarked] = useState(false);

  const kycQuery = useQuery({
    queryKey: ['sign', 'kyc', envelopeId],
    queryFn: () => signApi.listKycChecks(envelopeId),
    enabled: Boolean(envelopeId) && hasUploadedAttachments,
    refetchInterval: (query) => kycRefetchIntervalMs(query.state.data, query.state.status),
  });

  if (!hasUploadedAttachments) return null;
  if (kycQuery.isPending) return null;
  if (kycQuery.error) {
    return (
      <Card data-testid="sign-kyc-card">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">{t('kyc.cardTitle')}</CardTitle>
        </CardHeader>
        <CardContent>
          <ErrorText>{errorMessage(kycQuery.error)}</ErrorText>
        </CardContent>
      </Card>
    );
  }

  const items = kycQuery.data?.items ?? [];
  if (items.length === 0) return null;
  const hasImageAttachments = items.some(
    (slot) => slot.contentType === 'image/png' || slot.contentType === 'image/jpeg',
  );

  return (
    <Card data-testid="sign-kyc-card">
      <CardHeader className="space-y-1.5 pb-2">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="space-y-1">
            <CardTitle className="text-sm">{t('kyc.cardTitle')}</CardTitle>
            <p className="text-xs text-muted-foreground">{t('kyc.cardHint')}</p>
          </div>
          {hasImageAttachments && onDownloadWatermarkedKycPdf ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="shrink-0 max-md:min-h-11"
              loading={downloadingWatermarked}
              onClick={async () => {
                setDownloadingWatermarked(true);
                try {
                  await onDownloadWatermarkedKycPdf();
                } finally {
                  setDownloadingWatermarked(false);
                }
              }}
              data-testid="sign-kyc-download-watermarked-pdf"
            >
              {t('kyc.downloadWatermarkedPdfButton')}
            </Button>
          ) : null}
        </div>
        {confidentialAiExcluded ? (
          <p className="text-xs text-muted-foreground" data-testid="sign-kyc-confidential-ai-note">
            {t('kyc.confidentialAiExcludedNote')}
          </p>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-3">
        {items.map((slot) => (
          <KycSlotRow
            key={slot.fieldId}
            envelopeId={envelopeId}
            slot={slot}
            canWrite={Boolean(kycQuery.data?.canWrite)}
            confidentialAiExcluded={confidentialAiExcluded}
            onDownloadAttachment={onDownloadAttachment}
          />
        ))}
      </CardContent>
    </Card>
  );
}
