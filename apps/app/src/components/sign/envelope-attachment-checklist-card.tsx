// SPDX-License-Identifier: AGPL-3.0-only
// Sender-side Required Document Checklist Progress & Vy Completeness Check card (Slice 23, #7785).
// Deterministic missing/size/duplicate-SHA256/mismatch checks work 100% with AI off; optional metered Vy pass
// ('sign.attachment_checklist_check') adds a concise summary and copyable missing-document request (human approves).
import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Textarea } from '@ludy/ui/components/textarea';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { errorMessage } from '../../lib/api.ts';
import {
  signApi,
  type SignAttachmentChecklistCheckResult,
  type SignFieldRecord,
  type SignSignerRecord,
} from '../../lib/sign-api.ts';
import { copyTextToClipboard } from '../../lib/sign-hash.ts';
import { toast } from '../../lib/toast.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { ErrorText } from '../ui.tsx';

export interface EnvelopeAttachmentChecklistCardProps {
  envelopeId: string;
  fields: readonly SignFieldRecord[];
  signers: readonly SignSignerRecord[];
  onDownloadAttachment: (fileId: string, filename: string) => Promise<void> | void;
}

function formatFileSizeShort(bytes: number | null | undefined): string | null {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function EnvelopeAttachmentChecklistCard({
  envelopeId,
  fields,
  signers,
  onDownloadAttachment,
}: EnvelopeAttachmentChecklistCardProps) {
  const t = useTranslations('sign.attachmentChecklist');
  const tFields = useTranslations('sign.fields');
  const locale = useLocale();
  const language: 'vi' | 'en' = locale.startsWith('en') ? 'en' : 'vi';
  const aiAvailability = useAiAvailability('sign');

  const [result, setResult] = useState<SignAttachmentChecklistCheckResult | null>(null);
  const [draftMessage, setDraftMessage] = useState<string>('');
  const [checkError, setCheckError] = useState<string | null>(null);

  const attachmentFields = fields.filter((f) => f.fieldType === 'attachment');
  const signerById = new Map(signers.map((s) => [s.id, s]));

  const checkMutation = useMutation({
    mutationFn: (useAi: boolean) =>
      signApi.checkAttachmentChecklist({
        envelopeId,
        language,
        useAi,
      }),
    onSuccess: (data) => {
      setCheckError(null);
      setResult(data);
      setDraftMessage(data.requestMessage ?? '');
    },
    onError: (err) => {
      setCheckError(errorMessage(err) || t('checkFailed'));
    },
  });

  if (attachmentFields.length === 0) {
    return null;
  }

  const uploadedCount = attachmentFields.filter((f) => Boolean(f.attachmentFileId)).length;
  const requiredFields = attachmentFields.filter((f) => f.required);
  const uploadedRequiredCount = requiredFields.filter((f) => Boolean(f.attachmentFileId)).length;
  const allRequiredUploaded = requiredFields.length > 0 && uploadedRequiredCount === requiredFields.length;

  const handleCopyMessage = async () => {
    const text = draftMessage.trim();
    if (!text) return;
    const copied = await copyTextToClipboard(text);
    if (copied) {
      toast(t('copiedMessageToast'));
    } else {
      toast(t('copyFailedToast'), 'error');
    }
  };

  return (
    <Card data-testid="sign-attachment-checklist-card">
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-sm">{t('cardTitle')}</CardTitle>
          <Badge
            variant={allRequiredUploaded ? 'success' : 'secondary'}
            data-testid="sign-attachment-checklist-progress"
          >
            {t('progressBadge', {
              uploaded: String(uploadedCount),
              total: String(attachmentFields.length),
            })}
          </Badge>
        </div>
        <p className="text-xs text-muted-foreground">{t('cardSubtitle')}</p>
      </CardHeader>
      <CardContent className="space-y-3">
        <ul className="space-y-1.5" data-testid="sign-attachment-checklist-slots">
          {attachmentFields.map((field) => {
            const signer = signerById.get(field.signerId);
            const hasFile = Boolean(field.attachmentFileId);
            const sizeLabel = formatFileSizeShort(field.attachmentSizeBytes);
            const displayLabel = field.label || tFields('types.attachment');
            return (
              <li
                key={field.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-2 text-xs"
                data-testid={`sign-attachment-checklist-slot-${field.id}`}
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-foreground">{displayLabel}</span>
                    <Badge variant={hasFile ? 'success' : field.required ? 'warning' : 'outline'}>
                      {hasFile
                        ? t('statusUploaded')
                        : field.required
                          ? t('statusRequired')
                          : t('statusOptional')}
                    </Badge>
                  </div>
                  <p className="truncate text-[11px] text-muted-foreground">
                    {signer?.name ?? t('unknownSigner')}
                    {hasFile && field.attachmentFilename ? ` · ${field.attachmentFilename}` : ''}
                    {sizeLabel ? ` (${sizeLabel})` : ''}
                  </p>
                </div>
                {hasFile && field.attachmentFileId ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 shrink-0 px-2.5 text-xs sm:min-h-8"
                    onClick={() =>
                      void onDownloadAttachment(field.attachmentFileId!, field.attachmentFilename ?? 'attachment.pdf')
                    }
                    data-testid={`sign-attachment-checklist-download-${field.id}`}
                  >
                    {t('downloadButton')}
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>

        <div className="flex flex-wrap items-center gap-2 border-t border-border pt-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 text-xs sm:min-h-9"
            loading={checkMutation.isPending && checkMutation.variables === false}
            disabled={checkMutation.isPending}
            onClick={() => checkMutation.mutate(false)}
            data-testid="sign-attachment-checklist-deterministic-btn"
          >
            {t('deterministicCheckButton')}
          </Button>
          <AiActionButton
            type="button"
            size="sm"
            variant="secondary"
            aiModule="sign"
            className="min-h-11 text-xs sm:min-h-9"
            loading={checkMutation.isPending && checkMutation.variables === true}
            disabled={checkMutation.isPending}
            onClick={() => checkMutation.mutate(true)}
            data-testid="sign-attachment-checklist-vy-btn"
          >
            {t('vyCheckButton')}
          </AiActionButton>
        </div>

        {aiAvailability.status === 'off' ? (
          <p className="text-[11px] text-muted-foreground">{t('aiOffHint')}</p>
        ) : null}

        {checkError ? <ErrorText>{checkError}</ErrorText> : null}

        {result ? (
          <div
            className="space-y-2.5 rounded-md border border-border bg-muted/20 p-2.5 text-xs"
            data-testid="sign-attachment-checklist-result"
          >
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <Badge variant={result.proposedByAi ? 'brand' : 'secondary'}>
                {result.proposedByAi ? t('vyProposalBadge') : t('deterministicBadge')}
              </Badge>
              <Badge variant={result.ready ? 'success' : 'warning'}>
                {result.ready ? t('readyBadge') : t('needsAttentionBadge')}
              </Badge>
            </div>

            <p className="text-foreground" data-testid="sign-attachment-checklist-summary">
              {result.summaryText}
            </p>

            {result.ai === 'budget' || result.ai === 'busy' || result.ai === 'failed' ? (
              <Alert>
                <AlertDescription className="text-[11px]">
                  {result.ai === 'budget'
                    ? t('aiBudgetFallbackNotice')
                    : result.ai === 'busy'
                      ? t('aiBusyFallbackNotice')
                      : t('aiFailedFallbackNotice')}
                </AlertDescription>
              </Alert>
            ) : null}

            {result.findings.length > 0 ? (
              <ul className="space-y-1.5" data-testid="sign-attachment-checklist-findings">
                {result.findings.map((finding, index) => (
                  <li
                    key={`${finding.fieldId}-${finding.code}-${index}`}
                    className="rounded border border-border bg-card px-2 py-1.5"
                    data-testid={`sign-attachment-checklist-finding-${finding.code}`}
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant={finding.severity === 'blocker' ? 'destructive' : 'warning'}>
                        {finding.severity === 'blocker' ? t('severityBlocker') : t('severityWarning')}
                      </Badge>
                      <span className="font-medium text-foreground">{finding.label}</span>
                      <span className="text-[11px] text-muted-foreground">({finding.signerName})</span>
                    </div>
                    <p className="mt-1 text-[11px] text-muted-foreground">{finding.detail}</p>
                  </li>
                ))}
              </ul>
            ) : null}

            {draftMessage.trim().length > 0 ? (
              <div className="space-y-1.5 border-t border-border pt-2" data-testid="sign-attachment-checklist-message">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-foreground">{t('requestMessageLabel')}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 px-2.5 text-xs sm:min-h-8"
                    onClick={() => void handleCopyMessage()}
                    data-testid="sign-attachment-checklist-copy-btn"
                  >
                    {t('copyMessageButton')}
                  </Button>
                </div>
                <Textarea
                  value={draftMessage}
                  onChange={(e) => setDraftMessage(e.target.value)}
                  rows={4}
                  aria-label={t('requestMessageLabel')}
                  className="text-xs"
                  data-testid="sign-attachment-checklist-message-textarea"
                />
                <p className="text-[11px] text-muted-foreground">{t('humanApprovalHint')}</p>
              </div>
            ) : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
