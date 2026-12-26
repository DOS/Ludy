// SPDX-License-Identifier: AGPL-3.0-only
// Auto-derived 375px Mobile Form-First Ceremony Sheet and segmented mode toggle (/-/sign#<token>, #12993).
// Renders full-width >=44px (min-h-11) mobile form cards grouped naturally (Info -> Pricing -> Preview PDF & 1-Tap Sign),
// with live evaluateSignFieldLogic visibility, decimal.js formulas, and inline Vietnam MST/CCCD/phone format hints.
// 100% deterministic, zero LLM calls, AI-off by design.
import { useState, type CSSProperties } from 'react';
import { useTranslations } from 'use-intl';
import {
  formatSignNumericValue,
  validateSignTextFieldValue,
  type EvaluateSignFieldLogicResult,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { cn } from '@ludy/ui/lib/utils';
import {
  detectVietnamFieldFormat,
  evaluateVietnamFormatHint,
  type CeremonyViewMode,
  type MobileFormGroupedFields,
} from '../../features/sign/ceremony-mobile-form.ts';
import { formatVietnamMst } from '../../features/sign/vietnam-mst.ts';
import { isImeComposing } from '../../lib/ime.ts';
import type { PublicSignField, PublicSignViewState } from '../../lib/sign-api.ts';
import {
  isFieldFilled,
  type CeremonyFieldAnswer,
  type MissingFieldReasonCode,
} from '../../lib/sign-ceremony-validation.ts';
import { parsePricingTableConfigOption } from '../../lib/sign-fields.ts';
import { ErrorText } from '../ui.tsx';
import { CeremonyPricingTableField } from './ceremony-pricing-table-field.tsx';

type ReadySignView = Extract<PublicSignViewState, { state: 'ready' }>;

const MISSING_REASON_KEY = {
  missing_signature: 'missingReasonSignature',
  missing_initials: 'missingReasonInitials',
  missing_stamp: 'missingReasonStamp',
  missing_image: 'missingReasonImage',
  missing_text: 'missingReasonText',
  invalid_text: 'missingReasonTextInvalid',
  invalid_number: 'missingReasonNumber',
  missing_checkbox: 'missingReasonCheckbox',
  missing_choice: 'missingReasonChoice',
  missing_attachment: 'missingReasonAttachment',
  missing_pricing: 'missingReasonPricing',
} as const satisfies Record<MissingFieldReasonCode, string>;

export interface CeremonyMobileModeToggleProps {
  mode: CeremonyViewMode;
  onModeChange: (nextMode: CeremonyViewMode) => void;
}

export function CeremonyMobileModeToggle({ mode, onModeChange }: CeremonyMobileModeToggleProps) {
  const tMobile = useTranslations('sign.ceremony.mobileForm');

  return (
    <div
      role="group"
      aria-label={tMobile('toggleAriaLabel')}
      className="grid grid-cols-2 gap-1 rounded-xl border border-border bg-muted/60 p-1 shadow-sm"
      data-testid="ceremony-mobile-mode-toggle"
    >
      <button
        type="button"
        aria-pressed={mode === 'form'}
        onClick={() => onModeChange('form')}
        data-testid="ceremony-mode-toggle-form"
        className={cn(
          'flex min-h-11 min-w-0 items-center justify-center rounded-lg px-2.5 py-2 text-center text-xs font-semibold leading-snug transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 [overflow-wrap:anywhere]',
          mode === 'form'
            ? 'bg-card text-foreground shadow-sm'
            : 'text-muted-foreground hover:text-foreground',
        )}
      >
        {tMobile('toggleFormLabel')}
      </button>
      <button
        type="button"
        aria-pressed={mode === 'pdf'}
        onClick={() => onModeChange('pdf')}
        data-testid="ceremony-mode-toggle-pdf"
        className={cn(
          'flex min-h-11 min-w-0 items-center justify-center rounded-lg px-2.5 py-2 text-center text-xs font-semibold leading-snug transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 [overflow-wrap:anywhere]',
          mode === 'pdf'
            ? 'bg-card text-foreground shadow-sm'
            : 'text-muted-foreground hover:text-foreground',
        )}
      >
        {tMobile('togglePdfLabel')}
      </button>
    </div>
  );
}

export interface CeremonyMobileStep2QuickBarProps {
  hasSavedKit: boolean;
  onApplySavedKit: () => void;
  unfilledSignatureFieldId: string | null;
  unfilledInitialsCount: number;
  canApplyRemainingInitials: boolean;
  firstUnfilledInitialsFieldId: string | null;
  unfilledStampFieldId: string | null;
  onOpenPad: (fieldId: string) => void;
  onApplyRemainingInitials: () => void;
  onBackToForm: () => void;
  ctaBrandClassName?: string | undefined;
  ctaBrandStyle?: CSSProperties | undefined;
}

export function CeremonyMobileStep2QuickBar({
  hasSavedKit,
  onApplySavedKit,
  unfilledSignatureFieldId,
  unfilledInitialsCount,
  canApplyRemainingInitials,
  firstUnfilledInitialsFieldId,
  unfilledStampFieldId,
  onOpenPad,
  onApplyRemainingInitials,
  onBackToForm,
  ctaBrandClassName,
  ctaBrandStyle,
}: CeremonyMobileStep2QuickBarProps) {
  const tMobile = useTranslations('sign.ceremony.mobileForm');
  const t = useTranslations('sign.ceremony');
  const hasAnyAction =
    hasSavedKit ||
    Boolean(unfilledSignatureFieldId) ||
    unfilledInitialsCount > 0 ||
    Boolean(unfilledStampFieldId);

  return (
    <Card
      className="min-w-0 border-primary/30 bg-primary/5 shadow-sm"
      data-testid="ceremony-mobile-step2-sign-bar"
    >
      <CardContent className="min-w-0 space-y-2.5 p-3">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <p className="min-w-0 flex-1 text-xs font-semibold text-foreground [overflow-wrap:anywhere]">
            {tMobile('step2QuickBarTitle')}
          </p>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-auto min-h-11 max-w-full shrink whitespace-normal px-2.5 text-xs [overflow-wrap:anywhere]"
            onClick={onBackToForm}
            data-testid="ceremony-step2-back-to-form-btn"
          >
            {tMobile('step2BackToFormButton')}
          </Button>
        </div>
        {hasAnyAction ? (
          <div className="flex flex-wrap gap-2">
            {hasSavedKit ? (
              <Button
                type="button"
                size="sm"
                className={cn(
                  'h-auto min-h-11 max-w-full flex-auto whitespace-normal [overflow-wrap:anywhere]',
                  ctaBrandClassName,
                )}
                style={ctaBrandStyle}
                onClick={onApplySavedKit}
                data-testid="ceremony-step2-saved-kit-btn"
              >
                {t('applySavedKitButton')}
              </Button>
            ) : null}
            {unfilledSignatureFieldId ? (
              <Button
                type="button"
                size="sm"
                className={cn(
                  'h-auto min-h-11 max-w-full flex-auto whitespace-normal [overflow-wrap:anywhere]',
                  !hasSavedKit ? ctaBrandClassName : '',
                )}
                style={!hasSavedKit ? ctaBrandStyle : undefined}
                variant={hasSavedKit ? 'outline' : 'default'}
                onClick={() => onOpenPad(unfilledSignatureFieldId)}
                data-testid="ceremony-step2-sign-btn"
              >
                {tMobile('step2TapSignButton')}
              </Button>
            ) : null}
            {unfilledInitialsCount > 0 ? (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="h-auto min-h-11 max-w-full flex-auto whitespace-normal [overflow-wrap:anywhere]"
                onClick={() => {
                  if (canApplyRemainingInitials) {
                    onApplyRemainingInitials();
                  } else if (firstUnfilledInitialsFieldId) {
                    onOpenPad(firstUnfilledInitialsFieldId);
                  }
                }}
                data-testid="ceremony-step2-initial-all-btn"
              >
                {tMobile('step2InitialAllButton', { count: String(unfilledInitialsCount) })}
              </Button>
            ) : null}
            {unfilledStampFieldId ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-auto min-h-11 max-w-full flex-auto whitespace-normal [overflow-wrap:anywhere]"
                onClick={() => onOpenPad(unfilledStampFieldId)}
                data-testid="ceremony-step2-stamp-btn"
              >
                {tMobile('step2TapStampButton')}
              </Button>
            ) : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

export interface CeremonyMobileFormSheetProps {
  viewState: ReadySignView;
  grouped: MobileFormGroupedFields;
  answers: Readonly<Record<string, CeremonyFieldAnswer>>;
  logicEval: EvaluateSignFieldLogicResult;
  activeFieldId: string | null;
  validationTriggered: boolean;
  missingReasonByFieldId: ReadonlyMap<string, MissingFieldReasonCode>;
  uploadingFieldIds?: Readonly<Record<string, boolean>> | undefined;
  attachmentErrors?: Readonly<Record<string, string>> | undefined;
  attachmentPreviews?: Readonly<Record<string, string>> | undefined;
  imageErrors: Readonly<Record<string, string | null>>;
  imageProcessingId: string | null;
  ctaBrandClassName?: string | undefined;
  ctaBrandStyle?: CSSProperties | undefined;
  onActiveFieldChange: (fieldId: string | null) => void;
  onUpdateAnswer: (
    fieldId: string,
    updater: (prev: CeremonyFieldAnswer | undefined) => CeremonyFieldAnswer,
  ) => void;
  onAdvanceField: (completedIds: readonly string[]) => void;
  onUploadAttachment?: ((fieldId: string, file: File) => void) | undefined;
  onInlineImagePick: (fieldId: string, file: File | null) => void;
  onClearImageError: (fieldId: string) => void;
  onProceedToPdfAndSign: () => void;
  setFieldCardRef?: ((fieldId: string, el: HTMLDivElement | null) => void) | undefined;
  sheetRef?: ((el: HTMLDivElement | null) => void) | undefined;
}

export function CeremonyMobileFormSheet({
  viewState,
  grouped,
  answers,
  logicEval,
  activeFieldId,
  validationTriggered,
  missingReasonByFieldId,
  uploadingFieldIds,
  attachmentErrors,
  attachmentPreviews,
  imageErrors,
  imageProcessingId,
  ctaBrandClassName,
  ctaBrandStyle,
  onActiveFieldChange,
  onUpdateAnswer,
  onAdvanceField,
  onUploadAttachment,
  onInlineImagePick,
  onClearImageError,
  onProceedToPdfAndSign,
  setFieldCardRef,
  sheetRef,
}: CeremonyMobileFormSheetProps) {
  const t = useTranslations('sign.ceremony');
  const tMobile = useTranslations('sign.ceremony.mobileForm');
  const tField = useTranslations('sign.fields');
  const [blurredFieldIds, setBlurredFieldIds] = useState<Readonly<Record<string, boolean>>>({});

  const markBlurred = (fieldId: string) => {
    setBlurredFieldIds((prev) => (prev[fieldId] ? prev : { ...prev, [fieldId]: true }));
  };

  const renderFieldCard = (field: PublicSignField) => {
    const answer = answers[field.id];
    const filled = isFieldFilled(field, answer, logicEval);
    const fieldLabel = field.label || tField(`types.${field.fieldType}`);
    const isActiveCard = activeFieldId === field.id;
    const missingReason = missingReasonByFieldId.get(field.id);
    const isMissingHighlighted = Boolean(validationTriggered && !filled && missingReason);
    const formulaErr = field.fieldType === 'formula' ? logicEval.formulaErrors[field.id] : undefined;
    const formulaDisplay =
      field.fieldType === 'formula' && field.formula && logicEval.computedFormulas[field.id] !== undefined
        ? formatSignNumericValue(logicEval.computedFormulas[field.id]!, {
            decimals: field.formula.decimals,
            currency: field.formula.currency ?? 'VND',
          })
        : null;

    return (
      <div
        key={field.id}
        ref={(el) => {
          setFieldCardRef?.(field.id, el);
        }}
        tabIndex={-1}
        data-testid={`mobile-form-field-card-${field.id}`}
        data-active={isActiveCard ? 'true' : undefined}
        aria-invalid={isMissingHighlighted ? 'true' : undefined}
        data-missing-highlight={isMissingHighlighted ? 'true' : undefined}
        className={cn(
          'min-w-0 space-y-2.5 rounded-xl border p-3.5 transition-all',
          isMissingHighlighted
            ? 'border-destructive bg-destructive/5 ring-2 ring-destructive/30'
            : filled
              ? 'border-success/40 bg-success/5'
              : field.required
                ? 'border-primary/30 bg-card'
                : 'border-border bg-card',
          !isMissingHighlighted && isActiveCard ? 'ring-2 ring-primary ring-offset-1' : '',
        )}
      >
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          {field.fieldType === 'text' ||
          field.fieldType === 'number' ||
          field.fieldType === 'date' ||
          field.fieldType === 'dropdown' ||
          field.fieldType === 'checkbox' ? (
            <Label
              htmlFor={
                field.fieldType === 'checkbox'
                  ? `ceremony-field-checkbox-${field.id}`
                  : `ceremony-field-input-${field.id}`
              }
              className="min-w-0 flex-1 text-sm font-semibold text-foreground [overflow-wrap:anywhere]"
            >
              {fieldLabel}
              {field.required ? (
                <span aria-hidden="true" className="ml-1 text-destructive">
                  *
                </span>
              ) : null}
            </Label>
          ) : (
            <span
              id={`mobile-form-field-title-${field.id}`}
              className="min-w-0 flex-1 text-sm font-semibold text-foreground [overflow-wrap:anywhere]"
            >
              {fieldLabel}
              {field.required ? (
                <span aria-hidden="true" className="ml-1 text-destructive">
                  *
                </span>
              ) : null}
            </span>
          )}
          <div className="flex shrink-0 items-center gap-1.5">
            <Badge variant={filled ? 'success' : field.required ? 'warning' : 'outline'} className="text-xs">
              {filled
                ? t('filledMark')
                : field.required
                  ? tField('requiredToggle')
                  : tField('optionalBadge')}
            </Badge>
            <span className="text-xs text-muted-foreground tabular-nums">
              {tMobile('pageBadge', { page: String(field.pageNumber) })}
            </span>
          </div>
        </div>

        {field.fieldType === 'checkbox' ? (
          <label
            htmlFor={`ceremony-field-checkbox-${field.id}`}
            className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border border-border bg-background px-3 py-2 text-sm"
          >
            <Checkbox
              id={`ceremony-field-checkbox-${field.id}`}
              checked={Boolean(answer?.valueChecked)}
              aria-invalid={isMissingHighlighted ? true : undefined}
              aria-describedby={isMissingHighlighted ? `ceremony-field-error-${field.id}` : undefined}
              onCheckedChange={(checked) => {
                const nextChecked = Boolean(checked);
                onUpdateAnswer(field.id, (prev) => ({ ...prev, valueChecked: nextChecked }));
                if (nextChecked) {
                  onAdvanceField([field.id]);
                }
              }}
            />
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{field.label || t('checkboxLabel')}</span>
          </label>
        ) : field.fieldType === 'dropdown' ? (
          <NativeSelect
            id={`ceremony-field-input-${field.id}`}
            className="min-h-11 w-full text-base"
            aria-invalid={isMissingHighlighted ? true : undefined}
            aria-describedby={isMissingHighlighted ? `ceremony-field-error-${field.id}` : undefined}
            value={answer?.valueText ?? ''}
            onFocus={() => onActiveFieldChange(field.id)}
            onBlur={() => markBlurred(field.id)}
            onChange={(e) => {
              const val = e.target.value;
              onUpdateAnswer(field.id, (prev) => ({ ...prev, valueText: val }));
              if (val.trim()) {
                onAdvanceField([field.id]);
              }
            }}
            data-testid={`ceremony-dropdown-${field.id}`}
          >
            <NativeSelectOption value="">{t('dropdownPlaceholder')}</NativeSelectOption>
            {(Array.isArray(field.options) ? field.options : []).map((opt) => (
              <NativeSelectOption key={opt} value={opt}>
                {opt}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        ) : field.fieldType === 'radio' ? (
          <fieldset
            role="radiogroup"
            aria-labelledby={`mobile-form-field-title-${field.id}`}
            aria-invalid={isMissingHighlighted ? true : undefined}
            aria-describedby={isMissingHighlighted ? `ceremony-field-error-${field.id}` : undefined}
            className="w-full"
            data-testid={`ceremony-radiogroup-${field.id}`}
          >
            <legend className="sr-only">{fieldLabel}</legend>
            <div className="space-y-2">
              {(Array.isArray(field.options) ? field.options : []).map((opt, idx) => {
                const radioId =
                  idx === 0 ? `ceremony-field-input-${field.id}` : `ceremony-field-radio-${field.id}-${idx}`;
                const checked = answer?.valueText === opt;
                return (
                  <label
                    key={opt}
                    htmlFor={radioId}
                    className={cn(
                      'flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 text-sm transition-colors',
                      checked
                        ? 'border-primary bg-primary/5 font-medium text-foreground'
                        : 'border-border bg-background text-foreground',
                    )}
                  >
                    <input
                      id={radioId}
                      type="radio"
                      name={`ceremony-mobile-radio-${field.id}`}
                      value={opt}
                      checked={checked}
                      onChange={() => {
                        onUpdateAnswer(field.id, (prev) => ({ ...prev, valueText: opt }));
                        onAdvanceField([field.id]);
                      }}
                      className="size-4 shrink-0 accent-primary"
                    />
                    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{opt}</span>
                  </label>
                );
              })}
            </div>
          </fieldset>
        ) : field.fieldType === 'pricing_table' ? (
          (() => {
            const pricingConfig = parsePricingTableConfigOption(
              field.options as string[] | Parameters<typeof parsePricingTableConfigOption>[0],
            );
            if (!pricingConfig) {
              return <p className="text-xs text-muted-foreground">{fieldLabel}</p>;
            }
            const matchedDepositPercent =
              viewState.depositPreview?.amountMode === 'formula' &&
              field.fieldKey &&
              viewState.depositPreview.formulaFieldKey === field.fieldKey
                ? viewState.depositPreview.depositPercent
                : null;
            return (
              <CeremonyPricingTableField
                fieldId={field.id}
                label={fieldLabel}
                config={pricingConfig}
                valueText={answer?.valueText}
                depositPercent={matchedDepositPercent}
                onFocus={() => onActiveFieldChange(field.id)}
                onChangeValueText={(nextJson) =>
                  onUpdateAnswer(field.id, (prev) => ({ ...prev, valueText: nextJson }))
                }
              />
            );
          })()
        ) : field.fieldType === 'formula' ? (
          <div
            id={`ceremony-field-input-${field.id}`}
            tabIndex={0}
            aria-labelledby={`mobile-form-field-title-${field.id}`}
            aria-live="polite"
            className="flex min-h-11 w-full items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm"
            data-testid={`ceremony-formula-output-${field.id}`}
          >
            <span
              className={
                formulaErr
                  ? 'min-w-0 text-xs text-destructive [overflow-wrap:anywhere]'
                  : 'min-w-0 font-mono font-semibold text-foreground tabular-nums [overflow-wrap:anywhere]'
              }
            >
              {formulaErr ? t('formulaErrorNote', { message: formulaErr }) : (formulaDisplay ?? '-')}
            </span>
            <Badge variant="secondary" className="shrink-0 text-xs">
              {t('formulaAutoBadge')}
            </Badge>
          </div>
        ) : field.fieldType === 'attachment' ? (
          (() => {
            const isUploading = Boolean(uploadingFieldIds?.[field.id]);
            const currentAttachment = answer?.attachment ?? field.attachment ?? null;
            const fieldAttachmentError = attachmentErrors?.[field.id] ?? null;
            const localPreviewUrl = attachmentPreviews?.[field.id] ?? null;
            return (
              <div className="w-full space-y-2" data-testid={`ceremony-attachment-${field.id}`}>
                <input
                  id={`ceremony-camera-picker-${field.id}`}
                  type="file"
                  tabIndex={-1}
                  aria-hidden="true"
                  accept="image/jpeg,image/png"
                  capture="environment"
                  disabled={isUploading}
                  className="sr-only"
                  onChange={(e) => {
                    const picked = e.currentTarget.files?.[0];
                    e.currentTarget.value = '';
                    if (picked) {
                      onUploadAttachment?.(field.id, picked);
                    }
                  }}
                  data-testid={`ceremony-attachment-camera-input-${field.id}`}
                />
                <input
                  id={`ceremony-file-picker-${field.id}`}
                  type="file"
                  tabIndex={-1}
                  aria-hidden="true"
                  accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg"
                  disabled={isUploading}
                  className="sr-only"
                  onChange={(e) => {
                    const picked = e.currentTarget.files?.[0];
                    e.currentTarget.value = '';
                    if (picked) {
                      onUploadAttachment?.(field.id, picked);
                    }
                  }}
                  data-testid={`ceremony-attachment-input-${field.id}`}
                />
                <div className="flex flex-col gap-2">
                  <Button
                    id={`ceremony-field-input-${field.id}`}
                    type="button"
                    variant={currentAttachment ? 'outline' : 'default'}
                    className="min-h-11 w-full"
                    loading={isUploading}
                    aria-invalid={isMissingHighlighted ? true : undefined}
                    aria-describedby={isMissingHighlighted ? `ceremony-field-error-${field.id}` : undefined}
                    onClick={() => document.getElementById(`ceremony-camera-picker-${field.id}`)?.click()}
                    data-testid={`ceremony-attachment-camera-btn-${field.id}`}
                  >
                    {isUploading
                      ? t('attachmentUploading')
                      : currentAttachment
                        ? t('attachmentRetakeButton')
                        : t('attachmentCameraButton')}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 w-full"
                    disabled={isUploading}
                    onClick={() => document.getElementById(`ceremony-file-picker-${field.id}`)?.click()}
                    data-testid={`ceremony-attachment-btn-${field.id}`}
                  >
                    {currentAttachment ? t('attachmentReplaceButton') : t('attachmentPickFileButton')}
                  </Button>
                </div>
                {localPreviewUrl ? (
                  <img
                    src={localPreviewUrl}
                    alt={fieldLabel}
                    className="max-h-40 w-full rounded-md border border-border bg-card object-contain"
                    data-testid={`ceremony-attachment-preview-${field.id}`}
                  />
                ) : null}
                {currentAttachment ? (
                  <div
                    className="rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs"
                    data-testid={`ceremony-attachment-summary-${field.id}`}
                  >
                    <p className="truncate font-medium text-foreground">{currentAttachment.filename}</p>
                    {currentAttachment.sha256 ? (
                      <p className="truncate font-mono text-xs text-muted-foreground">
                        SHA-256: {currentAttachment.sha256.slice(0, 16)}...
                      </p>
                    ) : null}
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">{t('attachmentAcceptHint')}</p>
                )}
                <p className="text-xs font-medium text-primary">{t('attachmentWatermarkShortNote')}</p>
                {fieldAttachmentError ? <ErrorText>{fieldAttachmentError}</ErrorText> : null}
              </div>
            );
          })()
        ) : field.fieldType === 'image' ? (
          <div className="w-full space-y-2" data-testid={`ceremony-image-field-${field.id}`}>
            <input
              id={`ceremony-image-camera-${field.id}`}
              type="file"
              accept="image/jpeg,image/png"
              capture="environment"
              tabIndex={-1}
              aria-hidden="true"
              className="sr-only"
              onChange={(e) => {
                const picked = e.currentTarget.files?.[0] ?? null;
                e.currentTarget.value = '';
                onInlineImagePick(field.id, picked);
              }}
            />
            <input
              id={`ceremony-image-file-${field.id}`}
              type="file"
              accept="image/jpeg,image/png"
              tabIndex={-1}
              aria-hidden="true"
              className="sr-only"
              onChange={(e) => {
                const picked = e.currentTarget.files?.[0] ?? null;
                e.currentTarget.value = '';
                onInlineImagePick(field.id, picked);
              }}
            />
            <div className="flex flex-col gap-2">
              <Button
                id={`ceremony-field-input-${field.id}`}
                type="button"
                variant={answer?.signaturePngDataUrl ? 'outline' : 'default'}
                className="min-h-11 w-full"
                disabled={imageProcessingId === field.id}
                aria-invalid={isMissingHighlighted ? true : undefined}
                aria-describedby={isMissingHighlighted ? `ceremony-field-error-${field.id}` : undefined}
                onClick={() => document.getElementById(`ceremony-image-camera-${field.id}`)?.click()}
              >
                {answer?.signaturePngDataUrl ? t('imageRetakeCamera') : t('imageCaptureCamera')}
              </Button>
              <Button
                type="button"
                variant="outline"
                className="min-h-11 w-full"
                disabled={imageProcessingId === field.id}
                onClick={() => document.getElementById(`ceremony-image-file-${field.id}`)?.click()}
              >
                {answer?.signaturePngDataUrl ? t('imageReplaceFile') : t('imagePickFile')}
              </Button>
              {answer?.signaturePngDataUrl ? (
                <Button
                  type="button"
                  variant="ghost"
                  className="min-h-11 w-full text-destructive"
                  onClick={() => {
                    onClearImageError(field.id);
                    onUpdateAnswer(field.id, (prev) => {
                      const next = { ...prev };
                      delete next.signaturePngDataUrl;
                      return next;
                    });
                  }}
                >
                  {t('imageRemove')}
                </Button>
              ) : null}
            </div>
            {answer?.signaturePngDataUrl ? (
              <img
                src={answer.signaturePngDataUrl}
                alt={fieldLabel}
                className="max-h-24 max-w-full rounded border border-border bg-background object-contain p-1"
              />
            ) : null}
            {imageErrors[field.id] ? <ErrorText>{imageErrors[field.id]}</ErrorText> : null}
          </div>
        ) : field.fieldType === 'number' ? (
          <Input
            id={`ceremony-field-input-${field.id}`}
            type="text"
            inputMode="decimal"
            enterKeyHint="next"
            className="min-h-11 w-full font-mono text-base"
            aria-invalid={isMissingHighlighted ? true : undefined}
            aria-describedby={isMissingHighlighted ? `ceremony-field-error-${field.id}` : undefined}
            placeholder={t('numberPlaceholder')}
            value={answer?.valueText ?? ''}
            onFocus={() => onActiveFieldChange(field.id)}
            onBlur={() => markBlurred(field.id)}
            onChange={(e) => onUpdateAnswer(field.id, (prev) => ({ ...prev, valueText: e.target.value }))}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && (e.currentTarget.value ?? '').trim()) {
                if (isImeComposing(e)) return;
                e.preventDefault();
                onAdvanceField([field.id]);
              }
            }}
          />
        ) : field.fieldType === 'date' ? (
          <Input
            id={`ceremony-field-input-${field.id}`}
            type="date"
            className="min-h-11 w-full text-base"
            aria-invalid={isMissingHighlighted ? true : undefined}
            aria-describedby={isMissingHighlighted ? `ceremony-field-error-${field.id}` : undefined}
            value={answer?.valueText ?? ''}
            onFocus={() => onActiveFieldChange(field.id)}
            onBlur={() => markBlurred(field.id)}
            onChange={(e) => onUpdateAnswer(field.id, (prev) => ({ ...prev, valueText: e.target.value }))}
          />
        ) : (
          (() => {
            const vnFormat = detectVietnamFieldFormat(field);
            const vnHint = vnFormat
              ? evaluateVietnamFormatHint(vnFormat, answer?.valueText, field.validation)
              : null;
            const hasInteracted = Boolean(blurredFieldIds[field.id] || validationTriggered);
            const textValResult =
              field.fieldType === 'text' && field.validation
                ? validateSignTextFieldValue(answer?.valueText ?? '', field.validation)
                : null;
            const hasTextValidationError =
              textValResult !== null && !textValResult.ok && (hasInteracted || Boolean((answer?.valueText ?? '').trim()));
            const showVnInvalid = Boolean(vnHint && vnHint.status === 'invalid' && hasInteracted);
            const hintId = `mobile-form-hint-${field.id}`;
            const textErrorId = `ceremony-text-validation-error-${field.id}`;
            const describedBy =
              [
                vnHint || field.validation?.hint ? hintId : null,
                isMissingHighlighted ? `ceremony-field-error-${field.id}` : null,
                hasTextValidationError ? textErrorId : null,
              ]
                .filter(Boolean)
                .join(' ') || undefined;

            const hintMessage = vnHint
              ? vnHint.hintCode === 'mst_valid' || vnHint.hintCode === 'mst_checksum_warn' || vnHint.hintCode === 'phone_valid'
                ? tMobile(`hints.${vnHint.hintCode}`, { value: vnHint.normalized })
                : vnHint.hintCode === 'cccd_valid'
                  ? tMobile('hints.cccd_valid', { count: String(vnHint.digitCount) })
                  : tMobile(`hints.${vnHint.hintCode}`)
              : field.validation?.hint ?? null;

            return (
              <div className="w-full space-y-1.5">
                {hintMessage ? (
                  <p
                    id={hintId}
                    data-testid={`mobile-form-vn-hint-${field.id}`}
                    data-hint-status={vnHint?.status ?? 'neutral'}
                    className={cn(
                      'text-xs [overflow-wrap:anywhere]',
                      vnHint?.status === 'valid'
                        ? 'font-medium text-success'
                        : vnHint?.status === 'warning'
                          ? 'font-medium text-warning'
                          : showVnInvalid
                            ? 'font-medium text-destructive'
                            : 'text-muted-foreground',
                    )}
                  >
                    {hintMessage}
                  </p>
                ) : null}
                <Input
                  id={`ceremony-field-input-${field.id}`}
                  type={vnFormat === 'phone' ? 'tel' : 'text'}
                  inputMode={vnFormat === 'phone' ? 'tel' : vnFormat === 'cccd' ? 'numeric' : 'text'}
                  autoComplete={vnFormat === 'phone' ? 'tel' : vnFormat ? 'off' : undefined}
                  spellCheck={vnFormat ? false : undefined}
                  enterKeyHint="next"
                  className={cn('min-h-11 w-full text-base', vnFormat ? 'font-mono' : '')}
                  maxLength={field.validation?.maxLength ?? undefined}
                  aria-invalid={isMissingHighlighted || hasTextValidationError || showVnInvalid ? true : undefined}
                  aria-describedby={describedBy}
                  placeholder={field.validation?.hint || t('textPlaceholder')}
                  value={answer?.valueText ?? ''}
                  onFocus={() => onActiveFieldChange(field.id)}
                  onBlur={() => {
                    markBlurred(field.id);
                    if (vnFormat === 'mst' && answer?.valueText) {
                      const formatted = formatVietnamMst(answer.valueText);
                      if (formatted && formatted !== answer.valueText) {
                        onUpdateAnswer(field.id, (prev) => ({ ...prev, valueText: formatted }));
                      }
                    }
                  }}
                  onChange={(e) => onUpdateAnswer(field.id, (prev) => ({ ...prev, valueText: e.target.value }))}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && (e.currentTarget.value ?? '').trim()) {
                      if (isImeComposing(e)) return;
                      e.preventDefault();
                      onAdvanceField([field.id]);
                    }
                  }}
                />
                {hasTextValidationError ? (
                  <ErrorText id={textErrorId} data-testid={`ceremony-text-validation-error-${field.id}`}>
                    {textValResult.code === 'min_length'
                      ? tField('validation.errors.min_length', { min: String(textValResult.minLength ?? 0) })
                      : textValResult.code === 'max_length'
                        ? tField('validation.errors.max_length', { max: String(textValResult.maxLength ?? 0) })
                        : tField(`validation.errors.${textValResult.code}`)}
                  </ErrorText>
                ) : null}
              </div>
            );
          })()
        )}

        {isMissingHighlighted && missingReason ? (
          <p
            id={`ceremony-field-error-${field.id}`}
            className="text-xs font-medium text-destructive [overflow-wrap:anywhere]"
            data-testid={`ceremony-field-error-${field.id}`}
          >
            {t(MISSING_REASON_KEY[missingReason])}
          </p>
        ) : null}
      </div>
    );
  };

  return (
    <div
      ref={sheetRef}
      tabIndex={-1}
      className="min-w-0 scroll-mt-36 space-y-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 sm:scroll-mt-28"
      data-testid="ceremony-mobile-form-sheet"
    >
      <Card className="border-primary/30 bg-card shadow-sm">
        <CardHeader className="space-y-2 pb-3">
          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
            <Badge variant="brand" data-testid="mobile-form-mode-badge">
              {tMobile('badge')}
            </Badge>
            <span
              className="text-xs font-medium text-muted-foreground tabular-nums"
              data-testid="mobile-form-data-progress"
            >
              {tMobile('progressLabel', {
                completed: String(grouped.dataRequiredCompleted),
                total: String(grouped.dataRequiredTotal),
              })}
            </span>
          </div>
          <CardDescription className="text-xs [overflow-wrap:anywhere]">{tMobile('subtitle')}</CardDescription>
          <ol className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
            <li className="rounded-md bg-primary/10 px-2 py-1 font-medium text-primary">
              {tMobile('stepInfoPill', { step: '1' })}
            </li>
            {grouped.hasPricingGroup ? (
              <li className="rounded-md bg-muted px-2 py-1 font-medium text-foreground">
                {tMobile('stepPricingPill', { step: '2' })}
              </li>
            ) : null}
            <li className="rounded-md bg-muted px-2 py-1 font-medium text-foreground">
              {tMobile('stepSignPill', { step: grouped.hasPricingGroup ? '3' : '2' })}
            </li>
          </ol>
        </CardHeader>
      </Card>

      {grouped.info.fields.length > 0 ? (
        <Card data-testid="mobile-form-group-info">
          <CardHeader className="pb-2">
            <div className="flex min-w-0 items-center justify-between gap-2">
              <CardTitle className="min-w-0 text-sm [overflow-wrap:anywhere]">
                {tMobile('groupInfoTitle')}
              </CardTitle>
              {grouped.info.totalRequired > 0 ? (
                <Badge variant={grouped.info.isComplete ? 'success' : 'secondary'} className="shrink-0 tabular-nums">
                  {grouped.info.completedRequired}/{grouped.info.totalRequired}
                </Badge>
              ) : null}
            </div>
          </CardHeader>
          <CardContent className="space-y-3">{grouped.info.fields.map(renderFieldCard)}</CardContent>
        </Card>
      ) : null}

      {grouped.hasPricingGroup ? (
        <Card data-testid="mobile-form-group-pricing">
          <CardHeader className="pb-2">
            <div className="flex min-w-0 items-center justify-between gap-2">
              <CardTitle className="min-w-0 text-sm [overflow-wrap:anywhere]">
                {tMobile('groupPricingTitle')}
              </CardTitle>
              {grouped.pricing.totalRequired > 0 ? (
                <Badge
                  variant={grouped.pricing.isComplete ? 'success' : 'secondary'}
                  className="shrink-0 tabular-nums"
                >
                  {grouped.pricing.completedRequired}/{grouped.pricing.totalRequired}
                </Badge>
              ) : null}
            </div>
          </CardHeader>
          <CardContent className="space-y-3">{grouped.pricing.fields.map(renderFieldCard)}</CardContent>
        </Card>
      ) : null}

      <Card className="border-primary/30 bg-primary/5" data-testid="mobile-form-group-sign">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">{tMobile('groupSignTitle')}</CardTitle>
          <CardDescription className="text-xs [overflow-wrap:anywhere]">
            {grouped.signRemainingCount > 0
              ? tMobile('groupSignPending', { count: String(grouped.signRemainingCount) })
              : tMobile('groupSignAllDone')}
          </CardDescription>
        </CardHeader>
        <CardContent className="pt-0">
          <Button
            type="button"
            className={cn('h-auto min-h-11 w-full max-w-full whitespace-normal [overflow-wrap:anywhere]', ctaBrandClassName)}
            style={ctaBrandStyle}
            onClick={onProceedToPdfAndSign}
            data-testid="mobile-form-step2-cta"
          >
            {grouped.signRemainingCount > 0 ? tMobile('step2CtaButton') : tMobile('step2ReviewButton')}
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
