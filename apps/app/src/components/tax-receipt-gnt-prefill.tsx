// SPDX-License-Identifier: AGPL-3.0-only
// 1-Click GNT (Giay nop tien vao NSNN) XML/PDF Tax Receipt Auto-Prefill control (Wave 7B-2B, #10905):
// uploads an XML/PDF GNT file, invokes read-only financeMonthEnd.taxFilingReceipts.parse,
// and surfaces parsed fields + warnings for human review. Works 100% with AI off; never auto-submits.
import { useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { TaxFilingReceiptParseOut } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { cn } from '@ludy/ui/lib/utils';
import { client, errorMessage, uploadFiles } from '../lib/api.ts';
import { formatMoney } from '../lib/format.ts';
import { resolveReceiptContentType } from '../lib/month-end-hub.ts';
import { ErrorText } from './ui.tsx';

export const GNT_RECEIPT_MAX_BYTES = 10 * 1024 * 1024;
export const TAX_FILING_PERIOD_RE = /^(20[0-9]{2}|2100)(-(0[1-9]|1[0-2]|Q[1-4]))?$/;

export function isValidTaxFilingPeriodClient(period: string): boolean {
  return TAX_FILING_PERIOD_RE.test(period.trim());
}

export type GntMissingFieldKey =
  | 'receiptNumber'
  | 'paymentDate'
  | 'amount'
  | 'subcode'
  | 'taxPeriod';

export type GntTaxReturnKind = NonNullable<TaxFilingReceiptParseOut['parsed']['suggestedReturnKind']>;

export interface GntPrefillPatch {
  receiptNumber?: string;
  submittedOn?: string;
  returnKind?: GntTaxReturnKind;
  period?: string;
}

/**
 * Lists key GNT fields that could not be extracted automatically so the UI warns the user
 * before they confirm and archive the receipt.
 */
export function collectMissingGntFields(
  parsed: TaxFilingReceiptParseOut['parsed'],
): GntMissingFieldKey[] {
  const missing: GntMissingFieldKey[] = [];
  if (!parsed.receiptNumber) missing.push('receiptNumber');
  if (!parsed.paymentDate) missing.push('paymentDate');
  if (!parsed.amount) missing.push('amount');
  if (!parsed.subcode && !parsed.taxType) missing.push('subcode');
  if (!parsed.taxPeriod) missing.push('taxPeriod');
  return missing;
}

/**
 * Builds a partial form patch containing only non-null fields extracted from the GNT parser
 * so existing user edits are never overwritten with blank values.
 */
export function buildGntPrefillPatch(result: TaxFilingReceiptParseOut): GntPrefillPatch {
  const { parsed } = result;
  const patch: GntPrefillPatch = {};
  if (parsed.receiptNumber) patch.receiptNumber = parsed.receiptNumber;
  if (parsed.paymentDate) patch.submittedOn = parsed.paymentDate;
  if (parsed.suggestedReturnKind) patch.returnKind = parsed.suggestedReturnKind;
  if (parsed.taxPeriod && isValidTaxFilingPeriodClient(parsed.taxPeriod)) {
    patch.period = parsed.taxPeriod;
  }
  return patch;
}

/**
 * Returns `defaultValue` when a completed GNT auto-prefill applied `parsedValue` and the form
 * field still holds that exact value; otherwise returns `currentValue` so user edits stay intact.
 */
export function resetUnmodifiedGntField<T extends string>(
  currentValue: T,
  parsedValue: T | undefined,
  defaultValue: T,
): T {
  return parsedValue !== undefined && currentValue === parsedValue ? defaultValue : currentValue;
}

export interface GntReceiptAutoPrefillProps {
  canFile: boolean;
  slug: string;
  legalEntityId?: string | undefined;
  resetKey?: string | undefined;
  parsedResult: TaxFilingReceiptParseOut | null;
  onPrefilled: (result: TaxFilingReceiptParseOut, file: File) => void;
  onClear: () => void;
  testIdPrefix?: string;
}

export function GntReceiptAutoPrefill({
  canFile,
  slug,
  legalEntityId,
  resetKey,
  parsedResult,
  onPrefilled,
  onClear,
  testIdPrefix = 'gnt-prefill',
}: GntReceiptAutoPrefillProps) {
  const t = useTranslations('financeMonthEndHub.receipts');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const pickSeqRef = useRef(0);
  const [dragging, setDragging] = useState(false);
  const [parsing, setParsing] = useState(false);
  const [parseError, setParseError] = useState<string | null>(null);

  // Cancel any in-flight parse when the active organization, legal entity, or period changes,
  // or when the parent form takes a newer file from its own input (both reach us through resetKey).
  useEffect(() => {
    pickSeqRef.current += 1;
    setParsing(false);
    setParseError(null);
  }, [slug, legalEntityId, resetKey]);

  // Cancel it on unmount too: a parent that outlives this control (the FCT page behind its tabs)
  // must not receive the result of a control the user can no longer see.
  useEffect(
    () => () => {
      pickSeqRef.current += 1;
    },
    [],
  );

  // Fail-closed RBAC: never render upload/parse controls for unauthorized or loading roles.
  if (!canFile) return null;

  const handleFile = async (file: File | null | undefined) => {
    if (!file || parsing) return;
    const contentType = resolveReceiptContentType(file);
    if (!contentType) {
      setParseError(t('invalidFileType'));
      return;
    }
    if (file.size <= 0) {
      setParseError(t('invalidFileType'));
      return;
    }
    if (file.size > GNT_RECEIPT_MAX_BYTES) {
      setParseError(t('gnt.fileTooLarge'));
      return;
    }
    const seq = ++pickSeqRef.current;
    setParseError(null);
    setParsing(true);
    try {
      const uploaded = await uploadFiles([file], 'document', slug);
      if (seq !== pickSeqRef.current) return;
      const stored = uploaded.files[0];
      if (!stored) throw new Error('upload_failed');
      const result = await client.financeMonthEnd.taxFilingReceipts.parse({
        fileId: stored.fileId,
        ...(legalEntityId ? { legalEntityId } : {}),
      });
      if (seq !== pickSeqRef.current) return;
      onPrefilled(result, file);
    } catch (err) {
      if (seq === pickSeqRef.current) {
        const msg = errorMessage(err);
        setParseError(msg || t('gnt.parseError'));
      }
    } finally {
      if (seq === pickSeqRef.current) {
        setParsing(false);
      }
    }
  };

  const parsed = parsedResult?.parsed ?? null;
  const missingFields = parsed ? collectMissingGntFields(parsed) : [];
  const hasWarnings =
    parsed !== null && (!parsed.recognized || missingFields.length > 0 || parsed.warnings.length > 0);
  const treasuryOrBank = parsed
    ? [parsed.treasuryName, parsed.bankName].filter((v): v is string => Boolean(v && v.trim())).join(' / ')
    : '';

  return (
    <div className="space-y-3" data-testid={`${testIdPrefix}-container`}>
      <div
        className={cn(
          'flex flex-col gap-2 rounded-lg border border-dashed p-3 transition-colors sm:flex-row sm:items-center sm:justify-between',
          dragging ? 'border-ring bg-primary/10' : 'border-border bg-muted/20',
        )}
        onDragOver={(e) => {
          e.preventDefault();
          if (!parsing) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          if (parsing) return;
          void handleFile(e.dataTransfer.files[0]);
        }}
        data-testid={`${testIdPrefix}-dropzone`}
      >
        <input
          ref={inputRef}
          id={inputId}
          type="file"
          hidden
          accept=".pdf,.xml,application/pdf,application/xml,text/xml"
          aria-label={t('gnt.buttonLabel')}
          data-testid={`${testIdPrefix}-file-input`}
          onChange={(e) => {
            void handleFile(e.target.files?.[0] ?? null);
            e.target.value = '';
          }}
        />
        <p className="min-w-0 flex-1 text-xs text-muted-foreground">{t('gnt.dropHint')}</p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-auto min-h-11 max-w-full shrink-0 whitespace-normal py-2 text-left"
          disabled={parsing}
          loading={parsing}
          onClick={() => inputRef.current?.click()}
          data-testid={`${testIdPrefix}-button`}
        >
          <NavIcon name="portalList" className="size-4 shrink-0" />
          <span>{t('gnt.buttonLabel')}</span>
        </Button>
      </div>

      {parsing && (
        <p
          className="text-xs text-muted-foreground"
          role="status"
          data-testid={`${testIdPrefix}-loading`}
        >
          {t('gnt.parsing')}
        </p>
      )}

      {parseError && (
        <div data-testid={`${testIdPrefix}-error`}>
          <ErrorText>{parseError}</ErrorText>
        </div>
      )}

      {parsedResult && parsed && (
        <div className="space-y-2.5">
          <div
            className="space-y-2.5 rounded-lg border border-border bg-muted/30 p-3"
            role="status"
            data-testid={`${testIdPrefix}-summary`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-foreground">{t('gnt.summaryTitle')}</span>
                <Badge variant="outline" className="h-auto max-w-full whitespace-normal text-left leading-snug" data-testid={`${testIdPrefix}-source-badge`}>
                  {parsed.sourceFormat === 'xml' ? t('gnt.sourceXml') : t('gnt.sourcePdf')}
                </Badge>
                <Badge
                  variant={parsed.confidence === 'high' ? 'success' : parsed.confidence === 'medium' ? 'secondary' : 'warning'}
                  className="h-auto max-w-full whitespace-normal text-left leading-snug"
                  data-testid={`${testIdPrefix}-confidence-badge`}
                >
                  {t('gnt.confidenceLabel', { level: t(`gnt.confidence.${parsed.confidence}`) })}
                </Badge>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-auto min-h-11 max-w-full whitespace-normal py-2"
                onClick={onClear}
                data-testid={`${testIdPrefix}-clear`}
              >
                {t('gnt.clearPrefill')}
              </Button>
            </div>

            <dl className="grid grid-cols-1 gap-2 text-xs sm:grid-cols-2 lg:grid-cols-3">
              {parsed.amount && (
                <div>
                  <dt className="text-muted-foreground">
                    {t('gnt.amountLabel', { currency: parsed.currency || 'VND' })}
                  </dt>
                  <dd className="mt-0.5 font-mono font-semibold text-foreground tabular-nums" data-testid={`${testIdPrefix}-amount`}>
                    {formatMoney(parsed.amount, locale, parsed.currency)}
                  </dd>
                </div>
              )}

              {(parsed.subcode || parsed.taxType) && (
                <div>
                  <dt className="text-muted-foreground">{t('gnt.subcodeLabel')}</dt>
                  <dd className="mt-0.5 flex flex-wrap items-center gap-1.5" data-testid={`${testIdPrefix}-subcode`}>
                    {parsed.subcode && (
                      <Badge variant="secondary" className="font-mono">
                        {parsed.subcode}
                      </Badge>
                    )}
                    {parsed.taxType && (
                      <span className="font-medium text-foreground">
                        {t(`gnt.taxTypes.${parsed.taxType}`)}
                      </span>
                    )}
                  </dd>
                </div>
              )}

              {parsed.taxPeriod && (
                <div>
                  <dt className="text-muted-foreground">{t('gnt.periodDetectedLabel')}</dt>
                  <dd className="mt-0.5 font-mono font-medium text-foreground tabular-nums" data-testid={`${testIdPrefix}-period`}>
                    {parsed.taxPeriod}
                  </dd>
                </div>
              )}

              {parsed.taxpayerTaxCode && (
                <div>
                  <dt className="text-muted-foreground">{t('gnt.taxCodeLabel')}</dt>
                  <dd className="mt-0.5 font-mono text-foreground tabular-nums" data-testid={`${testIdPrefix}-mst`}>
                    {parsed.taxpayerTaxCode}
                  </dd>
                </div>
              )}

              {treasuryOrBank && (
                <div className="sm:col-span-2">
                  <dt className="text-muted-foreground">{t('gnt.treasuryLabel')}</dt>
                  <dd className="mt-0.5 break-words text-foreground" data-testid={`${testIdPrefix}-treasury`}>
                    {treasuryOrBank}
                  </dd>
                </div>
              )}
            </dl>

            {parsed.items.length > 1 && (
              <div className="border-t border-border pt-2" data-testid={`${testIdPrefix}-items`}>
                <p className="text-xs font-medium text-muted-foreground">{t('gnt.itemsLabel')}</p>
                <ul className="mt-1 space-y-1 text-xs">
                  {parsed.items.map((item, idx) => (
                    <li
                      key={`${idx}:${item.subcode}:${item.taxPeriod ?? ''}`}
                      className="flex flex-wrap items-center justify-between gap-2"
                    >
                      <span className="flex flex-wrap items-center gap-1.5 text-foreground">
                        <Badge variant="outline" className="font-mono">
                          {item.subcode}
                        </Badge>
                        <span>{t(`gnt.taxTypes.${item.taxType}`)}</span>
                        {item.taxPeriod && (
                          <span className="font-mono text-muted-foreground">({item.taxPeriod})</span>
                        )}
                      </span>
                      <span className="font-mono font-medium text-foreground tabular-nums">
                        {formatMoney(item.amount, locale, parsed.currency)}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <p className="text-xs text-muted-foreground" data-testid={`${testIdPrefix}-review-reminder`}>
              {t('gnt.reviewReminder')}
            </p>
          </div>

          {hasWarnings && (
            <Alert
              className="border-warning/30 bg-warning/10 text-warning"
              role="alert"
              data-testid={`${testIdPrefix}-warnings`}
            >
              <AlertDescription className="space-y-1 text-xs text-warning">
                <p className="font-semibold">{t('gnt.warningTitle')}</p>
                {!parsed.recognized && <p>{t('gnt.unrecognizedWarning')}</p>}
                {missingFields.length > 0 && (
                  <p>
                    {t('gnt.missingFieldsWarning', {
                      fields: missingFields.map((key) => t(`gnt.fieldNames.${key}`)).join(', '),
                    })}
                  </p>
                )}
                {parsed.warnings.length > 0 && (
                  <ul className="list-disc space-y-0.5 pl-4">
                    {parsed.warnings.map((warning, idx) => (
                      <li key={`${idx}:${warning}`}>{warning}</li>
                    ))}
                  </ul>
                )}
              </AlertDescription>
            </Alert>
          )}
        </div>
      )}
    </div>
  );
}
