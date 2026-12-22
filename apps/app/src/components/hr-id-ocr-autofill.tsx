// SPDX-License-Identifier: AGPL-3.0-only
// PDPL-safe offline CCCD/BHXH OCR autofill panel (#5381 Stage 7D).
// Sends file bytes strictly in memory to the kernel -> ludy-extract sandbox, drops references immediately,
// renders an editable tainted proposal draft, and never auto-saves without human confirmation.
import { useMutation } from '@tanstack/react-query';
import { useId, useRef, useState, type ChangeEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_ID_OCR_ALLOWED_MIMES,
  HR_ID_OCR_MAX_BYTES,
  type HrIdOcrAllowedMime,
  type HrIdOcrAutofillInput,
  type HrIdOcrAutofillResult,
  type HrIdOcrProposalDraftContract,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { ErrorText } from './ui.tsx';
import { client, errorMessage } from '../lib/api.ts';

export interface HrIdOcrAutofillProps {
  mode: 'self' | 'admin';
  compact?: boolean;
  disabled?: boolean;
  onRunOcr?: (input: HrIdOcrAutofillInput) => Promise<HrIdOcrAutofillResult>;
  onApplyDraft: (draft: HrIdOcrProposalDraftContract) => void;
}

const PHONE_TARGET = 'max-md:min-h-11';

function encodeBytesBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  }
  return btoa(parts.join(''));
}

function inferMimeType(file: File): HrIdOcrAllowedMime | null {
  if ((HR_ID_OCR_ALLOWED_MIMES as readonly string[]).includes(file.type)) {
    return file.type as HrIdOcrAllowedMime;
  }
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  return null;
}

export function HrIdOcrAutofill({ mode, compact = false, disabled = false, onRunOcr, onApplyDraft }: HrIdOcrAutofillProps) {
  const t = useTranslations('hrEmployees.ocr');
  const inputId = useId();
  const fileRef = useRef<HTMLInputElement | null>(null);
  const [clientError, setClientError] = useState<string | null>(null);
  const [result, setResult] = useState<HrIdOcrAutofillResult | null>(null);
  const [applied, setApplied] = useState(false);

  const scan = useMutation({
    mutationFn: async (file: File) => {
      const mimeType = inferMimeType(file);
      if (!mimeType) {
        throw new Error(t('unsupportedFile'));
      }
      if (file.size === 0 || file.size > HR_ID_OCR_MAX_BYTES) {
        throw new Error(t('fileTooLarge'));
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const fileBase64 = encodeBytesBase64(bytes);
      bytes.fill(0);

      if (onRunOcr) {
        return onRunOcr({
          mimeType,
          fileBase64,
          fileName: file.name,
        });
      }
      if (mode === 'self') {
        return client.hr.self.onboarding.ocrAutofill({
          mimeType,
          fileBase64,
          fileName: file.name,
        });
      }
      return client.hr.payroll.employees.ocrAutofill({
        mimeType,
        fileBase64,
        fileName: file.name,
      });
    },
    onSuccess: (data) => {
      setClientError(null);
      setApplied(false);
      setResult(data);
    },
    onError: (err) => {
      setResult(null);
      setApplied(false);
      setClientError(errorMessage(err));
    },
  });

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || disabled || scan.isPending) return;
    setClientError(null);
    setApplied(false);
    scan.mutate(file);
  };

  const draft = result?.draft ?? null;

  return (
    <div className={compact ? 'rounded-lg border bg-muted/30 px-3 py-2' : 'rounded-lg border bg-muted/30 p-3'} data-testid="hr-id-ocr-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {compact ? (
          <div className="flex min-w-0 items-center gap-1">
            <p className="text-sm font-medium text-foreground">{t('compactTitle')}</p>
            <InfoPopover label={t('pdplInfoLabel')} title={t('title')} side="bottom" align="start">
              {t('pdplNotice')}
            </InfoPopover>
          </div>
        ) : (
          <div>
            <p className="text-sm font-medium text-foreground">{t('title')}</p>
            <p className="mt-0.5 text-xs text-muted-foreground">{t('pdplNotice')}</p>
          </div>
        )}
        <div className="flex items-center gap-2">
          <input
            ref={fileRef}
            id={inputId}
            type="file"
            accept=".pdf,.png,.jpg,.jpeg,.webp,application/pdf,image/png,image/jpeg,image/webp"
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            disabled={disabled || scan.isPending}
            onChange={handleFileChange}
            data-testid="hr-id-ocr-input"
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            disabled={disabled || scan.isPending}
            loading={scan.isPending}
            onClick={() => fileRef.current?.click()}
            data-testid="hr-id-ocr-upload"
          >
            {scan.isPending ? t('scanning') : compact ? t('compactUploadButton') : t('uploadButton')}
          </Button>
        </div>
      </div>

      {clientError && (
        <div className="mt-2">
          <ErrorText>{clientError}</ErrorText>
        </div>
      )}

      {result && !result.available && (
        <p
          className="mt-2 rounded-md border border-warning/30 bg-warning/10 p-2 text-xs text-warning"
          data-testid="hr-id-ocr-unavailable"
        >
          {t('unavailableNotice')}
        </p>
      )}

      {result && result.available && (!draft || draft.detectedFieldCount === 0) && (
        <p
          className="mt-2 rounded-md border border-warning/30 bg-warning/10 p-2 text-xs text-warning"
          data-testid="hr-id-ocr-empty"
        >
          {t('noTextNotice')}
        </p>
      )}

      {draft && draft.detectedFieldCount > 0 && (
        <div className="mt-3 rounded-md border bg-card p-3" data-testid="hr-id-ocr-draft">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Badge variant="warning">{t('draftBadge')}</Badge>
              {/* Capitals kept: a document code from the scan (a short code, not a Vietnamese phrase) (#6147). */}
              <span className="text-xs uppercase text-muted-foreground">
                {draft.documentKind} ({draft.format})
              </span>
            </div>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                className={PHONE_TARGET}
                onClick={() => {
                  onApplyDraft(draft);
                  setApplied(true);
                }}
                data-testid="hr-id-ocr-apply"
              >
                {t('applyButton')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={PHONE_TARGET}
                onClick={() => {
                  setResult(null);
                  setApplied(false);
                }}
                data-testid="hr-id-ocr-dismiss"
              >
                {t('clearDraft')}
              </Button>
            </div>
          </div>

          <dl className="mt-2 grid gap-1.5 text-xs sm:grid-cols-2">
            {draft.displayName && (
              <div>
                <dt className="text-muted-foreground">{t('fieldDisplayName')}</dt>
                <dd className="font-medium text-foreground">{draft.displayName}</dd>
              </div>
            )}
            {draft.idNumber && (
              <div>
                <dt className="text-muted-foreground">{t('fieldIdNumber')}</dt>
                <dd className="font-medium text-foreground">{draft.idNumber}</dd>
              </div>
            )}
            {draft.birthDate && (
              <div>
                <dt className="text-muted-foreground">{t('fieldBirthDate')}</dt>
                <dd className="font-medium text-foreground">{draft.birthDate}</dd>
              </div>
            )}
            {draft.socialInsuranceNo && (
              <div>
                <dt className="text-muted-foreground">{t('fieldSocialInsuranceNo')}</dt>
                <dd className="font-medium text-foreground">{draft.socialInsuranceNo}</dd>
              </div>
            )}
            {draft.address && (
              <div className="sm:col-span-2">
                <dt className="text-muted-foreground">{t('fieldAddress')}</dt>
                <dd className="font-medium text-foreground">{draft.address}</dd>
              </div>
            )}
          </dl>

          {applied && (
            <p className="mt-2 text-xs text-primary" data-testid="hr-id-ocr-applied">
              {t('appliedHint')}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
